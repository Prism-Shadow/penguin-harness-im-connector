// Keys are internal to this file. CLI input is looked up by exact case ID.
import { suites } from './suites.mjs'
import { resolve } from 'node:path'

export const packages = {
  trigger: 'plugins/world-trigger',
  receiver: 'plugins/world-receiver',
  messaging: 'library/messaging',
}
export const cases = {
  Q01: [
    '宿主启停与独占接管',
    'managed',
    'trigger/qq-health',
    'trigger/preflight',
    'receiver/qq',
    'receiver/hook-host',
    'receiver/hook-reload',
  ],
  Q02: [
    '首次分配和账号隔离',
    'account-agent',
    'account-isolation',
    'trigger/accounts',
    'field-replay',
  ],
  Q03: [
    '群点名与普通输入',
    'qq',
    'field-replay',
    'receiver/field-session',
    'receiver/qq-field-wire',
    'messaging/qq-receiver',
    'messaging/qq-permission-events',
  ],
  Q04: [
    '可信身份和重开权限',
    'trigger/identity',
    'trigger/identity-control',
    'trigger/worker',
    'trigger/grant-upgrade',
    'trigger/pairing-worker',
    'trigger/queued-authority',
    'trigger/task-grant',
  ],
  Q05: [
    '私聊提出共享并确认',
    'delegated',
    'receiver/field-model',
    'receiver/model-mmsp',
    'receiver/model-gate',
    'trigger/group-change',
    'trigger/proposals',
    'trigger/private-roles',
    'trigger/delegated-action',
  ],
  Q06: [
    '共享后回复原处与单群重开',
    'field-replay',
    'trigger/history',
    'trigger/worker',
    'trigger/pairing-worker',
    'trigger/task-grant',
    'receiver/field-session',
  ],
  Q07: ['入站附件和转写缺失', 'qq-voice', 'qq', 'messaging/qq-receiver'],
  Q08: [
    '报告生成与限定投递',
    'receiver/field-model',
    'receiver/model-mmsp',
    'field-replay',
    'trigger/artifacts',
    'trigger/delegation',
    'trigger/report-pdf',
    'messaging/qq-proactive',
  ],
  Q09: [
    '文件替换、重复与撤权',
    'receiver/field-model',
    'receiver/model-gate',
    'qq',
    'trigger/artifacts',
    'trigger/delegation',
    'trigger/queued-authority',
    'receiver/qq-access',
    'messaging/qq-permission-events',
  ],
  Q10: [
    '主动文字与多媒体回环',
    'qq',
    'qq-output',
    'receiver/qq-access',
    'messaging/qq-proactive',
  ],
  Q11: [
    '异常退出与未知投递',
    'trigger/restart-journal',
    'trigger/recovery',
    'trigger/world-send',
  ],
  Q12: [
    '解绑、拆分与历史封存',
    'session-hook',
    'managed',
    'trigger/history',
    'trigger/hooks',
    'trigger/grant-upgrade',
    'trigger/group-change',
  ],
}

export function plan(ids) {
  const selected = ids.length ? [...new Set(ids)] : Object.keys(cases)
  const jobs = new Set()
  const goals = selected.map((id) => {
    if (typeof id !== 'string' || !Object.hasOwn(cases, id))
      throw Error('unknown_case')
    const [title, ...checks] = cases[id]
    for (const key of checks) {
      if (
        !suites.includes(key) &&
        (!Object.hasOwn(packages, key.split('/')[0]) ||
          !/^[a-z]+\/[a-z0-9-]+$/.test(key))
      )
        throw Error('invalid_check')
      jobs.add(key)
    }
    return { id, title, checks }
  })
  return { goals, jobs: [...jobs] }
}

// Match every selected file, even when a test runner exits 0 with no tests.
// Never relay assertion text, call arguments or paths from the subprocess.
export function unitEvidence(cwd, keys, report, passed) {
  const results = new Map()
  const files = Array.isArray(report?.testResults) ? report.testResults : []
  for (const key of keys) {
    const name = resolve(cwd, unitPath(key))
    const rows = files.filter(
      (x) => typeof x?.name === 'string' && resolve(x.name) === name,
    )
    const row = rows[0]
    const tests = row?.assertionResults
    const complete =
      rows.length === 1 && Array.isArray(tests) && tests.length > 0
    const ok =
      complete &&
      row.status === 'passed' &&
      tests.every((x) => x?.status === 'passed')
    results.set(key, {
      id: key,
      status: ok ? 'passed' : complete ? 'failed' : 'incomplete',
      tests: complete ? tests.length : 0,
    })
  }
  // A process failure with no matching failed file (e.g. teardown) is not green.
  if (
    (!passed || report?.success !== true || files.length !== keys.length) &&
    [...results.values()].every((x) => x.status === 'passed')
  ) {
    for (const item of results.values()) item.status = 'incomplete'
  }
  return [...results.values()]
}

export const unitPath = (key) => 'test/' + key.split('/')[1] + '.test.ts'

export function summarize(selection, checks) {
  const lookup = new Map(checks.map((row) => [row.id, row.status]))
  return selection.goals.map(({ id, title, checks: required }) => {
    const failed = required.filter((item) => lookup.get(item) !== 'passed')
    return { id, title, status: failed.length ? 'failed' : 'passed', failed }
  })
}
