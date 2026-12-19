import type { EmittedEvent } from "./emitted-event.ts";
import type { OutboxClaim } from "./outbox-claim.ts";
import type { OutboxEntry } from "./outbox-entry.ts";
import type { TReadOptions } from "./support.ts";

export type TOutboxDelivery = { consumer: string; event: EmittedEvent };

export type TOldestPendingAge = { consumer: string; ageSeconds: number };

export type TOutboxEntryStore = {
  // Skips an event the consumer already has.
  insert(deliveries: TOutboxDelivery[]): Promise<void>;
  findDueConsumers(consumers: string[], options?: TReadOptions): Promise<string[]>;
  findOldestPendingAgeSeconds(options?: TReadOptions): Promise<TOldestPendingAge[]>;
  claimBatch(consumer: string, limit: number): Promise<OutboxClaim>;
  extendClaim(claim: OutboxClaim): Promise<void>;
  // Returns how many entries the claim still held. One statement per outcome, so call it in a transaction.
  saveSettled(claim: OutboxClaim): Promise<number>;
  // Locks the rows until the transaction ends, so only call it inside one.
  lockStaleClaims(input: { thresholdMs: number; limit: number }): Promise<OutboxEntry[]>;
  saveExpired(entries: OutboxEntry[]): Promise<void>;
  deleteTerminalOlderThan(input: { deliveredBefore: Date; failedBefore: Date; batchSize: number }): Promise<number>;
};
