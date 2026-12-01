import type { PaymentResponseContext } from "@x402/core/client";
import type { SchemeClientHooks } from "@x402/core/types";
import { tronNetworksEqual } from "../../network";
import { isBatchSettlementRefundPayload } from "../types";
import type { BatchSettlementClientDeps } from "./channel";
import { processSettleResponse, updateChannelAfterRefund } from "./channel";
import { processCorrectivePaymentRequired } from "./recovery";

/**
 * Creates storage-aware client hooks for batch-settlement payment responses.
 *
 * @param deps - Client identity and storage inputs.
 * @returns Scheme hooks for response reconciliation and corrective recovery.
 */
export function createBatchSettlementClientHooks(
  deps: BatchSettlementClientDeps,
): SchemeClientHooks {
  return {
    onPaymentResponse: ctx => handleBatchSettlementPaymentResponse(deps, ctx),
  };
}

/**
 * Reconciles batch-settlement client state after a paid request or refund attempt.
 *
 * @param deps - Client identity and storage inputs.
 * @param ctx - Core payment response context.
 * @returns A recovery signal when corrective recovery succeeds.
 */
export async function handleBatchSettlementPaymentResponse(
  deps: BatchSettlementClientDeps,
  ctx: PaymentResponseContext,
): Promise<void | { recovered: true }> {
  if (ctx.settleResponse) {
    if (
      ctx.settleResponse.success !== true ||
      typeof ctx.settleResponse.network !== "string" ||
      !tronNetworksEqual(ctx.settleResponse.network, ctx.requirements.network)
    )
      return;
    const payload = ctx.paymentPayload.payload;
    if (isBatchSettlementRefundPayload(payload)) {
      const extra = ctx.settleResponse.extra ?? {};
      if (extra.channelState !== undefined) {
        await updateChannelAfterRefund(
          deps.storage,
          payload.voucher.channelId.toLowerCase(),
          extra,
        );
      }
      return;
    }

    await processSettleResponse(deps.storage, ctx.settleResponse, ctx.paymentPayload);
    return;
  }

  if (ctx.paymentRequired) {
    const recovered = await processCorrectivePaymentRequired(deps, ctx.paymentRequired);
    return recovered ? { recovered: true } : undefined;
  }
}
