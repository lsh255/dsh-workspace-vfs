# 版本规范

> 一句话：**插件版本 = `package.json` 的 `version`，发布 = 同名 git tag。**
> 宿主版本、数据格式、插件版本是三条独立的轴，谁都不拿谁当自己的版本号。

---

## 0. 三条轴

| 轴 | 值写在哪 | 谁读它 | 规则 |
| --- | --- | --- | --- |
| **插件版本** | `package.json` → `version` | 插件市场 / Git 安装 / 用户 | 语义化，见 §1；与宿主版本无关 |
| **宿主兼容** | `package.json` → `engines.dsh`、`engines.node` | DSH 启动时的兼容检查、pnpm | 声明**最低可用**，见 §2 |
| **数据/协议格式** | 代码常量（`TABLE_VERSION` 等）、文档 | 运行时自己 | 只在"旧数据读不懂"时升，见 §6 |

三条轴互不借用：宿主升到 0.4 不代表插件升到 0.4；插件升到 0.4 也不代表需要宿主 0.4。

---

## 1. 插件版本（当前 0.x 阶段）

语义化版本 `MAJOR.MINOR.PATCH`，但 **0.x 阶段 MAJOR 固定为 0**：

| 位 | 什么时候升 | 例子 |
| --- | --- | --- |
| `MINOR` | 新能力，或**任何可观察的行为变化**（0.x 允许破坏性变更） | 新增路由/工具/面板节；权限或错误语义变化；`cordis.patch.yml` 行变化 |
| `PATCH` | 修复、文档、测试、内部重构、性能，**对外行为不变** | 修 spill 属主；修托管块外来行；安装器离线化 |
| `MAJOR` | 1.0 之后才用 | — |

**什么算"可观察的行为变化"**（升 MINOR 而不是 PATCH）：

- 默认值（配额、超时、并发、`requireSandbox` 等）；
- 权限语义（拒绝码、隐藏路径、访问链档位）；
- 路由字段、工具名/参数、审计 `kind`/字段的**增删改**（只增字段不算行为变化，见 §6）；
- `cordis.patch.yml` 的接线行或替换的服务集合；
- 用户能看到的 UI 结构（面板节、角标含义）。

**进入 1.0 的条件**（三条都满足）：

1. 至少两个宿主小版本验证过（当前只有 0.3.x）；
2. 安装 → 升级 → 回滚这条路径有外部用户走过；
3. 数据格式（§6）连续两个 MINOR 没动过。

---

## 2. 宿主兼容声明

DSH 的兼容检查是 `semver.satisfies(runtime, range, { includePrerelease: true })`，
所以 **rc 版本可以精确写进区间**，不需要"绕开 prerelease"。

当前（`package.json`）：

```json
"engines": { "dsh": ">=0.3.0-rc.1 <0.4.0", "node": ">=24.22.3" }
```

规则：

1. 下限写**真正能跑的最低版本**，不写"可能也行"的旧版本。本插件依赖 0.3 的
   `ctx.fs.sandboxMode`、`sessions.get()` 返回 Session、`conversation.session.panel.*` 槽位，
   所以下限是 `0.3.0-rc.1`。
2. 上限跟着宿主的**破坏性边界**走：0.4 之前保持 `<0.4.0`；适配 0.4 之后改下限或放宽上限，
   并在同一个 MINOR 里写清楚。
3. `engines.node` 与宿主要求一致（当前 `>=24.22.3`）。pnpm 在 `engine-strict` 下会因此拒绝安装。
4. 不要写 `*`、`>=0.2.0` 这种"看起来兼容"的宽松区间——装上了再崩比装不上更糟。

---

## 3. Tag 与发布

| 项 | 规则 |
| --- | --- |
| 名字 | `vX.Y.Z`（预发布 `vX.Y.Z-rc.1`），与 `package.json` 的 `version` 完全一致 |
| 类型 | **annotated tag**（`git tag -a`），轻量 tag 不算发布 |
| 指向 | 发布提交（release commit）；tag 之后不再往这个版本里加提交 |
| 说明 | 3–10 行，面向使用者：新增 / 变更 / 修复 / BREAKING；不复制提交原文 |
| 不可变 | 已推送的 tag 不移动、不复用；发错了就发下一个 PATCH，并在说明里写"撤销 vX.Y.Z" |
| `main` | 永远处于可安装状态；未发版的修复留在 `main`，下次随 tag 发布 |

**市场 / Git 安装的语义**：安装固定到 tag → 升级 = 换 tag → 回滚 = 回到上一个 tag。
没有 tag 的仓库只能装 `main` 的 HEAD，"回滚"就退化成猜提交，这正是要避免的乱。

---

## 4. 发布清单

```sh
# 1 全绿（九个文件）
node test/run.mjs && node test/shell.mjs && node test/runner.mjs && node test/smoke.mjs \
  && node test/session.mjs && node test/search.mjs && node test/schema.mjs \
  && node test/client.mjs && node test/policy.mjs

# 2 只改要发的：package.json 的 version（engines 只在兼容边界变化时改）
# 3 同步三处"当前状态"：README 的兼容行、docs/HANDOVER.md §0、docs/ROADMAP.md §0
# 4 提交
git add -A && git commit -m "release: vX.Y.Z"

# 5 打 tag（说明按 §3 写）
git tag -a vX.Y.Z -m "vX.Y.Z — <一句话>"

# 6 推
git push origin main --follow-tags
```

**发完必须验一次**（干净 profile 上）：

1. 插件市场 → 添加 Git 源 → 选 `vX.Y.Z` → 安装 → 重启 → 插件页能看到、七个组件 active；
2. 升级到下一个 tag（若存在）→ 重启 → 行为正常；
3. 回滚到上一个 tag → 重启 → 仍可打开对话（`ctx.fs` 正常）。

**回滚命令**（用户侧）：在插件页把版本改回目标 tag，或

```sh
git -C <repo> checkout vX.Y.(Z-1)
node tools/install.mjs --check   # 确认选中与 import
# 重启 DSH
```

---

## 5. 版本号只在这些地方出现

| 位置 | 允许写什么 |
| --- | --- |
| `package.json` → `version` | **唯一**的插件版本数字 |
| git tag | **唯一**的发布记录 |
| `README.md` | 只写"兼容宿主 0.3.x"与最低 Node；不写插件版本号 |
| `docs/HANDOVER.md`、`docs/ROADMAP.md` | 可写"当前 tag `vX.Y.Z`"，每次发布同步 |
| 其它文档、源码注释、日志 | **不写**版本号；需要能力判断时用 `engines` 或运行时探测 |
| `cordis.patch.yml` | 不写版本号 |

`dsh.manifestVersion`（如果将来加）是**清单 DSL 版本**，不是插件版本，也不参与发布。

---

## 6. 数据与协议格式版本

| 对象 | 版本化方式 | 升级规则 |
| --- | --- | --- |
| `workspaces.json` | `TABLE_VERSION`（当前 `1`） | 只有"旧文件读不懂/必须迁移"才 +1；新增字段一律**缺失即默认**，不动版本号 |
| `overlay.epoch` | 每工作区的代数 | 是提交基线，不是格式版本；不改 |
| 审计 `audit.log` | `kind` + 字段 | 只增 kind/字段；改名或改语义算 MINOR |
| HTTP `/state` `/pending` `/diff` `/panel` … | JSON 字段 | 只增字段；改字段含义或删除算 MINOR |
| 工具名与参数 | JSON Schema | 改参数语义算 MINOR；新增可选参数算 PATCH |
| `client.js` 与宿主槽位 | 宿主契约 | 宿主升级可能变；因此 `engines.dsh` 下限跟着宿主走 |

数据格式的兼容承诺是**向前读**：新代码必须能读旧表（缺失即默认）；旧代码读新表不保证。

---

## 7. 提交与发布说明

- 提交标题用 `type: 一句话`，type ∈ `fs` `shell` `runner` `panel` `client` `install` `docs` `test` `release`；
- `release:` 提交**只**改版本与三处状态文档，不夹带功能；
- tag 说明从这一版的提交列表归纳成使用者能读的话，不逐条抄；
- 发布说明里明确写出 BREAKING（如果有）与最低宿主版本。

---

## 8. 常见误用

| 误用 | 后果 |
| --- | --- |
| 把宿主版本当插件版本（宿主 0.3 → 插件 0.3） | 两套节奏互相绑架；宿主升 0.4 时被迫改插件 MAJOR |
| 不发 tag 直接让市场装 `main` | 无法回滚、无法复现问题版本 |
| 移动或复用已发布的 tag | 已安装用户的版本对不上，回滚失效 |
| 在 PATCH 里改行为（默认值、错误码、字段） | 用户"只是修个 bug"却静默变化 |
| 用 `>=0.2.0` 表示"应该都能跑" | 老宿主装上了才崩；兼容检查形同虚设 |
| 在多个文件抄版本号 | 必有一处不同步 |

---

## 9. 当前对齐状态（2026-12-13）

| 项 | 现状 | 规范要求 | 状态 |
| --- | --- | --- | --- |
| 插件版本 | `0.3.0` | 与 tag 一致 | ✅ 数字已定，**尚未打 tag** |
| git tag | 无 | 每次发布一个 `vX.Y.Z` | ❌ 首次发布：`v0.3.0` |
| `engines.dsh` | `>=0.2.0 <0.4.0` | 最低可用 | ✅ 已收紧到 `>=0.3.0-rc.1 <0.4.0` |
| `engines.node` | `>=20` | 与宿主一致 | ✅ 已收紧到 `>=24.22.3` |
| README 兼容行 | 写死"0.3.0-rc.1" | 写区间 | ✅ 已改为"兼容 DSH 0.3.x（≥0.3.0-rc.1）" |
| 数据格式 | `TABLE_VERSION = 1` | 缺失即默认 | ✅ 无需动作 |

首次发布按 §4 执行即可；发布后把 `docs/HANDOVER.md` §0 与 `docs/ROADMAP.md` §0 的"版本"一行
改成 `vX.Y.Z`，并把本文 §9 的"尚未打 tag"更新掉。
