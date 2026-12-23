# World 常驻扩展运行时架构规范（v1.1）

> 本文档是 [world-product-modeling.md](file:///c:/Millennium/penguin-harness-im-connector/docs/world-product-modeling.md) 的专题配套规范，定义 World 如何在 **确定性 IM Bot 工作流（Workflow）** 与 **Penguin Agent Loop（LLM 推理）** 之间建立一层零依赖、可热演进、可安全分享的常驻扩展运行时。
>
> **阅读定位**：本文只约定核心模型、能力契约、安全红线与分层约束，不绑定具体代码实现细节。

---

## 一、设计动机：补齐 Workflow 与 Agent Loop 之间的中间层

传统 IM Bot 框架（如 AstrBot / Koishi / NoneBot）擅长确定性、0 Token、毫秒级响应的插件生态，但缺乏通用的复杂推理与自主执行能力；而纯 Agent Loop 擅长长程推理与工具编排，却不适合承接高频、确定性或带状态的群聊逻辑（如 `/签到`、防刷屏迎新、定时巡检、链接去重入库）。

World 常驻扩展运行时把两者自然融合为同一套四段式心智模型：

```text
触发（事件 / 指令 / 按钮 / 定时）
  → 确定性过滤与计算（0 Token · 毫秒级 · 隔离 KV / 文件）
  → 按需拉起隔离 Agent Loop（ctx.session.run · 不污染主群对话）
  → 投递与沉淀（原生回复 / 原地改卡 / 开放 .json & .md 文件）
```

**三条不可妥协的架构铁律**：
1. **内核零业务硬编码**：具体玩法（群梳理、资讯捕手、读空气、签到、群管等）一行都不写进内核，全部作为外部扩展加载；精选包仅作为只读静态资产提供按需安装，绝不默认静默全开。
2. **零外部运行时依赖**：所有扩展运行在 Penguin 内置 Node 运行时（`process.execPath`）上，只允许标准 ESM 与 `ctx` 原语，严禁要求用户执行 `npm install` 或编译原生插件（重型能力归宿主工具/MCP）。
3. **少造名词、对齐直觉**：沿用 Penguin 原生术语（`session` / `SKILL.md`）与 World 四象限动作（`reply` / `send` / `history` / `action` / `ask`），所有原语扁平挂载在 `ctx` 下。

---

## 二、统一事件模型、指令注册与 6 阶段生命周期

### 1. 五类标准事件（`WorldEvent`）
入站流不再局限于“用户聊天文本”，而是统一抽象为五类标准事件：
- `message`：普通用户聊天消息（文字、图片、文件、引用）；
- `notice`：平台系统通知（成员入群 `member_join`、退群 `member_leave`、消息撤回 `message_recall`）；
- `reaction`：消息表情回应；
- `interaction`：原生交互按钮回调（定向匹配 `wext:` 前缀）；
- `schedule`：定时任务触发（支持固定间隔 `intervalMs` 与带时区、离线补跑防重的 `cron` 表达式）。

### 2. 统一 `CommandRegistry` 与优先级护栏
- 所有内置控制指令与扩展斜杠指令同源注册，支持别名、参数解析、权限分层（`anyone | trusted_owner | private_only`）与自动 `/help` 汇总；
- **系统保留字绝对优先**：`/stop`、`/status`、`/sessions`、`/relay`、`/confirm`、`/approve`、`/reject`、`/help` 属于 Layer 0 控制面，任何扩展均不可覆盖或劫持；
- **免 `@` 触发与按群作用域**：命中已启用扩展指令时，允许在群聊内绕过普通消息的 `仅 @` 限制直接响应，并严格受该扩展的 `scopePolicy`（`all` / `only` / `except`）约束。

### 3. 六阶段生命周期与多插件共存

```mermaid
flowchart LR
    E["WorldEvent 入站"] --> P1["Stage 1 · onEvent\n原始事件 / wext: 按钮 / notice / reaction"]
    P1 --> P2["Stage 2 · onCommand\n统一指令注册表匹配（0 Token 快通道）"]
    P2 --> P3["Stage 3 · onBeforeAgent\n进入主 Session 前改写 / 拦截 / 延后"]
    P3 --> LLM["主 Session Agent Loop"]
    LLM --> P4["Stage 4 · onBeforeSend\n出站把关（严格 fail-closed）"]
    P4 --> SEND["sendChecked 复核送达"]
    SEND --> P5["Stage 5 · onAfterSend\n异步后置统计与审计"]
    SCH["定时器 / 离线补跑"] --> P6["Stage 6 · onSchedule\n主动巡检与跨群播报"]
```

- **决策原语**：钩子返回统一决策集合——`next`（继续）、`modify`（改写文本/格式）、`reply`（0 Token 就地回复并短路主 LLM）、`handoff`（转交主 Session 处理）、`drop`（静默丢弃）、`defer`（暂缓合批）；
- **多插件共存（`priority` + `observe`）**：同阶段按 `manifest.priority`（默认 `100`）升序执行；声明 `observe: true` 的扩展以旁听模式执行，允许执行落库/贴表情等副作用但强制不阻断后续扩展与主流程；
- **熔断与热重载**：单扩展连续异常达到阈值（默认 3 次）自动熔断（`tripped`）并回滚到最近稳定快照，通道与其他扩展零中断；热重载不保留进程内存态，持久态统一归属隔离 KV 与数据文件。

### 4. 自然语言代执行与缓存友好增量感知
- **统一双入口**：所有已启用扩展指令同时支持「用户直发 `/指令` 零 Token 快通道」与「自然语言经由 Agent Loop 调用统一代执行动作触发」，复用同一 `onCommand` 入口与回执/审计链路，扩展作者无需编写额外意图解析代码；直投模式下结果直接送达目标空间并提示主对话避免重复复述。
- **零提权身份继承**：代执行严格继承当前对话真实触发者的身份标识、信任层级与空间范围边界，受 `scopePolicy`、指令权限分级及系统保留字护栏约束，绝不因经由 Agent 调用而提升权限或跨群越界。
- **Prompt 缓存友好原则**：严禁动态改写静态 System Prompt 或增删顶层工具清单以破坏前缀缓存；仅在会话首次入站或当前空间可用扩展指令指纹发生变化时，向用户消息信封增量附带一行确定性指令摘要，未变更轮次零额外注入。

---

## 三、双形态扩展包与「数据 / 呈现解耦」范式

### 1. 渐进双形态包结构
- **Level 1 单文件扩展（`<name>.mjs`）**：零目录开销，适合轻量玩法与单点过滤；
- **Level 2 目录化分层扩展包（`<name>/`）**：面向可维护的跨平台组合能力，标准职责分层：
  - `manifest.json`：元信息、钩子/指令/定时声明、`priority`/`observe` 与按群可覆盖的 `configSchema`；
  - `index.mjs` + `lib/*.mjs`：入口与纯逻辑模块（支持包内相对 ESM 导入与整包代际热重载）；
  - `SKILL.md`：供 `ctx.session.run` 隔离推理时自动加载的专用提示词与输出约束；
  - `templates/*`：供 `ctx.template(relPath)` 只读加载的视图模板（彻底摆脱直接文件系统依赖）。

### 2. 数据与呈现解耦原则
- 复杂分析或聚合型扩展**不应**把成果锁死在某种单一富文本卡片里；
- 推荐统一落盘两份开放产物到扩展受控数据目录：
  - **结构化 `.json`**（给 Agent 随时读取、追问、二次编排）；
  - **简洁 `.md`**（给人直接扫读与归档）；
- 精美 HTML 看板、海报或交互卡片仅作为 **0 Token 按需渲染的投递视图**，通过按钮或子命令即时派生。

---

## 四、扁平 `ctx` 能力契约与无副作用试跑

扩展运行在**零凭据**独立 Worker 进程中，所有外部能力通过受控的扁平 `ctx` 经由主进程代理调用：

| 能力域 | 语义原语 | 边界与约束 |
|---|---|---|
| **消息与交互** | `ctx.reply`、`ctx.send`、`ctx.ask`、`ctx.waitNextMessage` | 支持附件与原生按钮（`updateOrigin: true` 原地改卡，附带文件时自动先改卡再发精简伴随附件）；`ctx.send` 复用 ② 主动发送与 `sendChecked` |
| **空间与上下文** | `ctx.scopes`、`ctx.history`、`ctx.downloadAttachment`、`ctx.action` | `ctx.history` 复用 ① 主动接收并默认清洗平台系统噪音；附件下载严格惰性按需、限域且限额；`ctx.action` 在 `restricted` 模式禁用 |
| **隔离推理** | `ctx.session.run({ prompt, skill?, isolate?, json? })`、`ctx.session.handoff` | 后台独立 Session 不污染主群记忆；支持 `json: true` 自动去围栏与失败轻量纠错重试；长耗时自动反馈 `👀` 且可被 `/stop` 中止 |
| **状态与资产** | `ctx.kv`（`get/set/del/list/incr` 返回纯数值）、`ctx.files`（`read/write/list/url`）、`ctx.template`、`ctx.config` | 按 `(extName, scopeKey)` 严格隔离；`ctx.files` 限域 `data/` 并执行容量与文件数配额自动淘汰；`ctx.template` 仅只读包内 `templates/*` |
| **外部网络** | `ctx.fetch` | 仅在 `standard` 模式开放；`restricted` 模式硬拒绝 |

- **多步有状态无副作用试跑（`dryRun`）**：支持在真实群 `scopeKey` 上以单步或多步序列模拟触发（共享内存级临时 KV/文件，跑完即毁、零外发副作用，支持 `mockSessionText` 与 `mockAttachment`），供开发者与 AI 在上线前完整验证状态机。
- **1 步能力自省（`capabilities`）**：为 Agent 提供单一只读自省入口，一次性返回钩子阶段、扁平 `ctx` 签名、当前在线各平台真实支持的动作矩阵、系统保留指令、内置精选包与当前运行时的受限隔离能力。

---

## 五、双层安全隔离与去中心化社区包流转

### 1. 运行时双层 Worker 隔离模型
- **共享轻量 Worker（`mode: "standard"`）**：面向本机自写或已明确信任的扩展，共享单常驻进程以保持低分发延迟，放行 `ctx.fetch` 与受控 `ctx.action`，进程环境始终 **0 凭据**。
- **独立受限硬隔离 Worker（`mode: "restricted"`）**：面向所有新导入的陌生社区包，按需隔离到独立子进程：
  1. **引擎级文件与进程隔离**：启用 Node 原生 `--permission`（兼容探测 `--experimental-permission`），仅授予 Worker 引导脚本与活跃受限扩展自身路径的最小 `--allow-fs-read`，零写盘、零子进程、零 Worker 权限；若宿主 Node 版本不支持权限旗标，必须在能力自省与前端明确告警提示，绝不静默伪装已隔离；
  2. **进程内网络全局封口**：在加载任何用户扩展模块前，以不可写/不可配置属性封禁 `globalThis.fetch`、`WebSocket`、`EventSource`（调用即抛网络拒绝错误）并冻结原生绑定入口，封死绕过 `ctx.fetch` 的外发路径。

### 2. 去中心化包导入导出与安全软着陆
- **零依赖三合一格式**：支持 `.wext.json`（确定性 SHA-256 校验）、纯 `node:zlib` 标准 `.zip` 与 GitHub 目录 / Raw HTTPS URL；不做中心化插件市场服务器。
- **导出零隐私外泄**：只打包允许源码与模板（`manifest.json`、`index.mjs`、`lib/*`、`SKILL.md`、`templates/*`），强制剥离 `data/`、`.attachments/`、`ctx.kv`、凭据与本机群配置覆盖。
- **导入前零执行安全体检**：
  - 防 Zip-Slip、防符号链接、总解压 ≤ 2 MB / ≤ 32 文件；
  - 对所有 JS/ESM 执行语法校验与静态安全扫描：硬拦截高危进程/网络/执行模块（`child_process`、`worker_threads`、`vm`、`net`/`tls`/`http`/`https`、`process.env`、`eval`/`new Function`、动态 `node:` 导入），对 `node:fs` 与裸网络调用标红告警；
  - 覆盖同名已安装扩展时，自动生成新旧源码差异清单供逐行审阅；
- **默认安全软着陆**：命中 `block` 级风险默认禁止安装；体检通过后默认以 `mode: "restricted"` + `scopePolicy: { mode: "only", scopes: [] }`（0 群静默）落盘，由用户在确认或单群试跑后再逐步放开生效范围；外部聊天会话发起的扩展写入/导入必须经过本机审批。

---

## 六、跨平台交互与分层纯净度规范

### 1. `wext:` 原生按钮交互契约
- **前缀与优先级**：回调前缀严格遵循 `wext:<extName>:<buttonId>`，路由优先级排在所有控制面保留前缀（`wstop:` / `wapp:` / `wask:` / `wown:`）之后，绝不劫持审批、提问或急停；
- **跨平台回调限长护栏**：当回调负载超过最严平台字节上限（如 Telegram 64 UTF-8 字节）时，由运行时透明映射为定长短令牌并在回调入口还原，扩展无需感知平台长度差异；
- **即时 ACK 与原地更新**：匹配按钮回调后立即非阻塞发送平台 ACK 防转圈超时；`updateOrigin: true` 优先原地更新原卡片/消息并保留更新后的按钮，若同时携带文件产物则追加精简伴随附件消息而不重复整张卡片。

### 2. 平台无关性边界
- **协议细节归 L2**：交互按钮的回调帧解析、ACK、原地消息编辑与各平台卡片/按钮结构序列化必须统一封装在 L2 传输层，对外提供一致的标准化事件与跨平台原子动作；
- **能力差异归 L3**：平台是否支持原生按钮、原地编辑与富交互组件一律由 L3 能力矩阵声明，不支持的平台由投递层自动优雅降级；
- **扩展与 L4 保持纯净**：扩展作者只需使用 World 抽象语义声明按钮与回复，无需在扩展或 L4 引擎中判断具体平台名称。
