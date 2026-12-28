import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {createSessionDelivery} from './session-delivery.js'
import {assertScene} from '../tools/lib/memory-context.mjs'

const hash=parts=>crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24)
export function legacyScopeKeys(account,owner,scene,taskId){
 const privateScene=scene.startsWith('private-'),volatile=scene==='reply'
 return [...new Set([
  hash([account,owner,privateScene?'private-main':scene,privateScene?'main':taskId]),
  hash([account,owner,privateScene?'private-main':volatile?taskId:scene,privateScene?'main':volatile?taskId:'main'])
 ])]
}
// Routing metadata is trusted adapter input, never inferred from message text.
export function createScopedDelivery(options){
 const routes=new Map()
 function route(scene,taskId,role){
  assertScene(scene)
  const cfg=options.config(),account=String(cfg.self?.mid??''),owner=String(cfg.owner?.mid??'')
  if(!account||!owner)throw Error('会话需要明确账号和主人')
  role??=scene.startsWith('private-')?'private-main':'public-task'
  // 2026-12-20 四部位：新增 worker-main（手脚，固定用 config.roles.hands.sessionId 指定的会话）
  if(!['private-main','browse-main','worker-main','public-task'].includes(role)||role==='private-main'&&!scene.startsWith('private-')||role==='browse-main'&&scene!=='public-recommendation'||role==='worker-main'&&scene!=='public-recommendation'||role==='public-task'&&scene.startsWith('private-'))throw Error('会话角色与场景不一致')
  // 2026-12-21 修：耳朵（评论监听 public-task）必须是固定会话。旧路由把 requestId 算进 scope key，
  //   每来一批新评论就是一个新 key → 每批都新建会话（ee31be15 就是这么来的，486221a8 自然没再收到）。
  //   现在若 config.roles.ears.sessionId 配了，就统一走固定 key，并把该 id 的旧状态迁移过来。
  const earsFixed=role==='public-task'?String(cfg.roles?.ears?.sessionId??'').trim():''
  // Retain the verified private-main namespace; new roles use schema 2 keys.
  const key=role==='private-main'?hash([account,owner,'private-main','main'])
   :earsFixed?hash([account,owner,2,'ears-main','main','main'])
   :hash([account,owner,2,role,role==='browse-main'?'main':scene,role==='browse-main'?'main':taskId])
  const legacy=role==='browse-main'?['public-recommendation','private-recommendation'].flatMap(s=>legacyScopeKeys(account,owner,s,taskId)):legacyScopeKeys(account,owner,scene,taskId)
  const checkIdentity=()=>{const current=options.config();if(String(current.self?.mid??'')!==account||String(current.owner?.mid??'')!==owner)throw Error('排队期间账号或主人变化，停止旧任务');return current}
  const sessionFile='whale-session-'+key+'.json'
  let initialId=crypto.randomUUID()
  if(role==='worker-main'){
    const fixed=String(cfg.roles?.hands?.sessionId??'').trim()
    if(fixed){
      initialId=fixed
      // 预置状态文件：已有会话直接复用（不调用 controller.create，避免重复建会话或轮换）。
      const f=path.join(options.dshHome,sessionFile)
      try{ const s=JSON.parse(fs.readFileSync(f,'utf8')); if(!s?.id) throw Error('bad') }
      catch{ try{ fs.mkdirSync(options.dshHome,{recursive:true}); fs.writeFileSync(f,JSON.stringify({id:fixed,startedAt:Date.now(),contextGeneration:options.contextGeneration?.()??0},null,2),'utf8') }catch(e){ options.log?.('手脚会话状态预置失败：'+e.message) } }
    }
  }
  // 2026-12-21 修：大脑（private-main）必须回到主会话（config.sessionId）。
  //   旧逻辑沿用随机初始 id，第一次使用又碰上上下文代际不同 → 直接新建会话（12/21 18:20 的 57d553d0 就是这么来的）。
  if(role==='private-main'){
    const fixed=String(cfg.sessionId??'').trim()
    if(fixed){
      initialId=fixed
      const f=path.join(options.dshHome,sessionFile)
      try{ const s=JSON.parse(fs.readFileSync(f,'utf8')); if(s?.id!==fixed) throw Error('bad') }
      catch{ try{ fs.mkdirSync(options.dshHome,{recursive:true}); fs.writeFileSync(f,JSON.stringify({id:fixed,startedAt:Date.now(),contextGeneration:options.contextGeneration?.()??0},null,2),'utf8') }catch(e){ options.log?.('大脑会话状态预置失败：'+e.message) } }
    }
  }
  if(earsFixed){
    const f=path.join(options.dshHome,sessionFile)
    let ok=false
    try{ const s=JSON.parse(fs.readFileSync(f,'utf8')); ok=s?.id===earsFixed }catch{}
    if(!ok){
      // 迁移旧状态：在 dshHome 里找 id 相同的 whale-session-*.json（含 contextGeneration/hiddenStatic），复制一份
      let seed=null
      try{
        for(const n of fs.readdirSync(options.dshHome)){
          if(!/^whale-session-[a-f0-9]{24}\.json$/.test(n))continue
          try{ const s=JSON.parse(fs.readFileSync(path.join(options.dshHome,n),'utf8')); if(String(s?.id)===earsFixed){seed=s;break} }catch{}
        }
      }catch{}
      const st=seed?{...seed}:{id:earsFixed,startedAt:Date.now(),contextGeneration:options.contextGeneration?.()??0}
      try{ fs.writeFileSync(f,JSON.stringify(st,null,2),'utf8') }catch(e){ options.log?.('耳朵会话状态预置失败：'+e.message) }
    }
  }
  if(!routes.has(key))routes.set(key,createSessionDelivery({...options,sessionRole:role,scopeKey:key,config:checkIdentity,memoryContext:r=>{checkIdentity();return options.memoryContext?.(r)??''},sessionId:initialId,sessionFile,contextGeneration:()=>{checkIdentity();return options.contextGeneration?.()??options.permissionVersion?.()??0},onSession:id=>options.onSession?.(id,role)}))
  return {delivery:routes.get(key),role,legacy}
 }
 return {
  send(request,signal,flags){
   const {memoryScene,sessionRole,taskKind,memoryQuery,sourceEventIds,...hostRequest}=request
   const r=route(memoryScene,hostRequest.requestId,sessionRole)
   return r.delivery.send(hostRequest,signal,{...flags,memoryScene,sessionRole:r.role,taskKind,memoryQuery,sourceEventIds,compatibleScopeKeys:r.legacy})
  },
  async confirm(id){for(const r of routes.values())await r.confirm(id)},
 }
}
