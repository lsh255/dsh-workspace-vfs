# 抽象边界（dsh-workspace-vfs）

> 这是 `main` 的实现锚点：**插件要做的是一个仿 Mirage 的、对 Agent 做权限隔离的工作区——权限由人决定，子工作区里的 Agent 必须受这些权限约束。**
>
> 本文的六条边界决策来自 2026-12-12/13 的问答（§4）。探索性的"工作区即 VM"方向不在这里，见 `arch/workspace-as-vm` 分支的 `WORKSPACE-AS-VM.md`。

---

## 1. 一句话

插件只抽象三层：

| 层 | 回答的问题 | 对应 Mirage dsh 包 |
| --- | --- | --- |
| **World（世界）** | 文件从哪来、写到哪去、边界在哪 | mounts + Workspace |
| **Execution（执行）** | 命令在哪跑、带什么环境、留什么证据 | fs/shell/subprocess provider |
| **Policy（策略）** | 谁能做什么、如何逐级收窄 | profiles + approval bridge |

**Agent 碰宿主的每一条缝，要么被这三层接管，要么在 README 里明确标"未隔离"**（advisory），不允许默认状态含糊。

---

## 2. 判据（施工前先过这五条）

1. **可强制才叫边界**：内核/OS 能强制（ACL、Job object、namespace、进程环境）才算；只能"约定"的必须标 advisory。
2. **权限取交集**：`DSH 权限 preset ∩ 工作区基线 ∩ 会话策略`，任何一层都不能放大另一层。
3. **只收窄不放大**：子工作区 ≤ 父工作区；会话 ≤ 工作区；Agent 临时降权自由，升权要人批准（access chain 已有）。
4. **人定权限**：工作区基线由人设置；Agent 只能通过受审计的通道申请。
5. **状态与执行同源**：文件、命令、溢出都解析到**同一个 World**；不允许一条缝绕开世界。

---

## 3. 与 Mirage dsh 包的对照（读源码后的结论）

Mirage 的 `typescript/packages/dsh` 是一层很薄的适配器，把 `mirage-core` 的 `Workspace` 接到 DSH provider seam 上；它的抽象只覆盖**文件 + 命令 + 溢出**。

| 维度 | Mirage dsh 包 | 本插件 |
| --- | --- | --- |
| 世界 | VFS 挂载表（ram/s3/slack/redis…），每挂载带 config | **宿主目录 + overlay + 挂载**（read/overlay），不引入 VFS 注册表 |
| 命令 | 虚拟 shell + 虚拟 CLI（git/slack/ntn）+ 机器路由（monty/quickjs/docker/k8s/e2b/ssh） | **真二进制 + 约束**（scratch、env 白名单、超时、审计、P1 沙箱），不重写 POSIX |
| 策略 | profile：命令 `allow/ask/deny`、路径 `hide/show`、policy scripts | **DSH 权限 preset 是上限 + 工作区策略只能收窄**（交集）；会话可再收窄 |
| 凭据 | 藏在各 VFS 的 config / env 解析里 | **执行缝 env allowlist + 挂载 config 显式注入**；不做独立 secrets 平面 |
| 溢出 | workspace-backed spill store | 已有（落进工作区） |
| 消息 | 不涉及 | 保持现有**会话读矩阵**，不做消息写隔离 |
| 资源 | 不涉及 | 只做**进程 / 磁盘上限**，不做完整计量 UI |
| 远端 | Mirage server + client | 不做（未来可选） |

**Mirage 没有做消息、资源、独立凭据平面**；这三项在本插件里也不是新的"层"，而是策略落在已有缝上的结果（见 §5）。

---

## 4. 三个核心抽象

### 4.1 World —— 世界

**职责**：把"工作区"定义成一个可寻址、可写、可提交的边界。

| 概念 | 含义 | 现状 |
| --- | --- | --- |
| `anchor` | 工作区的宿主目录（唯一寻址） | ✅ `lib/store.js` / `index.js` |
| `overlay` | 虚拟写层（真实磁盘只有 commit 才变） | ✅ `lib/overlay.js` |
| `mounts` | 挂载点 → 宿主目录，`mode: read \| overlay` | ✅ `lib/vfs.js` |
| `commit` / `discard` | 写回锚点 / 丢弃写层 | ✅ |
| **passthrough** | 显式"直通磁盘"工作区（原 `host:true`） | ✅ P0-4（2026-12-13）：`kind:'passthrough'` 显式、`/state` 带出、UI 标「直通」 |
| 边界 | **挂载表 + 工作区表就是边界**；不读 DSH 的 workspaceRoot | ✅ |

**接口形态（目标）**：`worldFor(wsId)`、`resolve(path, cwd)`、`listDir/stat/readText/writeText/...`、`commit/discard`、`mounts` 的增删与模式。延续现有 `ctx.fs` 替换方式，不新增对外服务。

### 4.2 Execution —— 执行

**职责**：命令在哪里跑、带什么环境、留下什么证据。

| 缝 | 接管 | 说明 |
| --- | --- | --- |
| `ctx.shell` | ✅ **已接管**（P0-1，2026-12-12） | bash/pwsh 进入工作区：cwd 映射、env allowlist、scratch 物化、结果回写 overlay、超时/回收、审计；`tool-pwsh` 停用（POSIX 命令语言），`tool-bash` 在 Windows 也打开 |
| `ctx.subprocess` | ❌ **不接管** | PTC（`run_code`）通过它起 worker；接管会破坏 PTC。保持宿主，但**每条记录标 `unconfined: true`**，README 明示（见 §8） |
| `ctx.fs` | ✅ 已接管 | 文件读写/目录/通配/搜索 |
| `spill` | ✅ 已接管 | 大结果落进工作区 |
| 沙箱 | ✅ Windows（P1-1，借 DSH `ctx.sandbox`：restricted token + ACL）；Linux 未做 | Windows 用 DSH 的 windows-acl runner；Job object 未接（进程树用 `taskkill /T`）；Linux namespace/cgroup 待做 |

**已有半成品**：`plugin/shell.js`（虚拟 shell：内建命令走 overlay、白名单二进制走 runner）、`lib/runner.js`（scratch 物化、`scrubbedEnv` 只保留安全变量、只回写 overlay、`unconfined` 审计）。**缺的是接线**（托管块没有 `workspace-vfs-shell` 行）。

### 4.3 Policy —— 策略

**职责**：人定权限，Agent 只能被收窄。

```
DSH 权限 preset（天花板，宿主给的沙箱/审批模式）
  ∩ 工作区基线（人设置：命令 deny/allow 子集、路径 hide、挂载 mode）
    ∩ 会话策略（可选，只能再收窄）
```

| 能力 | 现状 | 目标 |
| --- | --- | --- |
| 跨工作区读授权（grants） | ✅ | 保留 |
| 工作区访问链（access） | ✅ base 天花板 + 临时降权 | 保留，作为策略的一个维度 |
| 升权审批 | ✅ `ctx.approval` | 保留 |
| 命令策略（前缀/通配 deny/allow） | ✅ P0-3（2026-12-13） | 保留；审批语义仍由 DSH preset 决定，工作区策略只会拒绝 |
| 路径 hide（glob，隐藏即"不存在"） | ✅ P0-3（2026-12-13） | 保留 |
| 会话级收窄 | ✅ P1-3（2026-12-13） | 会话帧只能加 deny/hide、只能交集 allow，回合结束即消失；工具 `workspace_policy` |
| 决策账本 | ✅ P1-3（2026-12-13） | `command-denied` / `access-raise` 入账；agent 只读 `workspace_ledger`，人通过 UI/路由 answer |

工作区策略的 UI 是**独立**的：工作区行菜单 →「策略」Modal（新建子工作区时只显示继承提示）；
保存前弹**二次确认**，用审计里的最近运行和世界路径采样说明"什么会受限"。

---

## 5. 三个策略（不是独立抽象）

| 域 | 决策 | 落地方式 |
| --- | --- | --- |
| **凭据** | `env allowlist + 挂载 config 显式注入` | 执行缝的 env 策略：默认不继承宿主密钥；`KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL/AUTH` 一律过滤；需要的凭据通过工作区/挂载配置显式给入。**不做独立 secrets 平面**（P0 先做 allowlist） |
| **资源** | `只做进程 / 磁盘上限` | 执行缝：进程数、超时、内存/CPU（P1 Job object）；World：overlay 字节/文件数配额。不做完整计量 UI |
| **消息** | `保持现有读矩阵` | 会话工具按 grants 授权（读）。不做写隔离/引用/委托（超出本插件范围） |

---

## 6. 六条边界决策（问答结论）

| # | 问题 | 决策 | 影响 |
| --- | --- | --- | --- |
| Q1 | 执行缝先接管到哪一层 | **先接管 shell（bash/pwsh），subprocess 保留宿主并显式标 `unconfined`；README 写明 PTC 问题** | P0-1；run_code 的缺口有文档、有审计标记 |
| Q2 | 授权单元 | **工作区基线 + 会话可收窄** | 策略对象先落工作区；会话级是"只能更窄"的覆盖 |
| Q3 | 策略表达与 DSH 的关系 | **DSH 权限 preset 是上限；工作区策略只能收窄（交集）** | 不另造一套权限体系；工作区策略是"减法文档" |
| Q4 | 凭据 | **执行缝 env allowlist + 挂载 config 显式注入** | 不做 secrets 平面；默认不继承宿主密钥 |
| Q5 | 消息与资源 | **消息保持读矩阵；资源只做进程/磁盘上限** | 不扩消息域；资源是执行缝与 World 的上限 |
| Q6 | host:true 与沙箱顺序 | **host:true 收敛为显式 passthrough 并 UI 标注；先接线，沙箱随后** | P0-4；P1 沙箱 |

---

## 7. 缝清单（Agent 能碰宿主的路径）

| 缝 | 谁接管 | 现状 | 目标 |
| --- | --- | --- | --- |
| 文件读写/目录/搜索 | World + `ctx.fs` | ✅ | `passthrough` 显式化 |
| bash / pwsh | Execution（shell） | ✅ P0-1 接线；P1-1 沙箱（借 `ctx.sandbox`，无 provider 时诚实标 `unconfined`） | 保持 |
| run_code（PTC） | **不接管** | ❌ 宿主 | 审计 + UI 标 `unconfined`，README 写明 |
| 环境变量 / 凭据 | Execution（env 策略） | ✅ P0-2：runner 只传 allowlist + 显式 env | 保持 |
| 会话/消息 | Policy（读矩阵） | ◐ 只读授权 | 保持，不扩 |
| 溢出结果 | World（spill） | ✅ | 保持 |
| 网络（web/MCP） | 不在本插件 | ❌ | **非目标**：由 DSH 侧策略负责，这里只声明 |
| 资源（进程/磁盘） | Execution + World | ❌ | P1 上限 |

---

## 8. 非目标

- 不重写 POSIX shell、不实现 Mirage 式虚拟 CLI（我们的世界是宿主目录，跑真二进制 + 约束即可）。
- 不引入 VFS 注册表（不接 S3/Slack 等后端）。
- 不做机器路由 / 远端 Mirage server。
- 不做独立 secrets 平面、消息写隔离、完整资源计量 UI。
- 不接管 `ctx.subprocess`（PTC 依赖它；见 Q1）。
- 不做网络边界（声明为 DSH 侧职责）。

---

## 9. 任务拆解

### P0（把边界变成强制）

| ID | 任务 | 涉及 | 验收 |
| --- | --- | --- | --- |
| **P0-1 ✅** | **shell 接线**（2026-12-12 完成）：`workspace-vfs-shell` 进托管块；停用 stock `bash-sandbox`/`pwsh-sandbox`/`tool-pwsh`，Windows 上打开 `tool-bash`；bash 走工作区执行器 | `plugin/shell.js`、`lib/runner.js`、`tools/patch-block.mjs` | `test/smoke.mjs` 的 shell executor 用例；重建托管块后 `bash` 在子工作区只看到本世界；PTC 保持宿主 |
| **P0-2 ✅** | **env 策略**（2026-12-12 完成）：runner 从黑名单改为 **allowlist**（`KEEP_ENV` + 部署 `envAllow` + 每次请求 `extraEnv`）；宿主其余变量默认不继承 | `lib/runner.js`、`plugin/shell.js`、`index.js` | `test/runner.mjs`：名字不含 KEY/TOKEN 的宿主变量也不继承；显式注入可见 |
| **P0-3 ✅** | **工作区策略基线**（2026-12-13 完成）：命令前缀/通配 `deny`/`allow`、路径 `hide`（glob，隐藏即不存在）、子工作区继承只能收窄；独立「策略」UI + 保存前二次确认（影响预览） | 新 `lib/policy.js`、`index.js`、`plugin/fs.js`、`plugin/shell.js`、`plugin/routes.js`、`client.js` | `test/policy.mjs` 11 条 + smoke 拦截/隐藏/继承；给 `deny: ['rm*']` 后 `rm` 被拒（exit 126）；`hide` 路径 `stat` 返回不存在；子策略不能删父规则 |
| **P0-4 ✅** | **passthrough 显式化**（2026-12-13 完成）：`kind: 'passthrough' \| 'virtual'` 由 `host` 派生（旧表迁移兼容）；`/state` 带出；侧栏行标「直通」、hover 说明"读写直接落盘（无文件权限隔离）" | `lib/store.js`、`index.js`、`plugin/routes.js`、`client.js` | `test/run.mjs` 旧表迁移断言 + smoke 两种收养路径的 kind 断言；`/state` 明确 kind；UI 有标识 |
| **P0-5 ✅** | **文档与审计**（2026-12-13 完成）：README 写明 PTC/unconfined 缺口；审计补齐 `unconfined` / `policy-denied` / `policy-hidden`（fs 与 shell 都记，命中规则 + 来源） | `README.md`、`lib/audit.js`、`docs/ABSTRACTION.md` | 文档与实现一致；smoke 断言隐藏访问落审计 |

### P1

| ID | 任务 | 验收 |
| --- | --- | --- |
| P1-1 ✅ | **Windows 沙箱**（2026-12-13 完成）：runner 委托 `ctx.sandbox.confine`（DSH 的 windows-acl restricted-token runner），scratch work 目录即受限写根；virtual 工作区最多 `workspace-write`（收窄 preset），passthrough 工作区继承 preset；无 provider 时诚实降级为 `unconfined:true`，`requireSandbox` 可改成 fail-closed | 子进程只能写 scratch/私有临时目录，越界写被 ACL 拒绝 |
| P1-2 ✅（部分） | **资源约束**（2026-12-13）：overlay 配额（字节上限、`ENOSPC`、`/state.usage`）、runner 并发上限 `maxConcurrent`；超时与物化上限已有。Job object：沙箱后端已用 kill-on-close Job 回收后代；**内存/活动进程数上限未做**（DSH sandbox 不暴露 limit，需 native） | 超限写入被拒、并发被限；内存上限待 native 扩展 |
| P1-3 ✅ | **会话收窄 + 决策账本**（2026-12-13 完成）：`narrowPolicy`/`expireSessionPolicy`（回合结束消失，只能更窄）；`workspace_policy` 工具；`recordDecision/listDecisions/answerDecision`；`workspace_ledger` 只读工具 + `POST /ledger/answer` + 侧栏「决策账本」 | `index.js`、`plugin/tools-access.js`、`plugin/routes.js`、`client.js` | smoke 断言帧收窄/过期与账本入账/答复；会话策略不能比工作区宽；pending 不批准不动权限 |
| P1-4 ✅ | **挂载凭据**（2026-12-13 完成）：`mount.env` 只在 runner cwd 落在 `/mnt/<name>` 子树内时注入；`/state` 只返回 `envKeys`（write-only）；审计只记 `credentialKeys`/`mountId`；UI 权限面板可写/清除 | `lib/mount-env.js`、`index.js`、`plugin/routes.js`、`plugin/shell.js`、`client.js` | smoke：区内可见、区外不可见、审计不含值 |

### P2

- 远端世界（Mirage server 类比）可行性评估。
- 消息写隔离/引用（若产品需要）。
- 完整计量与成本归因 UI。

---

## 10. 开放问题

1. `run_code` 长期是否要做兼容层把 PTC 也纳入世界（当前明确不做，只标 unconfined）？
2. Windows 优先还是 Linux 优先（沙箱实现差异大）？
3. `passthrough` 工作区是否允许再挂载子目录、以及权限如何处理（当前未定）？
