import { createHash } from "node:crypto";

/**
 * Idempotent mutation receipt ledger & `Next:` action guidance formatter.
 *
 * Adapted from Orca `orchestration-mutation-receipt.ts` and `receipt-next-text.ts`:
 * - Retrying a mutating RPC or agent tool call with the same `clientRequestId` and identical
 *   canonical payload returns the original receipt without duplicating worktrees or workers.
 * - Reusing a `clientRequestId` with a different payload throws an explicit conflict error.
 * - Every tool/RPC receipt ends with an explicit `Next:` directive so LLMs never enter polling loops.
 */

export function withReceiptNext(text: string, nextStep?: string): string {
  return nextStep ? `${text}\nNext: ${nextStep}` : text;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = canonicalize(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function hashCanonicalPayload(method: string, payload: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify({ method, payload: canonicalize(payload) }))
    .digest("hex");
}

interface StoredMutationReceipt<T = unknown> {
  readonly payloadHash: string;
  readonly result: T;
  readonly recordedAt: number;
}

export class IdempotentReceiptLedger {
  private readonly entries = new Map<string, StoredMutationReceipt>();
  private readonly inFlight = new Map<string, { payloadHash: string; promise: Promise<unknown> }>();

  constructor(private readonly maxEntries = 256) {}

  async execute<T>(
    method: string,
    clientRequestId: string | undefined,
    payload: unknown,
    run: () => Promise<T>,
  ): Promise<T> {
    const trimmedId = clientRequestId?.trim();
    if (!trimmedId) {
      return run();
    }

    const key = `${method}::${trimmedId}`;
    const payloadHash = hashCanonicalPayload(method, payload);

    const existing = this.entries.get(key);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new Error(
          `Idempotency conflict: clientRequestId "${trimmedId}" was already used for "${method}" with different parameters.`,
        );
      }
      return existing.result as T;
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      if (pending.payloadHash !== payloadHash) {
        throw new Error(
          `Idempotency conflict: clientRequestId "${trimmedId}" is currently in flight for "${method}" with different parameters.`,
        );
      }
      return pending.promise as Promise<T>;
    }

    const promise = run().then(
      (result) => {
        this.inFlight.delete(key);
        if (this.entries.size >= this.maxEntries) {
          const oldestKey = this.entries.keys().next().value;
          if (oldestKey) this.entries.delete(oldestKey);
        }
        this.entries.set(key, {
          payloadHash,
          result,
          recordedAt: Date.now(),
        });
        return result;
      },
      (error) => {
        this.inFlight.delete(key);
        throw error;
      },
    );

    this.inFlight.set(key, { payloadHash, promise });
    return promise;
  }
}
