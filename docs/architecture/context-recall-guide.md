---
feature_ids: [F148, F301, F302, F303]
topics: [context, memory, recall, cli, observability]
doc_kind: note
created: 2026-11-24
description: "工作区文档、长期记忆和原始执行记录的统一阅读入口：小摘要、准确坐标、按需续读，并说明 CLI 错误和耗时的可见边界。"
description_source: human
tips_exempt: "Existing read tools gain continuation pointers; this guide documents their contracts without adding a UI capability."
---

# 上下文与原始资料阅读入口

上下文窗口保存当前任务需要的资料。完整文档、长期记忆、聊天与执行记录保留在各自原始位置；召回结果先提供摘要、ID 和可执行的下一跳。这里的“整理”是组织访问路径，索引和摘要都不能替代原文。

目录、优先级和属性适合组织长期保存的知识；Inline & Spill 决定一次调用看多少内容。二者分别解决存储组织和当次阅读的问题，可以共同使用。无需把整个工作区改造成同一种记忆格式。

## 从哪里开始

| 已知线索 | 入口 | 下一步 |
|---|---|---|
| 模糊主题、旧任务 | `cat_cafe_search_evidence` | 按结果的 `drillDown` 或 `read` 回到原文 |
| Feature、ADR、实体等准确锚点 | `cat_cafe_graph_resolve` | 沿有来源的关系展开 |
| 最近发生的事情 | `cat_cafe_list_recent` | 找到目标消息、文档或 Session 后读取 |
| 工作区文件或记忆文件路径 | `cat_cafe_read_file_slice` | 用行号读取相关部分；长文件分段读取 |
| 一条消息 | `cat_cafe_get_message` | `navigation.thread` 读邻近消息；`navigation.reply` 读明确回复对象 |
| 一个 Thread | `cat_cafe_get_thread_context` | 默认返回摘要与完整消息入口；消息的 `navigation.sessions` 查相关猫的 Session |
| 一个 Session | `cat_cafe_list_session_chain` → `cat_cafe_read_session_digest` | 摘要后读 `view="handoff"`，找到具体 invocationId |
| 一次执行或工具错误 | `cat_cafe_read_invocation_detail` | 按事件的 `source` / `expand` 读原始结果，沿 `next` 继续 |

`scope="docs"` 更适合项目结论，`scope="threads"` 查讨论经过，`scope="memory"` 查记忆集合。跨集合检索可使用 `dimension="library"`，仍受原有集合访问规则约束。工作区中未被索引的任意源码应使用 Agent 自带文件搜索，再用文件工具读取。

## 对象、关系与并行执行

这些入口组织成可按需展开的引用图。同一次召回可以选择多个相关对象继续读取；每次实际走过的路径称为一条召回链。读取路径不规定执行顺序，也不意味着对象之间是一对一关系。

Thread 是用户与多 Agent 共享的交互空间；Worker Session 保存某个 Agent 的执行上下文，可以承接多次 invocation。Trigger 表示唤起执行的事件或原因，A2A 消息是其中一种；用户消息、定时器或外部事件也可能触发执行。文章粘贴节未给出完整 Trigger 类型定义，这里采用事件触发的通用语义，不把它限定为 Agent 间通信。

一次触发可以分发给多个 Agent，各自在 Session 中执行；一个 invocation 可以包含多个并行工具调用。结果还可以形成新的协作消息或触发事件。后续任务若等待多个分支，应以实际记录的依赖或接收关系判断汇合，不能仅因时间靠后就认定它依赖所有分支。

```mermaid
flowchart LR
  T[Thread：共享交互空间] -.交互记录.-> E[触发事件]
  E --> A[Agent A 的一次执行]
  E --> B[Agent B 的一次执行]
  SA[Session A] -.承载.-> A
  SB[Session B] -.承载.-> B
  A --> X[工具调用 X]
  A --> Y[工具调用 Y]
  B --> Z[工具调用 Z]
  A --> M[协作消息或结果]
  B --> N[协作消息或结果]
  M -.记录于.-> T
  N -.记录于.-> T
```

图中实线展示触发与执行分支，虚线展示承载或归属。Session、Thread、invocation、工具调用的 ID 各有自己的含义。原始事件的 eventNo 与分页 next 只表达日志位置，不能用来推导工具或 Agent 之间的先后依赖。

当前仓库已经记录部分图关系：`originTriggerMessageId` / `a2aTriggerMessageId` 指向触发消息，`extra.causal.triggerMessageId` 表达输出的触发来源，`parentInvocationId` 表达调用归属，`parallelBatchId` 标识并行批次，`extra.crossPost.sourceThreadId` / `sourceInvocationId` 保存跨线程来源，`toolUseId` 配对工具调用与结果。相同父调用或批次只说明共享分组，不能证明两个执行互相依赖。

本轮导航实现暴露了消息归属、回复对象、Session 列表和事件下钻，并提供截断续读。这些入口可用于并行执行的记录，但尚未把上述全部触发、并行分组、跨线程来源和分支汇合投影为统一的邻接关系返回。消息的 `navigation.sessions` 是候选 Session 列表入口，也不能当作已经定位到该消息所属 Session 的证据。

## 一条实际可走的路径

下面是一条读取示例；可以从图中的任意已知对象开始，按任务需要选择分支。

```text
search_evidence("工具错误", scope="threads", depth="raw")
  → passage.messageId / threadId
get_message(messageId, mode="full")
  → navigation.thread / navigation.reply / navigation.sessions
list_session_chain(threadId, catId)
  → session.id / digest / events
read_session_events(sessionId, view="handoff")
  → invocationId / expand
read_invocation_detail(sessionId, invocationId)
  → eventNo / chunk / source / expand / next
read_session_events(sessionId, cursor=eventNo, limit=1, view="raw", charOffset=...)
```

引用使用真实字段中的 ID。消息中的 `invocationId` 优先取单猫执行 ID；只有父调用 ID 的旧消息不保证能直接定位一次执行。Session 通过现有列表和摘要查证，不根据时间邻近猜测。原始工具输出里的文件、PR 或另一个 Thread 可成为后续线索，但只有结构化来源才能作为确定的关系。

## Inline、Spill 与续读

F148/F301 已经负责当前消息历史的 burst、anchors 和省略范围。省略范围带 `get_thread_context` 的准确消息坐标，context manifest 记录这次执行 inline/spill 的内容。它们与下面的工具返回策略共同工作：

- 消息列表默认保留短预览，需要原文时使用 `drillDown`。邻近消息、回复对象和 Session 入口采用引用，避免整份记录进入窗口。
- Session 事件默认每条预览 300 个字符，一页最多 30 条。`chunk` 是 JSON 编码的原始事件片段；把 `expand.args` 原样传回即可继续读取同一事件。
- `cursor` 是原始 eventNo，`charOffset` 是该事件 JSON 文本的 UTF-16 字符偏移。续读不会切开代理对；不要把它当字节偏移。
- `source` 从同一事件开头读取；`expand` 读取被省略的尾部；`next` 进入下一页。三者目的不同。
- Invocation 默认每页 50 个事件，受输出预算约束；大摘要提供 `charOffset` 续读入口。
- 读取权限仍由原有 API 检查：用户、猫、线程可见性和集合边界不会因引用而绕过。无法访问、已删除或尚未落盘的来源应报告缺口。

长期记忆只把经判断值得保留的事实写入原有治理通道。原始消息、工具返回和临时工作材料可以保持原样，通过这些入口按需读取。新任务不需要预先加载所有记忆，也无需把历史整理成一份不断膨胀的常驻提示词。

## 耗时和错误到底能看到什么

一次 `eval_runs` 记录对应一次猫的执行，期间可能发生多次 LLM 请求和工具调用。`durationMs` 是平台记录的整次执行耗时，含模型、工具和平台开销，不能直接命名为“单次模型 API 延迟”。CLI 暴露时，`usage.providerDurationMs` 保留 CLI 总耗时，`usage.providerApiDurationMs` 保留 CLI 汇总的模型 API 耗时。未暴露的值保持缺失；不要用总耗时减工具耗时推算模型耗时，因为工具可能并行。

Claude 的 `user.message.content[].tool_result` 包含工具结果和 `is_error`；Codex 的 command exit code、MCP `isError` / `Err` / failed status，以及 ACP 的 failed status 可以被平台记录。模型随后自行修复也不会抹掉已暴露的工具失败。工具失败与整次执行失败分别统计，不能相互替代。

CLI 内部处理后从未输出的 HTTP 重试、被合并的中间结果或内部异常无法由平台复原。准确说法是“已暴露事件的观测”，不能承诺完整覆盖供应商内部。没有工具结果也不等于成功：现有回执将其区分为仍待返回或执行结束但结果缺失。

错误正文保留在 canonical transcript，通过 `sessionId + resultEventNo` 精确读取；统计记录只保存状态、大小、耗时和来源坐标。这样可以查看原始错误，同时避免把含敏感内容的完整结果复制到多处。

## 实现和验证入口

- `packages/api/src/routes/callback-anchor-helpers.ts`：消息关系和下一跳纯投影。
- `packages/mcp-server/src/tools/session-chain-tools.ts`、`recall-navigation.ts`：Session 摘要、原始事件和续读。
- `packages/api/src/domains/cats/services/agents/providers/claude-ndjson-parser.ts`、`codex-event-transform.ts`：CLI 已暴露结果归一化。
- `packages/api/src/domains/memory/eval-tool-extract.ts`、`eval-run-usage.ts`：工具配对和耗时语义。
- 回归用例：`cli-tool-observation.test.js`、`recall-navigation.test.js`、`recall-session-route.test.js` 和 MCP `recall-chain.test.js`。

设计输入：用户提供的文章“3.3 上下文组织”节，[原文链接](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)。本实现以用户粘贴的该节为依据。
