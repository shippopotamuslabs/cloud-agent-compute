// Daemon: the control plane. Owns the session registry, the event store,
// the broker consumer pump, the providers, and the live session agents.
// The MCP layer (mcp.ts) is a thin protocol shell over this class.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { SessionAgent } from "./agent.js";
import { LocalBroker, type Broker } from "./broker.js";
import { Outbox } from "./outbox.js";
import { EventPump } from "./pump.js";
import { EventStore } from "./store.js";
import { DEFAULT_TENANT, type SessionState } from "./types.js";
import type { ComputeProvider, ProviderSession } from "./providers/index.js";
import { LocalProvider } from "./providers/local.js";
import { SpritesProvider } from "./providers/sprites.js";

export interface DaemonOptions {
  dataDir: string;
  tenantId?: string;
}

interface LiveSession {
  agent: SessionAgent;
  provider: ComputeProvider;
  providerSession: ProviderSession;
}

export class Daemon {
  readonly store: EventStore;
  readonly broker: Broker;
  readonly pump: EventPump;
  readonly tenantId: string;
  private providers = new Map<string, ComputeProvider>();
  private live = new Map<string, LiveSession>();

  constructor(opts: DaemonOptions) {
    this.tenantId = opts.tenantId ?? DEFAULT_TENANT;
    this.store = new EventStore(join(opts.dataDir, "events.db"));
    this.broker = new LocalBroker(join(opts.dataDir, "broker.db"));
    this.pump = new EventPump(this.broker, this.store);
    const local = new LocalProvider(join(opts.dataDir, "workspaces"));
    this.providers.set(local.name, local);
    const sprites = new SpritesProvider();
    this.providers.set(sprites.name, sprites);
  }

  start(): void {
    this.pump.start();
  }

  async shutdown(): Promise<void> {
    this.pump.stop();
    await this.pump.drain();
    this.broker.close();
    this.store.close();
  }

  providerStatus(): { name: string; available: boolean; reason: string | null }[] {
    return [...this.providers.values()].map((p) => ({
      name: p.name,
      available: p.available(),
      reason: p.unavailableReason(),
    }));
  }

  async createSession(args: {
    environment?: string;
    project?: string;
    provider?: string;
  }): Promise<{ session_id: string; environment: string; project: string; provider: string; workdir: string }> {
    const environment = args.environment ?? "default";
    const project = args.project ?? "default";
    let env = this.store.getEnvironment(this.tenantId, environment);
    if (!env) {
      // Phase 1: environments are hand-registered records. The "default"
      // environment is auto-created on the local provider so the skeleton
      // loop works with zero setup; named environments for sprites arrive
      // with the Phase 3 setup flow.
      const providerName = args.provider ?? "local";
      this.store.upsertEnvironment(this.tenantId, environment, providerName);
      env = this.store.getEnvironment(this.tenantId, environment);
    }
    const providerName = args.provider ?? env!.provider;
    const provider = this.providers.get(providerName);
    if (!provider) throw new Error(`unknown provider: ${providerName}`);
    if (!provider.available()) throw new Error(provider.unavailableReason() ?? `provider ${providerName} unavailable`);

    const session_id = randomUUID();
    const providerSession = await provider.createSession({
      tenant_id: this.tenantId,
      session_id,
      environment,
      project,
    });
    this.store.registerSession({
      tenant_id: this.tenantId,
      session_id,
      environment,
      project,
      provider: providerName,
      provider_ref: providerSession.provider_ref,
      workdir: providerSession.channel.workdir,
    });
    const outbox = new Outbox(this.broker, this.tenantId, session_id);
    const agent = new SessionAgent(providerSession.channel, outbox, session_id);
    this.live.set(session_id, { agent, provider, providerSession });
    agent.emitCreated({ environment, project, provider: providerName });
    agent.flushEvents();
    await this.pump.drain();
    return { session_id, environment, project, provider: providerName, workdir: providerSession.channel.workdir };
  }

  agentFor(sessionId: string): SessionAgent {
    const live = this.live.get(sessionId);
    if (!live) throw new Error(`no live session ${sessionId} (unknown, or stopped)`);
    return live.agent;
  }

  async stopSession(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) throw new Error(`no live session ${sessionId}`);
    live.agent.emitState("stopped");
    live.agent.flushEvents();
    await this.pump.drain();
    await live.provider.destroySession(live.providerSession);
    this.live.delete(sessionId);
  }

  getState(sessionId: string): SessionState | null {
    return this.store.foldSessionState(this.tenantId, sessionId);
  }

  listSessions(): string[] {
    return this.store.listSessions(this.tenantId);
  }

  /** Pump until every published event is persisted (tests / graceful paths). */
  async flushEvents(): Promise<void> {
    await this.pump.drain();
  }
}
