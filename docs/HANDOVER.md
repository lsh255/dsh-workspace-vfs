# 交接

> 给接手的新会话：先读这一页，再按 [AGENT-GUIDE](AGENT-GUIDE.md) 动手。
> 结构与字段分别见 [ARCHITECTURE](ARCHITECTURE.md)、[DATA-MODEL](DATA-MODEL.md)。

---

## 0. 三十秒状态

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/lsh255/dsh-workspace-vfs（public） |
| 版本 | **`v0.4.0`**（tag 已发布；规则见 [VERSIONING](VERSIONING.md)） |
| 分支 | `main`，与 `origin/main` 同步 |
| 源码 | `D:\AI\DSH_workspace\build\dsh-workspace-vfs` |
| 宿主 | DSH **0.3.0-rc.1**（桌面版，`resources/app.asar` 可查源码） |
| 安装 | profile `node_modules/dsh-workspace-vfs` → junction → 源码目录 |
| 接线 | 包内 `cordis.patch.yml`（`dsh.bundle.patch`）+ profile 的 `dsh.profile.bundles` |
| 测试 | **193 条 / 9 个文件，全绿** |
| 平台 | 仅 Windows 实测；POSIX 未验证 |
| 数据 | 4 个工作区（见 §5） |

健康检查（DSH 运行时只读）：

```sh
node tools/install.mjs --check            # linked / selected / legacy + 真实 import 全部入口
node test/run.mjs                         # 其余八个文件同理
```

---

## 1. 环境快照

| 项 | 值 |
| --- | --- |
| 源码目录 | `D:\AI\DSH_workspace\build\dsh-workspace-vfs` |
| profile | `C:\Users\Administrator\.dsh\profiles\desktop` |
| 插件数据 | `C:\Users\Administrator\.dsh\storages\dsh-workspace-vfs`（表 / overlay / audit / scratch） |
| 宿主注册表 | `C:\Users\Administrator\.dsh\storages\workspace.json` |
| 会话存储 | `C:\Users\Administrator\.dsh\sessions\--<cwd 编码>--\<sessionId>\session.v4.jsonl.zstd` |
| 端口 | 每次重启变化；以运行时上下文给出的 Web GUI URL 为准 |
| profile 备份 | 每类文件保留一份最新（`cordis.patch.yml.bak-*`、`package.json.bak-*`、`pnpm-lock.yaml.bak-*`） |

`client.js` 是**发布用 bundle**：`factory.jsx` 与 `build.mjs` 不在仓库里，也没有构建链，
所以浏览器侧改动直接改 `client.js`。`node test/client.mjs` 会真加载这个 bundle 兜语法与接线。

---

## 2. 已完成

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| P0-1 | `ctx.shell` 接管（bash/pwsh 进工作区，POSIX 命令语言） | ✅ |
| P0-2 | runner 环境 allowlist | ✅ |
| P0-3 | 工作区策略（命令 deny/allow、路径 hide、继承、影响预览 + 二次确认） | ✅ |
| P0-4 | passthrough 显式化（`kind` 派生 + UI 标注） | ✅ |
| P0-5 | 审计（unconfined / policy-denied / policy-hidden） | ✅ |
| P1-1 | 沙箱（委托 `ctx.sandbox`；virtual ≤ workspace-write；passthrough 继承 preset） | ✅ Windows |
| P1-2 | 资源（overlay 配额、runner 并发上限） | ◐ Job 内存/进程数上限未做 |
| P1-3 | 会话收窄 + 决策账本 | ✅ |
| P1-4 | 挂载凭据（只在 `/mnt/<name>` 内注入；write-only） | ✅ |
| 0.3.0 适配 | `fs.sandboxMode` 能力位、`sessions.get()` 新返回形状 | ✅ |
| bundle 化 | `dsh.bundle.patch` + `dsh.profile.bundles` 选中；插件页可识别；安装不再需要 `.cmd` | ✅ |
| 热启用护栏 | `lib/handover.js` 的 `assertFree()`：stock provider 还占着 `fs`/`shell`/`spillStore` 时给出 "Restart DSH" 提示，而不是裸的重复注册 | ✅ |
| 提交语义 | `commit` 发布后重挂基线；`/diff` 按指纹比较；`/pending` + 未提交角标 | ✅ |
| 当前工作区角标 | 侧栏当前会话所在行显示 `当前 · 物理/虚拟 · 可写/只读`（含临时），随对话切换 | ✅ |
| 会话面板两节 | 0.3 右上会话面板：`工作区`（药丸 + 本区可读）、`智能体状态`（最多 7 条、按工作区分组、有活动 Agent 的优先并带灯；只列 registry 记账内的会话，无标题/已归档/已删除的不出现；代理树不再渲染） | ✅ |
| 状态灯语义 | 黄=等审批、绿=运行中、红=失败、完成=★（常亮，`localStorage` 记住，读过也不灭）；无状态不设标记 | ✅ |
| 会话可见性明细 | `本区可读` 的每个工作区带会话数（`vfs-demo（3 个会话）`），hover 列出最近会话标题，点击跳到最近一条会话 | ✅ |
| 活动 hover 工作区 | `subagents` / `sidechat` 的活动条目 hover 增加一行工作区（子会话按其树节点归属，否则给本会话工作区）；`background-jobs` 自带详情，未遮蔽 | ✅ |

最近提交：

| 提交 | 内容 |
| --- | --- |
| 本轮 | 面板：状态灯改为 黄=等审批 / 绿=运行中 / 红=失败 / ★=完成（193 测试） |
| `9895e1f` | 面板：每个会话树节点显示状态灯（183 测试） |
| `557c1c0` | 面板：会话列表带活动灯与工作区药丸，183 测试 |
| `0af3ef9` | UI 文案：passthrough 显示为「物理」 |
| `0630814` | 当前工作区角标（`describeWorkspaceStatus` + `refreshStatus`），179 测试 |
| `0fd4ec5` | 热启用护栏（`lib/handover.js` + fs/shell/spill 的 `apply`），177 测试 |
| `400e190` | bundle 化：包内补丁层、离线安装器（`--check`）、删除 `.cmd` 与受管块机制，174 测试 |
| `c34c30a` | 0.3.0 适配（fs.sandboxMode / spill 属主 / commit rebase / 未提交角标） |
| `5fb6a6d` | 挂载凭据在审计 argv 里脱敏 |

---

## 3. 下周计划（2026-12-14 ~ 12-20）与待办

**目标**：把"隔离的确定性"补齐（沙箱失败不降级、ACL 不随命令增长），顺手修掉文件缝的三个已知偏差；
分发放到最后，用一次干净 profile 的装/升/回滚把 `v0.4.0` 验一遍。

| 日期 | 内容 | 完成标志 |
| --- | --- | --- |
| 12-14 一 | **沙箱 fail-closed**：`lib/runner.js` 的 `confineFor` 对 `SANDBOX_UNAVAILABLE` / `SANDBOX_PREPARATION_FAILED` / `SANDBOX_INVALID_ROOT` 直接失败，只有"没有 provider"才诚实降级；补 `test/runner.mjs` | 注入抛错的 `confine`，命令失败且审计带错误码；无 provider 仍降级并记 `unconfined` |
| 12-14 一 | **runner 沙箱 root 稳定化**：`workspaceRoot` 用 `scratch/<wsId>`（`dirname(root)`），materialize/collect 仍用 `run-*/work` | 连跑 3 条外部命令，windows-acl 只建 1 组 SID/ACE/私有 temp |
| 12-15 二 | **文件缝三个小修**（各自独立提交）：`fs.writeBytes`；`host:` targetKey 改 `wsId + hostPath`；`applyHunks` 尊重 `isEndOfFile` | `test/smoke.mjs` 覆盖 writeBytes 与跨盘 key；`run.mjs` 覆盖末端锚点补丁 |
| 12-16 三 | **挂载来源校验**（拒绝指向其他工区锚点内部）+ **prune 孤儿 overlay/state 移到 `trash/`** | 纯函数测试 + 一次真实 prune 演练 |
| 12-17 四 | **Git 源安装验收**：干净 profile 用市场 Git 装 `v0.4.0` → 升级到 `main` 快照 → 回滚；记录结果 | 三步都能起来、`install --check` 为 OK |
| 12-18 五 | **POSIX 适配调研**：盘符/大小写/`/` 根边界差异清单，先出结论不改代码 | 一份差异清单 + 是否值得做的判断 |
| 12-19~20 六日 | 缓冲：修验收暴露的问题；面板如有回归优先修 | 全绿 + 一次发布（若改动够一个 MINOR/PATCH） |

> 面板这边按当前状态冻结：黄=等审批、绿=运行中、红=失败、★=完成（常亮），除非出现回归不再改。

| # | 项 | 原因 / 入口 |
| --- | --- | --- |
| 1 | **runner 沙箱 root 改为每工作区稳定目录** | 现在每次 run 用 `scratch/<ws>/run-*/work` 当 `workspaceRoot`；0.3.0 的 windows-acl 按 root 常驻 SID/ACE/私有 temp，会随命令数增长。改 `lib/runner.js` 的 `confineFor`，用 `scratch/<wsId>` |
| 2 | **沙箱失败 fail-closed** | `lib/runner.js` 现在捕获 `confine()` 的任何错误后降级为无沙箱；对 `SANDBOX_UNAVAILABLE` / `SANDBOX_PREPARATION_FAILED` 应直接失败（或把 `requireSandbox` 默认改 true） |
| 3 | `fs.writeBytes` | `plugin/fs.js` 未实现；宿主基类默认拒绝。`World.writeText` 已接受 `Uint8Array`，实现成本低 |
| 4 | `host:` targetKey 冲突 | `plugin/fs.js` 里宿主目标的 key 是 `host:<vpath>`，不同盘符同路径会撞观察键 |
| 5 | patch 忽略 `isEndOfFile` | `applyHunks` 未处理该字段，末端锚点的补丁会被宽松匹配 |
| 6 | 挂载来源校验 | 拒绝把挂载指向别的工区锚点内部（避免递归/遮蔽） |
| 7 | prune 时孤儿 overlay/state 移到 `trash/` | 现在只删表行，磁盘目录留着 |
| 8 | POSIX 适配 | 大小写、盘符、`/` 根路径边界 |
| 9 | ~~`engines.node` 收紧到 `>=24.22.3`~~ | 已完成：`engines.dsh: ">=0.3.0-rc.1 <0.4.0"`、`engines.node: ">=24.22.3"`（见 [VERSIONING](VERSIONING.md) §2） |

可选（产品向）：访问链三级（read → write → host）、面板显示临时帧历史并手动 pop、
`/diff`/`/grants` 写前 stale 检查、客户端消费 `useSectionScroller`。

---

## 4. 已知缺口（不是 bug，别"顺手修"）

1. **`run_code`（PTC）不在世界内**：经 `ctx.subprocess` 起 worker，审计标 `unconfined: true`。
2. **passthrough 工作区没有文件隔离**：读写直接落盘；访问链、策略、授权仍然生效。
3. **会话帧、决策账本、临时权限是内存态**：DSH 重启即清；durable 记录在 `audit.log`。
4. **HTTP 路由默认要认证**：浏览器同源 fetch 带 cookie 正常，命令行 `curl` 会 401。
5. **挂载凭据只在权限面板可编辑**：新建子工作区的对话框不带凭据输入。
6. **测试/探针可能留下假 token**（如 `tok-live`）在 `audit.log` 的 argv 里；那是验证时手写的，不是插件泄漏。
7. **`client.js` 没有源码**：改 UI 只能改 bundle；有 `factory.jsx` 时再恢复构建流程。

---

## 5. 本机数据

| 工作区 | 锚点 | kind | 备注 |
| --- | --- | --- | --- |
| `d99424bf…`（DSH_workspace） | `D:\AI\DSH_workspace` | passthrough | 插件安装前就存在 |
| `398153c6…`（vfs-demo） | `D:\AI\DSH_workspace\vfs-demo` | virtual | 父工作区可读；常用验证对象 |
| `22cc6bcb…`（websession） | `D:\AI\DSH_workspace\websession` | virtual | `access: read`；只读挂载 `_WebSession` |
| `a28ffb69…`（demo2） | `D:\AI\DSH_workspace\test2` | passthrough | 演示"物理磁盘创建 + 用输入名做标题" |

`workspaces.json` 的 `installedAt` 是 `2026-12-11T21:48:42.761Z`（决定哪些工作区算 legacy，**不要删**）。

---

## 6. 自检入口

| 想确认 | 看哪里 |
| --- | --- |
| 插件是否接通 | `node tools/install.mjs --check`（`linked` / `selected` / `legacy` + imports） |
| 最近发生了什么 | `~/.dsh/storages/dsh-workspace-vfs/audit.log`（JSONL，字段见 DATA-MODEL §4） |
| 当前权限/策略/用量 | `GET /dsh-workspace-vfs/state`（需要浏览器 cookie） |
| 未提交改动 | `GET /dsh-workspace-vfs/pending` |
| 宿主注册的工作区 | `~/.dsh/storages/workspace.json` |
| 本包的接线行 | 仓库根 `cordis.patch.yml`（`dsh.bundle.patch`），以及 profile `package.json` 的 `dsh.profile.bundles` |

---

## 7. 交接注意

0. **安装器行为**：`install.mjs` 在 profile 已声明同一个 `link:` 且 junction 指回本 checkout 时跳过 pnpm；
   junction 缺失/指错就地重建。只有首次安装（依赖从未声明）才调用 pnpm——`link:` 不需要 registry，
   但 pnpm 11 的供应链校验会去查所有依赖的元数据，registry 不通时会重试到失败（曾报 `ECONNRESET`）。
   安装器同时把包名追加进 `dsh.profile.bundles`，并把旧版本留在 profile 补丁里的受管块迁走（保留用户行）。
1. **旧受管块已不再使用**：仓库里删掉了 `tools/patch-block.mjs` / `tools/profile-patch.mjs` 与所有 `.cmd`。
   本机 profile 里若还残留 `>>> dsh-workspace-vfs (managed block) >>>` 段，退出 DSH 后跑一次
   `node tools/install.mjs` 即可迁走；用户自己的行会被保留。
2. **工作树**：干净，与 `origin/main` 同步；改动前先跑全量测试（193 条）；未完成项与验收方式见 [ROADMAP](ROADMAP.md)，方向与问答原文见 [DECISIONS](DECISIONS.md)。
3. **重启纪律**：宿主侧改动一次重启，只有 `client.js` 可以 F5；不要让用户为同一批改动重启两次。
4. **不要用插件页热启用本 bundle**：它替换 `ctx.fs`/`ctx.shell`/`ctx.spillStore`，热重载时旧 provider 还在，
   `assertFree()` 会拒绝并提示 "Restart DSH"。正确流程始终是：退出 DSH → `node tools/install.mjs`（或改代码）→ 启动。
   2026-12-13 已实测冷启动：`bash` 落在 scratch、跨区写被拒（`cross-workspace read … is read-only`），说明
   `ctx.shell`/`ctx.fs` 都是本插件；`spill`/`routes`/`access` 同样 active。
5. **用户偏好**：中文、少打扰（只在必须重启时提醒）、先做再报、给结论先给证据。
