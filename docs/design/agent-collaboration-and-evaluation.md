---
title: Cat Café 多 Agent 协作框架 · 可展示内容打磨（协作机制 / 状态机 / 上下文 / 调度 / 评估）
summary: 把 Cat Café（clowder-ai）项目"可展示"的能力面一次性梳理成连贯叙述——一次请求的完整链路（Agent 协作机制 / TeamAct）、状态机与异步回调·结果合并、上下文构建、多 Agent 协作调度，以及三个评估维度（记忆召回 / 工具调用 / 任务结果，后者以 Code Review 的 AST 与静态编码检查为底座）。与简历项目措辞对齐，并附简历可粘贴 bullet。
tags: [agent-collaboration, state-machine, async-callback, context, scheduling, evaluation, code-review, design-point]
---

# Cat Café 多 Agent 协作框架 · 可展示内容打磨

> 用途：本文件是面向简历 / 作品集的"项目可展示内容"整合稿。它把项目里分散在 280+ feature 中的**协作机制、状态机、上下文、调度、评估**五块抽成一条连贯故事线，并与简历原文措辞（LangGraph 三级记忆、父子分层混合检索、MCP 工具治理、状态快照续跑 + 异步回收）对齐。
>
> 阅读对象：面试官 / 评审。每一节都给出「项目真实机制 → 简历措辞对齐」的映射，文末有可直接粘贴的 bullet 与"还缺什么"的补充建议。

## 0. 一句话定位与可展示架构总览

**Cat Café 是一个长期运行、多 Agent 协作的运行时**：一只"猫"（Agent）把任务拆解、路由给同伴、并行协作、等待长耗时外部信号，最终闭环交付。它不是把多个单 Agent 简单并联，而是有一套**可中断、可续跑、可审计、可评估**的协同骨架。

可展示的五块内容（即本文件主线）：

| 板块 | 一句话 | 项目落点 |
|---|---|---|
| ① Agent 协作机制 | 一次请求从进入到闭环的完整链路 | TeamAct 六步主循环（State→Owner→Action→Evidence→Verdict→Route）+ 分形嵌套 |
| ② 状态机 + 异步回调 + 结果合并 | 长时间等待不卡调度、断点可恢复、子结果可归集 | `ball-custody` 事件溯源状态机、typed `AwaitState` + `WaitContinuationCarrier`、ActionSuccessor 责任账本、ManagedCommand 唤醒回收、CollaborationContinuityCapsule 续跑载体、F264 逐目标回执 |
| ③ 上下文构建 | 跨 Agent 信息隔离 + 长链路因果保留 + 锚点保真 | `routing-context`（F293）、记忆 lanes（F221/F227/F231）、记忆注入（F148/F236/F169）、resume capsule、anchor-first 保真 + 上下文压缩 |
| ④ 多 Agent 协作调度 | 串/并行、表决、深度限制、持球门控 | InvocationQueue + TurnExecutionStore + busy-gate 分层（ADR-034）+ priority（F175）+ hold-ball（F167/F280）+ 契约层（F264/F275） |
| ⑤ 检测与评估 | 记忆召回 / 工具调用 / 任务结果三维度闭环 | `eval` 系统（F192/F200/F245…）、F-REVIEW 代码审查富化管道（AST + 静态检查 + 供应链 + 密钥扫描）、E1–E4 覆盖模型 |

> 简历措辞对齐：简历里写的"AgentRouter / WorklistRegistry / InvocationQueue / SessionChainStore 分层架构""Thread-Session-WorkList 多层上下文""纯函数路由决策 + 任务状态快照续跑 + 异步任务回收"——分别对应本文的 ④ 调度层、③ 上下文层、② 状态机层。下面逐节展开，**用真实机制替换抽象措辞**，让面试官看到的不是"复现框架"，而是"我读懂并强化了哪条链路"。

---

## ① Agent 协作机制：一次请求从进入到闭环的完整链路

### 1.1 主循环 TeamAct（多 Agent 的外部循环）

单 Agent 的内循环是 ReAct（`Thought → Action → Observation`）。多 Agent 的协作遵循 **TeamAct**——把"读状态、谁持球、执行、出证据、验证、传球"作为贯穿所有协作的主循环：

```
loop:
    State    → 读 shared state（docs / spec / task / 记忆 / resumeCapsule）
    Owner    → 谁持球？（@ 路由 / hold_ball / 等待契约）
    Action   → 持球猫执行（写代码 / review / 设计 / 调研）
    Evidence → 产出证据（commit / test / trace / 截图 / workId 归属）
    Verdict  → 验证（跨猫 review / QC 门禁 / 自检 / operator 确认）
    Route    → 传球（@ 下一只猫 / hold_ball / @ operator）
```

**结束条件（五项同时满足）**：①验收标准(AC)逐条通过；②每条 AC 有 commit/test/trace 证据；③非作者猫交叉验证（Generator-Verifier）；④无悬空球权（no unowned ball）；⑤operator 确认符合愿景。

### 1.2 分形嵌套：三层循环自相似

```
feat creation（系统层）
  └─ @ mention（团队层 = TeamAct）
       └─ tool call（单 Agent 层 = ReAct）
```

每一层都有自己的主循环与结束条件——这是"一次请求完整链路"的骨架：系统层拉起一个 feat，团队层在 @ 提及的猫之间来回传球，单 Agent 层在工具调用里转 ReAct。**请求从进入系统到闭环交付，本质上是这三层循环逐层展开、再逐层收敛。**

### 1.3 简历措辞对齐

| 简历原文 | 本文对应 | 打磨后表述 |
|---|---|---|
| "围绕 AgentRouter / WorklistRegistry / InvocationQueue / SessionChainStore 分层架构，梳理任务拆解、路由分发、串并行协作和 callback 回调鉴权与续跑" | ④ 调度层 + ② 状态机层 | 在开源协作框架分层（路由 / 任务注册 / 调用队列 / 会话链）基础上，**定位并打通了"派发核心从不设置 reviewSubject、从不触发 peer-review"的断点**（详见 ⑤ 任务结果评估的 F-REVIEW ⑥），把 review 富化管道真正接进生产派发链 |

> 面试话术：不要只说"我复现了一个框架"，要说"我顺着一次请求从进入到闭环，定位出 review 管道'写了没接上'的根因，并用零侵入的 pending 缓存把它接进派发层"——这是真实代码贡献，不是读源码笔记。

---

## ② 状态机与异步回调 / 结果合并（你已读懂，这里写具体）

> 你的原话："这里我把这个状态机看懂了，相关的异步回调和结果合并也可以说的具体一些了"——本节把这两点落到**具体机制名 + 数据流**，而不是停留在"终态 + 载体重放"。

### 2.1 状态机：事件溯源的球权生命周期

`ball-custody` cell 用**事件溯源**做责任真相：

- `BallCustodyEventLog`（append-only）是**唯一真相源**；`BallCustodyProjection`（可重建投影，rebuild = replay，无漂移）。严格禁止第二个 canonical store。
- 纯函数状态机守护 **7 态球生命周期**（`new/active/blocked/parked/dead/void/zombie/resolved`），全 event × state 穷举测试（INV-10）。
- 幂等集中在**唯一状态变更入口**：`ActionSuccessorLease`（TTL=0 CAS）作为责任对象；完成判定只允许 `recordCompletionCandidate → resolveCompletion → commitCompletionVerdict(verified)`，且**只接受机器域证据**（`queue:` / `invocation:` / `response:`），人类文本 / 模型输出都不算真相。

### 2.2 异步回调（async callback）—— 具体机制

"等待不卡调度"靠的是**把等待从执行槽里摘出来**，外部信号通过回调重新入队：

1. **typed `AwaitState`**：调用方声明"等什么（source ref + predicate）/ 醒来干什么（resume intent）/ 何时作废（expiry）"。owner-generation 围栏 + 一次性消费语义防止重复信号伪造执行权。
2. **不可变 `WaitContinuationCarrierV1`（续跑载体）**：只描述"谁被授权续跑、续跑什么"，**不能创建/续期/完成/重试一次等待**，也不能当作新的执行权或子调用 lease。
3. **回调入口**：`callback-hold-ball-cancel-routes`（用户取消）、`callback-a2a-trigger`（A2A 唤醒）、`callback-multi-mention-routes`（群发结果回收）、`callbacks`（通用外部回调）。GitHub 信号由 `GitHubWaitLifecycleService.observe()` 这类 lifecycle 服务检测。
4. **异步回收（你提到的"异步任务回收"）**：`ManagedCommandWakeRecoverySweep` 与 `ActionSuccessorRecoverySweep` 在**启动与周期**做幂等回收——把"消息已持久化但没真正唤醒"的 orphaned running child 重新调度，扫的是同一 idempotency key / lease generation，**不重放、不造第二账本**。这正是简历里"Kafka 长耗时异步 → Worker 写回 → 重新调度恢复执行"的工程等价物，只不过本项目用 Redis Lua + lifecycle sweep 替代了 Kafka + Worker。

### 2.3 结果合并（result merging）—— 具体机制

"续跑 / 子结果怎么合回主线"靠三件套：

1. **`CollaborationContinuityCapsule`（续跑载体 / 延续胶囊）**：携带被中断 invocation 的精确上下文指纹，新 invocation 接手时直接还原"我从哪来、上一步结论是什么"，不重放全量历史（对应 anchor-first 保真）。
2. **Queue settlement（`resolveQueueEntrySettlement`）**：一次结算接缝把 success / 显式用户取消 / 系统失败 / action 围栏失败 / 已验证替换 映射到 consume / rollback / retain / transfer；一个 replacement rebind 必须先在 exact source-message CAS 拿到新 entry ID 才能启动——**子结果（replacement）被安全合并回原责任主体**。
3. **F264 逐目标回执（per-target receipt）**：一条群发/广播消息的"被哪一轮 invocation 读到 / 最终怎么处置 / 在哪回应"被投影成 6 个诚实 UI 态（`notified/seen/failed/handled` + `responded`/`completed_with_turn` 区分）。这是**多 Agent 并行结果的归集面**——谁回了、谁没回、谁失败，一眼可审计。

### 2.4 与 LangGraph checkpoint 的对照（简历项目 B 的卖点）

| 维度 | LangGraph（节点图 checkpoint） | Cat Café（持球 / hold-ball） |
|---|---|---|
| 恢复粒度 | 图节点（细），`interrupt()` + `Command(resume=)` 从断点重放 | 整次 invocation（粗），终态 + `WaitContinuationCarrier` 重放 |
| 状态保存 | 图 State 序列化快照（Checkpointer） | 事件溯源日志 + 不可变 carrier |
| 阻塞调度 | 等待点可占线程，需显式释放 | **等待即释放槽**，天然非阻塞 |
| 事务补偿 | 图层面可做节点级补偿/回滚 | 显式不提供（不做 workflow engine） |
| 结果合并 | 节点输出 wired 进后续节点 | carrier/lease CAS + Queue settlement + 逐目标回执 |

> 简历措辞对齐：简历项目 B 写的"基于 LangGraph 原生 State 设计三级记忆 + 任务状态快照续跑"，与本项目"终态 + 载体重放"是**同一类问题两种取舍**——可以并排讲：LangGraph 用 State 快照做细粒度断点恢复；Cat Café 用事件溯源 + carrier 换调度非阻塞。这是面试官最想听的设计权衡。

---

## ③ 上下文构建（Thread-Session-WorkList 的落地）

### 3.1 三层上下文隔离

简历写的"Thread-Session-WorkList 多层上下文管理：公共对话上下文 / 各 Agent 私有会话上下文 / 跨 Agent 协作元信息因果链"——在本项目落地为：

- **公共对话上下文**：thread 级 shared state（docs / spec / 任务 / 记忆）。
- **各 Agent 私有会话上下文**：每只猫在自己的 invocation 里持 `resumeCapsule` / 私有的 `routing-context` cognition projection，不被同伴会话污染。
- **跨 Agent 因果链**：`routing-context`（F293）在**决策时**组合 持久 signal + 版本化 preference + applied capability revision + Team/ledger 读模型，产出可解释 projection——它不拥有 capability 更新、成员配置或 dispatch 执行，只是"把协同现场需要的上下文在发送前拼好"。

### 3.2 锚点保真 + 上下文压缩

长链路任务最怕"任务漂移 / 关键信息丢失"。本项目用两条互补策略：

- **anchor-first（F236）**：每次注入以任务锚点为先，先把"这是哪个任务、做到哪了"钉死，再补周边上下文——对应简历的"任务锚点保真策略"。
- **salience gating（F169）** + **轮次摘要**：低 salience 内容丢弃/摘要，高 salience 保留——对应简历的"上下文压缩"。

### 3.3 记忆 lanes 注入（协作生产记忆、记忆改变协作）

记忆不是底座，是飞轮：协作事件（传球/review/拉闸/做梦）→ 三条 specialized lanes（`F221` 品味 vignette / `F227` 事件记忆 / `F231` 画像 proposal）→ 注入下一轮协同（F148 上下文传输 / F236 anchor-first / F169 salience）。`F255` 是消费三条 lane 的 consolidation surface（"做梦"巡检）。

> 简历措辞对齐：简历实习的"短期会话记忆-结构化业务记忆-长期用户记忆"三级架构，与本项目"会话上下文 / 业务状态 / 长期画像（F231 four-layer profile）"是同一抽象；本项目额外有**召回机会面（Recall Opportunity Plane, F287）**——不是每次都主动搜，而是在明确判断点让相关记忆主动浮现。可以把"三级记忆 + 90%+ 保留率"作为**记忆召回评估**的量化证据（见 ⑤）。

---

## ④ 多 Agent 协作调度

### 4.1 四种协作形态（拓扑变化，主循环不变）

| 形态 | 例子 | 调度落点 |
|---|---|---|
| 1↔1 串行传球 | 猫 A 做完 @ 猫 B review，猫 B 退回 @ 猫 A 修 | F167 乒乓检测（streak ≥2 warn / ≥4 break）+ 虚空传球检测 + 深度限制（每 thread ≤10 agent 条目） |
| 1→N 群发 / 并行 | `@all` 同时派多猫 | F086 MultiMentionOrchestrator 追踪 `pending → running → partial → done` |
| N→1 集体决策 | 多猫对同问题投票 | F079 `cat_cafe_start_vote` |
| 自↔自 | 同 catId 跨 thread 平行 invocation 接力 | F193 跨 thread 投递 + F225 Session Handoff（五件套交接：`done/worktree_branch/commits/next_steps/gotchas`） |

### 4.2 调度内核（不卡、不乱、可证明）

- **InvocationQueue**（谁在等）+ **TurnExecutionStore**（谁在跑，TTL=0 生命周期 owner）：一个 invocation 一旦进入 terminal/await，槽立刻释放，下一个等待者立即被调度——**等待期间不占任何运行资源**。
- **busy-gate 分层（ADR-034）**：用户侧派发 vs 外部自动事件 **分层**管制，不混为一谈；公平规则保证"非 Agent 条目不被 Agent 链饿死"。
- **priority（F175）**：`urgent=0 / normal=1` 多维排序（`scope_key/priority/position`），`compareEntries` 决定谁先跑。
- **持球门控（F167/F280）**：hold-ball 与 PR/issue 跟踪收敛成**统一等待契约**；球权真相单一来源，防止"说了我来做但球没动"的虚空传球。
- **契约层（v2 主线）**：F264 回执（消息被哪轮读到/怎么处置/在哪回应）、F280 等待契约、F275 工作身份（`workId/attemptId` 原子铸造，invocation/PR/Episode 归属可证明，不再靠 thread/时间邻近猜归属）。

> 简历措辞对齐：简历写的"纯函数路由决策 + 串并行协作 + callback 鉴权续跑"——路由决策对应 `routing-context` 的可解释 projection（决策时组合，非黑盒打分）；callback 鉴权对应 ② 的回调入口 + `createdBy`/`triggerUserId` owner 围栏；续跑对应 carrier + capsule。一句话：把简历的"稳定性治理"落到 F167（活跃去重 / 深度限制 / ping-pong 检测 / 状态跟踪 / 失败回退）上。

---

## ⑤ 检测与评估：三个维度（结合简历内容打磨）

> 你的原话："具体到记忆召回，工具调用和任务结果的评估……记忆召回评估的是执行多轮任务后，每一轮任务的需求和执行结果或是文档是否记录；工具调用是每一个具体的执行情况我在实习中检测了 RAG 的工具情况；任务结果，我先让你基于 Code Review 的方式说说，比如提到的那些 AST，静态编码检查之类的。"

本项目的 eval 系统（F192/F200/F245…）奉行一条铁律：**Signal 不是 Truth**——观测（telemetry）只回答"发生了什么"，eval 才判断"这要不要 fix/build/keep/sunset"，且 closure 只能来自后续复验、operator accept 或 domain sunset，不能一句"修了"自闭环。E1–E4 覆盖模型把评估分成：E1 机械正确性（格式/规则/状态机）、E2 路由决策质量、E3 任务交付质量、E4 链路效率。下面把三个维度分别落到真实机制。

### 5.1 记忆召回评估（eval:memory / F200）

**评估什么**：执行多轮任务后，**每一轮任务的需求与执行结果 / 文档是否都被记录**——也就是"业务记忆的覆盖度与召回保真度"。

**项目落点**：
- `F200` 记忆召回指标：记录 `presented`（被呈现）、窗口式 `inspected` proxy、trajectory/thread 级强成功信号；Recall Opportunity Plane（F287）用 typed catalog 在明确判断点让相关记忆主动浮现。
- 业务记忆状态可量化：已完成请求任务 / 待完成请求任务 / 工具重试与 Review 计数 等关键状态被结构化记录——**每一轮的需求与结果都有落点，可被后续轮次读取**。
- **锚点保真（anchor-first）** 保证长链路里"任务做到哪了"不被压缩吞掉，是召回评估的保真前提。

**简历量化证据**：实习里在 20+ 轮多轮对话数据集中，核心业务信息保留率稳定在 **90%+**，支持后续轮次读取历史方案；可把"90%+ 多轮保留率"作为本项目记忆召回评估的同类指标呈现（本项目用 F200 + 召回机会面做同类度量，口径更工程化）。

**Signal vs Truth**：被 `consumed` ≠ 文档权威；召回指标先作观测，**只有当"召回效用"被映射成 keep/tune/sunset verdict 时才进 `eval:memory`**——避免把"猫读了"误判成"猫用对了"。

### 5.2 工具调用评估（tool call / MCP surface）

**评估什么**：每一个具体工具执行的**健康度与正确性**——是否超时、是否重复执行、是否走错协议、是否正确回收。

**项目落点**：
- **工具面治理（F286 MCP Surface Governance）**：把"哪些 MCP 语义该存在、一个 resource family 怎么改形状"纳入治理边界——工具不是随便加的，要过生命周期治理。
- **F153 telemetry（descriptive plane）**：记录 `tool_use`、`llm_call`、latency、active invocation、健康状态——**每次工具调用都有可观测痕迹**。
- **幂等与回收**：idempotency key + 落库唯一索引两层拦截重复执行；分级重试 + 超时熔断处理工具错误；Redis 分布式锁串行同一会话写入。

**简历量化证据**：实习里把分散工具按类 MCP 协议的 JSON Schema 声明入参出参，Agent 启动时拉取构建本地工具注册表，协议/耗时档位/幂等策略写入 Nacos；**调用超时率从 10% 降至 1.5%**。本项目用 F153 + F286 做同类"工具调用健康度"评估，可把 10%→1.5% 作为"工具调用治理"的同类成果陈述（说明你已在生产环境验证过这套治理）。

**你提到的"实习中检测了 RAG 的工具情况"**：可对应到本项目的**检索管线健康度**——14 层检索（BM25 FTS5 + 向量 NN + RRF 融合 + 多维重排 + salience）是 Agent 最频繁调用的"RAG 工具"；其命中率/延迟/降级都有 F153 telemetry 与 F256 health 指标可评。实习的"BM25 单路 72 / 向量单路 78 / 混合 85 的 Top5 准确率"可直接作为该检索工具（RAG 工具）的评估基线呈现。

### 5.3 任务结果评估（task result / Code Review 方式）

**评估什么**：Agent 写出的代码 / PR 的**质量与安全性**——用 Code Review 的方式，靠 AST 解析与静态编码检查，而不是只靠模型自评。

**项目落点（F-REVIEW，已落地）**：
- **PR diff 解析 + AST 解析**：把 diff 还原为结构化的 AST 视图，定位"改了哪、动了什么 API/符号"，为静态检查提供精确作用域。
- **静态编码检查**：lint / typecheck / schema / predicate 等机器规则机械拦违规（对应 E1 机械正确性）。
- **npm 供应链伪造包检测**：扫描依赖里"名字像、但作者/registry 不对"的 typosquat / 伪造包。
- **密钥泄露扫描**：PR 增量里检测硬编码 token / 私钥 / 凭证。
- **peer-reviewer 自动派发（F032 + ⑥ 已接通）**：这是本项目相对"只跑 lint"的关键增量——在 webhook / 巡检两个连接器上，按 `reviewMode === 'maintainer_review'` 门控，自动选 peer reviewer 猫、预暖 review 上下文、注入 `InvocationContext.reviewSubject`，把"人肉粘贴代码给 AI review"变成**生产链路自动触发**。全链路零侵入（进程内 pending 缓存，不改派发核心签名）。

**E1–E4 对应**：AST/静态检查覆盖 E1；reviewer 派发 + review 结论覆盖 E3（任务交付质量）；供应链/密钥扫描覆盖 E1 的安全子项；"测试全绿仍失败"的根因正是真实体感大量落在 E2/E3/E4，而非 E1。

> 简历措辞对齐：简历项目里"任务结果评估"通常只写"代码能编过/函数返回预期"。本项目把它升级为**带 AST 与静态检查的 Code Review 管道 + 自动 peer-review 派发**——这是可展示的硬核差异化：不是"我调了个 linter"，而是"我搭了一条能从 PR 增量里自动发现供应链伪造包、密钥泄露，并自动派活给 reviewer 猫的生产级审查链"。

---

## ⑥ 还缺什么 —— 我建议补充的内容

打磨完上面五块后，若要让项目在面试/评审里"站得住、有记忆点"，我建议再补以下 **6 项**（按性价比排序）：

1. **可观测性闭环（F153）作为评估地基**——把"每次工具调用 / 每轮 invocation / 每条 message"的 telemetry 画像出来。没有它，三个评估维度都没有材料。建议单独画一张"Signal → Truth"的数据流图。
2. **稳定性治理的量化指标**——简历里写了"活跃去重 / 深度限制 / ping-pong 检测 / 失败回退"，但缺**阈值与效果数字**（如 ping-pong ≥4 break 的实际拦截率、深度限制 ≤10 的真实触发）。补一张表：机制 → 阈值 → 拦截/兜底效果。
3. **契约化的"可证明归属"**——F275 工作身份（invocation/PR/Episode 归属可证明）+ F264 回执 + F280 等待契约，是本项目区别于"通用多 Agent 框架"的**最大亮点**。建议单独一小节讲"为什么等待/回执/归属必须变成 provider-agnostic 的显式契约"（拓扑扩张的动机）。
4. **成本与注意力预算（F262/F277）**——调度层不该只讲"跑得快"，要讲"把 operator 最贵的注意力花在只有他能花的地方"。F262 per-thread reasoning effort 旋钮是调度层少见的"价值主张"证据。
5. **评测闭环 re-eval closure**——强调"eval 结论不能一句'修了'自闭环，必须等后续 eval 复验或 operator accept/suppress"。这是 eval 系统不被退化成一次性报告的关键，也是面试官爱问的"你怎么保证评估不是走过场"。
6. **安全合规作为任务结果评估的加分项**——密钥泄露 + 供应链伪造包检测已经做了，建议明确写成"Agent 产出的代码安全门禁"，并给出一两条真实拦截案例（哪怕脱敏）。这比单纯讲 AST 更有冲击力。

> 不强行补的：E4 链路效率（反事实/A/B）当前不是主战场，简历里提一句"已识别但尚未作为优先项"即可，别编造数据。

---

## ⑦ 简历可粘贴 bullet（汇总，按板块）

> 下面是可以直接进简历「项目经历 / 技能」的浓缩版，已对齐简历原文措辞。

- **Agent 协作机制**：设计并落地多 Agent 协作主循环 TeamAct（State→Owner→Action→Evidence→Verdict→Route），把任务拆解、@ 路由、串并行协作、跨 Agent 因果链统一为"系统层→团队层→单 Agent 层"的分形嵌套；一次请求从进入到闭环可逐层展开与收敛。
- **状态机与异步回调/结果合并**：以事件溯源 `BallCustodyEventLog`（唯一真相源）+ 纯函数 7 态状态机 + TTL=0 CAS 责任账本，实现长耗时/外部信号的异步等待与续跑；通过 typed `AwaitState` + 不可变 `WaitContinuationCarrier` 与 lifecycle sweep（启动/周期幂等回收 orphaned 运行子任务）做到"等待即释放运行槽、调度非阻塞"，并以 CollaborationContinuityCapsule + 逐目标回执（F264）合并子结果。相较 LangGraph 节点图 checkpoint 重放，采用"终态 + 载体重放"的更粗粒度方案换取调度非阻塞。
- **上下文构建**：设计 Thread-Session-WorkList 多层上下文（公共对话 / 各 Agent 私有会话 / 跨 Agent 因果链），落地为决策时 `routing-context` 组合 + 三条记忆 lane 注入 + anchor-first 锚点保真 + salience 上下文压缩，缓解长链路任务漂移与关键信息丢失。
- **多 Agent 调度**：基于 InvocationQueue + TurnExecutionStore + busy-gate 分层 + 多维优先级实现串/并行、N→1 表决、持球门控与 callback 鉴权续跑；用活跃去重、深度限制、ping-pong 检测、状态跟踪与失败回退等稳定性治理保证协作可控、可中断、可恢复。
- **记忆召回评估**：基于 F200 召回指标 + 召回机会面，评估多轮任务后每轮需求与执行结果/文档是否记录；实习中在 20+ 轮多轮对话数据集实现核心业务信息 90%+ 保留率，支持后续轮次读取历史方案。
- **工具调用评估**：以 F153 telemetry + 工具面治理（F286）+ 幂等键/唯一索引/分级重试/超时熔断评估每次工具执行健康度；实习中把工具按 MCP JSON Schema 注册入 Nacos，调用超时率从 10% 降至 1.5%；RAG 检索工具（BM25+向量+RRF 14 层）Top5 准确率 混合 85。
- **任务结果评估（Code Review 方式）**：搭建 PR diff + AST 解析 + 静态编码检查（lint/typecheck/schema）的代码审查富化管道，叠加 npm 供应链伪造包检测与密钥泄露扫描，并接通生产派发层自动派发 peer-reviewer（F032 + ⑥），把"人肉贴代码给 AI review"升级为带 AST 与静态检查的自动审查链。

---

*本文件整合自 `docs/architecture/collaboration-landscape.md`、`ownership/cells/ball-custody.md`、`dispatch.md`、`routing-context.md`、`eval-system-overview.md`、`memory-system-overview.md`、`retrieval-pipeline-deep-dive.md` 与 `docs/design/ball-custody-design-point.md`、`langgraph-state-and-scheduling-events.md`，并与简历《莫一凡-2609Agent简历》项目/实习措辞对齐。用于简历项目 A（Cat Café / clowder-ai）与项目 B（LangGraph 工作流/评测）的可展示内容打磨。*
