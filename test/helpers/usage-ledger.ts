// Always-open ledger fake for suites that exercise tenant spend without
// asserting pool accounting. Production wiring uses the HTTP client.

import { UsageLedgerGate, type ReserveResult, type UsageLedgerClient } from "../../src/usage-ledger.js";

class AlwaysOpenLedger implements UsageLedgerClient {
  reserve(args: { uid: string; estimatedMicroUsd: number; reservationId: string }): Promise<ReserveResult> {
    return Promise.resolve({
      reservationId: args.reservationId,
      periodKey: "test",
      reservedMicroUsd: args.estimatedMicroUsd,
      expiresAtMillis: Date.now() + 3_600_000,
    });
  }
  settle(): Promise<void> {
    return Promise.resolve();
  }
  release(): Promise<void> {
    return Promise.resolve();
  }
}

export function alwaysOpenLedgerGate(): UsageLedgerGate {
  return new UsageLedgerGate({ client: new AlwaysOpenLedger() });
}
