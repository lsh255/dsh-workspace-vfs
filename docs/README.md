# 文档索引（docs）

先读哪份，取决于你要做什么。

| 文档 | 写给谁 | 内容 |
| --- | --- | --- |
| [README](../README.md) | 新用户 / 评估者 | 项目是什么、隔离边界、安装、测试。 |
| [ARCHITECTURE](ARCHITECTURE.md) | 改代码的人 | 分层、服务缝、数据模型、关键不变量、实现细节（§14）、下一步。 |
| [ABSTRACTION](ABSTRACTION.md) | 定方向的人 | 抽象边界：World / Execution / Policy 三层、六问六答、任务拆解与状态。 |
| [HANDOVER](HANDOVER.md) | 接手的人 | 环境现状、托管块、已定决策、验证状态、下一步、协作纪律。 |
| [PITFALLS](PITFALLS.md) | 踩坑的人 | 按事故编号的教训（Cordis、schema、powershell、隐藏路径……）。 |
| [HISTORY](HISTORY.md) | 想知道"为什么变成现在这样"的人 | 按日期记录的实施与验证流水（测试数随阶段变化）。 |
| [TRANSFER](TRANSFER.md) | 下一个会话 / 明天的接手人 | 30 秒状态、明天第一件事、最近提交、关键文件、操作纪律。 |
| [UPGRADE-0.3.0](UPGRADE-0.3.0.md) | 跟着宿主升级的人 | DSH 0.3.0-rc.1 的内核改动、逐缝核对结论、P0/P1 改动清单（含实测证据）。 |

## 当前状态（2026-12-13）

| 项 | 状态 |
| --- | --- |
| 测试 | **181 条**，9 个文件，`node test/*.mjs` 全绿 |
| P0 执行缝 | ✅ shell 接管、env allowlist、工作区策略、passthrough 显式化、审计 |
| P1-1 沙箱 | ✅ 借 DSH `ctx.sandbox`（Windows ACL 受限令牌）；virtual 收窄到 `workspace-write` |
| P1-2 资源 | ◐ overlay 配额 + runner 并发已做；Job 内存/活动进程数上限未做（需 native） |
| P1-3 会话/账本 | ✅ 会话帧只能更窄、回合结束消失；命令拒绝/审批请求入账，pending 由人回答 |
| P1-4 凭据 | ✅ 挂载 `env` 只在 `/mnt/<name>` 内注入；状态只回显键名，审计只记键 |
| 平台 | 仅 Windows 实测；POSIX 未测 |

## 维护约定

1. 实现细节写 **ARCHITECTURE**（它跟着代码走）；决策与边界写 **ABSTRACTION**；教训写 **PITFALLS**；环境/验证/纪律写 **HANDOVER**；日期流水写 **HISTORY**。
2. 改完代码先跑全量测试，再改文档；具体测试数只出现在 README「Tests」、ARCHITECTURE §13、HANDOVER §0
   和本页快照，其它地方引用"全绿"即可。
3. 链接都用相对路径（`docs/` 内部互链不要带 `docs/` 前缀）。
