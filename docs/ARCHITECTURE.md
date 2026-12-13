# dsh-workspace-vfs 架构

用**虚拟文件系统 + 显式读矩阵**替换 DSH 的工作区语义。
仓库：https://github.com/lsh255/dsh-workspace-vfs ·
踩坑记录见同目录 `PITFALLS.md`

---

## 1. 它是什么 / 不是什么

**是**：一个 cordis 插件包，做三件事

1. 把"工作区"从"一个目录"变成"一个世界 + 一张权限表"；
2. 用 `ctx.fs` 缝把每个工作区投影成 virtual world（overlay 写、只读挂载、peer 只读视图）；
3. 让**会话历史**也走同一张权限表。

**不是**：沙箱。`bash`/`pwsh`/`run_code` 仍是宿主，见 §14。

---

## 2. 模块地图

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `index.js`| 服务本体：表、世界缓存、收养、访问链、审计 |`WorkspaceVfs`, `apply()` |
| `lib/paths.js`| 虚拟路径规范化 / 双向映射 |`normalizeVPath` `toVirtual` `toHost` `isInsideVPath` |
| `lib/grants.js`| 读矩阵：两向拼写归一成有向边、非传递 |`canRead` `grantRead` `revokeRead` `applyParentDefault` `edgeMap` |
| `lib/access.js`| 访问链纯策略：等级、帧、逐级、LIFO、天花板 |`planSwitch` `effectiveAccess` `expireSessionFrames` |
| `lib/registry-prune.js`| 与宿主注册表对账的纯计划 |`planPrune` `applyPrune` |
| `lib/session-access.js`| 会话权限纯策略 |`verdictFor` `readableCwdsOf` `describeCaller` |
| `lib/vfs.js` | 世界实现：`World`（虚拟）/ `HostWorld`（直通） | `World` `HostWorld` `VfsError` |
| `lib/overlay.js`| 写层：文件 + 墓碑 + 指纹 |`Overlay` |
| `lib/store.js`| workspaces.json 原子读写 |`Store` `normalizeTable` |
| `lib/tool-schema.js`| 工具注册前的 `parameters` 形状断言（object root） |`assertObjectParameters` |
| `lib/policy.js`| 工作区策略：命令前缀/通配匹配、隐藏路径 glob、祖先折叠（只能收窄）、影响预览 |`commandVerdict` `isHidden` `effectivePolicy` `commandImpact` |
| `lib/hidden-world.js`| 把隐藏路径包成"不存在"的世界视图（shell 内建与 runner 共用） |`HiddenWorld` |
| `lib/quota.js`| 每工作区 overlay 字节/文件计数、配额检查、`/state` 用量 |`Quota` |
| `lib/shell.js`| 虚拟 shell：引号/变量/管道/重定向/内建命令，未知命令交给 runner |`VirtualShell` |
| `lib/runner.js`| 受控子进程（白名单、超时、回收、env allowlist） |`Runner` `scrubbedEnv` |
| `plugin/shell.js`| **替换`ctx.shell`**：bash/pwsh 命令进工作区；PTC 的 subprocess 不动（§14.2） |`WorkspaceShell` |
| `lib/audit.js`| JSONL 审计 |`AuditLog` |
| `plugin/fs.js`| **替换`ctx.fs`**：解析 + 守卫 + 进程路径映射 | `WorkspaceFileSystem` |
| `plugin/routes.js`| 客户端用的 HTTP 路由 + 对账 |`apply()` |
| `plugin/tools-access.js`|`workspace_access`工具 |`apply()` |
| `plugin/tools-session.js`| 重注册 5 个会话工具（矩阵授权） |`apply()` |
| `plugin/tools-search.js`| glob/grep 的虚拟实现；**按 agent scope 注册**以遮蔽 preset 版（§14.1） |`apply()` |
| `plugin/spill.js`| 把溢出文件落进工作区 |`apply()` |
| `client.js`| 侧栏树 + 三个对话框 |`dsh.client` bundle |
| `tools/install.mjs` | 离线安装事务（备份/装依赖/验证/写块） | — |
| `tools/profile-patch.mjs` | 离线开关（status/verify/enable/disable） | — |
| `tools/patch-block.mjs`| 托管块的唯一生成器 + 语义比较 |`buildBlock` `sameBlock` |
| `tools/verify.mjs`| 从 profile 真实 import 全部入口 |`verifyInstalled` |

---

## 3. 数据模型

### 3.1 持久化 `~/.dsh/storages/dsh-workspace-vfs/workspaces.json`

| 字段 | 含义 |
| --- | --- |
| `anchor` | 工作区根目录的**宿主**绝对路径（唯一寻址方案，见 §5） |
| `title` | 显示名；DSH 注册表是最终权威（`/state` 以注册表为准） |
| `host` | true = 宿主直通（读写真实磁盘）；false = 虚拟世界 |
| `kind` | `'passthrough' \| 'virtual'`，**由 `host` 派生**（`normalizeTable` 覆盖磁盘上的旧值）：直通工作区读写直接落盘、无 overlay/commit；访问链与策略仍然生效 |
| `mounts[]`|`{id,name,hostPath,mode:'read'\|'overlay'}` |
| `grants`|`{canRead:[], readableBy:[]}`，两个拼写同一张有向图 |
| `access`|`'read' \| 'write'`，访问链的**基础档**；缺省 = write |
| `policy`| `{denyCommands, allowCommands, hidePaths}`：工作区**自己的**规则；有效策略在读取时把祖先规则折叠进来（deny/hide 并集、allow 交集） |
| `overlay.epoch` | overlay 代数：`commit` / `discard` 后 +1（同时写 `committedAt` / `discardedAt`），见 §3.5 |
| `installedAt` | 表级：插件首次安装时刻，用于判定"legacy 工作区" |

### 3.2 纯内存

| 结构 | 含义 | 生命周期 |
| --- | --- | --- |
| `service.worlds`|`wsId → World/HostWorld`缓存 |`invalidate()` 时丢弃 |
| `service.accessFrames`|`wsId → [frame…]` 临时访问帧（LIFO） | 进程内；回合结束清 |

frame 形状：`{to, from, by, sessionId, reason, createdAt, approved}`

### 3.3 磁盘布局

~~~
~/.dsh/storages/dsh-workspace-vfs/
  workspaces.json                表
  overlay/<wsId>/files/…        虚拟写层
  state/<wsId>/overlay.json     墓碑 + 基准指纹
  scratch/<wsId>/<run>/         受控 runner 的临时目录（每轮删）
  audit.log                     JSONL 审计
~~~

### 3.4 审计事件（`audit.log`）

`workspace-adopted`（含 `host`/`physical`）、`workspace-created`、`workspace-pruned`、
`grants-set`、`grants-pruned`、`grant`、`mounts-updated`、`access-set`、
`access-temporary`、`access-popped`、`access-expired`、`session-cross-read`、
`policy-set`、`policy-denied`、`policy-hidden`、`policy-narrowed`、`policy-popped`、`policy-expired`、
`ledger-recorded`、`ledger-answered`、`commit`、`discard`、`route-rejected`

### 3.5 commit 语义（2026-12-13）

`commit` 把 overlay 的**待提交**内容发布到锚点，然后把"待提交基线"重挂到刚写出的字节上：

1. 逐文件比较 `meta.base[file].hash`（上次提交记录的锚点副本指纹）：一致 → `skipped`，不重写；
2. 不一致或没有基线 → 写入锚点并记录新指纹（`written`）；
3. 墓碑对应的锚点文件删除（`deleted`），随后清掉已应用的墓碑；
4. `overlay.epoch + 1` 并写 `committedAt`；`discard` 同样 +1（写 `discardedAt`）；
5. 审计 `commit` 记 `{written, skipped, deleted, epoch, target}`。

**overlay 内容不删**：`/` 就是虚拟世界的磁盘（I2），删文件会让它从世界里消失。
所以"清理已提交文件"实现为**重置待提交基线**——提交后 `/diff` 为空、再提交 `written=0`、
文件仍可读可写。真正的 `read-through`（锚点当只读底层）会改变 I1/I2，未做。

---

## 4. 核心不变量

| # | 不变量 |
| --- | --- |
| I1 | 虚拟工作区的写只进 overlay；物理磁盘只有 `commit`或`host:true` 才会变 |
| I2 | 一个工作区一个世界：`/` = overlay，`/mnt/<name>` = 挂载，`/tmp` = 内存 |
| I3 | **未授权 = 不存在**（`no such file`），不是"拒绝" |
| I4 | 读矩阵单向、显式、非传递；未知 id fail-closed |
| I5 | 跨工作区读一律只读（`target.readonly`） |
| I6 | 宿主工作区不可被读（target 是 host 时矩阵拒绝） |
| I7 | 访问链：**base 是天花板**；降权自由，超过 base 要批准 |
| I8 | 临时授权活不过本回合（`turn/end` 清帧） |
| I9 | plugin 缺席 = 宿主照旧（patch 里每一行 disable 都有 `!!js` 闸门） |
| I10 | 每个工具注册的 `parameters` 都是 JSON Schema object root（`lib/tool-schema.js` 在注册前断言；裸属性表会让每个回合 400，见 PITFALLS §15） |

---

## 5. 路径解析（唯一的寻址方案）

DSH 只存**宿主路径**（会话 cwd、working directory），所以虚拟世界是投影：
`ctx.fs.resolve()` 必须返回宿主路径给子进程/PT 运行时。

~~~
caller path (绝对或相对) + cwd
        │
        ├─ 不在任何工作区 → HostWorld（保持 stock 行为：读/写真磁盘）
        │
        ├─ workspaceForPath(path)  ← 最长 anchor 前缀匹配（大小写无关），
        │      │                      切 vpath 时用**调用方原拼写**
        │      ├─ 同工作区 → worldFor(ws) → target（可写，除非 access=read）
        │      ├─ 不同工作区 + canRead → 拥有者的 world，target.readonly = true
        │      ├─ 不同工作区 + vpath === '/' → navigateOnly（可 cd，不可列/读）
        │      └─ 否则 → FS_NOT_FOUND
        │
        └─ 目标字段：
             hostPath      宿主路径（子进程、attachment 用）
             anchor        虚拟世界锚点（processPath 回落到它）
             readonly      跨工作区只读
             navigateOnly  只可 stat
             accessReadOnly 本工作区被访问链设为只读
~~~

**写入口守卫顺序**（`writeText`/`editText`/`patchText`/`deleteFile`/`moveFile`）：

1. 沙箱策略（per-call `sandboxPolicy`）
2. `accessReadOnly` → "workspace access is read-only"
3. `readonly` → "cross-workspace read … is read-only"

---

## 6. 权限之一：读矩阵（grants）

- 每个工作区声明 `readableBy`（谁能读我）和 `canRead`（我能读谁）；
- 两向声明在 `edgeMap()` 里归一成同一张有向图，因此 UI 两个列表永不冲突；
- **非传递**：A→B、B→C 不给 A→C；
- 新建子工作区默认 `applyParentDefault()`：父读子，子读不到父；
- 宿主工作区：不可被读（`canRead(hostTarget)` 恒假），但**可以读**被授权的虚拟目标。

---

## 7. 权限之二：访问链（access）

**两个等级**（按宽松度排序）：`read(0) < write(1)`。只影响**写**，读不受影响。

~~~
base（持久化，只有人能改）
  └── 临时帧栈（内存，LIFO）
        effective = 栈顶 ?? base
~~~

规则表：

| 请求 | 结果 |
| --- | --- |
| 目标 == 当前档 | noop |
| 目标 == base | **pop**（回退一帧，不是压栈） |
| 其它 | **push**；必须与当前档相邻（一次一级） |
| push 后高于 base | 需要**用户批准**（`ctx.get('approval').request()`） |

- **天花板**：`rank(to) > rank(base)` 一律要批准 → agent 不可能给自己超出 base 的权限；
- **过期**：服务监听 `ctx.on('session/event')`的`turn/end`，丢弃该 session 压的所有帧；
- **改 base 会清空临时链**（链是相对 base 的偏移）；
- 工具 `workspace_access` 只能操作**调用者自己的工作区**；base 只能由人在面板里改。

状态机：

~~~
base=write ──push(read)──▶ read ──pop()──▶ write ──(不可再升)──▶
base=read  ──push(write,需批准)──▶ write ──pop()──▶ read
~~~

---

## 8. 会话权限（同一张矩阵）

| caller | target | 结果 |
| --- | --- | --- |
| 自己的会话 | — | 允许 |
| 同工作区 | — | 允许（等价于 stock 的 cwd 相等） |
| 被授权工作区 | — | 允许，写 `session-cross-read` 审计 |
| 未授权 / 宿主目标 | — | `session target is outside the caller workspace` |
| 不在任何工作区 | — | 回退到 stock 的精确 cwd 规则 |

约束：`session_search` 的底层只能按 cwd 过滤，所以只覆盖**可读工作区的锚点根**；
事件级工具（`session_event_*`）用显式 id + 工作区解析，不受此限。

**标题匹配**：`searchSessions()` 只搜消息内容。侧栏把标题复制到另一个会话再提问时，标题
（尤其用户改过的）不一定出现在消息里，所以 `session_search` 还会读可读会话的折叠标题
（`listSessions` + `readTitleSnapshots`，一批、有上限），做字面子串匹配；命中输出
`Title match (no message hit)` 并直接给出 session id，接着用 `session_event_search` 读内容。
标题支持缺失/失败时静默降级为只搜内容。

**同名标题**（导入/复制很常见）会同时返回多条；每条内容命中与标题命中都带
`Workspace:`（**工作区标题**，不是锚点路径）和 `Created:`，用来区分。要精确限定到一个工作区，
传 `session_search({ query, workspace })`：`workspace` 接受**工作区标题**或锚点内的宿主路径，
只搜那个锚点；未知地址、标题被多个工作区共用、或不可读，都会**报错**而不是猜。

**身份规则**：会话身份 = `session.header.cwd`，不是当前工作目录。
子代理进子工作区干活，会话身份仍是父会话（见踩坑 §7）。

---

## 9. 工作区生命周期

| 入口 | 谁 | 做什么 |
| --- | --- | --- |
| `POST /create`| agent / UI | 在父锚点下按名字建目录 → 注册表 create →`svc.register()` → 写 grants |
| 「物理磁盘创建」 | **仅人类** | OS 选择器 → 宿主 workspace 网关 `create({path})`（无挂载、无授权）→ 用输入名 rename |
| 惰性收养 | 自动 | 路径第一次过 `ctx.fs`时`ensureForCwd()` |
| 主动收养 | `/state`|`adoptMissing()`：把注册表里所有工作区收养一遍 |
| 对账删除 | `/state`|`reconcile()`：注册表没有的行删掉 + 清悬空 grant 引用 |
| 删除工作区 | 用户 | DSH 删注册表 → 下一次 `/state` 自动 prune；锚点/overlay 不自动删 |

**收养判定**（首次登记时）：

~~~
isNew    = createdAt > installedAt        （宿主注册表时间 vs 插件首次安装）
physical = 目录里除 .dsh-workspace-vfs 外还有东西
host     = !isNew || physical             （宿主直通；空目录才做虚拟世界）
~~~

---

## 10. 与宿主的接缝

| 宿主能力 | 用途 | 缺失时 |
| --- | --- | --- |
| `ctx.fs`| 被替换成`WorkspaceFileSystem` | 插件缺席 → 闸门让 stock 继续工作 |
| `workspaceRegistry` | 工作区权威列表（id/path/title/createdAt） | 对账跳过，收养不可用 |
| `sessionQuery` | 会话搜索/读取（在 isolate group 内） | 会话工具不激活 |
| `approval` | 升权批准 | 拿不到批准 → 拒绝升权 |
| `sandboxPolicy` | 部署沙箱 mode；`ctx.fs.sandboxMode` 取它的默认档，DSH 的文件工具据此决定是否把逐次 policy 下发到写入口 | 缺 `sandboxMode` → `write`/`edit`/`apply_patch` 不受 `read-only` preset 约束（bash 仍受） |
| `webServer` | 客户端路由（`/dsh-workspace-vfs/*`，无鉴权） | 客户端功能降级为不可用 |
| `session/event`|`turn/end` → 清理临时权限 | 临时权限会留到进程结束 |
| `workingDirectory` | 工具侧判断调用者 cwd | 回退到 session header |

---

## 11. 安装与接线

**为什么不是一个 bundle**：bundle 的 patch 会在每次启动被应用一次，而"替换 `fs` + 停用 stock"
必须是**条件式**的（§4 I9）。所以改成一个受管块 + 离线安装器：

- 包本身声明 `dsh.client`（客户端 roster 由 loader 扫描行 → 包 manifest 得到，与 `dsh.bundle` 无关）；
- profile `package.json`里是`link:` 依赖（受管，pnpm 不会清）；
- 托管块写在 profile `cordis.patch.yml`，每行都带 `!!js` 闸门；
- `install.mjs` 四步事务：备份 → 装依赖 → **import 验证** → 写块；
- `profile-patch.mjs enable` 也会先 import 验证，失败拒绝；
- **外来行**：DSH 的设置写入者把新配置追加在数组末尾，也就是 `END` 之前，于是用户设置会落进块里。
  `patch-block.mjs` 的 `foreignEntries` / `withoutForeign` / `applyBlock` 负责识别并把它们**搬到块上方**再重写
  （`disable` 同样保留），判定 stale 时忽略外来行；`comparable()` 还会压平被折行的 `!!js` 标量。

托管块内容（6 行 + 1 个组内插入）：

~~~yaml
- { id: fs-sandbox,   disabled: !!js 包在 }
- { id: spill-local,  disabled: !!js 包在 }
- { id: tool-fs-search, disabled: !!js tools-search.js 在 }
- { id: optional-tool-session-query, disabled: !!js tools-session.js 在 }
- { id: optional-session-search, insert: [workspace-vfs-session] }   # 必须在组内
- insert: [workspace-vfs, -fs, -spill, -search, -access, -routes]   # 包不在时 disabled
~~~

---

## 12. 客户端

- 填 `sidebar.workspaces` slot，整棵树自己渲染（nest 派生）；
- 数据源：`useWorkspaces`的`items`（DSH 的注册表投影）；
- 三个对话框：新建子工作区（名称 / 挂载 / 授权 / 物理磁盘创建）、权限与挂载（访问模式 / 挂载 / 授权 / diff / 提交放弃）、新建工作区（物理磁盘）；
- 所有写操作走 `/dsh-workspace-vfs/*` 路由；"物理磁盘创建"走宿主网关（人类专属）；
- 标签规则：`workspaceLabel(view, trail)` —— **title 优先**，路径尾段只做兜底；
- **会话标题可选取**：`.wst-sessionTitle` 覆盖行级 `user-select: none`，并拒绝从标题发起的行拖拽
  （拖拽只用于排序，不能抢占文本选择）；有选区时行的 click 不打开会话；会话菜单只有一项复制动作
  **复制会话引用**，复制 `标题 · 工作区名`——**不带锚点路径**（物理路径不该被粘进对话）；
  粘贴回来后用 §8 的 `workspace` 参数区分同名会话。
- 访问模式状态行：`describeAccess(access, temporary)` —— 有临时帧时显示"临时，本回合结束回落"和基础档；
- **未提交角标**（2026-12-13）：客户端轮询 `GET /dsh-workspace-vfs/pending`（服务端 `svc.pendingCounts()`，
  只读、不创建 overlay），有未提交改动的工作区在标题后显示「N 未提交」；点击直接打开**同一个**权限面板
  （diff + 提交/丢弃 + 挂载/授权），所以提交入口只有一个。
  刷新时机：5s 轮询 + `items`（会话列表）变化 + 窗口 `focus` / `visibilitychange` + 提交/丢弃后强制；
  请求带 `cache: 'no-store'` 与 `?ts=`，响应统一 `cache-control: no-store` —— 徽标不能看缓存。
- **面板里的 diff 是文件清单**：`+ path` / `~ path` / `− path` 逐行渲染（等宽字体、按类型着色、空态「无未提交改动」），
  上面的「虚拟层改动：新增/修改/删除」只作为汇总行。
  为什么不做"退出时拦截"：DSH 的桌面壳只认 `{activeTasks, scheduledTasks}` 两个布尔（见 `dsh-desktop-host`
  的 quit inspection），没有插件扩展点；角标是唯一"退出前一定看得见"的做法。
- 标题行右侧两个 `iconButton`：**刷新**（重新加载客户端，重新同步工作区与 session 列表）与**新建工作区**；
  session 列表由宿主的 client store 推送，客户端侧没有单独的"重拉列表" API，所以刷新按钮走整页 reload
  （展开状态存在 `dsh.workspaceVfs.view.v1`，reload 不会丢）。

---

## 13. 测试

| 文件 | 断言 | 覆盖 |
| --- | --- | --- |
| `test/run.mjs` | 39 | paths / grants / overlay（含 **commit rebase**）/ vfs / store（含 kind 迁移）/ **overlay 配额** / **挂载凭据校验** / 对账 / 访问链策略 / 托管块语义比较（**外来行保留**、**折行 `!!js`**） |
| `test/shell.mjs` | 11 | 虚拟 shell 的命令语言（引号、变量、管道、重定向、内建） |
| `test/runner.mjs` | 16 | 受控 runner（回收、超时、env allowlist、stdin、沙箱包装/降级/fail-closed、denial 与 runnerFailed 分类、**并发上限**、审计） |
| `test/smoke.mjs` | 38 | **真服务**：注册/收养/peer/**commit（rebase、二次提交 0 写、墓碑落锚点）**/**未提交计数**/沙箱/进程路径/访问链执行/大小写 + **ctx.shell 执行器** + **策略拦截/隐藏路径/继承** + 沙箱模式声明（含 `ctx.fs.sandboxMode` 能力位）+ **配额** + **会话收窄/账本** + **挂载凭据注入** + **溢写属主反解** |
| `test/policy.mjs` | 12 | 命令前缀/通配匹配、allow 交集、隐藏路径 glob 与祖先、继承折叠、隐藏视图、影响预览 |
| `test/session.mjs` | 30 | 会话策略 + **每个工具的 execute()** 喂真实形状 + 标题匹配与 workspace 归一 |
| `test/search.mjs` | 10 | **按 agent scope 注册** + glob/grep 的 execute()：相对路径、不穿透锚点、include、非法正则、重名 |
| `test/schema.mjs` | 13 | 10 个工具的 `parameters` 形状：object root、required 提升、属性类型、JSON 往返、裸表必拒 |
| `test/client.mjs` | 12 | 从 bundle 里抠出纯函数跑（describeGrants / describeAccess / workspaceLabel）+ 接线断言（含**未提交角标**） |
| 合计 | **181** | 无框架，纯 `node:assert` |

策略：
1. **纯策略进 lib/**（access / grants / reconcile / session-access / policy），不依赖 cordis，直接单测；
2. **需要 ctx 的走 smoke**：真 `WorkspaceVfs`+ 真`WorkspaceFileSystem`；
3. **工具要测 execute() 而不是只测注册**——今天的 `session_trace` 崩溃就是只测了注册没测执行；
4. **bundle 里的纯函数抠出来测**（正则按签名匹配，签名变了测试会红，不会静默跳过）；
5. **工具 schema 单独测形状**（`test/schema.mjs`）：`register()` 不校验 `parameters`，
   裸属性表会原样上线并让每一个请求 400。

---

## 14. 已知缺口

### 14.1 搜索工具是怎么接管的（原 P0，已修）

`glob`/`grep` 由 agent preset 在**会话 scope** 里注册；DSH 的规则是
**scoped 工具遮蔽全局**，所以只在全局层注册的实现永远轮不到，实际跑的是宿主
ripgrep（能读父目录、返回绝对路径）。

修法：监听 `agent/created`，用 `agent.ctx.tools.register` 把同一份虚拟实现注册进
**agent 自己的 scope**。`agent.ctx` 在 cordis 里是 traceable 代理，服务方法读到的
`this.ctx` 就是 agent scope（用打包的 cordis + dsh-scope 做过离线 probe 验证）；
agent 层比 preset 层更近，按「近者遮蔽」生效，注册随 agent 销毁自动注销。
全局注册保留为兜底（重载前已存在的 agent / 非 agent 调用方），它仍会被 preset 层遮住。

两条边界：

- 本插件加载**之前**就存在的 agent 留在 preset 版（正常启动时插件先加载，所以这是重载边角）；
- 替换按**名字**进行：别的 preset 自带同名搜索也会被遮住，不会链回原实现。

### 14.2 仍然存在的缺口

| 缺口 | 细节 |
| --- | --- |
| `run_code`（PTC）是宿主 | bash/pwsh 已走 `ctx.shell`（§14.3）；PTC 通过 `ctx.subprocess` 起 worker，插件刻意不接管，审计标 `unconfined`，README 明示 |
| runner 未沙箱 | 白名单 + 超时 + 审计，但子进程能写 scratch 之外 |
| session_search 只覆盖锚点根 | 底层只能按 cwd 精确过滤 |
| 子代理继承父会话身份 | 会话身份 = session cwd（§8） |
| 锚点/overlay 不自动回收 | prune 只删表行，磁盘目录留着 |
| 仅 Windows 验证 | 大小写、盘符、junction；POSIX 未测 |

### 14.3 命令执行的边界（P0-1 / P0-2）

- **接管的是 `ctx.shell`，不是 `ctx.subprocess`。** 托管块停用 stock 的
  `bash-sandbox` / `pwsh-sandbox`（它们才是 `ctx.shell` 的提供者）与 `tool-pwsh`，
  插入 `workspace-vfs-shell`；`tool-bash` 在 Windows 上也打开（工作区 shell 自带命令语言，
  不依赖真正的 bash 二进制）。
- **为什么停用 `tool-pwsh`**：工作区 shell 是 POSIX 命令语言（引号/变量/管道/重定向/内建），
  PowerShell 语法跑不了；保留该工具只会让模型拿到一个假的能力。代价是 Windows 上命令语法从
  PowerShell 变成 bash-like。
- **env 是 allowlist**：runner 只传 `KEEP_ENV`（PATH/SystemRoot/TEMP/…）加显式
  `envAllow`/`extraEnv`；宿主里的其余变量**默认不继承**（旧实现是"名字不像密钥就继承"的黑名单，
  会漏掉 `GH_PAT` 这类命名）。Windows 上 Node/libuv 会给子进程自动补
  `HOMEDRIVE/HOMEPATH/LOGONSERVER/SYSTEMDRIVE/USERDOMAIN/USERNAME` 等必需变量——那**不是**
  从宿主继承的，是子进程运行时自身行为（实测：只传 `PATH` 的 `spawnSync` 也会出现这些）。
- **沙箱：委托 `ctx.sandbox`（P1-1）**：runner 在 spawn 前调 `ctx.sandbox.confine(argv, {mode, workspaceRoot: scratch work})`，
  Windows 上由 DSH 的 **windows-acl restricted-token runner** 执行（写 SID 只授予 scratch work + 私有临时目录）。
  模式来自 `ctx.sandboxPolicy`（受 DSH 权限 preset 控制）并按工作区收窄：**virtual 工作区最多
  `workspace-write`**（preset 是天花板，工作区可以收窄），**passthrough 工作区继承 preset**
  （用户选 `danger-full-access` 时直通区不包沙箱）；`danger-full-access`（审批后）不包沙箱；
  没有 provider 时诚实降级为 `unconfined: true`，`requireSandbox` 可改成 fail-closed。审计 `sandbox` 字段记录
  `{mode, denied, enforcement, runnerFailed}`（与 `dsh-tool-bash` 的 output schema 对齐：denial 命中记 `denied`，runner 自身失败记 `runnerFailed`）。
  仍未做：Job object（进程树用 `taskkill /T`）、内存/进程数上限、Linux 后端。
- **PTC 不受影响**：`run_code` 经 `ctx.subprocess` 起 worker，仍是宿主进程；每次运行按
  trusted-code 处理，README 明示。
- **preset 里的 `tool-pwsh` 改不到**：托管块只作用于 base 组合，agent preset 是独立的 loader
  子树。真机上因此仍会看到 `pwsh` 工具（执行的是 POSIX shell）。插件在 `agent/created` 里
  `tools.restrict({ deny: ['pwsh'] })` 按 agent 隐藏它——与 glob/grep 的 per-agent 注册同一套思路。
- **`cd` 之后再跑外部命令**：runner 用 `VirtualShell` 返回的当前 `cwd` 物化 scratch，而不是请求
  最初的 workdir；否则 `cd sub; node x` 会跑错目录（真机验证时踩到过）。

### 14.4 工作区策略（P0-3）

策略是"人能决定权限"的**表达层**：它只能收窄 DSH preset 的上限，不能放宽；子工作区只能比父级更窄。

- **数据**：`workspaces.json` 每个工作区一个 `policy`：`denyCommands` / `allowCommands` /
  `hidePaths`；有效策略在读取时沿锚点祖先链折叠（`lib/policy.js` 的 `effectivePolicy`），
  所以**存下来的是"自己的规则"，不可能通过保存去删掉父级规则**。
- **命令匹配**：前缀 + `*` 通配（`git push*`、`rm*`），大小写不敏感，空格折叠；命中 deny 或
  不在非空 allow 列表里 → 直接 `exit 126`，**不弹审批**，审计 `policy-denied`。
  拦截点在 `ctx.shell.execute`，也就是所有 bash/pwsh 命令进世界之前。
- **路径隐藏**：glob（`**` 跨目录、`*` 单段、`?` 单字符；不含 `/` 的模式匹配任意深度的 basename）。
  隐藏 **= 不存在**：`fs.resolve` 抛 `FS_NOT_FOUND`，`listDir` 过滤；并且沿祖先逐级检查，
  直接寻址被隐藏目录的子路径也绕不过去。shell 内建与 runner 的 scratch 物化/回写共用
  `lib/hidden-world.js` 的世界视图，所以 `ls`/`cat`/白名单二进制同样看不到隐藏路径。
- **UI**：工作区行菜单的「策略」→ 独立 Modal；保存前弹**二次确认**，用审计里最近的
  `runner-run` 记录算出"多少条会被拦下"、用世界路径采样算出"哪些路径会不可见"，并明确写出
  拒绝方式/继承规则。路由：`POST /policy`、`POST /policy/preview`（都不执行命令，预览是只读的）。
- **审计**：命令拒绝记 `policy-denied`；隐藏命中也记 `policy-hidden`（带命中的规则和来源
  `fs`/`shell`），但返回值仍然是"不存在"，审计不改变答案。
- **边界**：策略只作用于 `ctx.fs` 与 `ctx.shell` 两个缝；`run_code`（`ctx.subprocess`）不在其中，
  与 P0-1/P0-2 的边界一致。

### 14.5 passthrough 显式化（P0-4）

- **`kind` 是派生值**：`normalizeTable` 每次 load 都用 `host` 重算 `kind`，不信任磁盘上的旧值；
  老表（只有 `host`）自动迁移，两者永不失配。`POST /mode` 改 `host` 时同时改 `kind`。
- **`/state` 带 `kind`**（`'passthrough' | 'virtual'`），UI 据此标注：直通行在标题后显示「直通」，
  hover 写明"读写直接落盘（无文件权限隔离）"；虚拟行写"读写经 overlay"。
- **不是"没有权限"**：直通只表示没有 overlay/commit；访问链、跨区读矩阵、工作区策略仍然生效。
  隔离差异在**落盘路径**，不在授权。

### 14.6 资源约束（P1-2）

- **overlay 配额**：每个 virtual 工作区的 overlay 内容目录有字节上限（默认 256MB，per workspace）。
  写入前在 `World.writeText` 检查（`lib/quota.js`），超限抛 `ENOSPC`；计数带 2s 缓存，写/删后失效。
  `/state` 的每个工作区带 `usage: {bytes, files, maxBytes, maxFiles}`。passthrough 工作区不配额。
- **runner 并发上限**：`maxConcurrent`（默认 4）信号量；超出的 run 排队，不会同时物化/执行。
- **已有**：命令超时（`timeoutMs`）、物化大小/文件数上限（`runner.maxBytes/maxFiles`）。
- **Job object**：沙箱后端（DSH windows-acl runner）用受限令牌 + **kill-on-close Job** 启动子进程，
  终止时其后代会被回收；但 **Job 的内存/活动进程数上限** 未设置——DSH sandbox 不暴露这些 limit，
  需要 native/FFI 扩展。

### 14.7 会话收窄与决策账本（P1-3）

- **会话收窄**：`WorkspaceVfs.narrowPolicy` 压入一条 session frame（内存，按 wsId 存），
  有效策略 = 祖先链折叠后再折叠 frames；frame 只能加 deny/hide、只能交集 allow，所以**会话只能更窄**。
  `session/event` 的 `turn/end` 调 `expireSessionPolicy`，帧随回合结束消失。agent 通过
  `workspace_policy` 工具收窄/撤销，不能放宽；审计 `policy-narrowed` / `policy-popped` / `policy-expired`。
- **决策账本**：`recordDecision` / `listDecisions` / `resolveDecision` / `answerDecision`，内存保留最近
  200 条（durable 记录仍是 audit.log）。`command-denied`（shell 策略拒绝）与 `access-raise`
  （审批请求，pending → approved/rejected）都会入账。agent 的 `workspace_ledger` 工具**只读**；
  人通过 `POST /ledger/answer` 或侧栏「决策账本」回答，pending 的 access-raise 被批准后会补一次
  `switchAccess`（by user，仍只活到该会话回合结束）。审计 `ledger-recorded` / `ledger-answered`。
- **边界**：会话帧与账本都是内存态，重启即清；它们只影响 `ctx.fs` / `ctx.shell`，`run_code` 不在其中。

### 14.8 挂载凭据（P1-4）

- 每个 mount 可带 `env`（名称合法、值 ≤4KB、最多 50 条）。**只在命令的 runner cwd 落在
  `/mnt/<name>` 子树内**时由 `mountEnvFor` 合并进子进程环境；它不进入宿主 allowlist，也不写 overlay。
- 凭据是 **write-only**：`/state` 的 mount 只返回 `envKeys`（不返回值）；保存时省略 `env` 表示保持
  现有，显式 `{}` 表示清除。UI 在权限面板每个挂载下给 "KEY=VALUE" 输入 + 清除按钮。
- **审计只记键名**：`runner-run` 带 `credentialKeys` 与 `mountId`，值绝不会进 audit.log；
  若命令本身引用了本次注入的值，审计里的 argv 会把它替换成 `***`（`redactArgv`，只针对该次
  mount 注入的凭据，不扫描普通命令文本）。
- 随挂载配置持久化（`workspaces.json`）；`run_code`（PTC）不在注入范围。

---

## 15. 路线图

**已完成（2026-12-13）**：P0-1 shell 接管、P0-2 env allowlist、P0-3 工作区策略、P0-4 passthrough 显式化、
P0-5 审计；P1-1 沙箱（借 `ctx.sandbox`）；P1-2 资源约束（overlay 配额 + runner 并发）；
P1-3 会话收窄 + 决策账本；P1-4 挂载凭据。
细节见 [HANDOVER §4](HANDOVER.md) 与 [HISTORY](HISTORY.md)。

**下一步（按优先级）**

1. **P1-2 尾巴**：Job object 的内存/活动进程数上限（DSH sandbox 不暴露 limit，需 native/FFI）。
2. **健壮性**：访问链三级（read → write → host，逐级规则已预留）；面板显示临时链历史 + 手动 pop；
   `/diff`、`/grants` 写前 stale 检查；prune 时孤儿 overlay/state 移到 `trash/`；挂载来源校验；
   commit 冲突策略。
3. **平台**：POSIX 适配（大小写、盘符、`/` 根路径边界）。

---

## 16. 调试入口

~~~sh
# 当前表 + 每个工作区的 host/access/临时帧/挂载/授权
curl http://127.0.0.1:<port>/dsh-workspace-vfs/state

# overlay 改动
curl "http://127.0.0.1:<port>/dsh-workspace-vfs/diff?workspaceId=<id>"

# 每个工作区的未提交计数（角标的数据源；只读，不创建 overlay）
curl "http://127.0.0.1:<port>/dsh-workspace-vfs/pending"

# 托管块与包状态（离线开关用）
node tools/profile-patch.mjs status
node tools/profile-patch.mjs verify

# 真实 import 验证
node tools/install.mjs --check
~~~

关键文件位置：

| 内容 | 路径 |
| --- | --- |
| 插件表 | `~/.dsh/storages/dsh-workspace-vfs/workspaces.json` |
| 审计 | `~/.dsh/storages/dsh-workspace-vfs/audit.log` |
| 宿主工作区注册表 | `~/.dsh/storages/workspace.json`（`tables.workspaces`） |
| 托管块 | `~/.dsh/profiles/desktop/cordis.patch.yml` |
| 安装形态 | `~/.dsh/profiles/desktop/node_modules/dsh-workspace-vfs` → junction → 源码目录 |
