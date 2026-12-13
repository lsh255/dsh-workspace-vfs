# 架构

> 给读代码的人：这个插件由哪些部分组成、各部分为什么存在、一次请求会经过哪里。
> 数据形状见 [DATA-MODEL](DATA-MODEL.md)，抽象分层见 [ABSTRACTION](ABSTRACTION.md)，
> agent 的施工规范见 [AGENT-GUIDE](AGENT-GUIDE.md)。

---

## 1. 它解决什么问题

DSH 的"工作区"本来只是一个目录：会话的 cwd 在哪儿，文件工具就能读写哪儿，命令就在哪儿跑。
这在一个人用的时候没问题，但一旦**把工作区交给一个 Agent**，就缺三样东西：

1. **写层的缓冲**：Agent 的改动应该先落在可审阅、可回滚的地方，而不是直接改你的磁盘；
2. **权限的方向**：子目录里的 Agent 不该自动拥有父目录的权限，跨工作区读必须是显式的、一次性的授权；
3. **可解释的拒绝**：谁拒了、按哪条规则拒的、是"没有权限"还是"根本不存在"，要能事后查。

本插件把"工作区"从**一个目录**升级成**一个世界 + 一张权限表**，并且把这张表同时作用在
**文件、命令、会话历史**三条缝上。它不重写 shell，也不做容器；它接管 DSH 的三个 provider 服务，
在它们上面加边界。

---

## 2. 运行位置

插件是 DSH profile 里的一个普通 **bundle**：profile 声明 `link:` 依赖，`dsh.profile.bundles` 选中它，
包内的 `cordis.patch.yml`（`dsh.bundle.patch`）就作为一层补丁参与组合：

```
DSH 桌面进程
└─ profile  desktop/
   ├─ package.json            dependencies: dsh-workspace-vfs: "link:<源码目录>"
   │                          dsh.profile.bundles: [ … , "dsh-workspace-vfs" ]   ← 选中即接线
   ├─ node_modules/dsh-workspace-vfs → junction → 源码目录
   └─ cordis.patch.yml        用户自己的补丁层（本插件不写这里）
        ↑ 之前应用
   cordis.patch.yml（包内）    本包的 dsh.bundle.patch：
        disable  fs-sandbox / spill-local / bash-sandbox / pwsh-sandbox
        disable  tool-fs-search / tool-pwsh / optional-tool-session-query
        enable   tool-bash
        insert   workspace-vfs{,-fs,-shell,-spill,-search,-access,-routes}
        insert   workspace-vfs-session（挂进 optional-session-search 组）
```

**为什么是 bundle**：DSH 的插件页管理的单位就是 bundle——profile 里声明依赖、`dsh.profile.bundles` 里选中，
包的 `cordis.patch.yml` 在每次启动时应用。这带来两个直接好处：

1. 插件页能看到它，并且能**启用/禁用/移除**（取消选中 => 补丁层消失 => 宿主 provider 自动回来）；
2. 接线随包走，仓库里不再有"往 profile 里写一段受管块"的私有安装协议。

代价是补丁**无条件**应用，所以"包在不在"由 bundles 选中状态保证，而不是 `!!js` 闸门。
安装器（`tools/install.mjs`）只做两件事：声明 `link:` 依赖、把包名追加进 bundles。

**热启用不做交接**：插件页的开关是热重载，旧 provider 的 fiber 还在，`ctx.provide('fs'|'shell'|'spillStore')`
会撞重复注册。`lib/handover.js` 的 `assertFree()` 把这条失败改写成"… is still provided by X … Restart DSH"，
让用户知道该重启而不是去查 bug。冷启动顺序是干净的：先建被禁用的 stock 行（不实例化），再建我们的行。

服务替换一览：

| 宿主缝 | 谁提供 | 插件接管后 |
| --- | --- | --- |
| `ctx.fs` | `fs-sandbox`（原） | `plugin/fs.js` → `WorkspaceFileSystem` |
| `ctx.shell` | `bash-sandbox` / `pwsh-sandbox`（原） | `plugin/shell.js` → `WorkspaceShell` |
| `ctx.spillStore` | `spill-local`（原） | `plugin/spill.js` → `WorkspaceSpillStore` |
| `glob` / `grep` 工具 | agent preset | `plugin/tools-search.js` 在每个 agent scope 里同名遮蔽 |
| 会话检索工具 | `optional-tool-session-query` | `plugin/tools-session.js` 在组内重注册 5 个工具 |
| 侧栏工作区列表 | `ui-workspace` 的 slot | `client.js` 填 `sidebar.workspaces`（priority -1） |

`ctx.subprocess` **不接管**：PTC（`run_code`）靠它起 worker，接管会直接弄坏 run_code。这条缺口在
README 和审计里都明说（记 `unconfined: true`）。

---

## 3. 模块地图

| 文件 | 职责 | 关键导出 |
| --- | --- | --- |
| `index.js` | 服务本体：表、世界缓存、收养、访问链、策略折叠、账本、配额、提交 | `WorkspaceVfs` |
| `lib/paths.js` | 虚拟路径与宿主路径的双向映射、规范化 | `normalizeVPath` `toVirtual` `toHost` `isInsideVPath` `canonicalHostPath` |
| `lib/store.js` | `workspaces.json` 的加载/校验/原子写 | `Store` `normalizeTable` |
| `lib/overlay.js` | 写层：内容目录、墓碑、基准指纹、路径段编码 | `Overlay` `encodeSegment` `decodeSegment` |
| `lib/vfs.js` | 世界实现：`World`（虚拟）与 `HostWorld`（直通） | `World` `HostWorld` `VfsError` |
| `lib/grants.js` | 读矩阵：两向声明归一成有向边、非传递 | `canRead` `grantRead` `revokeRead` `edgeMap` |
| `lib/access.js` | 访问链纯策略：等级、帧、LIFO、天花板 | `planSwitch` `effectiveAccess` `expireSessionFrames` |
| `lib/policy.js` | 工作区策略：命令匹配、隐藏 glob、祖先折叠、影响预览 | `commandVerdict` `isHidden` `effectivePolicy` `commandImpact` |
| `lib/hidden-world.js` | 把"隐藏路径"包成不存在的世界视图（shell 与 runner 共用） | `HiddenWorld` |
| `lib/shell.js` | 虚拟 shell：引号/变量/管道/重定向 + 内置命令 | `VirtualShell` |
| `lib/runner.js` | 受控子进程：白名单、scratch 物化/回写、env allowlist、沙箱、并发、审计 | `Runner` `scrubbedEnv` |
| `lib/quota.js` | 每个工作区 overlay 的字节/文件配额 | `Quota` |
| `lib/audit.js` | JSONL 审计与轮转 | `AuditLog` |
| `lib/session-access.js` | 会话权限纯策略 | `verdictFor` `readableCwdsOf` `describeCaller` |
| `lib/mount-env.js` | 挂载凭据的校验与键导出 | `normalizeMountEnv` `mountEnvKeys` |
| `lib/tool-schema.js` | 工具 `parameters` 必须 object root 的断言 | `assertObjectParameters` |
| `plugin/fs.js` | `ctx.fs` 实现：解析、守卫、进程路径、沙箱模式能力位 | `WorkspaceFileSystem` |
| `plugin/shell.js` | `ctx.shell` 实现：把一条命令行交给世界执行 | `WorkspaceShell` |
| `plugin/spill.js` | `ctx.spillStore` 实现：大结果落进工作区 `/tmp/spill` | `WorkspaceSpillStore` |
| `plugin/tools-access.js` | `workspace_access` / `workspace_policy` / `workspace_ledger` | `apply()` |
| `plugin/tools-search.js` | `glob` / `grep` 的虚拟实现，按 agent scope 注册 | `apply()` |
| `plugin/tools-session.js` | 5 个会话工具，按读矩阵授权 | `apply()` |
| `plugin/routes.js` | 客户端用的 HTTP 路由 + 对账/收养 | `apply()` |
| `client.js` | 侧栏树 + 四个对话框 + 未提交角标 + 当前工作区角标（**发布用 bundle，直接改这里**） | `dsh.client` bundle |
| `tools/install.mjs` | 离线安装：备份 → 声明 link → import 验证 → 迁移旧块 → 选中 bundle | — |
| `tools/verify.mjs` | 从 profile 真实 import 全部入口 | `verifyInstalled` |
| `cordis.patch.yml` | **本包的 bundle 补丁层**：停用宿主 provider、插入自己的行 | `dsh.bundle.patch` |

依赖方向是单向的：`lib/*` 是纯函数/纯策略（不依赖 cordis），`plugin/*` 与 `index.js` 才接触 `ctx`，
`client.js` 完全独立（浏览器 bundle）。这条规则让纯策略可以直接单测。

---

## 4. 一次操作经过哪里

### 4.1 读一个文件

```
工具/会话 → ctx.fs.resolve(path, {cwd})
  ├─ 找 cwd 属于哪个工作区（最长 anchor 前缀，大小写无关）
  ├─ 不在任何工作区 → HostWorld（宿主原样行为）
  ├─ 同工作区 → 自己的 World（可能被访问链设成只读）
  ├─ 别的工区 + 有 grant → 对方的 World，target.readonly = true
  └─ 别的工区 + 无 grant → FS_NOT_FOUND（"不存在"，不是"拒绝"）
→ stat / readText / listDir … 全部落在同一个 target 上
```

路径解析是**唯一寻址方案**：DSH 只存宿主路径（会话 cwd、working directory），所以虚拟世界是投影；
`processPath()` 把 target 折回宿主路径，子进程和 attachment 才找得到文件。

### 4.2 写一个文件

```
ctx.fs.writeText(target, content, expected, signal, sandboxPolicy)
  1 访问链：target.accessReadOnly（本工作区档位是 read）→ FS_PERMISSION_DENIED
  2 跨区只读：target.readonly → FS_PERMISSION_DENIED
  3 沙箱：sandboxPolicy.mode === 'read-only' → FS_PERMISSION_DENIED
  4 版本守卫：createIfAbsent / replaceIfVersion → FS_NOT_OBSERVED / FS_STALE_VERSION
  5 写入目标 World：overlay / ram / 挂载；配额超限 → ENOSPC
```

`expected` 由 DSH 的工具层（`fs/write-intent` 等）算好传进来；**提供方不记录观察**，只执行守卫。

### 4.3 跑一条命令（bash）

```
tool-bash → ctx.shell.execute(spec)
  → WorkspaceShell：用 VirtualShell 解析这条命令行
      ├─ 全是内置命令 → 直接在 World 上跑（不落盘、不需要二进制）
      └─ 含外部命令 → Runner.run()
            ├─ 把 cwd 的虚拟子树物化到 scratch/<ws>/run-*/work
            ├─ sandbox.confine(argv, policy)  ← DSH 的 windows-acl runner
            ├─ spawn（env 只带 allowlist + 显式注入），收集 changed/deleted
            └─ 把变化写回 overlay（挂载源与锚点不动），删除 scratch
  → 结果带 {unconfined, sandbox:{mode,denied,enforcement}} 与审计 runner-run
```

虚拟工作区把 preset **收窄到最多 `workspace-write`**；passthrough 工作区继承 preset。
没有沙箱 provider 时诚实降级为 `unconfined: true` 并审计。

### 4.4 提交 / 丢弃

`commit` 把 overlay 的待提交内容发布到锚点，然后把"待提交基线"重挂到刚写出的字节上：
逐文件比较基准指纹 → 写锚点 → 应用墓碑 → `epoch + 1` 并记 `committedAt`。
**overlay 内容不删**（它就是这个虚拟世界的磁盘），所以提交后 `/diff` 为空、再提交 0 写入，文件仍可读写。
`discard` 清空 overlay 并记 `discardedAt`。细节见 [DATA-MODEL](DATA-MODEL.md#35-提交基线)。

### 4.5 读别的会话

`session_search` / `session_event_*` 先解析**调用者会话**（`exec.agent.session.header.cwd`），
再用同一张矩阵判断目标会话可不可读：自己的会话永远可以；同工作区可以；跨工作区看 `canRead`；
宿主工作区不可被读。搜索只能按 cwd 过滤，所以覆盖的是"可读工作区的锚点根"，
事件级工具（显式 session id）不受此限。

---

## 5. 权限怎么合成

四层，越往下越窄，任何一层都不能放宽上面一层：

```
DSH 权限 preset（人选的：read-only / workspace-write / danger-full-access）
  ∩ 工作区访问链 base（人设的：read / write）
    ∩ 会话临时帧（agent 或人在本回合内的偏移，LIFO，回合结束消失）
      ∩ 工作区策略（命令 deny/allow、路径 hide；子工作区只能继承 + 再收窄）
```

独立于这条链的还有一张**读矩阵（grants）**：它决定 A 能不能读 B，非传递、失败即"不存在"、
宿主工作区不可被读。写权限再按"跨区目标一律只读"落地。

谁能改哪层：

| 层 | 谁改 | 入口 |
| --- | --- | --- |
| preset | 人 | 输入框旁的权限选择器 / `/permission` |
| 工作区 access base | 人 | 侧栏工作区菜单 →「权限与挂载」 |
| 临时帧 | agent 或人 | `workspace_access` 工具 / 面板；升权要审批 |
| 工作区策略 | 人 | 工作区菜单 →「策略」（保存前二次确认） |
| 会话策略帧 | agent | `workspace_policy`（只能更窄） |

---

## 6. 工作区生命周期

**收养判定**（第一次见到某个注册表工作区时）：

```
isNew    = 注册表 createdAt > 插件安装时刻 installedAt
physical = 目录里除插件标记外还有东西
host     = !isNew || physical     → kind: 'passthrough'（读写直接落盘）
否则                                → kind: 'virtual'（overlay 世界）
```

理由：把"已经有文件的目录"当虚拟世界会把它原有文件全藏起来；只有我们自己建的**空目录**才适合做世界。

| 入口 | 谁 | 做什么 |
| --- | --- | --- |
| `POST /create` | agent / 侧栏 | 在父锚点下按名字建目录 → 注册表 create → 写入表 + 默认授权（父读子） |
| 「物理磁盘创建」 | **仅人** | OS 选择器 → 宿主 workspace 网关（`/create` 拒绝带 path 的请求） |
| 惰性收养 | 自动 | 某路径第一次过 `ctx.fs` 时登记 |
| 主动收养 | `/state` | 把注册表里所有工作区收养一遍，面板/授权列表才完整 |
| 对账删除 | `/state` | 注册表没有的行删掉，悬空 grant 引用清掉 |

---

## 7. 客户端表面

- 填 `sidebar.workspaces`（single slot），整棵工作区树自己渲染：父子缩进、会话行、折叠、拖拽排序；
- 四个对话框：**新建子工作区**、**权限与挂载**、**工作区策略**、**决策账本**；
- 权限面板是唯一提交入口：挂载、授权、访问模式、diff（逐文件 +/~/−）、提交/丢弃；
- **未提交角标**：轮询 `GET /pending`（5s + 焦点/可见性/会话列表变化触发，`no-store`），
  有改动的行显示「N 未提交」，点开就是同一个权限面板；
- 物理（passthrough）工作区在行内标「物理」，hover 说明"读写直接落盘，没有文件权限隔离"；
- **当前对话角标**：当前会话所在的工作区行显示 `当前 · 物理/虚拟 · 可写/只读`（有临时帧时加 `· 临时`）。
  归属由 `currentSessionId()` 推出，切换对话时角标跟着换行；内容来自 `GET /state` 的
  `kind` / `effectiveAccess` / `temporary`，改访问档位或撤销临时帧后立刻刷新。

**DSH 0.3 会话面板**（右上角）里有两节：

| 节 | 槽位 | 内容 |
| --- | --- | --- |
| 工作区 | `conversation.session.panel.section`（id `workspace-vfs`） | 一行 `工作区名 + 药丸（当前 · 物理/虚拟 · 可写/只读）`，下面 `本区可读：…`（`可读本区` 非空时才显示） |
| 智能体状态 | 同槽位（id `workspace-vfs-agents`） | 最多 7 条、按工作区分组的会话列表（当前会话置顶），点击切换；右侧是 agent 状态：黄点=等审批、绿点=运行中、红点=失败、★=完成（读过也常亮）。没有可报状态的行不设标记。代理树不再渲染 |

两节都读 `GET /panel?sessionId=`（每次打开/切换会话一次，`no-store`）；`sessionQuery` 不可用时
`agents` 为 `null`，智能体状态节整块不渲染。状态来自宿主 `uiSession.sessionStatus`
（`pendingInteraction` / `running` / `completionUnread` + `completionFailed`）。宿主的 unread 标记在读掉后
会清零，所以"完成/失败"由客户端记住（`localStorage`，键 `dsh.workspaceVfs.agentOutcome.v1`）并
在下一次运行/等审批时清除，星标因此能常亮。点击跳转用 `uiWorkspace.openSession`（回退 `sessions.open`）。

`client.js` 是发布用 bundle（没有构建链），改完 **F5** 生效。

---

## 8. 边界：什么被强制，什么只是说明

| 缝 | 状态 | 说明 |
| --- | --- | --- |
| 文件读写 | ✅ 强制 | 所有路径过同一个解析器；未授权 = 不存在 |
| bash / pwsh 命令 | ✅ 强制 | 走工作区 shell + runner；策略拒绝发生在执行前 |
| 大结果溢出 | ✅ 接管 | 落进生产会话所在的工作区 |
| 进程隔离 | ✅ Windows | 委托 DSH 的 ACL 受限令牌；无 provider 时诚实标 unconfined |
| `run_code`（PTC） | ❌ 宿主 | 经 `ctx.subprocess`，按设计不接管，审计标 `unconfined` |
| passthrough 工作区 | ⚠️ 无文件隔离 | 读写直接落盘；访问链、策略、授权仍然生效 |
| 网络 | — | 不在本插件范围，由 DSH 侧策略负责 |
| POSIX | ⚠️ 未验证 | 路径/大小写/盘符逻辑按 Windows 写的 |

---

## 9. 质量面

- **181 条断言，9 个文件，无框架**：纯策略单测 + 真服务 smoke + 客户端 bundle 纯函数；
- 关键行为都有真机验证记录（沙箱 EPERM、只读 preset 拦截文件写、溢写落盘、策略拒绝、挂载凭据注入等）；
- 工具 schema 单独测形状：`parameters` 必须是 JSON Schema object root。

---

## 10. 已知限制（别当 bug）

1. **`fs.writeBytes` 未实现**：宿主基类默认拒绝（`FS_IO_ERROR`）。今天随包没有消费者调用它，
   但第三方/后续的附件、文档物化会拿到"这个 provider 不能写字节"。
2. **`run_code` 不在世界内**：PTC 的 worker 经 `ctx.subprocess`，审计 `unconfined`。
3. **Job 的内存/活动进程数上限**没做：沙箱只提供 kill-on-close，需要 native/FFI。
4. **POSIX 未验证**。
5. **会话帧、决策账本、临时权限都是内存态**：DSH 重启即清；durable 记录在 `audit.log`。
6. **HTTP 路由默认要认证**：浏览器带 cookie 正常，命令行 `curl` 会 401。
