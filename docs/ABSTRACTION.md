# 抽象层

> 给想理解"这个东西为什么这样切"的人：它只抽象三层——世界、执行、策略——
> 以及一条总判据：**能强制的才叫边界，只能约定的必须写明**。
> 具体实现见 [ARCHITECTURE](ARCHITECTURE.md)，字段见 [DATA-MODEL](DATA-MODEL.md)。

---

## 1. 三层

```
                   ┌──────────────────────────────────────────────┐
                   │ Policy   谁能做什么、如何逐级收窄              │
                   │          （人定上限，agent 只能更窄）          │
                   └───────────────┬──────────────────────────────┘
                                   │ 约束
        ┌──────────────────────────┴───────────────────────────┐
        │                                                      │
┌───────▼───────────────┐                          ┌───────────▼──────────────┐
│ World  文件从哪来、   │                          │ Execution 命令在哪跑、    │
│        写到哪去、     │◄───── 同一个世界 ───────►│           带什么环境、    │
│        边界在哪       │                          │           留什么证据      │
└───────────────────────┘                          └──────────────────────────┘
```

| 层 | 回答的问题 | 代码落点 | 对外形态 |
| --- | --- | --- | --- |
| **World** | 文件从哪来、写到哪去、边界在哪 | `lib/vfs.js`、`lib/overlay.js`、`index.js` | 虚拟路径空间 + 挂载表 |
| **Execution** | 命令在哪跑、什么环境、留什么证据 | `lib/shell.js`、`lib/runner.js`、`plugin/shell.js` | `ctx.shell` |
| **Policy** | 谁能做什么、如何逐级收窄 | `lib/grants.js`、`lib/access.js`、`lib/policy.js` | 权限表 + 拒绝理由 |

**分层不是目的，判据是**：Agent 能碰到的每一条宿主缝，要么被这三层接管，要么在 README 里明确写"未隔离"。
不允许"看起来隔离了、其实绕得过去"的中间态。

---

## 2. 五条判据

1. **可强制才叫边界**：内核/OS 能强制的（ACL、受限令牌、Job、进程环境）才算边界；
   只能靠"我们不给入口"的，必须在文档里标成 advisory。
2. **权限取交集**：`preset ∩ 工作区 access ∩ 会话帧 ∩ 工作区策略`。任何一层都不能放大另一层。
3. **只收窄不放大**：子工作区 ≤ 父工作区；会话 ≤ 工作区；agent 临时降权自由，升权要人批准。
4. **人定权限**：工作区基线由人设置；agent 只有受审计的申请通道（`workspace_access` + 审批/账本）。
5. **状态与执行同源**：文件、命令、溢出解析到**同一个 World**；不允许某条缝自己去找磁盘。

---

## 3. World —— 世界

一个工作区一个世界。世界是一个**带名字的虚拟路径空间**，不是磁盘：

```
/               世界自己的根：虚拟工作区是 overlay，直通工作区是锚点
/mnt/<name>     挂载点（read 或 overlay）
/tmp            内存目录（不落盘，进程内有效）
```

| 对象 | 回答什么 | 实现 |
| --- | --- | --- |
| `World` | 虚拟世界：写只进 overlay，读可穿过挂载 | `lib/vfs.js` |
| `HostWorld` | 直通世界：虚拟路径直接映射到锚点目录 | `lib/vfs.js` |
| `Overlay` | 写层：内容、墓碑、基准指纹 | `lib/overlay.js` |
| `HiddenWorld` | 把"被策略隐藏的路径"包成不存在，供 shell 与 runner 共用 | `lib/hidden-world.js` |

**关键语义**

- **未授权 = 不存在**：跨工作区没授权时返回 `FS_NOT_FOUND`，不是"拒绝"，避免把"存在性"泄漏出去；
- **写有缓冲**：虚拟工作区的写先落 overlay；只有显式 `commit`（或直通工作区）才动真实磁盘；
- **一个工作区一个世界**：挂载表与授权表就是边界，不读 DSH 的 workspaceRoot；
- **世界无状态**（结构上）：磁盘是唯一真相，内存里缓存的世界对象可以随时丢弃重建。

**失败语义**：`ENOENT` → `FS_NOT_FOUND`；`EACCES`/`EROFS` → `FS_PERMISSION_DENIED`；
目录当文件读 → `FS_NOT_DIRECTORY`/`FS_NOT_REGULAR_FILE`；配额 → `ENOSPC`。

---

## 4. Execution —— 执行

命令在哪里跑、带什么环境、留下什么证据。

| 关注点 | 做法 |
| --- | --- |
| 命令语言 | 自带一个 POSIX 子集（引号、变量、管道、重定向 + 约 30 个内置命令），不依赖真实 bash |
| 外部程序 | 只跑白名单里的真二进制；先物化 cwd 子树到 scratch，再 spawn |
| 环境 | **允许清单**：只继承 `PATH`/`SystemRoot`/`TEMP` 等必要变量 + 部署配置 + 每次请求显式注入；宿主密钥默认不继承 |
| 写回 | 只把 scratch 里变化的文件写回 overlay；挂载源与锚点不动 |
| 沙箱 | 委托 `ctx.sandbox.confine(argv, {mode, workspaceRoot})`；虚拟工作区最多 `workspace-write`，直通继承 preset |
| 兜底 | 没有沙箱 provider → 诚实降级：`unconfined: true` 进审计；`requireSandbox` 可改成 fail-closed |
| 证据 | 每条外部命令一条 `runner-run` 审计（argv、退出码、超时、改动文件数、沙箱结论、注入的凭据**键名**） |

**不接管 `ctx.subprocess`**：`run_code`（PTC）用它起 worker，接管会破坏 PTC。
这条缝的边界是"宿主"，但必须显式：审计标 `unconfined`，README 写明。

**为什么用真二进制而不是虚拟 CLI**：世界本身就是宿主目录的子集，跑真程序 + 约束（scratch、env、沙箱、超时）
比重新实现 git/node 更可靠；虚拟化只做"路径与环境"，不做"程序语义"。

---

## 5. Policy —— 策略

权限是一条**只能收窄的链**，外加一张**正交的读矩阵**。

```
preset（人选的 DSH 权限档）
  ∩ access base（人设的工作区档位：read / write）
    ∩ 会话帧（agent 或人在本回合内的偏移；LIFO；回合结束消失）
      ∩ 工作区策略（命令 deny/allow、路径 hide；子工作区继承后只能再收窄）

grants（读矩阵）：谁能读谁，有向、非传递、宿主工作区不可被读
```

| 机制 | 谁发起 | 生效范围 | 过期 |
| --- | --- | --- | --- |
| `access` base | 人 | 整个工作区 | 手动改 |
| 临时帧 | agent（升权要审批）/ 人 | 整个工作区 | 会话 `turn/end` |
| 工作区策略 | 人 | 整个工作区 + 子工作区继承 | 手动改 |
| 会话策略帧 | agent | 本会话 | `turn/end` |
| grants | 人 | 单向、按工作区 | 手动改 |

**两个不可逆的约束**：

1. **base 是上限**：agent 不可能把自己抬到 base 之上；超出 base 的请求必须走审批，且只活到回合结束。
2. **策略只能做减法**：子工作区保存策略时，祖先的 deny/hide 一定还在、allow 只会更小。

**拒绝的可解释性**分三层：错误码（`FS_PERMISSION_DENIED` / `FS_NOT_FOUND` / `ENOSPC`）、
审计记录（哪条规则、哪个来源）、决策账本（pending 的升权请求，等人回答）。

---

## 6. 缝清单

| 缝 | 归属 | 现状 |
| --- | --- | --- |
| 文件读写 / 目录 / 搜索 | World + `ctx.fs` | ✅ 强制 |
| `bash` / `pwsh` | Execution + `ctx.shell` | ✅ 强制（pwsh 工具按 agent 禁用） |
| 大结果溢出 | World + `ctx.spillStore` | ✅ 接管 |
| 会话历史读取 | Policy（读矩阵） | ✅ 只读授权 |
| 进程沙箱 | Execution（委托 DSH） | ✅ Windows；POSIX 未做 |
| `run_code`（PTC） | 宿主 | ❌ 不接管（`unconfined`） |
| 网络（web / MCP） | DSH 侧 | — 不在本插件 |
| 资源（内存/进程数） | — | ◐ overlay 配额 + 并发上限；Job limit 未做 |

---

## 7. 非目标

- 不重写 POSIX shell，不实现 Mirage 式虚拟 CLI；
- 不引入 VFS 注册表（不接 S3/Slack/Redis）；
- 不做机器路由 / 远端世界服务；
- 不做独立 secrets 平面（凭据 = env allowlist + 挂载显式注入）；
- 不做消息写隔离（只做读矩阵）；
- 不做网络边界（明确属于 DSH）；
- 不做完整资源计量 UI。

---

## 8. 与 Mirage dsh 包的对照

Mirage 的 dsh 包把 `mirage-core` 的 Workspace 接到 DSH provider seam，抽象覆盖**文件 + 命令 + 溢出**。

| 维度 | Mirage | 本插件 |
| --- | --- | --- |
| 世界 | VFS 挂载表（ram/s3/slack…） | 宿主目录 + overlay + 挂载（read/overlay） |
| 命令 | 虚拟 shell + 虚拟 CLI + 机器路由 | 真二进制 + 约束（scratch/env/沙箱/超时/审计） |
| 策略 | profile：命令 allow/ask/deny、路径 hide | preset 是上限 + 工作区策略只收窄 + 会话帧 |
| 凭据 | 藏在各 VFS config | env allowlist + 挂载显式注入 |
| 溢出 | workspace-backed spill | 同（落进生产会话的工作区） |
| 消息 / 资源 / 远端 | 不涉及 | 消息做读矩阵；资源做配额；远端不做 |

结论：这三层足够覆盖"给 Agent 一个受控工作区"的需求；多出来的东西（消息、资源、凭据）
不是新层，而是策略落在已有缝上的结果。
