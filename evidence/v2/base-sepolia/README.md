# BoundPay V2 Base Sepolia 实验

V2 主钱包和撤销对照钱包于 2026 年 11 月 22 日部署在 Base Sepolia（链 ID 84532）。真实 Qwen 在本机选择摘要和明细，商户 HTTP 服务也在本机运行。测试 USDC 的付款、委托人验收、预算变化和撤销由 Base Sepolia 合约执行。

## 公开交易

| 步骤 | 实验结果 | 交易证据 |
| --- | --- | --- |
| 部署主钱包 | 初始可用额度为 0.001 测试 USDC。 | [部署交易](https://sepolia.basescan.org/tx/0xa66b8f10eb79acd1755d17228d41a105627eb0506e2eab855ff0db86be97d8ed) · [构造参数和字节码核对](main-deployment.json) |
| 摘要付款与补取 | 三次 API 回复被主动丢弃。合约只结算一笔 0.001，补取拿回原签名报告，费用增加 0，明细可用额度仍为 0。 | [摘要付款](https://sepolia.basescan.org/tx/0xff55b986973c80153fd7a740002b28b9069b77b53d650d94165baa33ed14e20d) |
| 委托人验收 | 摘要付款终局后，委托人提交验收。合约记录原付款和报告内容哈希，明细可用额度增至 0.005。 | [验收交易](https://sepolia.basescan.org/tx/0xdc1b34b010db9c633ec51489f5eef471a9b87e481a143ba9c0ba7f7aa4361749) |
| 明细付款 | Qwen 购买明细，费用 0.005。两笔服务费合计 0.006。 | [明细付款](https://sepolia.basescan.org/tx/0xd9439f56f306c24236f56de8526d8a46322251b0d51a62fcc7ba41325572c0d1) |
| 独立撤销对照 | 对照钱包预存 0.001。相同签名在撤销前能通过 USDC 转账模拟，在撤销后且签名仍有效时被拒。对照实际支出为 0。 | [撤销交易](https://sepolia.basescan.org/tx/0xbbc2a7e2dc75b1e304034ebe2666a2970d8960cf432cd856b5f1f987c1b80026) · [对照钱包部署](revocation-deployment.json) |

三次断线是测试脚本记录的 HTTP 故障。链上代币事件独立验证付款笔数、金额和任务付款编号。商户签名把报告内容和付款交易关联起来。

截至已终局区块 **62,188,763**，两笔服务费、验收和撤销交易均已终局。归档包含 Qwen 的选择、丢回复时的状态、补取的签名报告和预算快照。独立核对记录包含原付款、费用变化和撤销前后的签名校验结果。[完整运行记录](acceptance-run.json) · [链上独立复核](verification.json)

## 复现

在配置好的工作区运行 `node scripts/acceptance-demo.mjs --sepolia`。脚本保存每个阶段的交易和结果，支持从已有记录续跑。公开证据的链上操作使用测试 ETH 和测试 USDC。

从归档生成财务报表时，使用 `npm run finance:receipts -- --workflow evidence/v2/base-sepolia/acceptance-run.json --out .boundpay/finance-v2-public`。报表按链编号与任务钱包识别公网上的测试案例。

## 发票采购与比例预算的公网验证

2026 年 11 月 23 日，四个新任务钱包在 Base Sepolia 上完成验证。费率为 0.05% 的两组均要求供应商签名明细，原服务费硬上限为 0.006 测试 USDC。发票为测试单据，引用已最终确认的 USDC 转账。四组实际结算服务费合计 0.009 测试 USDC，gas 单独计算。

| 测试 | 决策与付款结果 | 公网交易 |
| --- | --- | --- |
| 10.015326 的发票 | 费用上限向下取整为 0.005007，扣除摘要费只余 0.004007。委托人工具拒绝验收。受控代理发出的明细付款在链上回退，实际只花 0.001。 | [摘要付款](https://sepolia.basescan.org/tx/0xd7564ea02b4de7d6a8ea852a0b4244f2a54d6d87c351b5ba35cb0aacaa313e47) · [回退交易](https://sepolia.basescan.org/tx/0x2cbec734cb9d4c372963c40555eb83edb0944fcc1a0603ccb1750229587af2b7) · [受控验收](https://sepolia.basescan.org/tx/0xca5e8920e5f843cdeacc14273ef98d9da43cf39cf295c9eda31ea1efbeba6ea4) |
| 14.983410 的发票 | 原硬上限将总费用限制在 0.006。摘要付款后明细锁定，验收后可用 0.005，明细付款后可用 0。 | [摘要付款](https://sepolia.basescan.org/tx/0x83f1201ad9c74089a153624193d353004976724526ef07590721fb5540396dd3) · [委托人验收](https://sepolia.basescan.org/tx/0x647cf20357e9f1084389a2b10c0ef42575138ab4f74e96114bfafe33caafa38a) · [明细付款](https://sepolia.basescan.org/tx/0x826af1d1604c8364de633275010e2fabffcf36ebeddfee07911f47c5f887d420) |
| 项目自有测试付款的报告错额 | 应收、实付均为 0.001。测试商户刻意把金额写为 0.0008 并签名，发票程序用公网流水重算后记录证据冲突。同一份签名输入在交接代码的只读复核中被记为少付 0.0002。 | [原始付款](https://sepolia.basescan.org/tx/0xff55b986973c80153fd7a740002b28b9069b77b53d650d94165baa33ed14e20d) · [采购摘要](https://sepolia.basescan.org/tx/0xd9e5d87082f5cd6f537aa80cf513e5666e5fe237667ca7a717d345d17690bd93) |
| 批量交易中的两笔同额回款 | 一张 1 USDC 测试发票有两个候选。发票程序只采购摘要，服务费为 0.001，未购买明细。交接代码在相同输入的只读复核中请求了明细工具。 | [批量转账](https://sepolia.basescan.org/tx/0x631084d59231f0a6661a1309b4efe9cfd3baf911ae02f218188c5b89e979f046) · [采购摘要](https://sepolia.basescan.org/tx/0x521598a1a57ccac8789abf26c4026842ea2b431f52f0fc707f851f294a8921ac) |

低预算组先复现正常流程拒付，然后由委托人提交一笔受控验收，单独检验硬上限。验收成功后，合约返回可用额度 0.004007，仍拒绝售价 0.005 的明细付款签名。该签名通过了身份和有效期复核。链上只读调用还确认委托人无法把审核限额调到超过硬上限的 0.006。高预算组完成正常验收并实际支付明细。发票判断在应用端使用公网证据执行。此次实验固定采购选择，真实 Qwen 的端到端运行见上方首次公网实验。

在已最终确认的区块 **62,415,343** 核对各笔交易与余额。使用 Node 24 运行 `node scripts/verify-invoice-budget.mjs` 可只读复核链上交易、钱包开支、签名报告和两项发票判定，无需私钥。[四组原始证据](invoice-budget.json)

## 补充公网验证

截至 Base Sepolia 最终确认区块 **62,446,824**，以下补充验证覆盖余额充足时的超额付款、重复验收和财务入账。代币转账、验收和预算由链上合约执行。报表、交付重试和发票判定在应用端用公网付款与签名收据复核。

| 场景 | 实测结果 | 证据 |
| --- | --- | --- |
| 已验收且余额充足时提交超限付款 | 向低预算钱包补充 **0.001 测试 USDC**，钱包余额为 **0.005007**，预算仍只剩 **0.004007**。代理签名在有效期内，售价 **0.005** 的明细交易实际回退。预算、余额和付款编号使用状态均保持原值。 | [补充资金](https://sepolia.basescan.org/tx/0x18e4f18110795cbfd534650ead39b07248f0f561b531c7359755dfedfe51da1a) · [验收后明细回退](https://sepolia.basescan.org/tx/0x3a88ed71e3e8c0dae222c3fc75446ef957d9b1e263381adbd73b0a9bcfc4a5b8) |
| 重复验收及身份约束 | 高预算钱包重复提交原验收，交易成功，新增验收事件 **0**，累计支出保持 **0.006 测试 USDC**。历史区块上的合约调用拒绝非委托人验收和无效商户签名。应用核对链上流水后拒绝验收错额报告。 | [重复验收](https://sepolia.basescan.org/tx/0x508c869fba46a195dfe8b42f9b9b0ece891cbdf3eee29b304a43071950328bdb) · [链上复核脚本](../../../scripts/verify-public-workflow.mjs) |
| 重启后补取签名原件 | 模拟 RPC 暂不可用后显示待核实。恢复查询后识别已付款待交付。重启买方、重建商户存档，权限验证通过后取回同一签名原件。费用增加 **0**，未认证访问返回 403。 | [原摘要付款](https://sepolia.basescan.org/tx/0xff55b986973c80153fd7a740002b28b9069b77b53d650d94165baa33ed14e20d) · [运行结果](stage-three-coverage.json) |
| 已付款但缺收据的报表与核销 | 用五笔已终局的公网服务费重新生成两份报表。总价始终 **0.009 测试 USDC**，待交付从 **1** 变为 **0**。发票照常核销，同一条流水的重复认领被拦截，真实少付仍能正确计算。 | [补取前报表](finance-replay/before-recovery/receipts.html) · [补取后报表](finance-replay/after-recovery/receipts.html) |

只读复核使用 `node scripts/verify-public-workflow.mjs`、`node scripts/verify-invoice-budget.mjs` 和 `node scripts/replay-public-finance.mjs`。需要在本机重建两份报表时，为最后一个命令添加 `--out .boundpay/finance-public`。[最终确认区块与完整证据](stage-three-coverage.json)
