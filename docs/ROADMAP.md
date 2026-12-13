# 路线图（下一会话从这里继续）

> 2026-12-13 夜整理。上文是"为什么"，本页是"还差什么、从哪下手、怎么验收"。
> 结构见 [ARCHITECTURE](ARCHITECTURE.md)，字段见 [DATA-MODEL](DATA-MODEL.md)，规矩见 [AGENT-GUIDE](AGENT-GUIDE.md)。

---

## 0. 现在在哪

| 项 | 值 |
| --- | --- |
| 版本 | `0.3.0`（待打 tag `v0.3.0`；规则见 [VERSIONING](VERSIONING.md)） |
| 宿主 | DSH 0.3.0-rc.1（桌面） |
| 测试 | **183 条 / 9 个文件，全绿** |
| 客户端 | 侧栏树 + 当前工作区角标 + 0.3 会话面板两节（工作区 / 会话） |
| 宿主 | bundle 接线、`/panel` 路由、`/state` `/pending` `/diff` 等 |

---

## 1. 已定的产品方向（2026-12-13 问答）

| 决策 | 落地状态 |
| --- | --- |
| 面板落在 DSH 0.3 右上**会话面板** | ✅ |
| 代理关系 = **缩进树**（祖先 → 本会话 → 子会话） | ✅ |
| 会话行用**标题**，小字是**工作区名**，按工作区**分组**，最多 6 条 | ✅ |
| 状态**只用灯**：红=运行中、黄=等审批、绿=已完成 | ✅（活动列表内） |
| 工作区节 = 名称 + `当前 · 物理/虚拟 · 可写/只读` 药丸 + `本区可读` | ✅ |
| 会话可见性 = **列表**（本区可读 / 可读本区） | ✅（只有工作区名，没有会话明细） |
| 活动时间线 = **装饰 DSH 已有活动**（不另建事件流） | ❌ 未做 |
| 实时状态"两处都放"（侧栏 + 面板） | ◐ 侧栏有；面板里当前会话行还没有 |
| 数据保留 = 内存 + 审计回放 | ❌ 未做（依赖时间线） |
| 沙箱失败 **有 provider 就 fail-closed** | ❌ 未做 |
| 先用**现有 Git 安装能力** + 定 tag/版本规范 | ❌ 未做 |

---

## 2. 待做

### P0 会话面板闭环（用户正在等）

1. **当前会话自身也要有状态灯**
   - 现状：活动列表的行有灯，`本会话` 行、祖先/子代行没有。
   - 做法：`AgentsPanelSection` 里给每个树节点查同一个 `statuses` 快照，沿用 `panelStatusOf()` + `.wst-panelDot*`。
   - 验收：跑一个任务时本会话行红、等审批黄、回合结束绿；子代理运行时父行仍红。

2. **活动时间线：装饰 DSH 已有活动**
   - 结论（已调研）：面板把工具调用等活动渲染成 `conversation.session.panel.activity.*` 的 **keyed** 槽位，键是 activity 的 `id`；
     插件可以为某个 activity id 提供 `item.details`（hover 卡片正文）、`item.status`（自定义图标）、`item.content`（展开体）、`item.actions`。
   - 缺的前置：**枚举内置 activity id**（从 `@deepseek-ai/dsh-client-ui-session-panel` 的注册处 / `sessionPanelActivities` 查），
     以及每条 item 与工作区的关系（多数会话只有一个工作区，价值在"跨区读/写、提交、拒绝"这类事件）。
   - 建议顺序：先只做 `item.details` 给工具调用追加一行"工作区 · 物理/虚拟 · 可写"，拿到 id 后再谈 `status`。
   - 验收：面板活动条目 hover 能看到工作区行；没有数据时不留空块。

3. **会话可见性明细**
   - 现状：只有工作区名列表。
   - 做法：`/panel` 的 `visibility` 增加每个工作区的会话数或前几条会话标题（按需展开），客户端点开一行显示。
   - 验收：`本区可读：vfs-demo（3 个会话）`，点开可跳到会话。

### P1 隔离与健壮性（docs 原有待办）

4. **沙箱 fail-closed**：只对"provider 存在但 confine 抛错"失败（`SANDBOX_UNAVAILABLE` / `SANDBOX_PREPARATION_FAILED` / `SANDBOX_INVALID_ROOT`），
   没有 provider 时仍诚实降级并审计。入口 `lib/runner.js` 的 `confineFor`；补 `test/runner.mjs`。
5. **runner 沙箱 root 稳定化**：`workspaceRoot` 用 `scratch/<wsId>` 而不是每次 run 的 `run-*/work`，避免 windows-acl 常驻 SID/ACE 增长。入口 `lib/runner.js`。
6. **`fs.writeBytes`**：`plugin/fs.js` 未实现（基类默认拒绝）。`World.writeText` 已接受 `Uint8Array`，实现成本低。
7. **`host:` targetKey 冲突**：宿主目标的 key 是 `host:<vpath>`，不同盘符同路径会撞观察键；改用 `wsId + hostPath`。
8. **`applyHunks` 忽略 `isEndOfFile`**：末端锚点的补丁会被宽松匹配。
9. **挂载来源校验**：拒绝把挂载指向别的工区锚点内部（递归/遮蔽）。
10. **prune 时孤儿 overlay/state 移到 `trash/`**：现在只删表行。
11. **POSIX 适配**：大小写、盘符、`/` 根边界；目前只有 Windows 实测。
12. **`engines.node` 收紧到 `>=24.22.3`**：与宿主一致（`engines.dsh` 已覆盖 0.3.0-rc.1）。

### P2 分发

13. **Git 源安装 + 版本规范**
    - 现状：DSH 插件市场已支持 Git 仓库来源；本包 `dsh.bundle.patch` 就绪，理论上贴仓库 URL 即可装。
    - 待做：README 增"从 Git 安装"一节；定 tag 规则（`v0.3.x` 语义化，行为变化才升 minor）；市场里的版本/回滚说明。
    - 验收：在干净 profile 里用市场 Git 源装一次、升级一次、回滚一次。

---

## 3. 验收方式速查

| 改了什么 | 怎么让它生效 | 怎么证明 |
| --- | --- | --- |
| `client.js` | F5 | 看侧栏角标 / 面板两节 |
| `plugin/routes.js`、`index.js`、`lib/` | 重启 DSH | `GET /panel`、面板数据 |
| `cordis.patch.yml` / manifest | 退出 DSH → `node tools/install.mjs` → 启动 | 插件页可见、7 个组件 active |
| 测试 | — | `node test/run.mjs` … 九个文件（183 条） |

---

## 4. 已知约束（这一轮踩过的，别重复）

1. **Hook 必须无条件调用**：`AgentsPanelSection` 里 `useSessionStatuses()` 若写在 `return null` 之后，数据到达时 React 抛错、整节消失。
   `test/client.mjs` 已加断言守这条。
2. **替换服务的 bundle 只能重启启用**：插件页热启用会撞重复注册，`lib/handover.js` 的 `assertFree()` 会提示 "Restart DSH"。
3. **活动列表只在根会话返回**：`/panel` 仅当 `ancestors` 为空时才 `listSessions`，子会话只显示树。
4. **绿灯 = 未读完成**：读掉那条会话后绿点消失、行也从列表里消失；若要"完成 N 分钟内保留"，需要改成时间窗。
5. **状态来源**：`uiSession.sessionStatus`（`running` / `pendingInteraction` / `completionUnread`），用户手工标记未读也计入。
6. **父会话在等子代理时仍 `running`**，所以"子树全完成才转绿"是自然成立的，不需要自己汇总子树。
7. **面板数据一次读取**：`/panel?sessionId=` 在组件挂载/切会话时读一次，`no-store`；不做轮询。

---

## 5. 关键文件

| 内容 | 位置 |
| --- | --- |
| 面板两节 + 构建 | `client.js`：`WorkspacePanelSection`、`AgentsPanelSection`、`useSessionStatuses`、`panelStatusOf`、`describeWorkspaceStatus` |
| `/panel` 数据 | `plugin/routes.js` 的 `action === '/panel'` |
| 状态服务 | DSH `uiSession.sessionStatus`（`@deepseek-ai/dsh-client-ui-session-status`） |
| 面板槽位契约 | `@deepseek-ai/dsh-client-ui-session-panel/src/client/slots.ts`（asar 里） |
| 接线 | 包内 `cordis.patch.yml` + profile `dsh.profile.bundles` |
| 审计 | `~/.dsh/storages/dsh-workspace-vfs/audit.log` |

---

## 6. 开工自检

```sh
node tools/install.mjs --check     # linked / selected / legacy + 入口 import
node test/run.mjs                  # 其余八个文件同理
```

面板侧没有自动化 UI 测试，只能 F5 后肉眼验收；宿主侧可以加路由级测试（目前 `/panel` 只由 client 测试间接覆盖）。
