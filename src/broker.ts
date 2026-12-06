// Broker: the delivery contract from design doc §7, behind an interface so
// Cloudflare Queues can implement the same contract without touching the
// daemon or the agents.
//
// Contract:
//  - publish() durably enqueues a message before resolving.
//  - receive() leases messages (they become invisible to other consumers
//    until the lease expires). An unacked message whose lease expires is
//    redelivered — at-least-once delivery.
//  - ack() deletes the message. The consumer acks ONLY after the event has
//    been persisted to the event store.
//  - nack() records a failed attempt. After maxAttempts failures the message
//    moves to the dead-letter queue (DLQ) instead of looping forever.
//
// Step 4: the interface is async. The local broker is SQLite and resolves
// immediately; Cloudflare Queues is an HTTP API and cannot. delivery_id is
// a string: locally it is the queue row id, on Cloudflare it is the pull
// lease_id.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionEvent } from "./types.js";

export interface Delivery {
  delivery_id: string;
  attempts: number;
  message: SessionEvent;
}

export interface DlqEntry {
  tenant_id: string;
  session_id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  attempts: number;
  last_error: string;
  dead_lettered_at: string;
}

export interface Broker {
  publish(msg: SessionEvent): Promise<void>;
  /** Lease up to `max` available messages. Leased messages are not re-delivered until their lease expires. */
  receive(max: number): Promise<Delivery[]>;
  ack(deliveryId: string): Promise<void>;
  /** Record a processing failure. Returns "redeliver" or "dead_lettered". */
  nack(deliveryId: string, error: string): Promise<"redeliver" | "dead_lettered">;
  /** Count of messages neither acked nor dead-lettered. */
  pendingCount(): Promise<number>;
  listDlq(tenantId: string): Promise<DlqEntry[]>;
  close(): void;
}

export interface LocalBrokerOptions {
  leaseMs?: number;
  maxAttempts?: number;
}

export class LocalBroker implements Broker {
  private db: DatabaseSync;
  private leaseMs: number;
  private maxAttempts: number;

  constructor(path: string, opts: LocalBrokerOptions = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.leaseMs = opts.leaseMs ?? 5_000;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS queue (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id     TEXT NOT NULL,
        session_id    TEXT NOT NULL,
        seq           INTEGER NOT NULL,
        type          TEXT NOT NULL,
        ts            TEXT NOT NULL,
        payload       TEXT NOT NULL,
        attempts      INTEGER NOT NULL DEFAULT 0,
        leased_until  INTEGER,
        last_error    TEXT
      );
      CREATE TABLE IF NOT EXISTS dlq (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id     TEXT NOT NULL,
        session_id    TEXT NOT NULL,
        seq           INTEGER NOT NULL,
        type          TEXT NOT NULL,
        payload       TEXT NOT NULL,
        attempts      INTEGER NOT NULL,
        last_error    TEXT NOT NULL,
        dead_lettered_at TEXT NOT NULL
      );
    `);
  }

  async publish(msg: SessionEvent): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO queue (tenant_id, session_id, seq, type, ts, payload) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(msg.tenant_id, msg.session_id, msg.seq, String(msg.type), msg.ts, JSON.stringify(msg.payload ?? {}));
  }

  async receive(max: number): Promise<Delivery[]> {
    const now = Date.now();
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, session_id, seq, type, ts, payload, attempts FROM queue
         WHERE leased_until IS NULL OR leased_until <= ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(now, max) as unknown as {
      id: number;
      tenant_id: string;
      session_id: string;
      seq: number;
      type: string;
      ts: string;
      payload: string;
      attempts: number;
    }[];
    const lease = this.db.prepare(`UPDATE queue SET leased_until = ? WHERE id = ?`);
    return rows.map((r) => {
      lease.run(now + this.leaseMs, r.id);
      return {
        delivery_id: String(r.id),
        attempts: r.attempts,
        message: {
          tenant_id: r.tenant_id,
          session_id: r.session_id,
          seq: r.seq,
          type: r.type as SessionEvent["type"],
          ts: r.ts,
          payload: JSON.parse(r.payload) as Record<string, unknown>,
        },
      };
    });
  }

  async ack(deliveryId: string): Promise<void> {
    this.db.prepare(`DELETE FROM queue WHERE id = ?`).run(Number(deliveryId));
  }

  async nack(deliveryId: string, error: string): Promise<"redeliver" | "dead_lettered"> {
    const id = Number(deliveryId);
    const row = this.db
      .prepare(`SELECT tenant_id, session_id, seq, type, payload, attempts FROM queue WHERE id = ?`)
      .get(id) as
      | { tenant_id: string; session_id: string; seq: number; type: string; payload: string; attempts: number }
      | undefined;
    if (!row) return "redeliver"; // already acked/gone; nothing to do
    const attempts = row.attempts + 1;
    if (attempts >= this.maxAttempts) {
      this.db
        .prepare(
          `INSERT INTO dlq (tenant_id, session_id, seq, type, payload, attempts, last_error, dead_lettered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(row.tenant_id, row.session_id, row.seq, row.type, row.payload, attempts, error, new Date().toISOString());
      this.db.prepare(`DELETE FROM queue WHERE id = ?`).run(id);
      return "dead_lettered";
    }
    this.db
      .prepare(`UPDATE queue SET attempts = ?, leased_until = NULL, last_error = ? WHERE id = ?`)
      .run(attempts, error, id);
    return "redeliver";
  }

  async pendingCount(): Promise<number> {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM queue`).get() as { n: number };
    return Number(row.n);
  }

  async listDlq(tenantId: string): Promise<DlqEntry[]> {
    const rows = this.db
      .prepare(
        `SELECT tenant_id, session_id, seq, type, payload, attempts, last_error, dead_lettered_at
         FROM dlq WHERE tenant_id = ? ORDER BY id ASC`,
      )
      .all(tenantId) as unknown as {
      tenant_id: string;
      session_id: string;
      seq: number;
      type: string;
      payload: string;
      attempts: number;
      last_error: string;
      dead_lettered_at: string;
    }[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> }));
  }

  close(): void {
    this.db.close();
  }
}
