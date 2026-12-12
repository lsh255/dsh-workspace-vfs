# 工作区即 VM：从 18 轮讨论到本插件的差距与路线

> 状态：**规划稿**（不含实现）。
> 分支：`arch/workspace-as-vm`，已 rebase 到 `main`（PR #1 已合并）。
> 讨论来源：会话《基模变强后剩余价值 · DSH_workspace》（`session-pyq32l9yobe0`，**18 轮**，跨 DSH_workspace / websession 两处副本）。本文第 1 节按轮次还原它的推导过程。
>
> **定位（用户 2026-12-12 明确）**：本分支是插件的**探索方向**，不属于 `main` 的产品目标。
> `main` 要做的是**一个权限隔离的工作区**：权限由人决定，子工作区里的 agent 必须受这些权限约束。
> 本文的 P0/P1/P2 是探索路线，任何一项要进 `main`，都必须先作为独立任务评审，不代表主线承诺。
> **本分支只提交文档，不实现代码。**

---

## 0. 结论摘要

18 轮讨论最后收敛出的不是"工作区=文件夹"，而是一套**五层结构**：

```
宿主层（硬监控 / 审计账本）
 └─ 工作区 = VM（硬边界）
     ├─ Watchdog（独立 UID，kubelet 式：进程/资源/锚点事务守卫）
     ├─ 记忆结构 = 语义状态锚点（写保护；只能"提案→归约→提交"）
     ├─ Session = 动态用户组（权限聚合 + 资源核算）
     │    └─ Agent = UID（行动主体，独立 capabilities）
     │         └─ 子代理 = 进程/线程（继承父 UID，cap 子集，归责父级）
     └─ Session track = append-only 原始证据流
Super-Agent 层：Router（调度入口，不是超级用户）+ Mandate（人签发的授权）+ Dream Memory（整理）+ 小型 LLM（环境适配学习）
```

对照本插件：

- **做对的**：存储层（overlay 镜像）、挂载、审计——相当于 VM 的"虚拟磁盘 + 共享目录"。
- **缺的（硬骨头）**：执行/网络**硬边界**、**身份骨架**（组/UID/交集）、**语义状态锚点**、**Watchdog**、**宿主层监控与配额**、**Mandate**、**验证与学习闭环**。
- **多做的**：用一整套**应用层文件权限**（grants / peers / access chain / host:true 收养）去替代身份系统——方向对、层面错；外加死代码（虚拟 shell）和与"VM"最冲突的 `host:true` 双语义。

一句话：**我们造了"一块带权限的盘"，没造"一台机器"**；而这 18 轮里，机器的价值在身份、锚点、运维、验证——不在盘。

---

## 1. 讨论的三个阶段（按轮次）

### 阶段 A：harness 变薄后剩什么（T1–T5）

| 轮 | 问题 | 结论 |
| --- | --- | --- |
| 1 | 基模越强、harness 越薄，还剩什么 | 外部状态锚点、独立验证权、场景反馈资产、治理骨骼；工程哲学 *Build to Remove* |
| 2 | RSI 的验证怎么做 | 留出集、不可变验证内核 + 统计门控、提交门控、沙箱、隐性破坏审计；只在"机器可检查切片"闭环 |
| 3 | 状态锚点 / 场景资产 vs EvoSkills / 治理骨骼 | 锚点=钉住事实；技能≠场景资产；治理骨骼=身份/权限/审计/成本 |
| 4 | 一等 IAM 主体 | 独立标识、权限**交集**、会话级短时凭证、审计绑定"谁代表谁在哪" |
| 5 | Mirage 是否一等 IAM | 运行时能力沙箱强、身份治理弱（会话窗口内的边界，不是持久身份档案） |

### 阶段 B：把概念钉成可施工的定义（T6–T10）

| 轮 | 问题 | 结论 |
| --- | --- | --- |
| 6 | 状态锚点能等同 session track 吗 | 不能：track 是记录层，锚点是跨 session、可验证、可恢复的语义事实层 |
| 7 | 锚点=语义级/跨 session/模型不可改/身份约束/环境记忆？ | 基本准确；"记忆"改为**可核查的外部事实**；正式定义见下 |
| 8 | 有一等 IAM 的治理框架吗 | NIST 原则、Entra Agent ID、SPIFFE、Airlock、APS、AgentMesh、AGNTCY；缺"身份生命周期行政层" |
| 9 | 能否借 Linux 身份体系 | 能：UID/capabilities/namespaces/eBPF LSM/cgroups/进程身份；缺委托语义、跨主机解析、行政层 |
| 10 | A2A 怎么处理身份 | 只标准化"通信+标准认证"，授权与委托留白；扩展层（cA2A/APS）在补 |

T7 给出的锚点定义（后文反复引用）：

> **语义级的、跨 session 的、写保护且可验证的、受身份约束与审计的、携带环境状态与证据的外部事实层。**

### 阶段 C：具体架构推导（T11–T18）

| 轮 | 问题 | 结论 |
| --- | --- | --- |
| 11 | 工作区=VM、session=用户组、agent=用户、子代理不算用户？ | 能逐项落到 Linux 原语；三处微调：**动态组**、子代理**可剥离 cap**、组权限与 UID 权限取**交集**而非并集 |
| 12 | 工作区用 VM 还是 Docker | 不可信代码 → **microVM**（Firecracker ~150ms）；VM 的独立内核让身份映射与锚点有可信底座 |
| 13 | VM 集群里 A 能访问 B 吗 | 能，但要显式开通道（NFS/SSHFS/SSH/Ansible）；**隔离是默认，访问是例外** |
| 14 | Sub-agent 作为集群运维 | Router/Worker 分层 + 运维 sub-agent 的 reconcile；**运维者只调窄接口，不给全权** |
| 15 | Super-agent 作为集群运维 | Router=调度器**不是超级用户**；Mandate（人签发）；保留**不经过 Router 的独立审计回路** |
| 16 | 每 VM 放 watchdog + 记忆结构，session track 作原始日志 | 三层职责成立；锚点只能"提案→归约→提交"；监控分两层（VM 内语义 / 宿主硬信号） |
| 17 | watchdog 作为 root | 收敛为 **capability 子集**的运维管理员；**锚点写保护必须在 VM 外或密码学层面**；谁监控监控者 |
| 18 | watchdog 作为 kube-proxy + dream memory + 小 LLM 学习 | kube-proxy 类比需修正为 **kubelet + sidecar**；Dream 只能**提案**；小 LLM 学习必须**留出验证**，改进走"环境适配/技能先验"而非改大模型权重 |

---

## 2. 目标架构（会话最终形态）

### 2.1 分层与职责

| 层 | 主体 | 职责 | 强制点 |
| --- | --- | --- | --- |
| 宿主层 | 集群控制面 / 审计账本 | VM 存活、cgroup 计量、跨 VM 异常；**不读** Guest 语义 | hypervisor / Job object / cgroup |
| 工作区（VM） | 硬边界 | 独立内核或等价强隔离；namespace/容器/ACL 边界 | 内核 |
| Watchdog | 独立身份（非 Agent UID） | 进程存活、卡死、资源回收、锚点**事务守卫**、触发恢复；规则引擎，不用 LLM | 独立 UID / 服务账户 + capability 子集 |
| 记忆结构 | 状态锚点 | 语义事实 + 证据 + 恢复点；写保护 | 锚点服务/宿主侧写入验证 |
| Session | 动态组 | 权限聚合、资源核算（cgroup 按组记账） | 组权限 ∩ 策略 |
| Agent | UID/SID | 行动主体、独立 capabilities、独立审计 | 内核 UID 语义 |
| 子代理 | 进程/线程 | 继承父身份，cap 子集（`capset` + `no_new_privs`），归责父级 | 内核 |
| Session track | append-only | 原始证据流（可重放归约） | `chattr +a` / 只允许 `O_APPEND` |
| Super-Agent | Router / Mandate / Dream / 学习节点 | 调度、授权、整理、学习 | 窄接口 + 提案制 + 留出验证 |

### 2.2 两条不变量

1. **权限 = 交集**：`Agent capabilities ∩ Session 组权限 ∩ 工作区策略 ∩ Mandate 范围`。
2. **验证权不留在生成者手里**：锚点由 Watchdog 提案、宿主/锚点服务验证落盘；Dream 的结果也只能提案。

---

## 3. 本插件现在是什么（逐层对照）

| 目标层 | 插件现状（代码位置） | 差距 |
| --- | --- | --- |
| VM 硬边界 | overlay + 路径投影（`lib/vfs.js`、`plugin/fs.js`）；bash/pwsh/run_code 是宿主 | ❌ 只有文件工具在边界内；无进程/网络/内核边界 |
| 动态组 | 无。Session 是对话，不是权限聚合单元（`lib/session-access.js` 只做读权限） | ❌ 无组、无 cgroup 记账 |
| Agent UID | 无。所有 Agent 共用宿主身份与环境变量 | ❌ 无独立身份/能力集 |
| 子代理进程 | 有子代理（DSH），但无 UID/cap 语义；审计归到父会话 | ◐ 概念对，缺内核语义 |
| 权限交集 | `lib/grants.js`（有向读矩阵）+ `lib/access.js`（read/write 链） | ◐ 是应用层文件 ACL，不是身份交集 |
| 状态锚点 | overlay（写层）+ `commit`/`discard` + 会话日志 | ◐ 有原料；**无语义锚点、无提案管线、无写保护** |
| Session track | DSH 会话事件日志（append-only 存储） | ◐ 接近；无写保护强制、无"从 track 重放归约"工具 |
| Watchdog | 无。只有 access 帧回合过期、`/state` 收养/对账 | ❌ |
| 宿主层监控 | 无 cgroup/Job 计量 | ❌ |
| Router / 运维层 | DSH `subagent` / `workflow`（一次性），无持久 Router | ◐ |
| Mandate | 无。只有 approval（且只用于升权） | ❌ |
| Dream Memory | 无 | ❌ |
| 学习节点 | 无 | ❌ |
| 跨 VM 通道 | `mounts`（read/overlay）+ `peers`（只读视图） | ◐ 只有文件层，无网络/远程执行通道 |

---

## 4. 缺少什么（按"不做就名不副实"排序）

### G1 执行/网络硬边界（最痛）
一句 `pwsh -c "Get-Content D:\别的工作区\secret"` 绕过整张矩阵。不是实现漏了，是**边界位置错了**：VM 的边界在 hypervisor/内核，我们的边界只在 `ctx.fs`。
→ 统一"工作区执行器"：cwd 绑定 + env 清洗 + OS 隔离（Windows：Job object + restricted token + ACL；Linux：namespace + cgroup）；做不到时显式 `unconfined: true`，别假装有边界。

### G2 身份骨架
没有 Session 组、没有 Agent UID、没有能力集与交集计算。现有 grants/access 是**文件级**的替代品，回答不了"这个 Agent 代表谁、能做什么"。
→ 身份骨架 v1：组（会话）、进程身份（Agent）、子代理继承 + cap 子集、交集计算器。

### G3 语义状态锚点
只有单向 `commit`。没有"任务到哪、哪些事实已确认、证据是什么、从哪恢复"的语义层；也没有提案→归约→提交的写入管线与写保护。
→ 锚点 v1：复用会话日志当 track，加语义锚点文件 + 提案队列 + 归约/提交 + ACL 写保护 + 回滚。

### G4 Watchdog
没有进程/锚点/配额的本地监督者。access 过期、收养对账、prune 都是被动的。
→ 规则引擎（非 LLM）：进程存活、锚点事务完整性、孤儿 overlay、access 过期、配额超限。

### G5 宿主层监控与配额
无 Job/cgroup 计量：不知道一个工作区用了多少 CPU/内存/磁盘，也无法限制。
→ 用量计量 + 上限 + `/state` 暴露 + UI。

### G6 Mandate
approval 只回答"这次升权行不行"；目标架构需要**人签发的任务授权**（范围/时限/可逆），Router 只分派 Mandate，不能自签。
→ Mandate 对象 + 交集计算 + 审计绑定。

### G7 验证与学习闭环
没有留出验证、没有 Dream 整理、没有从锚点提取环境规则的学习节点。会话结论明确：改进信号不能由被改进者裁决。
→ Dream（提案制）+ 学习节点（留出工作区验证后才启用规则）。

### G8 跨 VM 通道
`mounts` 只是文件层；没有"显式开洞"的网络/远程执行通道（NFS/SSH 类比），也没有通道级审计。

---

## 5. 多做了什么（与目标架构对照）

| # | 过度设计 | 为什么是过度 |
| --- | --- | --- |
| O1 | 用 grants/peers/access chain 承担身份与授权 | 目标里权限来自 UID∩组∩策略∩Mandate；文件 ACL 只是其中一层的近似，却成了整个系统的"权限感" |
| O2 | `host:true` 双语义 + 收养启发式 | 与"工作区=VM"最冲突：有些工作区根本没有"机器"；启发式出过两次事故（PITFALLS §8/§10） |
| O3 | 用目录祖先表达层级 | VM 用 id/label 组织；路径嵌套把"文件夹"和"机器"绑死 |
| O4 | 访问链 LIFO 栈 + 逐级 + 回合过期 | 目标里是 Mandate + 会话级凭证；栈是简化替代，还引入了 stack 语义负担 |
| O5 | overlay mount / peers 世界 | 跨 VM 访问在目标里是**显式通道**（NFS/SSH 类比），不是文件系统命名空间；overlay mount 实际几乎没用 |
| O6 | 虚拟 shell（`plugin/shell.js`） | 保留未启用，死代码 |
| O7 | runner 白名单无隔离 | 半成品控制，容易给人"已安全"的错觉 |
| O8 | 会话权限复用文件矩阵 | 目标里 console 与 disk 是两类权限；现在无法表达"能看会话、不能读文件" |
| O9 | 隐藏标记文件决定世界类型 | 复制/迁移会改变工作区类型（PITFALLS §17 的稳定标识问题同源） |

---

## 6. 设计原则（施工纪律）

1. **可强制才叫边界**：内核/OS 强制（Job/ACL/namespace/cgroup/eBPF/锚点服务），否则在 README 里标 advisory。
2. **权限是交集，不是叠加**：组不能放大 UID，Mandate 不能放大工作区策略。
3. **锚点只能"提案→归约→提交"**：写保护在生成者之外；Watchdog 是提案者，宿主/锚点服务是验证者。
4. **归责链在身份层**：Workspace → Session(组) → Agent(UID) → 子代理(进程)；应用层只做关联，不重造锚点。
5. **监控与被监控分离**：VM 内 Watchdog（语义/进程）、宿主层（硬信号）、独立审计账本（不经过 Router）。
6. **Build to Remove**：每加一层先问"删掉它，谁会真的变差"；不产生强制力的层就是待删清单。

---

## 7. 路线图

### P0 —— 先造出"机器"的最小闭环

| 项 | 内容 | 验收 |
| --- | --- | --- |
| **P0-1 执行边界** | 统一"工作区执行器"接管 bash/pwsh/run_code/runner：cwd、env allowlist、OS 隔离（Windows Job object + restricted token + ACL；Linux namespace + cgroup）；不可隔离时显式 `unconfined` | 子工作区执行宿主路径读不到父区；审计记录隔离方式与实际 cwd |
| **P0-2 身份骨架 v1** | Session=动态组（内存+审计层）、Agent=进程身份（SID/Job）、子代理继承 + cap 子集；实现交集计算（工作区策略 ∩ 现有 access/grants ∩ 预留 Mandate） | 能回答"这个动作以谁的身份、在哪个组、受哪条策略约束"；组权限不能放大 Agent 权限 |
| **P0-3 状态锚点 v1** | 复用会话日志作 track；新增语义锚点（提案队列 → 归约 → 提交）、ACL 写保护、恢复/回滚；commit 前冲突校验 | 能回到上一锚点；Agent 不能直接改锚点；外部改锚点被检测 |
| **P0-4 Watchdog v1** | 规则引擎（不用 LLM）：进程存活、锚点事务完整性、孤儿 overlay、access 过期、配额超限 | 模拟 Worker 卡死/overlay 残留/锚点损坏，能被发现并按策略处置 |

### P1 —— 治理骨骼

| 项 | 内容 |
| --- | --- |
| P1-1 宿主层监控 | Job/cgroup 计量、配额、`/state` 用量、UI |
| P1-2 Mandate | 人签发的任务授权（范围/时限/可逆）；Router 只分派，不能自签；审计绑定"谁代表谁" |
| P1-3 跨 VM 通道 | 显式 mount/远端执行通道（NFS/SSH 类比）+ 通道级审计；默认不可达 |
| P1-4 审计查询与归责视图 | workspace→session→agent 的查询/聚合 |

### P2 —— 闭环与减法

| 项 | 内容 |
| --- | --- |
| P2-1 Dream Memory | 整理只能提案；`safe_auto` 仅限低风险高置信 |
| P2-2 学习节点 | 从锚点提取环境规则，留出工作区验证后才启用；不改大模型权重 |
| P2-3 microVM 路线 | Linux + Firecracker 可行性验证（为不可信代码准备） |
| P2-4 减法 | 删虚拟 shell；`host:true` 收敛为显式 `passthrough` 类型；评估 grants/peers 迁移到身份策略 |

---

## 8. 非目标

- 不做真 hypervisor / 每工作区内核 / GPU / 热迁移（P2 只做 microVM 可行性验证）。
- 不替换 bash/pwsh（PTC 运行时依赖它们起 worker）。
- 不追求 OCI 兼容。
- 不在 Windows 上硬造 Linux UID/namespace；用 SID/Job/ACL/受限令牌做等价物，语义差异写清楚。

---

## 9. 待拍板

1. **平台优先级**：先把 Windows（SID/Job/ACL）这条做扎实，还是直接走 Linux+microVM？当前 DSH 运行在 Windows，建议先 Windows 等价物，microVM 作为 P2。
2. **Watchdog 的形态**：纯规则引擎（建议），还是允许 LLM 参与语义判断？（LLM 会引入"谁监控监控者"的递归。）
3. **锚点存哪**：VM 内独立服务（方案 C）还是宿主侧服务（方案 A）？前者轻、后者强，建议 v1 做"VM 内独立服务 + 宿主只读镜像"。
4. **Mandate 是否现在引入**：它会把 approval 从"升权确认"升级成"任务授权"，是 P1 最大的一块，先做 P0 还是并行？
5. **保留 grants 吗**：迁移期保留（文件级 ACL 仍有价值），长期是否被身份策略取代？
6. **Dream/学习节点是否在范围内**：会话里它们属于 Super-Agent 层，不属于这个插件；建议只留接口/文档，不在本仓库实现。

---

## 10. 相关文档

- [README](../README.md) 隔离边界与 *Honest limits*；[ARCHITECTURE §14.2](ARCHITECTURE.md) 已知缺口。
- [PITFALLS §8/§10/§17](PITFALLS.md)：收养启发式、空目录判定、稳定标识缺失的现场记录。
- [HANDOVER](HANDOVER.md)：当前环境、分支与验证状态。
