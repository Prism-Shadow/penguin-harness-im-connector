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
