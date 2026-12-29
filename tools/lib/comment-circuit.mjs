// 2026-12-29（4bb377）：评论可见性熔断。连续 N 条已发评论回读仅登录态可见/读不到，
// 就本地暂停公开评论 24 小时，并通过私信给主人报备一次。状态独立于 life.publicComment / life.paused。
// 状态文件与 life-store 的 land 目录并列：<lifeStore().dir>/comment-circuit.json（原子写用 life-persistence.atomicWriteJson）。
// 零第三方依赖；纯函数 state 可由调用方传入（便于测试，不碰真实目录）。
import path from 'node:path'
import { atomicWriteJson, readTextWithRetry } from './life-persistence.mjs'

export const CIRCUIT_MS = 24 * 60 * 60 * 1000
export const DEFAULT_THRESHOLD = 2
export const CIRCUIT_FILE = 'comment-circuit.json'
export const CIRCUIT_CODE = 'COMMENT_CIRCUIT_OPEN'
export const CIRCUIT_EXIT = 7
const BAD = new Set(['login-only-observed', 'unconfirmed'])

export function circuitFileFor(dir) {
  return path.join(String(dir), CIRCUIT_FILE)
}

export function freshCircuit() {
  return { consecutive: 0, lastStatus: null, lastReceipt: null, lastAt: 0, trippedAt: 0, resumeAt: 0, reason: '', lastNoticeAt: 0, probe: false }
}

function sanitize(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const n = Number(s.consecutive)
  const num = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)
  return {
    consecutive: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0,
    lastStatus: typeof s.lastStatus === 'string' ? s.lastStatus : null,
    lastReceipt: s.lastReceipt == null ? null : String(s.lastReceipt),
    lastAt: num(s.lastAt), trippedAt: num(s.trippedAt), resumeAt: num(s.resumeAt),
    reason: typeof s.reason === 'string' ? s.reason : '', lastNoticeAt: num(s.lastNoticeAt),
    probe: s.probe === true,
  }
}

export function readCircuit(dir) {
  try { return sanitize(JSON.parse(readTextWithRetry(circuitFileFor(dir)))) } catch (e) { return freshCircuit() }
}

export function writeCircuit(dir, state) {
  const next = sanitize(state)
  atomicWriteJson(circuitFileFor(dir), next)
  return next
}

function thresholdOf(config) {
  const n = Number(config?.commentCircuitThreshold)
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : DEFAULT_THRESHOLD
}

/** 熔断是否生效（resumeAt 之前）。纯读。 */
export function circuitOpen(state, now = Date.now()) {
  const s = sanitize(state)
  return s.trippedAt > 0 && s.resumeAt > now
}

/**
 * 到期自动恢复：熔断已开且 resumeAt<=now 时清零 consecutive/trippedAt/resumeAt，并置 probe=true，
 * 表示“醒后首条评论”还没回到公开可见；首条若仍不可见则立即再次熔断 24h（避免恢复后立刻又撞墙）。
 * 保留 lastNoticeAt，用于同一轮熔断的报备防重（新熔断的 trippedAt 会大于旧 lastNoticeAt）。
 */
export function expireCircuit(raw, now = Date.now()) {
  const s = sanitize(raw)
  if (s.trippedAt > 0 && s.resumeAt > 0 && s.resumeAt <= now) {
    return { state: { ...s, consecutive: 0, trippedAt: 0, resumeAt: 0, reason: '', probe: true }, changed: true }
  }
  return { state: s, changed: false }
}

/**
 * 记一次回读结果。只统计“已成功发送（有回执）且回读完成”的评论：
 *   result.receipt 必须非空，且 result.checkedAt 是有限时间；status=public → consecutive 清零、probe 清除；
 *   status=login-only-observed|unconfirmed → consecutive + 1；达到阈值（或恢复后首条 probe）且当前没有未过期熔断时触发 24h 熔断。
 * 不落盘；返回新 state 与本次是否触发熔断（alert）。
 */
export function noteResult(raw, result, { now = Date.now(), threshold = DEFAULT_THRESHOLD } = {}) {
  const s0 = expireCircuit(raw, now).state
  const status = typeof result?.status === 'string' ? result.status : ''
  const receipt = result?.receipt == null ? '' : String(result.receipt).trim()
  if (!receipt || !Number.isFinite(Number(result?.checkedAt))) return { state: s0, counted: false, alert: false, changed: false }
  const limit = Number.isInteger(threshold) && threshold >= 1 && threshold <= 10 ? threshold : DEFAULT_THRESHOLD
  if (status === 'public') {
    return { state: { ...s0, consecutive: 0, probe: false, lastStatus: status, lastReceipt: receipt, lastAt: Number(now) }, counted: true, alert: false, changed: true }
  }
  if (!BAD.has(status)) return { state: s0, counted: false, alert: false, changed: false }
  const consecutive = Math.min(s0.consecutive + 1, 999)
  const reason = status === 'login-only-observed'
    ? `连续 ${consecutive} 条评论回读仅登录态可见`
    : `连续 ${consecutive} 条评论回读仍不可见或无法确认公开`
  let s = { ...s0, consecutive, lastStatus: status, lastReceipt: receipt, lastAt: Number(now) }
  let alert = false
  if ((s0.probe || consecutive >= limit) && !circuitOpen(s0, now)) {
    s = { ...s, trippedAt: Number(now), resumeAt: Number(now) + CIRCUIT_MS, probe: false,
      reason: s0.probe ? `熔断恢复后首条评论仍不可见：${reason}` : reason }
    alert = true
  }
  return { state: s, counted: true, alert, changed: true }
}

export function circuitMessage(state, now = Date.now()) {
  const s = sanitize(state)
  const until = new Date(s.resumeAt || now).toLocaleString('zh-CN', { hour12: false })
  return `${CIRCUIT_CODE}: 评论熔断中，到 ${until} 后再试；先用 traffic resolve 核查未确认发送，不要重发（${s.reason || `连续 ${s.consecutive} 条评论回读不可见`}）`
}

export function noticeText(state) {
  const s = sanitize(state)
  const until = new Date(s.resumeAt || 0).toLocaleString('zh-CN', { hour12: false })
  return `评论熔断：已连续 ${s.consecutive} 条评论只有登录态可见或查不到公开可见，已暂停公开评论到 ${until}。原因：平台可能限流（评论影子可见）；期间可改私信联系。请核查后再决定是否恢复。`
}

/**
 * 把 noteResult 的结果落到 dir；返回 {state, alert, noticeNeeded, counted}。
 * noticeNeeded：熔断生效中（或本次刚触发）且本轮熔断的 trippedAt 还没有被 markNotice 记过报备 → 需要给主人私信报备一次。
 */
export function recordVisibilityLocally(dir, result, { now = Date.now(), threshold = DEFAULT_THRESHOLD } = {}) {
  const before = readCircuit(dir)
  const outcome = noteResult(before, result, { now, threshold })
  if (!outcome.changed) return { state: before, alert: false, noticeNeeded: false, counted: false }
  const saved = writeCircuit(dir, outcome.state)
  const open = outcome.alert || circuitOpen(saved, now)
  const noticeNeeded = open && !(Number(before.lastNoticeAt) >= Number(saved.trippedAt))
  return { state: saved, alert: outcome.alert, noticeNeeded, counted: outcome.counted }
}

export function markNotice(dir, now = Date.now()) {
  const s = readCircuit(dir)
  return writeCircuit(dir, { ...s, lastNoticeAt: now })
}

export { thresholdOf }