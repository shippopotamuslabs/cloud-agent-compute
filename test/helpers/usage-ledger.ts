// Ledger fakes for suites that exercise tenant spend. Production wiring
// uses the HTTP client.

import {
  UsageLedgerError,
  UsageLedgerGate,
  type ReserveResult,
  type UsageLedgerClient,
} from "../../src/usage-ledger.js";

export class ControllableLedger implements UsageLedgerClient {
  failWith: UsageLedgerError | null = null;
  failReserveAfter = Number.POSITIVE_INFINITY;
  reserves = 0;
  holds = new Map<string, number>();
  shortExpiry = false;
  releaseDelayMs = 0;

  reserve(args: { uid: string; estimatedMicroUsd: number; reservationId: string }): Promise<ReserveResult> {
    this.reserves += 1;
    if (this.failWith) return Promise.reject(this.failWith);
    if (this.reserves > this.failReserveAfter) {
      return Promise.reject(new UsageLedgerError("allowance_exhausted", 402));
    }
    this.holds.set(args.reservationId, args.estimatedMicroUsd);
    return Promise.resolve({
      reservationId: args.reservationId,
      periodKey: "2026-12",
      reservedMicroUsd: args.estimatedMicroUsd,
      expiresAtMillis: this.shortExpiry ? Date.now() + 40 : Date.now() + 1_200_000,
    });
  }
  settle(args: { reservationId: string }): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.holds.delete(args.reservationId);
    return Promise.resolve();
  }
  async release(args: { reservationId: string }): Promise<void> {
    if (this.releaseDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.releaseDelayMs));
    }
    if (this.failWith) throw this.failWith;
    this.holds.delete(args.reservationId);
  }
}

export function alwaysOpenLedgerGate(): UsageLedgerGate {
  return new UsageLedgerGate({ client: new ControllableLedger() });
}
