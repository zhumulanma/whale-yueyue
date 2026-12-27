// 四部位配置：调度器每次读 JSON 后补默认值、做轻校验。
// 这里不读写文件；readCfgNow 负责读，非法值回退默认并通过 warn(id,message) 报告一次。
import { dayKind } from '../tools/lib/day-kind.mjs'

export const DEFAULT_QUIET_HOURS = Object.freeze(['23:30', '07:30'])
export const DEFAULT_HANDS_WAKE_AT = '18:30'
export const DEFAULT_BRAIN_INSPECT_AT = '18:30'
export const DEFAULT_BRAIN_REVIEW_AT = '21:00'
export const ROLE_DEFAULTS = Object.freeze({
  enabled: false,
  hands: Object.freeze({ wakeAt: DEFAULT_HANDS_WAKE_AT, quietHours: DEFAULT_QUIET_HOURS }),
  brain: Object.freeze({ inspectAt: DEFAULT_BRAIN_INSPECT_AT, reviewAt: DEFAULT_BRAIN_REVIEW_AT }),
})
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** HH:MM 转分钟；无效返回 null。24:00 只有 allow24 时才算合法。 */
export function clockMinutes(value, { allow24 = false } = {}) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (!m) return null
  const h = Number(m[1]), minute = Number(m[2])
  if (minute > 59 || h < 0 || h > (allow24 ? 24 : 23) || (h === 24 && minute !== 0)) return null
  return h * 60 + minute
}
export function normalizeClock(value, { allow24 = false } = {}) {
  const minutes = clockMinutes(value, { allow24 })
  if (minutes === null) return null
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

export function normalizeQuietHours(value) {
  if (!Array.isArray(value) || value.length !== 2) return { ok: false }
  const start = normalizeClock(value[0], { allow24: true })
  const end = normalizeClock(value[1], { allow24: true })
  if (!start || !end || start === end) return { ok: false }
  return { ok: true, value: [start, end] }
}

/** 当前本地时间是否落在安静时段。跨零点按 [start,24:00) ∪ [00:00,end) 算，起点含、终点不含。 */
export function inQuietHours(now = new Date(), quietHours = DEFAULT_QUIET_HOURS) {
  const normalized = normalizeQuietHours(quietHours)
  const [start, end] = (normalized.ok ? normalized.value : DEFAULT_QUIET_HOURS).map(x => clockMinutes(x))
  const d = now instanceof Date ? now : new Date(now)
  const minute = d.getHours() * 60 + d.getMinutes()
  return start < end ? minute >= start && minute < end : minute >= start || minute < end
}

/** 当天该用哪套作息：weekendWakeAt / weekendQuietHours / weekendInspectAt 只覆盖周末；缺省或非法时回退工作日。 */
export function roleScheduleForDay(rolesOrCfg = {}, now = new Date()) {
  const source = isObject(rolesOrCfg) ? rolesOrCfg : {}
  const roles = isObject(source.roles) ? source.roles : source
  const hands = isObject(roles.hands) ? roles.hands : {}
  const brain = isObject(roles.brain) ? roles.brain : {}
  const weekend = dayKind(now) === 'weekend'
  const pickClock = (override, base, fallback) => {
    if (weekend) {
      const value = normalizeClock(override)
      if (value) return value
    }
    return normalizeClock(base) ?? fallback
  }
  const pickQuiet = (override, base, fallback) => {
    if (weekend) {
      const value = normalizeQuietHours(override)
      if (value.ok) return value.value
    }
    const value = normalizeQuietHours(base)
    return value.ok ? value.value : [...fallback]
  }
  return {
    day: weekend ? 'weekend' : 'weekday',
    hands: {
      wakeAt: pickClock(hands.weekendWakeAt, hands.wakeAt, DEFAULT_HANDS_WAKE_AT),
      quietHours: pickQuiet(hands.weekendQuietHours, hands.quietHours, DEFAULT_QUIET_HOURS),
    },
    brain: {
      inspectAt: pickClock(brain.weekendInspectAt, brain.inspectAt, DEFAULT_BRAIN_INSPECT_AT),
    },
  }
}

/**
 * 给调度器配置补四部位默认值：
 *   roles: { enabled:false, hands:{wakeAt:'18:30',quietHours:['23:30','07:30']}, brain:{inspectAt:'18:30',reviewAt:'21:00'} }
 *   另可选：hands.weekendWakeAt / hands.weekendQuietHours / brain.weekendInspectAt（周末覆盖，缺省沿用工作日）
 *   listen.replyOthers: true
 * 只补/规范这些字段，其它配置原样保留。warn(id,message) 由调用方节流。返回新对象，不改入参。
 */
export function normalizeRoleConfig(input, warn = () => {}) {
  const cfg = isObject(input) ? input : {}
  const out = { ...cfg }
  let rolesRaw = cfg.roles
  if (rolesRaw === undefined) rolesRaw = {}
  else if (!isObject(rolesRaw)) { warn('roles.type', 'roles 不是对象，已回退默认'); rolesRaw = {} }
  const roles = { ...rolesRaw }
  if (typeof roles.enabled !== 'boolean') {
    if (roles.enabled !== undefined) warn('roles.enabled', 'roles.enabled 不是布尔值，已回退 false')
    roles.enabled = ROLE_DEFAULTS.enabled
  }

  let hands = roles.hands
  if (hands === undefined) hands = {}
  else if (!isObject(hands)) { warn('roles.hands.type', 'roles.hands 不是对象，已回退默认'); hands = {} }
  hands = { ...hands }
  if (hands.wakeAt === undefined) hands.wakeAt = ROLE_DEFAULTS.hands.wakeAt
  else {
    const normalized = normalizeClock(hands.wakeAt)
    if (normalized) hands.wakeAt = normalized
    else { warn('roles.hands.wakeAt', `roles.hands.wakeAt 无效，已回退 ${ROLE_DEFAULTS.hands.wakeAt}`); hands.wakeAt = ROLE_DEFAULTS.hands.wakeAt }
  }
  if (hands.quietHours === undefined) hands.quietHours = [...DEFAULT_QUIET_HOURS]
  else {
    const q = normalizeQuietHours(hands.quietHours)
    if (q.ok) hands.quietHours = q.value
    else { warn('roles.hands.quietHours', 'roles.hands.quietHours 无效，已回退 23:30–07:30'); hands.quietHours = [...DEFAULT_QUIET_HOURS] }
  }
  // 周末覆盖是可选的：null/undefined 等于「沿用工作日」；有值但非法时也删除并警告，不留坏值。
  for (const [key, id] of [['weekendWakeAt', 'roles.hands.weekendWakeAt'], ['weekendQuietHours', 'roles.hands.weekendQuietHours']]) {
    if (!(key in hands)) continue
    if (hands[key] === undefined || hands[key] === null) { delete hands[key]; continue }
    if (key === 'weekendWakeAt') {
      const normalized = normalizeClock(hands[key])
      if (normalized) { hands[key] = normalized; continue }
      warn(id, 'roles.hands.weekendWakeAt 无效，已回退工作日 wakeAt')
    } else {
      const normalized = normalizeQuietHours(hands[key])
      if (normalized.ok) { hands[key] = normalized.value; continue }
      warn(id, 'roles.hands.weekendQuietHours 无效，已回退工作日 quietHours')
    }
    delete hands[key]
  }
  roles.hands = hands

  let brain = roles.brain
  if (brain === undefined) brain = {}
  else if (!isObject(brain)) { warn('roles.brain.type', 'roles.brain 不是对象，已回退默认'); brain = {} }
  brain = { ...brain }
  for (const [key, fallback] of [['inspectAt', ROLE_DEFAULTS.brain.inspectAt], ['reviewAt', ROLE_DEFAULTS.brain.reviewAt]]) {
    if (brain[key] === undefined) brain[key] = fallback
    else {
      const normalized = normalizeClock(brain[key])
      if (normalized) brain[key] = normalized
      else { warn(`roles.brain.${key}`, `roles.brain.${key} 无效，已回退 ${fallback}`); brain[key] = fallback }
    }
  }
  if ('weekendInspectAt' in brain) {
    if (brain.weekendInspectAt === undefined || brain.weekendInspectAt === null) delete brain.weekendInspectAt
    else {
      const normalized = normalizeClock(brain.weekendInspectAt)
      if (normalized) brain.weekendInspectAt = normalized
      else { warn('roles.brain.weekendInspectAt', 'roles.brain.weekendInspectAt 无效，已回退工作日 inspectAt'); delete brain.weekendInspectAt }
    }
  }
  roles.brain = brain
  out.roles = roles

  let listen = cfg.listen
  if (listen === undefined) listen = {}
  else if (!isObject(listen)) { warn('listen.type', 'listen 不是对象，已回退默认'); listen = {} }
  listen = { ...listen }
  if (typeof listen.replyOthers !== 'boolean') {
    if (listen.replyOthers !== undefined) warn('listen.replyOthers', 'listen.replyOthers 不是布尔值，已回退 true')
    listen.replyOthers = true
  }
  out.listen = listen
  return out
}

/** 同一个调度器实例里，每个非法字段只报一次（配置每 tick 重读，不能刷日志）。 */
export function createRoleConfigNormalizer(warn = () => {}) {
  const reported = new Set()
  return input => normalizeRoleConfig(input, (id, message) => {
    if (reported.has(id)) return
    reported.add(id)
    warn(id, message)
  })
}
