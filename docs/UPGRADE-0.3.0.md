# 升级到 DSH 0.3.0-rc.1：内核改动与适配清单

> 2026-12-13 夜间核对。基线：插件按 0.2.2-rc.5 写成；宿主已升到 **0.3.0-rc.1**（桌面版 `dshBuildCommit 644b8bf`）。
> 结论来自两处：0.3.0 安装包里的源码（`resources/app.asar` → `dsh/node_modules/@deepseek-ai/*/src`）
> 和随包升级指南（`dsh/docs/upgrade-guide/`，本机副本 `dev/upgrade-guide/`），加上本机实跑取证。
> 标注：**实测** = 在本机运行中的 0.3.0-rc.1 上验证过；**源码** = 只核对了宿主/插件源码。

---

## 0. 结论速览

| 接缝 | 0.3.0 状态 | 结论 | 动作 |
| --- | --- | --- | --- |
| `ctx.shell` 接管、`ctx.tools` 注册、`agent.ctx` 遮蔽、`restrict` | 契约未变 | ✅ 实测正常 | 无 |
| 会话工具（`sessionQuery` 7 个方法） | 未变 | ✅ 实测正常 | 无 |
| 客户端 `sidebar.workspaces` slot / 注册 API / 模块表 | 未变 | ✅ 源码 | 无（可选加固） |
| Web 路由 | 默认 `auth: 'required'`（浏览器 cookie） | ✅ 实测 401 无 cookie、可用带 cookie | 只改文档 |
| **溢写落盘（`plugin/spill.js`）** | `ctx.sessions.get()` 现返回 `Session` | ❌ **实测坏**：永远"没有工作区"，文本不落盘 | ✅ 已修 |
| **`ctx.fs.sandboxMode`** | 工具层据此决定是否下发 `sandboxPolicy` | ❌ 未实现：`read-only` preset 下文件写不被拦 | ✅ 已修（安全） |
| `ctx.fs.writeBytes` | 基类有具体实现（拒绝 `FS_IO_ERROR`） | ⚠️ 未实现，调用方拿 `TypeError` | 建议补 |
| `FsError` 身份 | 工具层用 `instanceof FsError` 做错误重写 | ⚠️ 我们是本地同名类，remediation 丢失 | 记录限制 |
| runner 沙箱 root | windows-acl 每个 root 常驻 SID/ACE/私有 temp 且不回收 | ⚠️ 每次 run 一个新 root | 建议修 |
| runner 沙箱失败 | 0.3.0 明确"禁止静默不沙箱" | ⚠️ 我们默认降级为 unconfined | 建议修 |
| `engines.dsh: ">=0.2.0 <0.4.0"` | 不匹配 `0.3.0-rc.1`（prerelease 语义） | ⚠️ 当前无强制 | 改一行 |

---

## 1. 与本插件相关的内核改动

### 1.1 Cordis 4.0.0-rc.12（Loader/Include、YAML 1.2、服务访问、emit、HMR）
- Loader 与 Include 改为 YAML 1.2 解析并**校验 entry**；`applyEntryPatches` 返回 `PatchResult`。
  我们托管块的 `!!js` 标量仍是合法写法 —— **实测**：patch 生效（bash 跑在 `scratch/<ws>/run-*/work`，即本插件的 `ctx.shell`）。
- 服务访问错误统一；`ctx.get(name)` 缺服务仍返回 `undefined`（我们全部用 `ctx.get`，不受影响）。
- `ctx.emit()` 改为跑完全部监听器后**聚合**抛 `AggregateError`。我们的监听器（`agent/created`、`session/event`）
  已各自 try/catch；保持不变即可，但**不要**再依赖"前一个监听器抛错会拦住后续"。
- HMR 只读取已求值模块：`client.js` 仍是 F5；宿主插件改动仍以重启为准。

### 1.2 工具执行器 → 根注册表（`tool-executor-*` → `tool-registry-native/-ptc`）
- 删除：`register(tool, { when })`、`resolve()`、`executable()`、`definitions()`、`schemas()`、`ToolActivation*`、`createRunCodeTool()`。
- 保留：`ctx.tools.register(definition)`（definition 自带 `execute`）、`agent.ctx.tools` 的 scope 遮蔽
  （"近者遮蔽远者"）、`restrict({ deny })`（且允许 deny 未提供的名字）。
- **实测**：`workspace_access` / `workspace_policy` / `workspace_ledger` 正常执行；
  `glob`/`grep` 仍是本插件的实现（输出相对路径 `docs/x.md:28:` 是其特征），说明 per-agent 注册仍在遮蔽 preset。
- 不需要改。

### 1.3 文件系统服务（`@deepseek-ai/dsh-fs`）
- 新增 `writeBytes(target, data, expected?, signal?, sandboxPolicy?)`：基类**有实现**，默认拒绝 `FS_IO_ERROR`
  （"This filesystem provider cannot write bytes."）。任何"把已持有字节物化进执行世界"的消费者（附件、文档、以后的三方插件）走这里。
- 新增能力位 `get sandboxMode(): SandboxMode | undefined`（src/index.ts:148，基类返回 `undefined`）。
  `dsh-tool-fs` 的 `FsSandboxController` 用它决定两件事（tool-fs/src/sandbox.ts:49-53）：
  `this.escalationModes = defaultMode === undefined ? [] : ESCALATION_TARGETS`；且
  `this.policy = defaultMode === undefined ? undefined : ctx.get('sandboxPolicy')`。
  随后 `resolvePolicy()` 返回 `undefined` → `fs.writeText(..., sandboxPolicy = undefined)`。
- `fs/write-intent` / `fs/edit-intent` / `fs/delete-intent` / `fs/observed` 由**消费者**分发（tool-fs），
  提供方不记录观察（filesystem.zh.md §304-308）。**我们不用发这些事件**，现有 `expected` 守卫就是对的。
- `FS_ERROR_CODES` 增补 `FS_NOT_TEXT` / `FS_SANDBOX_DENIED` / `FS_ABORTED` / `FS_ALREADY_EXISTS`；
  工具层用 `instanceof FsError` 判定后重写错误（tool-fs/src/error.ts:31）。

### 1.4 会话：拆包与返回类型
- `@deepseek-ai/dsh-session` **不再是插件**；组合挂 `dsh-session-store`，会话数据走 `ctx.sessionData`，
  `Session.create` 等静态工厂废弃。
- `ctx.sessions.get(id)` 返回 **`SessionInterface`**（`dsh-session-store/src/index.ts:786-788`：`this.store.get(id)?.session`），
  即 `.header`，**不是** `{ session: { header } }`。→ 命中 `plugin/spill.js`。
- `ctx.sessionQuery` 的 7 个方法（`filterSessions` / `readTitleSnapshots` / `searchSessions` / `searchEvents` /
  `traceSession` / `traceEvent` / `readEvent`）签名未变；`inspectSession` 早已移除，我们没用。

### 1.5 沙箱服务（`@deepseek-ai/dsh-sandbox`）
- `confine(argv, policy, signal)` 契约不变；`SandboxPolicy` = `{ mode, workspaceRoot, additionalWritableRoots?, sessionId? }`，
  返回 `{ argv, enforcement, denialSignatures, runnerFailureRules }` —— 与我们 `lib/runner.js:281-296` 的用法一致。
- 语义收紧：provider **必须 fail-closed**（"silent unconfined passthrough is forbidden"，src/index.ts:225-228），
  失败抛 `SANDBOX_UNAVAILABLE` / `SANDBOX_PREPARATION_FAILED`。
- 修复"请求低于当前权限被拒"：`approveEscalation` 现在对"等于或更弱"的请求直接返回有效模式
  （src/escalation.ts:226）。我们 virtual 工作区把 `workspace-write` 当上限的收窄仍然成立。
- Windows ACL 后端按 `workspaceRoot` 派生受限 SID、写**递归且不回收**的常驻 ACE，并按
  `(sessionId, workspaceRoot)` 建私有临时目录（`dsh-sandbox-local/src/index.ts:414-502`）。
  → 每次 run 一个新 root = 每次新 SID + 新 ACE + 新 temp。

### 1.6 执行主机改名（`exec-host`）、worktree、模型目录、pi-ai、`ctx.deepseekAuth`
- 与本插件无关：我们没有用执行主机、worktree、模型目录、DeepSeek 授权。
- `working_directory` 模型工具被移除，但 `ctx.workingDirectory.ensure(agent, signal)` 服务还在
  （`plugin/tools-search.js:42-47` 用它取调用方 cwd）—— **实测** glob/grep 相对路径正确。

### 1.7 客户端平台（React 19 / 动态 ui 包 / DOM 根节点 / 主题 prop / 样式安装）
- `dsh.client` 仍是 `{ platform, inject?, external?, immediately? }`；`manifestVersion` **无人读取**（仅声明）。
- `inject` 只是"包名依赖边"，未知项被**静默跳过**（client-modules/src/client/system.ts:434-436）。
  我们写的 `@deepseek-ai/dsh-client-store` 在 0.3.0 **不是包**（是模块表 id，由 web shell 提供），
  但 `client.js:19-30` 的 `requireAny([...runtime/client, ...store])` 已经兼容改名，且 store 一定存在 → 不破。
  真正决定激活的是 `client.js:2007` 导出的 `inject: ['slots','workspaces','sessions']`（Cordis 服务注入），仍有效。
- `sidebar.workspaces` 仍在（`dsh-client-ui-sidebar/src/client/contract/slots.ts:73-79`，`kind:'single'`, `scope:'root'`）；
  `slots.register(options, component)` 与 `priority:-1` 的遮蔽写法仍合法。
- Factory 内容根 / list item 根只影响 **Factory 注册**与**列表 slot**；我们是 single slot + 自建 DOM，
  STYLE 全 `.wst-*`、无 `>` 子选择器、无宿主管类名 → 不破。
- React 19：bundle 只用 `react` hooks 与 `react/jsx-runtime`，无 `findDOMNode`/`defaultProps` 等 → 不破。
- 样式：0.3.0 由模块记录（`ownerId` + `isolation.style`）安装/回收；我们手插 `<style data-dsh-workspace-vfs>`
  仍可用，但不受作用域与回收管理（禁用插件后残留到刷新）。

### 1.8 Web 路由鉴权
- 自 0.2.2-rc.2 起 WebServer 路由默认 `auth: 'required'`（webserver/src/index.ts:96,124-125,636）；
  `dsh-host-authentication-token` 用 **cookie** 认浏览器（browser-auth.ts:190-207）。
- **实测**：`GET http://127.0.0.1:52343/dsh-workspace-vfs/state` → `401 unauthorized`；浏览器同源 `fetch` 带 cookie，UI 不受影响。
- 影响：ARCHITECTURE §16 的 `curl …/state` 调试法失效（需带 cookie）。

### 1.9 Node 与错误码
- 宿主 Node 最低 24.22.3 / 26.13.1；`engines.node: ">=20"` 我们仍写 20。
- 工具失败返回结构化 `{ name, code }`，部分错误码改名；`FS_*` 码表见 1.3。

---

## 2. 本机实测证据（0.3.0-rc.1）

1. bash 的 cwd 是 `…/storages/dsh-workspace-vfs/scratch/<ws>/run-<pid>-<ts>-<rand>/work` → `ctx.shell` 接管生效。
2. `workspace_policy` 返回 `"Nothing to undo. deny 0 | allow all | hidden 0"` → `ctx.tools` + `exec.agent.session.header` 正常。
3. `session_search` 输出含 `Workspace:` / `Created:` → `tools-session` 的 `sessionQuery` 调用正常。
4. `grep` 输出相对路径 → per-agent `glob`/`grep` 遮蔽仍生效。
5. `/dsh-workspace-vfs/state` 无 cookie 返回 401（见 1.8）。
6. **溢写坏**：一次 34,650 字节的工具输出被截断，定位符写着
   `/tmp/spill/spill-session-3de31b27-…-3-bash.txt`，提示"the producing session had no workspace; the text was not persisted"——
   而该会话就在 `D:\AI\DSH_workspace` 工作区里。

---

## 3. 改动清单

### P0-1 `plugin/spill.js`：会话→工作区解析（实测坏）

> ✅ **已修（2026-12-13）**：改成 `(entry?.header ?? entry?.session?.header)?.cwd`，两代返回值都认；
> `test/smoke.mjs` 新增「spill finds the producing workspace through sessions.get on both host shapes」。
> 需重启 DSH 生效。

- 现状（spill.js:38-40）：
  ```js
  const agent = sessions?.get?.(sessionId)
  const cwd = agent?.session?.header?.cwd
  ```
  0.3.0 的 `sessions.get()` 返回 Session，`.session` 为 `undefined` → 恒走 `spill-unowned`（spill.js:60-63）。
- 改法（兼容两代）：
  ```js
  const entry = sessions?.get?.(sessionId)
  const cwd = entry?.header?.cwd ?? entry?.session?.header?.cwd
  ```
- 验证：下次超长输出后，`/tmp/spill/*` 落在工作区世界内（`World.files()` 能看到），审计不再记 `spill-unowned`；
  `test/smoke.mjs` 已覆盖 `/tmp/spill`，可加一条"经 sessions.get 反解 cwd"的假服务用例。

### P0-2 `plugin/fs.js`：补 `sandboxMode`，让 `read-only` preset 真正拦住文件写（安全）

> ✅ **已修（2026-12-13）**：`WorkspaceFileSystem` 新增 `get sandboxMode()`（读 `sandboxPolicy.defaultMode`，
> 回落 `resolve({}).mode`，都没有则 `undefined`）；`test/smoke.mjs` 新增「the filesystem advertises the
> deployment sandbox mode…」覆盖能力位 + 只读拒绝 + 可写放行。需重启 DSH 生效。

- 现状：`WorkspaceFileSystem` 没有 `sandboxMode`；唯一策略检查是 `plugin/fs.js:377` 的
  `if (readOnly(sandboxPolicy))`，而 `sandboxPolicy` 永远是 `undefined`（tool-fs 在
  `defaultMode === undefined` 时不解析、不下发）。结果：preset = `read-only` 时，bash 被沙箱拦住，
  但 `write`/`edit`/`apply_patch` 经本插件 overlay 照写。
- 改法：
  ```js
  /** The deployment sandbox mode this provider honors; undefined without a policy service. */
  get sandboxMode() {
    const policy = typeof this.ctx?.get === 'function' ? this.ctx.get('sandboxPolicy') : undefined
    if (policy === undefined || policy === null || typeof policy.resolve !== 'function') return undefined
    try { return policy.resolve({}).mode } catch { return undefined }
  }
  ```
  配套：`writeText/editText/patchText/deleteFile/moveFile` 现有的 `readOnly(sandboxPolicy)` 已足够
  （`mode === 'read-only'` 拒绝；其余放行）。注意副作用：工具 schema 会重新出现
  `sandbox_permissions`/`justification` 两个字段（这是 0.3.0 期望的"诚实声明"）。
- 验证：把权限预设切到 `read-only`，`write` 一个虚拟工作区文件应报 `FS_PERMISSION_DENIED`
  （当前会写进 overlay）；`bash` 同场景也应被拒。

### P1-1 `lib/runner.js`：沙箱 root 改为"每工作区稳定目录"
- 现状（runner.js:193-195, 277-286）：`root = scratch/<wsId>/run-…`、`work = root/work`，
  却把 `work` 当 `workspaceRoot` 传给 `confine()`。0.3.0 的 windows-acl 按 root 派生 SID/ACE/私有 temp 且**不回收**，
  于是每条命令泄漏一组（进程生命周期内）。
- 改法：`const policyRoot = dirname(root)`（即 `scratch/<wsId>`），`confineFor(spec, policyRoot)`；
  materialize/collect 继续用 `work`。语义上仍只把该工作区的 scratch 授给子进程。
- 验证：连续跑 3 条外部命令，`dsh-sandbox-local` 只应创建 1 组 SID/ACE（观察日志或 `icacls` 计数不再线性增长）。

### P1-2 `lib/runner.js`：沙箱失败 fail-closed
- 现状（runner.js:291-296）：`confine()` 任何异常 → 记 `sandbox-unavailable` 审计后**无沙箱继续**（`requireSandbox` 默认 false）。
  0.3.0 的 provider 契约是"宁可拒绝也不静默不沙箱"（沙箱不可用会抛 `SANDBOX_UNAVAILABLE`）。
- 改法：`catch` 里对 `SANDBOX_UNAVAILABLE` / `SANDBOX_PREPARATION_FAILED` / `SANDBOX_INVALID_ROOT` /
  `SANDBOX_INVALID_TEMP_ROOT` 直接 `throw new RunnerError('SANDBOX_UNAVAILABLE', …)`；
  只有"根本没有 provider"（`this.confine === null`）才保持诚实降级 + `unconfined: true` 审计。
  或把 `requireSandbox` 默认改 true（配置面变化更大，二选一）。
- 验证：`test/runner.mjs` 里注入一个抛 `SANDBOX_UNAVAILABLE` 的 `confine`，断言 run 失败且审计含该码（现有"降级"用例改成 `confine: null`）。

### P2（建议，非阻塞）
1. **`writeBytes`**（plugin/fs.js + lib/vfs.js）：`World.writeText` 已接受 `Uint8Array`，
   加一个 `writeBytes(target,data,expected,signal,sandboxPolicy)` 走同一守卫、返回 `{operation,version}`，
   `World.writeBytes = World.writeText` 别名即可（10 行）。今天没有随包消费者调用它，任何三方/后续消费者会拿到 `TypeError`
   而不是基类的 `FS_IO_ERROR`。
2. **host target 的 `targetKey`**（plugin/fs.js:201）：`'host:' + vpath` 会让 `C:/a/x` 与 `D:/a/x` 撞进同一个观察键，
   可能伪造 `FS_STALE_VERSION`。改为 `wsId + ':' + (hostPath ?? vpath)`。
3. **`applyHunks` 忽略 `isEndOfFile`**（plugin/fs.js:68-94）：0.3.0 的 `PatchHunk` 仍带该字段，末端锚点的补丁会被宽松匹配。
4. **`engines`**：`"dsh": ">=0.2.0-0 <0.4.0"`（`-0` 让 prerelease 参与比较；现在的 `>=0.2.0` 对 `0.3.0-rc.1` 其实不成立，只是没人强制），
   `"node": ">=24.22.3"`。
5. **客户端**（可选）：把 `package.json` 的 `dsh.client.inject` 换成
   `external: ["@deepseek-ai/dsh-client-ui-primitives", "@deepseek-ai/dsh-client-store"]`（声明真实模块请求），
   并去掉 `requireAny` 里已死的 `@deepseek-ai/dsh-client-runtime/client`；`useSectionScroller` 的
   `bindScrollerRef` 可接进 `.wst-listArea` 以获得侧栏滚动手势；`fetch` 的 401 分支可像 404/405 一样降级。

---

## 4. 明确**不需要**改的

- `fs/*-intent` / `fs/observed`：由消费者分发，提供方不发；我们的 `expected` 守卫正确。
- 会话格式 v3→v4、Session 构造、`sessionData`：宿主自迁移，我们不碰。
- `enter_worktree`、agent 工厂、`ctx.deepseekAuth`、`document_*`、`list_agents` 形状：未使用。
- 客户端 slot、`slots.register` 形状、React/jsx-runtime 说明符、cookie 鉴权：均仍成立。
- 托管块的 `!!js` 语义：仍生效（实测），不需要改写。

---

## 5. 顺带发现（与 0.3.0 无关）：托管块里的外来行 —— ✅ 已修

`node tools/profile-patch.mjs status` 曾报 **PRESENT but stale**。比对生成器与磁盘块，差异有两处：

1. `tool-bash` 的长 `!!js` 标量被第三方 YAML 重排成两行（语义相同）。
2. **托管块内多了一行外来配置**（`ui-sidebar-documentpreview` / `newFilePreview: true`）——它落在 `END` 标记之前，
   因为 DSH 的设置写入者把新行追加在数组末尾，而末尾正是 `END`。

第 2 条是真风险：重写整块会**删掉这行用户配置**。已在 `tools/patch-block.mjs` 修掉：

| 函数 | 作用 |
| --- | --- |
| `isOwnEntry` / `OWN_ROW_IDS` | 按 row id 与 `insert` 子行判定"是不是我们生成的" |
| `foreignEntries(block)` | 收集块内外来 entry（`END` 之前的 `- ` 条目） |
| `withoutForeign(block)` | 比较用的"只有我们的"块 —— 外来行不再被判成 stale |
| `detachBlock(text)` | 摘块，同时带回外来行 |
| `applyBlock(text, block)` | 重装块，外来行**搬到块上方**再落盘 |

`profile-patch.mjs enable/disable` 与 `install.mjs` 都改走这组函数；`disable` 也不会再丢外来行。
另外 `comparable()` 现在会先把 `!!js '…'` 标量里的空白压平，折行重排不再误判 stale
（所以 `status` 现在直接报 "PRESENT (plugin wiring active)"）。

测试：`test/run.mjs` 新增 3 条（外来行被搬到块上方 / disable 保留外来行 / 折行 probe 仍算 current），
总数 174 → 177 全绿。

> 注：本机 profile 里的 `cordis.patch.yml` **没有**在 DSH 运行时改写（工具自己的规矩：改 patch 要等 DSH 退出）。
> 当前那行仍在块内，但已经无害：下一次重写会把它搬到块外。
