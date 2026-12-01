---
doc_kind: research-note
topics: [horon, memory, context, harness, open-source-teardown]
created: 2026-12-01
status: reviewed-source-audit
source_repo: https://github.com/Dataojitori/horon
source_commit: da0d51f4fa8619e7ef2e191854f168fdad44e822
---

# Horon：从可读记忆到事件触发的做法

用户问题：Horon 与当前项目都有跨对话记忆、分类、关联和错误经验积累，能否借鉴它把经验整理成“触发条件 + 执行内容”的电路，让模型在合适时机使用？

判断：可以借鉴，尤其是“何时需要打开这条记忆”和“怎样确认条件满足”的表达。但可读记忆、关联导航、执行前置关系应分别保存；我们建议在现有记忆和 Skill 之上补有来源、可测试的触发入口，不引入第二个工作流或权限真相源。具体映射和分步落地见 [Clowder 方案](comparison-and-adoption.md)。

## 来源与复核范围

- 固定版本：`da0d51f4fa8619e7ef2e191854f168fdad44e822`，提交时间 `2026-11-30T09:00:35Z`，默认分支 master。核验日期 2026-12-01。
- Git clone 与 GitHub 页面访问失败后，通过 GitHub API 取完整文件树，再按固定 SHA 下载 37 个 Python / SQL / Markdown 文件；没有安装、导入或运行外部代码。
- 本地源码快照：`C:/Users/22540/AppData/Local/Temp/clowder-horon-review-20261201`。这里是部分源码下载目录，不是完整 Git checkout；commit/tree 元数据与文件哈希分别在 `source-commit.json`、`source-tree.json`、`source-file-hashes.json`。临时目录可能被系统清理，下面固定 SHA 链接是长期回查入口。
- 双视角：作者核对记忆、共读推荐与 Clowder 对应实现；独立只读审查核对事件传感器、guard、adapter、插件和失效边界。本次没有真实宿主 Hook、模型调用或效果实验。

## 运行架构

```mermaid
flowchart LR
  A[Agent 依照 Skill 调 CLI] --> DB[SQLite：概念、标签、别名与规则]
  Q[搜索或读取概念] --> DB
  DB --> R[正文、何时阅读、下一跳建议]
  Q --> L[读取日志与共读边更新]
  L --> DB
  E[宿主消息和工具事件] --> H[Hook adapter]
  H --> S[正则初筛与可选 Jev]
  S --> V[传感器与图求值]
  DB --> V
  V --> N[相关时机推送提醒]
  V --> G[PreToolUse 检查 guard]
  G --> X[继续原宿主流程或拒绝调用]
```

存储使用 SQLite；CLI、MCP 和可视化界面提供访问，在线行为通过不同宿主的 adapter 接入。图求值属于运行规则，概念检索属于资料访问，两者共用节点标识但不具有同一种边语义。

## Claim 与证据

| 待核验内容 | 源码证据 | 核验结论与限制 |
|---|---|---|
| 跨对话记忆按概念与分类保存 | [schema.sql](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/schema.sql)、[read_concept](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/_db_query.py#L486) | 概念含 name/content/when_to_read，带 alias/tag；读取返回正文和下一跳建议。支持持久资料，不表示所有宿主的执行上下文自动完整恢复。 |
| 在相关时机递上经验 | [core.sense](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/harness/core.py#L153) | 事件类型、adapter、工具名与正则筛选；可选 Jev 语义判断；命中 sensor 后求值并返回 notify。 |
| 电路不是纯提示词 | [GraphEvaluator](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/evaluator.py#L53) | Kahn 拓扑排序、AND/OR、CHAIN 步进和 inhibition 有实际代码；保存 sensor/CHAIN，logic/guard 按输入派生。 |
| 条件不足时可阻止工具 | [core.guard](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/harness/core.py#L366)、[Codex adapter](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/harness/adapters/codex.py#L107) | PreToolUse 命中 guard 且未通电时拒绝；多个匹配守卫都应通过。实际有效性仍依赖宿主版本、工具名、参数和 Hook 覆盖，本次未实测。 |
| 自动从错误生成可用新规则 | [horon-cli Skill](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/.agents/skills/horon-cli/SKILL.md#L90)、[TimeoutError 示例](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/.agents/skills/horon-circuit/SKILL.md#L160) | 工具失败可触发已有 sensor；记录经验、判断升级、调 CLI 创建规则主要依赖 Agent 按 Skill 操作。核心没有“每条错误自动合成并启用规则”的生产器。 |
| 常读 A 后查 B，下次推荐 B | [record_transition](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/_db_query.py#L704)、[suggested transitions](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/_db_query.py#L631) | 有确定的共读权重更新与推荐消费。它学习阅读习惯，不能证明知识依赖、执行先后或事实正确。 |
| 电路能独立执行任意长期工作流 | [on_fire 消费](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/harness/core.py#L269)、[session reset](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/evaluator.py#L409) | 当前该运行链落实 notify 和工具门禁；长期事实可 permanent 保存，CHAIN 进度随 session reset 清空。不能把它等同持久任务调度与恢复引擎。 |

上述工程机制在限定版本源码中可验证；关于“减少重犯、提高交付质量、节约成本”的效果，证据仍不足，不作收益承诺。

## 两种图怎样工作

**知识访问图。** `when_to_read` 用于意图匹配，语义索引覆盖这段短文字；关键词搜索覆盖 name/alias/when_to_read/content。此版本关键词已按空白分词，要求各词在概念中出现；不能把旧 issue 的整串 LIKE 问题当作当前现状。

CLI 读取概念后记录共读转移。回看同 session 最近 3 次不同读取，相关系数为 1、0.5、0.25；间隔超过 30 分钟断链。来源出边衰减为 `0.95^relevance`，小于 0.05 剪枝，目的边增加 `0.8 * relevance / 目的数量`。同批读取内部不推导顺序。下一次 read 返回最多 8 个高权重推荐，并可附标签/语义相似提示。这是带衰减的行为启发式，适合导航候选，不是知识正确率学习。

**执行条件图。** plain 节点保存资料；sensor 表示事件或事实；logic 组合输入；guard 将派生状态绑定到工具规则。AND/OR 描述组合，CHAIN 表达顺序，inhibition 可否决条件。`compile --target` 在 savepoint 内求值再回滚，返回缺失前置、抑制源和诊断树，值得借鉴为“为什么触发/为什么不放行”的解释入口，见 [compile 实现](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/_db_compile.py#L44)。

## 边界与取舍

1. Jev 是外部判别模型，工具事件只带当前文本和工具名，消息事件只补对方上一条末尾 1500 字符，不能据此保证完整任务理解。
2. Jev 调用异常时，代码退为按正则点火所有待判 sensor，见 [异常分支](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/harness/core.py#L241)。风险检测型输入被点亮可能更谨慎；“用户已经同意”型输入被点亮却可能促进放行。不能概括成安全拒绝；这是一种配置相关风险，本次没有构建实际攻击演练。
3. `VALID_ON_FIRE_ACTION_TYPES` 保留 notify/set_focus/add_todo，但所审 core 消费器只执行 notify 分支。schema 接受动作名不表示运行端执行了该动作。
4. Tag 插件能在写入时 reject/info，并提供批量审计；[沙盒声明](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/tag_sandbox.py#L1) 明确只防可信作者误用。不能将 Agent 可编辑规则当成对 Agent 不可绕过的权限边界。
5. [snapshot 实现](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/_db_snapshots.py#L18) 主要保存 content / when_to_read 的基线与新建标记，不宜推断任意电路编辑都具备完整事务版本回滚。
6. [hook_hits](https://github.com/Dataojitori/horon/blob/da0d51f4fa8619e7ef2e191854f168fdad44e822/backend/hook_hits.py#L1) 命中计数与静默告警能帮助维护，缺少已标注的应触发/不应触发样本就不能计算误报、漏报或净收益。

## 社区与实验边界

读取了截至核验时公开 issues 第一页（包含已关闭项）和 releases/tags。没有在仓库树中识别到命名为 test/benchmark 的可执行测试或数据集，本次也未复现实验；这不等于证明作者从未测试。

[Issue #7](https://github.com/Dataojitori/horon/issues/7) 提供过检索与宿主参数匹配的实际反馈，但样本是该用户的特定环境、旧版本，未重放；其中多词搜索部分已与当前源码不同。[Issue #9](https://github.com/Dataojitori/horon/issues/9) 请求用量和 LongMemEval 结果，只能作为用户需求信号，不能当作性能测量。

本次没有 paper / checkpoint / dataset claim 需要复现；模型调用配置、原始成功/失败输出、per-run 稳定性与端到端成本均为未验证。Jev、向量和候选整理有额外调用成本；不能只看注入文字变短就推导总 token 或延迟下降。

## 对当前决定的建议

采用 `来源与适用范围 → when_to_read → 触发后读取依据 → 有界处理 → 验证结果` 的组织方法。保留给人和 AI 都能读的事实文档，模型侧用小预览、结构化状态和准确原文入口；稳定重复步骤继续落在已有 Skill/工具中。只对已经证明需要、且能在执行前可靠检查的确定性契约增加门控。

本报告没有安装 Horon、复制其实现或修改 Clowder 的运行配置。源码按固定 SHA 只读核验；执行型记忆的收益和跨 CLI 覆盖需单独通过对照演练判断。

交付复核：非作者完成两份报告及任务归属定义的独立只读审查，无阻塞 P1/P2。相关协作模板双路径 12/12、既有回归语料 9 组通过；Skill manifest、引用与第一方执行面检查通过。这些是本地项目既有行为与模板的验证，不是 Horon 实际执行、收益或新方案已实现的证明。此前全仓 `pnpm check` 的 Codex 协议 census 错误仍见 [协作验证记录](../../docs/design/agent-collaboration-boundaries.md)，本轮未将其记作通过。
