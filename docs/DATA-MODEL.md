# 数据结构

> 给需要查字段、对日志、写脚本的人：磁盘上有什么、内存里有什么、HTTP 和工具的载荷长什么样。
> 行为与模块见 [ARCHITECTURE](ARCHITECTURE.md)。

所有路径默认在 `~/.dsh/storages/dsh-workspace-vfs/`（可用 `config.root` 覆盖）。

---

## 1. 磁盘布局

```
~/.dsh/storages/dsh-workspace-vfs/
├─ workspaces.json                 插件自己的表（唯一持久状态）
├─ audit.log                       JSONL 审计，≥4MB 轮转为 audit.log.1
├─ overlay/<wsId>/files/…          虚拟写层的内容（一个工作区一棵目录树）
├─ state/<wsId>/overlay.json       写层的元数据：墓碑 + 基准指纹
└─ scratch/<wsId>/<runId>/work/    受控 runner 的临时目录（跑完即删）
```

`<wsId>` 是 DSH 工作区 id（UUID）。passthrough 工作区**没有** overlay 目录。

---

## 2. `workspaces.json`

原子写（临时文件 + rename），读改写串行化；文件损坏时改名为 `.corrupt-<ts>` 并从空表开始。

```json
{
  "version": 1,
  "installedAt": "2026-12-11T21:48:42.761Z",
  "workspaces": {
    "<wsId>": {
      "anchor": "D:\\AI\\DSH_workspace\\vfs-demo",
      "title": "vfs-demo",
      "host": false,
      "kind": "virtual",
      "mounts": [
        { "id": "m1", "name": "Shared", "hostPath": "D:\\shared", "mode": "read",
          "env": { "TOKEN": "…" } }
      ],
      "grants": { "canRead": ["<wsId>"], "readableBy": ["<wsId>"] },
      "access": "read",
      "policy": { "denyCommands": ["rm*"], "allowCommands": [], "hidePaths": ["*.env"] },
      "overlay": { "epoch": 3, "createdAt": "…", "committedAt": "…", "discardedAt": "…" }
    }
  }
}
```

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `version` | number | 表结构版本，当前 `1` |
| `installedAt` | ISO string | 插件首次安装时刻；决定"哪些工作区是 legacy"（**缺失会被重新写入**，所以别手删） |
| `anchor` | string | 工作区根目录的**宿主绝对路径**，唯一寻址方案 |
| `title` | string | 显示名；`/state` 以宿主注册表为准，这里只是收养时的快照 |
| `host` | boolean | `true` = 物理（passthrough，读写落盘；UI 标签「物理」）；`false` = 虚拟世界（overlay） |
| `kind` | `'passthrough' \| 'virtual'` | **派生字段**，每次 load 由 `host` 重算，不信任磁盘旧值 |
| `mounts[]` | array | 见 §2.1 |
| `grants` | object | `{canRead[], readableBy[]}`，两个拼写归一成同一张有向图 |
| `access` | `'read' \| 'write'`（可缺省） | 访问链的**基础档**；缺省 = `write` |
| `policy` | object | 工作区自己的规则，见 §2.2 |
| `overlay` | object | 写层代数与时间戳，见 §3.2 |

### 2.1 挂载 `mounts[]`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 挂载在**本工作区**内的唯一 id |
| `name` | string | 虚拟路径里的段名 → `/mnt/<name>` |
| `hostPath` | string | 挂载源（宿主绝对路径） |
| `mode` | `'read' \| 'overlay'` | `read` = 只读；`overlay` = 覆盖写（写落在挂载专用 overlay，源不动） |
| `env` | object（可选） | 凭据：`KEY=VALUE`，只在该挂载子树内注入子进程，**write-only** |

`env` 约束：键 `^[A-Za-z_][A-Za-z0-9_]*$`、值 ≤ 4KB、最多 50 条。`/state` 只返回 `envKeys`，永不返回值。

### 2.2 策略 `policy`

```json
{ "denyCommands": ["git push*"], "allowCommands": ["git*", "node*"], "hidePaths": ["*.env", "/secrets/**"] }
```

| 字段 | 匹配方式 | 语义 |
| --- | --- | --- |
| `denyCommands` | 前缀 + `*` 通配，大小写不敏感，空格折叠 | 命中 → 直接拒（exit 126），不弹审批 |
| `allowCommands` | 同上 | 非空时，不命中的一律拒；与祖先取**交集** |
| `hidePaths` | glob：`**` 跨目录、`*` 单段、`?` 单字符；不含 `/` 的模式匹配任意深度 basename | 命中 = **不存在**（`FS_NOT_FOUND`），不是拒绝 |

有效策略 = 祖先链**折叠**（deny/hide 并集、allow 交集）→ 再折叠会话帧。存下来的永远是"自己的规则"，
所以不可能通过保存删掉父级规则。

---

## 3. overlay 与提交基线

### 3.1 内容目录

虚拟路径 `/a/b c.md` → `overlay/<wsId>/files/a/b~0020c.md`。每个路径段单独编码：

- 安全字符 `[A-Za-z0-9._-]` 原样；
- 其余字符 → `~` + 4 位十六进制（UTF-16 码元），避免任何名字逃出目录或撞上 Windows 设备名；
- `.` → `~002E`，`..` → `~002E~002E`，空段 → `~0000`；
- `*.tmp-*` 命名的临时文件在列举时忽略。

### 3.2 元数据 `state/<wsId>/overlay.json`

```json
{
  "tombstones": ["/old.txt"],
  "base": { "/README.md": { "hash": "sha1…", "size": 1234 } }
}
```

| 字段 | 含义 |
| --- | --- |
| `tombstones` | 已删除的虚拟路径（删除 = 记墓碑，读取时视作不存在） |
| `base[file]` | 该文件的"待提交基线"：上次发布到锚点时的内容指纹（SHA-1）与字节数 |

`overlay.epoch` 在每次 `commit` / `discard` 后 +1（同时写 `committedAt` / `discardedAt`），
表示"基线换代"。提交后 `base` 更新为刚写出的字节，所以 `/diff` 立刻为空、再提交 0 写入。

---

## 4. 审计 `audit.log`

一行一条 JSON，字段 `time`（ISO）+ 业务字段。追加写、失败静默（审计不能拖垮工具调用）、
超过 4MB 在**本进程内**轮转一次为 `audit.log.1`。

| kind | 何时 | 关键字段 |
| --- | --- | --- |
| `workspace-adopted` | 首次收养 | `wsId, path, host, physical` |
| `workspace-created` | `/create` 建子工作区 | `wsId, parentId, anchor` |
| `workspace-pruned` | 注册表已删，对账移除 | `wsId` |
| `grants-set` / `grants-pruned` | 授权变更 / 清理悬空引用 | `wsId, canRead, readableBy` |
| `grant` / `revoke` | 单条授权 | `actorId, targetId` |
| `access-set` | 人改基础档 | `wsId, access, by` |
| `access-temporary` | 压入临时帧 | `wsId, to, from, by, sessionId, reason, approved` |
| `access-popped` / `access-expired` | 回退一帧 / 回合结束清帧 | `wsId, frames` |
| `session-cross-read` | 跨工作区读会话 | `caller, target` |
| `policy-set` | 人改工作区策略 | `wsId, policy` |
| `policy-narrowed` / `policy-popped` / `policy-expired` | 会话帧 | `wsId, sessionId, input` |
| `policy-denied` | 命令被策略拒绝 | `wsId, command, rule` |
| `policy-hidden` | 路径被隐藏命中 | `wsId, vpath, rule, source`（`fs` / `shell`） |
| `ledger-recorded` / `ledger-answered` | 决策入账 / 被回答 | `id, kind, status` |
| `commit` / `discard` | 提交 / 丢弃 | `wsId, written, skipped, deleted, epoch, target` |
| `mode` | 直通/虚拟切换 | `wsId, host` |
| `runner-run` | 每条外部命令 | `wsId, argv, command, exitCode, timedOut, changed, deleted, unconfined, sandbox, credentialKeys, mountId` |
| `runner-write-skipped` / `runner-delete-skipped` | 回写失败 | `wsId, path, reason` |
| `sandbox-unavailable` | 沙箱 provider 报错后降级 | `wsId, argv, mode, reason` |
| `spill-unowned` | 溢出时找不到会话所属工作区 | `sessionId, name` |
| `route-rejected` | 路由抛错 | `action, error` |

`runner-run` 的 `sandbox` 字段：`{mode, denied, enforcement?, runnerFailed?}`；
`argv` 里该次挂载注入的凭据值会被替换成 `***`（只针对该次注入，不扫描普通命令文本）。

决策账本的两类 `kind` 是 `command-denied` 与 `access-raise`（见 §5）。

---

## 5. 内存结构（进程内，重启即清）

| 结构 | 形状 | 生命周期 |
| --- | --- | --- |
| `worlds` | `Map<'host:<anchor>' \| wsId, World \| HostWorld>` | `invalidate()` 时丢弃 |
| `accessFrames` | `Map<wsId, Frame[]>`，LIFO | 压栈的会话 `turn/end` 时清 |
| `policyFrames` | `Map<wsId, Frame[]>`，只能更窄 | 同上 |
| `ledger` | `Map<id, Entry>`，最近 200 条 | 进程结束即清（durable 记录在 audit） |
| `quota.cache` | `Map<wsId, {bytes, files, at}>` | 2s TTL，写/删后失效 |
| `runner.active` / `runner.waiters` | 并发计数 + 等待队列 | 每轮 run 增减 |

`Frame`（访问链）：`{to, from, by, sessionId, reason, createdAt, approved}`。
`Entry`（账本）：`{id, kind, wsId, sessionId, status, detail, createdAt, answeredAt?, answeredBy?}`，
`status ∈ {pending, approved, rejected, denied, recorded}`。

---

## 6. HTTP 载荷

路由前缀 `/dsh-workspace-vfs`，全部返回 JSON；失败统一 `{ok:false, error}` 且 HTTP 400，并记 `route-rejected`。
**路由默认要求认证**：浏览器同源 `fetch` 带 cookie 正常；命令行 `curl` 需要带同样的 cookie。

| 方法 路径 | 请求 | 响应 |
| --- | --- | --- |
| `GET /state` | — | `{ok, workspaces:[Row], installedAt}` |
| `GET /diff?workspaceId=` | — | `{ok, added[], modified[], deleted[]}` |
| `GET /pending` | — | `{ok, workspaces:[{id,title,anchor,added,modified,deleted,total}]}` |
| `GET /panel?sessionId=` | — | `{ok, sessionId, cwd, workspace, visibility, agents}`（见下） |
| `POST /create` | `{parentId, name, mounts?, canRead?, readableBy?}` | `{ok, workspaceId, anchor}` |
| `POST /mode` | `{workspaceId, host}` | `{ok, workspaceId, host}` |
| `POST /access` | `{workspaceId, access}` | `{ok, …, effectiveAccess}` |
| `POST /access/pop` | `{workspaceId}` | `{ok, …}` |
| `POST /grants` | `{workspaceId, canRead[], readableBy[]}` | `{ok}` |
| `POST /mounts` | `{workspaceId, mounts[]}` | `{ok}`（省略 `env` = 保持，`{}` = 清除） |
| `POST /policy` | `{workspaceId, policy}` | `{ok, policy, effectivePolicy}` |
| `POST /policy/preview` | `{workspaceId, policy}` | `{ok, policy, effectivePolicy, commands:{total, blocked[], rules}, hidden:{matched[], scanned}}` |
| `GET /ledger?workspaceId&sessionId&status&limit` | — | `{ok, entries[]}` |
| `POST /ledger/answer` | `{id, approved}` | `{ok, entry}` |
| `POST /commit` | `{workspaceId}` | `{ok, written, skipped, deleted, epoch, target}` |
| `POST /discard` | `{workspaceId}` | `{ok}` |

`/panel` 的一次读取（会话面板用；`workspace`/`visibility`/`agents` 都可能为 `null`）：

```json
{
  "ok": true,
  "sessionId": "…",
  "cwd": "D:\\AI\\DSH_workspace\\vfs-demo",
  "workspace": {
    "id": "398153c6…", "title": "vfs-demo", "anchor": "D:\\AI\\DSH_workspace\\vfs-demo",
    "kind": "virtual", "access": "write", "effectiveAccess": "read", "temporary": 1,
    "pending": { "added": 0, "modified": 1, "deleted": 0, "total": 1 }
  },
  "visibility": {
    "canRead": [{
      "id": "…", "title": "demo2",
      "sessions": {
        "count": 3,
        "recent": [{ "id": "session-…", "title": "检查并写入 test2.txt" }]
      }
    }],
    "readableBy": [{ "id": "…", "title": "DSH_workspace" }]
  },
  "agents": {
    "sessionId": "…",
    "title": "会话标题",
    "ancestors": [{ "id": "…", "title": "上级标题", "cwd": "…", "workspace": "DSH_workspace" }],
    "descendants": [{ "id": "…", "title": "子会话标题", "cwd": "…", "depth": 1, "workspace": "vfs-demo" }],
    "sessions": [{ "id": "…", "title": "另一条会话", "cwd": "…", "createdAt": 1797150000000, "workspace": "demo2" }]
  }
}
```

`agents.sessions` 是**工作区记账内的会话**：`workspaceRegistry.list()` 每个工作区的 `sessionIds`，再剔除
`archivedSessionIds`，按创建时间倒序、最多 200 条。只从 `sessionQuery.listSessions()` 取会把"已从工作区移除、
日志还在"的会话复活，所以归属以 registry 记账为准（`workspace` 字段也来自 registry 标题）。
`ancestors`／`descendants` 仍在载荷里，面板目前不再渲染代理树。

`visibility.canRead` 的每一行可能带 `sessions`：`count` 是该工作区锚点内的会话数，`recent` 是最近三条
（按 `createdAt` 倒序，默认样本 3 条）。归属按 cwd、**最长锚点优先**，所以子工作区的会话不会被父重复计数；
也只对 `canRead`（本区可读）方向统计，`readableBy`（谁能读我）只有名字——那些工作区的活动不属于本区。
这一段是 best-effort：会话服务缺席或读失败时退回纯名字，不影响面板其余部分。

`Row`（`/state` 的一行）：

```json
{
  "id": "…", "title": "demo2", "anchor": "D:\\…\\test2",
  "host": true, "kind": "passthrough",
  "mounts": [{ "id": "m1", "name": "Shared", "hostPath": "…", "mode": "read", "envKeys": ["TOKEN"] }],
  "grants": { "canRead": [], "readableBy": [] },
  "access": "write", "effectiveAccess": "read",
  "temporary": [{ "to": "read", "from": "write", "by": "agent", "createdAt": "…" }],
  "policy": { "denyCommands": [], "allowCommands": [], "hidePaths": [] },
  "effectivePolicy": { "…": "祖先折叠后的结果" },
  "usage": { "bytes": 0, "files": 0, "maxBytes": 268435456, "maxFiles": 20000 },
  "parentId": "…", "depth": 1
}
```

---

## 7. 工具参数（10 个）

| 工具 | 参数 | 归属 |
| --- | --- | --- |
| `workspace_access` | `{mode?: 'read'\|'write', action?: 'set'\|'revert', reason?}` | `tools-access.js` |
| `workspace_policy` | `{denyCommands?, allowCommands?, hidePaths?, action?: 'narrow'\|'revert', reason?}` | `tools-access.js` |
| `workspace_ledger` | `{limit?, status?}` | `tools-access.js` |
| `glob` | `{pattern, path?}` | `tools-search.js`（每个 agent scope） |
| `grep` | `{pattern, path?, include?}` | 同上 |
| `session_search` | `{query, workspace?, limit?, offset?}` | `tools-session.js` |
| `session_event_search` | `{query, session_id?, surfaces?, limit?}` | 同上 |
| `session_trace` | `{session_id?}` | 同上 |
| `session_event_trace` | `{session_id?, seq}` | 同上 |
| `session_event_read` | `{session_id?, seq, before?, after?}` | 同上 |

所有 `parameters` 必须是 **JSON Schema object root**（注册前 `assertObjectParameters` 断言）；
`session_id` 省略时表示"当前会话"。

---

## 8. 版本与派生字段

| 主题 | 规则 |
| --- | --- |
| `kind` | 不落盘信任，load 时由 `host` 重算；旧表只有 `host` 也能自动迁移 |
| `access` | 缺省即 `write`；`accessOf()` 先看临时帧栈顶，再看 `baseAccessOf()` |
| `overlay.epoch` | 提交/丢弃 +1；只在审计与表里出现，不参与读取判断 |
| 表结构升级 | `TABLE_VERSION = 1`；新增字段一律"缺失即默认"，不写迁移脚本 |
| 工作区标题 | DSH 注册表是权威；表里的 `title` 只是收养时快照 |
