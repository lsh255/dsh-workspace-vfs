# 实施与验证流水

按日期记录"做了什么、当时测试多少、怎么验证的"。当前状态看 [HANDOVER](HANDOVER.md)，实现细节看 [ARCHITECTURE](ARCHITECTURE.md)。

---

## 2026-12-12

### 基础能力（插件首版）

- **嵌套工作区**：按目录祖先关系建树；父子默认只有父可读子，非传递。
- **虚拟世界**：`/`（overlay）、`/mnt/<name>`（read/overlay 挂载）、`/tmp`（ram）、`/peers/<ws>`（按矩阵只读）。
- **显式提交**：`commit` 把 overlay 写进锚点，`discard` 丢弃；磁盘只有标记文件。
- **访问链**：整工作区 read ↔ write 的 base + 临时帧（LIFO、一次一级、回合结束回落），agent 升权要审批。
- **会话层**：`session_search` 等 5 个工具与文件共用矩阵；跨工作区读会话、`workspace` 过滤。
- **客户端**：侧栏树、挂载/授权/访问面板、diff/commit/discard。

### 关键修复

- **glob/grep 接管**：preset 在会话 scope 注册，全局注册永远被遮；改为 `agent/created` 时用
  `agent.ctx.tools.register` 注册进 agent scope（`test/search.mjs` 10 条）。
- **工具 schema 事故**：8 个工具的 `parameters` 是裸属性表，`pattern` 撞 JSON Schema 关键字，
  每回合 400。全部改成 object root，`lib/tool-schema.js` 注册前断言（`test/schema.mjs` 12 条）。
  详见 [PITFALLS §15](PITFALLS.md)。
- **标题消歧**：同名会话用"工作区标题 + 创建时间"区分；复制引用不带锚点路径（[PITFALLS §17](PITFALLS.md)）。

### 执行缝 P0-1 / P0-2

- 托管块接管 `ctx.shell`：停用 stock `bash-sandbox` / `pwsh-sandbox` / `tool-pwsh`，Windows 打开
  `tool-bash`，插入 `workspace-vfs-shell`；`ctx.subprocess` 不动（PTC 用）。
- 命令走工作区 world：内建命令在 overlay 上，白名单二进制进受控 runner（scratch 物化、只回写
  overlay、超时/回收、审计）。
- env 从"黑名单"改成 **allowlist**（`KEEP_ENV` + `envAllow` + 每次 `extraEnv`），Windows 上
  Node/libuv 自补的必需变量单独解释（[ARCHITECTURE §14.3](ARCHITECTURE.md)）。
- Windows 命令语法从 PowerShell 变成 POSIX；`pwsh` 工具按 agent 用 `tools.restrict` 隐藏
  （preset 行 profile patch 改不到，[PITFALLS §18](PITFALLS.md)）。
- 测试 **140 条**。

---

## 2026-12-13

### 工作区策略 P0-3

- `lib/policy.js`：命令前缀/通配 deny/allow、隐藏路径 glob（祖先包含）、祖先折叠（只能收窄）。
- 执行点：`plugin/shell.js`（`exit 126`，审计 `policy-denied`）、`plugin/fs.js`（隐藏=不存在，审计
  `policy-hidden`）；`lib/hidden-world.js` 让 shell 内建与 runner 物化也看不到隐藏路径。
- UI：工作区菜单「策略」独立 Modal，保存前二次确认（`/policy/preview` 用最近 `runner-run` 审计 +
  世界路径采样说明影响）；创建子工作区只显示继承提示。
- 测试 **156 条**。

### passthrough 显式化 P0-4

- `kind: 'passthrough' | 'virtual'` 由 `host` 派生（`normalizeTable` 覆盖旧值，旧表自动迁移）；
  `/state` 带出；侧栏标「直通」，hover 写"读写直接落盘（无文件权限隔离）"。
- 测试 **157 条**。

### 沙箱 P1-1

- runner 在 spawn 前调 `ctx.sandbox.confine`（DSH 的 windows-acl restricted-token runner），
  `workspaceRoot` = scratch work 目录；virtual 工作区最多 `workspace-write`（收窄 preset），
  passthrough 继承 preset；无 provider 时诚实降级 `unconfined: true`。
- 审计 `sandbox: {mode, denied, enforcement, runnerFailed}`（对齐 `dsh-tool-bash` 的 output schema；
  形状不匹配曾导致所有外部命令报 `invalid output: value is not lossless JSON`）。
- 真机验证（vfs-demo，preset=danger-full-access）：往 Desktop 写 → **EPERM**；工作区内写回 overlay；
  审计 `unconfined:false`、`enforcement:"partial"`。
- 测试 **162 → 164 条**（补 denial/runnerFailed 分类）。

### 资源约束 P1-2

- `lib/quota.js`：每个 virtual 工作区 overlay 字节上限（默认 256MB），`World.writeText` 前置检查
  （超限 `ENOSPC`）；`/state` 带 `usage`；passthrough 不配额。
- runner `maxConcurrent`（默认 4）信号量。
- Job object：沙箱后端已是 kill-on-close（终止回收后代）；**内存/活动进程数上限未做**。
- 测试 **167 条**。

### 会话收窄 + 决策账本 P1-3

- 会话帧：`narrowPolicy` / `popPolicy` / `expireSessionPolicy`（内存、按 wsId、回合结束消失）；
  有效策略 = 祖先链再折叠会话帧，帧只能加 deny/hide、只能交集 allow。工具 `workspace_policy`。
- 决策账本：`recordDecision` / `listDecisions` / `resolveDecision` / `answerDecision`；
  `command-denied`（shell 拒绝）与 `access-raise`（审批请求，pending→approved/rejected）入账；
  agent 的 `workspace_ledger` 只读，人通过侧栏「决策账本」或 `POST /ledger/answer` 回答。
- 测试 **170 条**（smoke 33、schema 13）。

### 挂载凭据 P1-4

- `lib/mount-env.js`：`normalizeMountEnv` / `mountEnvKeys` / `parseMountEnvText`（名称、长度、条数上限）。
- `mountEnvFor`：只在 runner cwd 落在 `/mnt/<name>` 子树内时把该挂载的 `env` 合并进子进程环境；
  宿主 allowlist 不变，值不写 overlay。
- `/state` 的挂载只返回 `envKeys`；审计 `runner-run` 只记 `credentialKeys`/`mountId`。
- UI：权限面板每个挂载下 "KEY=VALUE" 输入 + 清除；留空保持、输入替换。
- 测试 **172 条**（run 35、smoke 34）。

### 文档整理

- 新增 [docs/README.md](README.md)（索引 + 当前状态）与本文件（日期流水）。
- HANDOVER 收敛为"当前状态 + 下一步"，历史段落移到本文件；ARCHITECTURE §15 的路线图同步现状。
