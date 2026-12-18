# QQ 回归与实测怎么读

最新桌面包的验证范围见[桌面试用与验收](PREVIEW.md)。要看真实客户端送达，先看[真实 QQ 与真实模型的联合实测](QQ-MODEL-LIVE.md)。普通群消息的接收对照见[首轮双群与私聊记录](QQ-FIELD.md)。需要复现本地检查时按[安装步骤](../README.md)构建。以下 Q01 到 Q12 是消息接入验收，覆盖接收、路由、授权与恢复。人设是否自然、长期偏好是否准确等对话质量需要单独评测。

## 按需使用真实模型

常规的 `bench`、`verify`、`package-replay` 和 `lab/check.mjs` 都不调用在线模型。若需检验模型在模拟平台上选工具的表现，先构建[联合目录和对应独立包](INSTALL.md#维护者复现)。使用自己信任的项目配置文件。最后一条命令会产生推理费用。

```sh
node scripts/package-media.mjs ../trial/plugin
node scripts/package-replay.mjs ../im-preview ../trial/plugin
node scripts/model-replay.mjs ../im-preview ../trial/plugin --allow-model <明确指定的项目目录>/.project_config.toml
```

[模型入口](../scripts/model-replay.mjs)只使用所选项目的默认 MMSP 提供方。需要有密钥的 HTTPS 端点，不跟随重定向。模型进程通过标准输入接收必要配置，测试 Penguin 使用临时凭据。模拟两个群和私聊，事件重复投递，原始问题和报告都是合成样本。没有真实 QQ 网关、平台凭据或真实聊天记录。

- 每轮最多 9 个任务、13 次请求。每次上限 512 个输出 token、20 秒，总推理窗口 180 秒。校验失败停止，保留失败步骤或阶段，不自动补跑。
- 成功时保留 `mode=mock`、`model=provider` 和 `liveVerified=false`。回放核对 16 步、4 次工具、报告摘要和普通消息对照。平台消息回执与 QQ 客户端下载另看[真实记录](QQ-MODEL-LIVE.md)。
- [本次交付检查](connector-install-2026-12-18.json)中的真实模型回放用量是 7,554 输入与 536 输出 token。离线 Q01–Q12 跑了 9 项回放和 34 个测试文件，共 238 条单测。11 项联合检查和插件全量单测有重叠，不相加计分。

## 模型决定如何使用工具

[第二轮实测数据](qq-model-replay-2026-12-18.json)来自 C57 的干净安装，平台使用合成 QQ 输入。Penguin Server 创建了 5 个会话，完成 9 个任务。模型通过 13 次有用量记录的请求作出 4 个工具决定。私聊先查可管理的群、再提议共享，等待本人确认。群内先生成测试报告、再按本次任务的产物编号投递。另有 7 次短答。最终看到 8 条文字、一个文件，注册一次、提交一次。

- [模型入口](../plugins/world-receiver/test/field-model.mjs)只送出合成轮次，替换事件引用，限定可选工具、调用次数和报告样本。工具名和参数由模型给出，校验失败会停下。实际执行前还需宿主授权。配对、本人确认和 `/new` 走确定性入口。预览由宿主生成。
- 同一构建第一次跑到共享时，第五个请求返回 HTTP 200，未通过工具校验流程。未保存生成原文，原因未定。第二次独立重跑完成 16 步，模型用量为 7,459 输入、490 输出，仅计成功这次。单次成功不能代表稳定性。另以反序群名验证了共享编号修复，该反例采用模拟模型。
- C58 在这份安装上跑过全部 12 组，合计 9 项回放和 33 个测试文件，234 条单测全部通过。另跑 11 组联合验收通过。日常 bench 继续使用回环模型，和上述真实推理分开计数。

## 首轮回归基线

[本地 JSON](qq-bench-2026-12-18.json) 由 [C52 的复测入口](https://github.com/Prism-Shadow/penguin-harness-im-connector/commit/f4c84bd678cccac1232ab2508747896d3a273e5cb11a1e900565a7cd2d9ac68a) 在 [C51 的干净安装](https://github.com/Prism-Shadow/penguin-harness-im-connector/commit/90b47c46466380c989aa9e9e0d4a410245fb2c8940d132096390c3f596d43556) 上生成。Windows，Node 26.7.0。12 组全部通过，合并共用检查后有 **9 项回放和 30 个单测文件**，含 213 条用例。单测分布是 Trigger 129 条、Receiver 31 条、Penguin 消息库 53 条。单测重试已关闭。另一次选择 `Q04 Q11 Q04` 只跑两组，10 个文件、54 条用例通过。

两份安装的[固定来源](../sources.lock.json)、插件树和 World 包摘要一致。C51 额外记录 172 项单测输入，原有清单为 1820 项。重新构建时部分 CLI 分块名和 Core 导入顺序发生变化。两次构建的 11 组联合回放均通过。C47 是现场那份安装，C51 没有再连接 QQ。

[真实模型试验](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830622937)单独进行。首轮有一次等待完整输出超时，后续在合成 QQ 场景走到共享预览和指定群的单次报告投递。共享没有在该模型试验中确认执行。后续见本页顶部的逐轮记录。

## 选择和重跑

从 Connector 的 Git 检出运行。`--list` 列出每组实际执行的检查，无需安装、QQ 凭据或模型账号。其余命令使用自己从可信源码构建的隔离目录。

```sh
node scripts/bench.mjs --list
node scripts/bench.mjs ../im-preview Q04 Q11
node scripts/bench.mjs ../im-preview
```

只接受清单里的编号。省略编号跑全部，重复编号和共用检查只跑一次。执行前后复核安装、插件树和单测来源。C51 之前的安装缺少额外的测试文件清单，旧目录仍可用原流程验证，运行当前 bench 需在新目录重新构建。

- 标准输出只有一行 JSON。`mode=loopback`、`liveVerified=false` 始终保留。`cases` 按问题列出失败检查，`checks` 给出回放耗时或各测试文件的用例数。单测按文件和实际执行的用例核对，缺失、跳过、结果不完整和退出异常都不能直接算通过。
- 查看清单和全部所选检查通过时退出码为 0。其余情况先读 `status`。`installation_unverified` 表示版本、来源或安装校验失败，`installation_changed` 表示执行期间发生变化。两者都应在新目录重建再测。
- 让 Agent 复测时，先按失败编号定位到检查文件。修复后用同一选择再跑，再跑全套检查相邻行为。对比结果同时保留 `versions`、`connector` 与 `fingerprint`。插件源码变更需要提交、重新装配和构建。安装摘要用于发现本机变动，不能证明第三方文件的真实性。
- `node scripts/verify.mjs ../im-preview` 是另一条联合冒烟验收命令，另含飞书及历史查询回放。两条命令各有共用检查，不能把通过数相加作为独立用例总数。

## 逐项看证据

A 表示仅收点名且关闭主动发言的群，B 表示全量收件且允许主动发言的群，D 表示测试私聊。表中最后一列只采用 [C47 现场数据](qq-field-2026-12-18.json)。那一轮实际连接了 QQ 和 Penguin，使用本机脚本约束模型输出。

| 编号 | 本地回归检查什么 | C47 现场覆盖和缺口 |
| --- | --- | --- |
| Q01 | 托管进程启停、拒绝重复接管、已独占但没有可用绑定的状态 | 单次启动并正常退出。重复启动在本地验证 |
| Q02 | 首条分配、后续复用、账号隔离、手动绑定优先 | 两群分别创建会话，D 复用指定的独立会话。多机器人隔离只在本地验证 |
| Q03 | 结构化点名、全量收件、仅观察时无回复权、去重 | A 的普通消息在 6 秒窗口内未观察到。B 收到普通消息但未启动任务。点名均有回执 |
| Q04 | 直接来源、配对和本机确认、越权、撤销及排队旧请求 | 配对后的指定操作者能重开 A。伪造、撤权和重放为本地反例 |
| Q05 | 私聊提案、授权目标、本人确认、版本冲突时整体拒绝 | D 本人确认后 A、B 同时切换到新空会话。D 不变。未在真机制造冲突 |
| Q06 | 共用上下文时仍回原位置，慢任务与 `/new` 并发、旧回复失效、重复控制事件 | 实际按顺序提问，回复分别回原处。A 重开一次，B 留在共享会话，D 不变 |
| Q07 | 图片与文本附件读取、语音转写有无、跨来源拒绝、媒体不得触发控制 | 本轮未发送入站附件或真人语音。语音用合成事件检查传给任务的内容 |
| Q08 | 报告生成、获准文件、受限目标、单次提交、无权限时拒绝 | 仅 B 获准生成并收到 1 份 TXT。下载 34 字节，SHA-256 与原件一致。PDF 与拒绝路径仅本地 |
| Q09 | 文件被等长替换、跨任务复用、登记时撤权、恢复后旧授权失效 | 本轮未切换 QQ 权限。登记后阻止发消息并不意味着已上传的字节被收回 |
| Q10 | 文字和三类媒体、分片登记协议、平台拒绝、缺失回执、禁止不确定重试 | 现场有原处文字和定向文件。主动图片、语音验听、分片大文件未在此版实测 |
| Q11 | 在已收件、创建会话、运行任务、提交待确认四处结束子进程，重启并重复投递 | 本地实际启动子进程并写入数据库，QQ、任务执行与会话服务由测试替身提供。现场没有强制重启 |
| Q12 | 解绑、整体拆分、撤权、历史封存与重新接管 | 现场只验证 A 单独退出共享。整体拆分有本地测试，未在日用项目切换旧接入。封存保留原有历史 |

## 按问题审查

按需查看 [Connector PR](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1) 的中文提交讨论。每条给出问题、复现方式、实现和限制。

| 从哪个问题开始 | 关键提交讨论 |
| --- | --- |
| 四个 PR 怎么一起安装 | [共同基线与依赖冲突](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829242105)、[命令和包名分离](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829657891)、[核对测试源码](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7831429869) |
| 由谁授权，可否冒用旧请求 | [配对与重开](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829761471)、[排队中的旧消息](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830696696)、[以确认时刻的接收位置为准](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830783484) |
| 共享前后会泄露什么 | [成组修改](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829826701)、[撤权和封存](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830074985)、[仅在本人私聊给出确认码](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830713089) |
| Agent 可以外发哪些文件 | [限制目标和次数](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829854738)、[操作者选择单个文件](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829991872)、[发送前复查](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830921579) |
| 出故障会不会发两次 | [四次中断与重启](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829860765)、[未知结果和恢复](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830027097) |
| 真实运行到了哪一步 | [真实宿主与模拟平台](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7829994924)、[真实模型与模拟平台](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7830622937)、[真实平台与固定模型](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1#issuecomment-7831230834) |

[操作与回退](QQ.md) · [检查定义](../scripts/cases.mjs) · [机器可读结果的生成逻辑](../scripts/bench.mjs)
