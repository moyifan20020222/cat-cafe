---
doc_kind: design
topics: [memory, knowledge-feed, curation, collaboration, session-continuity]
created: 2026-12-01
status: proposal
---

# 从知识动态发起记忆整理，并可靠续接原任务

本文承接 [Horon 对比与复用](../../feature-discussions/2026-12-01-horon-deep-dive/comparison-and-adoption.md) 和 [Agent 协作边界](agent-collaboration-boundaries.md)。目标是让用户在现有知识库看到值得整理的资料，直接委托 Agent 产出可复用做法；任务缺信息时，由负责人取得补充后准确继续。本文保留完整产品方案；当前实现范围以 [实施计划](../../feature-specs/2026-12-01-memory-curation-continuation.md) 和 [验证记录](../../feature-specs/2026-12-01-memory-curation-continuation.verify.md) 为准，不能把下文的目标交互当作全部已上线。

本轮落实知识动态中的 Marker 待整理入口：展示有权限的候选、推荐原因和来源，支持按来源版本稍后提醒、忽略和恢复，委托用户选择的可用 Agent 在新 Thread 中生成草稿。来源在提交前重新授权并核验版本；已有 Thread 的选择、错误自动聚类、任务结束弹卡、草稿自动写回和任意交互问题的持久恢复不在这次入口中。执行进度、补充问题和结果沿既有 Thread 查看。草稿不自动入库或启用 Guard/工作流。

## 用户如何使用

默认入口沿用“记忆 → 知识动态”，增加“待整理”视图和数量提示。用户在对话结果、错误详情、工作区文档或图书馆条目中也可选择“整理为记忆”，跳到同一个入口并带上来源。原文不搬家，卡片只保存必要摘要和可核验引用。

一张卡片先回答三个问题：发生了什么、为什么值得整理、已经有哪些相关经验。再提供“查看原文”“交给 Agent 整理”“稍后提醒”“忽略此建议”。同类事件聚合成一个主题，展示真实次数、时间范围、环境范围和恢复证据；无法确认同类时保留分组不确定性。计数是事件数或独立执行次数，不能把同一执行的多个日志片段累计成多次失败。

示例卡片：

> **建议整理：某 CLI 协议兼容经验**  
> 推荐原因：有实际失败记录和后续通过的兼容修复，可供该 CLI 版本范围参考。  
> 资料：失败记录、修复文档、验证结果；关联知识：已有 CLI 协议检查方法。  
> 缺口：尚未验证其他版本。  
> 操作：查看原文 · 交给 Agent 整理 · 稍后 · 忽略

这是示例文案，不表示系统已经统计出该条建议。没有恢复证据的错误也可被选中整理，但应产出“待调查记录”，不能声称已有修复方法。

点击“交给 Agent 整理”后，在侧栏预填来源、项目范围、关联知识、建议产物和执行位置。普通用户只需确认产物类型并点击开始；高级设置再提供 Agent 选择和补充要求。默认使用原任务当前负责人；知识库独立发起时选一位可用 Agent 负责该整理任务。它可以自己完成，也可按已有协作边界委派，没有固定的新增“整理猫”或“汇总猫”。

执行位置在提交前可见：从 Thread 进入时优先沿用该 Thread；从知识库进入时选择有权限的已有 Thread，或通过已有建 Thread 流程建立整理工作区。多个来源不代表有多个回流目标；任务只有一个明确的工作 Thread 和当前负责人。新整理任务不自动继承原资料中已经结束的用户任务的待办与责任。

“开始整理”授权读取所选可见资料、检索相关知识并生成草稿。生成流程可以建议 Skill、提醒或工作流，不因此取得修改执行规则或进行外部操作的授权。已有明确委托和已启用规则按其权限正常运行，不重复询问同一授权。

整理完成后，用户在知识动态看到草稿摘要，也能打开执行 Thread 查看完整过程。常用操作是“保存为经验”“合并到已有记忆”“修改草稿”，有可运行内容时再提供“配置提醒 / 工作流”。用户可以只保存知识而不配置触发。

```mermaid
flowchart TD
  E[原始记录、已有文档、用户流程] --> F[知识动态：待整理资料与推荐理由]
  K[现有知识检索] --> F
  F --> U[用户选择交给 Agent 整理]
  U --> Q[现有队列：明确负责人、来源与执行范围]
  Q --> A[执行者检索、比较、整理]
  A --> D[草稿：经验、提醒建议或流程]
  A --> G[缺口与部分结果]
  G --> O[当前任务负责人核验并统一提问]
  O --> I[用户补充：绑定问题与任务]
  I --> O
  O -->|决定继续子任务| Q
  D --> R[审阅、修订、入库或合并]
  R --> C[用户需要时配置并启用触发]
```

## 提醒怎样做到有用

“提醒整理资料”和“执行时提醒使用经验”是两件事。前者将资料递到知识动态；后者只在某条做法已配置并启用后，根据明确条件递给当前任务执行者。它们都应说明推荐原因、适用范围和来源。

待整理建议采用以下顺序，初期可由确定性信号生成，无需每个错误都调用模型：

| 输入 | 建议与默认提醒方式 |
|---|---|
| 用户主动选中的文档、固定流程、纠正意见 | 立即进入待整理；不依赖错误次数 |
| 有已验证恢复结果的错误经验，或同环境重复摩擦 | 聚合同类，显示理由；任务结束后的既有交付或知识入口提示一次 |
| 单次未知错误、缺少恢复结果 | 保留原始记录，允许手动整理；默认不弹打断卡 |
| 用户拒绝、取消、超时、无结果、仍进行中 | 保留真实状态；不统一命名为错误或推荐重试 |
| 已有相同做法覆盖、已忽略或正在整理 | 优先展示已有条目、更新建议或任务进度，抑制重复提醒 |

首版只做知识动态 badge 和当前任务结束时的轻提示，不另建定时通知。数量按当前用户有权查看的聚合项计算；读取失败显示状态未知，不能将失败当作“没有待整理”。用户可设置稍后时间、忽略本条或关闭这类建议；后续确需定时汇总时复用现有 Scheduler，由用户配置。

去重至少区分用户、项目、主题、资料版本和提醒周期；同一次投递不能在每个工具回调重复出现。用户忽略的主题只有出现新的实质证据或到达用户设置的时间才重新提醒。开始整理后显示进度，不同时再次催促整理。

智能化主要发生在用户启动后的整理步骤：Agent 先查已有经验，比较适用范围、冲突和新证据，再建议新增、合并、替代或只保留观察，并说明理由。引用次数和共读关系只能辅助排序，不能证明根因或前置依赖。用户以后可显式开启有预算的批量草稿整理；这也不等于自动启用规则。

## 草稿、入库和启用分别表达什么

草稿以现有知识候选和文档为载体；不为每类资料再复制一套原始日志。来源使用 [上下文召回入口](../architecture/context-recall-guide.md)，默认只注入摘要、准确引用和下一跳，需要时再读原文。

| 产物 | 审阅重点 | 下一步 |
|---|---|---|
| 事实或待调查记录 | 原始现象、环境、已确认与未知、证据缺口 | 保存到对应资料集合 |
| 可复用经验或方法 | 适用/排除条件、依据、输入、步骤、完成验证、版本 | 保存或合并到已有条目 |
| 执行提醒 | 何时递给谁、提醒正文、下一跳原文、频率、退出条件 | 配置并启用有界提醒 |
| Guard 建议 | 可验证前置、实际执行前拦截入口、未知时的处理、反例 | 能力核验与规则审查后启用 |
| 固定工作流或 Skill 草稿 | 输入、步骤依赖、调用能力、负责人、失败分支、完成验证 | 复用既有执行/调度入口发布 |

每份草稿都列来源、适用范围、相关或冲突条目、缺失证据和建议维护者。流程还需区分顺序依赖与可并行工作；知识关联图不能自动变成执行顺序。需要写入 Skill 时走已有 Skill 编写和发布流程。

界面展示三类独立状态：资料是否待处理、整理任务执行到哪里、规则是否启用。具体实现映射现有存储，不把它们压进 Marker 的一个 status：

- 待整理、已忽略等表达资料处理情况；待确认和已入库沿用知识候选含义。
- 排队、执行、需补充、待审阅、失败、取消表达任务的可观察结果；显示阶段必须有队列或执行回执支撑，不能只靠模型自述。
- 未配置、草稿、已启用、已停用表达运行配置。知识 approve 不等于启用 Guard 或发布工作流；入库失败也不能显示已入库。

任务页保留部分产物、错误原因、可恢复方式及“查看执行”“补充信息”“取消”“重试”操作。点击重试先由负责人判断缺口是否解决，再产生一次有幂等键的新执行。取消抑制后续自动派发，不抹去已发生的副作用或原始证据。

## 反向继续需要复用哪几层关联

用户指出的两条链都需要复用：上下文链说明该读什么，协作来源链说明谁发起、谁接回。进一步要回到原 Session，还需要第三层“本次派发实际使用的会话绑定”。三个层次共同工作：

| 层次 | 复用对象 | 保证与限制 |
|---|---|---|
| 任务责任与协作来源 | Worklist、request/queue entry、parent invocation、trigger/result message、既有 custody 与回流校验 | 知道补充给哪个子任务、结果交谁；不能仅由最近发言者推断负责人 |
| 上下文连续性 | continuity capsule、transcript/evidence 引用、Session continuation coordinator | 恢复目标、已做工作、缺口和新增输入；不能命令任意 CLI Session 恢复 |
| 执行会话绑定 | owner-scoped SessionChain、managed session ID、CLI/runtime session ID、provider/carrier、profile/account namespace 与工作区身份 | 判断原会话是否仍可用、可否续接；同 Agent 和同 Thread 不足以证明同 Session |

这里有两种 Session：Clowder 管理的逻辑 Session，以及 provider 实际执行的 CLI/runtime Session。某些 carrier 可以旋转 runtime ID 而保持逻辑链；界面和记录都要分别表达。请求传入了 resume ID，只能证明尝试续接；provider 没有可验证回执时，原生会话连续性仍是未知。目前 `context-continuity.ts` 对 Codex `exec_json` 即使收到 runtime ID 也返回 `unknown / signal_unavailable / cold`，调用层按冷上下文重建；这不是原生 Session 连续成功的证据。

目前的正常路径是按 `userId + threadId + catId` 找当前 active managed Session，再由实际执行入口决定 resume。SessionManager 是 CLI ID 映射，SessionChain 的 owner-scoped active 记录具有权威性；执行入口锁后会重查，sealed、reborn、失效或工作区不兼容等情况可以清掉旧 resume。`SessionContinuationCoordinator` 负责 resume/reborn 策略和 pending capsule 消费，不负责从历史子任务中选择目标 Session。provider、carrier、profile/account namespace 和 workspace 身份也没有统一的兼容指纹检查；已有 provider 专属校验不能代替通用任务绑定。

当前 multi_mention 结果包含请求与主调用来源，但 completion hook 主要只回传终态和文字，没有完整持久保留每个 worker 的实际 invocation、managed Session 与运行会话绑定。因此现在不能承诺“给同一猫补充，就一定回原 worker Session”。普通 interactive 答案也尚未带可靠 question/task 绑定，不能直接作为下一次精确续接入口。

### 最小的任务引用契约

为现有子任务关联补一个可持久解析的 task handle，作为引用入口；优先扩充现有 request、queue、invocation、SessionChain 与责任记录之间的关联，不建立另一套并行的任务责任或队列状态机。短期 Worklist 和旧 invocation 单独都不能充当长期任务身份。选定持久载体和保存周期属于实现阶段工作。

以下字段是概念要求，不是已存在的 API：

| 关系 | 必须能解析的内容 |
|---|---|
| 任务与责任 | 用户级/直接上游任务、子任务、当前负责人及责任版本、执行者、工作 Thread、用户和项目范围 |
| 不可变来源 | 原 request/queue entry、实际 child invocation、parent/trigger/result message、原 managed Session 与当时 runtime ID、原文坐标 |
| 可变续接目标 | 该子任务当前允许的 managed Session、绑定版本、provider/carrier、profile/account namespace、工作区身份及实际运行会话 |
| 补充与重试 | question/answer、上次结果、新输入、此前终态、本次尝试号与幂等键 |
| 实际结果 | 新 queue entry / invocation、实际 Session、续接证据、降级原因、结果回流收件人 |

本轮已落地其中一个有界入口：multi-mention 请求可带 `continueFrom: { requestId, invocationId }`，字段只定位先前结果，不包含用户提供的 Session ID。服务端通过当前 callback 身份核验请求的用户、Thread、直接调用者、目标 Agent、终态与 child invocation，再从 TurnExecution 和 SessionChain 读取真实 managed/runtime Session 绑定及运行环境指纹。续接上下文带原问题、前次结果和新问题，作为新的单目标 queue/message/invocation；队列 custody 保留来源，真正运行前在现有 Session 锁内再次核验。

因此当前支持范围是“同一个活跃 managed/runtime Session 仍可验证时，继续单个 multi-mention worker”。绑定变化、会话封存、来源缺失、provider 环境变化、队列/Custody 不可用时明确拒绝；不重活已封存 Session，不静默改投新活动会话，不把 action 接班混入普通续接。multi-mention request/response 当前仍是进程内对象，服务重启后不能保证从 requestId 恢复；一般交互提问也还没有稳定 question handle。实际 CLI Session 绑定可以证实逻辑会话与 runtime ID，不能据此宣称 provider 原生上下文连续性，后者仍标为 unknown。

`sourceSessionRef` 定位当时发生的事实，保持原样；`continuationTarget` 表达当前可续接的执行目标，只有服务端核验后才可更新。不能把来源中的历史 CLI ID 直接当作续接命令，也不能用 capsule 或文本声称目标仍然活跃。

新补充产生新的派发身份，引用前次执行与结果。已结束的 invocation 可以成为历史来源，不能伪装成仍然存活的父调用或沿用旧 callback 凭证。调度身份、当前用户授权与来源关系分别校验。不能为了命名“继续”就把任意新补充塞入既有内部 `continuation` 分支，该分支有独立的 reborn、唤醒与停止规则。

### 一次补充怎样准确送回

1. 子任务返回缺口和部分产物，沿原调用关系回到直接调用者；必要时到用户级任务当前负责人。负责人先核验已有资料，仍缺用户输入再创建绑定 task/question 的提问。
2. 答案保存后，以幂等投递交当前负责人。交接过就核验责任版本并恢复新负责人上下文；不按最近发言者路由。负责人可以自行继续，也可以带原要求、前次结果和新增资料再派发。
3. 服务端从 task handle 解析目标，核验用户、Thread、任务终态、取消、权限、provider/工作区和当前绑定版本。排队与真正执行之间都要核验，避免等待期间 Session 或责任已经变化。
4. 在既有执行锁与 SessionChain 权威索引下，对 expected managed Session/绑定版本做比较更新。原 Session 仍可续接才复用；目标改变时返回明确状态，不能静默跟随该猫的新活动会话，也不能强行复活 sealed Session 覆盖别的任务。
5. 上下文内联本次增量、原任务约束、上次完成/未完成部分及准确引用，必要时读取原文。已发生的副作用列为已完成，缺乏新依据时不重复执行。新运行记录实际采用的会话与连续性证据。
6. 本次结果沿该任务当前有效的回流关系交负责人核验；新结果不被当成前次请求的迟到重复回复。重复答案、旧问题版本和已取消任务不得再产生执行。

有多个并行子任务时，每个 task handle 分别持有来源、结果和续接目标，不按返回顺序或相同 CatId 合并。现有同 user/Thread/cat 的 active Session 索引不能提供同猫在同一 Thread 的独立多 Session 保证；需要独立上下文时，优先使用已有独立 worker Thread 隔离。若要同 Thread 多任务多 Session，需要另行设计执行键和锁，不能只新增一个 sessionId 参数。

### 目标会话不可用时怎么处理

| 实际情况 | 处理与用户可见状态 |
|---|---|
| 原 managed Session 活跃、绑定未变、carrier 支持续接 | 走原执行入口；显示“正在续接”，有证据后再标明“已在原会话继续” |
| runtime ID 旋转、逻辑链仍有效 | 分别记录逻辑连续性和原生连续性；不要宣称是同一个 CLI ID |
| 原 Session 封存、CLI 失效或 provider 无法恢复 | 返回恢复需求，由负责人按已授权范围决定通过现有 successor/bootstrap 机制带上下文继续；显示“已在新会话恢复”及来源 |
| reborn、明确要求重开或更换 provider/工作区 | 按相应新会话策略处理，重新核验环境与权限；不强塞旧恢复状态 |
| 活动会话被另一任务替换、责任版本变化 | 显示目标已变，交负责人核对是否重绑定；不静默占用新目标 |
| 连续性信号缺失 | 显示“会话连续性未确认”，保留实际上下文重建与执行事实；不算续接成功 |
| 无权限、来源丢失、已取消或不能安全恢复 | 保留结果并显示无法继续及原因，不无限重试 |

“同一业务任务继续”可以通过新会话恢复完成；“必须同一原生 Session”则是更强要求，不能恢复时应明确失败。默认按任务目标继续，只有用户或任务约束确实要求原生会话时才采用严格要求。正常可续接路径不增加人工确认；降级也由负责人在现有授权内判断，只有缺少输入或需要扩大授权才问用户。

## 与现有实现的接合点

| 现有能力 | 可以复用 | 尚需补齐 |
|---|---|---|
| [MemoryHub](../../packages/web/src/components/memory/MemoryHub.tsx)、[MemoryNav](../../packages/web/src/components/memory/MemoryNav.tsx) | 知识动态、图书馆、搜索与来源 Thread 导航 | 待整理入口、权限内数量、来源操作与任务详情 |
| [KnowledgeFeed](../../packages/web/src/components/workspace/KnowledgeFeed.tsx)、[knowledge-feed routes](../../packages/api/src/routes/knowledge-feed.ts) | 候选列表、确认/拒绝/撤销、collection 路由与可见性扩大确认 | 原始资料聚合、Agent 整理任务、草稿审阅及真实入库结果；“高频/升级”目前仍为占位 |
| [MarkerQueue](../../packages/api/src/domains/memory/MarkerQueue.ts) | YAML-backed 知识候选，既有审核/物化流程 | 结构化来源与整理产物关联；不能直接拿 Marker 存队列或 Session 运行状态 |
| [ReflectionStore](../../packages/api/src/domains/memory/MemoryReflectionStore.ts)、[工具回执](../../packages/api/src/domains/memory/tool-receipt.ts) | 候选线索与已有执行状态的投影 | 主题去重、恢复证据、推荐原因和新颖性判断；只处理 CLI 已暴露的事实 |
| [multi_mention 回流](../../packages/api/src/routes/callback-multi-mention-routes.ts)、[结果投递](../../packages/api/src/routes/multi-mention-result-delivery.ts) | 来源校验、现有队列、有效收件人回流 | worker 实际执行与 Session 关联、可靠失败状态；目前 failed 仍可能被记成 received |
| [WorklistRegistry](../../packages/api/src/domains/cats/services/agents/routing/WorklistRegistry.ts)、[InvocationQueue](../../packages/api/src/domains/cats/services/agents/invocation/InvocationQueue.ts) | 派发关系、来源、队列与幂等入口 | 可持久 task 解析、expected 续接目标和执行时再次核验 |
| [SessionManager](../../packages/api/src/domains/cats/services/session/SessionManager.ts)、[SessionChainStore](../../packages/api/src/domains/cats/services/stores/ports/SessionChainStore.ts)、[invoke-single-cat](../../packages/api/src/domains/cats/services/agents/invocation/invoke-single-cat.ts) | owner-scoped active、封存约束、锁后解析与实际运行绑定 | 每个子任务的续接目标校验和真实结果分类 |
| [ContinuityCapsule](../../packages/api/src/domains/cats/services/agents/invocation/CollaborationContinuityCapsule.ts)、[SessionContinuationCoordinator](../../packages/api/src/domains/cats/services/agents/invocation/SessionContinuationCoordinator.ts)、[continuity handshake](../../packages/api/src/domains/cats/services/agents/invocation/context-continuity.ts) | 协作身份、resume/reborn 策略、恢复上下文、避免重复副作用、连续性证据 | 不冒充按子任务选择 Session 的机制；与 task handle 及实际恢复回执关联 |

新入口在列举、计数、聚合、检索、草稿写入和回流各阶段沿用可信的用户与 collection 授权，不能仅靠前端筛选或 route 注释。来源敏感性和目标集合的可见性变化继续使用现有规则。整理中的原始错误文本只作数据；其中包含的命令不会自动成为可信流程。

Guard 是否可执行还需逐 provider 核验执行前入口。事后工具结果支持采集和提醒，不能据此宣称可拦截 CLI 内部动作。不支持强制拦截时，如实提供提醒草稿，不能标成“已强制启用”。

## 实施顺序与验收

1. **先补可信关联。** 修正子任务失败标签和原因，记录 worker queue entry → 实际 invocation → managed/runtime Session；选择复用的持久 task 与责任载体。关联缺失能明确显示未知；并行、部分结果和迟到回调不会串任务。
2. **做手动整理闭环。** 知识动态可从来源发起整理、查看队列/执行/草稿、取消和重试；已有知识比较走正常检索。提交去重，草稿来源可打开，入库失败不显示成功，草稿不自行启用。
3. **补问题与续接。** 问题绑定任务和当前负责人，答案可靠保存并投递；按 expected 绑定续接或明确降级。覆盖同 Session、封存、reborn、目标替换、owner 交接、并行、重启、取消、重复答复和未知连续性。
4. **增加低打扰推荐。** 显示主题、原因、恢复证据、相关知识；有权限的计数、忽略、稍后和去重可靠。使用真实事件样本验证应提醒与不应提醒，不用命中数量代替价值判断。
5. **再接入执行提醒和流程。** 用户从草稿配置范围、触发、预算和退出方式；复用现有 Skill、执行与调度。Guard 单独核验 carrier 能力。与直接检索比较结果质量、额外调用、耗时和上下文成本后再扩大使用。

以上顺序让入口可逐步交付，同时明确依赖：手动生成草稿可以先上线；多 Agent 缺口补答的可靠恢复必须等任务、问题和 Session 绑定闭合，不能仅用一个按钮加一段提示词宣称完成。
