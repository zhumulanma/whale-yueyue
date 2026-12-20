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
      const ts=clean(titles,3)
      text=ts.length===0?'爸爸，我醒了。':ts.length===1?'爸爸，我醒了。有件事到点了，我去做：'+ts[0]+'。':'爸爸，我醒了。有'+CN[ts.length]+'件事到点了：'+ts.join('、')+'。'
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
