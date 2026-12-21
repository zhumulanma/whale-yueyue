// life 账本 → SQLite 分表：5 条回归（全部在临时目录的 live 副本上跑，不写真实账本）。
// 用法：node tools/verify/life-ledger-regression.mjs
// 1 备份/搬迁等价：整本 state ↔ SQLite 分表重建逐字节、digest、分表行数一致
// 2 双读：写后镜像一致；镜像落后自愈；镜像内容被改自愈；镜像超前拒绝（fail-closed）
// 3 切读：new 以 SQLite 为权威；旧进程只写 checkpoint 时自动追平；checkpoint 损坏可由账本修复；写库失败不假提交
// 4 日常账务回归：记事件、议程开合、暂停恢复、绑定旧来源、关线程；new/legacy 读到的同一状态一致
// 5 模式校验：未知 mode 拒绝；legacy 完全不碰 SQLite；空状态可往返
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { config } from '../lib/config.mjs'
import { DSH_HOME } from '../lib/paths.mjs'
import { createLifeStore, fingerprint } from '../lib/life-store.mjs'
import { readLifeLedger, writeLifeLedger, lifeLedgerStatus, ledgerPath, ledgerDigest } from '../lib/life-ledger.mjs'
import { digest } from '../lib/memory-context.mjs'
import { initialLifeState } from '../lib/life-persistence.mjs'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const cfg = config({ fresh: true })
const account = String(cfg.self?.mid ?? ''), owner = String(cfg.owner?.mid ?? '')
if (!account || !owner) throw Error('缺账号/主人配置，不能跑回归')
const liveDir = path.join(DSH_HOME, 'whale-life', fingerprint(account + '|' + owner).slice(0, 24))
if (!fs.existsSync(path.join(liveDir, 'checkpoint.json'))) throw Error('找不到 live checkpoint 快照：' + liveDir)

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push({ name, ok: true }); console.log('✓ ' + name) }
  catch (e) { results.push({ name, ok: false, error: e.message }); throw e }
}
function assert(cond, msg) { if (!cond) throw Error(msg || '断言失败') }
function throws(fn, pattern, msg) {
  let error
  try { fn() } catch (e) { error = e }
  if (!error) throw Error((msg || '预期抛错') + '：实际没有抛错')
  if (pattern && !pattern.test(error.message)) throw Error((msg || '错误信息不符') + '：' + error.message)
  return error
}
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value) + '\n') }
function sqlite(file, sql) { const db = new DatabaseSync(file); try { db.exec(sql) } finally { db.close() } }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-life-ledger-'))
let serial = 0
function fixture() {
  const home = path.join(tmp, 'home-' + (++serial)), dir = path.join(home, 'whale-life', fingerprint(account + '|' + owner).slice(0, 24))
  fs.mkdirSync(dir, { recursive: true })
  for (const f of ['checkpoint.json', 'state.json']) fs.copyFileSync(path.join(liveDir, f), path.join(dir, f))
  return { home, dir }
}
function makeStore(home, mode, extra = {}) {
  let clock = 1797850000000
  const full = { ...cfg, lifeStore: { mode } }
  return createLifeStore({ dshHome: home, account, owner, ownerName: String(cfg.owner?.name ?? ''), config: cfg.life, fullConfig: full, now: () => clock++, ...extra })
}
// new 写入有随机 UUID；比较新旧两个读取端时用同一 dir，所以直接比 digest 即可。

async function main() {
  // ---- 1 搬迁等价 ----
  await check('1a 空状态往返（含 0 行数组）', () => {
    const dir = path.join(tmp, 'empty'), s = initialLifeState()
    writeLifeLedger(dir, s, { account, owner })
    const back = readLifeLedger(dir, { account, owner })
    assert(JSON.stringify(back) === JSON.stringify(s) && digest(back) === digest(s), '空状态往返不一致')
    assert(lifeLedgerStatus(dir, { account, owner }).tables.events === 0, '空 events 表行数不为 0')
  })
  await check('1b live 快照整本往返（800KB+ 真实结构）', () => {
    const legacy = createLifeStore({ dshHome: DSH_HOME, account, owner, ownerName: String(cfg.owner?.name ?? ''), config: cfg.life, ledgerMode: 'legacy' })
    const s = legacy.read()
    const dir = path.join(tmp, 'roundtrip')
    writeLifeLedger(dir, s, { account, owner })
    const back = readLifeLedger(dir, { account, owner })
    assert(JSON.stringify(back) === JSON.stringify(s), '重建 JSON 与原文不是逐字节一致')
    assert(digest(back) === digest(s) && ledgerDigest(back) === ledgerDigest(s), 'digest 不一致')
    const status = lifeLedgerStatus(dir, { account, owner })
    assert(status.revision === s.revision, 'revision 不一致')
    for (const k of Object.keys(s)) if (Array.isArray(s[k])) assert(status.tables[k] === s[k].length, '分表 ' + k + ' 行数不符')
      else if (s[k] && typeof s[k] === 'object') assert(status.tables[k] === Object.keys(s[k]).length, '分表 ' + k + ' 键数不符')
    assert(status.tables.events > 100 && status.tables.memories > 0, '真实分表应当非空')
    fs.writeFileSync(path.join(tmp, 'roundtrip-stats.json'), JSON.stringify({ revision: s.revision, stateBytes: Buffer.byteLength(JSON.stringify(s)), tables: status.tables, pageCount: status.pageCount }, null, 2))
    console.log('   真实分表：' + Object.entries(status.tables).map(([k, v]) => k + '=' + v).join(' '))
  })

  // ---- 2 双读 ----
  await check('2a dual 首读建立镜像，写后与 checkpoint 一致', async () => {
    const fx = fixture(); const store = makeStore(fx.home, 'dual')
    const before = store.read()
    assert(store.ledgerStatus().exists && store.ledgerStatus().revision === before.revision, '首读未建立镜像')
    const item = await store.agendaAdd('dual 镜像测试')
    const s = store.read()
    assert(s.revision === before.revision + 1 && s.agenda.some(a => a.id === item.id), '议程未写入')
    const ledger = lifeLedgerStatus(fx.dir, { account, owner })
    assert(ledger.revision === s.revision && ledger.digest === digest(s), '写后镜像落后')
    assert(JSON.stringify(JSON.parse(fs.readFileSync(path.join(fx.dir, 'checkpoint.json'), 'utf8')).state) === JSON.stringify(s), 'checkpoint 与 read 不一致')
  })
  await check('2b dual 镜像落后 → 读时从 checkpoint 自愈', async () => {
    const fx = fixture(); const store = makeStore(fx.home, 'dual')
    store.read()
    const backup = path.join(tmp, 'lag-backup.sqlite'); fs.copyFileSync(ledgerPath(fx.dir), backup)
    await store.agendaAdd('镜像落后一条')
    const checkpointRevision = JSON.parse(fs.readFileSync(path.join(fx.dir, 'checkpoint.json'), 'utf8')).state.revision
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(ledgerPath(fx.dir) + suffix, { force: true })
    fs.copyFileSync(backup, ledgerPath(fx.dir))
    assert(lifeLedgerStatus(fx.dir, { account, owner }).revision === checkpointRevision - 1, '前置：镜像应落后 1')
    const healed = store.read()
    assert(lifeLedgerStatus(fx.dir, { account, owner }).revision === healed.revision, '读后未自愈到当前 revision')
    assert(lifeLedgerStatus(fx.dir, { account, owner }).digest === digest(healed), '自愈后 digest 不一致')
  })
  await check('2c dual 镜像内容被改 → 读时识别并用 checkpoint 重建', async () => {
    const fx = fixture(); const store = makeStore(fx.home, 'dual')
    const before = store.read()
    sqlite(ledgerPath(fx.dir), "UPDATE events SET payload='{}' WHERE ord=0")
    let bad = null
    try { readLifeLedger(fx.dir, { account, owner }) } catch (e) { bad = e }
    assert(bad && /digest/.test(bad.message), '篡改后未检出 digest 失败')
    const after = store.read()
    assert(digest(after) === digest(before), 'dual 读未返回权威 checkpoint')
    assert(lifeLedgerStatus(fx.dir, { account, owner }).digest === digest(before), '未用 checkpoint 重建镜像')
    assert(digest(readLifeLedger(fx.dir, { account, owner })) === digest(before), '重建后的镜像仍不一致')
  })
  await check('2d dual 镜像 revision 超前于 checkpoint → 拒绝（双读漂移）', () => {
    const fx = fixture(); const store = makeStore(fx.home, 'dual')
    const s = store.read(), ahead = JSON.parse(JSON.stringify(s)); ahead.revision++
    writeLifeLedger(fx.dir, ahead, { account, owner })
    throws(() => store.read(), /双读漂移/, '镜像超前应当拒绝')
  })

  // ---- 3 切读 ----
  await check('3a new 首读以 SQLite 为权威并从 checkpoint 建库', () => {
    const fx = fixture(), legacy = makeStore(fx.home, 'legacy'), store = makeStore(fx.home, 'new')
    const primary = legacy.read()
    const got = store.read()
    assert(digest(got) === digest(primary), 'new 读到内容与 checkpoint 不一致')
    const ledger = store.ledgerStatus()
    assert(ledger.exists && ledger.revision === primary.revision && ledger.digest === digest(primary), 'new 首读未建正确账本')
  })
  await check('3b 旧进程只写 checkpoint → new 读追平（不丢旧口径写入）', async () => {
    const fx = fixture(), store = makeStore(fx.home, 'new')
    store.read()
    const legacy = makeStore(fx.home, 'legacy')
    const item = await legacy.agendaAdd('旧进程只写了 checkpoint')
    const stale = lifeLedgerStatus(fx.dir, { account, owner }).revision
    const s = store.read()
    assert(s.revision === stale + 1 && s.agenda.some(a => a.id === item.id), '未读到旧进程提交')
    assert(lifeLedgerStatus(fx.dir, { account, owner }).revision === s.revision && lifeLedgerStatus(fx.dir, { account, owner }).digest === digest(s), '未自动追平 SQLite')
  })
  await check('3c new 提交同时更新 SQLite 与兼容投影，legacy 读到的内容相同', async () => {
    const fx = fixture(), store = makeStore(fx.home, 'new'), legacy = makeStore(fx.home, 'legacy')
    const before = store.read()
    const item = await store.agendaAdd('new 权威写入')
    const s = store.read(), l = legacy.read()
    assert(s.revision === before.revision + 1 && l.revision === s.revision, 'revision 未同步')
    assert(JSON.stringify(l) === JSON.stringify(s), 'legacy 兼容读与 SQLite 权威读不一致')
    assert(s.agenda.some(a => a.id === item.id), '议程未提交')
    const cp = JSON.parse(fs.readFileSync(path.join(fx.dir, 'checkpoint.json'), 'utf8'))
    assert(cp.state.revision === s.revision && cp.digest === digest(s), 'checkpoint 投影未同步')
  })
  await check('3d new：checkpoint 损坏时 SQLite 权威可读并修复投影', () => {
    const fx = fixture(), store = makeStore(fx.home, 'new')
    const expected = store.read()
    fs.writeFileSync(path.join(fx.dir, 'checkpoint.json'), '{"broken":')
    const fresh = makeStore(fx.home, 'new')
    const got = fresh.read()
    assert(digest(got) === digest(expected), 'checkpoint 损坏后读不到权威状态')
    const repaired = makeStore(fx.home, 'legacy').read()
    assert(digest(repaired) === digest(expected), '未修复 checkpoint 投影')
  })
  await check('3e new 写库失败 → 不留下已提交的假状态', async () => {
    const fx = fixture(), store = makeStore(fx.home, 'new')
    const before = store.read()
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(ledgerPath(fx.dir) + suffix, { force: true })
    fs.mkdirSync(ledgerPath(fx.dir))
    let error = null
    try { await store.agendaAdd('写库必失败') } catch (e) { error = e }
    assert(error, '写库失败应当抛错')
    const after = makeStore(fx.home, 'legacy').read()
    assert(after.revision === before.revision && JSON.stringify(after.agenda) === JSON.stringify(before.agenda), '写库失败却改动了 checkpoint')
  })

  // ---- 4 日常账务回归 ----
  await check('4 真实业务操作序列在 new 下提交，两端读回一致', async () => {
    const fx = fixture(), store = makeStore(fx.home, 'new'), legacy = makeStore(fx.home, 'legacy')
    store.read()
    await store.record('observed', { text: '回归：观察一条', target: '', data: { regression: true } })
    const a = await store.agendaAdd('回归议程：开'); await store.agendaDone(a.id, '已完成')
    await store.pause(true); await store.pause(false)
    await store.bindLegacy('whale-diary.md', 'private')
    await store.closeThread('1:999900:top', 'regression')
    const s = store.read(), l = legacy.read()
    assert(JSON.stringify(s) === JSON.stringify(l), 'new 与 legacy 读到的同一状态不一致')
    assert(s.events.at(-1).kind === 'thread-closed', '最后事件不是 thread-closed')
    assert(s.events.some(e => e.kind === 'observed' && e.text === '回归：观察一条'), 'observed 未记录')
    assert(s.agenda.some(x => x.id === a.id && x.status === 'done' && x.result === '已完成'), '议程未完成')
    assert(s.settings.legacyBindings?.['whale-diary.md']?.visibility === 'private', '旧来源绑定未写入')
    assert(s.threads['1:999900:top']?.status === 'closed', '线程未关闭')
    assert(s.affect && s.cognition && s.dynamicMemory, '子系统附加域缺失')
    assert(store.ledgerStatus().revision === s.revision && store.ledgerStatus().digest === digest(s), '账本与读出一致性失败')
    // dual 同样跑一遍，每步后都核对镜像与 checkpoint 一致
    const fx2 = fixture(), dual = makeStore(fx2.home, 'dual')
    dual.read()
    await dual.record('observed', { text: '回归：观察一条', target: '', data: { regression: true } })
    const a2 = await dual.agendaAdd('回归议程：开'); await dual.agendaDone(a2.id, '已完成')
    await dual.pause(true); await dual.pause(false); await dual.bindLegacy('whale-diary.md', 'private'); await dual.closeThread('1:999900:top', 'regression')
    assert(lifeLedgerStatus(fx2.dir, { account, owner }).digest === digest(dual.read()), 'dual 序列后镜像不一致')
  })

  // ---- 5 模式与 legacy 隔离 ----
  await check('5a 未知 mode 直接拒绝', () => {
    const fx = fixture(), store = makeStore(fx.home, 'sqlite-ish')
    throws(() => store.read(), /lifeStore\.mode 无效/, '未知模式应当拒绝')
    assert(!fs.existsSync(ledgerPath(fx.dir)), '未知模式不应建库')
  })
  await check('5b legacy 模式读取/提交完全不碰 SQLite', async () => {
    const fx = fixture(), store = makeStore(fx.home, 'legacy')
    store.read(); await store.agendaAdd('legacy 提交')
    assert(!fs.existsSync(ledgerPath(fx.dir)), 'legacy 不应生成 SQLite 文件')
    assert(store.ledgerStatus().exists === false && store.ledgerStatus().mode === 'legacy', 'legacy 账本状态异常')
  })
}

let failure = null
try { await main() } catch (e) { failure = e }
finally { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} }
if (failure) {
  console.error('\n✗ 回归中断：' + failure.stack)
  console.error(JSON.stringify({ passed, failed: results.filter(r => !r.ok).map(r => r.name), results }, null, 2))
  process.exit(1)
}
console.log('\n全部通过：' + passed + ' 项（5 组回归）')
