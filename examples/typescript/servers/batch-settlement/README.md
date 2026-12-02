# TRON batch-settlement server

Protects GET /weather on port 4041 and runs the TRON channel manager. It claims vouchers, settles payments, and flushes on SIGINT. The example runs without a receiver signing key. To enable cooperative or automatic refunds, configure the scheme with a receiver-controlled `receiverAuthorizerSigner` before enabling the refund timer. Existing channels require signatures from the authorizer already bound to those channels.

From `examples/typescript`:

```sh
cp .env-batch.example .env-batch
# Fill in the scenario configuration.
pnpm dev:batch-server
```

`TRON_NETWORK` selects the network and defaults to Nile. Ordinary Permit2 Approval requires payer TRX.

See the [TRON scenario guide](../../README.md) for the other roles and prerequisites.
Use the [official examples](https://github.com/x402-foundation/x402/tree/main/examples/typescript)
for generic framework and upstream-chain setup.
