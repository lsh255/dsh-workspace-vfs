# dsh-workspace-vfs

Workspace nesting with an explicit read matrix, over a virtual filesystem.

> 文档索引：[docs/README.md](docs/README.md) ·
> [架构](docs/ARCHITECTURE.md) · [抽象](docs/ABSTRACTION.md) · [踩坑](docs/PITFALLS.md) ·
> [交接](docs/HANDOVER.md) · [实施流水](docs/HISTORY.md) · [下个会话交接](docs/TRANSFER.md)

Inspired by [dsh-workspace-nest](https://github.com/CIBUDAYI3906/dsh-workspace-nest)
(MIT) for the sidebar tree, and by [Mirage](https://github.com/strukto-ai/mirage)
for the capability model: a workspace is a set of mounts plus a permission
document, not a directory the agent can walk freely.

## 目录

- [隔离边界（先读这一节）](#隔离边界先读这一节)
- [What it does](#what-it-does)
- [Session history](#session-history)
- [Installing](#installing)
- [Storage](#storage)
- [The access chain](#the-access-chain)
- [The client half](#the-client-half)
- [Honest limits](#honest-limits)
- [Tests](#tests)

## 隔离边界（先读这一节）

| 能力 | 是否隔离 | 说明 |
|---|---|---|
| `read` / `write` / `edit` / `apply_patch` | ✅ 完全隔离 | 走 `ctx.fs`，授权矩阵与 overlay 全部生效 |
| `listDir` / `stat` / 目录浏览 | ✅ 完全隔离 | 未授权 = 不存在（`no such file`），不是拒绝 |
| 会话历史（`session_search` 等 5 个工具） | ✅ 隔离 | 与文件用同一张矩阵（见下文「Session history」） |
| `glob` / `grep` | ✅ 完全隔离 | 本插件的虚拟实现，按 agent scope 注册，遮蔽 preset 的宿主 ripgrep |
| `bash`（Windows 上也是它跑命令） | ✅ 隔离（Windows ACL 受限令牌） | 走 `ctx.shell` → 工作区 world：内建命令 + 受控 runner（scratch、env allowlist、只回写 overlay）；有 `ctx.sandbox` 时子进程只能写 scratch/私有临时目录，越界写被拒；审计带 `sandbox` |
| `pwsh` | ⚠️ 不再提供 | 工作区 shell 是 POSIX 命令语言，`tool-pwsh` 由托管块停用（见「Honest limits」） |
| `run_code` | ❌ 宿主 | PTC 走 `ctx.subprocess`，刻意不接管，审计标 `unconfined` |
| 命令与路径策略（工作区） | ✅ 强制 | 工作区策略：命令前缀/通配 `deny`/`allow`、路径 `hide`（glob）；只能收窄 DSH 上限，子工作区继承且只能更窄 |
| 直通磁盘工作区（passthrough） | ❌ 不隔离（显式） | 收养"已有内容"的物理目录时 `kind:'passthrough'`：读写直接落盘、无 overlay/commit；访问链与策略仍生效；侧栏标「直通」 |

### `glob` / `grep` 为什么能隔离

这两个工具由 agent preset 在**会话 scope** 里注册；DSH 的规则是
**scoped 工具遮蔽全局**，所以只在全局层注册的实现永远轮不到。

本插件因此监听 `agent/created`，用 `agent.ctx.tools.register` 把虚拟实现注册进
**每个 agent 自己的 scope**：它比 preset 那层更近，按「近者遮蔽」生效，并随
agent 销毁自动注销。`execute()` 走 `ctx.fs`，与读写工具共用同一套路径解析、
授权矩阵和只读规则。

于是子工作区里 `glob`/`grep`：

- 只能看到本世界的 overlay 与已授权视图，读不到父工作区的字节；
- 返回**世界内相对路径**，而不是宿主绝对路径（宿主路径喂不回 `ctx.fs`）；
- `path: '..'` 之类的越界会夹到世界根，不会跑到锚点外面。

`bash`/`pwsh` 已走工作区执行器（有 `ctx.sandbox` 时受限、没有时审计标 `unconfined`）；`run_code`（PTC）仍是宿主，见「Honest limits」。

### 工作区策略（命令与路径）

每个工作区可以带一份**只能收窄**的策略：

- **禁止的命令**：按命令行前缀/通配匹配（`git push*`、`rm*`），命中即拒绝（exit 126），**不会弹审批**；
- **只允许的命令**：可选；留空表示上限内全部允许，非空时不在列表里的命令一律拒绝；
- **隐藏的路径**：glob（`/secrets/**`、`*.env`）；隐藏即**不存在**——read/write/glob/grep 都看不到，连 `stat` 都失败。

子工作区的有效策略 = 父级规则的并集 + 允许列表的交集，因此**子工作区只能更窄**。保存前界面会弹二次确认，列出"最近运行里有多少条会被拦下、哪些路径会不可见"；策略只作用于文件与 shell 两个缝，`run_code` 不在其中。命令拒绝和隐藏命中都会写审计（`policy-denied` / `policy-hidden`），但返回值仍是"不存在"。

会话还可以用 `workspace_policy` 进一步收窄（只能加限制、回合结束即消失）。命令拒绝与审批请求会进入**决策账本**：agent 的 `workspace_ledger` 只读，pending 由人通过侧栏「决策账本」或 `POST /ledger/answer` 回答。

挂载可以携带**凭据**（`KEY=VALUE`），只在命令的 cwd 落在该挂载 `/mnt/<name>` 内时注入子进程；状态接口只回显键名、审计只记键，值不会出现在 `/state`、审计或会话日志里。

## What it does

* **Nested workspaces** derived from directory ancestry, exactly like nest.
* **An explicit read matrix**: every workspace declares which workspaces may
  read it (`readableBy`) and which it may read (`canRead`). The parent may read
  a new child by default; the child may not read the parent. There is no
  transitivity: A reading B and B reading C does not give A access to C.
* **A virtual world per workspace**:
  * `/` is the workspace overlay. Writes never touch the anchor directory.
  * `/mnt/<name>` is a mounted host directory. `read` mounts are read-only;
    `overlay` mounts read through to the host but capture writes in the overlay.
  * `/tmp` is ram, discarded when the process ends.
  * `/peers/<workspace>` is another workspace's world, read-only, and only
    present when the matrix grants it. An ungranted peer is absent, not
    denied.
* **Commit is explicit**: `commit` writes the overlay into the anchor directory;
  `discard` throws the overlay away. Nothing reaches the host disk otherwise.
* **A controlled runner**: commands outside the builtin set run in a scratch
  directory under `~/.dsh/storages/dsh-workspace-vfs/scratch`, are killed on
  timeout, have their changes collected into the overlay, and the scratch
  directory is deleted on every path (plus a sweep at startup).

## Session history

DSH stores one host cwd per session, and the stock session-query tools
authorize a target by **exact cwd equality**. Because every workspace maps to
its own anchor directory, a parent workspace could never read the conversation
of a child workspace.

`plugin/tools-session.js` re-registers the same five tools
(`session_search`, `session_event_search`, `session_trace`,
`session_event_trace`, `session_event_read`) and asks the **same matrix** the
filesystem asks:

| caller | target | verdict |
|---|---|---|
| own session | — | allowed |
| any session in the same workspace | — | allowed (identical to the stock rule) |
| granted workspace | — | allowed, and audit-logged as `session-cross-read` |
| ungranted workspace | — | `session target is outside the caller workspace` |
| anything | host-backed workspace | refused (nothing reads a host world through the matrix) |

`session_search` has one inherited limitation: the query service filters by
exact cwd, so it searches the caller's cwd plus the **anchor root** of every
readable workspace. Sessions created in a subdirectory of a workspace are not
covered — the stock tools have the same limitation. The event and trace tools
take an explicit session id and resolve it through the workspace table, so they
do not share it.

It also matches **session titles**, not just message text: the sidebar makes a
session title selectable (and the session menu copies a reference as
`title · workspace title`), so the intended workflow is to paste that reference
into another conversation and ask about it. When the title was renamed, or the
model-generated title never appears verbatim in a message, content search alone
would miss it; the tool folds the readable sessions' titles in one bounded batch
and reports a `Title match` entry with the session id, ready for
`session_event_search`.

Titles are not unique — a re-imported conversation or a copied title can exist in
two workspaces. Every hit therefore names its `Workspace:` (the workspace **title**,
never the physical anchor) and `Created:` time, and
`session_search({ query, workspace })` narrows the search to one workspace: the
param accepts its exact title or a host path inside it. An unknown address, a
title shared by several workspaces, or an unreadable workspace is an error
instead of a silent broad search.

**Session identity is the session's own cwd, not its working directory.** A
subagent spawned with a different `cwd` keeps its parent session's identity, so
a subagent working inside `vfs-demo` can still read the conversation of the
session that spawned it (measured: allowed, no `session-cross-read` entry,
because both sessions belong to the parent workspace). That is intended — a
subagent is not an isolation boundary, and the parent delegated the work.
Isolation applies between sessions created in different workspaces.

**Wiring note.** These five tools must be inserted as a **child of the
`optional-session-search` group**, not as a sibling:

```yaml
- id: optional-session-search
  insert:
    - id: workspace-vfs-session
      name: dsh-workspace-vfs/tools-session
```

That group declares `isolate: { sessionQuery: true }`, so the
`sessionQuery` service exists **only inside it**; a plugin registered outside
the group can never inject one and its `apply` would never run.

## Installing

> **Quit DSH completely first.** The profile patch is hot-reloaded, and a hot
> reload of core fibers can permanently kill `sessionController`
> (`gateway/service-unavailable`, turns stuck forever) — see
> [deepseek-harness discussion #11492](https://github.com/deepseek-ai/deepseek-harness/discussions/11492).
> The GUI plugin manager's hot "enable" has the same problem.

```
1. tray -> Quit, and check that no "DeepSeek Harness.exe" process is left
2. double-click INSTALL.cmd   (or: node tools/install.mjs)
3. start DSH
```

`INSTALL.cmd` is one transaction, and it refuses to run while DSH is up:

1. backs up `package.json`, `pnpm-lock.yaml` and `cordis.patch.yml`;
2. declares the package as a **profile dependency** (`pnpm add link:<this dir>`)
   and links it into `node_modules`;
3. **imports every entry point from the profile** and aborts if one fails;
4. only then writes the managed block into `cordis.patch.yml`.

```
node tools/install.mjs --check    # verify only, change nothing
node tools/profile-patch.mjs status
node tools/profile-patch.mjs enable      # rewrite a stale block
node tools/profile-patch.mjs disable     # back to the stock providers
node tools/profile-patch.mjs verify
```

### Why it is a dependency and not a bundle

This used to be installed by copying the package into
`node_modules\dsh-workspace-vfs` and appending a bundle patch. That failed
twice, and the second failure was an outage:

* the copy was **not** in `package.json`, so it was an *extraneous* package;
* any pnpm run in the profile reconciles `node_modules` against the manifest and
  **deletes extraneous packages** — installing an unrelated plugin in the GUI did
  exactly that;
* the profile patch still disabled `fs-sandbox`, and the replacement it named no
  longer existed, so DSH started with **no `ctx.fs` at all**: sessions could not
  be opened.

Two independent guards now make that impossible:

* the package is a declared `link:` dependency, so pnpm keeps it;
* every row of the managed block is gated with `!!js`, e.g.

  ```yaml
  - id: fs-sandbox
    disabled: !!js 'process.getBuiltinModule("node:fs").existsSync("<profile>/node_modules/dsh-workspace-vfs/package.json")'
  ```

  If the package is missing, the probe is `false`, the stock providers stay
  enabled, and the plugin is simply inactive. Losing the plugin costs you the
  plugin, not the app.

The package deliberately does **not** declare `dsh.bundle` any more, so the
Plugins page cannot enable it a second time: a second, ungated copy of these
rows would double-register the `fs` provider.

## Storage

```
~/.dsh/storages/dsh-workspace-vfs/
  workspaces.json      grants, mounts, anchors
  overlay/<wsId>/      the virtual write layer
  state/<wsId>/        tombstones and base fingerprints
  scratch/<wsId>/<run> controlled runner scratch (deleted after each run)
  audit.log            JSONL: creates, grants, runs, commits, skipped writes,
                       cross-workspace session reads
```

## The access chain

A workspace is writable by default. It can also be **read-only**, in which case
every write that goes through `ctx.fs` fails with

```
FS_PERMISSION_DENIED: workspace access is read-only: /notes.md
  (switch it back with the workspace_access tool or the permissions panel)
```

while reads, listings, `session_search` and the chat tools keep working.

The level is a **chain**, not a switch:

* `access` on the workspace record is the **base**. Only a person changes it,
  from the permissions panel; doing so clears the temporary chain.
* A switch away from the base **pushes** a frame; a switch back towards it
  **pops** one. Reverting is therefore LIFO, one level per step, and every frame
  remembers who pushed it, for which session, and why.
* **The base is the ceiling.** No agent-initiated switch may leave the effective
  level above the base. Lowering is free; raising above the base asks the user
  through the host approval service and still ends with the turn.
* **A temporary switch ends with the turn.** The service listens for
  `turn/end` and drops every frame that session pushed, so an elevation cannot
  outlive the work that needed it.

The agent-facing half is the `workspace_access` tool (`mode`, `action`,
`reason`), and it only ever addresses **the caller's own workspace** — an agent
must not be able to change what another workspace may do.

```
workspace_access({ mode: 'read' })                    -> free, one turn
workspace_access({ mode: 'write', reason: '...' })     -> approval if above base
workspace_access({ action: 'revert' })                -> unwind one frame
```

### Adopting a workspace

A workspace enters this plugin the first time a path inside it is resolved
through `ctx.fs` — except that `GET /state` now also adopts every workspace the
host registry lists, so a folder created by the sidebar appears in the panel and
in the grant lists immediately instead of after someone touches it.

Adoption decides the world from two facts: when the host created the workspace,
and whether the folder already holds files. A folder with content becomes a
**host passthrough** (the plugin sees exactly what is on disk); an empty one
becomes a virtual world.

### Deleting a workspace

DSH's own workspace list is the authority on which workspaces exist. Deleting a
workspace there sends this plugin no event, so the route table reconciles on
every `GET /dsh-workspace-vfs/state`: every row the registry no longer lists is
dropped from `workspaces.json`, and grant references to it are stripped from the
workspaces that remain (audited as `workspace-pruned` / `grants-pruned`).

The reconcile refuses to act on a registry that looks unusable — absent, not an
array, empty, or sharing no id with the table — so a half-loaded list can only
cost a stale row, never a deleted workspace.

The anchor directory and `overlay/<id>/` are **not** touched: delete them
yourself once you are sure the overlay content is not needed.

## The client half

`client.js` fills the `sidebar.workspaces` slot, so the sidebar is a tree of
workspaces derived from directory ancestry. Two surfaces beyond the tree:

* **Create sub-workspace dialog**: name, then
  * **mount buttons** (`挂载目录（只读）` / `挂载目录（覆盖写）`) that call the
    host directory picker and queue a mount;
  * **谁能读我** (`readableBy`) and **我能读谁** (`canRead`) checkbox lists over
    the registered workspaces, plus a direction summary;
  * the parent is always granted read access to the new child;
  * a nested row is labelled with the workspace's **title**, falling back to its
    path segment below the parent only when it has none — otherwise a workspace
    named `demo2` over the folder `test2` would keep reading "test2";
  * **物理磁盘创建** (the footer button) registers an existing folder from the
    physical disk instead, picking it with the system dialog. It builds no mount
    and no grant — the content is whatever is on disk — and it is **human only**:
    it calls the host's own workspace-create gateway, and `POST /create` rejects
    a `path` so an agent can only ever create a virtual child by name. A folder
    that already holds files is adopted as a **host passthrough** — no overlay,
    no commit, the workspace is exactly what is on the disk — while an empty one
    becomes a virtual world. The folder supplies only the path: the name typed
    in the dialog is applied as the workspace title before the session that
    adopts it opens, and `/state` shows the registry's title so a rename made
    anywhere else shows up too.
* **Permissions and mounts panel** (workspace row menu, `权限与挂载`): edit the
  mount list and both grant lists, see the overlay diff, and **commit** it into
  the anchor directory or **discard** it.

The bundle reuses the sidebar's own design tokens, and is a derived work of
`dsh-workspace-nest` (MIT); see the attribution below.

## Attribution

`client.js` is derived from the browser bundle of
[dsh-workspace-nest](https://github.com/CIBUDAYI3906/dsh-workspace-nest) (MIT,
Copyright its authors): the nested-tree derivation, row actions, search and
dialog scaffolding come from there. This package adds the mount picker, the
grant selectors, the permissions panel, the session-query replacements and
every host-side module.

## Honest limits

* **`glob`/`grep` are replaced by name, inside each agent's scope.** Two edges
  remain: an agent that already existed before this plugin loaded keeps the
  preset's registration (a reload edge, not a normal start), and a preset that
  ships a *different* `glob`/`grep` implementation is shadowed too — the
  package replaces the names, it does not chain to whatever it replaced.
* A plugin that calls `node:fs` directly bypasses `ctx.fs` and is not
  intercepted. That is recorded in the audit log when it is visible at all;
  see the design note on soft enforcement.
* **`run_code` (PTC) is outside the execution seam — by design.** The plugin
  replaces `ctx.fs` and takes over `ctx.shell` so `bash`/`pwsh` run inside the
  workspace world (see [docs/ABSTRACTION.md](docs/ABSTRACTION.md)). It
  deliberately does **not** replace `ctx.subprocess`: the PTC runtime spawns
  `run_code`'s worker through it, and replacing it makes `run_code` fail with
  `PTC runtime bootstrap is unavailable`. Consequences: code executed inside
  `run_code` runs on the host with the host environment — it is **not** confined
  by workspace file or command permissions, and an agent can use it to read
  paths outside its workspace. Every such run is audited with
  `unconfined: true` and the UI warns about it. **Treat `run_code` as a
  trusted-code path; do not give it to an agent that must be confined.**
* **The shell seam is taken over; `pwsh` is not.** The managed block disables the
  stock `bash-sandbox`/`pwsh-sandbox` executors and `tool-pwsh`, and enables
  `tool-bash` on Windows too. Commands run through the workspace shell: a POSIX
  command language (builtins over the overlay) plus allowlisted binaries in the
  controlled runner (scratch directory, environment allowlist, writes back to the
  overlay only). **PowerShell syntax is not supported — that tool goes away.**
* **The sandbox is delegated to DSH's `ctx.sandbox` (Windows: the windows-acl
  restricted-token runner).** Commands run with a write SID granted only on the
  scratch work directory and a private temp dir, so a write outside it is denied
  by the OS. A **virtual workspace narrows the DSH preset to at most
  `workspace-write`** (that is what the plugin is for: the preset is a ceiling,
  and the workspace may narrow it); a **passthrough workspace inherits the
  preset**, so the host's `danger-full-access` choice still runs unconfined
  there. A `sandbox_permissions` escalation therefore cannot widen a virtual
  workspace: run the command in a passthrough workspace if it truly needs the
  host. The audit record carries `sandbox: {mode, denied, enforcement,
  runnerFailed}` (the same shape `dsh-tool-bash` validates). Enforcement is
  **partial** (network and other AppContainer ACLs are outside this vocabulary),
  there is **no Job object** (the process tree is killed with `taskkill /T`), and
  Linux/other sandbox backends are not wired. When no provider is available the
  run honestly falls back to `unconfined: true`; `requireSandbox` makes it fail
  closed instead.
* **Resource caps:** each virtual workspace's overlay is capped at 256 MB
  (configurable; a write over the cap fails `ENOSPC`), and the runner allows at
  most 4 concurrent commands (further runs queue). `/state` reports
  `usage: {bytes, files, maxBytes, maxFiles}` per workspace. Job-object memory
  and active-process limits are **not** set: the DSH sandbox backend only
  assigns a kill-on-close Job, which reaps descendants on termination.
* The package is installed as a `link:` to the source directory. Move or delete
  that directory and the plugin deactivates itself (the gates in the block turn
  it off); re-run `INSTALL.cmd` from the new location to bring it back.
* Workspaces created before the plugin was installed keep host behaviour
  (`host: true`), so nothing they could read before changes — and so does any
  folder adopted with files already in it (a folder picked by "物理磁盘创建",
  or one the plugin simply had not seen yet), because a virtual world would
  hide everything that is already on the disk. A host workspace
  owns no virtual world, so nothing may read *it* through the matrix — but a
  host workspace may still read a virtual child it was granted.
* Session search only sees sessions whose cwd is a readable workspace **root**
  (see Session history).
* No symlink semantics, no permissions bits, no inotify: the mount table and
  the matrix are the boundary.

## Tests

181 assertions, no framework:

```sh
node test/run.mjs       # paths, grants, overlay, vfs, reconcile, access chain,
                        # overlay quota, managed block (shell takeover rows)
node test/shell.mjs     # the virtual shell's command language
node test/runner.mjs    # controlled runner: allowlist, timeout, env allowlist,
                        # sandbox wrapper (confined / fallback / fail-closed)
node test/smoke.mjs     # service + ctx.fs/ctx.shell integration, policy, access,
                        # sandbox mode advertisement, spill owner resolution
node test/policy.mjs    # policy matching, hidden paths, inheritance, impact
node test/session.mjs   # session-access policy, plugin shape, and every
                        # tool's execute() against the real result shapes
node test/search.mjs    # glob/grep: per-agent scope registration and execute()
node test/schema.mjs    # every tool's parameters are a JSON Schema object root
node test/client.mjs    # client bundle shape
```
