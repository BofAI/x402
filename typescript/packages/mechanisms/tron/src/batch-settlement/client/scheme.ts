import { assertTrc20ApprovalClientPrepared } from "../../exact/extensions";
import {
  SchemeNetworkClient,
  SchemeClientHooks,
  PaymentRequired,
  PaymentRequirements,
  PaymentPayload,
  PaymentPayloadResult,
  PaymentPayloadContext,
  SettleResponse,
} from "@x402/core/types";
import { ClientTronSigner } from "../../signer";
import { normalizeAddressForSigning } from "../../utils";
import { BATCH_SETTLEMENT_SCHEME } from "../../shared/batch-settlement/constants";
import { computeChannelId } from "../../shared/batch-settlement/utils";
import {
  BatchSettlementAssetTransferMethod,
  BatchSettlementVoucherPayload,
  ChannelConfig,
} from "../types";
import { createBatchSettlementEIP3009DepositPayload } from "./eip3009";
import { createBatchSettlementPermit2DepositPayload } from "./permit2";
import {
  type BatchSettlementDepositStrategy,
  type BatchSettlementDepositStrategyContext,
  type BatchSettlementDepositPolicy,
  type BatchSettlementTronSchemeOptions,
  depositAmountForRequest,
  resolveClientOptions,
  validateDepositPolicy,
} from "./config";
import { refundChannel, type RefundOptions } from "./refund";
import {
  type BatchSettlementClientDeps,
  buildChannelConfig,
  processSettleResponse,
  getAuthorizedChannel,
} from "./channel";
import { createBatchSettlementClientHooks } from "./hooks";
import { processCorrectivePaymentRequired } from "./recovery";
import { type ClientChannelStorage, updateClientChannel } from "./storage";
import { signVoucher } from "./voucher";
import { findDefaultAsset } from "../../shared/defaultAssets";
import { assertTronSpendCap } from "../../shared/spendControls";

export type { BatchSettlementClientContext } from "./storage";
export type {
  BatchSettlementDepositPolicy,
  BatchSettlementDepositStrategy,
  BatchSettlementDepositStrategyContext,
  BatchSettlementDepositStrategyResult,
  BatchSettlementTronSchemeOptions,
} from "./config";
export type { RefundOptions } from "./refund";

/**
 * Client-side implementation of the `batch-settlement` scheme for TRON networks.
 *
 * Builds payment payloads (deposit + voucher, or voucher-only), reconciles server
 * responses, handles corrective 402 resynchronisation, and supports cooperative
 * refunds.
 */
export class BatchSettlementTronScheme implements SchemeNetworkClient {
  readonly scheme = BATCH_SETTLEMENT_SCHEME;
  readonly findDefaultAsset = findDefaultAsset;

  readonly schemeHooks: SchemeClientHooks;

  private readonly storage: ClientChannelStorage;
  private readonly depositPolicy: BatchSettlementDepositPolicy | undefined;
  private readonly depositStrategy: BatchSettlementDepositStrategy | undefined;
  private readonly salt: `0x${string}`;
  private readonly payerAuthorizer: string | undefined;
  private readonly voucherSigner: ClientTronSigner | undefined;

  /**
   * Constructs a batched client scheme.
   *
   * @param signer - Client TRON wallet used for signing vouchers and deposit authorizations.
   * @param optionsOrPolicy - Either a full options object or a bare deposit-policy.
   */
  constructor(
    private readonly signer: ClientTronSigner,
    optionsOrPolicy?: BatchSettlementTronSchemeOptions | BatchSettlementDepositPolicy,
  ) {
    const { storage, depositPolicy, depositStrategy, salt, payerAuthorizer, voucherSigner } =
      resolveClientOptions(optionsOrPolicy);
    this.storage = storage;
    this.depositPolicy = depositPolicy;
    this.depositStrategy = depositStrategy;
    this.salt = salt;
    this.payerAuthorizer = payerAuthorizer;
    this.voucherSigner = voucherSigner;

    if (
      payerAuthorizer !== undefined &&
      voucherSigner !== undefined &&
      normalizeAddressForSigning(payerAuthorizer) !==
        normalizeAddressForSigning(voucherSigner.address)
    ) {
      throw new Error("payerAuthorizer address must match voucherSigner.address");
    }

    validateDepositPolicy(depositPolicy);
    this.schemeHooks = {
      ...createBatchSettlementClientHooks(this.deps()),
      onAfterPaymentCreation: assertTrc20ApprovalClientPrepared,
    };
  }

  /**
   * Creates the payment payload for a batched request (deposit+voucher or voucher-only).
   *
   * @param x402Version - Protocol version for the payload envelope.
   * @param paymentRequirements - Server payment requirements.
   * @param context - Optional extension context and resolved atomic spend cap.
   * @returns A {@link PaymentPayloadResult} ready to be sent as the `X-PAYMENT` header.
   */
  async createPaymentPayload(
    x402Version: number,
    paymentRequirements: PaymentRequirements,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    assertTronSpendCap(BigInt(paymentRequirements.amount), context?.maxAmountPerPayment);
    const deps = this.deps();
    const config = buildChannelConfig(deps, paymentRequirements);
    const channelId = computeChannelId(config, paymentRequirements.network);
    const key = channelId.toLowerCase();

    const batchedCtx = await getAuthorizedChannel(deps, paymentRequirements, channelId);

    const needsInitialDeposit = !batchedCtx.balance || batchedCtx.balance === "0";
    const baseCumulative = BigInt(batchedCtx.chargedCumulativeAmount ?? "0");
    const requestAmount = BigInt(paymentRequirements.amount);
    const maxClaimableAmount = (baseCumulative + requestAmount).toString();

    const currentBalance = BigInt(batchedCtx.balance ?? "0");
    const needsTopUp = !needsInitialDeposit && BigInt(maxClaimableAmount) > currentBalance;

    const depositAmount =
      needsInitialDeposit || needsTopUp
        ? await this.resolveDepositAmount({
            paymentRequirements,
            channelConfig: config,
            channelId,
            clientContext: batchedCtx,
            requestAmount: requestAmount.toString(),
            maxClaimableAmount,
            currentBalance: currentBalance.toString(),
            minimumDepositAmount: (BigInt(maxClaimableAmount) - currentBalance).toString(),
            depositAmount: depositAmountForRequest(this.depositPolicy, requestAmount),
          })
        : false;

    const payment =
      depositAmount === false
        ? await this.createVoucherPayload(
            x402Version,
            channelId,
            maxClaimableAmount,
            paymentRequirements.network,
            config,
          )
        : await this.createDepositPayload(
            x402Version,
            paymentRequirements,
            config,
            depositAmount,
            maxClaimableAmount,
            context,
          );

    await updateClientChannel(this.storage, key, current => {
      if (
        !current ||
        BigInt(maxClaimableAmount) <= BigInt(current.authorizedCumulativeAmount ?? "0")
      )
        return current;
      return { ...current, authorizedCumulativeAmount: maxClaimableAmount };
    });
    return payment;
  }

  /**
   * Sends a cooperative refund request.
   *
   * @param url - The route URL backing the channel to refund.
   * @param options - Optional `amount` (partial refund) and `fetch` override.
   * @returns The settle response describing the refund outcome.
   */
  async refund(url: string, options?: RefundOptions): Promise<SettleResponse> {
    return refundChannel(this.deps(), url, options);
  }

  /**
   * Updates local channel state from a settle response.
   *
   * @param settle - The parsed settle response from the server.
   * @param paymentPayload - The original payment required to reconcile the response.
   * @returns Resolves when local channel state has been updated.
   */
  async processSettleResponse(
    settle: SettleResponse,
    paymentPayload?: PaymentPayload,
  ): Promise<void> {
    return processSettleResponse(this.storage, settle, paymentPayload);
  }

  /**
   * Resyncs local channel state from a corrective 402 response.
   *
   * @param paymentRequired - The decoded 402 response body.
   * @returns `true` if local state was successfully resynced and a retry is warranted.
   */
  async processCorrectivePaymentRequired(paymentRequired: PaymentRequired): Promise<boolean> {
    return processCorrectivePaymentRequired(this.deps(), paymentRequired);
  }

  /**
   * Builds the immutable {@link ChannelConfig} for a given set of payment requirements.
   *
   * @param paymentRequirements - Server payment requirements for the channel.
   * @returns The channel config that uniquely identifies the payment channel.
   */
  buildChannelConfig(paymentRequirements: PaymentRequirements): ChannelConfig {
    return buildChannelConfig(this.deps(), paymentRequirements);
  }

  /**
   * Signs the deposit and the voucher for the requested transfer method.
   *
   * @param x402Version - Protocol version.
   * @param paymentRequirements - Terms for the deposit.
   * @param config - Immutable channel configuration.
   * @param depositAmount - Deposit amount in base units.
   * @param maxClaimableAmount - Authorized cumulative ceiling.
   * @param context - Payment extensions and resolved spend cap.
   * @returns The deposit payload.
   */
  private async createDepositPayload(
    x402Version: number,
    paymentRequirements: PaymentRequirements,
    config: ChannelConfig,
    depositAmount: string,
    maxClaimableAmount: string,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    assertTronSpendCap(BigInt(depositAmount), context?.maxAmountPerPayment);
    const assetTransferMethod =
      (paymentRequirements.extra?.assetTransferMethod as BatchSettlementAssetTransferMethod) ??
      "eip3009";

    if (assetTransferMethod === "permit2") {
      return createBatchSettlementPermit2DepositPayload(
        this.signer,
        x402Version,
        paymentRequirements,
        config,
        depositAmount,
        maxClaimableAmount,
        this.voucherSigner,
        context,
      );
    }
    if (assetTransferMethod !== "eip3009") {
      throw new Error(`unsupported batch-settlement assetTransferMethod: ${assetTransferMethod}`);
    }
    return createBatchSettlementEIP3009DepositPayload(
      this.signer,
      x402Version,
      paymentRequirements,
      config,
      depositAmount,
      maxClaimableAmount,
      this.voucherSigner,
    );
  }

  /**
   * Resolves the deposit amount after applying the optional custom strategy.
   *
   * @param context - Deposit attempt context exposed to the strategy.
   * @returns The deposit amount to sign, or `false` to skip this deposit attempt.
   */
  private async resolveDepositAmount(
    context: BatchSettlementDepositStrategyContext,
  ): Promise<string | false> {
    const strategyResult = await this.depositStrategy?.(context);
    if (strategyResult === false) return false;
    if (strategyResult === undefined) return context.depositAmount;

    const depositAmount = this.normalizeStrategyDepositAmount(strategyResult);
    if (BigInt(depositAmount) < BigInt(context.minimumDepositAmount)) {
      throw new Error(
        `depositStrategy returned ${depositAmount}, below required top-up ${context.minimumDepositAmount}`,
      );
    }
    return depositAmount;
  }

  /**
   * Normalizes and validates a strategy-provided base-unit deposit amount.
   *
   * @param value - Strategy-provided string or bigint amount.
   * @returns Normalized decimal string.
   */
  private normalizeStrategyDepositAmount(value: string | bigint): string {
    if (typeof value === "bigint") {
      if (value <= 0n)
        throw new Error("depositStrategy must return a positive integer deposit amount");
      return value.toString();
    }
    if (/^\d+$/.test(value) && BigInt(value) > 0n) return BigInt(value).toString();
    throw new Error("depositStrategy must return a positive integer deposit amount");
  }

  /**
   * Signs a voucher-only payment payload for the current channel.
   *
   * @param x402Version - Protocol version for the payload envelope.
   * @param channelId - Channel identifier for the voucher.
   * @param maxClaimableAmount - Cumulative ceiling for the voucher.
   * @param network - CAIP-2 network identifier.
   * @param config - Immutable channel configuration.
   * @returns Voucher-only payment payload.
   */
  private async createVoucherPayload(
    x402Version: number,
    channelId: `0x${string}`,
    maxClaimableAmount: string,
    network: string,
    config: ChannelConfig,
  ): Promise<PaymentPayloadResult> {
    const voucherSigner = this.voucherSigner ?? this.signer;
    const voucher = await signVoucher(voucherSigner, channelId, maxClaimableAmount, network);

    const payload: BatchSettlementVoucherPayload = {
      type: "voucher",
      channelConfig: config,
      voucher,
    };

    return { x402Version, payload };
  }

  /**
   * Bundles the class state into the {@link BatchSettlementClientDeps} shape.
   *
   * @returns Client deps wrapping the scheme's own signer and storage.
   */
  private deps(): BatchSettlementClientDeps {
    return {
      signer: this.signer,
      storage: this.storage,
      salt: this.salt,
      payerAuthorizer: this.payerAuthorizer,
      voucherSigner: this.voucherSigner,
    };
  }
}
