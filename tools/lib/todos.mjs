// 2026-12-20 待办 v2：goal / task / startAt / due / assignee / status / priority 等。
// 旧数据（done:boolean、只有 text/due/source/created/doneAt）自动兼容：status = done ? 'done' : 'open'。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { dshPath } from './paths.mjs'

const file = dshPath('whale-todos.json')
export const ASSIGNEES = ['eyes', 'ears', 'hands', 'brain']
export const STATUSES = ['open', 'started', 'blocked', 'done', 'dropped']
export const PRIORITIES = ['high', 'normal', 'low']

export function statusOf(t) { return t.status ?? (t.done ? 'done' : 'open') }
export function parseStart(v) {
  if (v === undefined || v === null || v === '') return null
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const s = String(v).trim()
  if (/^\d+$/.test(s)) return Number(s)
  const t = Date.parse(s.replace(' ', 'T'))
  return Number.isFinite(t) ? t : null
}
export function parseDue(v) {
  if (v === undefined || v === null || v === '') return null
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const s = String(v).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s + 'T00:00:00')
  if (/^\d+$/.test(s)) return Number(s)
  const t = Date.parse(s.replace(' ', 'T'))
  return Number.isFinite(t) ? t : null
}
function normalize(t) {
  const status = statusOf(t)
  return {
    ...t,
    status,
    done: status === 'done',
    goal: t.goal ?? '',
    task: t.task ?? '',
    startAt: t.startAt ?? null,
    due: t.due ?? null,
    assignee: t.assignee ?? 'eyes',
    priority: t.priority ?? 'normal',
    createdBy: t.createdBy ?? t.source ?? 'manual',
    note: t.note ?? '',
    blockedReason: t.blockedReason ?? '',
    startedAt: t.startedAt ?? null,
    wokeAt: t.wokeAt ?? null,
    doneAt: t.doneAt ?? null,
  }
}
function load() {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { items: (Array.isArray(v.items) ? v.items : []).map(normalize) }
  } catch {
    return { items: [] }
  }
}
function save(v) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export function readTodos() { return load().items }
export function listTodos({ includeDone = false, assignee = null, status = null } = {}) {
  let items = load().items
  if (status) items = items.filter(t => t.status === status)
  else if (!includeDone) items = items.filter(t => t.status !== 'done' && t.status !== 'dropped')
  if (assignee) items = items.filter(t => t.assignee === assignee)
  return items
}
// 2026-12-22：每日一次批量醒。dueBatch 不看 wokeAt ——
// 只要还没做完（open/started）且已到期，第二天那一次醒里还会带上它；
// dueTodos 保留旧语义（wokeAt 置位后不再返回），给旧调用方/测试用。
export function dueBatch(role, now = Date.now(), dueBy = now) {
  return load().items.filter(t => {
    if (t.assignee !== role) return false
    if (!['open', 'started'].includes(t.status)) return false
    if (t.startAt && Number(t.startAt) > now) return false
    const due = parseDue(t.due)
    return due !== null && due <= dueBy
  })
}
export function dueTodos(role, now = Date.now()) {
  return dueBatch(role, now).filter(t => !t.wokeAt)
}
export function addTodo(text, { due = null, source = 'manual', goal = '', task = '', startAt = null, assignee = 'eyes', priority = 'normal', createdBy = null, status = 'open' } = {}) {
  const t = String(text ?? '').trim()
  if (!t) throw Error('待办内容不能为空')
  if (!ASSIGNEES.includes(assignee)) throw Error('assignee 只能是 ' + ASSIGNEES.join('/'))
  if (!STATUSES.includes(status)) throw Error('status 只能是 ' + STATUSES.join('/'))
  const v = load()
  const now = Date.now()
  const item = {
    id: crypto.randomBytes(3).toString('hex'), text: t, goal: String(goal ?? ''), task: String(task ?? ''),
    startAt: parseStart(startAt) ?? now, due: due !== null && due !== undefined && String(due).trim() !== '' ? String(due) : null,
    assignee, status, priority: PRIORITIES.includes(priority) ? priority : 'normal', created: now,
    createdBy: createdBy || source || 'manual', source: source || 'manual', note: '', startedAt: null, blockedReason: '', wokeAt: null, doneAt: null, done: false,
  }
  v.items.push(item)
  save(v)
  return item
}
export function updateTodo(id, patch = {}) {
  const v = load()
  const it = v.items.find(x => x.id === id)
  if (!it) throw Error('找不到待办 ' + id)
  const now = Date.now()
  for (const k of ['text', 'goal', 'task', 'note', 'blockedReason', 'due', 'priority', 'assignee']) {
    if (patch[k] !== undefined) it[k] = patch[k]
  }
  if (patch.assignee !== undefined && !ASSIGNEES.includes(it.assignee)) throw Error('assignee 只能是 ' + ASSIGNEES.join('/'))
  if (patch.startAt !== undefined) it.startAt = parseStart(patch.startAt)
  if (patch.due !== undefined && patch.due !== null) it.due = String(patch.due)
  if (patch.wokeAt !== undefined) it.wokeAt = patch.wokeAt
  if (patch.startedAt !== undefined) it.startedAt = patch.startedAt
  if (patch.note !== undefined && patch.note !== null) it.note = String(patch.note)
  if (patch.by !== undefined) it.updatedBy = patch.by
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status)) throw Error('status 只能是 ' + STATUSES.join('/'))
    it.status = patch.status
    it.done = patch.status === 'done'
    if (patch.status === 'done') it.doneAt = patch.doneAt ?? now
    else it.doneAt = null
    if (patch.status === 'started') it.startedAt = it.startedAt ?? now
    if (patch.status === 'open') { it.wokeAt = null; it.doneAt = null; it.done = false }
  }
  save(v)
  return it
}
export function blockTodo(id, reason = '') {
  return updateTodo(id, { status: 'blocked', blockedReason: String(reason ?? ''), note: String(reason ?? '') })
}
export function finishTodo(id, done = true) {
  return updateTodo(id, { status: done ? 'done' : 'open', done: done })
}
export function clearDone() {
  const v = load()
  v.items = v.items.filter(t => t.status !== 'done')
  save(v)
  return v.items.length
}
export function formatTodos(items) {
  if (!items.length) return '没有待办'
  return items.map(t => `[${t.done ? 'x' : ' '}] ${t.id} ${t.text}${t.due ? '（' + t.due + '）' : ''} · ${t.assignee} · ${t.status}${t.priority && t.priority !== 'normal' ? ' · ' + t.priority : ''}`).join('\n')
}
