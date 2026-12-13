# Git 分支与层级

> 给需要维护这个仓库的人：分支怎么用、提交怎么写、代码和运行时分别有哪些层、
> 以及"一个改动落在哪一层会影响什么"。

---

## 1. 分支

| 分支 | 状态 | 用途 |
| --- | --- | --- |
| `main` | **唯一主线**，`origin/main` 跟踪 | 所有会发布的行为都在这里 |
| `sidebar-ui` | 已合并进 `main`（`git branch --merged main` 可见） | 侧栏 UI 迭代的历史分支，可以删除 |
| `arch/workspace-as-vm` | 探索分支，**未合并** | "工作区即 VM"的早期设计稿；不是当前方向 |

规则：

1. 功能/修复都在 `main` 上做，一次一件事；只有大改才开短期分支，合完就删。
2. `arch/*` 分支只放设计文档与实验，**不要**把它的行为合进主线（当前主线明确不做容器化）。
3. 推送前本地必须全绿；`main` 保持可安装状态（profile 指向的就是工作副本）。

---

## 2. 提交与发布

**提交粒度**：一个提交只回答一个问题（"0.3.0 适配""commit 语义""未提交角标"），
提交信息第一行写清做了什么，正文写**为什么**和影响面；不写"update docs"这类无信息标题。

**发布面**（这个仓库不打包、不发 npm）：

| 项 | 事实 |
| --- | --- |
| 版本 | `package.json` 的 `version` 是唯一数字，发布等于同名 tag；语义见 [VERSIONING](VERSIONING.md) |
| 安装 | profile 里是 `link:` 依赖 + junction，并在 `dsh.profile.bundles` 里选中 |
| 生效 | 宿主侧模块（`index.js` / `lib` / `plugin` / `cordis.patch.yml`）→ **重启 DSH**；`client.js` → **F5** |
| 兼容声明 | `engines.dsh: ">=0.3.0-rc.1 <0.4.0"`、`engines.node: ">=24.22.3"`；区间写法与升级规则见 [VERSIONING](VERSIONING.md) §2 |

**提交前检查**：`node test/*.mjs` 九个文件全绿；如果动了 `cordis.patch.yml` 的行或 `dsh` 清单，
再跑 `node tools/install.mjs --check`。

---

## 3. 目录层级与依赖方向

```
仓库根
├─ package.json            导出映射：./service ./fs ./shell ./spill ./tools-* ./routes ./client
├─ index.js                服务本体（唯一有状态的核心）
├─ lib/                    纯策略与基础件（不 import cordis）
├─ plugin/                 宿主缝的实现（导入 cordis 类型、读写 ctx）
├─ client.js               浏览器 bundle（独立，无构建链）
├─ tools/                  离线安装/接线/校验脚本
├─ test/                   九个测试文件
└─ docs/                   九篇文档（结构 / 数据 / 抽象 / 层级 / 施工 / 交接 / 路线 / 决策 / 版本）
```

依赖只能向下：

```
client.js ── 独立 ──（浏览器模块表）

index.js ──► lib/*
plugin/*  ──► lib/* + cordis ctx

tools/*  ──► 读 profile / 调 verify / 改 patch（不 import 运行时）
test/*   ──► 可以 import 全部；纯策略测试只碰 lib/*
```

规则：

1. **纯策略进 `lib/`**：不依赖 `ctx`、可直接单测（paths / grants / access / policy / quota / store / overlay / runner 的纯函数）。
2. **接触 `ctx` 的只有 `index.js` 与 `plugin/*`**。
3. **`client.js` 不 import 仓库内文件**：它是发布产物，只能依赖浏览器模块表（`react`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-store`）。
4. `tools/*` 是运维脚本，**不参与运行时**。

---

## 4. 运行时层级

```
DSH 桌面进程
└─ cordis Loader
   └─ profile: desktop
      ├─ package.json           dependencies（link 依赖）+ dsh.profile.bundles（选中哪些 bundle 层）
      ├─ bundles…               宿主自带组合（base → web → …），按 bundles 顺序应用
      ├─ 本包的 bundle 层        cordis.patch.yml（包内，dsh.bundle.patch）
      │   ├─ disable 宿主 provider 行（fs-sandbox / spill-local / bash-sandbox / pwsh-sandbox / tool-pwsh / tool-fs-search / optional-tool-session-query）
      │   ├─ enable  tool-bash（Windows 上基座默认关闭）
      │   └─ insert  本插件行
      │      ├─ workspace-vfs          服务本体
      │      ├─ workspace-vfs-fs       ctx.fs
      │      ├─ workspace-vfs-shell    ctx.shell
      │      ├─ workspace-vfs-spill    ctx.spillStore
      │      ├─ workspace-vfs-search   glob/grep
      │      ├─ workspace-vfs-access   workspace_*
      │      ├─ workspace-vfs-routes   /dsh-workspace-vfs/*
      │      └─ workspace-vfs-session  会话工具（必须挂在 optional-session-search 组内）
      └─ cordis.patch.yml       用户补丁层
```

三件事只能在这一层做：**停用宿主 provider**、**插入插件行**、**给行加配置**（runner 白名单、配额等）。
服务层（`ctx.fs`/`ctx.shell`/`ctx.spillStore`）由插件提供；世界层（World/HostWorld/Overlay）只在服务内部可见。

顺序很重要：本包必须排在它要停用的行所属 bundle 之后（`dsh-base` / `dsh-web-app` / `dsh-experimental-session-search`）。
安装器把包名**追加**到 `dsh.profile.bundles` 末尾，正好满足；插件页的启用/禁用就是改这个列表。

---

## 5. 工作区层级

```
宿主注册表（DSH 权威）：id / path / title / createdAt
        │  收养
        ▼
插件表 workspaces.json：anchor / host(kind) / mounts / grants / access / policy / overlay
        │
        ├─ 锚点树：父工作区 A 的锚点里可以再建子工作区 B（B 是独立世界，不是 A 的子目录）
        │     · 父读子（默认），子读不到父
        │     · grants 有向、非传递：A→B、B→C 不给 A→C
        │
        ├─ 世界内命名空间：/（自身）、/mnt/<name>（挂载）、/tmp（内存）
        │     · 挂载 mode=read 只读；overlay 覆盖写
        │     · 跨区读一律只读（target.readonly）
        │
        └─ peer：有 grant 的其他工作区以只读视图出现（无授权则不出现）
```

注意两点：

- **工作区身份 = 锚点目录**，不是"当前目录"。子代理进子工作区干活，会话身份仍是父会话的 cwd。
- **passthrough 与 virtual 是两种世界**，但共用同一套访问链、策略、授权；差别只在"写落在哪"。

---

## 6. 权限层级

```
preset（DSH 权限档：read-only / workspace-write / danger-full-access）
  └─ 决定：工具拿到的 sandboxPolicy、审批策略、bash 的沙箱模式
        ∩
      access base（本插件：整个工作区 read / write）
        └─ 决定：ctx.fs 的写是否被拒
              ∩
            会话临时帧（LIFO，一次一级，回合结束消失；升权要审批）
                  ∩
                工作区策略（命令 deny/allow、路径 hide；祖先折叠，子只能更窄）
                      ∩
                    会话策略帧（只能加 deny/hide、只能交集 allow）

grants：与上面这条链正交——它决定"能不能读另一个工作区"，不参与写档位。
```

| 改动需求 | 应该落在哪层 |
| --- | --- |
| "agent 不能写这个工作区" | 人改 access base，或 preset 收窄 |
| "agent 这一回合不许跑某类命令" | `workspace_policy`（会话帧）或工作区策略 |
| "这个文件对 agent 不可见" | 工作区策略 `hidePaths` |
| "A 可以读 B" | grants |
| "这条命令要沙箱" | preset（`workspace-write` / `read-only`），不要在工作区里另造 |
| "这个子工作区要比父更严" | 子工作区策略（自动继承父规则） |

---

## 7. 一个改动的影响面

| 改动位置 | 生效方式 | 影响 |
| --- | --- | --- |
| `lib/*` | 重启 DSH | 纯策略/基础件；测试可覆盖 |
| `plugin/*`、`index.js` | 重启 DSH | 服务替换、工具行为、路由 |
| `client.js` | F5 | 侧栏与面板（bundle，无构建链） |
| `tools/*` | 下次离线执行 | 安装/接线，不改变运行中的行为 |
| `cordis.patch.yml`（包内 bundle 补丁） | **重启** | 换 provider；改动即"换心脏" |
| `package.json`（依赖 / `dsh.profile.bundles`） | 重启（必要时重跑安装器） | 安装、选中哪一层、客户端清单 |

一句话：**宿主侧改动 = 一次重启；只有 `client.js` 可以 F5。** 一次提交尽量只要求一次重启。
