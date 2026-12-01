import { readTronContract } from "../../signer";
import { decodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import type { ClientTronSigner } from "../../signer";
import { tronNetworksEqual } from "../../network";
import { normalizeAddressForSigning } from "../../utils";
import { isUint256 } from "../../shared/validation";
import { batchSettlementABI } from "../../shared/batch-settlement/abi";
import {
  getBatchSettlementAddress,
  MIN_WITHDRAW_DELAY,
  BATCH_SETTLEMENT_SCHEME,
} from "../../shared/batch-settlement/constants";
import { computeChannelId } from "../../shared/batch-settlement/utils";
import type {
  BatchSettlementPaymentRequirementsExtra,
  BatchSettlementPaymentResponseExtra,
  ChannelConfig,
} from "../types";
import {
  isBatchSettlementDepositPayload,
  isBatchSettlementRefundPayload,
  isBatchSettlementVoucherPayload,
} from "../types";
import { toBigInt } from "../facilitator/utils";
import type { BatchSettlementClientContext, ClientChannelStorage } from "./storage";
import { updateClientChannel } from "./storage";

const abi = batchSettlementABI as unknown as readonly Record<string, unknown>[];
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

type ResponseChannelState = NonNullable<BatchSettlementPaymentResponseExtra["channelState"]>;

/**
 * Reads the nested channel state from a settlement response extra object.
 *
 * @param extra - Settlement response extra fields.
 * @returns Channel state fields, or undefined when absent.
 */
function readResponseChannelState(
  extra: Record<string, unknown>,
): ResponseChannelState | undefined {
  const channelState = extra.channelState;
  if (typeof channelState !== "object" || channelState === null) return undefined;
  const { channelId } = channelState as Partial<ResponseChannelState>;
  if (typeof channelId !== "string" || !/^0x[0-9a-f]{64}$/i.test(channelId)) return undefined;
  return channelState as ResponseChannelState;
}

/**
 * Runtime dependency bag shared by every storage-bound client helper.
 */
export interface BatchSettlementClientDeps {
  signer: ClientTronSigner;
  storage: ClientChannelStorage;
  salt: `0x${string}`;
  payerAuthorizer?: string;
  voucherSigner?: ClientTronSigner;
}

/**
 * Constructs the immutable {@link ChannelConfig} from payment requirements and a
 * client deps bag (signer, salt, optional payerAuthorizer / voucherSigner).
 *
 * @param deps - Client identity inputs.
 * @param paymentRequirements - Server payment requirements providing receiver, asset, and extra.
 * @returns The ChannelConfig that uniquely identifies this payment channel.
 */
export function buildChannelConfig(
  deps: BatchSettlementClientDeps,
  paymentRequirements: PaymentRequirements,
): ChannelConfig {
  const extra = paymentRequirements.extra as
    | Partial<BatchSettlementPaymentRequirementsExtra>
    | undefined;
  const receiverAuthorizer = extra?.receiverAuthorizer;
  if (!receiverAuthorizer || normalizeAddressForSigning(receiverAuthorizer) === ZERO_ADDRESS) {
    throw new Error("Payment requirements must include a non-zero extra.receiverAuthorizer");
  }

  return {
    payer: normalizeAddressForSigning(deps.signer.address),
    payerAuthorizer: normalizeAddressForSigning(
      deps.payerAuthorizer ?? deps.voucherSigner?.address ?? deps.signer.address,
    ),
    receiver: normalizeAddressForSigning(paymentRequirements.payTo),
    receiverAuthorizer: normalizeAddressForSigning(receiverAuthorizer),
    token: normalizeAddressForSigning(paymentRequirements.asset),
    withdrawDelay:
      typeof extra?.withdrawDelay === "number" ? extra.withdrawDelay : MIN_WITHDRAW_DELAY,
    salt: deps.salt,
  };
}

/**
 * Updates local channel state from a parsed `SettleResponse`.
 *
 * @param storage - Client channel storage.
 * @param settle - The parsed settle response.
 * @param paymentPayload - The original payment sent to the resource server.
 *   Without it the response cannot be reconciled.
 */
export async function processSettleResponse(
  storage: ClientChannelStorage,
  settle: SettleResponse,
  paymentPayload?: PaymentPayload,
): Promise<void> {
  if (
    settle.success !== true ||
    paymentPayload?.accepted?.scheme !== BATCH_SETTLEMENT_SCHEME ||
    typeof paymentPayload.accepted.network !== "string" ||
    typeof settle.network !== "string" ||
    !tronNetworksEqual(settle.network, paymentPayload.accepted.network)
  )
    return;
  const payload = paymentPayload.payload;
  if (isBatchSettlementRefundPayload(payload)) {
    await updateChannelAfterRefund(
      storage,
      payload.voucher.channelId.toLowerCase(),
      settle.extra ?? {},
    );
    return;
  }
  if (!isBatchSettlementDepositPayload(payload) && !isBatchSettlementVoucherPayload(payload))
    return;
  const { voucher } = payload;
  const channelState = readResponseChannelState(settle.extra ?? {});
  if (!channelState) return;

  const key = voucher.channelId.toLowerCase();
  if (channelState.channelId.toLowerCase() !== key) return;
  const { chargedCumulativeAmount, balance, totalClaimed } = channelState;
  await updateClientChannel(storage, key, current => {
    if (!current || !isUint256(current.authorizedCumulativeAmount)) return current;

    const next = { ...current };
    if (chargedCumulativeAmount !== undefined) {
      const previousCharged = current.chargedCumulativeAmount ?? "0";
      if (
        !isUint256(chargedCumulativeAmount) ||
        !isUint256(previousCharged) ||
        BigInt(chargedCumulativeAmount) > BigInt(voucher.maxClaimableAmount) ||
        BigInt(chargedCumulativeAmount) > BigInt(current.authorizedCumulativeAmount) ||
        BigInt(chargedCumulativeAmount) < BigInt(previousCharged)
      )
        return current;
      next.chargedCumulativeAmount = BigInt(chargedCumulativeAmount).toString();
    }
    if (isUint256(balance)) next.balance = BigInt(balance).toString();
    if (isUint256(totalClaimed)) next.totalClaimed = BigInt(totalClaimed).toString();
    return next;
  });
}

/**
 * Reconciles local channel state with the outcome of a cooperative refund.
 *
 * @param storage - Client channel storage.
 * @param channelKey - Lowercased channel id used as the storage key.
 * @param settleExtra - The `extra` block from the refund settle response.
 */
export async function updateChannelAfterRefund(
  storage: ClientChannelStorage,
  channelKey: string,
  settleExtra: Record<string, unknown>,
): Promise<void> {
  const channelState = readResponseChannelState(settleExtra);
  if (
    !channelState ||
    channelState.channelId.toLowerCase() !== channelKey ||
    !isUint256(channelState.balance)
  )
    return;

  const balanceAfter = BigInt(channelState.balance);
  await updateClientChannel(storage, channelKey, current => {
    if (!current || balanceAfter === 0n) return undefined;
    const next = { ...current, balance: balanceAfter.toString() };
    if (isUint256(channelState.totalClaimed))
      next.totalClaimed = BigInt(channelState.totalClaimed).toString();
    return next;
  });
}

/**
 * Processes the `PAYMENT-RESPONSE` header after a successful request.
 *
 * @param storage - Client channel storage.
 * @param getHeader - Function to retrieve a response header by name.
 * @param paymentPayload - The original payment required to reconcile the response.
 */
export async function processPaymentResponse(
  storage: ClientChannelStorage,
  getHeader: (name: string) => string | null | undefined,
  paymentPayload?: PaymentPayload,
): Promise<void> {
  if (!paymentPayload) return;
  const raw = getHeader("PAYMENT-RESPONSE");
  if (!raw) return;
  const settle = decodePaymentResponseHeader(raw);
  await processSettleResponse(storage, settle, paymentPayload);
}

/**
 * Re-reads legacy records whose cumulative value lacks a local authorization bound.
 *
 * @param deps - Client signer and storage.
 * @param requirements - Payment requirements for the channel.
 * @param channelId - Locally computed channel identifier.
 * @returns Bounded channel state for signing a new voucher.
 */
export async function getAuthorizedChannel(
  deps: BatchSettlementClientDeps,
  requirements: PaymentRequirements,
  channelId: `0x${string}`,
): Promise<BatchSettlementClientContext> {
  const key = channelId.toLowerCase();
  const stored = await deps.storage.get(key);
  if (isAuthorizedChannel(stored)) return stored;

  const recovered = await readChannelContext(deps.signer, channelId, requirements.network);
  const latest = await updateClientChannel(deps.storage, key, current =>
    isAuthorizedChannel(current) ? current : recovered,
  );
  return latest ?? recovered;
}

/**
 * Checks whether a cached channel has a usable local authorization bound.
 *
 * @param stored - Cached channel state, if present.
 * @returns Whether the charged amount fits the recorded authorization.
 */
function isAuthorizedChannel(
  stored: BatchSettlementClientContext | undefined,
): stored is BatchSettlementClientContext {
  const charged = stored?.chargedCumulativeAmount ?? "0";
  return (
    stored !== undefined &&
    isUint256(stored.authorizedCumulativeAmount) &&
    isUint256(charged) &&
    BigInt(charged) <= BigInt(stored.authorizedCumulativeAmount)
  );
}

/**
 * Persists a recovered snapshot while retaining the highest local authorization.
 *
 * @param storage - Client channel storage.
 * @param key - Lowercased channel ID.
 * @param recovered - State verified by the recovery path.
 * @returns The reconciled stored channel.
 */
export async function saveRecoveredChannel(
  storage: ClientChannelStorage,
  key: string,
  recovered: BatchSettlementClientContext,
): Promise<BatchSettlementClientContext> {
  const latest = await updateClientChannel(storage, key, current => {
    const authorized = current?.authorizedCumulativeAmount;
    if (
      isUint256(authorized) &&
      BigInt(authorized) > BigInt(recovered.authorizedCumulativeAmount ?? "0")
    )
      return { ...recovered, authorizedCumulativeAmount: authorized };
    return recovered;
  });
  return latest ?? recovered;
}

/**
 * Recovers a channel record from onchain state (useful after a cold start).
 *
 * @param deps - Signer + storage + identity inputs.
 * @param paymentRequirements - Server payment requirements used to derive the ChannelConfig.
 * @returns The recovered client context.
 */
export async function recoverChannel(
  deps: BatchSettlementClientDeps,
  paymentRequirements: PaymentRequirements,
): Promise<BatchSettlementClientContext> {
  const config = buildChannelConfig(deps, paymentRequirements);
  const channelId = computeChannelId(config, paymentRequirements.network);
  const ctx = await readChannelContext(deps.signer, channelId, paymentRequirements.network);
  return saveRecoveredChannel(deps.storage, channelId.toLowerCase(), ctx);
}

/**
 * Builds client channel state from the confirmed onchain balance and claim total.
 *
 * @param signer - Client signer with contract read access.
 * @param channelId - ID of the channel to read.
 * @param network - Network where the channel is deployed.
 * @returns The confirmed channel snapshot.
 */
async function readChannelContext(
  signer: ClientTronSigner,
  channelId: `0x${string}`,
  network: string,
): Promise<BatchSettlementClientContext> {
  const [chBalance, chTotalClaimed] = await readChannelBalanceAndTotalClaimed(
    signer,
    channelId,
    network,
  );
  return {
    chargedCumulativeAmount: chTotalClaimed.toString(),
    authorizedCumulativeAmount: chTotalClaimed.toString(),
    balance: chBalance.toString(),
    totalClaimed: chTotalClaimed.toString(),
  };
}

/**
 * Reads `channels(channelId)` returning `[balance, totalClaimed]`.
 *
 * @param signer - Signer providing `readContract`.
 * @param channelId - The `bytes32` channel id to query.
 * @param network - CAIP-2 network identifier.
 * @returns Tuple of `[balance, totalClaimed]` as bigints.
 */
export async function readChannelBalanceAndTotalClaimed(
  signer: ClientTronSigner,
  channelId: `0x${string}`,
  network: string,
): Promise<[bigint, bigint]> {
  const result = await readTronContract(signer, {
    address: getBatchSettlementAddress(network),
    abi,
    functionName: "channels",
    args: [channelId],
  });
  if (Array.isArray(result)) return [toBigInt(result[0]), toBigInt(result[1])];
  const obj = result as Record<string, unknown>;
  return [toBigInt(obj.balance ?? obj["0"]), toBigInt(obj.totalClaimed ?? obj["1"])];
}

/**
 * Returns whether a local channel record exists for the given channel.
 *
 * @param storage - Client channel storage.
 * @param channelId - The channel identifier to check.
 * @returns `true` when a channel record is stored.
 */
export async function hasChannel(
  storage: ClientChannelStorage,
  channelId: string,
): Promise<boolean> {
  return (await storage.get(channelId.toLowerCase())) !== undefined;
}

/**
 * Returns the local channel context for a channel, if present.
 *
 * @param storage - Client channel storage.
 * @param channelId - The channel identifier.
 * @returns Stored context or `undefined`.
 */
export async function getChannel(
  storage: ClientChannelStorage,
  channelId: string,
): Promise<BatchSettlementClientContext | undefined> {
  return storage.get(channelId.toLowerCase());
}
