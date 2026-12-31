# 桌面端工程结构与迭代指南

## 当前状态（2026-11-15）

- **引擎**：Claude Code、Codex CLI、Antigravity CLI（`agy`，2026-11-07 加入）三种，任一种都可以担任领导或执行者。
- **门禁**：`npm run test:all` 是完整门禁。其中的 PTY / CLI 链路全部由项目内假 agent 驱动。
- **真实 CLI**：不在门禁内。最近的真实窗口验收记录是 2026-11-06（Claude / Codex）和 2026-11-07（agy，见 [antigravity-cli.md](antigravity-cli.md)）；改动启动路径、引擎适配或模式逻辑后需要重新跑（见“验证与持续集成”）。
- **持续集成**：`.github/workflows/desktop.yml` 已在 GitHub 上运行，2026-12-27 首次全部通过（Windows，Node.js 22 / 24）。
- **没有实现或没有验收**：app 进程被强杀、注销或关机后旧 CLI 的自动确认与恢复；签名和自动更新（`npm run package:installer` 把安装包和 zip 生成到 `desktop/dist`，不签名、不上传；开启智能应用控制的电脑会拦截安装包生成，只能加 `-- --zip` 生成 zip）；真实的登录过期和额度用尽（只有假 agent 覆盖）。
- **页面结构**：`renderer/app.js` 已拆成 17 个文件，`app.js` 只剩启动、终端、设置页开关和事件接线（约 400 行）；拆分方式见“模块职责”里的页面一行。

本文件只写现在成立的结构、合同和做法。

桌面端保留真实 Claude Code / Codex / Antigravity 终端，将运行策略、引擎通信、验收和存储分开。修改某个环节时，可以先验证它自己的合同，再验证完整协作链路。

## 模块职责

```mermaid
flowchart LR
  UI[Renderer 组件] --> Bridge[preload / IPC]
  Bridge --> Config[run-config 输入规范化]
  Config --> Manager[TerminalManager 会话与资源所有权]
  Manager --> Loop[Conductor 调度与证据]
  Loop --> Session[AgentSession 统一生命周期]
  Session --> Codex[Codex app-server / 原生 TUI]
  Session --> Claude[Claude PTY / 生命周期 hooks]
  Loop --> Verify[verification 多项验收]
  Loop --> Store[run-store 日志与检查点]
  Loop --> Git[gitops 快照 / 提交 / 撤销]
  Store --> History[history 回放与查询]
  History --> Diagnostics[diagnostics 统计与资源诊断]
```

| 模块 | 职责与边界 |
|---|---|
| `desktop/src/run-config.js` | 主进程运行参数入口；校验目标、验收、预算和有限数值，明确秒 / 毫秒单位。拒绝无效输入后才启动终端。 |
| `desktop/src/terminal-manager.js` | 一段对话的终端与运行生命周期；共享 Claims 防止两个运行同时写同一工作目录。 |
| `desktop/src/claims.js` | workspace realpath 规范化与祖先/子目录区域互斥；thread/run key 仍是精确 ID Claim。 |
| `desktop/src/hook-snapshot.js` | Claude guard/event hook 的显式依赖检查、会话级快照、manifest 和 SHA-256 校验。 |
| `desktop/src/conductor.js` | 决定下一步、收集证据和检查角色边界；调用引擎、验收、Git、存储模块。 |
| `desktop/src/pty-session.js` | 两家引擎共同的提交、取消、超时、原生提问和活动状态合同。 |
| `desktop/src/codex-rpc.js` | 与真实 Codex TUI 共用线程的认证 app-server 客户端；关联精确 turn ID。 |
| `desktop/src/watchers.js` | Claude hooks / transcript 和旧版 Codex rollout 的生命周期适配。 |
| `desktop/src/verification.js` | 命名检查、顺序执行、每项超时、取消、汇总与失败证据；可注入执行器独立测试。 |
| `desktop/src/run-store.js` | 检查点版本、原子替换、有效备份、日志尾部修复、单调事件序号。 |
| `desktop/src/evidence-archive.js` | Run 内应用可见文本的 SHA-256 内容寻址归档、来源索引、完整性读取与版本指纹。 |
| `desktop/src/lessons.js` / `context-builder.js` | runsDir 中版本化、来源可核验的有限经验观察；只把启用且仍有效的项目内事实作为不可信 lead 参考资料。 |
| `desktop/src/diagnostics.js` | 资源信息与最近运行统计；显式选择可导出字段，不读取终端正文或环境变量。 |
| `desktop/src/renderer/verification-settings.js` / `diagnostics-panel.js` | 独立界面组件；通过有限 API 与主进程交互。 |
| `desktop/src/shared/modes.js` | 自动化程度（日常 / 标准 / 探索）的预设与提问预算，主进程和界面共用。 |
| `desktop/src/explore.js` | 探索模式的台账与防打转判断（重复假设、没学到东西）；纯函数，单元测试覆盖。 |
| `desktop/src/scope.js` | 可改动范围：规范化你选的文件夹、判断一个文件在不在范围里；护栏和 conductor 共用。 |
| `desktop/src/workspace-files.js` | 输入框 `@` 与文件夹列表的只读文件索引（git 跟踪 + 未忽略文件，或有限遍历）；项目自带检查的识别（`suggestChecks`，没填验收命令时列给领导挑）。 |
| `desktop/scripts/guard-replay.js` | 把运行日志里护栏拦下的每条命令（完整命令取自 Claude 会话记录）用现在的护栏重放：还有哪些会被拦。改护栏前后各跑一次。 |
| `desktop/scripts/run-forensics.js` | 从 `log.jsonl` 还原一次或最近多次运行：时间分布、超时、空报告、护栏误拦、丢失的插话。 |
| `desktop/src/engines.js` | 三种引擎的启动参数、能力探测、hooks 与权限设置；`hooks/agy-hook.js` 是 agy 的唯一 hook 脚本。agy 的实测事实与适配依据见 [antigravity-cli.md](antigravity-cli.md)。 |
| `desktop/src/runs-location.js` | 运行记录放在哪里：`ORCH_RUNS_DIR` 优先；从源码启动用仓库下的 `runs/`；打包运行用 `<userData>/runs`，不写进安装目录。 |
| `desktop/scripts/ipc-contract.js` | 静态核对主进程处理函数、preload 调用、事件通道和页面对 `orch.xxx()` 的调用；由 `npm run check` 运行。preload 在沙箱里不能加载共享文件，所以三边仍是手写，靠这项核对保持一致。 |
| `desktop/src/renderer/*.js`（页面） | 页面脚本都是普通 `<script>`，按 `index.html` 里的顺序加载，`app.js` 最后。无状态的部分各自挂在 `window` 上：`dom.js`（`$`、`el`）、`dialogs.js`（确认框、提示条）、`wording.js`（固定文案与数字格式）、`settings-data.js`（设置页的数据表）。原来 `app.js` 里互相读写同一批变量的部分（交付报告、协作日志、需求台账、草稿、角色选择、弹出菜单、窗口内对话、布局、运行状态、打开对话、对话列表、成本拆分）各在一个文件里，共用的东西放在一个对象 `O`（`window.OrchApp`）上：两边都用到的变量是 `O.名字` 的属性，读写看到同一个值；两边都调用的函数由定义它的文件登记到 `O`。每个文件原来在加载时要做的事放在 `O.init…()` 里，由 `app.js` 在原来的位置调用，所以页面启动的先后顺序没有变。新增或移动跨文件的名字时，ESLint 的“未定义名字”检查会拦住忘了经 `O` 访问的地方；经 `O` 调用却没人登记的函数只会在运行到时报错，UI 测试覆盖那条路径才能发现。 |

Python 无终端版本是独立实现。本文件中的状态 v2、验收列表和诊断功能属于桌面端。

## 必须保持的行为

1. 一次提交只有一个明确的完成或失败结果。Codex 只接收当前根线程和当前 turn 的回执；历史、子代理和其他窗口的事件不能结束当前任务。
2. 发送是否成功仍不确定时，停止并报告传输错误。不要自动重发可能已经开始执行的任务。
3. 上下文压缩是原生运行阶段；原生提问等待用户回答。等待用户的时间不消耗任务超时。
4. 领导只读、执行者受工作目录边界约束。增加引擎能力时必须同时保留沙箱、hooks 和实际边界核验。
5. app 执行用户配置的验收，app 提交改动，领导给出审查与逐项证据。智能体声称“通过”不能替代程序验收结果。
6. 检查点或事件日志保存失败后，后续派发与提交在持久化检查点处停止。已经运行中的智能体不会因一条日志写失败而自动重发；结束时报告能读取到的提交与未提交文件。
7. 不把账户错误、传输错误或存储错误计入“执行者连续失败”，也不通过降低边界权限来掩盖故障。

## 多项验收

兼容原有 `verify` 字符串，另可传入 `verifyChecks`：

```json
{
  "verify": "npm run check",
  "verifyTimeoutSec": 300,
  "verifyChecks": [
    { "name": "单元测试", "command": "npm run test:unit", "timeoutMs": 120000 },
    { "name": "集成测试", "command": "npm run test:integration", "timeoutMs": 1800000 }
  ]
}
```

包含主命令在内最多 12 项，每项都是必需检查。未设置 `timeoutMs` 的检查使用 `verifyTimeoutSec`，默认 300 秒；它是每项超时，不是整个列表的总超时。主进程保存与恢复时统一使用毫秒。各项顺序执行；普通失败或超时后继续收集剩余检查结果，用户停止则取消当前进程树并跳过后续检查。不会自动重试命令。

最终结果要求全部检查通过。失败检查的证据优先进入给领导的摘要；每项有名称、退出码、状态、实际超时配置和耗时。完整输出保存在原有 `verify-XX-phase.txt` 附件中，交付报告列出最后一轮的各项结果。隐藏验收命令时，运行事件和给智能体的消息不包含命令文本；命令自身打印的输出仍作为验收证据显示。

验收命令由用户配置，在主进程权限下运行。它可能修改工作目录；原有 `treeClean`、`touched` 与交付版本一致性检查继续适用。

## 完整运行证据（B01）

`desktop/src/evidence-archive.js` 为 Run 的应用可见文本建立独立、内容寻址的证据目录：`runs/<run-id>/evidence/sha256/<sha256>.utf8` 保存正文，`evidence/index.json` 保持 `orchestra-evidence-v1` 容器格式，新增来源记录使用 `version: 2`，记录稳定逻辑 ID、sourceId、来源事件、角色、marker、时间、UTF-8 字节数和关联引用。`sourceId` 是 Run canonical root 与逻辑 ID 的 SHA-256；同一逻辑输入重试会命中同一来源 ID，同内容的两次用户输入因逻辑 ID 不同仍是两个来源。关联采用 `{sourceId, ref}`，归档时确认来源已在索引且正文可校验，读取端可用 `readSource(sourceId)` 解引用。旧 v1 来源仍可按原 ref 读取。SHA-256 同时构成对象名和完整性校验。写正文时使用同目录唯一临时文件、fsync 和排他硬链接，确保重试不覆盖已存在对象；索引通过临时文件原子替换。

`message_sent` 仍保留兼容的文本节选，并增加 `evidence` 引用；完整正文和索引先持久化，随后才向事件日志追加引用。旧日志不带引用时读取状态为 `legacy_missing`；引用目标丢失为 `missing`；长度或哈希不符为 `corrupt`。绝对路径、路径穿越、符号链接和超出 64 MiB 的正文被拒绝；`runsDir` 的合法 junction/路径别名在初始化时 canonicalize 后作为边界。事件追加失败时正文可成为无事件引用的孤儿，不会被确认成悬空引用。正文归档失败会保存 `evidenceError`，暂停后续派发和提交；用户插话保留在 state 队列。audit 监听回调将持久化故障转成可控取消，不向 EventEmitter 调用方抛出。已返回但未成功归档的公开回复记入 `evidenceGaps`；恢复时将控制交给 lead 核对，不自动重派该 turn。其他附件恢复成功不会清除该缺口。错误通知只尝试普通事件日志一次，不递归归档错误本身。

覆盖范围限于 app 已收到的目标/插话/答案、提交给 `AgentSession.submit()` 的完整正文、其公开 `text` 回复、已记录的 guard 拒绝和 worker trail 工具观测。公开回复仅能覆盖 API 返回的 `text` 字段；没有从 CLI API 提供的流式补充、私有推理或其他屏幕内容不宣称完整。不会归档 PTY 原始字节、CLI 私有推理、用户目录历史、环境变量或认证信息。指纹是版本化 JSON 正文，包含 app 版本、Node/Electron/platform、运行角色可见的引擎能力、协议/适配器/hooks/skill 源文件当前哈希；Claude 角色另记录 launch 实际使用的快照 manifest 和各 hook 内容哈希。不会启动 CLI 探测版本，取不到的版本或能力记为 unavailable。每次恢复以显式序号追加新指纹，保留原有记录。源码当前哈希与已启动会话快照哈希是不同字段，前者变化不改写后者。B01/B02 的纯单元与静态检查不构成真实 CLI/Electron 打包验收。

## Claude 会话 hooks 固定（B02）

`TerminalManager.openTerminals()` 在 session 管理目录生成一份共用 hook snapshot。快照包含 `guard.js`、`event-hook.js`、依赖清单和哈希 manifest；当前 hook 只依赖 Node 内置模块。`hook-snapshot.js` 检查静态 `require()`，Node 内置模块可用，未登记的本地模块或外部包会拒绝快照，避免源码新增依赖时仍静默启动。构建 Claude settings 时，`engines.buildLaunch()` 再校验 manifest 与正文哈希，hook 命令只使用快照文件。重复使用已经打开的 AgentSession 时沿用原 launch 和快照；切换对话而重开终端时创建新快照、读取当前源码。Conductor 指纹同时记录源码当前 hash 与 session launch 的实际快照 hash。

快照目录必须位于可写 workspace 外；启动代码会检查 workspace 是否包含快照路径，guard config 也携带 `protectedPaths` 以拒绝直接写入、删除或覆盖快照的文件工具及可识别 shell 写入。该保护是 app 路径检查与文本 guard，不是 OS ACL、独立评估器或防御同一用户权限下的恶意进程。快照损坏、丢失或依赖清单不符时 Claude 启动失败，不回退到 `desktop/src/hooks` 可变源码。真实 Claude 生命周期/打包 Electron 验收仍待完成。

## 工作区真实路径 Claims（B03）

`folderKey()` 对存在目录调用 `fs.realpathSync.native()`，再按平台归一化大小写、根和分隔符；不存在的单元 fixture 路径采用词法 fallback，而 `TerminalManager.checkWorkspace()` 对实际启动目录要求 realpath 成功。`Claims.claim()` / `holder()` 仅对 `ws:` key 做祖先和子目录重叠比较；边界按路径分隔符计算，所以 `foo` 与 `foobar` 独立。thread/run key 不改变精确字符串语义。Manager 保存 claim 时实际的 canonical key，释放不重新解析原始别名；workspaceStatus 和 undoRun 通过同一重叠查询判断冲突。同一 owner 精确重入不丢锁，切换 workspace key 时先成功申请再释放旧 key。

不同 worktree 的工作目录仍是不同 claim，即使 `.git` 指向同一个 common dir；并行时可能争用 Git 元数据的短时 Git 操作锁仍未实现，属于后续并行集成工作。路径 Claim 只确保当前应用主进程中的 workspace 占用，不是 OS 级隔离。

## 历史搜索与旧线程（B04）

`history.listRuns()` 仍默认返回最新 30 条，标题仍是目标首行前 80 字符。`history.listThreads()` 不再默认只检查最新 5000 个 Run；分页先对全部可读有效记录按 thread 分组。为兼容现有调用，显式传入 `maxRuns` 时仍限制候选 Run 数。IPC 的 `threads:list` 可接收 `workspace` 或 `project`，主进程规范到 canonical path 后精确比较，不会把 `project-extra` 当作 `project`。

`threadDigest()` 从目标线程最近 6 个 Run 生成最多 7000 字符摘要；无报告时使用完整原始目标。`threadAgents()`、`threadCosts()`、`threadUsage()` 先定位该线程所有 Run；成本与 usage 的 `except` 仍排除当前 Run。它们都不受其他线程数量影响。

新增 `history-index.js` 作为进程内、按文件版本失效的可重建正文索引。它检查 log、state、report.json、report.md、evidence index 及相关附件的 size/mtime/ctime/file identity；变化后只重建受影响 Run，删除 Run 时丢弃其缓存。缓存不写入磁盘、不改变旧 Run 格式，应用重启后重新构建，因此没有数据迁移或需要回滚的持久索引。普通无查询列表沿用边缘读取；正文只在搜索或构造摘要需要时读取。列表/搜索仍要 O(N) 枚举与元数据校验；5001 个旧 fixture 上精确搜索冷查询 2600.9 ms、热查询 1629.1 ms。热缓存不重读正文，但不是数据库索引，也不消除大历史目录的 O(N) 成本。

搜索范围只含完整 run goal、应用记录的 user_note/person_answered、交付报告公开字段与 Markdown，以及经 EvidenceArchive 校验的应用可见附件 kind（goal、user_note、answer、public_reply、visible_tool_observations、worker_report）。未归档的旧消息只搜索日志原有内容；不会伪造已丢失正文。丢失或损坏附件不会进入索引或命中结果。不会搜索完整 `message_sent` agent prompt、隐藏验收正文、私有推理、凭据或用户 CLI 历史。线程搜索支持普通子串，英文字母大小写不敏感，中文短词、错误码和路径可直接匹配。

`fullGoal()` 的完整目标缓存使用 LRU，最多 20,000 项且正文总量不超过 32 MiB；按 `log.jsonl` 的 size/mtime/ctime/file identity 失效，删除 Run 时清理。搜索正文索引仍有独立的 128 MiB 限额。缓存均只在当前进程，重启后重建。

## 经验候选闭环（B05）

`desktop/src/lessons.js` 将记录写入 `runsDir/lessons/v1/<sha256-id>.json`，复用 `run-store.atomicWrite()`，不更改现有 Run event/state 格式。当前只产生一类经验：某个清洁工作树上的命名验收检查失败，后续同一 canonical workspace、同一个检查 id/name 且定义指纹一致的必需检查，在干净 `accepted` 交付 commit 上通过。新 `verify_result` 的每项检查保存 `checkDefinitionHash`：SHA-256(`{version:1, command:<精确 trim 后实际命令>, timeoutMs:<有效超时>}`)，不把隐藏命令明文放进检查事件/结果。记录绑定失败及通过事件序号/哈希、定义指纹、完整必需检查集合、输出附件哈希、报告中的 runId/verdict/commit/检查结果，并记录验证解释、反例边界、版本、时间和失效条件。模型意见、普通插话和用户纠正不会直接变成长效记录；成功任务没有额外反思调用。

验证代码从 `log.jsonl`、`run_finished` 和磁盘 `report.json` 重读事实；调用者只能给 lesson id 和 run id，不能提交 `passed: true` 或路径。验证要求源失败记录有完整定义指纹、源失败时的所有已执行检查均在最终通过中以相同 id/name/指纹通过、日志最后一次 `on_done` 事件与 `report.verify.last` 和 `report.verify.runs` 最后一项一致，以及 accepted、干净提交和无 evidence gap。缺报告、旧格式无指纹、命令/超时变化、删除必需项、较早成功但最终失败、报告不一致、`reviewed` / `accepted_unclean`、未提交改动、无效目标 commit、检查失败、证据缺口、事件/附件丢失或篡改均拒绝验证或使记录失效。`policyVersion` 已升至 2；旧 `policyVersion:1` 的 active 项在读取时退回 candidate，保留来源供查看，但不再注入。验证只说明限定检查的先后结果，不证明根因或更广泛主张，也不构成稳定独立评估器或 OS 强隔离。Lesson status 为 `candidate → validated → active → revoked`，验证不会自动启用；renderer 设置中的按钮提供来源查看、关联 Run、启用与撤回。来源仍有效的 revoked 项可由用户再次明确启用。

定向覆盖在 `desktop/test/lessons.test.js` 并登记在 `scripts/test.js` unit 集：幂等失败候选、旧日志缺指纹、命令/超时变化、原必需检查删除、最终 on_done 失败、报告不一致、跨项目、显式激活/撤回、中文相关性与限额、source 事件篡改/删除后关闭注入、fake-session 闭环、只读 B01 正文与存储降级。`verification.test.js` 覆盖定义指纹及隐藏命令不泄漏。UI harness 已增加选择第二条验证运行、传递 runId、验证/启用/撤回后的刷新、分页来源及 Promise 错误展示场景；verify-07-after_executor.txt 已记录该经验 UI 与真实 preload/IPC 场景通过；本轮退出门闩改动没有重新运行 Electron。

## 存储格式与恢复

每次运行仍是 `runs/<run-id>/`，没有引入数据库依赖。

- `state.json`：当前检查点，格式 v2。读取 v1 时添加新字段并保留旧字段；不会在读取时改写磁盘。
- `state.json.bak`：上一个有效检查点。最新状态解析失败时才回退；有效但版本高于当前 app 的状态会拒绝读取，不回退到旧版本。
- `log.jsonl`：事件格式仍为 v1；seq 在续跑、重新打开与放弃运行后保持递增。重新追加前只修复尾部不完整 JSON；完整但缺少换行的最后一条会保留。
- `report.json` / `report.md`：通过同目录临时文件与原子替换写入，减少读取到半份报告的机会。

保存检查点前先同步日志；临时文件写入并 fsync 后再替换。替换失败时保留原文件，不通过删除旧状态来绕过 Windows 文件占用错误。主状态损坏时不会把损坏内容覆盖到有效备份。备份恢复后仍检查 Git 历史归属，向界面和领导说明可能缺少最近一步的状态。

日志中的持久化 `run_finished` 回执会阻止旧检查点被误判成“可以重放的中断任务”。备份不能保证找回最后一步的全部会计数据、留言或操作记录；恢复流程会要求领导核对当前工作区。它也不替代文件系统备份。

事件新增字段采用兼容扩展；状态含义发生破坏性变化时提升 STATE_VERSION 并添加迁移与恢复测试。不要在历史读取器和 UI 中各自实现迁移。

## 诊断与优化依据

设置中的“运行诊断”读取当前 CPU 数、内存、应用进程占用、事件循环延迟 P95、活动终端阶段，以及最近 100 次可列出运行的统计。主进程只在打开设置或点击刷新时聚合历史，避免不断扫描磁盘。

新记录保存每个角色的调用数、原生完成 / 失败次数、调用耗时和上下文压缩次数，以及每项验收耗时。旧记录缺少指标时不推算；诊断面板明确标注抽样与历史缺失。旧版或无终端记录没有检查点时计入 unavailable，不误报为状态损坏。平均调用耗时包含原生提问等待和压缩时间，可以衡量端到端等待，不等同于模型计算时间。

诊断 JSON 只包含版本、资源、枚举状态、计数和建议。它不复制任务正文、工作目录路径、代码、验证输出、终端内容、认证信息或环境变量。应用本地 app.log 不属于诊断导出。

先按失败类型判断：传输故障看适配器回执；压缩时间看上下文体积；内存不足看可用内存和同时打开的终端数；验收失败看具体检查。资源建议来自当前观测，不自动换模型、改超时、提升权限或改虚拟机配置。

## 验证与持续集成

需要 Node.js 22.12+、Python 和 Git；当前本地验证使用 Node.js 24。首次安装使用 `cd desktop` 后 `npm ci`，按锁文件安装固定版本依赖。

```powershell
npm run check             # JS 语法、manifest / lock 一致性、仓库卫生、IPC 通道一致性、ESLint 查错规则
npm run test:unit         # 存储、验收、诊断、preload 合同、进度与历史等快速检查
npm run test:integration  # 真实 PTY / Git / 假智能体的完整生命周期
npm run test:ui           # 真实 Electron 页面，含恢复、草稿与原生回答场景
npm run smoke             # 真实 preload / IPC / 管理器 / PTY 的整条桌面链路
npm run test:all          # 以上完整门禁
```

新 `test/*.test.js` 文件默认进入集成测试和全量测试，避免新增文件未被测试入口发现。确认无需完整 PTY 链路的测试可加入 scripts/test.js 的快速列表。`integration` 和 `all` 默认按当前可用 CPU 数启动独立测试文件，最多 4 个并行；先排耗时估计较长的文件，估计只影响顺序，不跳过测试，也不缓存测试结果。`unit` 默认 concurrency 1。可用 `$env:ORCH_TEST_CONCURRENCY='1'` 统一覆盖为低资源串行模式，允许范围仍为 1..4。Node test runner 为不同文件使用隔离进程；文件内测试保持顺序执行，避免共享进程环境或 monkeypatch 互相干扰，使用 TAP 即时输出测试结果。Conductor PTY 回归按 loop、boundary、decision、control、metadata 行为边界拆分，共用 `conductor-test-helpers.js`；turn-limit 回归按 timeout、notes、explore、RPC 拆分，共用 `turn-limit-test-helpers.js`。每次测试进程用独立 nonce 隔离 `.tmp/test-hook-snapshots/`，运行目录使用 `.tmp/test-fixtures/`，并行不复用 fixture/session 目录。完整用例名和唯一去向记录在 `.tmp/test-suite-layout.md`。

`.github/workflows/desktop.yml` 在 Windows 的 Node.js 22 / 24 上运行上述门禁，失败时保留测试截图；另有 `headless` 任务运行 Python 无终端版的测试（`python -m unittest discover -s tests`）。Actions 固定到已核对的提交，工作流仅需要仓库读取权限；真实订阅 CLI 测试不进 CI，不需要账户凭证。当前固定版本依据：[checkout](https://github.com/actions/checkout/releases/tag/v7.0.1)、[setup-node](https://github.com/actions/setup-node/releases/tag/v7.1.0)、[upload-artifact](https://github.com/actions/upload-artifact/releases/tag/v7.0.2)。运行结果以 GitHub Actions 的实际记录为准。

引擎升级或调整通信适配器时，在新建的测试工作目录中运行：

```powershell
node scripts/terminal-compatibility.js codex
node scripts/terminal-compatibility.js claude
node scripts/terminal-compatibility.js loops
node scripts/terminal-compatibility.js compact
```

这些检查调用真实订阅服务，会使用账户额度；结果保存在各次独立的 workspaces/terminal-compatibility-* 下。它们覆盖双向角色、原生恢复和压缩后的下一步任务。

## 后台 Runtime 与窗口分离（B06a）

`desktop/src/runtime-host.js` 是纯 Node 生命周期所有者，主进程实际用它登记 window/session/TerminalManager，执行空闲 session retire 和 app 关停。隐藏 Renderer 不会销毁或重启 manager、AgentSession 或 Conductor；关闭窗口默认隐藏到托盘，第二实例、托盘打开项和通知点击可恢复原窗口及会话。每个隐藏窗口的 term-data 不再创建 16ms 推送 timer，也会清除 renderer 待发送缓冲；终端快照仍由原 PTY session 保留，恢复时通过既有 session show/snapshot 接线重画。

闲置时默认仍保留托盘与主进程，直到用户显式选择“退出并停止任务”。退出先将 RuntimeHost 设为拒绝新 session/派发，再幂等等待所有 manager.shutdown() 完成进程树回收，最后释放 claims、session listeners 和窗口 timer，交还 Electron 的正常退出及单实例锁释放。关闭一个窗口只影响它的显示层；其它窗口/会话继续运行。若托盘初始化失败，普通 close 会阻止隐藏、显示降级说明并保留可见恢复/退出入口。意外销毁显示窗口时，主进程会用原 owner、session 和 manager 重建显示层，不会再次 startRun。 manager shutdown 失败或资源清理抛错时不会标记退出完成，也不会释放该 manager 的 claims；应用保持打开并报告错误。用户再次退出会重试尚未完成的 manager/window cleanup，只有全部清理成功才放行最终 app.quit。

该行为只覆盖同一 app 进程继续存活且用户仍登录的情况。进程强制终止、注销或关机不受保护；没有独立守护进程、系统服务、远程 RPC 或跨进程重启 Job/reconciliation。`RunStore` 仍是单 Run 事实日志与 checkpoint，不负责持久派发。c3 中 `desktop/scripts/smoke.js --runtime-lifecycle` 的真实 Electron BrowserWindow/manager 探针已通过；verify-07-after_executor.txt 已记录真实 Electron lifecycle 与经验 UI 场景通过；本轮仅有进程内退出回执/重试回归，尚未由 app gate 验收。纯 Node 关停策略由 `desktop/test/runtime-host.test.js` 覆盖。

## 持久 Job 队列实验（B06b / B07 首个增量）

`desktop/src/jobs.js` 在配置的 `runsDir/jobs/v1/<jobId>.json` 中保存单 Job 版本化 JSON，采用 RunStore 同款原子替换；RunStore 仍拥有运行事件和执行事实，Job 只保存队列决策、累计账本和关联投影；每条 JSON 带 recordHash 与配置 requestHash，意外改写会拒绝读取（不是对有意重算哈希的本机编辑者提供认证）。requestId 对相同规范化工作区/配置幂等，不同内容复用同 ID 会拒绝。状态覆盖 queued、dispatching、running、paused、waiting_quota、waiting_auth、reconciling、succeeded、failed、cancelled。每次 attempt 在派发前固定 launchKey 并落盘，TerminalManager 先取得 canonical workspace Claim，再预留 Run ID 并回调持久化 Run 映射，随后才启动会话/Conductor；Conductor 将 jobId/requestId/attempt/launchKey 写进 `state.json` 配置与 `run_started`。普通“发送”仍走旧路径。

RuntimeHost 持有 JobService，关窗隐藏不会清队列；退出时先关闭队列新派发，再等待现有 managers 及进程树。queued、paused、waiting 项在退出后保留。启动时核对 dispatching/running：尚无 runId 映射的 dispatching 记录可按映射先落盘的不变量回到 queued；已有映射先进入 reconciling。若原 Run 有 `run_finished`，按 Run 原事实收敛，按 runId 幂等累计 tokens；仅有 running 检查点或缺少可靠退出事实时保持待核对，不重派。只有用户明确对 paused/quota/auth 状态重新排队才创建新 attempt；预算剩余量按累计 usage 限制。额度/认证状态不轮询。

当前产品入口在 composer 的“加入队列”按钮和其队列列表；可暂停未派发任务、取消、对 reconciling 项核对原 Run，并重试暂停/额度/认证等待项。加入队列确认明确显示“已排队，尚未派发”；列表显示状态、等待原因、runId 和结果。IPC 只暴露有界队列操作，renderer 不能选择存储路径或传入 runId/launchKey。实现为本机单进程、最多一个 queue job 并发；项目冲突由既有 canonical Claims 拒绝并保留 queued。原 UI 直接发送/多窗口手动会话保持不变。

### B07c：Run 终态回执与显式退出交接实验（2026-10-21）

`desktop/src/jobs.js` 的可信终态集合复用 `desktop/src/report.js` 导出的 `RUN_OUTCOMES`，额外保留旧/显式 `failed` 兼容。只有关联完整的 RunStore `run_started`、`state.config.job` 和最后一个 `run_finished` 一致时才结算。`done` → `succeeded` 并保留 verdict；`quota` → `waiting_quota`；`account_error` → `waiting_auth`；其它已知非成功终态（如 `blocked`、`budget`、`max_rounds`、`stagnation`、`executor_failures`、`boundary_violation`、`storage_error`、`transport_error`、`error`、`sandbox_error`、`stopped`）→ `failed`。显式 `cancelRequested 存在时，Run status 为 stopped、quota 或 account_error 会保持 Job cancelled 并保留原 Run status；可信 done 仍结算为 succeeded。未知 Run status 保持 `reconciling`。不读取 outcome 文本推断 quota/auth。token 账目必须为有限非负数，按 runId 防重复；缺失/负数/非数值保持待核对且不记账。

`TerminalManager.launch()` 保存真实的 `Conductor.run()` 完成 Promise（包括 `finish()`、git/report、最后状态写入和 `run_finished` 事件）；main 的 Job receipt Promise 会登记到该次 Run，shutdown 对并发调用共享同一等待。关停先取消启动/当前 turn，等待 PTY 进程树退出，再等待 Conductor 完成及 Job 回执的持久化尝试；之后才移除 AgentSession listeners、允许 RuntimeHost 清理 claims。JobService.close 只挡新派发，运行中的 receipt 仍能落盘。没有打开 PTY 但仍在 finish 的 manager 也会等待已登记的 completion。完成后同一个 manager 可重新打开终端。

新增 jobs 回归通过真实 `Conductor.run()` 的状态分类及 `finish()` 生成 RunStore 日志/状态，再由 JobService 校验映射；另覆盖 outcome 文本含 quota 的普通传输错误、取消后 quota、未知状态、无效 token、Job receipt 写失败后根据原 Run 对账而不重派。新增 TerminalManager 集成回归用受控 finish barrier 检查 PTY 已退出但最终报告/回执未落盘时 shutdown 与 Claim 仍等待；该 PTY 集成场景尚未由 worker 执行，留给 app 的 c2/c3 验收。此实验只证明 app 进程存活期间显式退出的有序交接；不证明异常终态事件写失败能在同一进程成功结算，也不提供旧 CLI 跨重启自动恢复。

失败语义：意图写失败时不调用 manager；Run 映射写入失败时不打开终端；映射已保存后但未能确定启动/退出时进入 reconciling；`run_finished` 已落盘而 Job 回执写失败时，重启可从 RunStore 对账。未来格式、畸形/损坏 Job 文件拒绝读取，不静默覆盖。尚不支持证明 app 进程死亡后旧 CLI 已回收、自动恢复被中断 Run、Windows 登录/注销/关机持续运行、远程 RPC、定时调度、Job 依赖关系或跨设备复制。PID 相同和 lease 都不作为停止证明；不确定的旧 Run 只能由用户核对或保留等待，绝不盲目派发。

### B07 Job 并发与归属修正（2026-10-21）

JobService 的 pump 现在在执行 callback/派发前同步建立 in-flight 锁；运行结束、入队或回执的并发唤醒合并为一个待处理唤醒，在当前 pump 清理后继续调度。await 之后均按持久 Job 最新版本、当前 attempt 和 launchKey 更新，取消请求不会被旧的 dispatching 对象覆盖。canonical Claim 冲突与无 manager 不消耗 attempt；quota/auth 的手动重试最多三次，旧 v1 attempt 数仍可读取但达到上限后不可重试。配置及存储账本拒绝非有限、负值和错误字段类型。

每个队列 Job 使用独立的 queue-owned TerminalManager/session，不选择 renderer 当前手动会话作为执行器。运行期内存映射 `{jobId, launchKey, runId, manager}` 是唯一停止目标；在 Run 映射持久化前只保存取消意图，不按 preferredOwner 或任意 launching manager 停止。待核对 Job 若没有精确活动映射，只保留取消请求及说明。完成后不在屏幕上的 queue session 可释放，当前显示的会话保留供查看；队列 UI 标记“队列专用会话（与手动会话分开）”并可切换查看。

回执参数仅用作唤醒信号。Job 必须与 RunStore 的 state.config.job、journal run_started/run_resumed 和最后一个 run_finished 的 jobId/requestId/attempt/launchKey 全部匹配，且 RunStore 存在有效终态；状态和 token 从原 Run 事实取值，旧 attempt 的迟到回执不能结算当前 attempt。缺状态、缺关联、部分派发或只有 checkpoint 时保持 reconciling；Run 已写终态而 Job 回执写失败可由原日志重建。重启时不依据 PID 或 lease 猜测旧 CLI 已退出，不自动恢复中断 Run。纯单元覆盖五种受控交错；Electron UI 归属场景已加到集成 harness，尚待 app 验收。

## 扩展引擎的合同

添加新引擎时，先用真实 CLI 实测，把事实写成一份文档再写适配（agy 的做法见 [antigravity-cli.md](antigravity-cli.md)）：信任提示长什么样、就绪如何判断、消息回执和回合结束各由什么信号给出、会不会自己启动子进程或后台任务、有没有操作系统沙箱。然后实现与 AgentSession 相同的生命周期：start、submit(text, {marker, timeoutMs, signal})、abortTurn、answerDialog、killAndWait、agentRef。暴露规范化的 state、activity.phase、attention、observed、usage，并在退出时结清等待、监听器、子进程和定时器。

适配器能力探测放在 engines.js，运行反馈与完成识别放在适配器中，调度策略放在 Conductor。新的引擎不能要求调度器解析其屏幕文字。保留两个角色互换测试，并覆盖：接受前压缩、接受回执丢失、迟到事件、原生问题、启动时取消、恢复后第一条消息、账户失败和进程退出。修改 preload 时还要运行真实边界合同测试与 smoke，UI 模拟不能证明数据穿过 preload 后仍完整。

三种引擎在边界上的差别必须如实记录，不能假设一致：Codex 有自己的沙箱；Claude Code 和 agy 没有操作系统沙箱，执行者的写入范围靠 hook 和权限规则约束。agy 的子代理运行在同一个进程内，进程树监控看不到，PreToolUse hook 是唯一的拦截点；它还会把超过约 10 秒的命令转入后台，回合结束要以 `fullyIdle` 的 Stop 为准，中断回合时由 app 结束该回合启动的进程。

假 agent 测试证明不了引擎适配。agy 接入时有两个问题只在真实窗口里出现：终端启动查询的应答被当成人在输入，以及领导的完整读取证明格式不符。改动 `pty-session.js`、`terminal-manager.js`、`engines.js`、`owned-process.js` 或任一引擎适配后，交付前用真实 CLI 跑 `scripts/real-terminals.js` 的对应场景和 `scripts/real-ui.js`。

## 受控运行分析能力试点（2026-10-21）

The settings UI calls the single allow-listed orchestra.run-analysis@1 handler. It reads only configured runsDir journal/state and treats log text as untrusted data; it never executes logged commands or starts a model. run-exit triggers at most one automatic call. The setting can pause new analysis calls; existing receipts remain readable, and manual runs are available while enabled.

manifest 固定 runId schema、结果契约、权限、`runsDir/capabilities/v1/<sha256(requestId)>/result.json` 输出位置、15 秒 worker deadline、不可取消和源快照变化后必须使用新 requestId 等语义。调用先原子保存意图，正文产物落盘后再原子写成功 receipt。receipt 绑定能力版本及 manifest SHA-256、输入哈希、源日志快照哈希、执行时间、源 Run/event seq、相对产物引用/哈希和 complete 标记。重复同 requestId + 输入 + 快照读取同一回执；不同输入或变化后的源日志拒绝复用。worker 中断可在源不变时安全重算。产物篡改/丢失会报错，失败收据没有成功引用。所有来源引用在加入 Job 前由主进程重新解析并校验。

来源一致性收敛后，broker 在 worker 启动前读取并限制源日志到 64 MiB，SHA-256 与解析事件来自同一份字节快照；固定 worker 只接收这份快照，不再按 Run ID 重新打开实时文件。分析结束仍重新读取源并拒绝期间变化的 Run。单个 broker 在首次异步派发前登记 requestId 在途操作：同输入/版本/快照共用一次执行，冲突拒绝，结束或失败清除登记。产物写入前保存碰撞检查后的不可信区块 nonce，确保恢复重算字节一致；正文中若预置了对应结束行会换 nonce。加入改进任务时比较已持久 Run 的规范 workspace 与当前表单 workspace，只允许同项目；UI 的“重新分析（新调用）”创建独立 requestId，旧回执仍保留。能力进程内定向测试证明 A→B→A 时前修复语义会分析 B 而把来源恢复哈希看作 A，修复后分析 A；UI 场景已扩展，但本轮未另行启动 Electron，仍由 app 的集成验收执行。

显式退出时 `RuntimeHost.shutdown()` 先关闭 Job 派发和 `CapabilityBroker` 的接收边界，再等待 managers 与 broker。broker 关闭会同步拒绝新手动分析；自动分析调用返回 shutdown skipped，`get()` 仍可读已有 receipt。正在运行的固定 worker 在退出时请求 terminate，但只在收到 worker `exit` 后清除 worker 登记；已退出并进入 receipt 写入的操作则等待成功/失败收据写入尝试完成。若关闭击中 worker，不能把结果记为成功，失败收据不带产物引用；主 Run/Job 状态不因此改变，同快照请求可在下次启动后重算。现有真实 main 生命周期 smoke 在 `will-quit` 核对 broker closed、in-flight/worker 数为零和 RuntimeHost 关停完成。回执落盘失败时状态保持非成功/待重算，不声称保存成功。

Findings are wrapped with protocol.untrusted() and include reproduction/acceptance requirements. The renderer sends only finding id, source Run and current form; main re-reads the capability receipt/artifact and validates the source log/events before JobService enqueue. A stable finding requestId makes repeat clicks idempotent. Analysis failures are logged and broadcast as notices; they do not change Run/Job outcomes or redispatch work.

这只是本机固定 handler 试点：没有用户创建 JS/命令、任意 shell、远程工具、论文平台、计划任务、并行 worker 池、模型反思、核心 guard 自动升级、稳定独立评估器或严格版本晋级/回滚。当前只有 v1；不宣称验证了真实 CLI。旧 CLI 进程在 app 进程重启后的退出/恢复仍不可自动确认。
