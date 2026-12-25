// 2026-12-20 四部位规范 v2：会话里唯一「让人看见」的短句，以及硬守卫。
// 所有内部细节（坐标/命令/流程/额度/记忆…）一律走隐藏上下文，不进这里。
const FORBIDDEN = [
  [/BV[0-9A-Za-z]{10}/, 'BV号'],
  [/\b(?:mid|oid|rpid|root|parent|bvid|sessionId|scopeKey|requestId|envText)\b/i, '字段名/ID'],
  [/\d{4,}/, '长数字串'],
  [/\bnode\s+|\bbili\.mjs\b|--[a-z][a-z-]+/i, '命令'],
  [/todos\s|deliver|systemPrompt|api\.|https?:\/\//i, '内部工具/地址'],
  [/流程|步骤|策略|规范|坐标|路由|配额|额度|游标|投递|窗口|生物钟|记忆场景|状态机/, '内部机制词'],
]

export function assertVisible(text){
  const s=String(text??'')
  const hits=[]
  for(const [re,label] of FORBIDDEN){ const m=s.match(re); if(m) hits.push(label+':'+m[0]) }
  if(s.length>160) hits.push('太长')
  if(s.split('\n').filter(Boolean).length>3) hits.push('行数过多')
  return {ok:hits.length===0,violations:hits}
}

const CN=['零','一','两','三']

// 待办标题后缀常带进度、日期、来源等内部注记。会话里只留任务名；
// 隐藏上下文仍用原始标题，不经过这里。
const NOTE_HINT = /(?:^注|备注|附注|(?:目标|任务|证据|验收|来源|进度|状态|补充|说明)\s*[:：]|答应|交代|叮嘱|约定|承诺|评论里|评论区|留言|私信|保护暂停|浏览轮|本轮|上一轮|下一轮|第[一二三四五六七八九十\d]+轮|没做成|未做成|已完成|未完成|进行中|处理中|待验证|待处理|待放行|过半|一半|未开始|完成度|已(?:写|修|改|装|完成|处理|做|确认|提交|推送|上传|读|看|审)|(?:WIP|TODO|pending|done)\b|\d+\s*%|(?:^|[\s，,；;])(?:现|当前|已有|剩余|预算|共)\s*[\d,]+|^(?:等|候).{0,10}(?:放行|通知|审批|批准|回复|完成|确认|处理))/i
const NOTE_DATE = /(?:\d{1,2}\s*[\/月]\s*\d{1,2}|\d{4}\s*[-年]\s*\d{1,2}(?:\s*[-月]\s*\d{1,2})?|\b\d{1,2}:\d{2}\b)/
const NOTE_FIELD = /^\s*(?:rpcId|sessionId|requestId|scopeKey|taskId)\b/i
const CLI_NOTE = /(?:^|[\s（(])--[a-z][a-z0-9-]*\b|\bnode(?:\.exe)?\s+|\bbili\.mjs\b|\btodos\s+/i

function isInternalNote(text){
  return NOTE_DATE.test(text) || NOTE_HINT.test(text) || NOTE_FIELD.test(text) || CLI_NOTE.test(text)
}

function stripNoteBrackets(s){
  let out='', i=0
  while(i<s.length){
    const open=s[i]
    if(open!=='（' && open!=='('){ out+=open; i++; continue }
    const close=open==='（'?'）':')'
    let depth=0, j=i
    for(;j<s.length;j++){
      if(s[j]===open) depth++
      else if(s[j]===close && --depth===0){ j++; break }
    }
    if(depth!==0){ out+=s.slice(i); break } // 没闭合的括号照原样保留，不吞任务名
    const inner=s.slice(i+1,j-1)
    if(!isInternalNote(inner)) out+=open+stripNoteBrackets(inner)+close
    i=j
  }
  return out
}

// 命令行片段只属于隐藏上下文：可见任务名里去掉参数和命令措辞，真实注记不露出来。
const CLI_FLAG = /(^|[\s（(【\[，,、；;:：])--[A-Za-z][A-Za-z0-9-]*(?:=(?:"[^"]*"|'[^']*'|[^\s，,。；;：:、）)】\]]+))?(?:[ \t]+(?:"[^"]*"|'[^']*'|[A-Za-z0-9_][A-Za-z0-9_./:@%+~-]*))?/g
function stripCliWording(s){
  let changed=false
  let out=s.replace(CLI_FLAG,(m,lead)=>{ changed=true; return lead||'' })
  if(/\bnode(?:\.exe)?\s+|\bbili\.mjs\b|\btodos\s+/i.test(out)){
    changed=true
    out=out
      .replace(/\bnode(?:\.exe)?\s+/gi,'')
      .replace(/(?:[^\s，,。；;：:、）)]*[\\/])?bili\.mjs\b/gi,'')
      .replace(/\btodos\s+/gi,'')
  }
  if(changed) out=out.replace(/命令行?|指令/g,'')
  return out
}

/** 待办标题的可见短名：只读字符串，去掉括号里的内部注记，不改待办本身。 */
export function visibleTodoTitle(value){
  const raw=String(value??'').replace(/`+/g,' ').replace(/\s+/g,' ').trim()
  return stripCliWording(stripNoteBrackets(raw))
    .replace(/\s+/g,' ')
    .replace(/（\s*）|\(\s*\)/g,'')
    .replace(/\s+([，,。；;、）)])/g,'$1')
    .replace(/^[\s，,;；、:：]+|[\s，,;；、:：]+$/g,'')
    .trim()
}

function clipVisible(s,max){
  if(s.length<=max) return s
  if(max<=1) return '…'.slice(0,max)
  let head=''
  for(const ch of Array.from(s)){
    if(head.length+ch.length>max-1) break
    head+=ch
  }
  return head.replace(/[\s，,;；、:：]+$/,'')+'…'
}

// 先保留短标题，剩下的长度均分给仍超长的标题；每条都留一截，不整条丢掉。
function fitTodoTitles(titles,available){
  const out=titles.slice()
  const pending=new Set(out.map((_,i)=>i))
  let left=available
  while(pending.size){
    const share=Math.floor(left/pending.size)
    const fits=[...pending].filter(i=>out[i].length<=share)
    if(!fits.length) break
    for(const i of fits){ left-=out[i].length; pending.delete(i) }
  }
  if(!pending.size || left<=0) return out
  const base=Math.floor(left/pending.size)
  let extra=left-base*pending.size
  for(const i of pending){
    const cap=base+(extra>0?1:0)
    if(extra>0) extra--
    out[i]=clipVisible(out[i],Math.max(1,cap))
  }
  return out
}

export function visibleWake(trigger,{names=[],titles=[]}={}){
  const clean=(a,n)=>(Array.isArray(a)?a:[]).map(x=>String(x??'').trim()).filter(Boolean).slice(0,n)
  let text
  switch(trigger){
    case 'ears-mention': {
      const ns=clean(names,3)
      text='爸爸，有人找我。\n找的人：'+(ns.length?ns.join('、'):'不认识的人')+'。'
      break
    }
    case 'eyes-night': text='爸爸，我醒了。这一轮想自己找点东西看。'; break
    case 'eyes-skip': text='爸爸，我醒了。今晚就不看片了，想早点歇着。'; break
    case 'eyes-activity': text='爸爸，我醒了。还有一点时间，想再坐一会儿。'; break
    case 'eyes-paused': text='爸爸，我醒了。今天先不出门，在屋里把东西理一理。'; break
    case 'todo': {
      const ts=clean((Array.isArray(titles)?titles:[]).map(visibleTodoTitle),3)
      if(ts.length===0) text='爸爸，我醒了。'
      else {
        const head=ts.length===1?'爸爸，我醒了。有件事到点了，我去做：':'爸爸，我醒了。有'+CN[ts.length]+'件事到点了：'
        const fitted=fitTodoTitles(ts,160-head.length-(ts.length-1)-1)
        text=head+fitted.join('、')+'。'
      }
      break
    }
    case 'brain-inspect': text='爸爸，我醒了。今天先把大家的事过一遍。'; break
    case 'brain-review': text='爸爸，我醒了。今晚把这一周的事盘一盘。'; break
    default: text='爸爸，我醒了。'
  }
  const check=assertVisible(text)
  if(!check.ok) return '爸爸，我醒了。'
  return text
}
