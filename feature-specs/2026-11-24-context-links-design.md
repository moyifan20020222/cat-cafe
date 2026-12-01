---
doc_kind: design
created: 2026-11-24
topics: [context, provenance, recall, multi-agent, inline-spill]
description: "复用消息、执行与会话真相源，提供支持正反向、并行分支和原文续读的上下文关系查询。"
status: draft
---

# 上下文引用关系与链式召回技术方案

**Feature:** 待立项；承接 F148/F301 的上下文续读、F302 的执行记录和 F303 的工具回执，本文不创建新的 Feature 编号。
**Goal:** Agent 从一条消息、一次执行或一个工具结果出发，在预算内查到有证据的来源、关联分支和原文读取入口。
**Architecture cell:** identity-session / dispatch / memory；传输和工具注册继续使用 transport / mcp-surface-governance 的现有边界。
**Map delta:** update required（实施时更新以上既有 cell 的读侧组合与索引职责，无需新建顶层 domain）。
**Architecture:** 各模块继续保存自己的原始事实，增加必要的原始关联和反向索引；一个只读查询服务组合这些事实，返回有方向、有来源的邻接关系。Agent 决定沿哪些分支继续读取。
**Tech Stack:** 现有 TypeScript、Fastify、Redis、JSONL、SQLite evidence、MCP/Zod；不新增数据库或外部依赖。
**前端验证:** v1 不新增页面；验收通过 MCP 和 HTTP 夹具演示完成。
**交付状态:** 本轮只编写方案与验证计划，下面的接口、字段、文件与命令均为拟实施内容，不代表已经实现或测试通过。

## 1. 目标与范围

用户希望保留原始信息，通过便捷的入口整合工作区、长期记忆、会话与执行经过。模型能力增强后，平台更需要提供可靠的坐标、来源和可控读取成本。Inline & Spill 决定一次返回多少信息，引用关系决定下一步能去哪里。

底层关系是图，实际执行可以分叉和汇合。Chain of Recall 是 Agent 为完成当前任务在图上走过的读取路径。Thread 的消息顺序、Session 的事件顺序、分页 next 和执行依赖分别表达不同事实。

v1 必须覆盖三个完整场景：

1. 从一个工具错误，反查对应调用、单猫执行、已记录的触发消息及所属 Thread，并读取原始错误。
2. 从触发消息正查它实际启动的多个执行，区分共享请求、并行批次与明确依赖；再从有来源的输出消息继续跨线程追踪。
3. 从文档或长期记忆命中回到原文；存在明确的消息、Session 或引用文档坐标时继续展开，缺少出处时明确说明范围。

v1 不包含可视化全局关系编辑器、全仓自动建图、根据语义猜因果、重建缺失的 CLI 内部事件，或改变多 Agent 调度。默认一次只查一跳，多个工具调用由 Agent 自行组合；后端不进行无界多跳搜索。

producer 范围以正式 user/A2A invocation 为主。临时 `spawn_temp_agent` 当前直接调用 service 且来源仅存内存，本方案将其完整持久化接入列为独立扩展，不把它默认计入 v1 的执行历史覆盖；请求该关系时明确返回 `unsupported_relation`，不能从内存快照声称历史完整。

## 2. 当前代码的证据与缺口

当前工作区包含未提交实现；以下结论以源文件为准，不能由 Feature 文档状态推导发布状态。

| 来源 | 已有事实与入口 | 本方案需要补齐 |
|---|---|---|
| `MessageStore` | Thread、replyTo、`extra.turnExecution`、stream 双 ID、causal trigger、parallelBatchId、crossPost 来源 | 按输出执行、回复目标、跨线程来源做分页反查；统一安全投影 |
| `TurnExecutionStore` | 单猫 invocationId、父请求、Thread、triggerMessageId、coveredMessageIds；`get` / `listByParent` | 按触发消息、Thread 等反查；持久记录实际 Session 绑定；核对子代理字段兼容 |
| `InvocationRecordStore` | 请求 ID、userMessageId、targetCats、intent、状态 | 按触发用户消息反查请求的索引；不能用运行中列表代替历史 |
| `SessionChainStore` | internal Session ID、CLI Session ID、Thread、cat、seq | 按单猫执行查实际 Session；允许一次执行跨重试或轮转关联多个 Session |
| canonical transcript | event envelope 带 Thread、Session、invocationId；已知 Session 可查执行事件 | 稳定事件引用、原始方向、调用与结果的明确配对依据 |
| F301 / F302 | context manifest、run/session/parent、工具结果 eventNo | 用于补充导航和诊断；不能作为历史关系完整性的唯一依据 |
| evidence / 文件 / memory lane | 文档路径、collection、sourceHash、passage、drillDown，以及部分 sourceIds/materializedFrom | 只适配已有可验证来源；不同 memory lane 的私有治理继续由原 owner 决定 |

三个容易误判的地方：

- `InvocationRegistry` 默认 TTL 为两小时，职责是 callback 鉴权；它的 parent/trigger 字段不能当长期历史来源。Redis 的 TurnExecution/InvocationRecord/Session 主记录当前默认持久化；memory 模式存在容量或进程生命周期限制。
- `TurnExecutionRecord` 当前没有 Session 字段。F302 在运行过程中 best-effort 填写 `run.sessionId`，遗漏时不能直接声称没有 Session。
- `TranscriptWriter` 在 live 阶段用 buffer 长度编号，重启合并时会重新编号。裸 `sessionId + eventNo` 不能作为跨 live/seal 的永久事件身份。

现有 `graph_resolve` 面向知识链接。其 `getRelated` 把正反边汇成邻居，GraphResolver 又进行正反向去重，不适合直接承载 `triggered` 这类有向事实。保留它的现有契约，为执行关系提供独立读入口。

## 3. 对象身份

所有引用使用判别联合，禁止把同名字符串当同一种 ID。下面是拟定契约的关键部分：

```ts
type TranscriptRef = {
  kind: 'transcript_event';
  sessionId: string;
} & (
  | { eventId: string }                  // 新记录；写入时生成，live/seal 均保留
  | { revision: string; eventNo: number } // 已封存历史记录；限定到此版本
);

type ContextRef =
  | { kind: 'thread'; threadId: string }
  | { kind: 'message'; threadId: string; messageId: string }
  | { kind: 'request'; requestId: string }
  | { kind: 'execution'; executionId: string }
  | { kind: 'session'; sessionId: string }
  | TranscriptRef
  | { kind: 'tool_call'; executionId: string; intent: TranscriptRef }
  | { kind: 'parallel_batch'; requestId: string; batchId: string }
  | { kind: 'evidence'; collectionId: string; anchor: string; revision?: string }
  | { kind: 'file'; workspaceId: string; path: string; revision?: string };
```

宿主实例由服务端定位，客户端不能通过该参数访问另一个实例。`threadId` 等客户端坐标均要与原记录核对，不能作为授权凭据。文件引用在服务端绑定工作区，防止相同相对路径指向错误项目。

`requestId` 对应父 `InvocationRecord.id`；`executionId` 对应单猫 `TurnExecutionRecord.invocationId`。已有 `parentInvocationId` 并不总表示另一个 Agent 的执行，有时是请求分组，standalone 场景还会回落到自身。新契约明确区分这两种关系，禁止生成自身依赖。

Session 与执行按多对多处理：一个 Session 承接多次执行；一次执行在重试、轮转时也可能经过多个 Session。工具调用以 execution + 原始 intent 事件定位，provider toolUseId 作为配对依据保留，不能假定它全局唯一。若同一执行在一个 Session 内有多次 provider attempt，新增 attempt 标识由宿主分配，配对还要限定 attempt；没有该字段的历史数据采用可证明的较小作用域。

Trigger 首先表示对象承担的触发角色。用户/A2A/定时/外部信号已持久化为消息或事件时，直接引用该对象并投影 `triggered`；不为同一事件再造一份 Trigger 正文或触发状态机。某个生产者没有持久来源对象时，只记录 `source_not_recorded`，由该生产者补坐标。

## 4. 边的方向、类型和证据

每条边只保存一种原始方向；反查控制选择哪条边，不改变 from/to。边 ID 根据命名空间、relation、两端引用及来源字段确定，正反查询必须得到相同 ID。

| 关系 | canonical 方向 | 证据与含义 |
|---|---|---|
| `in_thread` | message/session/request/execution → thread | 对象自身的 threadId |
| `part_of_request` | execution → request | 持久 child.parentInvocationId，且确认父记录确属 request |
| `triggered` | message/event → execution | 宿主写入的 trigger ref；只证明派发原因 |
| `context_included` | execution → message/evidence | 明确进入 prompt 的正文/节选；必须带 representation 与范围，不证明理解或使用 |
| `referenced_in_context` | execution → message/evidence | prompt 内仅有可验证坐标；不表示正文进入窗口 |
| `ran_in` | execution → session | 实际绑定见证，保留多次绑定与 attempt |
| `produced` | execution → message | 单猫 execution projection / turnInvocationId，不能仅用 legacy 父 ID |
| `replies_to` | reply message → target message | replyTo，目标仍需独立授权 |
| `relayed_from_thread` / `relayed_from_execution` | destination message → source thread/execution | crossPost 的明确来源；当前未记录 sourceMessageId 时不猜源消息 |
| `called` | execution → tool_call | 有来源的 tool_use 事件 |
| `result_of` | result event → tool_call | 同作用域 native ID 或唯一、可验证配对；缺 ID 的并发历史不得升级为准确因果 |
| `recorded_in` | transcript event → session | 原始 envelope，保留版本 |
| `member_of_batch` | execution → parallel_batch | 宿主保存的批次见证；只表示分组 |
| `spawned`（扩展） | execution → execution | 需临时子代理 producer 持久化接通；v1 尚不支持，不能用 request 父 ID 替代 |
| `derived_from` / `cites` | evidence → source ref | 原 owner 可回源的版本/字段；链接只证明引用关系，不证明被引内容为真 |

`depends_on` 不作为 v1 的通用可推断关系。已记录的分支结果若作为新执行的 trigger 或 covered input，可分别展示 `triggered` 和 `context_included`。只有等待/协调 owner 明确持久化了前置条件与消费见证，才由适配器输出 `depends_on`。相关 family 尚未支持时返回能力缺口，不能拿同批次、同父请求或时间先后代替。

```ts
interface ContextLink {
  id: string;
  relation: RelationType;
  from: ContextRef;
  to: ContextRef;
  exposure?: {
    representation: 'body' | 'excerpt' | 'pointer';
    range?: { unit: 'utf16'; start: number; end: number };
  };
  witness: {
    owner: 'message' | 'execution' | 'request' | 'transcript' | 'evidence';
    source: ContextRef;
    field: string;          // 例如 causal.triggerMessageId
    revision: string;       // 内容/记录版本；不使用查询时间冒充
    basis: 'host_recorded' | 'native_id_match' | 'declared_reference';
  };
}
```

语义相似、FIFO 弱配对、时间邻近可以成为诊断线索，v1 的因果边不接受它们。检索候选与事实关系分开返回。原生 CLI 未暴露的内部重试不在覆盖声明中。

F301 的 pointers 只能产生 `referenced_in_context`，截断 anchor 只能产生 excerpt 见证，spill 本身不产生正文注入关系。无法证明 excerpt 对应准确范围时只返回 representation 和缺口，不猜字符坐标；也不能将 coveredMessageIds 的候选正文名单直接当作最终渲染后的暴露证明。

## 5. 组件与数据归属

```mermaid
flowchart TB
  A[Agent 查询一个已知对象] --> B[MCP context-links]
  B --> C[认证 API 与访问策略]
  C --> D[ContextLinksService：一跳组合、预算与游标]
  D --> E[Message / Request / Execution adapter]
  D --> F[Session / Transcript adapter]
  D --> G[Evidence / Workspace adapter]
  E --> H[原有 Redis / memory stores]
  F --> I[原有 Session 记录与 JSONL]
  G --> J[原有 evidence、文件与授权读取器]
  D --> K[关联 + 摘要 + 原文入口 + 覆盖范围]
  K --> A
```

拟增加 `domains/cats/services/context-links/ContextLinksService.ts` 和三个固定 adapter，组合已有 owner 端口；不提供任意可执行插件注册。消息、执行、会话、知识的增删改及终态仍归原 owner。memory 侧只适配已存在的资料和来源，不决定调度。

推荐“源记录 + owner 内反向索引”。不新建可独立写入的全局 edges 表。每条原始关系只在所属 owner 中写一次，查询从同一字段和索引正反解析。索引只存 ID、顺序、来源版本和代次，无正文、无审批状态、无执行权。

| owner | 必需新增/复用索引 | 原子性与重建 |
|---|---|---|
| TurnExecution | 复用 parent→children；新增 trigger→children、thread→children、session→executions、batch→members | owner 写入 pending 索引标记，受控尝试派生索引后 ready；失败保留待修复，见下文 |
| Message | execution→output messages、reply target→replies、source thread/execution→relays | 所有正式 append/augment/restore 路径纳入；pending/ready 与源版本绑定，最终仍重读原消息 |
| InvocationRecord | userMessageId→requests | source 更新携带索引待修复标记；运行中列表不能替代历史索引 |
| Transcript | eventId→位置、execution→事件范围、tool intent/native ID→配对候选 | 在现有 index.json 的新版本中生成；丢失可由 JSONL 重建，live 使用已持久追加水位 |
| Evidence | 复用 anchors、sourceIds、passage/source refs、已有文档边 | adapter 明确现有知识边是有向还是无向，不能伪造原始方向 |

索引的遗漏风险与多报风险都要可见。读时重验原记录能剔除陈旧候选；索引尚未覆盖的历史不能声称 `complete`。跨 Redis 与文件没有分布式事务：返回每个来源自己的水位和缺口，不提供虚假的全局原子快照。

**源提交与派生索引失败协议。** Redis Lua 的独占执行不提供运行期错误回滚保障，不能把新增索引失败直接变成原 admission 失败。源写入时在同一 canonical hash 记录新版本对应的 `linksIndexState=pending`，并保留原有 admission 语义；对新增索引键先做类型校验，索引命令使用受控 `pcall`，全部成功后才标记此源版本 ready。已提交源而索引失败时返回原成功结果和内部 pending 状态，由 owner 修复；不能重复启动 provider。旧记录没有状态视为未覆盖。新索引逻辑不得在 canonical 写入之后执行未捕获的可能失败命令。

若整体脚本/连接返回结果不确定，现有幂等身份与执行租约仍决定原执行是否被拥有；先按原 owner 的恢复机制核实，不允许导航代码重新授权执行。源未提交则仍按原 admission 失败处理。修复 worker 只扫描有范围的 pending/不完整代次，重放索引幂等；如果 dirty 标记本身未能确认，则该 family 在重新对账前不能声称完整。

Evidence adapter 需要新增保留真实 `from_anchor/to_anchor/relation` 的有向读取端口，或使用已有明确的 source ref 字段；不能从已经无向化的 `getRelated` 输出反推方向。旧 graph_resolve 的返回结构保持兼容。

## 6. 运行时需要补记的最少事实

新执行在现有持久 child 创建时补入可证明的触发类型与批次来源。优先使用现有 causal 字段；没有来源只写明确的 unknown。新增 provenance 字段应采用版本化契约，并纳入一致的校验、clone、codec、幂等身份处理；不能修改序列化后让旧 immutableIdentity 校验全部失效。

实际 Session 已解析时，通过 TurnExecution owner 的 append-only `bindSession` 记录 `{sessionId, attemptId, ordinal}`。这是原有执行记录的来源补充，不新增独立生命周期。它必须独立于 F302 的 best-effort 投影；重放相同绑定幂等，冲突绑定拒绝或记录故障，合法 Session 轮转允许追加。

新增导航元数据失败不应自动取消原本可执行的工作；原有 child 创建/终态要求继续执行。补记失败应产生有范围的观测缺口，后续可由真实 transcript envelope 修复。不能为了“图完整”重新执行 Agent 或工具。

新 transcript envelope 采用兼容版本，写入时分配稳定 eventId，并在 buffer、live append、重启合并、seal 中保留；去重依据 eventId。eventNo 继续是当前文件内的读取坐标。历史事件没有 eventId 时，只发布 sealed revision + eventNo；对尚未建立稳定身份的 live 历史明确返回 unavailable。新文件原子替换 JSONL/索引的发布元数据，读取时验证索引对应的 source revision；索引先完成而正文尚未发布时不得返回错位内容。

一次执行可以关联多个 Session/attempt；不能用“当前 active Session”覆盖过去绑定。终态和来源见证分开更新：执行终态仍一次确定，来源补记不改写成功/失败，不制造第二个执行。

当前 shared 已声明 `sub_agent` / `subAgentOf`，但 Redis hydrate 白名单与 immutable identity 序列化未完全对齐。更大的缺口是 `callback-spawn-temp-agent-routes.ts` 用 WorklistRegistry 内存 Map 记录后直接 `service.invoke`，绕过正式 child/Session/transcript 链。

独立扩展接入 `spawned` 时，必须一起完成：从认证父 execution 派生 subAgentOf；复用或抽取持久 child admission/finally terminal；保留该 producer 原有预算/取消边界；按实际 provider attempt 记录事件和 Session 见证；最后补 codec round-trip/幂等身份兼容。不得仅修 enum 或把 parent 请求当父 execution。验证必须从真实临时子代理路由夹具启动，再重启 reader 查询关系。扩展未实施前明确不支持，不能以“类型中存在”充当已实现。

## 7. API 与 MCP 入口

新增只读 MCP 工具 `cat_cafe_get_context_links`，后端拟为 `POST /api/callbacks/context-links`。POST 只为传递结构化查询；治理证书标记 action=read，复用 callback principal、read-only policy 与规范工具注册。不在请求体接受 userId、可自授的 catId/collections 或密钥。

```ts
interface ContextLinksRequest {
  ref: ContextRef;
  direction?: 'in' | 'out' | 'both'; // 默认 both
  relations?: RelationType[];
  limit?: number;                   // 默认 20，最多 50
  cursor?: string;
  preview?: 'none' | 'brief';        // 默认 brief；总正文预览不超过 2,000 chars
}

interface ContextLinksResponse {
  v: 1;
  center: ContextRef;
  links: ContextLink[];
  nodes: Array<{
    ref: ContextRef;
    preview?: string;
    read: { tool: string; args: Record<string, unknown> };
    expand: { tool: 'cat_cafe_get_context_links'; args: ContextLinksRequest };
  }>;
  next?: { tool: 'cat_cafe_get_context_links'; args: ContextLinksRequest };
  coverage: {
    scope: 'authorized';
    status: 'complete' | 'partial' | 'unavailable';
    reasons: Array<'legacy_missing_ref' | 'index_building' | 'scan_capped'
      | 'source_unavailable' | 'source_revision_changed' | 'unsupported_relation'>;
    sources: Array<{ family: string; status: 'complete' | 'partial' | 'unavailable' }>;
  };
}
```

响应中的 unknown 类型仅表示不同原文工具的参数形状，实际实现用工具调用判别联合并通过 Zod 校验。每个 read 必须是 registry 中允许的工具；模型生成的任意工具名/路径不会成为导航指令。

`direction=in` 查询以 center 为 to 的边，out 查询以 center 为 from 的边；原始边身份和方向保持不变。默认一跳，无 depth。下一次查询仍要完整授权，不赋予 cursor 或 read 指针新的权限。

示例：对 execution 查询入边得到 `message --triggered→ execution`，出边得到 `execution --called→ tool`、`execution --produced→ output`、`execution --ran_in→ session`。工具错误反查路径是 `result_of → called 的入边 → triggered 的入边`；每一步可另选并行兄弟或跨线程来源。

原文读取优先复用 get_message、get_thread_context、read_session_events、read_invocation_detail、read_file_slice；request/execution 的只读摘要可直接由此工具返回，不能让 Agent 调用含取消/恢复副作用的入口。eventId/revision 参数在原有事件读取工具中兼容扩展，旧 eventNo 入口保留。

## 8. 权限与隐私

统一入口不扩大原有对象权限。流程是：验证 principal → 验证 center → 限定查询来源 → 按候选关系重验 witness 和两端 → 读取允许的摘要 → 预算序列化。缓存和索引不替代访问检查。

共享 Thread 的消息可读，不代表另一个 Agent 的私有 Session/transcript 可读。目前 Session API 限制猫只能查询自身 Session；v1 保留这一点。执行节点只暴露来源于已可见消息的公共 execution projection 或既有授权摘要，不能因此返回对方私有上下文和工具详情。

访问策略区分 `reference / summary / body` 三种可见层级：可见消息携带的另一 Agent execution ID 可作为 reference，但这不授权读取该 execution 的私有入边、Session 关系或详情。对这种 reference 只返回公开 witness 能证明的边，不能借“中心对象已可见”把私有来源查全。

隐藏对象不返回 ID、标题、边、原始数量或单独的隐藏计数。`coverage` 仅描述授权范围内的资料完整性；不能因为存在隐藏数据而产生可区分的标志。根对象不存在与无权访问使用一致的外部行为。跨线程、whisper、play/debug、queued/exposed、deleted/restore、私有 collection 均复用对应 owner 的判据。

全局索引 generation、单调序号、高水位和扫描键只在服务端使用，不直接放进 response、Base64 token 或可解码游标。游标只绑定授权范围内可见的稳定查询水位；仅隐藏分支变化时，不得令可见游标失效或改变其 `next`、覆盖状态与原因。索引尽量按用户/Thread/猫可见层级分区；只新增或移除隐藏分支时，返回的可见边、公开计数与覆盖元数据不能因此变化。不能先数全局记录再过滤。涉及不可提前划分的混合权限来源时，adapter 必须提供不会将隐藏更新传导到可见水位、游标状态或覆盖结果的查询；未能满足前不开放该 family。此处不承诺全系统常数时间，但语义字段不能成为隐藏活动的探针。

浏览器管理视图如将来需要，另走已认证的人类读入口，复用相同 service；不能直接把身份 header 或 localhost 当作任意对象的读取许可。当前 graph_resolve 的 private collection 路径尚未按调用主体完全接通，新入口不能继承此缺口。

## 9. Inline & Spill、分页与性能

每页初始上限：20 条边（硬上限 50）、所有预览合计 2,000 字符、完整序列化响应最多 16,000 字符、服务端查询 deadline 2 秒。这些是拟定的保护值，需用夹具校准，不是性能承诺或 token 精确计量。较大元数据也计入响应预算；单个超大对象保留坐标与续读，不能截坏 JSON。

不做每次全库 Redis SCAN、全 Session 扫描或递归图展开。在线查询使用 owner 内索引。历史扫描只在显式重建任务中进行；预算到达时返回已验证结果和可恢复 cursor，不能静默缺边。

游标采用后端 keyset，绑定 center、relation filters、direction、当前 principal 范围和查询版本；每个来源保存授权范围内的 generation、高水位和最后扫描键。新可见边在初页水位之后出现时由新查询读取；授权撤回或可见源代次变化时重验/失效。隐藏记录的变化不应改变该可见水位。禁止用 MCP 本地 array offset 切片代替后端分页。

cursor 只是一张位置票据，不是访问能力。v1 采用服务端短期 cursor 状态：客户端只拿随机不可推导的句柄，内部保存各来源 generation/watermark/scan key 与查询和 principal 绑定，不存正文或鉴权凭据。初始保护值为 5 分钟 TTL、每主体 20 个、全局 1,000 个、单项最多 4 KiB；达到容量按 LRU 淘汰，过期、进程重启或代次变化统一要求重新查询。以上均为待校准的拟议值，不构成性能承诺。每次继续仍完整授权，不因句柄有效而授予读取权。该状态只是读取位置，丢失不影响原始数据和执行，不需要新增数据库或秘密配置。

局部性按明确关联提供选择：当前触发、回复对象和精确工具配对优先，剩余按稳定来源顺序续页。相邻消息可由 get_thread_context 的 before/after 读取；相邻仅是阅读便利，不投影为因果边。候选 Session 不升级为 ran_in，检索相关文档不升级为 derived_from。

## 10. 生命周期与不变量

对象普查：原始 message/request/execution/session、transcript event、反向索引代次、cursor、adapter 输出。没有新的可编辑图状态机；下面的状态属于已有 owner 或可重建读侧。

| 对象/owner | 状态与事件 | 必须行为 |
|---|---|---|
| 原执行/TurnExecution | create、running、terminal、重放 | 来源身份兼容且幂等；terminal 不因补记导航而改变 |
| 来源绑定/TurnExecution | Session resolved、轮转、重试、重复补记 | append-only 多绑定；同一见证重放一次；不覆盖历史 Session |
| transcript/Writer | buffered、live appended、restart merge、sealed | 新 eventId 始终保留；旧 eventNo 引用限定版本；读取未持久数据诚实降级 |
| 反向索引/各 owner | absent、building、ready、stale、rebuild | ready 才声称相应范围完整；原子写本代索引；重建代次切换可恢复 |
| cursor/query facade | issued、continued、expired/evicted、process restart、source changed、权限改变 | 服务端有界短期状态；过期重查；每页重新授权；客户端看不到内部扫描序号 |
| 删除/forget/restore/原 owner | 对象不可见、恢复、修正 | 查边时重验；恢复不提升旧权限；索引重建不能复活已遗忘事实 |

以下 INV 是唯一语义定义，验证计划只引用编号：

- **INV-1 身份隔离**：request/execution/session/CLI session/event/tool/workspace 命名空间不会因相同字符串合并；standalone 不产生自循环依赖。
- **INV-2 边与来源一致**：正反查询返回同一边 ID、from/to 和可验证 witness；索引失配不能成为事实。
- **INV-3 因果边有证据**：共享 parent/batch、时间邻近、context_included 和弱配对不升级成触发、依赖或准确工具配对；正文、节选、仅指针和 spill 的暴露程度不混淆。
- **INV-4 可见性不扩散**：中心、两端、witness、摘要和原文遵循各自权限；隐藏对象的存在、ID 和数量不会通过导航泄漏。
- **INV-5 续页完整且有界**：在固定授权范围和捕获的水位内，无丢边、无重复；字数/数量/deadline 生效，预算到达有有效 next 或明确重读原因。
- **INV-6 引用稳定**：新 eventId 跨重启/封存保持；旧引用版本不匹配不得读到另一事件；一次执行可绑定多个 Session。
- **INV-7 读侧可重建**：丢失/重建索引不改正文、终态、执行权、forget 状态；未完成索引不声称完整。
- **INV-8 不完整可辨认**：缺失来源、未持久 live、弱配对、未支持 family 与真实完整空结果可区分，且不披露未授权信息。
- **INV-9 执行不被导航接管**：查询、索引修复、补记不能触发模型/工具重跑、调度或终态变更；元数据故障不新增执行阻断条件。

## 11. 实施顺序与文件落点

以下为同一 v1 的依赖步骤；每一步的输出都保留在最终系统，不创建用完即重写的临时接口。当前仅计划，不能把某一步完成当成整项能力完成。

| 步骤 | 具体产出与关键文件 | 对应 INV |
|---|---|---|
| 1. 冻结类型和实例夹具 | 新 `packages/shared/src/types/context-links.ts`；新增 schema/export；混合 Thread、双 Agent、并发工具、跨线程、隐藏 Session 的固定夹具 | 1–4 |
| 2. 先补原始来源与稳定事件 | 扩展 `types/turn-execution.ts`、TurnExecutionStore、Redis/memory 实现和 codec/Lua；`invoke-single-cat.ts`、serial/parallel、Queue 路径；TranscriptWriter/Reader 兼容 eventId/revision | 1, 3, 6, 9 |
| 3. owner 内反查索引 | MessageStore/RedisMessageStore、InvocationRecordStore/RedisInvocationRecordStore、turn-execution keys/scripts/index、transcript index；幂等 rebuild 与 generation | 2, 5, 7, 8 |
| 4. 一跳查询服务和权限 | 新 `ContextLinksService.ts`、`adapters/{message-execution,transcript,evidence}.ts`、`ContextLinksAccessPolicy.ts`、`context-links-cursor.ts`；cursor TTL/LRU；复用 owner read ports | 2–9 |
| 5. MCP/API 与已有入口接入 | 新 `routes/callback-context-links.ts`、`tools/context-links-tools.ts`；更新 callbacks/index wiring、`tools/index.ts`、canonical registry 来源、read-only policy；消息/Session/evidence 结果附有界 links 入口 | 2, 4, 5, 8, 9 |
| 6. 回放演示与交付文档 | 新回归文件、只读 fixture replay、更新 context-recall-guide 与 ownership cells；对照三场景验收 | 全部 |

每个行为单元先运行能复现缺口的测试，再写最小实现，最后同组测试转绿。数据、安全与 API/MCP 契约改动需独立 review；按照实际风险消费 review 结果，不能以作者自评代替。正式实施前重新核查共享目录和当前未提交基线，隔离每个实际变更。

可按三个 review 范围组织变更：A＝原始来源/事件身份及兼容；B＝索引/查询/权限；C＝MCP/入口接入和完整场景。它们是实现节奏，不是已批准分批交付。

## 12. 历史兼容、回填和撤回

先 dry-run 枚举可恢复的来源关系，报告按 family 的数量、歧义与缺口；不读取后将完整私有正文写进报告。TurnExecution、Message、Request、sealed transcript 是重建来源。Registry、实时 worklist、F302 缺失行都不能补成历史事实。

回填只新增/重建派生索引；不覆盖原始 causal 字段，不用时间或 LLM 推测补 parent/trigger，无法证明就保留 unknown。旧 schema 记录用旧 reader，新 schema 记录按版本校验；eventId 新写，历史事件使用 revision/eventNo，不为了补 ID 重写全部历史正文。

新能力先通过本地 fixture 和隔离测试实例验收，再由人类按原有发布流程部署。撤回入口或 reader 后，原来的 get_message、Session、evidence 工具仍可用；索引留作可重建数据，不要求删除任何持久存储。若旧版本程序会覆盖新字段，回退前先停用新写路径并核验字段保留兼容，不能把普通代码回滚当成数据兼容证明。

## 13. 验收与工作量判断

验收的演示不只是一张图。使用同一固定场景：用户消息触发 A/B 并行，A 发出两个相同名称但不同 ID 的工具调用、结果逆序返回，其中一个失败；B 向另一 Thread 发出协作消息；后续执行明确承接该消息。分别从错误结果、原用户消息和一份引用该讨论的文档进入，逐跳回到允许读取的原文。对方私有 Session 应保持不可见。

再重启测试 reader、重建索引、封存 Session 并继续读取原引用，验证身份与缺口行为。断开的旧来源、无 ID 并发工具、跨用户 cursor、已撤权对象和已遗忘记忆必须有反例。

工作量主要在数据关联的正确性、旧数据兼容、权限和逆向索引，而非图数据库选型。当前源码已具备身份主干与原文工具；建议先完成上述 v1 的闭环，再根据实际延迟决定是否需要聚合缓存或图形界面。不能以现有 574 项测试的通过记录替代新关系查询的验证。

配套验证矩阵见 [验证计划](2026-11-24-context-links-design.verify.md)。尚无实现测试结果，本轮仅完成源码核查和文档校验。

## 14. 代码核查入口

以下为编写方案时核实的位置；后续实现应重新解析符号，避免行号变动：

- `packages/shared/src/types/turn-execution.ts:15`：child causal refs；`:27` 当前记录身份。
- `packages/api/src/domains/cats/services/stores/ports/TurnExecutionStore.ts:37`：查询与生命周期端口；`:149` 幂等身份序列化。
- `packages/api/src/domains/cats/services/stores/redis/turn-execution-redis-scripts.ts:1`：child 与 parent/running 索引原子创建。
- `packages/api/src/domains/cats/services/stores/ports/InvocationRecordStore.ts:74`：父请求；Redis 对应实现 `:37` 默认持久化，`:596` 历史 scanAll。
- `packages/api/src/domains/cats/services/agents/invocation/InvocationRegistry.ts:35`、`:53`：临时 parent/trigger 与 TTL。
- `packages/api/src/domains/cats/services/stores/ports/MessageStore.ts:223`：stream 双 ID；`:229` trigger；`:240` crossPost。
- `packages/api/src/domains/cats/services/agents/invocation/invoke-single-cat.ts:1485`：持久 child admission；`:1855` best-effort F302 Session patch；`:4058` transcript append。
- `packages/api/src/domains/cats/services/session/TranscriptWriter.ts:137`、`:281`：live 编号与重启合并重新编号；`TranscriptReader.ts:346`：已知 Session 读 execution。
- `packages/api/src/routes/session-chain.ts:310`、`session-transcript.ts:43`：猫的 Session 访问限制。
- `packages/api/src/domains/memory/SqliteEvidenceStore.ts:1821`、`GraphResolver.ts:278`：知识邻居的无向归并路径。
- `packages/mcp-server/src/tools/graph-tools.ts:28`：现有知识 relation enum；`session-chain-tools.ts:72`：当前列表在 MCP 本地 offset 切片。
- `packages/api/src/domains/memory/eval-tool-extract.ts:24`：native ID 与 FIFO 配对边界。

方法输入为用户粘贴的文章“3.3 上下文组织”节：[原文链接](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)。本文未把该节之外的对象定义当作已核实事实。

实现错误分支时对照 [Redis Lua API 的 call/pcall 契约](https://redis.io/docs/latest/develop/programmability/lua-api/)；索引故障协议仍需用隔离 Redis 故障夹具验证，不能仅根据“脚本原子执行”的描述假定回滚。
