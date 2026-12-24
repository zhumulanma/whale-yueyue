// 四部位监督（2026-12-24）：只读查看四个角色会话与投递，供大脑每日巡检。
// 用法：
//   node bili.mjs roles status [--json]
//   node bili.mjs roles audit [--since 24h] [--json]
// 设计依据：四部位会话体系_设计与实现方案.md §3.8。这里不写任何状态。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DSH_HOME, HOME, configPath } from '../lib/paths.mjs'
import { statusOf, parseDue } from '../lib/todos.mjs'
import { readDeliveries } from '../../lib/delivery-state.js'
import { assertVisible } from '../../lib/visible.mjs'

export const IDLE_MS = 90_000
export const ROLE_DEFS = [
  { id: 'brain', label: '大脑', sessionRole: 'private-main' },
  { id: 'ears', label: '耳朵', sessionRole: 'public-task' },
  { id: 'eyes', label: '眼睛', sessionRole: 'browse-main' },
  { id: 'hands', label: '手脚', sessionRole: 'worker-main' },
]
// 这些 taskKind 是四部位「让人看见」的短句投递（visibleWake 生成）。
// 私信/回复等任务正文是给模型看的完整提示，不套可见短句守卫，免得误报。
export const VISIBLE_TASK_KINDS = new Set([
  'browse', 'todo-hands', 'todo-eyes', 'todo-brain', 'brain-tick',
  'brain-review', 'public-reply',
])

const textOf = (v, n = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
const localIso = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false })
const dayBounds = now => {
  const a = new Date(now); a.setHours(0, 0, 0, 0)
  const b = new Date(now); b.setHours(23, 59, 59, 999)
  return [a.getTime(), b.getTime()]
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}
function safeJson(file) {
  try { return { ok: true, value: readJson(file) } }
  catch (e) { return { ok: false, missing: e.code === 'ENOENT', error: textOf(e.message) } }
}

function readSessionStates(dshHome) {
  let names = []
  try { names = fs.readdirSync(dshHome) } catch { return [] }
  const out = []
  for (const file of names) {
    if (!/^whale-session-[a-f0-9]{24}\.json$/.test(file)) continue
    const r = safeJson(path.join(dshHome, file))
    if (!r.ok || typeof r.value?.id !== 'string') continue
    out.push({
      file,
      id: r.value.id,
      sessionRole: r.value.sessionRole ?? null,
      deliveredAt: Number(r.value.deliveredAt) || 0,
      startedAt: Number(r.value.startedAt) || 0,
    })
  }
  return out
}

function latestStateFor(states, sessionRole, sessionId) {
  return states.filter(s => s.sessionRole === sessionRole && (!sessionId || s.id === sessionId))
    .sort((a, b) => b.deliveredAt - a.deliveredAt)[0] || null
}
function configuredSession(cfg, role) {
  const roles = cfg.roles && typeof cfg.roles === 'object' ? cfg.roles : {}
  if (role === 'brain') return String(cfg.sessionId ?? '').trim()
  return String(roles[role]?.sessionId ?? '').trim()
}
function roleSessionIds(cfg, states) {
  const ids = {}
  for (const def of ROLE_DEFS) {
    const configured = configuredSession(cfg, def.id)
    const latest = latestStateFor(
      states.filter(s => s.sessionRole === def.sessionRole)
        .sort((a, b) => b.deliveredAt - a.deliveredAt),
      def.sessionRole,
    )
    ids[def.id] = configured || latest?.id || null
  }
  return ids
}

function readArchived(dshHome) {
  const r = safeJson(path.join(dshHome, 'storages', 'workspace.json'))
  if (!r.ok) return null
  const ids = r.value?.global?.archivedSessionIds
  return Array.isArray(ids) ? new Set(ids.map(String)) : null
}

// 找到 DSH 的会话记录文件（~/.dsh/sessions/**/session-*/session.v4.jsonl.zstd）。
// 只 stat，不解压，也不改它。
function indexTranscripts(dshHome) {
  const out = new Map()
  const root = path.join(dshHome, 'sessions')
  const stack = [root]
  let guard = 0
  while (stack.length && guard < 20_000) {
    guard += 1
    const dir = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile() && e.name === 'session.v4.jsonl.zstd') {
        const id = path.basename(path.dirname(p))
        try {
          const st = fs.statSync(p)
          const old = out.get(id)
          if (!old || st.mtimeMs > old.mtimeMs) out.set(id, { path: p, mtimeMs: st.mtimeMs, bytes: st.size })
        } catch {}
      }
    }
  }
  return out
}

function readCommentErrors(home) {
  const file = path.join(home, '.bili-ai', 'comment-tick-err.log')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return { file, exists: false, lines: [] } }
  const lines = text.split(/\r?\n/).filter(Boolean).map(line => {
    const m = /^(\S+)\s+(.*)$/.exec(line)
    if (!m) return null
    const at = Date.parse(m[1])
    if (!Number.isFinite(at)) return null
    const rest = m[2]
    const parts = rest.split(/\s+·\s+/)
    const head = parts[0] ?? ''
    const code = head.split(/\s+/).slice(1).join(' ') || head
    const message = parts.slice(1).join(' · ') || head
    return { at, code, message, line }
  }).filter(Boolean)
  lines.sort((a, b) => a.at - b.at)
  return { file, exists: true, lines }
}

function classifyComment(e) {
  return e.message || e.code || 'unknown'
}
function schedulerErrorRows(scheduler, from) {
  const rows = []
  if (!scheduler || typeof scheduler !== 'object') return rows
  const le = scheduler.lastError
  if (le && Number.isFinite(Number(le.at)) && Number(le.at) >= from) {
    rows.push({
      at: Number(le.at), source: 'lastError', stage: textOf(le.stage, 80) || 'unknown',
      code: le.code == null ? null : textOf(le.code, 80), message: textOf(le.message ?? le.stage ?? ''),
      category: [le.stage, le.code || 'error'].filter(Boolean).join(':'),
    })
  }
  for (const e of Array.isArray(scheduler.recent) ? scheduler.recent : []) {
    const at = Number(e?.at)
    if (!Number.isFinite(at) || at < from) continue
    const isError = e.error || /error|fail/i.test(`${e.kind ?? ''} ${e.reason ?? ''}`)
    if (!isError) continue
    rows.push({
      at, source: 'recent', kind: textOf(e.kind, 80), reason: textOf(e.reason, 80),
      role: e.role ?? null, message: textOf(e.error ?? e.reason ?? e.kind),
      category: [e.kind, e.reason, e.error ? 'error' : ''].filter(Boolean).join(':'),
    })
  }
  // lastError 与 recent 可能记同一次错误：按时间和摘要去重。
  const seen = new Set()
  return rows.sort((a, b) => b.at - a.at).filter(e => {
    const k = `${e.at}|${e.category}|${e.message}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

export function sinceMs(value, now = Date.now()) {
  const m = /^(\d+(?:\.\d+)?)\s*([mhd])$/i.exec(String(value ?? '24h').trim())
  if (!m) throw Error('--since 只接受例如 24h、90m、7d')
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase()]
  return Math.round(Number(m[1]) * unit)
}

export function buildStatus({ dshHome = DSH_HOME, home = HOME, now = Date.now(), configFile = configPath } = {}) {
  const cfg = readJson(configFile)
  let states = readSessionStates(dshHome)
  const ids = roleSessionIds(cfg, states)
  const transcripts = indexTranscripts(dshHome)
  const archived = readArchived(dshHome)
  let deliveries = []
  let deliveryError = null
  try { deliveries = readDeliveries(dshHome) } catch (e) { deliveryError = textOf(e.message) }
  const comments = readCommentErrors(home)
  const schedulerRead = safeJson(path.join(dshHome, 'whale-scheduler.json'))
  const scheduler = schedulerRead.ok ? schedulerRead.value : null
  const todoRead = safeJson(path.join(dshHome, 'whale-todos.json'))
  const todos = Array.isArray(todoRead.value?.items) ? todoRead.value.items : []
  const [dayStart, dayEnd] = dayBounds(now)
  const activeStatuses = new Set(['open', 'started'])
  const roleOut = {}
  for (const def of ROLE_DEFS) {
    const sid = ids[def.id]
    const stateFile = latestStateFor(states, def.sessionRole, sid)
    const transcript = sid ? transcripts.get(sid) : null
    const recent = deliveries.filter(r => r.sessionRole === def.sessionRole)
      .sort((a, b) => Number(b.startedAt) - Number(a.startedAt))
    const last = recent[0] ?? null
    const dueToday = todos.filter(t => {
      if (t.assignee !== def.id || !activeStatuses.has(statusOf(t))) return false
      if (t.startAt && Number(t.startAt) > now) return false
      const due = parseDue(t.due)
      return due !== null && due <= dayEnd
    })
    const overdue = todos.filter(t => {
      if (t.assignee !== def.id || !activeStatuses.has(statusOf(t))) return false
      const due = parseDue(t.due)
      return due !== null && due < now
    })
    let latestError = null
    const errRec = recent.find(r => r.error && ['failed', 'unconfirmed'].includes(r.status))
    if (errRec) {
      latestError = {
        at: Number(errRec.updatedAt ?? errRec.startedAt),
        source: 'delivery-ledger',
        message: textOf(errRec.error),
      }
    }
    if (def.id === 'ears') {
      const lastComment = comments.lines.at(-1)
      if (lastComment && (!latestError || lastComment.at > latestError.at)) {
        latestError = { at: lastComment.at, source: 'comment-tick-err.log', message: textOf(lastComment.line) }
      }
    }
    const recentErrors = schedulerErrorRows(scheduler, 0).filter(e =>
      e.role === def.id || (e.kind === 'brain-tick' && def.id === 'brain') ||
      (e.kind === 'listener-error' && def.id === 'ears'))
    if (recentErrors[0] && (!latestError || recentErrors[0].at > latestError.at)) {
      latestError = { at: recentErrors[0].at, source: 'scheduler', message: recentErrors[0].message }
    }
    const busy = Boolean(transcript) && now - transcript.mtimeMs < IDLE_MS
    roleOut[def.id] = {
      label: def.label,
      sessionRole: def.sessionRole,
      sessionId: sid,
      sessionExists: Boolean(transcript),
      stateFileExists: Boolean(stateFile),
      stateFile: stateFile?.file ?? null,
      transcriptFound: Boolean(transcript),
      archived: archived ? Boolean(sid && archived.has(sid)) : null,
      busy,
      busyReason: !sid ? 'session-id-missing' : transcript ? (busy ? 'recent-session-activity' : null) : 'transcript-missing',
      lastActiveAt: transcript?.mtimeMs ?? null,
      lastDelivery: last ? {
        at: Number(last.startedAt), atIso: new Date(Number(last.startedAt)).toISOString(),
        status: last.status, taskKind: last.taskKind ?? null, channel: last.channel ?? null,
        sessionId: last.sessionId ?? null, requestId: last.requestId ?? null,
        error: last.error ? textOf(last.error) : null,
      } : null,
      dueToday: dueToday.length,
      overdue: overdue.length,
      latestError: latestError?.message ?? null,
      latestErrorAt: latestError?.at ?? null,
      latestErrorSource: latestError?.source ?? null,
    }
  }
  const warnings = []
  if (!schedulerRead.ok) warnings.push(`调度诊断：${schedulerRead.missing ? '文件不存在' : schedulerRead.error}`)
  if (!todoRead.ok) warnings.push(`待办文件：${todoRead.missing ? '文件不存在' : todoRead.error}`)
  if (!comments.exists) warnings.push('评论轮询错误日志尚未生成')
  return {
    ok: true, generatedAt: new Date(now).toISOString(), now,
    roles: roleOut,
    scheduler: schedulerRead.ok ? {
      readable: true, status: scheduler.status ?? null, lastTickAt: scheduler.lastTickAt ?? null,
      activeRun: scheduler.activeRun ?? null, lastError: scheduler.lastError ?? null,
      lastReason: scheduler.lastReason ?? null,
    } : { readable: false, error: schedulerRead.error ?? 'missing' },
    deliveryLedger: { readable: !deliveryError, error: deliveryError, records: deliveries.length },
    warnings,
  }
}

export function formatStatus(s) {
  const out = [`四部位状态 · ${localIso(Date.parse(s.generatedAt) || s.now)}`]
  for (const def of ROLE_DEFS) {
    const r = s.roles[def.id]
    const sess = r.sessionExists ? `会话在${r.archived ? '（已归档）' : ''}` : '会话不在'
    const last = r.lastDelivery
      ? `最近投递 ${localIso(r.lastDelivery.at)} ${r.lastDelivery.status} ${r.lastDelivery.taskKind ?? ''}`.trim()
      : '最近投递 —'
    const busy = r.busy ? `忙（${localIso(r.lastActiveAt)} 有动静）` : '闲'
    const err = r.latestError ? `错误：${textOf(r.latestError, 120)}` : '错误 —'
    out.push(`${r.label}（${r.sessionRole}） ${sess} · ${last} · ${busy} · 今日到期 ${r.dueToday}（逾期 ${r.overdue}） · ${err}`)
  }
  const sc = s.scheduler
  out.push(sc?.readable
    ? `调度：${sc.status ?? '未知'} · 最近 tick ${sc.lastTickAt ? localIso(sc.lastTickAt) : '—'} · 最近错误 ${sc.lastError ? textOf(sc.lastError.message ?? sc.lastError.stage, 120) : '—'}`
    : `调度：读不到（${sc?.error ?? '未知'}）`)
  for (const w of s.warnings ?? []) out.push(`提示：${w}`)
  return out.join('\n')
}

export function buildAudit({ dshHome = DSH_HOME, home = HOME, now = Date.now(), since = '24h' } = {}) {
  const duration = sinceMs(since, now)
  const from = now - duration
  let deliveries = []
  let deliveryError = null
  try { deliveries = readDeliveries(dshHome) } catch (e) { deliveryError = textOf(e.message) }
  const recent = deliveries.filter(r => Math.max(Number(r.startedAt) || 0, Number(r.updatedAt) || 0) >= from)
  const visible = recent.filter(r => VISIBLE_TASK_KINDS.has(r.taskKind))
  const violations = []
  const missing = []
  let checked = 0
  for (const r of visible) {
    let content = r.content
    if (Array.isArray(content)) {
      content = content.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n')
    }
    if (typeof content !== 'string') {
      missing.push({
        attempt: r.attempt ?? null, requestId: r.requestId ?? null,
        taskKind: r.taskKind ?? null, sessionRole: r.sessionRole ?? null,
        at: Number(r.startedAt) || null, status: r.status ?? null,
      })
      continue
    }
    checked += 1
    const v = assertVisible(content)
    if (!v.ok) {
      violations.push({
        attempt: r.attempt ?? null, requestId: r.requestId ?? null,
        taskKind: r.taskKind ?? null, sessionRole: r.sessionRole ?? null,
        at: Number(r.startedAt) || null, text: textOf(content, 500),
        violations: v.violations,
      })
    }
  }

  const comments = readCommentErrors(home)
  const commentIn = comments.lines.filter(e => e.at >= from && e.at <= now)
  const commentCounts = {}
  for (const e of commentIn) {
    const k = classifyComment(e)
    commentCounts[k] = (commentCounts[k] ?? 0) + 1
  }
  const schedulerRead = safeJson(path.join(dshHome, 'whale-scheduler.json'))
  const scheduler = schedulerRead.ok ? schedulerRead.value : null
  const schedRows = schedulerErrorRows(scheduler, from)
  const schedCounts = {}
  for (const e of schedRows) schedCounts[e.category] = (schedCounts[e.category] ?? 0) + 1

  const todoRead = safeJson(path.join(dshHome, 'whale-todos.json'))
  const items = Array.isArray(todoRead.value?.items) ? todoRead.value.items : []
  const active = items.filter(t => !['done', 'dropped'].includes(statusOf(t)))
  const unassigned = active.filter(t => !t.assignee || !ROLE_DEFS.some(r => r.id === t.assignee))
  const overdue = active.filter(t => {
    const due = parseDue(t.due)
    return due !== null && due < now
  })
  const blocked = active.filter(t => statusOf(t) === 'blocked')

  const suggestions = []
  if (deliveryError) suggestions.push({ kind: 'ledger-error', priority: 'high', message: `投递账本无法读取：${deliveryError}；先只读核查，不要删除记录后重发` })
  if (violations.length) suggestions.push({
    kind: 'visible-violation', priority: 'high',
    message: `近 ${since} 有 ${violations.length} 条可见短句未过 assertVisible，先看违规列表并从源头修正`,
  })
  if (missing.length) suggestions.push({
    kind: 'audit-coverage', priority: 'normal',
    message: `有 ${missing.length} 条可见投递没有 content 留档，这段只能记为未审计；确认运行版本带上 content 记录`,
  })
  if (commentIn.length) suggestions.push({
    kind: 'comment-errors', priority: 'normal',
    message: `评论监听近 ${since} 有 ${commentIn.length} 次错误，按归类查看是否重复出现`,
  })
  if (schedRows.length) suggestions.push({
    kind: 'scheduler-errors', priority: 'normal',
    message: `调度诊断近 ${since} 有 ${schedRows.length} 条错误记录：${Object.keys(schedCounts).slice(0, 3).join('；')}`,
  })
  if (unassigned.length) suggestions.push({
    kind: 'unassigned-todos', priority: 'normal',
    message: `${unassigned.length} 条待办没有有效归属，请大脑分派`,
  })
  if (overdue.length) suggestions.push({
    kind: 'overdue-todos', priority: 'normal',
    message: `${overdue.length} 条待办已逾期，逐条跟进（完成 / 阻塞 / 改期）`,
  })
  if (blocked.length) suggestions.push({
    kind: 'blocked-todos', priority: 'normal',
    message: `${blocked.length} 条待办处于 blocked，复查是否还缺条件`,
  })
  if (!suggestions.length) suggestions.push({ kind: 'ok', priority: 'low', message: `近 ${since} 未发现可见文本违规、错误或待办异常` })

  return {
    schema: 1,
    generatedAt: new Date(now).toISOString(),
    now,
    window: { since, from, to: now, fromIso: new Date(from).toISOString(), toIso: new Date(now).toISOString() },
    deliveryLedger: { readable: !deliveryError, error: deliveryError, recentRecords: recent.length },
    visibility: {
      scopeTaskKinds: [...VISIBLE_TASK_KINDS],
      considered: visible.length, checked, missingContent: missing.length,
      violations, missing, passed: violations.length === 0, complete: missing.length === 0,
    },
    errors: {
      commentLog: {
        path: comments.file, exists: comments.exists, inWindow: commentIn.length,
        counts: commentCounts,
        last: comments.lines.at(-1) ?? null,
      },
      scheduler: {
        readable: schedulerRead.ok,
        lastError: scheduler?.lastError ?? null,
        inWindow: schedRows.length,
        counts: schedCounts,
        rows: schedRows,
      },
    },
    todos: {
      unassigned: unassigned.length, overdue: overdue.length, blocked: blocked.length,
      unassignedIds: unassigned.map(t => t.id), overdueIds: overdue.map(t => t.id), blockedIds: blocked.map(t => t.id),
      total: items.length,
    },
    suggestions,
  }
}

function main() {
  const argv = process.argv.slice(2)
  const sub = argv[0]
  const json = argv.includes('--json')
  try {
    if (sub === 'status') {
      const s = buildStatus()
      console.log(json ? JSON.stringify(s, null, 2) : formatStatus(s))
      return
    }
    if (sub === 'audit') {
      const i = argv.indexOf('--since')
      const since = i >= 0 ? argv[i + 1] : '24h'
      if (!since || since.startsWith('--')) throw Error('--since 后要跟时长，例如 24h')
      console.log(JSON.stringify(buildAudit({ since }), null, 2))
      return
    }
    console.error('用法: node bili.mjs roles status [--json] | node bili.mjs roles audit [--since 24h]')
    process.exitCode = 2
  } catch (e) {
    console.error('roles: ' + (e?.message ?? e))
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
