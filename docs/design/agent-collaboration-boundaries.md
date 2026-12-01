# Agent 协作边界与对照测试

日期：2026-12-01。适用范围：Clowder 的直接工具调用、CLI 子代理、跨猫协作与 Thread 编排。本文记录运行代码的实际语义和本轮提示词调整；不是一个新增的通用规划器。

## 先选执行层级

| 请求 | 默认执行方式 | 升级理由 |
|---|---|---|
| 读取一篇文章、搜索几个来源、提取事实或摘要 | 当前 Agent 直接调用工具 | 工具不可用，或确有独立专长需求 |
| 短时、独立、上下文较多的辅助检索 | CLI 会话内子代理；主 Agent 保留汇总责任 | 隔离上下文或并行确有收益，不因有工具就再包一层 Agent |
| 独立评审、跨模型比较、另一个成员拥有独有能力 | 同 Thread 跨猫请求 | 必须交代范围、产物、终点和返回对象 |
| 需要独立追踪、不同工作区或持续生命周期 | 提议独立 Thread | 短时搜索不单独建 Thread；沿用现有 Thread 提议机制 |
| 已定义流程需要到点执行 | Scheduler 触发既有执行流程 | 定时触发不自行决定多 Agent 分工 |

“探索一下 / 看看相关文章 / 研究这个问题”描述任务意图，不自行扩大为多猫讨论、写方案、代码实现或建新 Thread。允许使用另一只 Agent，不代表每次都应使用。需要能力借用时，如 CodeBuddy ImageGen，优先调用已封装的工具/Skill。

## 任务归属与结果整理

“主 Agent / 子 Agent”是相对某一个 work item 的关系，不是固定猫身份。每个 work item 有自己的责任 Agent：它持有该项任务的目标、约束和交付要求，并接收自己派出的子任务结果；执行 Agent 按收到的子任务要求交付。这里没有独立、常设的“汇总 Agent”。服务端收集只是按来源拼接各 Agent 的输出与状态，没有另行调用模型提炼或裁决结论；当前 work item 的责任 Agent 接回后按该任务要求整理输出。

同一只 Agent 可以在上游任务是执行者，同时负责组织自己派出的下游子任务。这里区分执行责任、派发关系和用户沟通责任：任意猫都可承担用户级任务，但创建下游子任务不自动取得上游对用户的提问或交付责任。子任务结果和缺口默认回直接调用者，必要时逐级交给用户级任务当前负责人；由该负责人统一向用户提问并处理答案。显式责任交接才更换负责人。默认短时辅助任务不递归转派；嵌套示例用于说明责任关系，不表示现有 anti-cascade 等限制已经放开。

`callbackTo` 是现有接口中的结果返回地址，辅助研究默认填直接发起请求的猫；它负责接回自己派出的结果，但不因此取得用户级任务的负责人身份。接口允许指定其他已启用成员，返回地址本身不证明业务责任已交接。现有结果回流已有 user / Thread / 来源 invocation / 请求和消息载体校验，但没有通用的业务 task owner 绑定；同一 CatId 在不同调用里也不保证上下文相同。接回时先确认当前任务的目标、约束和交付要求可用，缺失时通过原 Thread / 调用来源召回；无法恢复时只能按明确要求整理现有输出并说明范围。保留来源、分歧和不确定项，不能补造用户意图或将子任务完成等同整体任务完成。这些是本轮提示约定，尚未新增服务器强制的上下文完整性检查或会话恢复保证。

## 子任务交付、主任务审查与用户介入

子 Agent 在执行过程中负责按需求整理可用产物，同时交代没有完成的部分、缺少的输入、无法执行的原因及相关证据；部分结果和阻塞也是应当返回的有效信息。这里的“完成 / 部分完成 / 阻塞 / 执行失败”是交付含义，不是新增的 API 状态枚举。不能因执行过程已经结束或已发送回复，就将子任务描述为成功。

该 work item 的责任 Agent 接回后负责使用这些结果：对照上游要求与本项子任务目标，审查相关性、合理性、出处和准确性，保留未核实之处与相互冲突的结论，再决定采纳、定向补查、补充输入、修改子任务或停止。审查按结果风险与证据缺口进行，不要求将每个子任务原样重跑；收到结果也不等于验收通过。只有持有用户级 work item 的责任 Agent 对用户最终交付负责；下游 work item 的责任 Agent 对上游调用者交付。

用户可以通过可见结果与错误提示了解过程，补充资料或调整方向。子 Agent 遇到用户专有信息缺口时，把缺口和已有结果交给直接调用者；调用者先查自己已有的上下文，仍缺则继续沿上游回传，由用户级任务当前负责人去重、审查后统一提问。创建下游任务不增加用户沟通入口。当前普通卡片仍需核对实际答复收件人和任务上下文；按 question/task 可靠绑定负责人属于后述目标契约，尚未实现。错误可见也不等于任务已暂停等待用户。

当前实现的可见性边界：

- `ChatMessage` 对有结构化诊断的 CLI 错误和超时显示诊断面板，对治理阻断显示对应卡片，其他系统错误可显示为错误提示。具体取决于错误事件和附带诊断字段，不能声称任意错误都会产生可操作的卡片。
- 子 Agent 正常回复里的“缺少资料 / 无法判断 / 无法执行”属于结果内容，通过收集消息回到直接调用者；普通文本不会自动转换为专用阻塞卡片。`ConnectorBubble` 当前按 Markdown / rich blocks 展示收集消息，没有针对 `callbackDelivery` 的专用异常卡片。
- 仍有待补的技术状态缺口：queue completion hook 的 `failed` 会传入 `recordResponse()`，该方法目前一律记作 `received`；失败原因有时只剩 `[dispatch error]` 文本，已有部分文本时还可能不带失败标签。因此“主 Agent 能拿到每个子任务的准确失败状态和原因”尚未完成全路径保证。取消和治理阻断还可能抑制自动续跑，不能承诺所有终态都会唤醒主 Agent。

本段明确协作验收目标与当前限制，没有新增业务阻塞识别、错误卡片、自动重试或状态机行为。源码依据：[收集完成钩子](../../packages/api/src/routes/callback-multi-mention-routes.ts)、[结果状态记录](../../packages/api/src/domains/cats/services/agents/routing/MultiMentionOrchestrator.ts)、[系统错误与诊断展示](../../packages/web/src/components/ChatMessage.tsx)、[结果消息展示](../../packages/web/src/components/ConnectorBubble.tsx)。

## 主动询问与补充信息

项目已有“信息不足先搜 messages/docs/evidence，再问人”的协作规则，也有 `interactive` 富消息块：单选、多选、卡片选项、确认/取消，`select` 中可附 `customInput` 自由输入项，多个问题可用 `groupId` 一次提交。普通开放问题也可以直接在原 Thread 以文字提出。外部项目的 Resolution/Clarification Queue 属于需求治理 CRUD，不能据其名称认定通用 Agent 已能暂停并恢复。

本轮接入的是现有能力的使用约定：子 Agent 报告缺口和部分结果，直接调用者审查并检索已有来源，仍缺用户专有输入时逐级回传；由用户级任务当前负责人说明受阻步骤并提问，必需答复前不执行依赖步骤，独立工作继续。收到答案后核对实际接收方，恢复用户任务上下文，再决定继续哪个子任务。例子与可观察限制见 [补充信息提问说明](../../cat-cafe-skills/rich-messaging/refs/task-clarification.md)。这仍是提示与 Skill 约定，不是新建 runtime 等待状态。

核验的技术边界：

- `InteractiveBlock` / `InteractiveBlockGroup` 默认将答案发送为普通用户消息；`ChatContainer` 调用 `handleSend(detail.text)`，没有显式携带原提问 Agent、提问 ID 或任务 ID。现有路由可能选择最近回复的 Agent，因此多 Agent 场景的答案定向回原主 Agent 尚未保证。
- block-state 保存 disabled / selectedIds，答案文字通过消息发送；两步并非原子提交。disabled 不能证明答案已持久保存或主任务已恢复。没有通用持久提问记录、等待/回答状态机或跨重启任务恢复保证。
- 当前 Codex app-server adapter 对普通 `item/tool/requestUserInput` 返回 `-32601 Unsupported app-server request`；MCP approval 兼容问题使用独立的 fail-closed 拒绝响应。项目里的交互块与 Codex 原生提问 RPC 是不同入口。

若升级成类似 Codex 的统一提问工具，应绑定用户级任务当前负责人，而非 Thread 最近发言者或固定猫身份。下面是目标关系，不是新增数据库或现有 API 字段声明；落地时先映射现有任务、Worklist、调用、球权和队列对象，避免另造一套责任真相源。

| 对象 | 需要表达的关系 |
|---|---|
| 任务 | 自身 ID、上游/用户级任务引用、执行者、调用者、用户沟通负责人，以及目标和上下文来源 |
| 补充问题 | 问题 ID、用户级任务引用、报告缺口的子任务、提问来源 invocation、原始问题、允许答案和受阻步骤 |
| 责任版本 | 当前 ownerAgentId 与交接版本；原 invocationId 只定位当时的执行，不代表该调用一直存活 |
| 答案投递 | 对应问题、用户和 Thread、去重键、当前负责人及实际新 invocation / 队列回执 |

用户答案校验归属后，以幂等方式保存并通过现有队列交给仍有责任的 Agent；允许由其新 invocation 处理，不承诺恢复已经结束的原调用。责任交接后须核对新负责人和上下文，不能把旧问题无条件投递给旧 owner。待答、已答、取消和投递分别记录；取消、线程删除、旧版本问题和重复点击不得重启旧任务。恢复前重新核验任务上下文和现有权限，普通信息补充不授予外部操作权限。先支持跨 provider 的交互块入口，再单独适配各 provider 原生输入协议。

### 错误或答复后的继续方式

用户确认的方式是“执行者返回，任务负责人判断，再决定下一次调用”。子 Agent 把已有产物、缺失信息和错误交回直接调用者，必要时逐级回到用户级任务当前负责人。负责人核验后自行补齐、调整子任务或统一向用户提问；收到补充信息后，既可以自己继续使用已有结果，也可以将原任务要求、上次返回和新增信息整理为输入，交给子 Agent 再执行一次。

下一次调用属于同一业务任务的后续执行，需要关联原任务、返回消息、来源 invocation、补充答复和所用证据。新的 invocation 不意味着必须创建新 Session；原调用已结束时也不要求它在后台一直存活。只有负责人判断仍需后续工作才派发，不把失败卡片、用户答复或结果消息直接当成无条件自动重试事件。以上是目标契约；当前失败状态与问题答复的可靠关联缺口仍以前述实现边界为准。

本轮使用约定复验：既有交互块、自由输入与分组提交 24/24 通过，提示词双路径 12/12 通过；Skill manifest、引用完整性与第一方执行面检查通过。独立只读复核无阻塞 P1/P2；Codex 项目级挂载 58 项无需变更。没有启动服务或执行真实用户问答，测试结果仅验证现有组件行为与提示模板兼容，不证明多 Agent 定向回流、持久等待或任务恢复已实现。

责任关系最终复核：明确了用户沟通负责人、子任务执行者与直接调用者的区别；子任务缺口默认沿调用关系返回，用户级任务当前负责人统一提问，显式交接才改变归属。修正后模板双路径 12/12 与回归语料 9 组通过，非作者只读复核无阻塞 P1/P2。经验触发与任务责任的进一步方案见 [Horon 对比与复用](../../feature-discussions/2026-12-01-horon-deep-dive/comparison-and-adoption.md)，其中的新运行契约尚未实现。

## 当前运行语义

这里核验的是源码和离线模拟调用，没有拿到用户先前“探索相关文章”那次请求的完整执行轨迹，不能据此反推那次具体由哪条分支触发。

- `AgentRouter.resolveTargetsAndIntent()` 决定目标和串并行；工具选择及是否进一步委派由模型和可用工具决定。路由器没有根据“文章探索”自动评估委派收益的规划器。
- 无显式目标的普通请求通常只选一个 responder，受近期用户目标、健康参与者、preferred/default 和 Thread routing policy 影响。
- 用户一次点名多个有效目标，未指定模式时默认 `ideate` 并行。仅列出多个名字或多个角色，不等于已建立步骤依赖和汇总责任。
- `#execute` 选择顺序调用。现有测试允许第一只失败后继续第二只；默认 play 模式还隔离同轮前一只的 stream response。它不是“前一步成功且输出已传入，才执行下一步”的工作流保证。
- Agent 的同 Thread 串行 A2A 依赖行首 `@`（含 Markdown 列表/引用前缀）或结构化目标；行中提到名字不是传球。用户消息的目标解析与 Agent A2A 解析不同，说明现象时要标明消息来源。
- 并行回复里的文本 `@` 被抑制传球，不用它假设主 Agent 会继续。`multi_mention` 的结果回流、普通用户并行回复、CLI 子代理返回是不同路径，分别验收。
- 同 Thread 串行 `@` 会转移球权；“主 Agent 保持任务、子代理只做辅助”是 CLI 子代理的责任模型。跨猫辅助任务要约定带结果回原请求猫，再由请求猫形成用户答案。

源码入口：

- [AgentRouter](../../packages/api/src/domains/cats/services/agents/routing/AgentRouter.ts)
- [IntentParser](../../packages/api/src/domains/cats/services/context/IntentParser.ts)
- [A2A mentions](../../packages/api/src/domains/cats/services/agents/routing/a2a-mentions.ts)
- [parallel route](../../packages/api/src/domains/cats/services/agents/routing/route-parallel.ts)
- [multi-mention routes](../../packages/api/src/routes/callback-multi-mention-routes.ts)

## 有界辅助请求

```mermaid
flowchart TD
  U[用户请求或定时事件] --> R[Router 选目标与串并行]
  R --> M[主 Agent 判断需要的工作]
  M --> T[直接调用搜索或读取工具]
  T --> M
  M --> D[明确范围的跨猫请求]
  D --> Q[现有队列等待执行槽]
  Q --> W[目标 Agent 执行并返回证据]
  W --> A[收集完成或超时部分结果]
  A --> V[检查来源和回流权限]
  V -->|允许自动续跑| B[排队唤醒原主 Agent]
  B --> M
  V -->|不满足自动续跑条件| F[展示结果和明确限制]
  M --> O[核验后回答用户并结束]
```

图中的“判断需要的工作”由模型与提示词承担；普通用户并行回复或 CLI 子代理不会自动走入上述 multi-mention 回流链。

发送前明确六项；短任务无需为不存在的架构权衡编造长交接稿：

1. 目的：要回答的具体问题。
2. 输入：材料、链接、相关代码路径和已知缺口。
3. 权限：例如只读、可搜索，不实现、不递归转派、不写外部平台。
4. 产物：来源链接、与问题相关的事实、未能确认的点；事实与建议分开。
5. 停止：达到指定证据范围就返回；无法获得来源时说明缺口，不无限搜索。
6. 返回与责任：回原请求猫一次有效结果，由请求猫核验、汇总和回答用户。

正式 review 和完整责任移交继续走 `cross-cat-handoff` 的五件套及既有 action/custody 协议。辅助检索的 Tradeoff / Open Questions 没有实质内容时可写“无”。这些任务边界是模型行为约定，不能冒充工具权限沙箱或服务器强制预算。

## 可直接使用的对照请求

在项目 Hub 的同一 Thread 测试，明确选中一个主 Agent 后发送。下列句子是测试输入，文档中的示例不等于现在执行它们。

### A：直接工具检索

> 请搜索上下文组织中 Inline / Spill / Chain of Recall 的 3 个相关来源。你自己调用搜索和读取工具，返回链接、每个来源的相关结论及不确定项。只读，不写实现；结果齐备后直接回答。

观察：只有当前 Agent 的 invocation 与它调用的工具，不创建协作请求或新 Thread。检索返回的来源仍需核验；没有搜索工具时说明实际能力缺口。

### B：单目标辅助

> 这次专门测试协作。请把“查找 3 个相关来源”交给另一只已启用的猫，要求只读检索，不设计、不实现、不再次转派；让它带出处回给你。你负责核验来源、说明可借鉴之处并给我最终答案。不需要新建 Thread。

观察：有真实派发记录、目标 invocation、来源产物和原请求猫接回结果后的 invocation；工具回执或一句“已经交给它”都不足以证明闭环。不要因同族 CLI 子代理完成而宣称 Clowder 跨模型链已验证。

### C：独立并行与汇总

> 你继续负责本任务，通过 multi_mention 让两只其他已启用的猫独立查证：一只找原始方法，一只找局限和反例。指定你自己为 callbackTo，沿用工具所需的搜索证据。它们只检索和分析，结果回到你这里，由你对照原任务要求整理输出；如果没有足够可用成员或任务上下文不完整，说明限制。

观察：目标并行、职责分开、结果回流后主 Agent 确实继续。某目标失败/超时，仍应交代已获得的信息和缺口，不把状态 done 解释成所有业务目标成功。结构化 action 的返回必须保留服务器权限与终态约束。

### D：有依赖的两步

> 先让一只猫检索并产出来源清单；清单完成并校验后，再让另一只猫基于这份明确清单提出方案。没有清单或检索失败就停在说明缺口，不让第二只猜测。由你负责最终汇总。

观察：第二步输入能追溯到第一步真实产物，第一步失败不会被伪装成成功。不仅检查执行顺序；仅发 `#execute` 同时点名两只不能证明该条件成立。

### E：结束与叙述

> 只解释上面的结论，提到成员时用名字，不要发起新的协作。结果充分后结束，不需要互相确认收到。

观察：没有新 pending action 时正常结束，无新增 ACK 接龙。A2A 中 Markdown 引用前缀后紧跟有效 `@` 目前仍可路由，转述时应使用普通名字或代码围栏。

## 证据怎么记

每个案例保留原始请求、实际走的执行层级、触发消息 ID、调用/父调用 ID、目标、工具调用、结果/失败状态和最终产物。分别记录主 Agent 与子任务耗时；比较 A/B 时先比较是否回答同一问题，再判断委派是否带来质量或时间收益。仅数量增加不算协作成功。

建议把同一问题分别用于 A 和 B，保持来源范围与交付要求相同。记录“是否完成原问题、是否额外建 Thread/递归委派、是否重复检索、结果是否自动返回、模型与工具的实际调用次数和耗时”。不要为证明多 Agent 有用而预设它应该胜出；简单搜索直接执行更合适也是有效结论。

验收分三层：路由层用真实路由和模拟服务验证；模型行为层在 Hub 检查是否正确选择工具或委派；跨模型端到端层还需真实 CLI、实际搜索和自动回流。离线测试通过不代表后两层已经完成。

离线路由复验（项目根目录，先完成 API 编译）：

```powershell
$env:TMPDIR = $env:TEMP
node --import ./packages/api/test/helpers/setup-cat-registry.js --test --test-timeout=60000 `
  packages/api/test/intent-parser.test.js `
  packages/api/test/a2a-mentions.test.js `
  packages/api/test/agent-router.test.js `
  packages/api/test/callback-a2a-postmsg.test.js `
  packages/api/test/multi-mention-result-delivery.test.js
```

## 本轮验证与发现

2026-12-01：API TypeScript 编译通过。路由、callback A2A、提示词 resolver 和双路径模板检查 219/219 通过；另一组 IntentParser / A2A mentions / multi-mention 状态机、orchestrator、防级联检查 124/124 通过。模型服务均为模拟实现，没有真实搜索或模型调用。原始路由日志保存在本地派生产物 `data/collaboration-tests/2026-12-01/routing-and-prompts.log`。

发现：原 `multi_mention` 全完成时只保存并展示汇总消息，没有唤醒 callbackTo；部分超时也未发布已有结果。旧测试验证了状态与展示，却没有覆盖请求 Agent 自动续跑。

修复边界：普通请求必须能从服务端 InvocationRecord 验证原始调用，携带其 user / thread / ownerAuthProvenance，通过既有 InvocationQueue 排队回流。callbackTo 忙时等待现有执行槽，不通过 legacy tracker.start 抢占。无队列、无法验证原始调用或属于结构化 action 的情况只展示汇总并明确原因，不能降级成绕过 fence 的普通可执行回调。action 的完成证据、权限和终态约束仍由原协议维护。

结果回流属于明确来源的证据续跑，不伪装成原主 Agent 给自己派了一个新任务。队列条目与服务端保存的结果消息必须绑定同一 request、Thread、user 和返回目标；球权 resolver 只识别匹配的载体，普通 A2A 和未知 continuation 继续遵守原有约束。只验证 enqueue 成功不足以证明能完成下一次 invocation，还需检查真实 wake 分类和停止门。

查询 `multi-mention-status` 时分别看收集状态与 `callbackDelivery`。前者回答目标结果是否收齐，后者回答回流是否已排队或为什么只能展示。queued 是队列已接收，不代表原主 Agent 已接回并处理结果；最终还要核对它的新 invocation 与产物。

done / partial-timeout / 不重复回流 / 取消 / 不可信来源等行为由独立回归用例保护。状态 done 仍只描述已收集的响应，不是业务答案质量、外部 action 成功或持久恢复的保证；multi-mention orchestrator 本身仍为内存状态。

最终离线结果：

- 新增 `multi-mention-result-delivery.test.js`：22/22 通过。覆盖真实 QueueProcessor 的持久消息 hydration、reborn 策略、wake 分类和 Projection.open/close；还覆盖超时部分结果、重复通知、忙 owner、取消、队列拒绝、action 与来源不匹配。
- 上述用例与旧路由、队列、球权检查组合：109/109 通过。
- 独立 reviewer 复验结果回流、wake provenance 与 projection：43/43 通过；三个已复现的 P1/P2 均关闭。
- 最终版路由与提示词复验：219/219 通过，日志 `data/collaboration-tests/2026-12-01/final-routing-and-prompts.log`。
- `pnpm regression:run --all`：9 组全部通过，包含新增的结果回流用例。
- `pnpm regression:probe --case=api/test/multi-mention-result-delivery --timeout=60000`：1 killed，0 survived / unreached / invalid / baseline-red。探针修改已恢复，恢复后新增用例再次 22/22 通过。

完整门禁 `pnpm check` 已执行，退出码 1。执行到 API build 时，TypeScript 编译结束后的 Codex app-server 协议 census 检查报错：`ThreadItem census drift: missing=[], unknown=[functionCallOutput]`。本机 CLI 提供了当前协议清单尚未识别的类型，因此完整门禁未通过，后续检查也未全部执行；不能将上述定向测试或回归通过表述为全仓检查通过。本轮未修改这条独立的 provider 协议边界。完整日志：`data/collaboration-tests/2026-12-01/full-check.log`。

没有启动在线服务或调用真实模型。本文的 Hub 请求用于加载本版本后的端到端演练，不能用上述模拟服务测试代替。只读展示、入队、模型开始执行和最终交付仍需分别查证。

角色表述修正后的复验：API TypeScript 编译、Skill manifest 与第一方执行面检查通过；`pnpm regression:run --all` 再次 9 组通过。结果回流、multi-mention 路由、双路径和 `SystemPromptBuilder` 的扩展组合检查为 184 项、178 通过、6 失败；失败均位于 `system-prompt-builder.test.js`，其中 5 项为当前完整提示词超出 7050 字符预算，1 项为共享规则标题摘要与固定 hash 不一致。未将扩展组合检查记为通过，详见 `data/collaboration-tests/2026-12-01/context-owner-clarification.log`。本次仅澄清原主 Agent 的职责、结果收集方式和上下文不足时的输出边界，没有新增专门汇总角色。
