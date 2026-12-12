# dsh-workspace-vfs 踩坑记录（2026-12-12 → 12-13）

把 `dsh-workspace-vfs` 从"能在本机跑"改成"能装、能卸、被别的插件折腾也不会把宿主搞挂"的过程中，
真正踩到的坑。每条按 **现象 → 原因 → 修法 → 教训** 写，方便下次直接查。

配套：[ARCHITECTURE](ARCHITECTURE.md)（结构）· [HANDOVER](HANDOVER.md)（环境/纪律）·
仓库 https://github.com/lsh255/dsh-workspace-vfs

## 速查

| # | 坑 | 一句话 |
| --- | --- | --- |
| [0](#0-今天的故障时间线utc) | 故障时间线 | 2026-12-12 从装不上到恢复的经过 |
| [1](#1-最严重node_modules-里的包会被-pnpm-删掉) | pnpm 删包 | 必须用 `link:` 依赖 |
| [2](#2-关掉内置换成我的必须自带回退路径) | 没有回退 | 换 provider 必须带 `!!js` 闸门 |
| [3](#3-写配置之前先证明配置指向的东西能用) | 配置指向坏路径 | 写前先 import 验证 |
| [4](#4-cordispatchyml-是共享文件别人也会重写) | 共享 patch | 别的插件会重写整个文件 |
| [5](#5-sessionquery-在一个-isolate-group-里) | isolate group | 组内行要靠 group 插入 |
| [6](#6-路径大小写vpath-必须从原拼写切) | 大小写 | vpath 保留原拼写 |
| [7](#7-会话身份--当前工作目录) | 会话身份 | cwd 不是 session id |
| [8](#8-收养是惰性的--面板里看不见) | 惰性收养 | 面板打开时主动收养 |
| [9](#9-嵌套行标签用的是路径尾段) | 标签 | title 优先，路径兜底 |
| [10](#10-空目录-vs-有内容的目录) | 空/有内容 | 有内容 → passthrough |
| [11](#11-小坑速查) | 小坑 | 杂项 |
| [12](#12-可复用的排查套路) | 排查套路 | 怎么定位 |
| [13](#13-一条必须写死的纪律) | 纪律 | 离线改 patch |
| [14](#14-注册了却没生效scoped-工具遮蔽全局) | scoped 遮蔽 | agent scope 才能盖 preset |
| [15](#15-裸参数表--每个回合都-4002026-12-12-事故) | 裸参数表 | object root + 断言 |
| [16](#16-可拖拽行里的文字选不中) | 选中 | user-select + 选区判断 |
| [17](#17-标题不是主键同名会话要工作区--时间) | 同名标题 | 工作区 + 时间消歧 |
| [18](#18-接管-ctxshell停-provider停-pwsh-工具env-用-allowlist) | 接管 shell | 停 provider/pwsh，env allowlist |

---

## 0. 今天的故障时间线（UTC）

| 时间 | 发生了什么 |
| --- | --- |
| 21:06:29 | 从插件页卸载 `@copylee/dsh-computer-use`，插件管理器跑 `pnpm remove` |
| 21:06:31 | 操作 "applied"；我们的包在 node_modules 里被当 extraneous 一并删除 |
| 21:19 | 重启 DSH → **不能发起对话**（没有 `ctx.fs`） |
| 21:24 | 手动 discard 掉探针写入 |
| 21:49:32 | 新加的对账逻辑第一次生效：`workspace-pruned`（删掉已删除的工作区） |
| 22:34–22:35 | 访问链实测：降权 / 审批拒绝 / 回合结束自动回落 |
| 23:00 | `POST /create`带`path` 被拒（人类专属闸门） |
| 23:04 | 用「物理磁盘创建」建了 demo2（注册表 createdAt） |
| 23:05:48 | `workspace-adopted … host:true physical:true`（惰性收养被我碰了一下才发生） |

---

## 1. 【最严重】node_modules 里的包会被 pnpm 删掉

**现象**：重启后 DSH 起来了，但点"新对话"没反应；`node_modules/dsh-workspace-vfs` 不存在了。

**原因链**（四步，缺一步都不会挂）：

1. 我当初是把包目录直接 `Copy-Item`进 profile 的`node_modules`，**没有**写进 profile `package.json`的`dependencies`；
2. 用户从插件页卸载了另一个插件 → 插件管理器执行 `pnpm remove <别的包>`；
3. pnpm 按 manifest 对账 `node_modules`，把未声明的目录当 **extraneous** 删掉；
4. profile patch 里 `fs-sandbox`仍是`disabled: true`，而替补文件已经没了 →
   没有 `fs`服务 →`SessionController`的`static inject`里正好有`fs` → 它永不激活 →
   前端发不出对话。

**证据**：
- `%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl`里 21:06:29 的`pnpm remove`；
- `dsh-api-session-controller` 源码：`static inject = [... "fs" ...]`；
- `audit.log` 最后一条是卸载前 20:59，之后就没有插件日志了。

**修法**：用 `pnpm add link:<绝对路径>` 声明成受管依赖，`node_modules` 里只留一个 junction。
**教训**：**node_modules 不是安装位置，manifest 才是。** 手工往 node_modules 塞东西，等于给下一个 pnpm 调用准备垃圾。

---

## 2. "关掉内置、换成我的"必须自带回退路径

**现象**：第 1 条的后果本来可以是"插件静默失活"，结果变成了"应用不可用"。

**原因**：patch 里写的是无条件 `disabled: true`。

**修法**：所有 disable 都改成 `!!js` 探测替补文件是否存在：

~~~yaml
- id: fs-sandbox
  disabled: !!js 'process.getBuiltinModule("node:fs").existsSync("<profile>/node_modules/dsh-workspace-vfs/package.json")'
~~~

写这个表达式有三条纪律：

- 只用 Node 内建（`process.getBuiltinModule('node:fs').existsSync`），**不要碰 ctx、不要读环境变量**；
- 路径用安装器写进去的绝对路径，不依赖 profile 位置推算；
- 表达式必须**不可能抛异常**（existsSync 不会），否则 loader 在启动时炸。

**验证方法**（很重要）：把包删掉，重新解析整个托管块，确认闸门全部翻回
（`fs-sandbox disabled=false`+ 我们那几行`disabled=true`），这就是"丢包只会让插件失活"的证据。

**教训**：**任何替换宿主能力的改动，都要有一条"我不在时宿主照旧"的路径。**

---

## 3. 写配置之前先证明配置指向的东西能用

**现象**：第 1 条那次，patch 和文件不同步了整整一次启动周期。

**修法**：两道闸。

- `tools/profile-patch.mjs enable`：先从 profile 里 `import()` 六个入口（服务、fs、spill、tools-search、tools-session、routes），
  任一失败就**拒绝写 patch**，并告诉你跑 `INSTALL.cmd`；
- `tools/install.mjs`：一个事务跑完 备份 → `pnpm add link:` → import 验证 → 写托管块；
  任一步失败自动回滚（`package.json`/`pnpm-lock.yaml`/`cordis.patch.yml`）。

**教训**：**enable 的语义应该是"证明能跑"，不是"把配置改上去"。**

---

## 4. cordis.patch.yml 是共享文件，别人也会重写

**现象**：`profile-patch.mjs status`突然报`PRESENT but stale`，但块明明没变。

**原因**：`dsh-windows-mcp` 写自己的桥接行时，用 YAML Document **整份重新序列化**，
把我们的 `binaries: [git, node]`改写成`binaries: [ git, node ]`。
按字节比较 → 判定 stale → 若照做就会两边无限互改。

**修法**：`tools/patch-block.mjs`里加`sameBlock()`：保留缩进，其余空白归一后比较；
只比"意思"，不比"字节"。顺带确认了它重新序列化后我们的 `!!js` 和注释都还在。

**教训**：**共享文件不要按字节判等；也不要假设只有你在写它。**

---

## 5. `sessionQuery` 在一个 isolate group 里

**现象**：把 5 个会话工具替换掉之后，插件 `apply` 根本不执行 / 注入不到服务。

**原因**：`dsh-experimental-session-search` 的 bundle patch 是：

~~~yaml
- insert:
    - id: optional-session-search
      name: cordis:group
      group: true
      isolate:
        sessionQuery: true
      config:
        - id: optional-session-query-sqlite   # openAt: first-search
        - id: optional-tool-session-query
~~~

`isolate`意味着`sessionQuery`**只在这个组内存在**。顶部另有一个`session-query-sqlite`，
但配置是 `openAt: never`（搜索关着）。所以：

- 替换行的写法必须是 **组内子行**：`- id: optional-session-search`+`insert:`；
- 写兄弟行则永远注入不到，`apply` 不会跑。

**教训**：**注入失败先看 isolate，不要先怀疑自己的代码。**

---

## 6. 路径大小写：vpath 必须从原拼写切

**现象**：从父/同级工作区按绝对路径访问 `…\websession\mnt\_WebSession\x`→`no such mount: /mnt/_websession/x`。

**原因**：`workspaceForPath()` 为了大小写无关匹配，把路径转小写后**用小写副本切出 vpath**，
于是 `_WebSession`变`_websession`，挂载名对不上。

**隐蔽之处**：相对路径（`mnt/_WebSession/x`）是好的，只有"跨工作区 + 绝对路径 + 名字带大写"才炸。

**修法**：匹配用 ``lowercase` 副本，切 vpath 用**调用方原始拼写**：

~~~js
const normalized = hostPath.replaceAll('\\', '/')
const haystack = normalized.toLowerCase()
…
const rel = haystack === best.needle ? '/' : normalized.slice(best.needle.length)
~~~

**教训**：**比较可以忽略大小写，返回值不能。**

---

## 7. 会话身份 ≠ 当前工作目录

**现象**：以为"派个子代理进子工作区"就能验证子工作区的会话权限，结果不是。

**原因**：`subagent({ cwd })`只改**工作目录**（文件权限用它）；会话头里的`cwd` 仍是父会话的。
所以子代理在 `vfs-demo`里干活，读父会话的对话依然是"同工作区"→ 允许，且**不写**`session-cross-read` 审计。

**修法**：接受这个语义并写进文档。要测"子工作区读不到父会话"，得有一个**真正属于那个工作区**的会话（UI 里新建）。

**教训**：**别把文件权限的心智模型套到会话权限上。**

---

## 8. 收养是惰性的 → 面板里"看不见"

**现象**：用「物理磁盘创建」建完工作区，插件面板里根本没有它，文件也"看不见"。

**原因**：工作区只在**某个路径第一次经过 `ctx.fs` 解析**时才登记进插件表。
刚建好的工作区没人碰过 → `/state` 没有它 → 权限面板、授权列表都不会出现。

**修法**：`/state`每次读时先`adoptMissing()`，把注册表里所有工作区收养一遍；
配合已有的 `reconcile()`（删掉注册表里已不存在的），表就始终镜像宿主。

**教训**：**"没出现"和"没有权限"是两件事，先确认数据在不在表里。**

---

## 9. 嵌套行标签用的是路径尾段

**现象**：工作区标题改成 `demo2`、注册表和 `/state`都是`demo2`，侧栏还显示 `test2`。

**原因**：nest 传下来的 `const label = trail === void 0 ? view.title : tailBelow(trail, path)`。
嵌套行永远取**路径尾段**，`view.title` 根本没被用上 —— 所以改标题永远不生效。

**修法**：`workspaceLabel(view, trail)`：title 优先，路径尾段只做兜底；两个渲染点（树 + 搜索结果）统一用它。

**教训**：**改名类需求要先清点"这个值有几个显示来源"。**

---

## 10. 空目录 vs 有内容的目录

**现象**："物理磁盘创建"选了一个**已有文件**的文件夹，结果工作区是空的，文件全看不见。

**原因**：虚拟/宿主只按 `createdAt > installedAt` 判断。picker 刚创建 → 判成"新" → 虚拟世界 →
而虚拟世界的 `/` 是 overlay，磁盘上的文件一个都不显示。

**修法**：收养时多看一个事实——目录里除标记外还有没有东西：

~~~js
const isNew = createdAt > installedAt
const physical = await hasOwnContent(record.path)
const host = !isNew || physical
~~~

只影响**首次收养**：commit 过的虚拟工区锚点里也有文件，但它已在表里，不会被翻成宿主。

**教训**：**判据要基于用户能看见的事实（有没有东西），不是内部时间戳。**

---

## 11. 小坑速查

| 现象 | 原因 | 修法 |
| --- | --- | --- |
| 任意一轮都报 `Invalid schema for function` | 某工具 `parameters` 是裸属性表，raw register 不校验 | 改成 JSON Schema object root（§15） |
| 按标题搜到两条同名会话 | 标题只是显示值，跨工作区可重复 | 结果带 `Workspace:`/`Created:`；用 `path` 归一（§17） |
| `glob`/`grep` 注册了却没生效 | preset 在会话 scope 注册同名工具，**scoped 遮蔽全局** | 监听 `agent/created`，用 `agent.ctx.tools.register` 进 agent scope（§14） |
| `Cannot read properties of undefined (reading 'header')`|`traceSession()`的`target`是 SessionRecord，不是 lineage 节点 |`trace.target.header.id`，只有 descendants 才有嵌套 `session` |
| `ERR_UNSUPPORTED_ESM_URL_SCHEME: protocol 'c:'`| Windows 绝对路径直接当 import specifier | 用`file:///C:/…` |
| `status`误报 stale | 字节比较 |`sameBlock()` 语义比较 |
| `dst\lib\lib`多一层 |`Copy-Item src\lib dst\lib -Recurse`会嵌套 | 复制内容要`src\lib\*` |
| `installedAt`每次启动都在变 |`normalizeTable()`重建表时丢字段 | 保留`installedAt` |
| agent 升权"没人问" | 无 answerer 时批准 fail-closed（`rejected`/`unavailable`） | 明确失败并保持低权限 |
| `run_code`里调不到`mcp__windows__*` | PTC 工具映射不含 MCP 桥接工具；`windows_desktop` reveal 返回空 | 桌面自动化只能由顶层 agent 直接调用 |
| 中文系统下判断 DSH 是否在跑 | `Get-Process`名字带空格 |`tasklist /FI "IMAGENAME eq DeepSeek Harness.exe" /NH`，按名字子串判断 |
| 我们的路由能裸调、插件路由 401 | 我们走 `ctx.webServer.register({kind:'prefix'})`；typert 网关有鉴权 | 需要鉴权的动作别放裸路由 |

---

## 12. 可复用的排查套路

1. **先看数据**：`GET /dsh-workspace-vfs/state`→`workspaces.json`→`~/.dsh/storages/workspace.json`（宿主注册表）→ 磁盘。
   三处对账，"谁少了谁多了"通常一眼就看出来。
2. **再看服务**：`ctx.get('xxx')` 是否存在、`audit.log` 有没有对应事件、`plugin-operations/operations.jsonl` 有没有人和你抢着改 profile。
3. **看边界**：patch 的 `disabled`/`insert`、group 的 `isolate`、插件的 `inject` 列表。
4. **最小复现**：一个子代理 + 精确 prompt + 只读动作，比在界面上点十次可靠。
5. **改动前留证据**：备份 patch、写审计、留 `.bak-`。
6. **别在应用运行时改 profile patch**：见下。

---

## 13. 一条必须写死的纪律

> **不要在 DSH 运行时手改 `cordis.patch.yml`，也不要用插件页的"热启用"。**

理由：[discussion #11492](https://github.com/deepseek-ai/deepseek-harness/discussions/11492)——
核心 fiber 热重载可能永久废掉 `sessionController`（`gateway/service-unavailable`，回合永远卡住）。

今天的实测补充（边界更清楚）：

- **新增一行无关的插件**（例如 dsh-windows-mcp 写自己的桥接行）热写是**安全**的，
  我们的托管块原样保留、`!!js` 和注释都在；
- **重复注册同一个 service / 同名工具**才会炸（`service "fs" has been registered`、`tool already registered`）；
- 所以：自己的块要幂等、只写自己标记区间内、并且**改动还是走离线**。

---

## 14. 注册了却没生效：scoped 工具遮蔽全局

**现象**：插件启用、日志也没报错，但模型调用 `glob`/`grep` 时拿到的是宿主 ripgrep
的输出：绝对宿主路径、能列到父工作区、`path` 参数接受真实磁盘目录。

**原因**：`tool-fs-search` 由 **agent preset** 在**会话 scope** 里实例化，而 DSH 的
工具表是分层的：

> 注册是全局或调用方 agent scope。**Scoped tools shadow globals**；同一层内重名会失败。

全局层那份永远排在 preset 层后面。而 `tools.register` 的 try/catch 会把"被遮住"
伪装成"注册成功"——注册确实成功了，只是没人调用。

**修法**：在 agent 创建时注册进 agent 自己的 scope：

~~~js
ctx.on('agent/created', ({ agent }) => {
  agent.ctx.tools.register(globDefinition)
  agent.ctx.tools.register(grepDefinition)
})
~~~

`agent.ctx` 是 cordis 的 traceable 服务代理：服务方法里的 `this.ctx` 会重绑到
**访问点**，所以 `tools.register` 读到的 scope 就是该 agent；注册由 agent ctx 的
effect 拥有，agent 销毁即注销。agent 层比 preset 层更近，按「近者遮蔽」胜出。

**证据**（离线，不用重启 DSH）：把打包的 cordis + dsh-scope 从 `app.asar` 取出来，
用 `createScope(root, agent)` 造一个 agent scope，再经 scoped ctx 调一个记录
`scopeOf(this.ctx)` 的服务——全局调用报 `undefined`，scoped 调用报 agent；
`agent/created` 也能送达全局监听。

**教训**：

1. **"注册成功"不等于"会被调用"**——分层注册表要先问清"哪一层赢"；
2. 修这类遮蔽先做**最小 scope probe**（十几行 cordis），比改插件 + 重启试快得多；
3. 遮蔽是整名替换：别的 preset 自带同名工具也会被盖住，不会链回原实现。

---

## 15. 裸参数表 = 每个回合都 400（2026-12-12 事故）

**现象**：重启后任意一轮对话（哪怕和插件无关）直接失败：

~~~
本轮运行失败 invalid schema for function 'glob': at '/pattern':
{"type":"string","required":true,"description":"Glob pattern, e.g. **/*.ts."}
is not of type "string"
~~~

**原因**：`ctx.tools.register()` 只校验 `output.schema`，**`parameters` 原样发给模型 API**
（dsh-tools 的 `register()`）。裸属性表 `{ pattern: { type: 'string', required: true } }`
是 `defineTool()` 的输入格式——它内部调 `parameterSchemaSpecToJsonSchema()` 转成
object root；手写 `parameters` 再 raw register，线上就是一张没有 `type` 的"schema"。
API 拒绝**整份请求**，于是症状是"每一轮都坏"，而不是那一个工具坏。

属性名撞上 JSON Schema 关键字会更糟：`pattern`、`description` 这类名字会被当成
schema 关键字，报错变成 `… is not of type "string"`；没撞名的裸表在部分 API 行为下
侥幸能过，所以这个缺陷在本仓库里存活了好几天（会话工具一直那样写）。

参考：https://dshdocs.com/troubleshooting/invalid-schema-for-function/

**修法**：

~~~js
parameters: {
  type: 'object',
  properties: {
    pattern: { type: 'string', description: '…' },
    path: { type: 'string', description: '…' },
  },
  required: ['pattern'],          // 每个属性的 required:true 提到这里
}
~~~

- `lib/tool-schema.js` 的 `assertObjectParameters()` 在注册前做结构校验：坏 schema 让
  **本插件这一行**加载即失败，而不是污染之后的每一个请求；
- `test/schema.mjs` 对 8 个工具做形状断言（object root / required 提升 / 属性类型 / JSON 往返）；
- `test/session.mjs` 的插件形状断言同步改成 object root。

**恢复**（如果已经踩到）：退出 DSH，把 profile patch 里本插件的行去掉
（`node tools/profile-patch.mjs disable`，或用 `cordis.patch.yml.bak-*` 回滚），再启动。
不需要卸载重装 DSH——重装只会把 profile patch 里的块丢掉，插件包本身没坏。

**教训**：

1. **工具参数不是"随便一个对象"**——raw register 必须给 JSON Schema object root；
2. 报错只点名一个函数，但坏的是**整个请求**，所以排查时要把"这次新变可见的工具"列出来；
3. 失败要尽量落在**加载期**（校验 + 测试），不能落到线上；一个第三方插件的 schema
   能让所有会话都起不来。

---

## 16. 可拖拽行里的文字选不中

**现象**：想选/复制侧栏里的会话标题，拖拽时整行变成"拖动排序"，选不中文字（行上还有
`user-select: none`）。

**原因**：三件事叠在一起——行是 HTML5 拖拽源（`draggable`）、行 CSS 禁用选择、
标题是行的子元素；即便标题加 `user-select: text`，从标题起手仍会先触发整行拖拽。

**修法**（client.js）：

1. 行 CSS 保持 `user-select: none`，标题单独 `user-select: text; cursor: text` 并 `draggable: false`；
2. 行记录 mousedown 落在标题上（`titlePressed`），`onDragStart` 里对这种手势
   `preventDefault()`，把拖拽让回文本选择；
3. 行 `onClick` 在有选区时直接返回，避免"选完标题顺手打开会话"；
4. 会话菜单加 **复制标题**（`navigator.clipboard.writeText`），选区不好拖时一键复制。

**教训**：**可拖拽容器里的可选中文本，要在子元素上把选择权夺回来**；拖拽源、选择、
点击三者会互相抢占同一个手势，必须显式分工。

---

## 17. 标题不是主键：同名会话要工作区 + 时间

**现象**：用户从侧栏复制标题《基模变强后剩余价值》来问，我读到的是另一个工作区里的同名会话——
两处各有一条（一条在 `DSH_workspace`，一条在 `websession`，后者是导入来的那一条）。

**原因**：标题是 `session/title` 事件折叠出来的**显示值**，不唯一；按标题检索天然会撞名。
导入功能（DeepSeek 网页会话 → 工作区）会把同一条对话再导入一次，于是同名会话跨工作区出现。
而当时输出只有 id + 标题，没有工作区，调用方无法判断用户指的是哪条。

**修法**：

- `session_search` 每条命中都带 `Workspace:`（**工作区标题**，不是锚点）和 `Created:`；
- 新增 `workspace` 参数：接受**工作区标题**或锚点内的宿主路径，只搜那个工作区；未知地址 /
  标题被多个工作区共用 / 不可读，都**报错**，不静默放宽成全局搜索；
- 侧栏菜单只留 **复制会话引用**，复制 `标题 · 工作区名`，**不带锚点路径**——物理路径不该被粘进对话；
  粘贴回来后用 `workspace` 参数区分同名会话。

**教训**：

1. **显示名不能当主键**——凡是要"回指实体"的地方，要么带 id，要么带唯一地址（cwd 锚点）；
2. 检索结果要**自带消歧信息**（位置 + 时间），否则调用方只能猜；
3. 导入/复制会制造重复实体，设计检索时先假设"名字会重复"。

---

## 18. 接管 ctx.shell：停 provider、停 pwsh 工具、env 用 allowlist

**现象**：把 `workspace-vfs-shell` 插进托管块后，DSH 起不来（`service "shell" has been registered`）；
或者起来了，模型却还在用 `pwsh`。

**原因**：

1. `ctx.shell` 的提供者不是"shell 这个包"，而是 stock 的 `bash-sandbox`（POSIX）/
   `pwsh-sandbox`（Windows）行；不先停掉它们，我们的 `ctx.provide('shell')` 就是重复注册。
2. 工作区 shell 是 **POSIX 命令语言**（引号/变量/管道/重定向/内建），PowerShell 语法跑不了；
   `tool-pwsh` 必须停用，`tool-bash` 在 Windows 上要**显式打开**（base 按平台默认把它关了）。
3. env 不能是"名字像密钥才过滤"的黑名单：`GH_PAT`、`DSH_TEST_LEAK` 这类名字会漏。
   安全默认必须是 allowlist。

**修法**（`tools/patch-block.mjs`，每一行都带 `!!js` 闸门）：

~~~yaml
- id: bash-sandbox
  disabled: <plugin/shell.js 存在>
- id: pwsh-sandbox
  disabled: <plugin/shell.js 存在>
- id: tool-pwsh
  disabled: <plugin/shell.js 存在>
- id: tool-bash
  disabled: !!js 'process.platform === "win32" && !<plugin/shell.js 存在>'
~~~

`ctx.subprocess` **不动**：PTC 的 `run_code` 靠它起 worker；接管会直接让它不可用。

**教训**：

1. 替换一个 cordis 服务，先找**真正的提供者行**，不要按包名猜；
2. 换命令语言就换工具：POSIX shell 不能假装是 PowerShell；
3. 安全默认是 allowlist——"名字不像密钥"不是理由。

**补充（真机验证发现）**：托管块只能改 **base 组合**的行；**agent preset 是独立的 loader
子树**（`preset-cordis` 的 `config.plugins`），里面的 `tool-pwsh` 用 profile patch **改不到**。
真机表现：`ctx.shell` 已经被工作区接管，但模型仍有 `pwsh` 工具，执行的是 POSIX 命令语言
（`Get-ChildItem` 直接失败）。修法：在 `agent/created` 里用
`agent.ctx.tools.restrict({ deny: ['pwsh'] })` 按 agent 隐藏——scoped restriction 能遮住
preset/全局层的工具，且只影响该 agent。

