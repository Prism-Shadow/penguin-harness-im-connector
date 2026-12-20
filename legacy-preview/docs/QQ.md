# 从接入一个 QQ 账号到两个群各自回复

## 先分清谁负责什么

| 我想做的事 | 入口 | 实际执行者 |
| --- | --- | --- |
| 查看机器人、群、私聊和权限 | `world ls`、`world status --json` | World 读取 Receiver 已经获准的范围 |
| 临时看一个位置的新消息 | `world watch qq1/a --event mention` | World 在命令运行期间观察，不创建会话 |
| 让 Agent 持续接入 | `world binding` | Connector 管理绑定，Penguin 创建 Session、执行 Task |
| 在本群重开 | 直接点名并发送 `/new` | 宿主检查当前事件、权限和版本，直接轮换 |
| 让两个群共用会话 | 管理员私聊提出请求，查看预览后确认 | Agent 提议，Connector 核对授权并整体切换 |
| 发布报告 | 获授权成员点名请求，宿主登记产物 | World 和 QQ 分别复核外发权限 |

`qq1` 是账号别名，`qq1/a`、`qq1/b` 是两个测试群，`qq1/dm` 是私聊。飞书还可以有更深的话题路径。路径只用于查找，实际路由核对平台、账号和位置生成的稳定键。原事件保留最细来源。共用 Session 只改变可用的上下文，答复仍跟随各自的原事件。

## 准备一个隔离项目

**独立插件。** 按[安装与回退指南](INSTALL.md)配置和检查宿主，直接使用已安装目录中的 `local-world/cli.mjs` 和 `local-world/agent.mjs`，无需设置开发路径。下文账号权限、绑定和配对操作两种方式通用。

**联合开发目录。** 以下四步仅用于从源码构建的完整工作区。

1. 按[安装步骤](../README.md)生成并验证干净目录。命令示例中的 `world` 对应 `node <安装目录>/receiver/runtime/node_modules/world/src/cli.mjs`。宿主入口和 CLI 使用同一份安装。开发机不需要全局安装特定名称的 npm 包。
2. 在专用 Penguin 项目中启用 `<安装目录>/receiver/dist/index.js`。按[宿主启动说明](https://github.com/SXP-Simon/penguin-harness/blob/c9d4d1dfc3aee36e0af269121e6c0d609b9ee523/plugins/world-receiver/HOST.md)配置独立数据目录、工作区、端口和绑定数据库。联合安装已包含运行时，跳过手动复制源码步骤。`PENGUIN_WORLD_CLI` 用安装内 `penguin/packages/cli/dist/penguin.js` 的绝对路径。
3. QQ 账号凭据仍由 Penguin 的消息服务管理。先停止同账号的其他网关进程，保留原配置和停写后的数据库备份。数据库锁只保护使用同一个库的 Worker，不能阻止另一个项目重复登录。使用[QQ 配置说明](https://github.com/SXP-Simon/penguin-harness/blob/c9d4d1dfc3aee36e0af269121e6c0d609b9ee523/plugins/world-receiver/QQ.md)核对已有账号、位置指纹和受信任的发送者。配置中不填应用密钥。
4. 如需受托操作，为这一项目单独登记 World 工具服务，入口为随包 `world/src/agent.mjs`，使用独立的 `WORLD_AGENT_TOKEN` 和本机 `WORLD_HOOK_PORT`。Server 和工具都设置 `WORLD_AGENT_PROFILE=delegated`，Server 另设 `PENGUIN_IM_DELEGATED=1` 与 `WORLD_AGENT_ENTRY`。只登记规定的工具服务，审批模式使用 `always-ask`。完整构造见[临时 Agent](../plugins/world-receiver/test/agent-lab.mjs)。管理令牌 `WORLD_HOOK_TOKEN`、平台令牌 `WORLD_TOKEN` 及应用凭据均不得给模型。普通聊天不需要这些委托权限。

以下是 `PENGUIN_WORLD_QQ` 的示例结构。占位符均需替换，实际群主设置决定平台是否投递普通消息、是否允许主动发言。两项分别核对。

```json
{
  "appId": "<测试机器人应用 ID>",
  "alias": "qq1",
  "channels": [
    {
      "name": "a", "kind": "group", "peer": "<群 A 指纹>",
      "exclusive": true, "autoSession": true, "receive": "mention",
      "reply": { "subscription": "a", "consumer": "penguin" }
    },
    {
      "name": "b", "kind": "group", "peer": "<群 B 指纹>",
      "exclusive": true, "autoSession": true, "receive": "all",
      "reply": { "subscription": "b", "consumer": "penguin" },
      "send": true, "sendMedia": true
    },
    {
      "name": "dm", "kind": "private", "peer": "<私聊指纹>",
      "exclusive": true,
      "reply": { "subscription": "dm", "consumer": "penguin" }
    }
  ]
}
```

A 只允许原事件文字回复。B 多开了普通收件、主动发送和媒体发送。让 B 能看见未点名消息仍需单独设置观察者或监听器。示例未开放附件读取。接管后若不建立处理关系，旧桥也不会代答该位置。

## 选一条接入路径

以下命令的尖括号表示必须用实际返回值替换的字段。先查看当前项目和账号，确认只出现打算接入的来源。

```sh
world status --json
world ls
world ls qq1
world binding health
world binding ls --status
```

**从账号开始**　执行一次预览，核对能自动分配的群、稳定键和回发能力。保存时传回本次选择摘要。选区变化需重新预览。符合条件的群首次收到本人直接点名的有效文字后分配新会话，并在同一条输入上执行任务。单一账号规则不接管私聊。

```sh
world binding ls --account qq1 --json
world binding set team --scope qq1 --agent <Agent_ID> --selection <本次预览的selection> --back origin
world binding ls --accounts --json
```

**从已有会话开始**　选定同项目、同 Agent、同工作区的独立私聊会话。也可以先用 Penguin 创建空会话。每条绑定只连接一个具体位置和一个会话。

```sh
world binding set private --scope qq1/dm --scope-id <私聊key> --session <私聊Session_ID> --on message --back origin
world binding ls --session <私聊Session_ID> --status
```

**从群开始**　用 `world binding ls --scope qq1/b --status` 反查该群已有关联。在同一群另设观察者时用 `--on message --observe`，不带 `--back origin`。观察不会启动模型，也不会自动写入另一个会话。一个来源只允许一个自动原路回发者。

## 授权、分享和退出

| 身份 | 如何核对 | 允许的操作 |
| --- | --- | --- |
| 普通成员 | 当前入站事件 | 正常问答，没有管理和文件外发权限 |
| `operator` | 仅指定群，预选发送者 | 在该群查看或重开当前对话 |
| `steward` | 独占私聊，并明确列出群 | 仅能对授权群提出共享或拆分，并由同一私聊确认 |
| `reporter` | 仅指定群，预选发送者 | 在该群请求生成报告或发送已批准文件 |
| 本机管理员 | 独立管理令牌 | 查看、建立、确认、撤销授权和选择文件 |

发送者用可信入站事件的 `sender` 摘要核对。同一个人在不同位置的摘要可能不同。昵称、群主显示名、截图和引用都不能代替这个校验。以下假设已有 a、b、private 三条具体绑定，版本均为 1。自动分配的名称请按 `world binding ls --status` 替换。

```sh
world identity begin --binding private --if-version 1 --role steward --target a@1 --target b@1
world identity begin --binding a --if-version 1 --role operator --sender <群A发送者摘要>
world identity begin --binding b --if-version 1 --role reporter --sender <群B发送者摘要>
```

每次只处理一个挑战。本人五分钟内在对应私聊直接发 `/pair <短码>`，群内还要点名机器人。本机管理员执行 `world identity pending`，核对发起人、来源、角色和目标，再执行 `world identity confirm <挑战ID> --sender <实际发送者摘要>`。仅提交短码不会自动生效。新授权只接纳管理员确认时记录的收件位置之后的新请求。正在等待处理的消息不会继承新权限，确认后请重新提出操作请求。

- 管理员私聊说“请让群 A 和群 B 共用一个新的会话”。Agent 获取自己有权查看的绑定并提议变更。只有同一个人的同一私聊直接发送预览里的 `/confirm <短码>` 才会执行。任一版本或权限失效整批停止。默认新会话为空，旧历史不导入。私聊和旧群会话分别保留。
- 共享后在 A 点名发送 `/new`，A 进入新会话，B 仍在原共享会话。旧任务不能继续从 A 自动回发。确定性命令不交给模型。自然语言重开需要模型提交实际工具请求。
- 用 `world identity ls` 找到授权 ID，执行 `world identity revoke <授权ID>`。撤销或替换原共享授权、解绑贡献来源或整体拆分会封存受影响的旧共享历史。检查 `world binding health` 的 `bindings.blocked` 和 `history.blockedSessions`。本机管理员可核对绑定后用兼容入口 `world hook rotate <绑定名> --if-version <当前版本>` 切到干净会话。封存不删除历史。

## 发送文件和核对结果

点名说“请生成测试报告并发到本群”或“总结一下今天的讨论，生成一份 PDF 发到群里”。发送意图采用受限句式。仅要求生成不授予发送权。报告内容来自模型，宿主按 TXT 或 PDF 制作并登记。PDF 阅读器需要支持中文替代字体，遇到不支持的字符会拒绝生成。

发送本机文件时，请先联系操作者，再在目标群点名说“请把已批准的文件发到本群”。本机操作者在 25 秒窗口内核对 `remainingMs`、文件内容与目标。任务总时限 45 秒。路径可能留在命令行历史。

```sh
world artifact ls
world artifact approve --event <事件摘要> --binding <绑定名> --if-version <版本> --sender <发送者摘要> --file "<本机文件绝对路径>"
```

Agent 只能提交本次登记的产物 ID，不能浏览本机文件。平台允许、接入配置、当前授权和原任务缺一不可。发送前复查内容摘要和绑定。文件登记到 QQ 与消息投递是两步，后一步被拒绝时字节可能已上传。平台成功回执、客户端可见、下载内容一致需分开核对。

## 排障与回退

1. 先查 `world status --json`，再查 `world binding health`。关注 `qq.connection` 以及 `qq.coverage` 中的 `exclusiveWithoutBinding`、`awaitingFirstInput`、`observing` 和 `subscribed`。不能确认连接或账号时不会推测各群状态。工作进程独占锁与 QQ 接管是两个不同指标。
2. 用 `world binding ls --scope qq1/a --status` 检查当前版本与最近行为。`world binding rm <名字> --if-version <版本>` 只解除该关系。自动管理的来源会暂停，原 Session 保留。
3. 断线或重启后先核对任务、`groupChanges`、`artifactSends` 和未确认输出。未知提交不自动补发。请求正文没有持久恢复保证，必要时请本人重发。切换或分配中断可能保留空 Session。
4. 回退时先停止新宿主，核实端口、Worker 和网关均已退出，恢复原插件和账号配置，再启动旧接入。首次写入新角色授权会把绑定库升至 v6。v4 和 v5 的原授权仍可读，没有记录当时的收件位置，需要设置这项限制时请重新配对。封存历史至少需要 v5。旧版本请恢复与它兼容的停写备份，勿手工改版本号或让两个实例同时接收。
