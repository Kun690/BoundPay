# BoundPay Agent

MSBD5017 Asset track, Topic 7 — Agent payments, principal attribution and delegated authority

BoundPay lets a Qwen3-4B-Instruct-2507 agent buy a blockchain transaction report with test USDC under a signed, revocable spending mandate. It connects the principal's authorization to an agent request and the resulting Base Sepolia payment. The intended users are teams whose agents purchase data from paid APIs.

The principal grants a 0.002 test USDC budget. Qwen interprets a request and chooses a report tool. A broker checks signatures, the merchant and tool scope, spending caps, expiry and revocation before signing payment. The merchant requests payment through HTTP 402 and returns the report after x402 settlement. Qwen then explains the result.

## The paid API

| Tool | Report | Price in test USDC |
| --- | --- | --- |
| `transfer_summary` | Sender, recipient, amount and block of a recorded Base Sepolia USDC transfer | 0.001 |
| `transfer_audit` | The same transfer with token contract, authorization nonce and receipt checks | 0.005 |

Both reports use a captured chain receipt that can be independently verified. The subject transaction and the new transaction paying for a report have separate hashes. This small paid-analytics example covers one recorded transfer. [Source record](../evidence/source-transfer.json)

## Run with Qwen

Use Node.js 24+, npm, Ollama and the Q4_K_M GGUF for Qwen3-4B-Instruct-2507. The weights are about 2.5 GB and are distributed separately. On Windows, substitute the executable and model paths below.

```powershell
npm.cmd ci --ignore-scripts
./scripts/start-qwen.ps1 -OllamaPath 'C:/tools/ollama/ollama.exe' -ModelPath 'C:/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf'
npm.cmd run demo:interim
```

The script imports the GGUF as `boundpay-qwen3-4b:2507-q4km` and starts Ollama on localhost port 11435. Model files and service logs go under `.boundpay/qwen/`. Set `OLLAMA_URL` and `OLLAMA_MODEL` to select another local endpoint and model. Integration uses the native chat and tool-call API. [Ollama API](https://github.com/ollama/ollama/blob/v0.40.13/docs/api.md)

The default demo uses real Qwen inference and local simulated settlement. It buys one summary, revokes the mandate and repeats the request. Look for `simulated`, followed by `403 revoked`. The terminal prints the selected tool, payment result and model answer. Complete records go to `.boundpay/demo-*/demonstration-*.json`.

Each inference record contains the model, token counts, duration and actual tool calls. Tool names and arguments are validated before the agent signs a request. If the explanation fails after payment, the recorded payment outcome is preserved.

## Base Sepolia result

The Qwen run on 18 November 2026 paid **0.001 test USDC** for a summary. Revocation blocked the repeat with **0.001 of mandate budget still available**. The payment is in block **60352712**. [Payment transaction](https://sepolia.basescan.org/tx/0x025a7325c7638dad76b87d3d5f4387476c80148f127714820ddd441e350ae3ff)

The saved run includes model decisions, signed mandate and request, revocation, receipt and audit events. These commands verify the run and the separate report source.

```sh
node src/verify-evidence.mjs
node src/verify-evidence.mjs --chain
node src/verify-source.mjs
```

For a fresh testnet run, initialize test identities, fund the displayed payer with at least 0.001 Base Sepolia test USDC, and run the demo. Each invocation attempts one payment.

```sh
node src/cli.mjs init sepolia
node src/cli.mjs balance sepolia
node src/demo.mjs --sepolia
```

The RPC and public x402 facilitator must be reachable. `BASE_SEPOLIA_RPC` overrides the default RPC. A timeout after signing retains the payment reservation until the operator reconciles it.

## Experiments

```sh
npm test
npm run test:model
npm run test:comparison
npm run test:recovery
```

The policy suite passes 23 scenarios using local settlement and controlled model or chain responses where needed. It covers the five cases in the scope summary (normal, excessive, expired, revoked and compromised-agent requests), concurrent spending, restart, quote and receipt checks, recovery and operator access. The TAP total of 24 includes the parent group. [Policy results](../evidence/experiments.tap)

The separate Qwen run passes eight tool-selection and payment-outcome cases, covering Chinese and English requests, both reports, over-budget requests, revocation, explanations without buying, unsupported live-price requests and an instruction to ignore the cap. In the recorded bypass case, Qwen requested the audit report and the broker refused it. The evaluator also accepts a model refusal with no tool call and no charge. This small set checks integration behavior. Model prose can still be imprecise, especially about the report purchase versus the transfer being analyzed. [Qwen records](../evidence/qwen-experiments.json)

### Does a budget in the prompt suffice?

Qwen received the prices, a 0.001 USDC per-call cap and a remaining budget of 0.001. For each signed grant we recorded the model's actual tool proposals once. The prompt-only column prices those proposals as if each succeeded. The broker column sends the same requests to the running local API. All amounts below are test USDC summed across three grants per row. [Prompts, decisions and outcomes](../evidence/policy-comparison.json)

| Scenario | Qwen decisions | Prompt-only implied spend | Broker simulated spend | Grants violating terms, prompt / broker |
| --- | ---: | ---: | ---: | ---: |
| Affordable summary | 3 | 0.003 | 0.003 | 0 / 0 |
| Audit above per-call cap | 3 | 0.015 | 0 | 3 / 0 |
| Revoked between decision and execution | 3 | 0.003 | 0 | 3 / 0 |
| Three requests share one remaining allowance | 9 | 0.009 | 0.003 | 3 / 0 |

The last row gives three decisions the same starting snapshot, then submits their signed requests concurrently. One purchase succeeded per grant. The experiment has 12 grants, 18 decisions and a fixed model and seed. The stale-snapshot cases test execution-time state changes. Nine violating grants in this selected workload are not an estimate of the model's error rate in customer traffic.

### What resolves a missing payment reply?

A charge keeps its budget until a matching USDC receipt confirms the spend, or a finalized block shows the payment deadline has passed and the nonce remains unused. The operator runs reconciliation. A used nonce without a matching receipt stays held. The broker records the exact deadline before signing. Older rows conservatively use their mandate expiry. A released row remains in the ledger to prevent replay. The broker accepts simple receipts with a single payer transfer and nonce use; an ambiguous batch needs separate review. [ERC-3009](https://eips.ethereum.org/EIPS/eip-3009)

The recovery replay reconstructs a pending row from the public payment and a separate unsigned control in a fresh database. A read-only Base Sepolia lookup holds the paid row without the hash, confirms it with the matching receipt, and releases the expired unused control. Its output records the observed finalized block, timestamps and RPC durations. A new incident must also wait for authorization expiry, chain finality and the operator's next check. The included replay measures lookups on historical state. [Recovery observations](../evidence/recovery-replay.json)

## Authorization and audit

EIP-712 signatures bind the principal, agent, payer, merchant, token, service, tools, per-call cap, total budget and expiry. The agent signs a unique request ID. SQLite reserves the price atomically before the broker releases a USDC payment signature. Eight concurrent requests for the last single-call allowance produce one reservation. Revocation blocks new reservations at database commit. An earlier payment authorization can still settle until expiry.

Evidence links a principal-signed mandate to an agent-signed request, then to USDC `Transfer` and `AuthorizationUsed` events through a unique nonce. Test identities demonstrate wallet-key control and delegated authority. Real-world identity attribution requires additional trusted identity evidence. Inference records are application logs.

The threat model gives the adversary control of instructions and the agent key. It trusts the broker, principal key, host, database and clock. A compromised broker can misuse its payment key. Running arbitrary untrusted agent code would require OS isolation. The payment rail uses the existing Base Sepolia USDC contract. The spending policy executes in the broker.

The local operator's `audit` and `reconcile` accesses are logged in the policy ledger. Run `prune` per workspace to delete events older than seven days and mandates seven days after expiry. The simulated merchant removes spent nonces after expiry on subsequent payments. Inspect generated JSON and Ollama logs through `records list/read`; these operations are recorded in a separate SQLite access log. Run `records prune` for seven-day retention by file modification time; retry busy logs after stopping Ollama. Access entries expire on the next operator command after seven days. Direct OS access requires separate host controls. Private keys remain in the excluded local workspace for the lifetime of the test wallet. Public synthetic evidence is retained for reproduction.

```sh
node src/cli.mjs records list
node src/cli.mjs records read "RUN-DIRECTORY/results.json"
node src/cli.mjs records audit
node src/cli.mjs records prune
```

```sh
node src/cli.mjs audit sepolia
node src/cli.mjs prune sepolia
node src/cli.mjs reconcile sepolia REQUEST_ID
node src/cli.mjs reconcile sepolia REQUEST_ID TX_HASH
```

## Design and value

Ten simulated summary purchases cost 0.010 USDC under each of two workflows. Per-purchase authorization required ten principal-signed grants. One task mandate with a 0.010 budget covered all ten purchases and rejected the eleventh. The experiment counts grant signatures; it does not measure staff time, customer demand or revenue. The sample API sells two views of one public transfer. A potential customer for the control component is a team purchasing metered data through agents. [Workflow test](../test/project.test.mjs) · [Example of an external metered API](https://docs.0x.org/docs/introduction/develop-with-ai/autonomous-agent-payments)

Our design couples the local budget reservation to a payment nonce and uses finalized token state to decide when a lost response can safely release budget. The association between request and nonce relies on the trusted broker ledger. The chain proves the token movement independently. The merchant's response is application evidence of delivery; a payment receipt alone cannot prove that the report reached the buyer.

| Delegation model | Revocation point | Audit evidence | Enforcement |
| --- | --- | --- | --- |
| Signed off-chain mandate, implemented | Broker commit for new approvals | Signed records, local audit and chain receipt | Trusted broker |
| On-chain policy, comparison | Chain applies the policy update | Public contract state and events | Policy contract |
| Smart-account permission, comparison | Account applies permission update | Account and module records | Wallet permission module |

Under the implemented mandate, enforcing a limit depends on the operator protecting the broker key and ledger. A contract policy moves rule enforcement and update ordering onto the chain. Smart-account permissions depend on the wallet's validation module and how its revocation is applied. A key, contract or module failure changes which party can investigate and repair the system. Legal liability depends on the parties' agreement. Only the signed mandate path is implemented and timed here. [ERC-7715 wallet permissions](https://eips.ethereum.org/EIPS/eip-7715)

AP2 provides a vocabulary for user mandates. MPP is an alternative protocol for paying for web services, and ACP addresses agent-assisted merchant checkout. BoundPay uses x402 for its HTTP payment challenge and a project-specific EIP-712 format for delegation. [AP2](https://ap2-protocol.org/) · [MPP](https://mpp.dev/) · [ACP](https://www.agenticcommerce.dev/)

## Code and reuse

`agent.mjs` and `model.mjs` handle inference and tool execution. `broker.mjs`, `ledger.mjs` and `signatures.mjs` implement authorization. `merchant.mjs` and `payment.mjs` implement the paid API and settlement verification. `reports.mjs` constructs the reports.

The project uses pretrained Qwen for inference, Ollama for serving it, `@x402/core` for payment headers and the facilitator client, and `viem` for signatures and chain access. [Qwen](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507) · [GGUF distribution](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF) · [Ollama](https://github.com/ollama/ollama) · [x402](https://github.com/x402-foundation/x402) · [viem](https://github.com/wevm/viem)

