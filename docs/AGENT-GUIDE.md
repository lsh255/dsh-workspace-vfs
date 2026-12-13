# 施工手册（给 agent）

> 只写"怎么做"。命令可直接复制执行；规则是硬性的，违反会导致 DSH 起不来或权限失效。
> 先读 [ARCHITECTURE](ARCHITECTURE.md) 了解结构，改数据形状前读 [DATA-MODEL](DATA-MODEL.md)。

---

## 0. 开工顺序

1. 读 [HANDOVER](HANDOVER.md) 的"30 秒状态"，确认版本、分支、测试数、待办。
2. 跑一次基线：`node test/run.mjs`（以及其余八个文件，见 §2）。
3. 只改你要改的那一层（见 §4），改完按 §9 验证。

---

## 1. 硬规则

| # | 规则 |
| --- | --- |
| R1 | 宿主侧代码（`index.js`/`lib`/`plugin`）改完 **必须重启 DSH**；只有 `client.js` 可以 F5。 |
| R2 | 改 profile 的依赖或 `dsh.profile.bundles` **只能在 DSH 完全退出后**用 `node tools/install.mjs`；不要手改 profile、不要在运行时切换 bundle。 |
| R3 | 任何工具 `parameters` 必须是 **JSON Schema object root**（`{type:'object', properties:{…}}`），注册前由 `lib/tool-schema.js` 断言；改完先跑 `node test/schema.mjs`。 |
| R4 | 纯策略写进 `lib/`，不要 import cordis；需要 `ctx` 的写进 `plugin/` 或 `index.js`。 |
| R5 | 权限只许收窄：子工作区 ≤ 父；会话帧 ≤ 工作区；策略只做减法。不要新增任何"能放宽"的入口。 |
| R6 | 跨工作区读一律只读；未授权一律 `FS_NOT_FOUND`（不是 `FS_PERMISSION_DENIED`）。 |
| R7 | 新增/修改服务替换或工具注册后，同步改包内 `cordis.patch.yml`，并跑 `node tools/install.mjs --check`。 |
| R8 | 一个提交只做一件事；提交前九个测试文件全绿；文档与实现同一次提交更新。 |
| R9 | 不接管 `ctx.subprocess`。`run_code` 保持宿主并审计 `unconfined`。 |
| R10 | 不把宿主机密写进世界：子进程环境只来自 allowlist + 显式注入；凭据只以键名进审计。 |

---

## 2. 环境与命令

| 项 | 值 |
| --- | --- |
| 源码 | `D:\AI\DSH_workspace\build\dsh-workspace-vfs` |
| 安装 | profile `node_modules/dsh-workspace-vfs` → junction → 源码目录 |
| 接线 | 包内 `cordis.patch.yml`（`dsh.bundle.patch`）+ profile 的 `dsh.profile.bundles` 里的包名 |
| 数据 | `~/.dsh/storages/dsh-workspace-vfs/`（表、overlay、审计、scratch） |
| 宿主 | DSH 0.3.0-rc.1（`resources/app.asar` 里有源码可查） |

```sh
# 全量测试（九个文件，无框架）
node test/run.mjs && node test/shell.mjs && node test/runner.mjs && node test/smoke.mjs \
  && node test/session.mjs && node test/search.mjs && node test/schema.mjs \
  && node test/client.mjs && node test/policy.mjs

# 安装/接线是否还健康（DSH 运行时只读；--force 只跳过"DSH 在运行"的闸门）
node tools/install.mjs --check

# 运行时状态（浏览器 cookie 才能通过鉴权；命令行 curl 会 401）
curl -s http://127.0.0.1:<port>/dsh-workspace-vfs/state
```

审计与宿主数据：`~/.dsh/storages/dsh-workspace-vfs/audit.log`、
`~/.dsh/storages/workspace.json`、`~/.dsh/profiles/desktop/package.json`（依赖与 bundles）。

---

## 3. 一次改动的标准流程

1. **定位层**：纯策略（`lib/`）/ 服务或缝（`plugin/`、`index.js`）/ 客户端（`client.js`）/ 接线（包内 `cordis.patch.yml` 或 profile 的 `dsh.profile.bundles`）/ 文档。
2. **先写测试**（`test/run.mjs` 纯函数；`test/smoke.mjs` 真服务；`test/schema.mjs` 工具形状）。
3. 跑对应文件，再跑全量。
4. 需要 DSH 侧生效的，请用户重启；只改 `client.js` 的，请用户 F5。
5. 重启后按 §9 做一次真机验证，把证据（审计行、错误文案）写进回复。
6. 更新 [DATA-MODEL](DATA-MODEL.md)（形状变了）或 [ARCHITECTURE](ARCHITECTURE.md)（行为变了），提交。

---

## 4. 代码放哪里

| 你要写的东西 | 位置 | 约束 |
| --- | --- | --- |
| 纯策略/匹配/规范化 | `lib/<name>.js` | 不 import cordis；导出纯函数；`test/run.mjs` 覆盖 |
| provider 实现（fs/shell/spill） | `plugin/<name>.js` | 实现宿主服务契约（§7）；导出 `name` / `inject` / `apply` |
| 服务本体（表/世界/缓存/账本） | `index.js` 的 `WorkspaceVfs` | 状态只在服务里；`ready` 之后才可读表 |
| 工具 | `plugin/tools-*.js` | 注册前 `assertObjectParameters`；`execute(args, exec)` 里用 `ctx` |
| HTTP 路由 | `plugin/routes.js` | 只做 IO 与校验，业务调 `svc.*`；错误统一抛给外层 |
| 浏览器 UI | `client.js` | 发布 bundle，无构建链；改完 F5 |
| 安装/接线 | `tools/*.mjs` | 只读 profile 或走事务；不要 import 运行时 |
| 测试 | `test/*.mjs` | 无框架；`node:assert`；纯函数优先 |

---

## 5. 服务与工具注册规范

**插件模块形状**：

```js
export const name = 'workspace-vfs-fs'      // cordis 插件名
export const inject = ['workspaceVfs']      // 依赖的服务（缺失则不激活）
export function apply(ctx, config) { … }    // 注册服务/工具/路由
```

**服务提供**：`ctx.provide('fs' | 'shell' | 'spillStore', instance)`（老 cordis 用 `ctx.reflect.provide`）。
一个 context 里同名服务只能有一个，重复注册会抛错。

**工具注册**：

```js
ctx.tools.register({
  name: 'workspace_access',
  description: '…',                    // 给模型看的一句话
  parameters: { type: 'object', properties: {…} },   // 必须 object root
  output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: value }] },
  timeoutMs: 120000,
  async execute(args, exec) { … },     // exec: { agent, session?, callId, signal, … }
})
```

- 需要**遮蔽宿主同名工具**（`glob`/`grep`/会话工具）时，在 `agent/created` 里用 `agent.ctx.tools.register`
  注册到 agent scope；scoped 注册随 agent 销毁自动注销，且遮蔽祖先层。
- 需要**按 agent 禁用**某工具（如 `pwsh`）时用 `agent.ctx.tools.restrict({ deny: ['pwsh'] })`，并容忍
  "unknown tool"（组合里没有该行时抛这个错，属正常）。
- 全局注册只作兜底；能被 preset 遮蔽，所以不要只依赖它。

---

## 6. 接线（bundle）

这个包是一个 **DSH bundle**：接线随包走，不写进 profile 的补丁层。

1. `package.json` 声明 `dsh.bundle.patch: "./cordis.patch.yml"`；客户端的 `dsh.client` 保持独立声明。
2. 包内 `cordis.patch.yml` 是唯一的接线事实：停用宿主 provider 行、启用 `tool-bash`、插入本包的行。
   它只在 profile 的 `dsh.profile.bundles` 选中本包时应用；取消选中，宿主 provider 自动回来。
3. 行 id 保持稳定（`workspace-vfs`、`-fs`、`-shell`、`-spill`、`-search`、`-access`、`-routes`、`-session`）；
   会话工具行必须 `insert` 在 `optional-session-search` **组内**（该组隔离了 `sessionQuery` 服务）。
4. 本包必须排在它要停用的行所属 bundle 之后（`dsh-base`、`dsh-web-app`、`dsh-experimental-session-search`）；
   安装器把包名**追加**到 bundles 末尾，满足这个顺序。
5. 安装/修复：`node tools/install.mjs`（DSH 退出后）。它只做四件事：声明 `link:` 依赖（已 link 时跳过 pnpm）、
   就地重建 junction、把包名追加进 bundles、把旧版本留下的受管块从 profile 补丁里迁走（保留用户自己的行）。
   `--check` 只读，报告 `linked / selected / legacy`。
6. 不写 profile 的 `cordis.patch.yml`，不提供 `.cmd` 启动器；需要开关就在插件页启用/禁用。
7. **这个 bundle 替换服务（`ctx.fs` / `ctx.shell` / `ctx.spillStore`），属于"换心脏"**：只能用重启完成启用或升级。
   插件页的开关是热重载，旧 provider 的 fiber 还活着，`ctx.provide` 会撞重复注册；`lib/handover.js` 的
   `assertFree()` 会把那条消息改写成"… is still provided by X … Restart DSH"，这是有意的安全拒绝，不是 bug。
   流程是：退出 DSH → `node tools/install.mjs`（或改完代码）→ 启动。冷启动时被禁用的 stock 行不会实例化，
   交接是干净的。

---

## 7. 宿主契约（DSH 0.3.0-rc.1）

改 provider 或工具前对照这张表，**签名以宿主源码为准**（`resources/app.asar` → `dsh/node_modules/@deepseek-ai/*/src`）。

### 7.1 `ctx.fs`（`FileSystem`）

必须提供：`resolve` `processPath` `processPathFromHostPath` `fileUrl` `contains` `stat` `lstat`
`readText` `streamText` `readBytes(target, signal, maxBytes)` `readByteRange` `listDir`
`writeText` `editText` `patchText` `deleteFile` `moveFile` `watch`，以及能力位
`get sandboxMode()`（返回部署的沙箱档；没有策略服务时返回 `undefined`）。

- `writeText/editText/patchText/deleteFile/moveFile` 的最后一个参数是 `sandboxPolicy`；
  `mode === 'read-only'` 必须在写之前拒绝（`FS_PERMISSION_DENIED`）。
- `expected` 是调用方算好的写意图（`createIfAbsent` / `replaceIfVersion`），提供方只执行守卫。
- **不要**自己发 `fs/write-intent` 之类事件：那是消费者（工具层）发的，提供方只做守卫。
- `writeBytes(target, data, expected, signal, sandboxPolicy)` 是基类默认实现（拒绝 `FS_IO_ERROR`）；
  要实现就按"原样字节、无 diff 基础"写。
- 错误用 `code` 携带稳定码：`FS_NOT_FOUND` `FS_NOT_DIRECTORY` `FS_NOT_REGULAR_FILE` `FS_TOO_LARGE`
  `FS_PERMISSION_DENIED` `FS_IO_ERROR` `FS_STALE_VERSION` `FS_NOT_OBSERVED` `FS_AMBIGUOUS_EDIT`
  `FS_EDIT_NOT_FOUND` `FS_PATCH_MISMATCH` `FS_SAME_TARGET`。

### 7.2 `ctx.shell`

`resolve(request) -> ShellExecSpec`、`execute(spec) -> Promise<ShellExecution>`；
`get sandboxMode()` 可选。执行句柄要提供 `status / exitCode / readOutput() / result() / kill()`，
`result()` 的形状是 `{exitCode, signal, timedOut, aborted, stdout:{text,truncated}, stderr:{…}, sandbox?}`。

### 7.3 `ctx.sandbox`

`confine(argv, {mode, workspaceRoot, additionalWritableRoots?, sessionId?}, signal) -> {argv, enforcement, denialSignatures, runnerFailureRules}`。
provider 自身 fail-closed（`SANDBOX_UNAVAILABLE` / `SANDBOX_PREPARATION_FAILED`）。
本插件在无 provider 时诚实降级为 `unconfined`，由 `runner.requireSandbox` 控制是否改为失败。

### 7.4 其它服务与事件

| 名字 | 契约 |
| --- | --- |
| `ctx.sessions.get(id)` | 返回 **Session**（`.header` 里是 `{id, cwd}`），不是 `{session}` |
| `ctx.sessionQuery` | `filterSessions` `readTitleSnapshots` `listSessions` `searchSessions` `searchEvents` `traceSession` `traceEvent` `readEvent` |
| `ctx.workspaceRegistry` | `list()` 返回 `{id, path, title, createdAt}`；`create(path)` |
| `ctx.approval` | `request({agent, toolName, callId?, reason, displayReason, signal?}) -> 'allowed-once' \| …` |
| `ctx.tools` | `register(definition)`；agent scope 里同名遮蔽祖先；`restrict({deny})` |
| `ctx.webServer` | `register({kind:'prefix'|'exact', path, handler})`；**默认要认证**（浏览器 cookie） |
| `agent/created` | 载荷 `{agent, source?}`；`agent.ctx` 是 agent scope |
| `session/event` | `(session, event)`；`turn/end` 时清临时帧 |
| `exec`（工具参数） | `{agent, session?, callId, name, arguments, signal, definition, parent?}`；**没有** `exec.session` |

---

## 8. 安全不变量

| # | 不变量 |
| --- | --- |
| I1 | 虚拟工作区的写只进 overlay；磁盘只有 `commit` 或 `host:true` 才变 |
| I2 | 一个工作区一个世界：`/` = 自身，`/mnt/<name>` = 挂载，`/tmp` = 内存 |
| I3 | 未授权 = 不存在（`FS_NOT_FOUND`），不泄漏存在性 |
| I4 | 读矩阵有向、非传递、未知 id fail-closed |
| I5 | 跨工作区读一律只读 |
| I6 | 宿主工作区不可被读（但可以读被授权的虚拟目标） |
| I7 | 访问链 base 是天花板；降权自由，升权要人批准且只活到回合结束 |
| I8 | 临时帧活不过 `turn/end` |
| I9 | 插件缺席 = 宿主照旧（取消 bundle 选中或移除依赖，补丁层整体消失） |
| I10 | 工具 `parameters` 一律 JSON Schema object root |

---

## 9. 验证：三类改动怎么证

**A. 纯策略（`lib/`）**：`node test/run.mjs`（必要时补一条断言），不需要重启。

**B. 宿主侧（`index.js`/`plugin/`）**：全量测试 → 请用户重启 → 真机验证并给出证据：

| 改动 | 怎么验 |
| --- | --- |
| `ctx.fs` 写守卫 | 让用户在输入框切 `read-only`（`/permission read-only`），`write` 一个**新**文件应报 `file access denied under read-only mode`，切回后能写 |
| 沙箱能力位 | 带 `sandbox_permissions` 的 `write` 若被接受，说明 `ctx.fs.sandboxMode` 非 `undefined` |
| 命令执行 | `bash` 里 `pwd` 应落在 `…/scratch/<wsId>/run-*/work`；`runner-run` 审计有对应行 |
| 策略拒绝 | 设 `deny: ['rm*']` 后跑 `rm` → exit 126，审计 `policy-denied` |
| 隐藏路径 | 设 `hidePaths: ['*.env']` 后 `read`/`ls` 都看不到，审计 `policy-hidden` |
| 溢写 | 让一次工具输出超过 12.5k tokens（例如 ~80KB 随机 base64），应返回 `Full formatted result stored at: /tmp/spill/…` 且文件真实存在；审计不应新增 `spill-unowned` |
| 提交 | `POST /commit` 后 `GET /diff` 为空，再提交 `written=0` |

**C. 客户端（`client.js`）**：`node test/client.mjs` → 请用户 F5 → 看侧栏树、四个对话框、未提交角标。

---

## 10. 文档与提交

- 改数据形状 → 更新 [DATA-MODEL](DATA-MODEL.md)；改行为/模块 → 更新 [ARCHITECTURE](ARCHITECTURE.md)；
  改施工规则 → 本文件；改分支/层级 → [GIT-AND-LAYERS](GIT-AND-LAYERS.md)。n- 发版、改兼容区间、打 tag → [VERSIONING](VERSIONING.md)；发布类改动只碰版本与三处状态文档。
- 交接状态（版本、测试数、待办、验证记录）只写在 [HANDOVER](HANDOVER.md)。
- 文档用中文、表格优先、能指到文件就指文件；不放"踩坑故事"，只放规则与命令。
- 提交信息第一行写"做了什么"，正文写"为什么 + 影响面 + 测试数"。
