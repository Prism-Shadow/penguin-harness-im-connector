# 独立安装、验证与回退

桌面试用版自带兼容宿主。想直接使用 QQ 时见 [Windows 启动与配对](WINDOWS.md)，查本次版本与部署证据见[桌面验收](PREVIEW.md)。下面的原生插件步骤面向已有兼容 Server 的维护者。

**已有可信交付目录时，先从根目录执行 `node lab/check.mjs`。** 它会创建临时项目，使用真实 Penguin Server、CLI 和本地隔离数据。无需登录 QQ，不发送外部消息，不调用在线模型。验收后退出。Windows 已用 Node 26.7.0、仅含系统工具的 PATH 复核。构建目标是 Node 24 及以上。

[交付版本与验收数据](connector-install-2026-12-18.json) · [真实 QQ 与模型](QQ-MODEL-LIVE.md) · [配置账号和授权](QQ.md) · [按问题重跑](VERIFICATION.md)

## 如何核对验收输出

成功时末行 JSON 的 `status` 为 `passed`，`liveVerified` 仍为 `false`。失败时看 `stage`，其中 `integrity` 检查文件和版本，`media` 检查包内编码与去重，`lifecycle` 下的 `reason` 指向具体步骤。

| 验收路径 | 本轮实际结果 |
| --- | --- |
| 交付目录 `lab/check.mjs` | 2 次安装、2 次移除、5 次隔离宿主重启。额外中断一次测试 Worker，继任进程接管，原挂载保留 |
| 原生安装后登记 MCP | 临时 Agent 使用安装位置的工具入口，审批模式不符时拒绝绑定。工具清单列出 7 项，缺少有效来源的 `inspect_current` 调用失败，绑定未改变 |
| 维护者两版对照 | 含上面的基础检查，另测覆盖、卸载后换包、两种回退。共 4 次安装、4 次移除和 7 次隔离宿主重启，直接覆盖两次都要重启宿主 |

这些是独立运行的检查，次数不能相加。原生安装后的工具清单检查没有运行在线模型。[真实 QQ 联调](QQ-MODEL-LIVE.md)在临时测试宿主实际执行了其中 4 项。两次使用的包只有诊断脚本、版本号和文件清单不同，消息处理入口与工具文件的摘要相同。

## 哪些文件该安装

| 文件 | 使用方式 |
| --- | --- |
| `connector.tgz` | 装入兼容的 Penguin Server。包含 Receiver、World 运行时、CLI、Agent 工具、Worker、语音编码资源和许可文件 |
| `plugin/` | 同一版本的展开目录。可以事先检查，也可由 Penguin 直接安装 |
| `SHA256SUMS.txt` | 核对收到的归档。还应通过可信来源确认摘要，本机清单不能证明发布者身份 |
| `rollback.tgz` | 这一轮的前一版插件。用于相同绑定库格式的回退，不能恢复数据库或桌面程序 |
| `lab/` | 可选的验收宿主，含锁定的接口表、独立 Server 与 CLI。仅供临时项目，不能替代日用桌面版 |

插件运行无需开发工作区、Git、pnpm 或另装 World。**仍需 Penguin 提供兼容的宿主接口。** 本轮基于 [固定清单](../sources.lock.json) 中的 main 和两个分支装配。接收由 [#3](https://github.com/SXP-Simon/penguin-harness/pull/3) 提供的两个 `receivers` 槽位承接，执行会话依赖 [#2](https://github.com/SXP-Simon/penguin-harness/pull/2) 的配套支持。只看桌面版本号无法判断兼容性。实查的 0.2.22 安装中两个槽位均为空，未在该环境安装。

## 在已兼容的 Server 上启用

1. 使用单独的项目和工作区。记录原版归档、账号配置、绑定库位置，停写后备份数据库。安排维护窗口，模块切换可能中断运行中的任务。一个机器人只能有一个活动网关。已启动另一套接入时先确认它停止。
2. 对照**目标宿主**构建产生的 `packages/server/src/ifaces.json` 检查接口。如果没有目标接口表，只能检查包本身。不要用 lab 的表代替生产宿主的表。即使接口表匹配，仍要验证版本、实际接管范围和任务。
3. 在 Server 的受信启动环境设置下表中的项，再启动该 Server。应用密钥仍由 Penguin 账号服务管理。未提供平台和挂载配置时，插件可以已加载且不监听任何端口。

```sh
node plugin/doctor.mjs
node plugin/doctor.mjs --server-ifaces <目标宿主的接口表>
```

| 配置 | 含义 |
| --- | --- |
| `PENGUIN_HOME`、`PORT` | 目标服务专用的绝对数据路径与 HTTP 端口 |
| `PENGUIN_WORLD_QQ` | [账号、群聊和能力的 JSON 示例](QQ.md#准备一个隔离项目)。用实际位置指纹。全量收件与主动发送要分别确认 |
| `PENGUIN_WORLD_HOOK` | 含 `projectId`、`agentId`、`workspace`、`db` 的 JSON。后二者是绝对路径，数据库放在插件目录之外 |
| `WORLD_PORT`、`WORLD_HOOK_PORT` | 两个本机端口，默认 17473、17474。都要与 HTTP 端口不同 |
| `WORLD_TOKEN`、`WORLD_HOOK_TOKEN` | 运行时与管理员分别使用独立的随机令牌。32 到 128 位，字母、数字、下划线和短横线，不与 Penguin 的 API 令牌复用 |

独立包默认使用包内 Worker 和工具入口。**清除开发环境残留的 `PENGUIN_WORLD_CLI` 和 `WORLD_AGENT_ENTRY` 覆盖项**，避免启动旧程序。以下示例中尖括号需替换。使用与目标 Server 配套且已获本地授权的 Penguin CLI，指向正确的项目和服务地址。

```sh
penguin plugin install ./connector.tgz --project-id <项目> --server http://localhost:<端口> --json
penguin plugin list --project-id <项目> --server http://localhost:<端口> --json
```

安装后的根目录通常是 `<PENGUIN_HOME>/plugins/node_modules/@penguinharness/world-receiver`。在有上述运行时、管理员令牌和相应端口的操作员终端进入**已安装目录**，不要在该终端设置 Agent 专用凭据。执行以下只读检查。

```sh
node doctor.mjs --running
node local-world/cli.mjs ls
node local-world/cli.mjs binding health --json
node local-world/cli.mjs binding ls --status
```

`--running` 在本地文件检查后查询 World 协议与 Worker 的启动版本。它不能证明 QQ 已连上，也不证明有自动回复权。按 [QQ 指南](QQ.md#选一条接入路径) 建立绑定，检查一条获准的原事件。文中的 `world` 等价于 `node <已安装目录>/local-world/cli.mjs`。

### 需要 Agent 代办时

普通聊天可跳过。启用受托操作时，Server 设置 `PENGUIN_IM_DELEGATED=1`、`WORLD_AGENT_PROFILE=delegated` 和独立的 `WORLD_AGENT_TOKEN`。为专用 Agent 只登记名为 `world` 的 MCP 服务，命令为当前 Node 的绝对路径，唯一参数为已安装的 `local-world/agent.mjs` 绝对路径。给该工具的环境只含 `WORLD_AGENT_PROFILE=delegated`、`WORLD_HOOK_PORT` 和 `WORLD_AGENT_TOKEN`。用 [Agent 配置示例](../plugins/world-receiver/test/agent-lab.mjs) 核对工具列表及审批模式。不要给 Agent 管理令牌或 QQ 应用凭据。

[身份配对](QQ.md#授权分享和退出)和原事件授权仍分别生效。测试中的管理员、重开、报告三项授权各自独立。模型可以申请发送已批准的产物编号，无权自行选择本地路径、改变收件人或代替本人确认共享。

## 升级、退回与卸载

| 现象 | 处理 |
| --- | --- |
| `incompatible_platform_slots` | 宿主缺少接收接口。使用兼容构建，或只运行独立验收 |
| `runtime_probe_failed`、`worker_probe_failed` | 分别检查对应服务是否配置、端口和令牌是否正确。确认使用了已安装的 CLI |
| `worker_version_unknown` | 对端未报告可核对的 Worker 版本。保留旧包，不把这次更新标为完成 |
| `worker_restart_required` | 磁盘上的包和实际进程版本不同。检查是否有旧路径覆盖，在维护窗口重启该 Server 并复核 |

**直接覆盖。** `plugin install` 加 `--overwrite` 可以更换文件。实测升级和回退都复用了先前的 Worker，两次都需要重启隔离 Server。不要只依据插件列表确认成功。诊断工具本身不重启服务。

**单项目维护。** 已确认无其他项目共用、没有未完成任务，并备好兼容归档时，可以先卸载，确认两个端口都已释放、插件不再活动，再安装目标版。这个过程有收件空档。本轮在同一 Server 进程内分别切到另一版和切回，原 Session 与绑定版本均保留。

```sh
penguin plugin remove @penguinharness/world-receiver --project-id <项目> --server http://localhost:<端口> --json
penguin plugin list --project-id <项目> --server http://localhost:<端口> --json
```

退出插件、解绑和删除历史是不同操作。仅卸载时到此为止。切换版本时，再用安装命令指定目标归档，并重新核对运行版本、授权范围和未确认的投递。回退包没有新版的 `--running`，可在对应安装目录用 `node local-world/cli.mjs binding health --json` 查看 `workerVersion`。若绑定库格式不同，参考 [QQ 回退说明](QQ.md) 恢复相应的停写备份。不要反复补发结果未知的消息。

## 维护者复现

先[装配并构建](../README.md#从固定版本生成独立源码目录)。以下示例从 Connector 仓库根目录执行，`../trial` 是已创建的空目录。构建者需要权限读取锁定源码，产物只供本地验证。不要公开上传归档或账号配置。

```sh
node scripts/pack.mjs ../im-preview ../trial/plugin
node scripts/archive.mjs ../trial/plugin ../trial/connector.tgz
node scripts/pack-lab.mjs ../im-preview ../trial/lab
```

把第二条命令返回的 `sha256` 值、两个空格和 `connector.tgz` 写为 `../trial/SHA256SUMS.txt` 的一行，再执行 `node ../trial/lab/check.mjs`。该检查从收到的归档安装，拒绝不匹配的摘要，不会连接 QQ。需要做两版对照时，用 `node scripts/lifecycle.mjs ../im-preview/penguin ../trial/plugin <另一个版本目录>`。这条命令在临时项目中实际移除、重装插件并结束一次它自己创建的 Worker。不要把该故障测试搬到日用进程。
