/**
 * GitHub App platform setup guide, capability catalog, prompt examples, and manifest.
 *
 * Declares:
 * - Interactive onboarding steps, credential fields, checklist, and troubleshooting tips
 * - Core/optional/platform-specific GitHub maintainer capabilities (Issues, PR diffs/checks/reviews,
 *   Discussions, and approval-gated PR merges)
 * - Canonical `GITHUB_PLATFORM_MANIFEST` consumed by compatibility checks and the explain engine
 */

import type { WorldPlatformManifest, WorldPlatformSetupGuide } from "../../shared/vocabulary.js";

/** User-facing GitHub App setup wizard metadata, troubleshooting tips, and capability catalog. */
export const GITHUB_SETUP_GUIDE: WorldPlatformSetupGuide = {
  displayName: "GitHub 机器人",
  tagline: "填入 GitHub App ID、Installation ID 和 .pem 私钥路径，变身全能仓库协作者与维护者（Issue / PR 代码行评 / Discussions）",
  helpUrl: "https://github.com/settings/apps",
  helpLabel: "打开 GitHub Apps 设置页",
  supportsQrScan: false,
  quickstartSteps: [
    "打开 GitHub Settings → Developer settings → GitHub Apps 创建一个应用，记下顶部的 App ID，并点击「Generate a private key」下载 .pem 私钥文件到本地安全目录。",
    "在 Permissions & events 中将 Issues、Pull requests 设为 Read and write（如需合并 PR 请开启 Contents: Read and write；如需协作 Discussions 请开启 Discussions: Read and write），然后安装到目标仓库，地址栏末尾 .../installations/数字 就是 Installation ID。",
    "在下方填入 App ID、Installation ID、监听仓库（格式 owner/repo）和 .pem 私钥文件路径，先点「测试连接」验证，再点击保存。",
    "去目标仓库的任意 Issue、PR（包括代码行评）或 Discussion 下发表评论（例如 @机器人名 帮我审查这个 PR），该空间会自动出现在「我的机器人与群」里，独立隔离上下文。",
  ],
  // Credential and repository scope fields collected during GitHub App setup
  fields: [
    {
      key: "appId",
      label: "App ID（应用编号）",
      placeholder: "例如 123456",
      hint: "在 GitHub App 设置页顶部 General → About 中可以看到这串数字编号。",
      required: true,
      secret: false,
    },
    {
      key: "installationId",
      label: "Installation ID（安装编号）",
      placeholder: "例如 98765432",
      hint: "把 App 安装到账号或组织后，查看安装页网址末尾 /installations/<数字> 即可找到。",
      required: true,
      secret: false,
    },
    {
      key: "repos",
      label: "监听仓库（owner/repo）",
      placeholder: "例如 octocat/hello-world（多个可用逗号分隔，留空自动发现已授权仓库）",
      hint: "格式为「用户名或组织名/仓库名」，只监听你指定的仓库，省配额更安全。",
      required: false,
      secret: false,
    },
    {
      key: "privateKeyPath",
      label: "私钥文件路径（.pem）",
      placeholder: "例如 C:\\keys\\penguin-world-bot.private-key.pem",
      hint: "填本机 .pem 私钥文件绝对路径，系统只在本机做 RS256 签名，绝不上传或明文回显私钥。",
      required: true,
      secret: false,
    },
    {
      key: "privateKeyPem",
      label: "或直接粘贴 PEM 私钥内容（可选）",
      placeholder: "粘贴完整 PEM 私钥内容（与 .pem 路径二选一）",
      hint: "若不方便填路径，也可直接粘贴完整 PEM 内容，仅保存在本机 0600 隔离凭据库。",
      required: false,
      secret: true,
    },
  ],
  // Pre-flight verification items displayed before running live connection diagnostics
  checklist: [
    {
      id: "gh-perms",
      title: "已开通 Issues、Pull requests 与可选维护者权限",
      detail: "在 GitHub App → Permissions & events 中，将 Issues 和 Pull requests 设为 Read and write；如需审批后合并 PR 请同时开启 Contents: Read and write，如需 Discussions 协作请开启 Discussions: Read and write。",
    },
    {
      id: "gh-install",
      title: "已把 App 安装到目标仓库",
      detail: "在 Install App 页面把应用安装到包含目标仓库的账号/组织，并勾选需要监听的仓库。",
    },
    {
      id: "gh-pem-safe",
      title: "已妥善保管 .pem 私钥文件（绝不提交到 Git）",
      detail: "确保 .pem 文件位于仓库外或已被 .gitignore 忽略，系统会自动在所有日志与状态中脱敏私钥和令牌。",
    },
  ],
  // Common GitHub App auth, installation permission, and webhook/polling failure modes
  troubleshooting: [
    {
      symptom: "测试连接提示 GET /app 401 或签名失败",
      cause: "App ID 与 .pem 私钥不匹配、文件路径不存在，或本机系统时间偏差超过 1 分钟。",
      fix: "核对 App ID 与私钥是否来自同一个 GitHub App，确认 .pem 文件可读，并校准电脑系统时间。",
    },
    {
      symptom: "提示 Installation Token 换取失败或仓库 404/403",
      cause: "Installation ID 填错，或者该 GitHub App 还没有被授权访问指定的 owner/repo 仓库。",
      fix: "打开 GitHub Settings → Applications → Installed GitHub Apps 检查安装编号，并在 Repository access 中勾选目标仓库。",
    },
    {
      symptom: "在 Issue / PR 下评论后机器人没有反应",
      cause: "机器人刚启动时不会重放历史旧评论；或该空间尚未关联对话且默认规则为仅 @ 唤醒。",
      fix: "在 Issue / PR / Discussion 下发一条包含 @机器人slug 或 @penguin 的新评论，再到「我的机器人与群」确认已关联 AI 对话。",
    },
  ],
  friendlyHint: "使用 ETag 增量轮询（无新评论时 304 零配额消耗），支持 Issue、PR 代码行评与 Discussions 三类资源，并自动过滤机器人自回声！",
  capabilitiesSummary: [
    "监听 Issue、PR 评论、PR 代码行评与 Discussions",
    "支持读取 PR Diff、CI 检查与提交代码审查评审",
    "支持仓库维护治理：建单、开关状态、增删标签、指派与审批后合并 PR",
  ],
  // Capability catalog rendered in scope detail panels (core, optional, and GitHub-specific tools)
  capabilityCatalog: [
    {
      key: "receive",
      label: "监听 Issue / PR 代码行评 / Discussions",
      category: "core",
      description: "通过 ETag（304）增量轮询实时感知仓库 Issue、PR 评论、PR 代码行内评审以及 Discussions 新发言，自动过滤机器人自回声。",
      unlockSteps: "填好 GitHub App 凭据并配置监听仓库（owner/repo），再为目标空间关联 AI 对话。",
    },
    {
      key: "reply",
      label: "原处回复（含 PR 代码行内回复与 Discussion 回复）",
      category: "core",
      description: "AI 生成回复后精准发回原 Issue / PR 评论区、对应 PR 代码行评子串或 Discussion 讨论串，支持完整 Markdown。",
      unlockSteps: "确保 GitHub App 拥有对应读写权限，且回复规则为「回复原处」。",
    },
    {
      key: "send",
      label: "主动向指定 Issue / PR / Discussion 发送进展播报",
      category: "optional",
      description: "支持 AI 按你的指令主动发表排查总结、发布清单或代码评审进度。",
      unlockSteps: "在「回复规则」中开启允许 AI 按指令主动发送。",
    },
    {
      key: "history",
      label: "拉取远端完整讨论历史（含 PR 行评与 Discussions）",
      category: "optional",
      description: "直接从 GitHub REST/GraphQL API 按时间顺序读取主楼、评论、PR 代码行评或 Discussion 全量上下文。",
      unlockSteps: "接入 GitHub App 后自动支持，无需额外开启。",
    },
    {
      key: "local_history",
      label: "本机聊天记录",
      category: "optional",
      description: "按 Issue / PR / Discussion 自愿开启本机缓存，便于快速回溯讨论上下文。",
      unlockSteps: "在「本机记录」打开开关即可记录。",
    },
    {
      key: "github.repo.overview",
      label: "读取仓库概览与最新提交（只读 · 带预算）",
      category: "platform",
      description: "一次返回仓库星标/语言/协议、最近提交摘要与截断后的 README 摘要（支持任意公开仓库）。",
      unlockSteps: "开箱即可查询公开仓库，关联 GitHub App 后支持私有仓库。",
    },
    {
      key: "github.pr.list",
      label: "查询仓库 PR 精简列表（只读 · 带预算）",
      category: "platform",
      description: "按状态与更新时间返回仓库 PR 精简目录（不含冗长正文与机器人评论，默认 15 条，支持翻页）。",
      unlockSteps: "开箱即可查询公开仓库，关联 GitHub App 后支持私有仓库。",
    },
    {
      key: "github.issue.list",
      label: "查询仓库 Issue 精简列表（只读 · 带预算）",
      category: "platform",
      description: "按状态与标签返回仓库非 PR Issue 精简列表（默认 15 条，支持翻页）。",
      unlockSteps: "开箱即可查询公开仓库，关联 GitHub App 后支持私有仓库。",
    },
    {
      key: "github.issue.info",
      label: "查询 Issue / PR 详情与状态（只读）",
      category: "platform",
      description: "实时查询目标 Issue / PR 的标题、开关状态、是否 PR、标签列表、负责人与评论数。",
      unlockSteps: "关联 AI 对话后即可随时查询。",
    },
    {
      key: "github.pr.files",
      label: "读取 PR 代码改动与 Diff 补丁（只读）",
      category: "platform",
      description: "拉取 PR 改动文件清单、增删行数统计与安全截断后的 Diff 补丁，辅助深度代码审查。",
      unlockSteps: "确保 GitHub App 具备 Pull requests: Read 权限并关联对话即可调用。",
    },
    {
      key: "github.pr.checks",
      label: "查看 PR CI 检查与状态汇总（只读）",
      category: "platform",
      description: "汇总当前 PR 最新提交的 Check Runs 与 Commit Status，快速判断通过/失败/等待中的检查项。",
      unlockSteps: "确保 GitHub App 具备 Checks: Read 与 Commit statuses: Read 权限并关联对话。",
    },
    {
      key: "github.issue.create",
      label: "创建仓库新 Issue",
      category: "platform",
      description: "在目标仓库直接新建 Issue，支持指定标题、正文、初始标签与负责人，并返回标准空间路径。",
      unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
    },
    {
      key: "github.issue.state",
      label: "打开或关闭 Issue / PR",
      category: "platform",
      description: "修改 Issue 或 PR 的开关状态（open / closed），关闭 Issue 时支持标注 completed 或 not_planned。",
      unlockSteps: "确保 GitHub App 具备 Issues / Pull requests: Read and write 权限。",
    },
    {
      key: "github.label.add",
      label: "为 Issue / PR 添加标签",
      category: "platform",
      description: "自动给 Issue / PR 贴上分类标签（如 bug、enhancement、world-triaged），辅助团队分诊。",
      unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
    },
    {
      key: "github.label.remove",
      label: "移除 Issue / PR 标签",
      category: "platform",
      description: "按名称批量或单个移除过时标签，标签不存在时自动平滑跳过不报错。",
      unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
    },
    {
      key: "github.assignees.set",
      label: "设置或清空 Issue / PR 负责人",
      category: "platform",
      description: "为 Issue / PR 指派一位或多位仓库负责人，传空列表即可清空当前指派。",
      unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
    },
    {
      key: "github.pr.review",
      label: "提交 PR 代码审查评审",
      category: "platform",
      description: "以 COMMENT、APPROVE 或 REQUEST_CHANGES 正式提交 PR 代码评审意见，并支持附带行级评审建议。",
      unlockSteps: "确保 GitHub App 具备 Pull requests: Read and write 权限并关联对话。",
    },
    {
      key: "github.pr.reviewers.request",
      label: "邀请 PR 代码审查人",
      category: "platform",
      description: "为 PR 指派个人或团队代码审查人（reviewers / team_reviewers）。",
      unlockSteps: "确保 GitHub App 具备 Pull requests: Read and write 权限并关联对话。",
    },
    {
      key: "github.pr.merge",
      label: "合并 Pull Request（需审批 + Contents 写权限）",
      category: "platform",
      description: "支持以 squash / merge / rebase 方式合并 PR；属于高风险写操作，必须经过本机或 IM 审批确认，且自动识别权限缺失与分支冲突。",
      unlockSteps: "需先通过本机审批面板或 IM /confirm 确认，且 GitHub App 必须开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
    },
    {
      key: "github.discussion.answer",
      label: "标记 Discussion 最佳答案",
      category: "platform",
      description: "在支持 Q&A 的 GitHub Discussion 中将指定评论标记为已采纳的最佳答案。",
      unlockSteps: "确认仓库已开启 Discussions 且 GitHub App 具备 Discussions: Read and write 权限。",
    },
    {
      key: "reaction.add",
      label: "GitHub 评论与 Issue 表情回应",
      category: "platform",
      description: "对普通评论、PR 代码行评或主楼贴上 👍(+1)、👀(eyes)、🚀(rocket)、❤️(heart) 等原生表情回应。",
      unlockSteps: "关联 AI 对话后即可自动或按指令贴表情回应。",
    },
  ],
  // Ready-to-run prompt templates tailored for repository maintenance and PR review workflows
  promptExamples: [
    {
      id: "gh-pr-review",
      title: "审查这个 PR 的代码改动并给出建议",
      subtitle: "读取 PR Diff 与 CI 检查状态，提出结构化评审意见",
      prompt: "帮我审查这个 PR 的代码改动并给出建议，顺便查一下 CI 检查项有没有失败。",
      category: "action",
    },
    {
      id: "gh-maintainer-governance",
      title: "仓库维护分诊与治理操作",
      subtitle: "新建/关闭 Issue、增删标签、指派负责人或申请审批合并 PR",
      prompt: "帮我处理这个仓库的维护分诊：给当前 Issue 移除待确认标签、指派负责人；如果 PR 检查全部通过，帮我发起本机审批准备合并。",
      category: "action",
    },
    {
      id: "gh-history",
      title: "总结这个 Issue / PR 的全部讨论",
      subtitle: "拉取远端主楼、评论与 PR 代码行评并提炼结论",
      prompt: "帮我拉取并总结这个群对应的 GitHub Issue/PR 到目前为止的所有讨论要点和待办项。",
      category: "history",
    },
    {
      id: "gh-info",
      title: "查看当前 Issue / PR 状态与标签",
      subtitle: "查询标题、负责人、是否 PR 以及现有标签",
      prompt: "帮我查一下这个群对应的 Issue/PR 详情，看看目前是什么状态、打了哪些标签、有没有负责人。",
      category: "capabilities",
    },
    {
      id: "gh-label",
      title: "给 Issue 贴标签并点个赞",
      subtitle: "添加分类标签并给评论贴上 👍(+1) 表情回应",
      prompt: "请给这个 Issue 加上 world-triaged 标签，并对最新评论点一个 👍 表情回应。",
      category: "send",
    },
    {
      id: "gh-reopen",
      title: "为这个空间重开新对话",
      subtitle: "切到全新独立上下文，保留历史记录",
      prompt: "帮这个群重开一个新的独立 AI 对话，之前的讨论记录留着别删。",
      category: "reopen",
    },
  ],
};

/** Canonical capability manifest for the GitHub App ETag poller and webhook adapter. */
export const GITHUB_PLATFORM_MANIFEST: WorldPlatformManifest = {
  platform: "github",
  adapter: "github-app-poller",
  readOnly: false,
  supportedResources: [
    { kind: "repo", maxDepth: 2, segmentKinds: ["issue", "pr", "discussion"] },
  ],
  supportedEvents: [
    {
      type: "message.created",
      versions: [1, 2],
      optionalFields: ["parts", "media"],
      matchFilters: ["mention", "message"],
    },
  ],
  requiredActions: ["reply"],
  optionalActions: ["send", "history"],
  platformSpecificActions: [
    "github.repo.overview",
    "github.pr.list",
    "github.issue.list",
    "github.issue.info",
    "github.pr.files",
    "github.pr.checks",
    "github.issue.create",
    "github.issue.state",
    "github.label.add",
    "github.label.remove",
    "github.assignees.set",
    "github.pr.review",
    "github.pr.reviewers.request",
    "github.pr.merge",
    "github.discussion.answer",
    "reaction.add",
  ],
  dynamicConditions: {
    reply: "支持 Issue / PR 评论、PR 代码行内回复与 Discussions GraphQL 评论，已内置防机器人自回声保护",
    send: "支持向目标 Issue / PR / Discussion 主动发表评论，并采用 ETag（304）增量轮询节省 API 配额",
    "github.pr.merge": "合并 PR 需经过本机或 IM 审批确认，且 GitHub App 须开通 Contents: Read and write + Pull requests: Read and write 权限",
  },
  setupGuide: GITHUB_SETUP_GUIDE,
};
