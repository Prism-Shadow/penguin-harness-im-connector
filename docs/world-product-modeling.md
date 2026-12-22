# Penguin × World 架构设计与场景建模（v2.2 · 独立插件与演进规范）

> **设计目标**：World 将 QQ、微信、Telegram、Discord、飞书、GitHub 等异构外部平台统一抽象为 **可寻址的 `Scope` 树 + 原子动作 `Action` + 双向可编程 Hook 与常驻扩展运行时**。
>
> **核心原则**：
> 1. **World 独立于 Harness，插件自包含交付**：`world-im` 独立仓库可脱离 Penguin 给其他 Harness 使用；面向 Penguin 用户的 `@penguinharness/world` 是 100% 自包含独立全栈插件（0 第三方运行时依赖、零宿主侵入）；
> 2. **底层零业务硬编码**：内核只提供事件标准化、路由、调度、水位游标、安全校验与扩展运行时原语，不硬编码签到、客服、工单、群分析、资讯播报等任何具体业务逻辑；
> 3. **三端能力对齐，体验渐进披露**：桌面 WebUI 坚持「对话优先的简洁视图 + 按需展开的高级视图」，所有核心能力在桌面端、纯 IM 对话与纯终端 CLI（免 `--server` 自动探测本机 Penguin Server）三端保持等价闭环。

---

## 一、核心抽象与四象限通信模型

### 1. 两侧基础实体

- **Harness 侧（`Agent -> Session`）**：`Agent` 定义工具集、技能与行为约束；`Session` 持有对话上下文、执行任务并支持单轮中断（`abortTask`）与隔离派生（Git Worktree Worker 或扩展后台隔离 Session）。
- **World 侧（`Account -> Channel [-> Thread / Topic / Issue / PR / Discussion]`）**：不同平台的层级深度不同（微信 1 层、QQ 2 层、飞书/Telegram/Discord/GitHub 3 层），统一用规范路径 `scopeKey` 寻址，例如：
  - `qq/<botId>/group/<groupId>`
  - `feishu/<botId>/group/<chatId>/topic/<threadId>`
  - `telegram/<botId>/group/<chatId>/topic/<threadId>`
  - `github/<botId>/repo/<owner>/<repo>/pr/<number>`

### 2. 四类通信能力：主动 / 被动 × 接收 / 发送

World 的全部消息流转收敛为四个边界清晰的象限——先区分 **「主动（无绑定、显式调用）」** 与 **「被动（依赖 Binding 挂载在 Session 输入/输出两端）」**，再区分接收与发送：

| 象限 | 是否依赖 Binding | 职责与边界 | 权限归属 |
|---|---|---|---|
| **① 主动接收（Active Pull）** | **否** | Agent、用户或扩展按需读取指定 `scopeKey` 的消息与附件（`history` / `cursor`）。优先读平台远端历史（Discord / 飞书 / GitHub），无云端历史接口的平台（QQ / Telegram / 微信）仅读已授权本机局部缓冲，绝不编造。 | 账号在线 + 读权限 / 本机留存开关 |
| **② 主动发送与动作（Active Push / Action）** | **否** | Agent、用户或扩展显式发消息、发文件或执行平台原子动作（`send`、`reaction.add`、撤回、建话题、PR Review、Merge 等），不要求目标 `scopeKey` 先建 Session 绑定。 | 账号信任层级 + `sendChecked` 防漂移复核 |
| **③ 被动接收（Inbound Hook：`World -> Session`）** | **是** | 将外部 `scopeKey`（或整号 `account`）的入站事件接入控制面、常驻扩展或目标 Session 输入端；支持基础唤醒（`off` / `mention` / `all`）、常驻扩展钩子与兼容型过滤脚本。 | Binding 规则 + 发送者信任分层 |
| **④ 被动发送（Outbound Hook：`Session -> World`）** | **是** | 将 Session 的公开助手回复自动投递回平台（含对入站消息的原路回传，及显式开启的桌面对话同步）；支持 `NO_REPLY` 沉默出口、常驻扩展出站把关与兼容型出站过滤脚本。 | Binding 规则 + `sendChecked` + fail-closed 把关 |

#### 为什么「被动收发」成对归属 Binding，而「主动收发」完全解耦？
- 在 `per_account`（整号共享单会话）或跨群共享会话模式下，被动发回必须知道“这条回复要回到哪一个最小粒度的群 / 话题 / PR 代码行”。因此 **被动接收** 必须在入站时为每条消息绑定最小粒度 **`origin`**（`scopeKey`、`chatId`、`threadId`、`replyToMessageId` / 行评 ID），**被动发送** 才能严格沿 `origin` 原路回传，杜绝跨群串回复。
- 而 **主动接收** 与 **主动发送** 的目标 `scopeKey` 均由调用方显式指定，不依赖入站上下文，因此天然独立于 Binding。

#### 路由粒度与精确覆盖（Pass-Through）
- `per_channel`（默认）：每个群 / 话题 / Issue / PR 独立绑定一个 Session，上下文严格隔离；
- `per_account`：同一机器人账号下所有未单独绑定的空间汇聚到一个默认 Session（Router），依靠每条消息的 `origin` 原路回复；
- **精确优先原则**：当某个具体子空间（如 `repo/.../pr/4`）存在启用的精确 Binding 时，路由严格优先命中该精确 Session，不再进入账号默认 Session；解除精确 Binding 后自动回落。这套机制无需新增任何通道概念，即可原生支持 Router → Worker 移交与直通。

---

## 二、完整端到端消息链路

### 1. 一条事件的 8 步标准流转

```mermaid
flowchart TD
    S1["1. 平台入站标准化\n接收原始帧并标准化为统一事件\n（消息 / 非消息通知 / 表情回应 / 按钮回调 / 定时）"] --> S2["2. 身份识别与 Origin 归属\n绑定最小粒度 origin\n标注 senderTrustTier（本机 / 授权主人 / 普通成员）"]
    S2 --> S3{"3. 快通道分流（绕过主会话 FIFO 排队）\n控制面保留指令与审批/提问按钮\n> 统一 CommandRegistry 扩展指令与 wext: 按钮"}
    S3 -->|"控制面指令 / 审批 / 提问 / 急停"| CTRL["进入 Layer 0 控制面状态机\n（权限校验、幂等去重、即时回执）"]
    S3 -->|"命中扩展指令 / wext: 按钮 / 扩展 0-Token 秒回"| EXT["常驻扩展运行时执行\n（0 Token 就地回复/原地改卡，或转交隔离 Session）"]
    S3 -->|"普通消息继续流转"| S4{"4. 被动接收过滤与入站钩子（Inbound）\n基础模式（off/mention/all）\n+ 扩展 onBeforeAgent + 兼容型接收脚本"}
    S4 -->|"drop"| D1["丢弃：不唤醒主 Session（0 Token）\n仅按策略写入本机缓冲供 ① 主动读取"]
    S4 -->|"defer(delayMs)"| BUF["进入延迟合批缓冲\n窗口到期合并增量后重新评估"]
    BUF --> S4
    S4 -->|"dispatch / handoff"| S5["5. Per-Session FIFO 串行调度\n同 sessionId 严格单活队列\n跨 sessionId 保持完全并发"]
    S5 --> S6["6. Session 执行与过程反馈\n• Core HostToolGuard 按信任层级约束工具\n• 按 turnProgressMode 反馈 👀->✅ 或 live_edit+停止按钮"]
    S6 --> S7{"7. 被动发送把关（Outbound）\n过滤 thinking/工具日志与 NO_REPLY\n+ 扩展 onBeforeSend + 兼容型发送脚本"}
    S7 -->|"drop"| D2["拦截不发：记录脱敏审计日志并清理占位卡片"]
    S7 -->|"send / modify"| S8["8. sendChecked 复核并沿 origin 投递\n核对账号指纹、目标路径与回复窗口 TTL\n分片发送、更新反馈状态并触发 onAfterSend"]
```

### 2. 双端可编程切点与常驻扩展层

内核不预设具体业务条件，而是沿用统一的安全与隔离原则开放两档可编程能力（完整协议与生命周期规范见独立文档 [world-extension-runtime.md](file:///c:/Millennium/penguin-harness-im-connector/docs/world-extension-runtime.md)）：

- **常驻扩展运行时（推荐主路径）**：以单进程常驻 Worker 承接事件监听、斜杠指令、原生交互按钮、定时巡检、隔离 `Session` 编排与双端拦截；支持 Level 1 单文件与 Level 2 分层目录包、按群 `scopePolicy` 启停、热重载、3 连败自动熔断回滚与社区包安全导入导出。
- **兼容型无状态过滤脚本（Legacy Hook Filter）**：继续 100% 向下兼容既有 stdin/stdout 子进程入站/出站过滤脚本（概率抽样、连发防抖、出站脱敏与草稿拦截），共享同一套失败兜底原则：
  - **入站失败默认 `drop`**（可显式配置 `onError: "dispatch"`），防止脚本故障引发主会话消息风暴；
  - **出站失败严格 `fail-closed`（默认 `drop`）**，防止脱敏/合规脚本故障时将未处理原文误发至外部群；
  - **凭据零暴露**：严禁向任何过滤脚本或扩展 Worker 进程注入平台 Token / Secret / PEM 私钥。

---

## 三、并发调度、权限边界与运行控制链路

### 1. 多人并发安全（Per-Session 串行 + 跨 Session 并行）
- **调度约束**：控制器为每个 `sessionId` 维护严格 FIFO 串行链——同一时刻仅允许 1 个活跃 Watcher、1 个 `activeTriggerBySession` 与 1 组 `origin` 回发目标；前一条完成送达并卸载 Watcher 后才释放给下一条；不同 `sessionId` 保持完全并发。
- **首消息归并**：对首次建会话（`autoSession`）按 `scopeKey` 加归并锁，杜绝多人同秒首发言创建双份绑定。

### 2. 双维度信任与安全边界（人员信任 × 代码隔离）
- **人员三档信任**：`local_desktop`（电脑桌面主人）> `trusted_controller`（经认主/授权的操作人，重启持久化）> `untrusted_member`（默认所有未授权群友与外部 GitHub 贡献者）。
  - 通过 `packages/core` 注册宿主工具守卫（保持 `core` 对 `world` 零依赖），所有内置工具、MCP 与 World 写工具执行前统一核验当前轮的 `triggerOrigin`；
  - `untrusted_member` 默认落入 `chat_only`：硬拦截全部本机命令、文件读写与规则/扩展修改；
  - 高危审批（跨群共享、单群重开、外发文件、合并 GitHub PR、外部聊天触发修改/导入可执行扩展）仅接受 **桌面待处理中心** 或 **授权操作人私聊确认**，群内任何 `/confirm` 一律拒绝。
- **代码爆炸半径分层（Layer 0 vs Layer 1）**：
  - **Layer 0 不可自改控制面**：六平台长连接、凭据保险库、系统保留指令（`/stop /confirm /approve /reject`）、`sendChecked`、审批与熔断回滚永远不可被扩展或对话自修改；
  - **Layer 1 可热演进扩展层**：本机受信任扩展运行在零凭据轻量 Worker（`standard`）；陌生社区导入扩展强制经零执行静态体检，默认落入独立 **受限硬隔离 Worker（`restricted`：OS 文件/进程权限限制 + 进程内网络全局封口）** 与 **0 群软着陆**（详见 [world-extension-runtime.md](file:///c:/Millennium/penguin-harness-im-connector/docs/world-extension-runtime.md)）。

### 3. 任务过程反馈、打断与交互控制
- **过程反馈（`turnProgressMode`）**：账号级三档——`reaction`（默认：`👀` → `✅`）、`live_edit`（原地刷新进度占位消息/卡片并附 `⏹ 停止` 按钮，被拦截或 `NO_REPLY` 时自动撤回占位不留幽灵文本）、`off`。
- **中途打断（`/stop`）**：IM 发 `/stop`、点 `⏹ 停止` 按钮、或 CLI/桌面触发中止，立即取消当前主 Session 轮次 **及当前空间正在执行的隔离扩展 AI 任务**，释放串行锁并保留完整上下文。
- **会话接力（`/relay`）**：原子完成「源 `scopeKey` 摘绑 → 目标 `scopeKey` 挂载同一 `sessionId` → 双侧透明告知」，原聊天历史留在源处不泄露，AI 记忆连续。
- **通用交互提问卡（`world_ask_user`）**：Agent 发起 2–4 选项决策卡（支持原生按钮平台直接渲染，其余平台自动降级编号文本；校验作答人、幂等防重、超时置 `expired`），作答后原地冻结并回流原 Session 续跑。
- **真实遥测原则**：`/status` 与 `/sessions` 只展示 Penguin 原生真实状态，严禁编造或估算指标。

---

## 四、全生命周期场景建模与三端能力对齐

### 1. 三端交互降级矩阵

| 环节 | Penguin 桌面端（增强体验） | 纯 IM 对话（无私有 UI） | 纯终端 CLI（原子兜底） |
|---|---|---|---|
| **扫码接入**（微信 / QQ） | 聊天流内展示二维码卡 | 二维码图片发私聊或一次性本机链接 | `penguin world auth login <p> --qr` |
| **密钥接入**（TG / DC / 飞书 / GitHub） | 聊天流内 `WorldOnboardCard`（5 分钟本机录入表） | 禁发第三方明文；提供 5 分钟一次性本机链接或 CLI 命令 | `penguin world auth set <p> --prompt` |
| **高危审批 & 提问卡** | 顶栏统一「待处理中心」抽屉 | 支持原生按钮的平台渲染按钮；其余平台降级为编号文本或私聊 `/confirm` | `penguin world approvals` / `ask` |
| **日常配置与过程控制** | 简洁视图（对话优先 + 预填底部原生输入框）+ 按需高级视图 | 自然语言驱动 Agent 工具 + 跨平台 `/stop` `/status` `/sessions` `/relay` `/help` | `penguin world status / binding / filter / stop / relay / handover / workers` |
| **扩展、精选包与社区包** | 高级视图「扩展」工作台（一键精选包、源码/配置/Diff/多步试跑/日志/导入导出） | 自然语言调用 `world_extension`（先 `capabilities` 自省 → 装包或按需编写） | `penguin world ext capabilities / packs / install / test / logs / export / import` |

### 2. 阶段 0 → 阶段 4 典型行为链路

- **阶段 0–1（接入与安全默认）**：对话触发 `world_onboard` 录入凭据（直写隔离保险库、零进 Prompt）→ 首条私聊一键认主 → 首次进群默认 `discover_only` 静默发现不乱发言。
- **阶段 2（单人 & 可编排单群）**：私聊作为全多模态随身助手；群聊默认 `per_channel` + `mention` + 群友只读沙箱；确定性玩法、过滤把关与按需隔离分析均通过外部扩展实现。
- **阶段 3（四类多群协同）**：① 平行隔离多群；② 源群留存 + ① 主动拉取 / 定时扩展 → ② 主动汇总播报；③ 审批式跨群共享（沿各自 `origin` 原路回复）；④ 私聊指挥台遥控多群。
- **阶段 4（IM × GitHub 的 Router-Worker 研发闭环）**：
  ```mermaid
  flowchart LR
      IM["主人 IM 或 GitHub 新 Issue"] --> R["常驻 Router Session\n分诊 / 静默 NO_REPLY / 派发任务"]
      R -->|"handover（同 Scope 防重 · 并发上限可配）\n派生独立 Session + 隔离 Git Worktree"| W["独立 Worker Session\n改代码 -> 跑单测 -> 推分支 -> 开 PR"]
      W -->|"自动 binding set（精确 PR Scope 优先）"| PR["GitHub PR #N\n人类在代码行下提交 Inline Review"]
      PR -->|"Pass-Through 直通原 Worker，零打扰 Router"| W
      W -->|"推送修复 commit + 行内回复 + github.pr.checks\n(遇 405/409 冲突自动唤回 Worker Rebase)"| APR["主人 IM 收到原生按钮审批卡\ngithub_pr_merge"]
      APR -->|"点击批准"| DONE["GitHub API 真实 Merge 进 main\nhandover --release --cleanup-worktree 摘绑并清理 Worktree"]
  ```

---

## 五、四象限精确执行细则与平台能力边界

### 1. 四象限运行细则（禁止边界混淆）

| 象限 | 精确触发与执行顺序 | 严禁越界的边界约束 |
|---|---|---|
| **① 主动接收（Active Pull）** | 查账号在线态与权限 → 支持云端历史的平台优先拉远端历史（标注 `source: "remote"`）；无云端接口的平台读受控本机缓冲（标注 `source: "local"`）→ 自动清洗平台系统噪音并支持 `sinceSeq`/`beforeSeq` 与游标推进。 | **不依赖 Binding 存在**；未开启本机记录且无远端历史时必须返回 `retained: false`，严禁编造；不受被动入站脚本影响。 |
| **② 主动发送与动作（Active Push / Action）** | 校验账号在线态、调用者信任层级与 L3 平台能力 → 过 `sendChecked`（核对账号指纹与目标 `scopeKey`）→ 直调平台发送/动作 API（含附件与分片）。 | **完全独立于 Binding**；**不经过被动 `outbound` 过滤脚本**，避免误伤主人或 Agent 显式操作。 |
| **③ 被动接收（Passive Inbound Hook）** | 标准化入站事件 → 绑定最小粒度 `origin` 与 `senderTrustTier` → **(a) 控制面与扩展快通道**（系统保留指令与审批/提问卡 > 扩展指令与 `wext:` 按钮）→ **(b) 首次进群 `discover_only` 保护** → **(c) 基础唤醒模式**（`off` / `mention` / `all`）→ **(d) 扩展 `onBeforeAgent` 与兼容型接收脚本链** → **(e) Per-Session FIFO 串行入队**。 | 返回 `drop` 时 0 模型调用、0 回复；同 `sessionId` 绝不并行双 Watcher；`autoSession` 并发首消息必须归并为 1 条绑定与 1 个会话。 |
| **④ 被动发送（Passive Outbound Hook）** | 覆盖 `inbound_reply` 与 `desktop_sync`（默认关闭）→ **(a) 过滤内部 thinking/工具日志与 `NO_REPLY`** → **(b) 扩展 `onBeforeSend` 与兼容型出站脚本链**（严格 fail-closed 默认 `drop`）→ **(c) `sendChecked` 复核**（指纹、目标 `scopeKey`、回复窗口 TTL、15 分钟离线陈旧拦截）→ **(d) 平台分片投递与进度终态更新** → **(e) 触发 `onAfterSend`**。 | 回复窗口过期或超过离线时效绝不偷偷群发；结果不明标 `uncertain` 不盲重发；`desktop_sync` 与 `inbound_reply` 严格互斥；出站脚本异常绝不泄露未脱敏原文。 |

### 2. 六平台接入与核心能力边界

| 能力域 | 支持情况与诚实边界 |
|---|---|
| **实时连接与核心收发** | 飞书（零依赖二进制 Protobuf WS）、Discord（Gateway + REST）、Telegram（长轮询 + Forum 话题）、QQ（官方网关）、GitHub（App RS256 轮询 + HMAC Webhook）均已真网闭环；微信完成协议层与 Mock 闭环（待具备真机测试号后补实网验收）。 |
| **远端历史 vs 本机留存** | 飞书 / Discord / GitHub 支持远端历史拉取（含 PR 行评与 Discussion 优雅降级）；QQ / Telegram / 微信无云端群历史接口，仅依赖显式开启的本机留存，缺数据时如实报错或返回 `retained: false`。 |
| **原生交互按钮与原地改卡** | 飞书 / Discord / Telegram 支持原生交互按钮、自动 ACK 与 `updateOrigin` 原地改卡（附带文件产物时先原地更新再追加精简伴随附件）；QQ / 微信 / GitHub 由 World 层自动降级为编号文本或指令交互。 |

---

## 六、独立全栈插件架构（9 层单向无环 DAG）

`@penguinharness/world` 以严格单向无环的 9 层结构交付（Server · Web · CLI · Skills），遵循 **零外部运行时依赖、零循环依赖、严格逐层向下依赖** 三条结构规范：

| 层级 | 模块域 | 职责边界 | 允许依赖 |
|---|---|---|---|
| **L0** | 共享词汇与窄端口（`shared`） | 领域类型契约、扩展协议词汇与宿主窄接口定义 | 无 |
| **L1** | 持久化存储（`storage`） | 独立插件数据库、账号/绑定/规则/水位/扩展快照/隔离 KV/运行日志持久化与加密凭据保险库 | L0 |
| **L2** | 平台传输适配（`transports`） | 异构平台长连接与轮询、协议帧标准化、原生交互与原子动作协议翻译 | L0 |
| **L3** | 能力声明与诊断（`capabilities`） | 分平台能力矩阵声明、兼容性校验与 8 步链路归因 | L0 |
| **L4** | 核心调度引擎（`engine`） | 四象限路由与 FIFO 串行调度、统一命令注册、常驻扩展运行时与安全隔离、离线追赶、审批与发前复核 | L0–L3 |
| **L5** | Agent 工具与守卫（`agent`） | 面向模型的只读/写工具暴露与三档身份工具沙箱守卫 | L0–L4 |
| **L6** | 插件挂载与服务接口（`server`） | 插件生命周期挂载、确定性热卸载反注册与 HTTP / Webhook 路由 | L0–L5 |
| **L7** | 终端接口（`cli`） | 独立 `penguin world` 命令集（仅经由 HTTP 与本机服务通信，支持自动探测） | L0 |
| **L8** | 桌面交互界面（`web`） | 对话优先的简洁视图、按需展开的高级运维与扩展工作台、统一待处理中心与内嵌接入卡（仅经由 HTTP 通信） | L0 |

> **跨层解耦铁律（防平台细节泄漏）**：
> - **L2 独占协议翻译**：平台私有帧解析、回调 ACK、原地消息编辑及卡片/按钮/组件结构序列化必须封装在 L2 传输层内部，对外只暴露标准化事件与统一原子动作；
> - **L3 独占能力声明**：某平台是否支持原生按钮、原地编辑、远端历史、表情回应等能力一律由 L3 能力矩阵声明；
> - **L4 与外部扩展保持平台无关**：L4 引擎与用户扩展不得解析平台私有帧、不得拼接平台私有协议结构、不得硬编码平台名称集合做能力分支。

---

## 七、三层纯本地热演进 & 笔记本离线恢复治理

### 1. 纯本地优先（零 Git 强依赖）三层热演进边界

普通本地目录即可完成完整版本演进（处于 Git 仓库时自动附带 commit/branch 元信息）：

1. **轻量过滤规则层（兼容型 Hook Filter）**：SQLite 滚动保留 20 版内容快照，支持真实消息 Dry-Run 干跑、3 连败自动熔断回滚与热切换，零影响在跑 Session。
2. **常驻扩展运行时层（单文件 & 分层插件包）**：单扩展代际热重载、20 版 SQLite 快照与 3 连败熔断、按群 `scopePolicy` 实时生效、受限硬隔离运行以及零隐私 `.wext.json`/`.zip` 导入导出与覆盖 Diff 审阅（详见 [world-extension-runtime.md](file:///c:/Millennium/penguin-harness-im-connector/docs/world-extension-runtime.md)）。
3. **重度插件本体层（`@penguinharness/world` 本体升级）**：依赖宿主 `library/plugin` 通用 `.tgz` 快照（滚动 10 版）与同 PID 进程内 ESM 代际热重载，加载或自检失败自动回滚，非 World 会话保持在线零中断。

### 2. 笔记本离线恢复与「开机消息洪峰（Offline Catch-Up）」治理

通过 **持久化水位（`world_transport_watermarks`）+ 三档冷启动策略 + 15 分钟陈旧回复硬护栏** 统一治理 6 平台离线积压：

| 平台类别 | 离线恢复机制 | 防洪峰与诚实边界 |
|---|---|---|
| **Telegram（游标拉取）** | 持久化 `nextOffset`；冷启动宽限窗内标记 `isOfflineCatchUp: true` | 按三档策略消化，不盲刷主模型 |
| **GitHub（状态轮询）** | 持久化 `lastSyncedAt` + 滚动 `seenEventIds`（上限 500） | 按仓库/Issue/PR 聚合成单轮摘要，二次重启 0 重复触发 |
| **Discord / 飞书（实时推送 + REST 补拉）** | 持久化各群/频道 `lastMessageId`；开机补拉增量（硬顶 `maxPullPerScope = 50`） | 离线消息按策略合并处理，绝不逐条轰炸大模型 |
| **QQ / 微信（无云端历史拉取）** | 持久化 `lastOnlineAt`；开机诚实记录离线时间窗 | 绝不编造离线缺失消息，仅响应上线后新消息 |

- **三档策略**：`skip_to_now`（IM 群默认：推进水位、0 模型调用、0 刷屏）、`digest_batch`（工作群 & GitHub 默认：每 `scopeKey` 压缩为 1 条离线汇总信封，支持 `digestTarget: "owner_dm"` 仅报主人私聊）、`replay_recent`（私聊默认：仅回放近期窗口内少量消息，超限自动降级）。
- **硬安全护栏**：`sendChecked` 对非私聊陈旧离线消息强制校验 `maxPassiveReplyAgeMs`（默认 15 分钟），超期直接拦截并返回 `stale_offline_reply_blocked`，杜绝开机后向群里回复过时消息。
