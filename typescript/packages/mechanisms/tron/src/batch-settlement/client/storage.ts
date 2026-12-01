/**
 * Client-side channel fields mirrored from PAYMENT-RESPONSE / recovery flows.
 */
export interface BatchSettlementClientContext {
  /** Current cumulative amount charged by the server for this channel */
  chargedCumulativeAmount?: string;
  /** Highest cumulative amount backed by a local voucher or confirmed on-chain state. */
  authorizedCumulativeAmount?: string;
  /** Current onchain channel balance */
  balance?: string;
  /** Total claimed onchain */
  totalClaimed?: string;
  /** Latest client-signed maxClaimableAmount cap (after corrective recovery, optional) */
  signedMaxClaimable?: string;
  /** Client voucher signature for {@link signedMaxClaimable} (optional) */
  signature?: `0x${string}`;
}

export interface ClientChannelStorage {
  get(key: string): Promise<BatchSettlementClientContext | undefined>;
  set(key: string, context: BatchSettlementClientContext): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Atomically update the current record. Return it unchanged, replace it, or
   * return undefined to delete it. Shared backends should implement this
   * operation at the backend. The fallback serializes writes within a runtime
   * for clients that share the same storage instance.
   */
  updateChannel?(
    key: string,
    update: ClientChannelUpdate,
  ): Promise<BatchSettlementClientContext | undefined>;
}

type ClientChannelUpdate = (
  current: BatchSettlementClientContext | undefined,
) => BatchSettlementClientContext | undefined;

const storageLocks = new WeakMap<ClientChannelStorage, Map<string, Promise<unknown>>>();

/**
 * Applies a client channel mutation against the latest record.
 *
 * @param storage - Backend that owns the channel.
 * @param key - Lowercased channel ID.
 * @param update - Synchronous mutation of the current record.
 * @returns The channel left by the mutation, if any.
 */
export async function updateClientChannel(
  storage: ClientChannelStorage,
  key: string,
  update: ClientChannelUpdate,
): Promise<BatchSettlementClientContext | undefined> {
  if (storage.updateChannel) return storage.updateChannel(key, update);

  let locks = storageLocks.get(storage);
  if (!locks) {
    locks = new Map();
    storageLocks.set(storage, locks);
  }
  const previous = locks.get(key) ?? Promise.resolve();
  const mutation = previous
    .catch(() => {})
    .then(async () => {
      const current = await storage.get(key);
      const next = update(current);
      if (next !== current) {
        if (next) await storage.set(key, next);
        else await storage.delete(key);
      }
      return next;
    });
  locks.set(key, mutation);
  try {
    return await mutation;
  } finally {
    if (locks.get(key) === mutation) locks.delete(key);
  }
}

/**
 * Default in-memory {@link ClientChannelStorage} (channel records do not survive process restart).
 */
export class InMemoryClientChannelStorage implements ClientChannelStorage {
  private readonly channels = new Map<string, BatchSettlementClientContext>();

  /**
   * Returns the channel record for `key` if present.
   *
   * @param key - Channel storage key (channelId).
   * @returns Persisted context or undefined.
   */
  async get(key: string): Promise<BatchSettlementClientContext | undefined> {
    return this.channels.get(key);
  }

  /**
   * Stores or replaces the channel record for `key`.
   *
   * @param key - Channel storage key.
   * @param context - Channel fields to persist.
   * @returns Resolves when stored.
   */
  async set(key: string, context: BatchSettlementClientContext): Promise<void> {
    this.channels.set(key, context);
  }

  /**
   * Removes the channel record for `key` if it exists.
   *
   * @param key - Channel storage key.
   * @returns Resolves when removed.
   */
  async delete(key: string): Promise<void> {
    this.channels.delete(key);
  }
}
