# 真实 QQ、模型与 Agent 工具的联合实测

2026 年 12 月 18 日，用一个群主测试账号、两个群和一个私聊，在临时项目跑完一次。三条来源标记加十四步交互，共输入 **17 条**。QQ 客户端核对到 **9 条**输出，每条都有平台消息回执。结束时测试网关关闭，进程正常退出。群权限和日用项目绑定未改动。

[脱敏结果与构建标识](qq-model-live-2026-12-18.json) · [会话及工具断言](../plugins/world-receiver/test/field-session.mjs) · [模型请求校验](../plugins/world-receiver/test/field-model.mjs) · [独立包回放](../scripts/package-replay.mjs)

## 现场过程

A 只接收点名且禁止主动发言。B 全量收件且允许主动发言。D 为私聊。开场逐一识别来源并核对两个群的权限。下表中的会话代号仅表示同一或不同的 Session。

| 步骤 | 触发与可核对的结果 | A / B / D 所在会话 |
| --- | --- | --- |
| 1–3 | 两群分别点名，私聊直接提问。各收到一次短答。两个群按账号规则分配，D 使用独立挂载 | A1 / B1 / D1 |
| 4–5 | D 配对后提出共享。模型调用 `list_bindings`、`propose_bindings`。宿主只在 D 给出一次预览。确认前再查三个挂载均未变化 | A1 / B1 / D1 |
| 6–8 | 同一人在 D 确认。两群挂载版本各加一，共用一个新空会话，未带入旧历史。随后分别收到原事件的回复 | 共享 / 共享 / D1 |
| 9–11 | A 配对后点名执行 `/new`。只有 A 的版本递增一次，新会话起初为空。A 的下一条短答送回 A | A2 / 共享 / D1 |
| 12–14 | B 单独配对报告权限。模型调用 `create_report`，再用返回的产物编号调用 `send_artifact`。B 收到一份文件，没有附加文字，随后仍能收到短答 | A2 / 共享 / D1 |

**从 Penguin 侧复核。** 执行了 9 个 Task，涉及 5 个消息会话。A1、B1、A2 各 1 个任务，共享会话 4 个，D1 有 2 个。工具轨迹分别留在 D1 和共享会话，调用顺序与表中一致。配对、本人确认和 `/new` 走确定性命令。13 次真实推理请求均返回 HTTP 200，另外校验了工具名、参数、消息内容和宿主执行结果。

**从 QQ 侧复核。** A 收到 3 条短答，B 收到 3 条短答和一份文件，D 收到 1 条短答和 1 次预览。上传登记和发送文件各做一次。将 B 中本轮的 `report.txt` 另存，逐字比对两行合成文字并计算 SHA-256。29 字节，摘要为 `8a7704aad8738f68b57f407fecd574ac761b0fb7408331179c8027003ea98943`，与本轮样本一致。

## 如何解读这次结果

- 测试使用 [C67](https://github.com/Prism-Shadow/penguin-harness-im-connector/commit/05b31daaf82fc046f03e9768ac796cae45806a5517b5c447b16caaa2f2db2a7c) 的独立包 `0.1.0-connector.g05b31daaf82f.pd98f3d317d3c`，由[测试宿主](https://github.com/SXP-Simon/penguin-harness/blob/c9d4d1dfc3aee36e0af269121e6c0d609b9ee523/plugins/world-receiver/test/qq-host.mjs)用 Penguin 内核加载真实 Transport、包内 Receiver 和 Worker，[独立临时 Server](../plugins/world-receiver/test/agent-lab.mjs)提供 Session、Task 和工具审批。QQ 网关与模型均实际联网。原生安装命令的验证[另行记录](INSTALL.md)，授权仅在隔离项目内有效。现场操作逐条放行，禁止自动补发。
- 模型实际选择工具并生成参数。测试入口只放行约定的合成问题，将事件引用换为临时代号，限制可调用工具、回复格式和报告正文。校验不通过就停止。授予角色、确认共享及最终投递仍有宿主约束。此结果不证明自由对话的稳定性，也未开放任意本地文件读取或任意目标发送。
- 现场记录按可见步骤和通过的断言整理。没有保存原始消息、平台 ID、配对码或推理原文。此次没有留存完整 token 总数。[模型预演](VERIFICATION.md)中的用量属于模拟平台，不能代入本次费用。
- 此次未发送未点名的群消息。全量权限和点名事件已核对，普通消息对照见[前一轮真实 QQ 与固定模型](QQ-FIELD.md)。并发、故障和撤权等反例另见[按问题回归](VERIFICATION.md)。
