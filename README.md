# Penguin IM Connector

把 World 和 Penguin 的消息插件装配为一组可以复核的 QQ 版本。这里维护联合版本、连接授权和验收。Session 与 Task 仍由 Penguin 提供。

## 从固定版本生成独立源码目录

需要 Node 24+、Git 和 tar。按顺序提供一个尚不存在的输出目录及三份受信任的本地检出。World 仓库需要单独访问权限，构建产物仅供本地使用。

```sh
node --test
node scripts/prepare.mjs ../im-preview ../world-im ../penguin-world-trigger ../penguin-world-receiver
```

[sources.lock.json](sources.lock.json) 固定 Penguin main、两个分支的起止提交以及 World 提交。命令只从 Git 对象读取文件，不读取检出目录的环境配置、未提交修改或日用账号。两条分支的源码有交集、锁文件出现额外依赖变化或目录已存在时停止。输出目录内的 `versions.json` 只在装配完成后生成。

当前联调面向测试环境，未改变日用 Penguin 的消息绑定。

## 构建安装目录

在上一步生成的干净目录上运行。需要 npm、Penguin 所指定的 pnpm 版本和构建依赖。首次构建会取得依赖。若包管理器与宿主构建工具都已有本机缓存，可加 `--offline`，该参数仅约束包管理器。上游 agent-state-git 的已有缓存可通过 `DUGITE_CACHE_DIR` 指定。

```sh
node scripts/build.mjs ../im-preview
```

构建只安装依赖并编译。不会连接 QQ 或切换日用账号。`receiver/dist/index.js` 是插件入口，`receiver/runtime/node_modules/world-im/src/cli.mjs` 是随包提供的 CLI。宿主与 Worker 分别使用同一目录中的 `penguin/packages/server/dist/index.js` 与 `penguin/packages/cli/dist/penguin.js`。请保留整个目录，Penguin 依赖工作区，无法只复制入口脚本。

World 从固定提交打成本地包，按锁文件安装并验证运行协议和 Silk 编码器。`installed.json` 记录版本、包摘要和关键目录的文件摘要。它用于本地一致性检查，不能验证来源可信度，不能替代签名。构建中断时请选新的输出目录。请勿上传安装目录、私有包或账号配置。

## 在本地验收同一份安装

```sh
node scripts/verify.mjs ../im-preview
```

前后各校验一次目录。九个检查依次覆盖宿主启停、QQ 网关与权限、主动输出、语音转写与缺失、飞书话题、历史范围、Binding 双入口、两账号隔离、账号首条自动分配。它们使用临时配置、回环模型和模拟平台，不需要 QQ 或模型凭据。末尾 JSON 的 `mode` 是 `loopback`，只说明本地验证通过。线上平台回执、客户端显示和文件实际内容需要另行验证。
