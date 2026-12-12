# HANDOVER

> 写于 2026-12-12（当时的会话上下文将满，交接给下一个会话）。
> 读这份 + [ARCHITECTURE.md](ARCHITECTURE.md) + [PITFALLS.md](PITFALLS.md)，再看 `git log`，就能接上。
> 这份文件只写**代码和那两份文档里没有的东西**：环境现状、已定决策、验证状态、待办、纪律。

---

## 0. 三十秒接上

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/lsh255/dsh-workspace-vfs（public，main） |
| 源码目录 | `D:\AI\DSH_workspace\build\dsh-workspace-vfs`（就是仓库工作副本） |
| 安装形态 | profile `node_modules\dsh-workspace-vfs` → **junction** → 上面那个目录 |
| 接线 | profile `cordis.patch.yml` 里的托管块（下方 §1.2） |
| 测试 | `node test/run.mjs` … 8 个文件，共 **127** 条断言 |

**三条命令确认环境还健康**（DSH 运行时就能跑，只读）：

~~~sh
node tools/profile-patch.mjs status        # 托管块 + 包能否 import
node tools/install.mjs --check              # 从 profile 真实 import 六个入口
curl -s http://127.0.0.1:<port>/dsh-workspace-vfs/state   # 表 + host/access/临时帧
~~~

`status` 打印 `managed block: PRESENT (plugin wiring active)` 且 `package: imports cleanly` 就算接通了。

---

## 1. 环境现状（2026-12-12 收盘）

### 1.1 安装

- profile `package.json` 的 `dependencies` 里有 `dsh-workspace-vfs: "link:D:/AI/DSH_workspace/build/dsh-workspace-vfs"`。
  **这是关键**：手工往 node_modules 塞包会被下一次 `pnpm add/remove` 当垃圾清掉（PITFALLS §1，曾导致 DSH 起不来对话）。
- 包**故意不声明** `dsh.bundle`：接线只有托管块这一条路，避免插件页被"启用"一次造成双份注册。

### 1.2 托管块（profile `cordis.patch.yml` 末尾）

3 个 disable + 1 个组内 insert + 1 个 insert 列表，**每一行都有 `!!js` 闸门**
（探测 `node_modules/dsh-workspace-vfs` 下的文件在不在；不在就退回宿主 provider）：

~~~
disable  fs-sandbox                     gate: package.json
disable  spill-local                    gate: package.json
disable  tool-fs-search                 gate: plugin/tools-search.js
disable  optional-tool-session-query    gate: plugin/tools-session.js
insert   workspace-vfs-session          into group optional-session-search（必须在组内）
insert   workspace-vfs, -fs, -spill, -search, -access, -routes
~~~

### 1.3 当前数据

| 工作区 | 类型 | 说明 |
| --- | --- | --- |
| `DSH_workspace` | host 直通 | 插件装好之前就存在 |
| `vfs-demo` | 虚拟 | 父可读 |
| `websession` | 虚拟 | 只读挂载 `D:\AI\DSH_workspace\_WebSession`；**基础档被设成 read**（用户自己切的）；13 条导入会话在这 |
| `demo2` | host 直通 | 锚点 `D:\AI\DSH_workspace\test2`，演示「物理磁盘创建 + 输入名做标题」 |

> 收盘时**所有改动都已重启生效**，没有"待重启才生效"的代码。

---

## 2. 已经拍过的设计决策（别当成 bug 改掉）

| 决策 | 结论 | 为什么 |
| --- | --- | --- |
| 访问链的轴 | **整个工作区**的虚拟只读 ↔ 可写（不是挂载、不是 grants、不是 DSH 权限预设） | 用户的原始需求；挂载粒度太碎 |
| 链的形态 | 临时帧**叠加在 base 上，LIFO**，一次只走一级 | 用户选"1和2"：既要栈式可回退，也不许跳级 |
| 谁能发起 | **UI + agent 工具**；升权要用户批准，且只活到回合结束 | 用户明确要求 |
| 天花板 | **base 是上限**，agent 永远不能给自己超出 base 的权限 | 安全底线 |
| 改 base | 只有人能改；改了就清空临时链 | 链是相对 base 的偏移 |
| 「物理磁盘创建」 | **人类专属**：走宿主 workspace 网关，不经插件路由；`POST /create` 直接拒绝带 `path` 的请求 | 用户要求；这条路径不建挂载、不建授权 |
| 有内容的目录 | 收养时判 `host: true`（直通磁盘） | 虚拟世界会把它已有的文件全藏起来 |
| 标题 vs 文件夹名 | 可以不同：picker 建好后用**输入的名字** rename；侧栏标签 **title 优先**，路径尾段只兜底 | 用户实测 demo2/test2 那个 bug |
| glob/grep 缺口 | **已修**：监听 `agent/created`，用 `agent.ctx.tools.register` 注册进 agent scope；全局注册只当兜底 | scoped 遮蔽全局，只有 agent 层比 preset 层更近（PITFALLS §14，ARCHITECTURE §14.1） |
| 工具 `parameters` | **一律 JSON Schema object root**（`type:'object'` + `properties` + 根级 `required` 数组）；`lib/tool-schema.js` 注册前断言 | raw register 不校验、原样上线，裸属性表会让**每个回合**400（PITFALLS §15） |
| 宿主 provider 替换 | 一律带 `!!js` 闸门 | 事故之后的长记性，见 PITFALLS §2 |

---

## 3. 验证状态（这些别重做）

**端到端实测过**（带证据，不是只跑单测）：

| 能力 | 怎么验的 | 结果 |
| --- | --- | --- |
| 跨工作区读会话 | 父/同级读 websession 的 13 条会话 | 13/13 成功 |
| 跨工作区写文件 | 父/同级写 websession 根 + `/mnt/_WebSession` | 全部 `cross-workspace read … is read-only` |
| 只读挂载 | websession 内部写 `/mnt/_WebSession/x` | `read-only mount _WebSession`，磁盘 0 文件 |
| 访问链降权 | `workspace_access({mode:'read'})` 后写文件 | 拒绝，消息为 `workspace access is read-only` |
| 回退 | `{mode:'write'}` | 弹栈回 base，写入恢复 |
| 升权审批 | 用户把 base 设 read → agent 要 write | 审批不可用 → `rejected` → 仍只读 |
| 回合结束回落 | 子代理压栈后不撤销就结束 | 审计 `access-temporary` → 3 秒后 `access-expired`，`effective: write` |
| 虚拟写不落盘 | 子代理在 vfs-demo 写文件 | 只出现在 overlay，磁盘只有标记文件 |
| host 直通 | demo2 里读 `test.txt` | 读到内容；审计 `host:true physical:true` |
| 大小写 bug | 跨工作区访问 `_WebSession` | 修前 `no such mount: /mnt/_websession`，修后正常 |
| `/create` 人类闸门 | POST 带 `path` | HTTP 400 + 明确文案，审计 `route-rejected` |
| agent-scope 注册语义 | 离线 probe（打包 cordis + dsh-scope） | 经 agent ctx 调服务时报 agent scope；全局调用报无 scope；`agent/created` 能送达全局监听 |
| 虚拟搜索 | `node test/search.mjs` | 10 条：相对路径、不穿透锚点、`..` 不越界、include/非法正则/重名 |
| 工具 schema 形状 | `node test/schema.mjs` | 12 条：8 个工具全是 object root、required 提升、属性类型、JSON 往返、裸表必拒 |
| **2026-12-12 事故** | 重启后任意一轮报 `Invalid schema for function 'glob'`（裸参数表 + `pattern` 撞关键字） | **已定位并修**：PITFALLS §15；用户当时重装 DSH + 去掉托管块才恢复 |
| **真机 glob/grep 接管** | 重启后实测（2026-12-12，托管块已恢复） | 本轮对话正常；`glob` 返回**排序的相对路径**、`grep` 返回 `file:line: text`（都是本插件格式）；在 vfs-demo 里 glob/grep 看不到父区物理文件，`path:'..'` 夹回世界根，绝对父路径报 `cross-workspace read: / is not readable` |

**只跑过单测、没做端到端**：runner 的沙箱逃逸面、POSIX 平台、commit 冲突策略、多级访问链。

---

## 4. 待办（按优先级）

### 已完成（2026-12-12，本会话）

**glob/grep 接管**（原 P0）：`plugin/tools-search.js` 现在监听 `agent/created`，
用 `agent.ctx.tools.register` 把虚拟实现注册进 agent scope，遮住 preset 的
ripgrep 版；全局注册保留为兜底。细节见 ARCHITECTURE §14.1、PITFALLS §14，
测试 `test/search.mjs`（10 条）。

**工具 schema 修正**（事故善后）：8 个工具（glob/grep + 5 个会话 + workspace_access）
的 `parameters` 全部从裸属性表改成 JSON Schema object root，`lib/tool-schema.js`
注册前断言，`test/schema.mjs` 守着（12 条）。见 PITFALLS §15。

**接线已恢复**（2026-12-12 晚）：`INSTALL.cmd` 重新写入托管块，`status` 报 PRESENT，
`/dsh-workspace-vfs/state` 正常；重启后一轮普通对话不再报 schema 错误。

**下一步**：直接进下面的 P0（访问链三级 / 链历史 / prune trash / 写前对账）。
注意 DSH 已重装到 `C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness`，
本仓库与 profile 的路径没变；读宿主源码仍可从该安装目录的 `app.asar` 取。

### P0 —— 下一个洞

1. 访问链支持三级（read → write → host），逐级规则已预留（`lib/access.js` 的 `rankOf`）；
2. 面板显示临时链历史（谁/为什么/哪一轮）+ 手动 pop 任意层（现在是 LIFO 一层一撤）；
3. prune 时把孤儿 `overlay/<id>` / `state/<id>` 移到 `trash/`；
4. `/state` 之外也做对账：`/diff`、`/grants` 写前的 stale 检查。

### P1 —— 可用性

5. 审计查询 UI；
6. 会话导出成 markdown 写进工作区（现在得手写脚本）；
7. 挂载来源校验（拒绝挂到别的工区锚点内部）；
8. commit 冲突策略（锚点被外部改过时现在直接覆盖）。

### P2 —— 跨平台

9. POSIX 适配（大小写、盘符、`/` 边界）；
10. runner 接平台沙箱（Windows ACL / Linux namespace）。

---

## 5. 协作纪律

1. **不要在 DSH 运行时手改 `cordis.patch.yml`**，也不要用插件页"热启用"——
   核心 fiber 热重载会永久废掉 `sessionController`（[#11492](https://github.com/deepseek-ai/deepseek-harness/discussions/11492)）。
   真需要改：**退出 DSH → 跑离线脚本 → 再启动**。
   实测边界：新增无关行（例如别的插件写自己的块）热写是安全的；重复注册 service / 同名工具才会炸。
2. **改宿主的 patch 一律离线**：`INSTALL.cmd`（或 `node tools/install.mjs`），它会 import 验证再写块、失败自动回滚。
3. **改完怎么让用户看到**：宿主模块 → 要**重启 DSH**；只有 `client.js` → **F5 刷新**。
   一次改动尽量只要求一次重启。
4. **测试**：`node test/{run,shell,runner,smoke,session,search,schema,client}.mjs`，127 条，改完必须全绿；
   新增工具务必测 `execute()` 本身（我们曾因只测注册漏掉一个必崩的 bug），
   **参数 schema 由 `test/schema.mjs` 兜住**（裸属性表会让每个回合 400）。
5. **新增/修改任何工具注册**：`parameters` 必须是 JSON Schema object root
   （`type:'object'` + `properties` + 根级 `required` 数组），不要用 `defineTool()` 的裸表简写；
   改完先跑 `node test/schema.mjs`，再去碰 profile。
6. **桌面自动化**：`run_code` 的 SDK 里**没有** `mcp__windows__*`（PTC 映射不含 MCP 桥），
   `windows_desktop` reveal 返回空；截图核对 UI 这条路走不通，别浪费时间。
7. **用户偏好**：中文回答、少打扰（只在需要重启时通知）、先做再报、发现问题先给证据再改。
8. **自检入口**：`~/.dsh/storages/dsh-workspace-vfs/audit.log`（谁读了谁、谁切了权限）、
   `~/.dsh/storages/workspace.json`（宿主注册表）、
   `%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl`（谁动过 profile）。
