# 长期状态契约

本文描述当前实现的状态边界与恢复约定，不是另一套存储格式。第一轮结构优化只分离职责，不改变既有行为。存储后端由顶层配置 `lifeStore.mode` 选择，见第 9 节；缺省仍是原来的整本 JSON。

## 1. 权威与目录隔离

- 长期状态按 `account + owner` 的指纹隔离，目录为 `~/.dsh/whale-life/<fingerprint>/`。
- `legacy` / `dual` 模式下 `checkpoint.json` 是已提交状态的权威检查点，包含身份、schema、状态摘要和完整状态；`new` 模式下它和 `state.json` 都是兼容投影，权威在同一目录的 `life-ledger.sqlite`。
- `state.json` 是兼容投影，不得覆盖权威检查点。
- 已建立检查点后，如果检查点缺失、摘要错误、身份不符或投影 revision 超前，读写必须 fail-closed；不得自动重置或退回旧投影。
- 缺少投影但检查点完整时，可以直接从检查点恢复。
- `checkpoint.json` 提交成功后，即使投影写入失败，已提交结果仍然有效；调用方可以收到错误，但重启后不得重复平台副作用。

## 2. 模块职责

| 模块 | 负责 | 不负责 |
| --- | --- | --- |
| `life-persistence.mjs` | 初始状态、原子 JSON 写入、检查点权威、投影兼容读取 | 子系统字段校验、事务业务规则 |
| `life-store.mjs` | 进程锁、事务边界、revision、提交顺序、公共 facade | 独立拥有归档算法或第二套检查点逻辑 |
| `life-ledger.mjs` | SQLite 分表的写入、读回校验、摘要与按表重写 | 业务字段校验、平台副作用 |
| `life-archive.mjs` | 热事件压缩、引用保护、冷归档、过期删除 | 推进检查点、执行网络或模型任务 |
| `cognition.mjs` | 经历序号、归纳作业、游标、候选与提交规则 | 直接写 checkpoint 文件 |
| `dynamic-memory.mjs` | 场景化召回、读取预算、使用记录与记忆生命周期 | 绕过可见性和版本检查 |
| `affect-state.mjs` / `affect-worker.js` | 心情、话题、草稿、主动表达结算 | 绕过 guarded CLI 直接发送 |

所有子系统仍在同一事务中提交；模块分离不代表可以把状态拆成多个互不一致的权威文件。

## 3. 状态所有权

| 状态 | 主要写者 | 主要读者 | 关键约束 |
| --- | --- | --- | --- |
| `events` | 受信事件入口、发送结算、调度记录 | 归纳、检索、归档 | 来源必须可核对；重复键不得重复写入 |
| `memories` | 主人审核、动态记忆提交 | 场景 reader、表达链 | 修正使用 base ID 与版本；失效记忆不得作为当前理解召回 |
| `proposals` | 模型提案、整理提案、主人审核 | 设置与管理工具 | 必须有真实来源；公开记忆不能使用私人来源 |
| `cognition.jobs` | formation worker | 调度器、状态工具 | 两阶段提交；租约、权限版本、来源摘要必须仍有效 |
| `cognition.cursor` | 归纳提交 | 后续批次与归档 | 只能随已确认消费推进，失败或缩批不得跳过未选经历 |
| `drafts` | 表达准备、编辑、定稿、结算 | 发送检查 | 策略或权限变化后旧草稿失效；坐标与正文必须一致 |
| `pending` | reserve / dispatch / settle | 发送检查、恢复工具 | 未确认写入阻塞同目标重发；只有明确回执或人工核查可解除 |
| `threads` | 评论结算与线程管理 | 回复检查 | 冷却、预算、已处理坐标和恢复许可必须保留 |
| `leases` / `agenda` | 自主活动与议程工具 | 调度器 | 过期或预算耗尽后不得继续活动 |
| `archives` | 归档模块 | 冷检索、导出、校验 | 文件摘要不符即失败；不得读取路径表以外的任意路径 |

## 4. 提交与恢复顺序

一次事务按以下顺序运行：

1. 获取跨进程锁并读取权威状态。
2. 执行兼容升级和状态准备。
3. 运行业务回调，同步并校验相关子状态。
4. 执行引用感知归档。
5. 若状态没有变化，只在需要时修复缺失或落后的投影，不增加 revision。
6. 若状态发生变化，先增加 revision 并提交权威后端，再写兼容投影：`legacy` / `dual` 先原子写 checkpoint 再尽量同步镜像；`new` 先提交 SQLite 事务，再写 `checkpoint.json` 与 `state.json`。
7. 提交完成后调用 `afterCommit`，随后由 `finally` 释放锁。回调开始执行时锁尚未释放；异步回调的剩余执行可能与锁释放交错。

恢复时不得重放网络请求。`replayCheck()` 只验证检查点与归档，不产生平台副作用。

## 5. 归档与遗忘不变量

- 活跃记忆、待审提案、未完成草稿和在途归纳作业引用的来源必须保留。
- 近期未处理经历保留有界热窗口；较早溢出可以进入冷归档。
- 已过期且不再被引用的普通事件可以真正删除，而不是无限移入归档。
- 未确认发送、线程关闭状态及仍具去重价值的近期回执不得因压缩而丢失。
- 已完成管理历史可有界转入冷存储；检索和导出必须验证归档摘要。

## 6. 版本与迁移

当前顶层状态仍为 `version: 1`，checkpoint 使用 `schema: 1`。既有升级分支继续保持原行为。

后续若改变持久化结构，应新增显式、顺序、可重复执行的迁移，而不是在业务事务中继续叠加隐式升级条件。迁移至少需要：

- 原状态备份与身份检查；
- 从上一公开版本和近期 memory 版本升级的夹具；
- 中断后的重入测试；
- 失败时不覆盖最后有效检查点；
- 明确哪些旧字段只读、何时停止兼容。

## 7. 验证边界

自动化测试覆盖状态机、故障注入和模拟宿主，不等于真实模型质量或真实平台投递验收。真实 DSH、真实模型、长期自然运行和平台回执仍需独立验证；测试中的模拟回执不得解释为实际发送成功。

## 8. 日记事件与派生视图

settings.diary 使用显式 version:1，首次需要生成任务时初始化；已有 checkpoint 不重置、不回填过期经历。公开与私人任务使用各自游标、租约、两次尝试上限及每日预算；提交仍在同一 checkpoint 事务，配置/许可变化和过期租约拒绝晚到结果。

diary 事件是叙事日记权威，数据内记录 visibility、sourceIds 与可核对 quotes；缺失 visibility 按私人处理。已提交日记归入校验过的冷归档，不按普通短期事件过期删除；任务中的来源在结束前受保护。两个 Markdown 是按身份命名空间存放的可重建视图，不反向导入状态，不覆盖旧根目录手写资料。派生失败不能撤销已提交事件；下一次后台轮次或 life diary-render 从权威事件重建，不重新请求模型。

## 9. SQLite 分表（2026-12-21）

`~/.dsh/bili-whale.config.json` 顶层 `lifeStore.mode`：`legacy | dual | new`，缺省或留空为 `legacy`，其他值直接拒绝。配置在每次读取时检查；各模式都不改业务事务的字段校验、归档和幂等规则。

| 模式 | 权威读 | 写入 | 回退/切换 |
| --- | --- | --- | --- |
| `legacy` | checkpoint | 原样，分表代码完全不碰 SQLite | 原行为 |
| `dual` | checkpoint | checkpoint 提交后，同一次提交同步 SQLite 镜像；镜像损坏或落后时读时从 checkpoint 强制重建 | 切回 `legacy` 无数据损失 |
| `new` | `life-ledger.sqlite` | 单个 SQLite 事务提交后写 checkpoint/state.json 兼容投影；SQLite 写失败不得留下已提交 revision | 可先切 `dual` 观察；回退前停旧进程并备份，切 `legacy` 后读最后写成功的 checkpoint |

分表文件按 `account + owner` 指纹与 checkpoint 同目录存放：`~/.dsh/whale-life/<fingerprint>/life-ledger.sqlite`。使用 Node 内置 `node:sqlite`，`busy_timeout=5000`、`journal_mode=WAL`、`synchronous=FULL`。`life_meta` 存 schema、身份、revision、整本状态摘要和每域摘要/行数；其余每个顶层数据域一张同名表（数组按顺序，对象按属性顺序），不把运行事件、记忆、草稿、设置揉成一张表。

- 读回后必须整本摘要相符，并经过原状态校验；摘要不符、身份不符或表损坏时 `new` 的权威读 fail-closed，不能静默退回旧投影。`dual` 发现镜像自身摘要错时只认 checkpoint 并强制重建镜像，但镜像 revision 超前或同 revision 内容摘要不同属于双读漂移，必须停机核查。
- `new` 读到 checkpoint 损坏或缺失且 SQLite 账本完整时，从 SQLite 重建兼容投影；读到旧进程只推进了 checkpoint（revision 更新）时，把该提交追平写进 SQLite 后返回。这样未重启的旧进程与已切读的 CLI 可以并存。
- 写 SQLite 时整本先做一次 JSON 往返以对齐落盘语义；同一域摘要和行数不变则跳过，其余域单事务删除重写。`force` 仅用于从可信状态修复镜像。
- 运行入口：`life ledger-status` 只读摘要；`life ledger-verify` 对比 SQLite 与当前权威状态、不一致时退出码 2；`life ledger-rebuild` 从当前权威状态强制重建分表，`life ledger-rebuild --from-checkpoint` 只能用于确认账本损坏而 checkpoint 可信的恢复场景。
- 源码改动后须同时同步 `whale-work/vendor/dsh-bili-whale` 与 `profiles/desktop/node_modules/dsh-bili-whale`。运行中的 DSH 插件进程仍用启动时加载的代码：切到 `new` 后旧进程继续写 checkpoint，由新模式读取时追平；重启 DSH 后提交直接走 SQLite 权威路径。重启后先 `ledger-verify` 再试业务功能。
- 回归：`node tools/verify/life-ledger-regression.mjs` 只用临时目录夹具，不写 live；覆盖空状态与真实快照往返、dual 建镜像/落后/篡改自愈/超前拒绝、new 首次迁移/旧进程追平/双向一致/投影损坏修复/写库失败不假提交、真实业务操作序列、未知模式拒绝、legacy 不建库。5 组 14 项必须全过。夹具通过不等于所有真实定时任务已验收，重启后的首次真实提交仍需检查。
