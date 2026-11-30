# BoundPay Agent

An accounts-receivable operator has an invoice and a USDC transaction hash. The payment may be short, bundled with other transfers, returned within the same transaction, or already claimed by another invoice. BoundPay checks the claim and retains the evidence used to reach its decision.

The operator delegates a small budget to Qwen for a named transaction and seller. Qwen can call the seller’s x402 API for a transfer summary, buy individual transfer logs when needed, or refer the case to an operator. A contract wallet enforces product, merchant, amount, expiration and revocation at settlement. The ledger records a match only after independently checking the canonical, finalized token receipt and reserving its unique log index.

The V2 wallet holds the detailed-report allowance until the principal accepts the signed summary. A paid task whose HTTP replies are lost appears in the buyer’s delivery records. The recovery endpoint retrieves the original receipt using a delivery access signature. The local coursework demonstration runs Qwen and compares both wallet versions. V2's main case and revocation control are also deployed on Base Sepolia. [V2 finance report](evidence/v2/local/receipts/receipts.html)

## Install and run the tests

From the repository root with Node.js 24, run:

```sh
npm ci --ignore-scripts
node scripts/compile.mjs --check
npm test
```

The compile check rebuilds the contracts in memory and compares them with the checked-in artifact. To update the artifact after editing a contract, run `node scripts/compile.mjs`. The test suite runs against a local EVM using local HTTP and RPC ports. It requires no funded wallet or model weights. On Windows, use `npm.cmd` if PowerShell blocks the npm script wrapper.

## Reproduce the end-to-end experiment

Install Ollama and download the [Qwen3-4B-Instruct-2507 Q4_K_M GGUF](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF). In PowerShell 7 on Windows, replace the example paths below with your Ollama executable and GGUF file:

```powershell
./scripts/start-qwen.ps1 -OllamaPath 'C:/tools/ollama/ollama.exe' -ModelPath 'C:/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf'
node scripts/acceptance-demo.mjs
```

On macOS or Linux, start the server with `OLLAMA_HOST=127.0.0.1:11435 ollama serve`. In a second terminal, set `OLLAMA_HOST=127.0.0.1:11435` for the Ollama client and import the GGUF with `ollama create boundpay-qwen3-4b:2507-q4km -f Modelfile`. Put the absolute GGUF path in the Modelfile's `FROM` line and add `PARAMETER num_ctx 4096`, `PARAMETER temperature 0` and `PARAMETER seed 11`. Then run `node scripts/acceptance-demo.mjs`.

The acceptance demo runs the V2 workflow and its V1 and direct-RPC controls. The buyer and merchant use x402 over local HTTP and settle with a test token on the local EVM. Use `npm run demo` for the separate invoice demonstration below.

The default demo runs Qwen on two local EVM cases. One direct transfer matches a 12.50 USDC invoice after a 0.001 test USDC summary. A batch contains 12.50 and 7.00 transfers between the same parties. On the same batch, one instruction requests human review and another authorizes Qwen to obtain line evidence. The latter pays 0.005 more. The merchant drops a paid reply in each case. Both cases reopen their saved ledger with the merchant offline, verify the original evidence and reject a duplicate invoice allocation. A separate 15.00 invoice against the 12.50 transfer comes back 2.50 short. [Invoice experiment and model decisions](evidence/invoice-local.json) · [Regression results](evidence/task-wallet-tests.tap)

`npm run demo:policy` reproduces the independent budget-review, revocation and paid-retrieval experiment. [Policy experiment](evidence/task-wallet-local.json)

### Reconcile a public source transaction on a local fork

`node scripts/base-fork.mjs --invoice` replays a public Base Sepolia transaction with eight USDC transfers. A sample claim for 196.355427 USDC names one incoming transfer. The payee also sent 196.355427 in the same transaction. The signed summary records zero net inflow and the ledger leaves the invoice open. The invoice is a test fixture. The source transaction is public. Qwen’s investigation fee settles on the local fork using Circle’s deployed token code. [Source transaction](https://sepolia.basescan.org/tx/0x1805fa97b25cf29891358f371ef006472a119725d28b1e43ba979b35d84ac1d6) · [Sample invoice](evidence/sample-invoice.json) · [Fork experiment](evidence/invoice-fork.json)

### Check an operator invoice

Start the merchant for the case and set the invoice’s chain, token and transaction to the values authorized by its wallet. The sample file shows the payer, payee, decimal USDC amount, unique operator reference and audit-purchase permission. Use a string for the amount. The agent can request human review under the operator’s natural-language instruction. Setting `allowDetailed` to false blocks an extra purchase regardless of model output.

```powershell
npm.cmd run case -- check-invoice INVOICE.json
npm.cmd run case -- invoices
npm.cmd run case -- invoice-evidence INVOICE_REFERENCE
```

The buyer stores invoices and signed deliveries in one shared SQLite database across its case directories. `CASE_INVOICE_DB` sets its path. Concurrent workers must use the same ledger to prevent double allocation. Direct transfers, underpayments, overpayments and unique lines in a batch have separate outcomes. Identical candidate lines, split payments and mixed inflows and outflows require operator review. A missing finality confirmation leaves the case pending. Rerunning the same invoice uses its saved purchase evidence.

The merchant persists report bytes before charging and stores the signed receipt before responding. Back up its `CASE_DELIVERY_DB` database. When it is missing for a previously paid task, the merchant reports the missing archive. A verified saved delivery can be reimported with `npm run case -- restore-delivery DELIVERY.json`. The evidence export provides each such object in its `deliveries` array. To share one merchant and gas signer across several cases on the same origin, use `npm run case -- serve SECOND_MANIFEST.json THIRD_MANIFEST.json`. Each case keeps its own budget and nonces.

## Finance receipts and retry audit

The original finance report traces invoices and recovered deliveries to their service-fee transactions. The original three case wallets recorded five distinct settlements totaling 0.013 test USDC. The V2 export adds the agent, task intent, invoice amount source and the acceptance transaction. [Original report](evidence/commercial/receipts/receipts.html) · [V2 report](evidence/v2/local/receipts/receipts.html) · [V2 structured receipts](evidence/v2/local/receipts/receipts.json)

```powershell
npm.cmd run finance:receipts
npm.cmd run finance:receipts -- --invoices PATH_TO_INVOICE_RUN.json --policy PATH_TO_POLICY_RUN.json --out .boundpay/finance
npm.cmd run finance:receipts -- --workflow evidence/v2/local/acceptance-run.json --out .boundpay/finance-v2
```

The default input is the bundled pair of records. For fresh inputs, use the paths printed by `npm run demo` and `npm run demo:policy`. The command writes `receipts.html` and `receipts.json` to the output directory. It verifies saved merchant signatures offline and reconciles the payments to each wallet snapshot. The subject transfer identifies the receivable. A separate transaction pays the merchant. Reusing a paid report adds zero to the settlement total. [Commercial validation and accounting notes](docs/commercial-validation.md)

## What the chain enforces

| Team decision | Contract behaviour |
| --- | --- |
| Authorize one investigation | Deployment fixes the owner, agent, chain, source transaction, service origin, merchant, two product prices, expiry and lifetime ceiling. The intent and product index determine each payment nonce. |
| Fund triage before investigation | Initially 1,000 micro-USDC is available. V2 requires the principal to accept the paid summary before another 5,000 becomes available. V1 unlocks that amount when the token consumes the summary nonce. Total authority is bounded at 6,000 and each call at 5,000 by default. |
| Change the spending decision | An owner transaction can lower or restore the review limit within the original ceiling. Revocation permanently stops new settlements. The contract checks current policy even for a previously signed payment. |
| Recover delivery | Repeated orders for one case and product use the same nonce across transport failures, new order IDs and restarts. The merchant looks for the original token event, verifies the transfer and signs a receipt binding task, transaction and content hash. |
| Audit a purchase | Read the owner and policy directly from the wallet, check the token events, and verify the merchant receipt. Local SQLite separately records model proposals, declines and retrievals. A model explanation failure does not roll back payment. |

The broker has no treasury signing key in this workflow. The agent signs an exact USDC authorization, and the token calls ERC-1271 on the wallet at settlement. The owner can withdraw unused funds. Case wallets carry USDC only. The merchant-side relay pays gas. Run owner, agent and merchant with separate OS credentials in a shared deployment. Giving a process read access to all three private keys defeats this separation. A compromised agent can still buy the two permitted reports up to the owner's ceiling. The chain proves payment for the identified task. The merchant's signature identifies who attested to the delivered content.

## Public deployment

The V2 main wallet and separate revocation control are public on Base Sepolia. The deployment records include the constructor arguments, bytecode hashes and opening budgets. [V2 public experiment and transaction links](evidence/v2/base-sepolia/README.md)

The earlier V1 wallet was deployed at block 61681852. Compare its creation transaction with the compiled artifact and inspect the opening budget from its public manifest.

```powershell
node scripts/verify-deployment.mjs evidence/case-sepolia-manifest.json
node src/chain/inspect.mjs evidence/case-sepolia-manifest.json 61681852 --table
```

[Deployment transaction](https://sepolia.basescan.org/tx/0x660a9f4181ead0e79bf0dd6f81e9998dc7a560bd409a5465652bc63ab4c94f28) · [Public case wallet](https://sepolia.basescan.org/address/0x5c1Fc80d2E047F0776669331054F85bB71b1a0fa) · [Verified constructor and opening authorization](evidence/task-wallet-deployment.json)

## Optional Base Sepolia reproduction

The default source is the recorded Base Sepolia transfer. Pass an alternative transaction hash to `deploy` to investigate a successful receipt with one or more transfers emitted by the configured USDC contract. The server reads the token logs from the RPC. Choose a fresh `CASE_DIR` for each case. Keep its deployment journal when restarting. Set `CASE_ORIGIN` before deployment. The operator's default is a local HTTP origin. Use a TLS reverse proxy for a shared merchant. `BASE_SEPOLIA_RPC` selects the RPC endpoint.

Start the local Ollama service, then create the Base Sepolia test accounts:

```powershell
node src/cli.mjs init sepolia
```

Fund the generated principal with Base Sepolia test ETH and the payer with at least 0.006 test USDC for this default case. Use the same project directory in both terminals. Keep generated identities and journals under the ignored `.boundpay/` directory. If you configure custom key files, keep them outside the repository.

```powershell
npm.cmd run case -- deploy
npm.cmd run case -- fund
npm.cmd run case -- serve
# In another terminal
node src/chain/cli.mjs buy triage-01 "Buy a summary of this transfer" | Set-Content -Encoding utf8NoBOM .boundpay/summary.json
# Wait for settlement finality on Base Sepolia
npm.cmd run case -- accept-summary .boundpay/summary.json
npm.cmd run case -- review 2000
npm.cmd run case -- audit
npm.cmd run case -- review 6000
npm.cmd run case -- buy audit-01 "Buy the detailed audit of this transfer"
npm.cmd run case -- revoke
node src/chain/inspect.mjs .boundpay/case-sepolia/manifest.json
```

Use `case -- disputes` to refresh buyer-side payment observations, or add `--offline` to view the stored records. Use `case -- recover transfer_summary` to retrieve the original signed report. For a finance snapshot, save the JSON from `node src/chain/cli.mjs audit` and pass its file as `--case FILE` to `npm run finance:receipts`. Use distinct wallet snapshots in one export.

For a public reproduction, initialize the Base Sepolia test identities, fund the principal with test ETH and the payer with at least 0.007 test USDC, then run `node scripts/acceptance-demo.mjs --sepolia`. The script creates a fresh case directory for each wallet. Repeat the same command from the same workspace to resume. A complete run records the purchase workflow and a separate funded revocation control. [Base faucet guide](https://docs.base.org/get-started/get-funds) · [Circle test USDC faucet](https://faucet.circle.com/)

Deploy uses the principal's test ETH. Fund deposits the wallet's configured lifetime cap from the funding wallet (0.006 test USDC by default) and allocates 0.00005 test ETH to the isolated merchant relay. Deploy and fund journal signed transactions before broadcast. Repeating either command resumes the same transactions. The role key paths can be mounted individually with `CASE_PRINCIPAL_KEY_FILE`, `CASE_PAYER_KEY_FILE`, `CASE_AGENT_KEY_FILE` and `CASE_MERCHANT_KEY_FILE`; each file is JSON with a key field. The merchant needs only its own signing key, the public role addresses, manifest and RPC. The observer command needs only the public manifest. Keep the per-order ID stable when retrying a user request.

For a custom scope, run `npm run case -- deploy SUBJECT_HASH POLICY.json`. The optional JSON accepts integer `initial`, `afterSummary`, `hardLimit`, `perCall` in micro-USDC and `allowedProducts` (1 summary, 2 audit, 3 both). For example, a summary-only task can allow a single summary even when its owner deposits more than the fee. The contract enforces the product mask independently of the balance.

The archived invoice comparison used identical local wallet snapshots to check an incorrect signed amount, two equal-value transfers and a genuine underpayment. `node scripts/compare-invoice-controls.mjs` requires Git, tar and the original handoff commit `603dd7b`. A checkout of this source snapshot can inspect the recorded comparison and exercise the current controls with `npm test`. [Recorded outcomes](evidence/v2/local/invoice-controls.json)

### Invoice-aware budget review

The owner command `accept-summary` independently rebuilds the summary from finalized USDC logs before requesting acceptance. A mismatched amount, party, transfer count or source block prevents acceptance even when the merchant receipt signature is valid. Configure the owner's `BASE_SEPOLIA_RPC` independently of the merchant service.

To apply the invoice budget rule, use a fresh `CASE_DIR` and run `npm run case -- deploy SUBJECT_HASH POLICY.json INVOICE.json` with a two-product policy (`{}` selects the defaults). The deployment plan records the owner-provided invoice terms. `INVOICE.json` uses the same fields as `check-invoice` and may set `requireSignedDetail` to true when the operator needs a supplier-signed line item as evidence. That setting requires `allowDetailed` to be true as well. Keep the plan in the owner's case directory.

Run `case -- accept-summary DELIVERY.json` after finality. With a bound invoice, the command checks the signed summary and the finalized source receipt before signing any transaction. A usable summary or a unique on-chain line is enough for an ordinary investigation. A missing match, mismatched amount, mixed cashflow or ambiguous match also holds the budget. The command returns its reason and the observed available budget. It submits an acceptance transaction only when the summary omits the exact line, the chain proves one unique match and the invoice terms require supplier-signed detail. An operator can use the returned log index for review. The wallet enforces the acceptance and spending limits while the owner's tool applies the invoice rules. Historical wallets and their transactions retain their recorded state.

An invoice can also set `maxReportFeeBps` to an integer between 0 and 10,000. For example, 5 means 0.05% for all report fees combined, excluding gas. Before deployment, the owner tool caps the wallet's lifetime limit at the lesser of the original ceiling and the invoice amount times this ratio, rounded down to micro-USDC. If that cannot cover the summary, deployment stops. The operator may subsequently tighten or restore the review limit within the contract ceiling. When a signed detail is necessary, the acceptance decision records the ceiling, summary already paid and remaining fee allowance. A 7 USDC invoice at 5 basis points leaves 0.0025 after a 0.001 summary, below the 0.005 detail price. The same policy on 12.50 USDC leaves 0.005 under the default 0.006 hard ceiling. This setting applies to newly deployed bound invoice wallets.

Run `node scripts/verify-invoice-budget.mjs` for a read-only verification of both budget outcomes and both invoice controls on Base Sepolia. [Public test evidence](evidence/v2/base-sepolia/invoice-budget.json)

Run `node scripts/verify-public-workflow.mjs` to check the finalized recovery and revocation workflow, the failed over-budget payment after acceptance and funding, and the repeated acceptance. Run `node scripts/replay-public-finance.mjs` to reconcile the confirmed payments and validate the finance reports. Add `--out .boundpay/finance-public` to regenerate both reports. [Supplemental public results](evidence/v2/base-sepolia/README.md#补充公网验证)

### Merchant isolation and recovery tests

After deploying and funding the case, `docker compose up --build merchant` starts the relay. The container receives three read-only files: the public case manifest, public addresses and the merchant key. The owner, funding and agent keys stay on their respective hosts. The server can bind an internal port behind a proxy with `CASE_LISTEN_HOST` and `CASE_LISTEN_PORT`. The signed service origin remains the client-facing URL.

Stop the regular merchant before running `node scripts/testnet-recovery.mjs` on a funded case. The experiment deliberately drops the first delivery after settlement, asks Qwen to retrieve the summary and compares the two chain snapshots. A fresh case debits 0.001 test USDC. Repeating the experiment on the same paid case recovers the same transaction with zero additional USDC. The fault-injection runner requires agent and merchant test credentials. The regular merchant uses its own key only.

The public observer accepts an optional block number for a reproducible historical view and `--table` for the payment and budget timeline. Pass `--receipt FILE` to verify the merchant's signature, content hash and on-chain payment. The local fork test uses the deployed Circle token bytecode at a pinned Base Sepolia block. Its transactions exist on the fork. [Run the fork experiment](scripts/base-fork.mjs) · [Fork proof](evidence/base-fork.json)

## Design sources and limits

| Project | Reuse decision |
| --- | --- |
| [BTCPay Server, MIT](https://github.com/btcpayserver/btcpayserver/releases) | Its invoice lifecycle distinguishes detected payments, confirmation and payment exceptions. BoundPay uses those distinctions for USDC receipts. Its operator ledger uses local SQLite and the existing Node runtime. BTCPay's .NET server and separate indexing services would expand the deployment. [Invoice states](https://docs.btcpayserver.org/Users/invoices/) |
| [viem, MIT](https://github.com/wevm/viem) | Use the installed release for strict event decoding and paged log iteration. The Base public RPC rejected a 1,500-block request during testing. BoundPay now reads at most 200 blocks per page, with the library handling pagination. Filter by the USDC contract and inspect both directions of movement. [Event decoding](https://viem.sh/docs/contract/parseEventLogs) |
| [x402 retry semantics](https://github.com/x402-foundation/x402/issues/452) | Reuse the existing Apache-2.0 protocol codec. Application-level storage is needed to replay the purchased bytes across a lost response or a software revision. The merchant uses SQLite with a unique task nonce, the signed content and the settlement transaction. |
| [x402 Foundation](https://github.com/x402-foundation/x402), Apache-2.0 | Use the official HTTP header codec and exact EVM payment shape. A timeout can leave an unknown outcome. The project-specific merchant checks the original on-chain nonce and receipt before delivery. [Upstream retry discussion](https://github.com/x402-foundation/x402/issues/831) |
| [OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts/releases), MIT | Import ECDSA, IERC1271, SafeERC20 and test ERC20 from a pinned release. Version 5.6 uses Cancun instructions. The contract compiler target and local EVM support Cancun. |
| [Circle stablecoin-evm](https://github.com/circlefin/stablecoin-evm/blob/master/contracts/v2/EIP3009.sol), Apache-2.0 | Integrate with the existing token through its bytes-signature overload, ERC-1271 verification and one-use authorization nonce. A small local test fixture exercises the same interface. Its token implementation is separate from Circle's deployed code. |
| [Safe modules](https://github.com/safe-global/safe-docs/blob/main/pages/advanced/smart-account-modules.mdx) | Evaluated the allowance-module approach. It requires a Safe deployment plus trusted module execution. A per-case wallet narrows the authority to two priced deliverables without granting a general execution entry point. No Safe module code is bundled. |

Settlement receipts describe mined transactions with block hashes. The merchant delivers after mining. V2 verifies finality before the owner accepts the summary. The prototype covers transfer investigations, a configured seller and one payment token. The owner can reduce the review limit or revoke. Each case deployment and acceptance consumes gas.

The merchant container uses the compiled contract artifact and installs only runtime dependencies. To check current advisories, run `npm audit --registry=https://registry.npmjs.org`. Add `--omit=dev` to audit the merchant's runtime dependency set.

## Earlier checkpoint

The 18 November public Base Sepolia transaction is evidence of the original off-chain broker implementation. The signed-grant comparison, concurrency tests and reconciliation experiments remain reproducible. Run `npm run demo:interim` for that version. [Earlier experiment guide](docs/interim.md) · [Source transaction](evidence/source-transfer.json)
