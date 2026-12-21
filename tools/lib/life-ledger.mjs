// life 长期状态的 SQLite 分表镜像 / 可切换权威存储。
//
// 为什么：生命状态原来整本 JSON 重写（state.json 投影 + checkpoint.json 权威）。
// 库长大以后每次小改都要序列化整本，代价随历史线性增长。这里把顶层每个域拆一张表，
// 只重写变动的域；life_meta 保存顺序、形状、身份和整本 digest，读回必须逐字节等价
// （同一份 JSON.stringify），否则拒绝使用。权威归属仍由 life-store 的 mode 决定：
// legacy = 不碰；dual = checkpoint 权威 + 写后镜像（读时双读对比）；new = SQLite 权威读。
//
// 这个模块不拥有子系统的 schema/validate，调用方负责校验重建出的 state。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
// node:sqlite 在 Node 22.5+ 提供；延迟到真正用到账本时再加载，legacy 模式不依赖它。
let DatabaseSync
function loadSqlite() {
  if (!DatabaseSync) DatabaseSync = require('node:sqlite').DatabaseSync
  return DatabaseSync
}

export const LEDGER_FILE = 'life-ledger.sqlite'
export const LEDGER_SCHEMA = 1
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const RESERVED = new Set(['life_meta'])

export const ledgerDigest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const ledgerPath = dir => path.join(dir, LEDGER_FILE)
const q = name => '"' + name + '"'
const fail = (message, code = 'LIFE_LEDGER_ERROR') => { const e = Error('life SQLite 账本：' + message); e.code = code; return e }
const domainName = key => KEY.test(key) && !RESERVED.has(key) && !key.startsWith('sqlite_')
const shapeOf = value => Array.isArray(value) ? 'array' : value !== null && typeof value === 'object' ? 'object' : 'scalar'

function setMeta(db, key, value) {
  db.prepare('INSERT INTO life_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value))
}
function unsetMeta(db, key) { db.prepare('DELETE FROM life_meta WHERE key=?').run(key) }
function readMeta(db) {
  const meta = {}
  for (const row of db.prepare('SELECT key,value FROM life_meta').all()) meta[row.key] = row.value
  return meta
}
function tableExists(db, name) {
  return !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name)
}
function openDb(file) {
  const Db = loadSqlite()
  let db
  try { db = new Db(file) } catch (e) { throw fail('无法打开 ' + file + '：' + e.message, 'LIFE_LEDGER_OPEN_FAILED') }
  try {
    db.exec('PRAGMA busy_timeout=5000')
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA synchronous=FULL')
    db.exec('CREATE TABLE IF NOT EXISTS life_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  } catch (e) { try { db.close() } catch {} ; throw fail('初始化失败：' + e.message, 'LIFE_LEDGER_INIT_FAILED') }
  return db
}

/** 用一份完整 state 覆盖账本（只在单事务内、只重写变动的域表）。 */
export function writeLifeLedger(dir, state, { account = '', owner = '', force = false } = {}) {
  if (!String(account).trim() || !String(owner).trim()) throw fail('需要明确账号和主人', 'LIFE_LEDGER_IDENTITY')
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw fail('state 无效', 'LIFE_LEDGER_INPUT')
  // 先过一遍 JSON 往返：与落盘 persist(JSON.stringify) 的语义对齐（丢弃 undefined 属性、数组空洞变 null 等）。
  try { state = JSON.parse(JSON.stringify(state)) } catch (e) { throw fail('state 无法序列化：' + e.message, 'LIFE_LEDGER_INPUT') }
  const keys = Object.keys(state)
  for (const key of keys) if (!domainName(key)) throw fail('不支持的顶层字段名 ' + key, 'LIFE_LEDGER_INPUT')
  fs.mkdirSync(dir, { recursive: true })
  const file = ledgerPath(dir)
  const db = openDb(file)
  try {
    const meta = readMeta(db)
    if (meta.account && meta.account !== account) throw fail('身份与已有账本不一致（account）', 'LIFE_LEDGER_IDENTITY')
    if (meta.owner && meta.owner !== owner) throw fail('身份与已有账本不一致（owner）', 'LIFE_LEDGER_IDENTITY')
    db.exec('BEGIN IMMEDIATE')
    try {
      const previousOrder = meta.top_order ? JSON.parse(meta.top_order) : []
      for (const old of previousOrder) {
        if (!domainName(old) || keys.includes(old)) continue
        db.exec('DROP TABLE IF EXISTS ' + q(old))
        unsetMeta(db, 'table_hash:' + old); unsetMeta(db, 'scalar:' + old)
      }
      const shapes = {}
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i], value = state[key], shape = shapeOf(value)
        shapes[key] = shape
        if (shape === 'scalar') {
          setMeta(db, 'scalar:' + key, JSON.stringify(value === undefined ? null : value))
          if (meta['table_hash:' + key] !== undefined || tableExists(db, key)) {
            db.exec('DROP TABLE IF EXISTS ' + q(key)); unsetMeta(db, 'table_hash:' + key)
          }
          continue
        }
        db.exec('CREATE TABLE IF NOT EXISTS ' + q(key) + ' (ord INTEGER PRIMARY KEY, key TEXT, payload TEXT NOT NULL)')
        const hash = ledgerDigest(value)
        const rows = shape === 'array' ? value : Object.values(value)
        const count = db.prepare('SELECT COUNT(*) AS c FROM ' + q(key)).get().c
        if (!force && meta['table_hash:' + key] === hash && count === rows.length) continue
        const del = db.prepare('DELETE FROM ' + q(key))
        const ins = db.prepare('INSERT INTO ' + q(key) + ' (ord,key,payload) VALUES(?,?,?)')
        del.run()
        if (shape === 'array') {
          for (let n = 0; n < value.length; n++) {
            const item = value[n]
            const id = item && typeof item === 'object' && typeof item.id === 'string' ? item.id : null
            ins.run(n, id, item === undefined ? 'null' : JSON.stringify(item))
          }
        } else {
          let n = 0
          for (const [k, v] of Object.entries(value)) ins.run(n++, k, v === undefined ? 'null' : JSON.stringify(v))
        }
        setMeta(db, 'table_hash:' + key, hash)
      }
      setMeta(db, 'schema', LEDGER_SCHEMA)
      setMeta(db, 'account', account)
      setMeta(db, 'owner', owner)
      setMeta(db, 'revision', state.revision)
      setMeta(db, 'digest', ledgerDigest(state))
      setMeta(db, 'top_order', JSON.stringify(keys))
      setMeta(db, 'top_shape', JSON.stringify(shapes))
      setMeta(db, 'updatedAt', Date.now())
      db.exec('COMMIT')
    } catch (e) {
      try { db.exec('ROLLBACK') } catch {}
      throw e
    }
  } finally {
    db.close()
    // 账本含私人记忆与日记，和原 JSON 一样只给当前用户读（Windows 上 chmod 仅影响只读位，失败可忽略）。
    if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600) } catch {} }
  }
}

/** 读回并按原顶层顺序/嵌套 JSON 顺序重建 state；无账本返回 null，损坏/漂移抛错。 */
export function readLifeLedger(dir, { account = '', owner = '' } = {}) {
  const file = ledgerPath(dir)
  if (!fs.existsSync(file)) return null
  const db = openDb(file)
  try {
    const meta = readMeta(db)
    if (!meta.schema) return null
    if (Number(meta.schema) !== LEDGER_SCHEMA) throw fail('schema 版本不支持：' + meta.schema, 'LIFE_LEDGER_SCHEMA')
    if (meta.account !== account || meta.owner !== owner) throw fail('身份与当前账号/主人不一致', 'LIFE_LEDGER_IDENTITY')
    if (!meta.top_order || !meta.top_shape) throw fail('缺少顺序元数据', 'LIFE_LEDGER_CORRUPT')
    const order = JSON.parse(meta.top_order), shapes = JSON.parse(meta.top_shape), state = {}
    for (const key of order) {
      if (!domainName(key)) throw fail('元数据含非法字段名 ' + key, 'LIFE_LEDGER_CORRUPT')
      const shape = shapes[key]
      if (shape === 'scalar') {
        if (meta['scalar:' + key] === undefined) throw fail('缺少标量 ' + key, 'LIFE_LEDGER_CORRUPT')
        state[key] = JSON.parse(meta['scalar:' + key]); continue
      }
      if (!tableExists(db, key)) throw fail('缺少分表 ' + key, 'LIFE_LEDGER_CORRUPT')
      const rows = db.prepare('SELECT key,payload FROM ' + q(key) + ' ORDER BY ord').all()
      if (shape === 'array') {
        state[key] = rows.map(r => JSON.parse(r.payload))
      } else {
        const obj = {}
        for (const r of rows) Object.defineProperty(obj, r.key, { value: JSON.parse(r.payload), enumerable: true, writable: true, configurable: true })
        state[key] = obj
      }
    }
    if (ledgerDigest(state) !== meta.digest) throw fail('整本 digest 校验失败（重建内容与写入时不一致）', 'LIFE_LEDGER_CORRUPT')
    return state
  } finally { db.close() }
}

/** 只读摘要：给 life ledger-status 用，不重建整本。 */
export function lifeLedgerStatus(dir, { account = '', owner = '' } = {}) {
  const file = ledgerPath(dir)
  if (!fs.existsSync(file)) return { exists: false, file }
  const db = openDb(file)
  try {
    const meta = readMeta(db)
    if (meta.account && (meta.account !== account || meta.owner !== owner)) throw fail('身份与当前账号/主人不一致', 'LIFE_LEDGER_IDENTITY')
    const tables = {}
    for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('life_meta') AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      tables[row.name] = db.prepare('SELECT COUNT(*) AS c FROM ' + q(row.name)).get().c
    }
    return {
      exists: true, file, schema: Number(meta.schema), account: meta.account, owner: meta.owner,
      revision: meta.revision === undefined ? null : Number(meta.revision), digest: meta.digest ?? null,
      pageCount: db.prepare('PRAGMA page_count').get()?.page_count ?? null,
      topOrder: meta.top_order ? JSON.parse(meta.top_order) : [], tables,
    }
  } finally { db.close() }
}

export function closeLedgerDb(db) { try { db.close() } catch {} }
