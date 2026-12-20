// 2026-12-20 待办 v2 命令行（零依赖）。
// 用法: todos list [--all] [--json] [--assignee eyes|ears|hands|brain] [--status open|started|blocked|done|dropped]
//       todos add "<做什么>" [--goal "目的"] [--task "具体任务"] [--start "<时间>"] [--due "<时间>"] [--assignee <角色>] [--priority high|normal|low] [--source <来源>] [--by <谁记的>]
//       todos edit <id> [--goal|--task|--start|--due|--assignee|--priority|--status|--note|--by ...]
//       todos claim <id> --by <角色> | todos block <id> --reason "..."
//       todos done <id> [--by <角色>] | todos reopen <id> | todos clear
import { listTodos, addTodo, updateTodo, blockTodo, finishTodo, clearDone, formatTodos } from '../lib/todos.mjs'

const argv = process.argv.slice(2)
const cmd = argv[0] ?? 'list'
const opt = {}
const pos = []
for (let i = 1; i < argv.length; i += 1) {
  const a = argv[i]
  if (a.startsWith('--')) {
    const k = a.slice(2)
    const n = argv[i + 1]
    if (n !== undefined && !n.startsWith('--')) { opt[k] = n; i += 1 } else opt[k] = true
  } else pos.push(a)
}
const str = k => (typeof opt[k] === 'string' ? opt[k] : null)
try {
  if (cmd === 'list') {
    const items = listTodos({ includeDone: opt.all === true, assignee: str('assignee'), status: str('status') })
    if (opt.json === true) console.log(JSON.stringify(items, null, 2))
    else { console.log('待办 ' + items.length + ' 条'); console.log(formatTodos(items)) }
  } else if (cmd === 'add') {
    const item = addTodo(pos.join(' '), {
      goal: str('goal') ?? '', task: str('task') ?? '', startAt: str('start'), due: str('due'),
      assignee: str('assignee') ?? 'eyes', priority: str('priority') ?? 'normal',
      source: str('source') ?? 'manual', createdBy: str('by') ?? null,
    })
    console.log('已加 ' + item.id + ' ' + item.text + '（' + item.assignee + (item.due ? '，' + item.due : '') + '）')
  } else if (cmd === 'edit') {
    const patch = {}
    for (const k of ['goal', 'task', 'due', 'assignee', 'priority', 'status', 'note', 'by', 'text']) if (opt[k] !== undefined) patch[k] = opt[k]
    if (opt.start !== undefined) patch.startAt = opt.start
    if (opt.reason !== undefined) { patch.status = patch.status ?? 'blocked'; patch.blockedReason = opt.reason; patch.note = opt.reason }
    if (opt.done === true) patch.status = 'done'
    const it = updateTodo(pos[0], patch)
    console.log('已改 ' + it.id + ' [' + it.status + '] ' + it.assignee + ' ' + it.text)
  } else if (cmd === 'claim' || cmd === 'assign') {
    const it = updateTodo(pos[0], { status: cmd === 'claim' ? 'started' : (opt.status ?? undefined), assignee: opt.assignee ?? str('by') ?? undefined, by: str('by') ?? undefined })
    console.log('已改 ' + it.id + ' [' + it.status + '] ' + it.assignee + ' ' + it.text)
  } else if (cmd === 'block') {
    const it = blockTodo(pos[0], str('reason') ?? (pos.slice(1).join(' ') || ''))
    console.log('已阻塞 ' + it.id + ' ' + it.text + '：' + (it.blockedReason || ''))
  } else if (cmd === 'done') {
    const patch = opt.by ? { by: opt.by } : undefined
    if (patch) updateTodo(pos[0], patch)
    const it = finishTodo(pos[0], true)
    console.log('已完成 ' + it.id + ' ' + it.text)
  } else if (cmd === 'reopen') {
    const it = finishTodo(pos[0], false)
    console.log('已重开 ' + it.id + ' ' + it.text)
  } else if (cmd === 'clear') {
    console.log('清掉已完成，剩 ' + clearDone() + ' 条')
  } else {
    console.error('用法: todos list [--all] [--json] [--assignee <角色>] [--status <状态>] | todos add "<做什么>" [--goal .. --task .. --start .. --due .. --assignee .. --priority ..] | todos edit <id> [--status .. --assignee ..] | todos claim <id> --by <角色> | todos block <id> --reason ".." | todos done <id> [--by <角色>] | todos reopen <id> | todos clear')
    process.exit(2)
  }
} catch (e) {
  console.error(e.message)
  process.exit(1)
}
