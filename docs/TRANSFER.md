# 交接给下一个会话（2026-12-13 收工）

> 明天从这里开始。30 秒能读懂的事实优先，细节都指到别的文档。
> 工作树是干净的；`main` 最新 `5fb6a6d`。

## 一句话状态

`dsh-workspace-vfs` 已把"工作区 = 有权限边界的 VM"做到 **P0 全完成 + P1-1～P1-4 完成**
（沙箱、资源配额、会话收窄、决策账本、挂载凭据），只剩 P1-2 的 Job 内存/进程数上限（要 native）
和一组健壮性/平台项。测试 **172 条全绿**。

## 明天第一件事

> **2026-12-13 夜更新：宿主已升到 0.3.0-rc.1。** 核对结果见 [UPGRADE-0.3.0](UPGRADE-0.3.0.md)。
> 插件整体仍能工作（shell 接管、工具注册与路径、搜索遮蔽、客户端 slot 都实测正常），但有两处必须修：
> ① `plugin/spill.js` 用 `sessions.get().session.header` 取 cwd，0.3.0 改成返回 Session → 溢写文件从不落盘（已实测复现）；
> ② `ctx.fs` 缺 `sandboxMode` 能力位 → `read-only` preset 下 `write`/`edit`/`apply_patch` 不被拦（安全）。
> 另有 runner 沙箱 root 泄漏、沙箱失败 fail-open 两项建议一并处理。下面的"健壮性两项"排在它们之后。
> 托管块那个"外来行会被 enable 删掉"的坑也修了（`applyBlock` 把外来行搬到块上方，`disable` 同样保留，
> 折行 `!!js` 不再误判 stale）；profile 目录里 30+ 份快照已清到每类文件一份最新。
> **注意**：当前 `cordis.patch.yml` 没有在 DSH 运行时改写（按纪律），那行设置仍在块内、但已无害。

1. 让用户 **重启 DSH**（激活 `5fb6a6d` 的审计脱敏；其余验证过的代码已在运行）。
2. 然后从 **健壮性** 里挑两个小项做（建议顺序）：
   - **挂载来源校验**：拒绝把挂载指向别的工区锚点内部（避免递归/遮蔽）。
   - **commit 冲突策略**：锚点文件在 commit 前被外部改过时，先报冲突而不是直接覆盖。
   做完再考虑访问链三级 / 链历史面板 / prune trash。

## 环境

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/lsh255/dsh-workspace-vfs（public，`main`） |
| 源码 | `D:\AI\DSH_workspace\build\dsh-workspace-vfs`（仓库工作副本） |
| 安装 | profile `node_modules\dsh-workspace-vfs` → **junction** → 源码目录 |
| 接线 | profile `cordis.patch.yml` 末尾的托管块（全 `!!js` 闸门） |
| DSH | `C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness`（**0.3.0-rc.1**；适配清单见 [UPGRADE-0.3.0](UPGRADE-0.3.0.md)） |
| 平台 | 仅 Windows 实测；POSIX 未测 |

**健康检查**（DSH 运行时可跑，只读）：

~~~sh
node tools/profile-patch.mjs status      # 期望：PRESENT (plugin wiring active) + imports cleanly
node tools/install.mjs --check            # 从 profile 真实 import 全部入口
node test/run.mjs                         # 以及 shell/runner/smoke/session/search/schema/client/policy
curl http://127.0.0.1:<port>/dsh-workspace-vfs/state
~~~

## 进度

| 项 | 状态 |
| --- | --- |
| P0-1 shell 接管 / P0-2 env allowlist | ✅ |
| P0-3 工作区策略（独立 UI + 二次确认） | ✅ |
| P0-4 passthrough 显式化（`kind` + UI 标「直通」） | ✅ |
| P0-5 审计（unconfined / policy-denied / policy-hidden） | ✅ |
| P1-1 沙箱（借 DSH `ctx.sandbox`，virtual 最多 `workspace-write`） | ✅ 真机 EPERM 验证 |
| P1-2 资源（overlay 配额 + runner 并发） | ◐ Job 内存/活动进程数上限未做（需 native/FFI） |
| P1-3 会话收窄 + 决策账本 | ✅ |
| P1-4 挂载凭据（只在该挂载 `/mnt/<name>` 内注入） | ✅ 真机验证 |
| POSIX / 访问链三级 / 链历史 / 写前对账 / prune trash / commit 冲突 / 挂载来源校验 | ⬜ |

## 最近提交

| 提交 | 内容 |
| --- | --- |
| `5fb6a6d` | 注入凭据在审计 argv 里脱敏为 `***`（**需重启生效**） |
| `7325176` | 挂载凭据：`mount.env`、区内注入、`/state` 只回显键、审计只记键 |
| `e37f48d` | P1-3 真机验证记录 |
| `7dc6107` | 会话收窄帧 + 决策账本 + `workspace_policy`/`workspace_ledger` |
| `24a8ab0` | 文档大扫除：索引 + HANDOVER/HISTORY 拆分 |
| `43b0d86` | overlay 配额 + runner 并发上限 + `/state.usage` |
| `94bed88`/`cd136dc` | 沙箱真机验证 + 说明 |

## 关键文件

| 内容 | 位置 |
| --- | --- |
| 服务本体（表/世界/策略/账本/配额） | `index.js` |
| 文件缝 | `plugin/fs.js`（隐藏=不存在） |
| 执行缝 | `plugin/shell.js`、`lib/runner.js`（env allowlist、沙箱委托、审计）、`lib/hidden-world.js` |
| 策略 | `lib/policy.js`（匹配/隐藏/继承/影响） |
| 凭据 | `lib/mount-env.js` |
| 工具注册 | `plugin/tools-access.js`（access + policy + ledger）、`plugin/tools-session.js`、`plugin/tools-search.js` |
| HTTP | `plugin/routes.js`（`/state`、`/create`、`/mounts`、`/policy`、`/ledger`…） |
| 客户端 | `client.js`（**发布 bundle，直接改这里**；`factory.jsx` 不在仓库） |
| 托管块生成 | `tools/patch-block.mjs`、`tools/install.mjs`、`tools/verify.mjs` |
| 测试 | `test/{run,shell,runner,smoke,session,search,schema,client,policy}.mjs` |

## 操作纪律（都是踩过的坑）

1. **不要在 DSH 运行时手改 `cordis.patch.yml`**，也不要用插件页热启用；改宿主 patch 走
   `INSTALL.cmd` / `node tools/install.mjs`（离线、自动回滚）。
2. 宿主代码改动 → **重启 DSH**；只有 `client.js` → **F5**。一次改动尽量只要求一次重启。
3. 工具注册的 `parameters` 必须是 JSON Schema object root；改完先跑 `test/schema.mjs`
   （裸属性表会让每个回合 400，[PITFALLS §15](PITFALLS.md)）。
4. 新增工具/测试后同步更新测试数与 [ARCHITECTURE §13](ARCHITECTURE.md)。
5. 桌面自动化不可用：`windows_desktop` reveal 返回空，别指望截图核对 UI。
6. 用户偏好：中文、少打扰、先做再报、发现问题先给证据再改。

## 文档地图

[docs/README](README.md)（索引 + 现状）· [ARCHITECTURE](ARCHITECTURE.md)（实现）·
[ABSTRACTION](ABSTRACTION.md)（抽象与任务状态）· [HANDOVER](HANDOVER.md)（环境/决策/纪律）·
[PITFALLS](PITFALLS.md)（18 条坑）· [HISTORY](HISTORY.md)（日期流水）

## 已知缺口（别当成 bug）

- `run_code`（PTC）仍走宿主 `ctx.subprocess`，审计标 `unconfined`；这是刻意边界。
- 沙箱 enforcement 是 `partial`（网络等不在词表）；Job 只提供 kill-on-close，没有内存/进程数 limit。
- 会话帧、决策账本都是**内存态**，DSH 重启即清；durable 记录在 `audit.log`。
- 让渡给 passthrough 的工作区继承 DSH preset（当前本机是 `danger-full-access`），不包沙箱。
- 挂载凭据目前只能在**权限面板**里编辑；「新增子工作区」的挂载不带凭据 UI。
- 测试留下的假 token（如 `tok-live`/`tok-123`）可能出现在 `audit.log` 的 argv 里（验证时手写的），
  不是插件泄漏；工作区数据已清理干净（vfs-demo 无测试挂载/策略/文件）。
