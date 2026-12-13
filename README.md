# dsh-workspace-vfs

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的工作区隔离插件：
**把"一个目录"变成"一个有权限边界的虚拟工作区"**——文件先写进可审阅的写层，命令跑在受控进程里，
会话历史也走同一张权限表。权限由人决定，子工作区里的 Agent 只能更窄。

> 当前适配 DSH **0.3.0-rc.1**；仅在 Windows 上实测过。

---

## 为什么需要它

DSH 默认把工作区当成一个目录：会话 cwd 在哪儿，文件就读写哪儿，`bash` 就在哪儿跑。
自己用没问题；**交给 Agent** 就会缺三样：

- **没有写层**：Agent 改文件直接落在你的磁盘上，没法先审再落；
- **没有方向**：子目录里的 Agent 天然拥有父目录权限，跨项目读文件不需要任何人同意；
- **没有解释**：被拒时只有一句 "permission denied"，分不清是没授权、被规则拦了、还是文件根本不存在。

这个插件补的就是这三样，而且不重写 shell、不引入容器。

---

## 它做什么

| 能力 | 具体表现 |
| --- | --- |
| **虚拟写层** | 新建的工作区，写入先落在 overlay；侧栏显示「N 未提交」，你可以看 diff，再决定提交到磁盘或丢弃 |
| **嵌套工作区** | 工作区可以挂在另一个工作区下面；父能读子，子默认读不到父。跨区读需要显式授权，且**一律只读** |
| **权限链** | 整个工作区可设「可写 / 只读」；Agent 可以临时降权，升权要你批准且只活到本回合结束 |
| **工作区策略** | 按命令前缀/通配禁用（如 `git push*`）、按 glob 隐藏路径（如 `*.env`）；子工作区继承后只能更窄 |
| **受控执行** | `bash` 在私有 scratch 里跑，环境变量只给必要项 + 显式注入；越权写被操作系统沙箱拦下 |
| **挂载** | 把外部目录以只读或覆盖写的方式挂进 `/mnt/<名字>`；可给该挂载单独注入凭据（只在那个子树内可见） |
| **会话矩阵** | `session_search` 等工具按同一张授权表授权：能读文件的工作区才能读它的会话 |
| **审计** | 每次跨区读、权限变更、策略拒绝、命令执行、沙箱结论都写 JSONL，事后可查 |

---

## 怎么工作

```
你看到的侧栏                      Agent 看到的世界
┌────────────────────┐          ┌──────────────────────────────┐
│ DSH_workspace  物理 │          │ /            自己的工作区      │
│  └ demo2       物理 │          │ /mnt/<名字>  挂载（只读/覆盖写）│
│  └ vfs-demo    虚拟 │          │ /tmp         内存目录          │
│     └ websession    │          └──────────────────────────────┘
└────────────────────┘                     ▲
        │                                   │
        │ 权限：preset ∩ 工作区档位 ∩ 策略    │ 命令：私有 scratch + 受限进程
        └───────────────────────────────────┘
```

三层抽象（世界 / 执行 / 策略）和每条宿主缝的处理方式见 [docs/ABSTRACTION.md](docs/ABSTRACTION.md)。

---

## 安装

**要求**：DSH 0.3.0-rc.1（桌面版），Windows；Node 24.22.3+。

这个包是一个 **DSH bundle**，接线随包走（`cordis.patch.yml`），所以安装只做两件事：把本仓库声明成 profile 的
`link:` 依赖，并在 profile 的 `dsh.profile.bundles` 里选中它。

1. **完全退出 DSH**（托盘 → 退出，确认没有残留进程）。
2. 在仓库目录执行：

   ```sh
   node tools/install.mjs
   ```

   脚本会备份 profile、声明依赖、**验证每个入口都能 import**、迁移旧版本留下的接线块，最后把包名追加进
   `dsh.profile.bundles`；任一步失败自动回滚。已经装过、链接还在时它是纯离线的（跳过 pnpm），0.1 秒完成。
3. 启动 DSH。侧栏的工作区列表会变成这棵树，插件页里也能看到 `dsh-workspace-vfs`。

**停用 / 卸载**：在插件页把 `dsh-workspace-vfs` 关掉（或移除），宿主 provider 会在**下次启动**时回来。
反过来也一样：这个插件替换 `ctx.fs`/`ctx.shell`/`ctx.spillStore`，**启用或升级一律以重启完成**。
插件页的开关是热重载，旧 provider 还活着时插件会拒绝交接并提示 "Restart DSH"——那不是故障，是防止两个 provider 抢同一个服务。

只想检查状态、不改任何东西：

```sh
node tools/install.mjs --check     # linked / selected / legacy + 每个入口的 import 结果
```

> 仓库里不再提供 `.cmd` 启动器；安装、检查、修复都用上面这一条 node 命令。

---

## 使用

| 想做的事 | 怎么做 |
| --- | --- |
| 新建虚拟子工作区 | 工作区行右侧「新建子工作区」，填名字；可顺手挂载目录、勾选谁能读 |
| 把一个已有目录接进来 | 标题行的「新建工作区」→ 系统目录选择器（**只有人能走这条路**） |
| 看未提交改动 / 提交 / 丢弃 | 点行上的「N 未提交」或工作区菜单 →「权限与挂载」：diff 逐文件列出，底部提交或丢弃 |
| 改整个工作区的读写档位 | 同上，「访问模式」选可写/只读（只影响写，读不受影响） |
| 限制命令或隐藏文件 | 工作区菜单 →「策略」；保存前会告诉你"最近多少条命令会被拦、哪些路径会不可见" |
| 决定一次升权请求 | 侧栏「决策账本」；Agent 的升权申请在回合结束前有效 |
| 看当前对话在哪个工作区、什么状态 | 侧栏里该工作区行上的角标：`当前 · 物理/虚拟 · 可写/只读`（有临时权限时带 `· 临时`），切换对话时跟着换 |
| 看工作区详情 / 代理关系 / 会话可见性 | 对话右上角的**会话面板**：「工作区」节给状态和"谁能读谁"，「代理」节给祖先/子会话的缩进树，点节点切过去 |
| 看谁读过什么 | `~/.dsh/storages/dsh-workspace-vfs/audit.log` |

Agent 侧另有 10 个工具：`workspace_access`、`workspace_policy`、`workspace_ledger`，
重实现的 `glob`/`grep`，以及 5 个会话工具（`session_search` 等）。

---

## 边界（重要）

**被强制的**：文件读写、`bash`/`pwsh` 命令、大结果溢出、Windows 进程沙箱（借 DSH 的 ACL 受限令牌）。

**明确不做的**：

- `run_code`（PTC）走宿主的 `ctx.subprocess`，**不在**工作区世界内，审计标 `unconfined`；
- 「物理」（passthrough）工作区读写直接落盘，**没有文件隔离**（访问链、策略、授权仍然生效）；
- 网络（`web_fetch`、MCP）不在本插件范围；
- 内存/活动进程数上限未做（沙箱只提供 kill-on-close）；
- POSIX 未验证。

---

## 测试

181 条断言，9 个文件，无框架：

```sh
node test/run.mjs       # 纯策略：路径、授权、overlay（含 commit 基线）、配额、访问链
node test/shell.mjs     # 虚拟 shell 的命令语言
node test/runner.mjs    # 受控 runner：白名单、超时、env、沙箱、并发、审计
node test/smoke.mjs     # 真服务：ctx.fs / ctx.shell / 策略 / 提交 / 未提交计数
node test/policy.mjs    # 命令匹配、隐藏路径、继承、影响预览
node test/session.mjs   # 会话权限 + 每个会话工具的 execute()
node test/search.mjs    # glob/grep 的 scope 注册与执行
node test/schema.mjs    # 10 个工具的 parameters 形状
node test/client.mjs    # 浏览器 bundle 的加载与纯函数
```

---

## 文档

| 文档 | 读者 | 内容 |
| --- | --- | --- |
| [架构](docs/ARCHITECTURE.md) | 读代码的人 | 模块、请求路径、权限合成、生命周期、边界 |
| [数据结构](docs/DATA-MODEL.md) | 查字段/写脚本的人 | 磁盘布局、表结构、审计记录、HTTP 与工具载荷 |
| [抽象层](docs/ABSTRACTION.md) | 定方向的人 | World / Execution / Policy 三层、判据、缝清单、非目标 |
| [Git 与层级](docs/GIT-AND-LAYERS.md) | 维护仓库的人 | 分支模型、提交规范、代码/运行时/工作区/权限层级 |
| [施工手册](docs/AGENT-GUIDE.md) | Agent | 命令、规则、宿主契约、验证方法 |
| [交接](docs/HANDOVER.md) | 下一个会话 | 当前状态、待办、环境快照、自检入口 |

---

## 许可

MIT © lsh255
