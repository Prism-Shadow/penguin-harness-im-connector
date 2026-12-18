# QQ 桌面试用与验收

[解压后怎么用](WINDOWS.md) · [修复后数据](qq-desktop-relay-2026-12-18.json) · [首次构建](qq-desktop-2026-12-18.json) · [此前真实 QQ 聊天实测](QQ-MODEL-LIVE.md) · [兼容宿主上的插件安装](INSTALL.md)

**2026 年 12 月 18 日，Windows x64 试用窗口已完成三号两群一私聊实测。** [两轮实测记录](QQ-DESKTOP-LIVE.md)列出了各次切换、两处反例和修复后同题复测。图片和语音转写在当前桌面版本仍使用模拟 QQ 输入验收。

## 评审先看哪一层

| 入口 | 负责什么 | 主要实现 |
| --- | --- | --- |
| 桌面接入栏 | 复制一次性配对口令、暂停、解除、本机确认授权、仅恢复停用的群 | [控件](../preview/controls.cjs) · [身份与版本检查](../preview/roles.mjs) |
| QQ 网关 | 只接受已配对来源的正常输入，群里只回点名。配对指令不交给模型 | [入口判定](../preview/admission.mjs) · [原事件回执](../preview/switchboard.mjs) |
| 账号进程 | 一个账号使用一个受管接收端。按物理来源登记群，私聊单独绑定 | [账号目录](../preview/catalog.mjs) · [插件启动](../preview/host.mjs) |
| World 和 Penguin | World 提供事件、读取和原事件操作。Penguin 管理 Session、Task 和工具审批 | [账号进程](../preview/account.mjs) · [任务执行](../plugins/world-trigger/src/worker.ts) |
| 版本与部署 | 固定依赖和接口，独立检查插件。桌面使用另外的隔离数据目录 | [导出宿主](../scripts/pack-preview.mjs) · [Windows 打包](../scripts/pack-windows.mjs) |

同一批消息在三个位置的规则如下。

- **私聊**只与原配对人对话。本人可直接发 `/new`。本地试聊使用独立 Agent，不能操作 QQ。
- **两个群**各自在第一次获准的 @ 文字到达后建立会话。群内普通成员可以 @ 对话。即使群允许平台投递普通消息，桌面试用仍不把这类消息交给模型。
- **共享**只允许已验证并由本机授权的私聊配对人提出。模型可以查询这两个群并生成提议，真实变更需要在原私聊确认宿主给出的预览。私聊不会参与共享。群里即便只收到自己的回复，共享历史仍可能影响回答。
- **单群重开**需要在对应的群完成身份验证和本机授权。重开时只有该群切换到新会话，另一群仍可能包含旧的共享历史。撤权导致上下文停用时，卡片显示“共享已停用”。本机可单独为受影响的群开新会话。
- **媒体**只读取当前获准事件的附件。每条最多取前四个，接受的图片上限为每张 2 MiB，UTF-8 文本文件上限为每份 32 KiB。语音只使用 QQ 下发的参考转写。缺失时提示补充。带附件的输入不能作为控制凭据。
- **外发**限本次请求的原事件回复。手动输入、工具日志和其他任务不自动回传。独立插件的主动发送与受限报告功能另行授权，试用窗口没有打开这些权限。

## 这轮验证到了哪里

| 测试路径 | 已核实的结果 |
| --- | --- |
| Windows 便携版 | 从包含中文和空格的目录启动。真实网关就绪，一个试用窗口。右栏可折叠，重复启动只唤回原窗口 |
| 真实桌面、真实模型、真实 QQ | 从零配对、双向接力、自然语言单群重开、撤权停用和独立恢复。首轮 17 次任务、16 次回发。修复版重新配对后 13 次任务、12 次回发。每轮各抑制一次已切走的旧任务答复 |
| 真实模型、真实工具、模拟 QQ | 三个独立会话，9 条短码及一次未获准的重开按原事件匹配。私聊确认后两群共享，交错提问各自收到回执。自然语言只重开一个群，另一群撤权后停止收件，恢复后检查新会话无旧标记 |
| 本地模型协议回放 | 额外验证共享、拆分、再共享。逐字节比较公开图标，核对文件文本和有无平台转写。提交过期票据、错误来源和重复事件都不会再次生效 |
| 独立插件 | 同包验收执行 2 次安装、2 次卸载和 5 次重启。新旧两包对照另测 4 次安装、4 次卸载和 7 次重启。直接覆盖后实测需要重启才能切换进程 |
| 自动回归 | 本轮仓库测试 49 项通过，随机接力修复后 3 次真实模型配模拟 QQ 各 7/7。前版另有 Q01 至 Q12 的 43 项回环检查和 11 组联合验证，覆盖重叠，不累加 |

一次在线模型请求在调用共享工具后超时，没有完成共享。重新创建测试工程后通过。已区分输入过期、任务超时、投递结果未知等状态。结果未知时先核对客户端，不自动重发。尚未在这份桌面包上用真人录音复核 QQ 转写，也未把这次模拟回执计为真实 QQ 客户端送达。

## 在本地复现

先按 [README](../README.md) 和[插件导出步骤](INSTALL.md#维护者复现)生成联合目录和独立插件。额外构建 Web 资源，然后回到 Connector 仓库。以下示例使用 PowerShell。

```powershell
Push-Location ../im-preview/penguin
pnpm --filter @prismshadow/penguin-web build
Pop-Location

node preview/check.mjs ../im-preview ../trial/plugin --offline --media --sharing --continuity
node scripts/pack-preview.mjs ../im-preview ../trial/plugin ../qq-runtime
node ../qq-runtime/preview/check.mjs ../qq-runtime ../qq-runtime/plugin --offline --media --sharing --continuity
```

在 Windows x64 上用有权使用的官方 Node 24+ 与 Electron 运行时构建便携版。Node 的许可证应与 `node.exe` 同目录。下面的路径需指向完整且受信任的 Electron 分发目录，本轮使用 Electron 43.8.3。

```powershell
node scripts/pack-windows.mjs ../qq-runtime 'C:\path\to\electron.exe' ../qq-windows
& ../qq-windows/离线检查.cmd --check
```

**选用真实模型时会产生费用。** 下列命令仅从指定的 Penguin 默认项目读取所选 MMSP 模型配置。输入为合成样本，包括项目公开图标、测试文本和参考转写。账号与会话在临时工程内模拟，不连接 QQ。

```powershell
node ../qq-runtime/preview/check.mjs ../qq-runtime ../qq-runtime/plugin --allow-model "$env:USERPROFILE\.penguin\data" --media --sharing --continuity
```

### 会话连续性对照

`--continuity` 自动启用两群共享流程，增加七次模拟消息，使用真实模型时会增加调用量。去掉该选项可以只检查基础流程。离线检查从模型实际收到的用户消息中提取两个随机数，不能代替模型判断。

| 阶段 | 预期 |
| --- | --- |
| seed、forward、return | 一群给出起点，另一群增加一个数，原群根据中间值再计算。每一步只回发到发起处 |
| private、fresh | 同题问私聊和刚重开的群，均应答未知 |
| retained | 仍用旧会话的另一群应接上中间值 |
| restored | 撤销后从停用卡片恢复，同题应答未知 |

每一步都校验原消息、来源和 Session 内是否存在应有的输入。历史验证通过后，才单独核算模型回答。`missed_context` 表示应答数字却回未知，`unexpected_number` 表示应答未知却返回数字，需排查猜测或串话。任何一步失败都让检查返回非零退出码。若模型答错，报告只含阶段和错误类型。

真实接入见[Windows 试用说明](WINDOWS.md)。试用包只在受信任的本机生成。请勿上传包含私有运行时、项目配置或会话库的分发目录。校验清单用于检测不完整的复制，安装前还需确认来源。
