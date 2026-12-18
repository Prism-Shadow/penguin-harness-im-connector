# 本地开发与多仓库同步指南

本仓库 (`penguin-harness-im-connector`) 负责协调四个上游仓库的组合、打包与验证：

- `../world-im` — World IM 协议与各平台 Receiver
- `../penguin-world-trigger` — Penguin Server 侧 Trigger / Hooks / 本地消息历史插件
- `../penguin-world-receiver` — Penguin 侧 Receiver 宿主集成
- `../penguin-world-ui` — Penguin 正式 UI 与后端接口

精确的版本锁定记录在 [sources.lock.json](../sources.lock.json) 和 [modules.lock.json](../modules.lock.json)。日常开发请使用只读辅助脚本 [dev-sync.mjs](../scripts/dev-sync.mjs)，不会修改任何 git 状态或锁文件。

## 一键常用命令

### 1. 检查四仓分支与锁文件漂移（只读）

```powershell
node scripts/dev-sync.mjs status
# 或使用 npm 脚本
npm run dev:sync -- status
# 机器可读 JSON 输出
node scripts/dev-sync.mjs status --json
# 发现锁漂移或缺失仓库时返回非零退出码
node scripts/dev-sync.mjs status --strict
```

### 2. 运行单元测试与跨仓回归

```powershell
# 运行本仓库全部单元测试（含配对持久化、重启集成与本地历史校验）
npm test

# 一键运行本仓库 + world-im 单元测试
node scripts/dev-sync.mjs test --all

# 自定义相邻仓库路径
node scripts/dev-sync.mjs test --all --world ..\world-im
```

### 3. 一键本地离线 / 真实模型验收

当已通过 `scripts/prepare.mjs` 与 `scripts/pack.mjs` 生成联合目录（`<joint>`）和便携插件目录（`<plugin>`）后：

```powershell
# 状态检查 + 单元测试 + 离线预览全流程（媒体、共享、接力）
node scripts/dev-sync.mjs check --joint ..\im-preview --plugin ..\trial\plugin

# 使用真实 MMSP 模型配置验证（会产生模型调用费用）
node scripts/dev-sync.mjs check --joint ..\im-preview --plugin ..\trial\plugin --allow-model "$env:USERPROFILE\.penguin\data"
```

## 关键持久化数据位置（本地调试参考）

- **QQ 桌面预览配对持久化**：保存在隔离数据目录 `home` 下的 `qq-pairings-<botHash>.json`（按 `appId` 严格隔离，原子写入）。
  - 不保存密钥、凭据、一次性配对口令或临时高权限角色（`operator` / `steward`）。
  - 在界面点击「解除」或手动删除该 JSON 文件后，对应位置不会在重启后自动恢复。
  - 若文件损坏、版本不匹配或被篡改，启动时默认 fail-closed（以 0 个已配对槽位安全启动）。
- **Server 本地消息历史**（`plugins/world-trigger/src/local-history.ts`）：
  - 存储在 Trigger SQLite 数据库的 `local_history_policy` 与 `local_history_messages` 表中。
  - 每个 `scopeKey` 默认关闭（`retain: false`），关闭时不写入任何消息正文；仅在显式开启后按 `maxMessages`（默认 200，上限 2000）和 `ttlMs`（默认 7 天）自动裁剪。
  - 解绑 scope 或调用 `history.purge` 时会立即清空该 scope 的本地历史。
