# Penguin IM Connector

把 World 和 Penguin 的消息插件装配为一组可以复核的 QQ 版本。这里维护联合版本、连接授权和验收。Session 与 Task 仍由 Penguin 提供。

[Windows 试用](docs/WINDOWS.md) · [桌面接入、回归和构建](docs/PREVIEW.md) · [插件安装与生命周期](docs/INSTALL.md) · [桌面两轮实机与界面复核](docs/QQ-DESKTOP-LIVE.md) · [真实 QQ、模型和工具实测](docs/QQ-MODEL-LIVE.md) · [首轮双群与私聊实测](docs/QQ-FIELD.md) · [Q01 到 Q12 回归和评审](docs/VERIFICATION.md) · [QQ 接入、授权与回退](docs/QQ.md) · [Trigger 宿主改动](https://github.com/SXP-Simon/penguin-harness/pull/2) · [Receiver 宿主改动](https://github.com/SXP-Simon/penguin-harness/pull/3)

**World 的源码独立维护，运行时随 Connector 一起安装。** 当前用户入口为 `world`。仓库名、npm 发布名和命令名可以不同。本文命令里的 `../world-im` 只是本地检出目录的一个例子，可以换成其他绝对路径或相对路径。

## 从哪里开始

- **直接试用。** 已有 Windows x64 便携版时，解压后打开 `启动 Penguin QQ.cmd`。先读[新口令配对和权限说明](docs/WINDOWS.md)。仅验证时用 `离线检查.cmd`，不需要 QQ 或在线模型。
- **收到独立包。** 在交付根目录运行 `node lab/check.mjs` 本地复核。安装到服务时仅需 `connector.tgz` 和兼容的 Penguin Server。先看[宿主要求、配置与回退](docs/INSTALL.md)。
- **评审真实效果。** [桌面记录](docs/QQ-DESKTOP-LIVE.md)包含三号配对、私群隔离、双向接力、自然语言重开、撤权恢复和两处反例的复测。[此前的插件联调](docs/QQ-MODEL-LIVE.md)涵盖两群和一处私聊，确认前后会话、只重开一个群，以及下载报告的摘要。真实模型在模拟 QQ 的[回放方法](docs/VERIFICATION.md#按需使用真实模型)单独列出。
- **从源码构建。** 后续步骤为维护者准备，构建完成再按[独立包导出](docs/INSTALL.md#维护者复现)生成可携带的插件。

## 从固定版本生成独立源码目录

需要 Node 24+、Git 和 tar。按顺序提供一个尚不存在的输出目录及三份受信任的本地检出。World 仓库需要单独访问权限，构建产物仅供本地使用。

```sh
npm test
node scripts/prepare.mjs ../im-preview ../world-im ../penguin-world-trigger ../penguin-world-receiver
```

[sources.lock.json](sources.lock.json) 固定 Penguin main、两个分支的起止提交以及 World 提交。命令只从 Git 对象读取文件，不读取检出目录的环境配置、未提交修改或日用账号。两条分支的源码有交集、锁文件出现额外依赖变化或目录已存在时停止。输出目录内的 `versions.json` 只在装配完成后生成。

当前联调面向测试环境，未改变日用 Penguin 的消息绑定。

## 构建安装目录

在上一步生成的干净目录上运行。需要 npm、Penguin 所指定的 pnpm 版本和构建依赖。首次构建会取得依赖。若包管理器与宿主构建工具都已有本机缓存，可加 `--offline`，该参数仅约束包管理器。上游 agent-state-git 的已有缓存可通过 `DUGITE_CACHE_DIR` 指定。

```sh
node scripts/build.mjs ../im-preview
```

构建只安装依赖并编译。不会连接 QQ 或切换日用账号。`receiver/dist/index.js` 是插件入口，`receiver/runtime/node_modules/world/src/cli.mjs` 是随包提供的 CLI。宿主与 Worker 分别使用同一目录中的 `penguin/packages/server/dist/index.js` 与 `penguin/packages/cli/dist/penguin.js`。源码验收请保留整个工作区。只交付插件时使用独立包导出步骤，单独复制入口脚本会缺少依赖。

本地安装统一使用 `world` 依赖键。World 从固定提交打成本地包，按锁文件安装并验证运行协议和 Silk 编码器。`installed.json` 记录来源、Connector 提交和插件树、包摘要及关键文件的摘要。检查还包括验收脚本、它们导入的消息库、Core 构建和相关源码。请使用生成安装目录时的 Connector 版本验收，旧清单无法覆盖新增文件。它用于本地一致性检查，不能验证来源可信度，不能替代签名。构建中断时请选新的输出目录。请勿上传安装目录、私有包或账号配置。

## 在本地验收同一份安装

```sh
node scripts/verify.mjs ../im-preview
```

前后各校验一次目录。十一个检查依次覆盖宿主启停、QQ 网关与权限、主动输出、语音转写与缺失、飞书话题、历史范围、Binding 双入口、两账号隔离、账号首条自动分配、Agent 受托操作和两群一私聊的完整回放。最后一项按真实网关帧格式重复投递每条合成输入，核对 16 步、5 个会话、9 个任务、4 次工具调用、8 条文字和 1 份报告的内容摘要。它们使用临时配置、回环模型和模拟平台，不需要 QQ 或模型凭据。末尾 JSON 的 `mode` 是 `loopback`，只说明本地验证通过。线上平台回执、客户端显示和文件实际内容需要另行验证。

## 按问题复测

在 Connector 检出中，可以只检查配对权限和进程中断，也可以复测全部 12 组。需要包含单测输入清单的新版安装。JSON 输出按编号列出失败的检查项。所有场景只用本机模拟数据，不调用 QQ 账号或在线模型。

```sh
node scripts/bench.mjs --list
node scripts/bench.mjs ../im-preview Q04 Q11
node scripts/bench.mjs ../im-preview
```

[逐项查看测试范围和现场证据](docs/VERIFICATION.md)。按编号回归与联合验收有重叠。只有现场记录能说明真实客户端是否收到消息。

## 模块所有权

| 位置 | 负责内容 |
| --- | --- |
| World 的独立仓库 | `world` 命令、平台资源、事件与动作契约、可嵌入运行时 |
| 本仓 `plugins/` | 已迁入的 Connector 模块及新增测试。只在这里修改 |
| Penguin 的两个固定提交 | 未迁移的插件部分和宿主对 Session、Agent、Task 的支持 |

工作区采用 Penguin 插件目录结构。`prepare` 从本仓同一提交读取 `plugins`，在联合源码目录使用 Connector 版本。`modules.lock.json` 登记已迁移文件在 Penguin 内的原始 Git blob。新增文件必须没有同名旧文件。已有文件内容发生变化时整批停止，避免同步时悄悄覆盖。输出目录的 `connector.json` 记录实际提交和模块树。构建不带入未提交的编辑。

首次迁移的消息校验和指令映射来自 [Penguin Trigger 4c89f23e](https://github.com/SXP-Simon/penguin-harness/tree/4c89f23eb9aa0137b2d81450300db6e27b5bc94b/plugins/world-trigger)。迁移保留 Apache-2.0 许可。新增逻辑和机械迁移分开评审。
