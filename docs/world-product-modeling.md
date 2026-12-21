# Penguin × World 架构设计与场景建模（v2.1 · 独立插件与演进规范）

> **设计目标**：World 将 QQ、微信、Telegram、Discord、飞书、GitHub 等异构外部平台统一抽象为 **可寻址的 `Scope` 树 + 原子动作 `Action` + 双向可编程 Hook**。
>
> **核心原则**：
> 1. **World 独立于 Harness，插件自包含交付**：`world-im` 独立仓库可脱离 Penguin 给其他 Harness 使用；面向 Penguin 用户的 `@penguinharness/world` 是 100% 自包含独立插件（0 第三方运行时依赖、不依赖私有 `world-im` 仓）；
> 2. **底层零业务硬编码**：内核只提供消息缓冲、路由、过滤钩子、水位游标与安全校验原语，不硬编码客服、工单、日报、概率抽样等具体业务逻辑；
> 3. **CLI 优先，三端能力对齐**：桌面 WebUI 是渐进增强壳，所有核心操作在纯 IM 对话和纯终端 CLI（免 `--server` 自动探测本机 Penguin Server）下同样可完整闭环。

---

## 一、核心抽象与四象限通信模型

### 1. 两侧基础实体

- **Harness 侧（`Agent -> Session`）**：`Agent` 定义工具集与行为约束，`Session` 持有对话上下文、执行任务并支持单轮中断（`abortTask`）与工作目录隔离（如 Git Worktree）。
- **World 侧（`Account -> Channel [-> Thread / Topic / Issue / PR / Discussion]`）**：不同平台的层级深度不同（微信 1 层、QQ 2 层、飞书/Telegram/Discord/GitHub 3 层），统一用规范路径 `scopeKey` 寻址，例如：
  - `qq/<botId>/group/<groupId>`
  - `feishu/<botId>/group/<chatId>/topic/<threadId>`
  - `telegram/<botId>/group/<chatId>/topic/<threadId>`
  - `github/<botId>/repo/<owner>/<repo>/pr/<number>`

### 2. 四类通信能力：主动 / 被动 × 接收 / 发送

World 的全部消息流转收敛为四个边界清晰的象限——先区分 **「主动（无绑定、显式调用）」** 与 **「被动（依赖 Binding 挂载在 Session 输入/输出两端）」**，再区分接收与发送：

| 象限 | 是否依赖 Binding | 职责与接口 | 权限归属 |
|---|---|---|---|
| **① 主动接收（Active Pull）** | **否** | Agent 或用户随时按需读取指定 `scopeKey` 的消息与附件（`world ls` / `history` / `cursor`）。优先读平台远端历史（Discord / 飞书 / GitHub），无云端接口的平台（QQ / TG / 微信）仅读已授权本机局部缓冲，绝不编造。 | 账号在线 + 读权限 / 本机留存开关 |
| **② 主动发送与动作（Active Push / Action）** | **否** | Agent 或用户随时显式发消息、发文件或执行平台动作（`world call send`、`reaction.add`、撤回、建话题、PR Review、Merge 等），不要求目标 `scopeKey` 先建 Session 绑定。 | 账号信任层级 + `sendChecked` 防漂移复核 |
| **③ 被动接收（Inbound Hook：`World -> Session`）** | **是** | 将外部 `scopeKey`（或整号 `account`）的入站事件自动接入目标 Session 输入端；支持快捷预设（`off` / `mention` / `all`）与 **自定义接收过滤脚本**（如 30% 概率触发、连发合批、VIP 放行）。 | Binding 规则 + 发送者信任分层 |
| **④ 被动发送（Outbound Hook：`Session -> World`）** | **是** | 将 Session 的公开助手回复自动投递回平台（含对入站消息的自动回传，及显式开启的桌面对话同步）；支持 `NO_REPLY` 沉默出口与 **自定义发送过滤脚本**（如拦截草稿、脱敏改写、条件静默）。 | Binding 规则 + `sendChecked` + 过滤脚本 |

#### 为什么「被动接收」与「被动发送」成对归属 Binding，而「主动收发」完全解耦？
- 在 `per_account`（整号共享单会话）或跨群共享会话模式下，被动发回必须知道“这条回复要回到哪一个最小粒度的群/话题/PR 代码行”。因此 **被动接收** 必须在入站时为每条消息绑定最小粒度 **`origin`**（`scopeKey`、`chatId`、`threadId`、`replyToMessageId` / 行评 ID），**被动发送** 才能严格沿 `origin` 原路回传，杜绝跨群串回复。
- 而 **主动接收** 与 **主动发送** 的目标 `scopeKey` 均由调用方显式指定，不依赖入站上下文，因此天然独立于 Binding。

#### 路由粒度与精确覆盖（Pass-Through）
- `per_channel`（默认）：每个群 / 话题 / Issue / PR 独立绑定一个 Session，上下文严格隔离；
- `per_account`：同一机器人账号下所有未单独绑定的空间汇聚到一个默认 Session（Router），依靠每条消息的 `origin` 原路回复；
- **精确优先原则**：当某个具体子空间（如 `repo/.../pr/4`）存在启用的精确 Binding 时，路由严格优先命中该精确 Session，不再进入账号默认 Session；解除精确 Binding 后自动回落。这套机制无需新增任何通道概念，即可原生支持 Router → Worker 移交与直通。

---

## 二、完整端到端消息链路

### 1. 一条消息的 8 步标准流转

```mermaid
flowchart TD
    S1["1. 平台入站事件\nTransport 接收原始帧并标准化\n（文字 / 图片 / 文件 / 引用 / 按钮回调）"] --> S2["2. 身份识别与 Origin 归属\n绑定最小粒度 origin\n标注 senderTrustTier（本机 / 授权主人 / 普通成员）"]
    S2 --> S3{"3. 控制指令与交互回调分流\n（绕过排队，即时响应）"}
    S3 -->|"/stop /status /sessions /relay\n或 审批/提问卡按钮回调"| CTRL["直接进入控制面状态机\n（校验权限、幂等去重、即时回执）"]
    S3 -->|"普通消息"| S4{"4. 被动接收过滤（Inbound Hook）\n基础模式（off/mention/all）\n+ 串联自定义接收脚本"}
    S4 -->|"drop"| D1["丢弃：不唤醒 Session（0 Token）\n仅按策略写入本机缓冲供 ① 主动读取"]
    S4 -->|"defer(delayMs)"| BUF["进入延迟合批缓冲\n窗口到期合并增量后重新评估"]
    BUF --> S4
    S4 -->|"dispatch"| S5["5. Per-Session FIFO 串行调度\n同 sessionId 严格单活队列\n跨 sessionId 保持完全并发"]
    S5 --> S6["6. Session 执行与过程反馈\n• Core HostToolGuard 按信任层级约束工具\n• 按 turnProgressMode 反馈 👀->✅ 或 live_edit+停止按钮"]
    S6 --> S7{"7. 被动发送过滤（Outbound Hook）\n过滤内部 thinking/工具日志与 NO_REPLY\n+ 串联自定义发送脚本"}
    S7 -->|"drop"| D2["拦截不发：记录脱敏审计日志"]
    S7 -->|"send / textOverride"| S8["8. sendChecked 复核并沿 origin 投递\n核对账号指纹、目标路径与回复窗口 TTL\n分片发送并更新过程反馈状态"]
```

### 2. 双端对称自定义脚本过滤协议（Inbound & Outbound Hook）

内核不预设业务过滤条件，而是通过统一的外部脚本协议（stdin 输入 JSON → stdout 输出 JSON）同时开放 **被动接收** 与 **被动发送** 两个切点。

#### 挂载与执行规则
- **挂载位置**：支持直接挂在单条 Binding 上（`inboundFilter` / `outboundFilter`），也支持按 `scopeKey` 或通配符（`*`、`qq/1906706705/*`）全局复用；执行时先跑通配规则再跑 Binding 专属规则（按顺序串联，任一节点返回 `drop` 立即短路）。
- **隔离与安全**：脚本在独立子进程执行，强制超时（默认 `5000ms`，范围 `500–30000ms`），**严禁向子进程环境变量或 stdin 注入任何平台 Token / Secret / PEM 私钥**。
- **失败兜底策略（`onError`）**：
  - `outbound` 过滤脚本报错或超时：**默认拦截不发（fail-closed）**，避免脱敏或合规脚本失效时将未处理原文误发至外部群；
  - `inbound` 过滤脚本报错或超时：**默认丢弃（`drop`）**并记录错误活动（可显式配置为 `onError: "dispatch"`），防止脚本异常引发主 Session 消息风暴。

#### 被动接收脚本契约（`direction: "inbound"`）
- **输入（stdin JSON）**：`direction`, `bindingName`, `scopeKey`, `platform`, `chatKind`, `eventId`, `senderId`, `senderLabel`, `senderTrustTier`, `mentioned`, `text`, `attachments`, `quotedMessage`, `bufferedCount`, `timestamp`, `isOfflineCatchUp?`, `offlineAgeMs?`。
- **输出（stdout JSON）**：
  - `{"action": "drop", "reason": "..."}` — 丢弃，不消耗模型 Token；
  - `{"action": "defer", "delayMs": 3000, "reason": "..."}` — 暂缓合批；
  - `{"action": "dispatch", "textOverride": "..."}` — 放行进入调度队列（可选改写输入文本）。

#### 被动发送脚本契约（`direction: "outbound"`）
- **输入（stdin JSON）**：`direction`, `source`（`"inbound_reply" | "desktop_sync"`）, `bindingName`, `scopeKey`, `platform`, `sessionId`, `origin`, `text`, `markdown`, `attachments`。
- **输出（stdout JSON）**：
  - `{"action": "drop", "reason": "..."}` — 拦下不外发；
  - `{"action": "send", "textOverride": "...", "markdown": true}` — 放行外发（可选改写/脱敏正文或覆盖格式开关）。

#### 5 个典型定制需求如何零改内核实现
1. **群闲聊按 30% 概率触发，被 @ 时必回**：Binding 挂 `inbound` 脚本——`ctx.mentioned || Math.random() < 0.3 ? dispatch : drop`（或一键启用预设 `group_sample_30`）。
2. **群友连发 4–5 条半句话合批再看**：`inbound` 挂内置薄 `debounce` 过滤器（`windowMs: 3000`，对应预设 `burst_debounce_3s`），静默合批后单次 `dispatch`。
3. **仅特定成员发图才回复**：`inbound` 脚本检查 `ctx.senderId` 与 `ctx.attachments.some(a => a.kind === "image")`。
4. **外发前自动脱敏或抑制内部草稿**：Binding 挂 `outbound` 脚本（对应预设 `outbound_redact_secrets` / `outbound_drop_drafts`），检测内部标记直接返回 `drop`，或通过 `textOverride` 脱敏改写后放行。
5. **提问 3 分钟无人回答再主动介入**：该群设 `inbound: off` + 开启本机缓冲，外部轻量定时巡检脚本按 ① 主动接收 `world ls --since-seq <cursor>` 读取增量，满足 3 分钟无人应答条件时通过 ② 主动发送 `world call reply --to <eventId>` 精准回复并推进游标。

---

## 三、并发调度、权限边界与运行控制链路

### 1. 多人并发安全（Per-Session 串行 + 跨 Session 并行）
- **问题根源**：多人同秒在同群、同 PR 或 `per_account` 共享会话中发言时，若多个 Watcher 并行监听同一 Session，会导致同条回复被重复外发 N 次、A 群回复泄漏至 B 群、以及普通成员与主人并发覆盖运行态触发身份。
- **调度设计**：控制器为每个 `sessionId` 维护严格 FIFO 串行链——同一时刻仅允许 1 个活跃 Watcher、1 个 `activeTriggerBySession` 与 1 组 `origin` 回发目标；前一条完成送达并卸载 Watcher 后才释放给下一条；不同 `sessionId` 依然完全并发。同时对首次建会话（`autoSession`）加按 `scopeKey` 归并锁，避免首消息并发创建双份绑定。

### 2. 三档信任身份与全链路工具守卫
- **身份分层**：`local_desktop`（电脑桌面主人）> `trusted_controller`（经认主/授权的操作人，重启持久化）> `untrusted_member`（默认所有未授权群友与外部 GitHub 贡献者）。
- **Core 级工具沙箱**：通过 `packages/core` 注册宿主工具守卫（保持 `core` 对 `world` 零依赖），所有内置工具（`bash`、文件读写、搜索、进程）、MCP 与 World 写工具执行前统一核验当前轮的 `triggerOrigin`：
  - `untrusted_member` 默认落入 `chat_only`：硬拦截全部本机命令、文件读写与规则修改，仅放行安全聊天与只读 World 查询；
  - 高危审批（跨群共享、单群重开、外发文件、合并 GitHub PR）仅接受 **桌面审批弹窗** 或 **授权操作人在私聊中的按钮/指令确认**，群内任何 `/confirm` 一律拒绝。

### 3. 任务过程反馈、打断与交互控制
- **过程反馈（`turnProgressMode`）**：账号级三档——`reaction`（默认：接单 `👀`、完成 `✅`，含飞书 `OnIt`/`DONE`、GitHub 评论 `eyes`/`+1`）、`live_edit`（Telegram / Discord / **飞书**原地刷新进度占位消息/卡片并附 `⏹ 停止` 按钮，出站被过滤拦截或 `NO_REPLY` 时自动撤回/删除占位消息不留幽灵文本）、`off`。
- **中途打断（`/stop`）**：IM 发 `/stop`、点进度卡 `⏹ 停止` 按钮、或 CLI/桌面触发 `abortScopeTurn`，立即调用 `SessionManager.abortTask` 中止当前轮并释放 FIFO 串行锁，**保留完整 Session 上下文**，后续消息直接纠偏续聊。
- **会话接力（`/relay`）**：原子完成「源 `scopeKey` 摘绑 → 目标 `scopeKey` 挂载同一 `sessionId` → 双侧透明告知」，实现私聊调通后无缝迁入团队群（原聊天历史留在源处不泄露，AI 记忆连续）。
- **通用交互提问卡（`world_ask_user`）**：Agent 需人工决策时发起 2–4 选项确认卡（Telegram / Discord / 飞书原生交互按钮，QQ / GitHub 自动降级编号文本；校验作答人、幂等防重、超时自动置 `expired`），作答后原地冻结卡片并将结果回流原 Session 续跑。
- **真实遥测原则**：`/status` 与 `/sessions` 只展示 Penguin 原生真实状态（会话绑定、排队数、活跃 Worker `X/Y`、实测耗时），严禁估算 Token 或上下文占比。

---

## 四、全生命周期场景建模与三端能力对齐

### 1. 三端交互降级矩阵

| 环节 | Penguin 桌面端（增强体验） | 纯 IM 对话（无私有 UI） | 纯终端 CLI（原子兜底） |
|---|---|---|---|
| **扫码接入**（微信 / QQ） | 聊天流内展示二维码卡 | 二维码图片发私聊或一次性本机链接 | `penguin world auth login <p> --qr` |
| **密钥接入**（TG / DC / 飞书 / GitHub） | 聊天流内 `WorldOnboardCard`（5 分钟本机录入表 + 复制命令） | 禁发第三方明文；提供 5 分钟一次性本机提交链接或 CLI 命令 | `penguin world auth set <p> --prompt` |
| **高危审批 & 提问卡** | 桌面「本机审批」弹窗 & 「待确认提问」一键点选 | TG / Discord / 飞书原生交互按钮；QQ / 微信 / GitHub 降级为编号文本或私聊 `/confirm` | `penguin world approvals` / `ask` |
| **过程控制 & 会话编排** | 轻量「远程控制」面板（可滚动 + 粘性底栏 + 宽窄屏无缝切换）+ `Settings › Plugins › World` | 自然语言驱动 Agent 工具 + 跨平台 `/stop` `/status` `/sessions` `/relay` | `penguin world status / binding / filter / stop / relay / handover / workers` |

### 2. 阶段 0 → 阶段 4 典型行为链路

- **阶段 0–1（接入与安全默认）**：桌面聊天一句「我想接一个飞书 / Telegram 机器人」触发 `world_onboard` 渲染内嵌接入卡 → 凭据直写本机隔离保险库（零进 Prompt）→ 上线后发首条私聊消息自动捕获并一键认主（1E）→ 首次被拉入工作群默认 `discover_only` 静默发现不乱发言（1F）。
- **阶段 2（单人 & 可脚本化单群）**：私聊作为全多模态随身助手（看图/读文档/语音/引用/`/stop` 打断）；群聊默认 `per_channel` + `mention` + 群友只读沙箱，进阶需求全部通过双端过滤脚本组合实现。
- **阶段 3（四类多群协同）**：
  1. 平行隔离多群（多条独立 `per_channel` 绑定）；
  2. 采集缓冲 → 汇总播报（源群只留存 + ① 主动 `ls --since-seq` + ② 主动 `call send`）；
  3. 审批式跨群共享（审批通过后多群绑定同一 Session，沿各自 `origin` 原路回复，随时拆回独立）；
  4. 私聊指挥台遥控多群（授权私聊执行跨群查历史、`/sessions`、`/relay` 会话迁移、审批与提问卡决策）。
- **阶段 4（IM × GitHub 的 Router-Worker 研发闭环）**：
  ```mermaid
  flowchart LR
      IM["主人 IM（Telegram / Discord / 飞书）\n或 GitHub 新 Issue"] --> R["常驻 Router Session\n分诊 / 静默 NO_REPLY / 派发任务"]
      R -->|"handover（同 Scope 防重 · 并发上限可配）\n派生独立 Session + 隔离 Git Worktree"| W["独立 Worker Session\n改代码 -> 跑单测 -> 推分支 -> 开 PR"]
      W -->|"自动 binding set（精确 PR Scope 优先）"| PR["GitHub PR #N\n人类在代码行下提交 Inline Review"]
      PR -->|"Pass-Through 直通原 Worker，零打扰 Router"| W
      W -->|"推送修复 commit + 行内回复 + github.pr.checks\n(遇 405/409 冲突自动唤回 Worker Rebase)"| APR["主人 IM 收到原生按钮审批卡\ngithub_pr_merge"]
      APR -->|"点击批准"| DONE["GitHub API 真实 Merge 进 main\nhandover --release --cleanup-worktree 摘绑并清理 Worktree"]
  ```

---

## 五、当前实现现状（Round 25）与演进对照

| 架构模块 | 当前状态（Round 25 实测） | 说明与剩余外部条件 |
|---|---|---|
| **① 主动接收 & ② 主动发送/动作** | ✅ **五平台真机全链路闭环**（QQ / Discord / Telegram / GitHub / **飞书**） | 微信待具备测试账号后补齐实网验收（协议层与 Mock 单测已 100% 绿）。 |
| **飞书官方长连接与原生卡片** | ✅ 零依赖原生二进制 Protobuf（`pbbp2.Frame`）长连接、`im:chat:readonly` 真实群名与群成员名缓存（`feishu.chat.members`）、普通群 2 层 + 话题群 3 层上下文隔离（含话题根标题 `topicLabel`）、`live_edit` 流式进度卡片 + `⏹ 停止` 快通道 + 拦截自动撤回（`feishu.message.delete`）、`card.action.trigger` + `feishu.card.update` 原地冻结、引用回复原文（`quotedMessage`）、富文本多图、`merge_forward` 合并转发、远端历史与 `open_id` 主动私聊审批卡直达 | 已在开放平台免审发布并完成双群真机验收。 |
| **③ 被动接收 & ④ 被动发送双端脚本 + 纯本地热演进** | ✅ 对称双端 Hook + 4 预设 + **纯本地优先（零 Git 强依赖）快照修订、Dry-Run 干跑、3 连败自动熔断回滚 + 宿主同 PID 进程内单插件热重载/回滚**全链路实测通过 | 见第八节 8.1（同时支持无 Git 本地目录与可选 Git 仓库同步）。 |
| **离线恢复与冷启动消息洪峰治理（Offline Catch-Up）** | ✅ `world_transport_watermarks` 跨重启水位持久化 + 三档策略（`skip_to_now` / `digest_batch` / `replay_recent`）+ 15 分钟陈旧回复 TTL 硬拦截，经真实关机断网 → 多平台离线发消息 → 冷启动开机实网压测验证 | 见第八节 8.2（2 次重启幂等 0 重复触发）。 |
| **独立插件化 & 工程架构整洁度** | ✅ `@penguinharness/world` 9 层单向无环独立插件（0 超 900 行、Web 全部 ≤450 行、0 超 150 行函数、0 嵌套 >4、0 循环依赖、0 `world-im` 残留、0 runtime deps、全量 Vitest 全绿、真实 `.tgz` 打包校验通过） | 极简宿主 `SXP-Simon/penguin-harness#6` 与独立插件 `Prism-Shadow/penguin-harness-im-connector#2` 待正式发版时转 Ready 提上游。 |
| **GitHub 公网 Webhook** | ✅ HMAC-SHA256 验签、多事件标准化与密钥轮换已完成；真机当前走 15 秒 ETag 轮询 | 具备公网隧道后可切换毫秒级 Webhook 实时触发。 |

---

## 六、四象限精确执行细则与收益验收契约（零退化基线）

### 1. 四象限运行细则（禁止边界混淆）

| 象限 | 精确触发与执行顺序 | 严禁越界的边界约束 |
|---|---|---|
| **① 主动接收（Active Pull）** | 调用 `world ls` / `world_read_history` / `GET /api/world/history` → 查账号在线态与权限 → 飞书/Discord/GitHub 优先拉远端历史（标注 `source: "remote"`）；QQ/TG/微信读受控本机局部历史（标注 `source: "local"`）→ 支持 `sinceSeq`/`beforeSeq` 与 `world cursor` 推进。 | **不依赖 Binding 存在**；未开启本机记录且无远端历史时必须返回 `retained: false`，严禁编造；不受被动 `inbound` 脚本影响。 |
| **② 主动发送与动作（Active Push / Action）** | 调用 `world call send` / `world_send_message` / `world_call_action` → 校验账号在线态、调用者信任层级（`untrusted_member` 禁跨群外发与写动作）与平台能力（如 QQ `allow_proactive_msg`）→ 过 `sendChecked`（核对账号指纹与目标 `scopeKey`）→ 直调平台发送/动作 API（含图片/文件附件与分片）。 | **完全独立于 Binding**（目标 Scope 未绑定或绑定为 `back: "reply"` 都不应阻断授权主人的主动发送）；**不经过被动 `outbound` 过滤脚本**，避免误伤人工/Agent 显式指令。 |
| **③ 被动接收（Passive Inbound Hook）** | 平台入站帧标准化 → 绑定最小粒度 `origin` 与 `senderTrustTier` → **(a) 控制指令与按钮回调快通道**（`/stop` `/status` `/sessions` `/relay` `/confirm`、`wstop:`、`wask:`、审批按钮——直接绕过 FIFO 排队与文本过滤脚本，确保随时可打断与审批）→ **(b) 首次进群安全默认**（`discover_only` 静默发现不自动回）→ **(c) 基础唤醒模式**（`off` / `mention` / `all`）→ **(d) 入站过滤脚本链**（先通配 `*`/`platform/*`/`scopeKey`，再 Binding 专属 `inboundFilter`；返回 `drop` / `defer(delayMs)` / `dispatch(textOverride?)`；5000ms 超时；零密钥环境变量；`onError` 默认 `drop` 可配 `dispatch`）→ **(e) Per-Session FIFO 串行入队**。 | 脚本返回 `drop` 时 0 模型调用、0 回复，仅按策略留存本机缓冲；同 `sessionId` 内绝不并行双 Watcher；`autoSession` 并发首消息必须归并为 1 条绑定与 1 个会话。 |
| **④ 被动发送（Passive Outbound Hook）** | 覆盖两类自动外发：`source: "inbound_reply"`（对入站消息的原路回传）与 `source: "desktop_sync"`（桌面主对话自动同步，**默认关闭**防桌面自言自语误发进群）→ **(a) 过滤内部 thinking/工具日志与 `NO_REPLY` 沉默出口** → **(b) 出站过滤脚本链**（先通配，再 Binding 专属 `outboundFilter`；返回 `drop` 或 `send(textOverride?, markdown?)`；5000ms 超时；零密钥环境变量；`onError` **严格 fail-closed 默认 `drop`**）→ **(c) `sendChecked` 复核**（账号指纹、稳定 `scopeKey`、原消息回复窗口 TTL 及离线陈旧保护 `stale_offline_reply_blocked`）→ **(d) 平台传输发送**（分片/格式适配 + 更新 `👀→✅` 或 `live_edit` 终态；若被出站脚本 `drop` 则自动删去 `live_edit` 占位消息）。 | 回复窗口过期或超过 15 分钟离线时效绝不偷偷群发；结果不明标 `uncertain` 不盲重发；`desktop_sync` 与 `inbound_reply` 严格互斥防双发；脚本异常绝不泄露未脱敏原文。 |

### 2. IM 群聊与私聊收益验收清单（100% 已验证）
1. **五平台原生协议**：QQ 原生 Markdown 分片与 `qq.group.state`；Discord 三层子线程、2000 字分片、远端历史、原生按钮与 Slash 指令；Telegram 安全 HTML、4096 字分片、相册合批、Forum 话题名、多模态、`live_edit`+`⏹ 停止`、`world_ask_user` 冻结续跑；**飞书零依赖二进制 Protobuf WS 长连接、普通群/话题群 3 层上下文隔离、真实群名与群成员名缓存（`feishu.chat.members`）、`OnIt`/`DONE` 贴表情、`live_edit` 流式进度卡片 + `⏹ 停止` 快通道 + 拦截自动撤回（`feishu.message.delete`）、原生交互卡片按钮原地冻结、引用回复原文（`quotedMessage`）、话题根标题、富文本多图、`merge_forward` 合并转发与 `open_id` 主动私聊**。
2. **群聊定制与多人并发**：30% 概率触发、连发 3 秒防抖合批、VIP 发图触发、出站脱敏与草稿拦截、超时 fail-closed；同群/同 PR 多人并发严格 1:1 零重复、跨群 0 串台、陌生群友 `chat_only` 硬拦截。
3. **Day 0 与零配置 CLI**：桌面聊天 `world_onboard` 内嵌接入卡；`penguin world` 省略 `--server` 自动探测连接本机 Penguin Server（`PORT` / `7364` / `7378`），彻底不依赖私有 `world-im`；桌面 Dock 滚动与 1024px 宽窄屏无缝切换不白屏。

### 3. GitHub App 完整 Maintainer / Collaborator 收益验收清单（100% 已验证）
1. **G1 · 外部贡献者 Issue 分诊与安全边界**：自动 `👀` → 打标签回复 → `+1`；未授权外部账号诱导执行本机命令被 `HostToolGuard` 硬拦截。
2. **G2 · 外部贡献者 PR 审查协作（Collab）**：拉取 Diff 与 Checks → 提交正式 Review → 严禁未批准擅自 Merge。
3. **G3 · IM 双向指挥 + Router-Worker 隔离研发 → 行内 Review 直通 → 405/409 冲突自动 Rebase → 审批按钮真实 Merge → Worktree 清理闭环**。
4. **G4 · GitHub 多人并发 1:1 回复与双向脚本过滤**。

---

## 七、独立全栈插件架构（`@penguinharness/world`，PRFC-0036）

自 Round 21–24 起，World 彻底脱离主仓库 `library/messaging`，重构为 9 层严格单向无环独立全栈插件包 `@penguinharness/world`（Server · Web · CLI · Skills），0 runtime dependencies、0 循环依赖：

| 层级 | 目录 | 职责边界 | 允许依赖 |
|---|---|---|---|
| **L0** | `src/shared/` | 三域词汇表（`core` / `governance` / `runtime`）与宿主窄端口 | 无 |
| **L1** | `src/storage/` | 独立 `world-plugin.db`（自动只读幂等迁入旧 `web.db`）、四域子仓（含 `world_filter_revisions` 与 `world_transport_watermarks`）、`0o600` 凭据与 Webhook 密钥保险库 | L0 |
| **L2** | `src/transports/` | 六平台实时传输层（含飞书零依赖二进制 Protobuf WS `feishu-proto.ts`）与 `WorldTransportSupervisor` | L0 |
| **L3** | `src/capabilities/` | 分平台 Manifest、诊断、兼容性、`explain` 与能力矩阵 | L0 |
| **L4** | `src/engine/` | 四象限调度、FIFO 串行队列、双端过滤引擎/本地修订快照/熔断回滚、6 平台离线追赶引擎 `offline-catchup.ts`、帧标准化、审批/提问卡、`sendChecked`、Worktree Worker | L0–L3 |
| **L5** | `src/agent/` | 18 个 `world_*` 工具与 3 档 `HostToolGuard` 沙箱 | L0–L4 |
| **L6** | `src/server/` | `WorldPluginModule`（`effect()` 确定性热卸载反注册）+ 10 组 HTTP/Webhook 路由 | L0–L5 |
| **L7** | `src/cli/` | 独立 `penguin world` 命令集（仅走 HTTP，零配置自动探测本机 Penguin Server，含 `filter test/revisions/rollback/sync` 与 `binding --offline-catchup`） | L0 |
| **L8** | `src/web/` | 全部 ≤450L React 组件（Dock 控制台 + 粘性向导底栏 + Filter 历史/干跑抽屉 + `Settings › Plugins › World` 离线恢复策略页 + `WorldOnboardCard`，仅走 HTTP） | L0 |

---

## 八、纯本地优先热演进体验 & 笔记本离线恢复治理（Round 24 已落地）

### 8.1 纯本地优先（零 Git 强依赖）自定义规则快照、熔断与同进程单插件热重载

将用户的自定义扩展明确分为 **两层热更新边界**，**完全不强依赖 Git 仓库**（普通本地文件夹即可工作；如在 Git 仓内则自动附带 commit/branch 元信息并支持 `sync`）：

1. **轻量规则层（Hook Filter 脚本：SQLite 内容快照 + Dry-Run + 3 连败自动熔断回滚）**
   - 每次创建/更新/同步 `command` 过滤脚本，系统计算 `sha256` 并将脚本内容与配置快照持久化至 `world_filter_revisions`（单规则最多保留最近 20 个版本，本地无 `.git` 时 `source: "local"`，有 `.git` 时自动记录 `gitCommit`）；
   - **安全干跑（Dry-Run）**：`penguin world filter test <name> [--event-id <id> | --sample <json>]` 与 Web 抽屉可对任意历史真实消息或自定义样本零副作用试跑脚本，输出决策、改写结果与耗时；
   - **自动熔断与一键回滚**：新版本连续报错/超时达到阈值（默认 3 次），自动将该版本标为 `tripped` 并把上一稳定版脚本内容写回磁盘与规则表；支持 `filter revisions` / `filter rollback <rev>` / `filter sync` 一键切换版本，**全程零重启、0 影响正在运行的 Session**。
2. **重度能力层（自定义插件 / 二次开发 `@penguinharness/world`：宿主进程内单插件热重载与回滚）**
   - 宿主 `library/plugin` 新增与业务解耦的通用本地快照与进程内热重载能力：`GET /api/plugins/:id/revisions`、`POST /api/plugins/:id/local-reload`、`POST /api/plugins/:id/rollback`；
   - 热重载前自动把当前已安装插件目录打包为 `.tgz` 快照存入 `<paths.plugins>/revisions/<id>/`（滚动保留最近 10 版）；通过递增 ESM 模块代际缓存破坏参数（`&r=<gen>`）在 **同一个 Node.js 进程（同一 PID）内** 完成旧插件 `effect()` 确定性卸载与新插件加载；
   - 若新插件加载或启动自检失败，自动回滚到刚保存的上一快照，**Penguin 主进程与所有非 World 会话保持在线零中断**。

### 8.2 笔记本关机/离线恢复后的「开机消息洪峰（Offline Catch-Up）」治理

笔记本电脑合盖休眠或关机断网后重新开机上线时，World 通过 **持久化水位 + 三档冷启动策略 + 时效硬护栏** 统一治理 6 平台离线消息：

| 平台类别 | 离线恢复机制（Round 24 实现） | 防洪峰与诚实边界 |
|---|---|---|
| **Telegram（游标拉取）** | 持久化 `nextOffset` 至 `world_transport_watermarks`；冷启动首个 `catchUpGraceMs`（默认 60s）宽限窗内标记 `isOfflineCatchUp: true` | `skip_to_now` 静默留存 0 模型调用；`replay_recent` 仅小窗回放私聊；`digest_batch` 合并单轮摘要 |
| **GitHub（状态轮询）** | 持久化 `lastSyncedAt` + 滚动 `seenEventIds`（上限 500）；开机仅拉取 `since=lastSyncedAt` 且不在 `seenIds` 的真实离线增量 | 按仓库/Issue/PR 聚合成 1 轮 `digest_batch` 摘要，二次重启 0 重复触发 |
| **Discord / 飞书（实时推送 + REST 补拉）** | 持久化各群/频道 `lastMessageId` 水位；开机后自动调用平台 REST `after` 补拉增量（硬顶 `maxPullPerScope = 50`） | 离线消息按策略处理，绝不逐条轰炸大模型 |
| **QQ / 微信（无云端历史拉取）** | 持久化 `lastOnlineAt`；开机后诚实记录离线时间窗并写入活动流，**绝不编造离线缺失消息** | 仅响应上线后的新实时消息 |

#### 三档策略与硬安全护栏
- **`skip_to_now`（IM 群默认）**：推进水位 + 按策略留存本机缓冲，**0 模型调用、0 群内刷屏**；
- **`digest_batch`（高频工作群 & GitHub 默认）**：将每个 `scopeKey` 离线积压压缩为 **1 条结构化离线汇总信封**（最多合并 1 轮 AI 推理，超预算自动截断，支持可选 `digestTarget: "owner_dm"` 仅汇报主人私聊）；
- **`replay_recent`（1:1 私聊默认）**：仅回放最近 `maxAgeMinutes`（默认 30 分钟）内最多 `maxReplayMessages`（默认 5 条）消息，超出自动降级；
- **硬安全护栏**：`sendChecked` 对非私聊的陈旧离线消息强制校验 `maxPassiveReplyAgeMs`（默认 15 分钟），超期直接拦截并返回 `stale_offline_reply_blocked`，杜绝开机后向群里回复几小时前的过时消息。
