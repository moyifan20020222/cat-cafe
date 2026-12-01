# 四个关键框架组件的职责划分（整理版）

> 组件名对应真实代码：AgentRouter / WorklistRegistry / QueueProcessor（你简历里的 InvocationQueue）/ SessionChainStore。
> 另有一层贯穿全局的 **BallCustody（球权 / 任务状态机）**，是 Idle / Zombie 与责任归属的真正归属，必须一并讲。

## 先纠正三处容易讲错的点

| 你的原表述 | 真实情况 |
|---|---|
| Router 还会判断 Agent 的执行状态 | ❌ Router 只判断**路由（WHO）**；执行状态由 QueueProcessor + BallCustody 跟踪 |
| InvocationQueue 负责判断调用是否 Idle / Zombie 等无效状态 | ⚠️ 部分对。队列会 `reconcileZombies` 回收僵尸，但 **Idle / Zombie 是 BallCustody 的状态**，不是队列条目的状态；队列核心是"何时执行" |
| WorkList 负责判断这多 Agent 协作的调度内容 | ⚠️ Worklist 记录"协作链成员 + 乒乓护栏"，但通用"调度（何时跑）"是队列的事 |

---

## 四个组件的真实职责

### 1. AgentRouter —— 路由（WHO）
- 解析 @提及 / 意图，决定"这条消息 / 请求由哪个猫处理"。
- 意图分支：`ideate + 多猫 → 并行`（routeParallel）；`execute / 单猫 → 串行`（routeSerial）。
- **不持有执行状态**，只做"WHO"决策；Session 管理委托给 SessionManager。
- 一句话：入口的判断层，把请求分发给正确的猫。

### 2. WorklistRegistry —— 协作链登记（A2A 统一，F27 + F108）
- 每个 invocation 一个 worklist，记录：
  - 目标猫清单 `list`、`parentInvocationId`（父调用 ID，做并发隔离 F108）
  - `a2aFrom`（谁 @ 的）、`a2aTriggerMessageId`（哪条消息触发）
  - `a2aCount`（A2A 深度，防无限链）、`streakPair`（乒乓护栏）
- 你简历里"记录协作信息、父 Agent ID"——**对，就是它**。
- 还跑**乒乓护栏**（F167）：同对 A↔B 往复 ≥4 直接 block、≥2 warn，防循环调用。
- 一句话：记录"这次协作链里**有哪些猫、谁派的、父子关系**"。

### 3. QueueProcessor（你简历里的 InvocationQueue）—— 执行队列 · 忙门控调度（WHEN）
- 持有 `processingSlots`（每 `threadId + catId` 一个执行槽），**busy-gate**。
- `tryAutoExecute`：槽一空，从队列取下一个排队 invocation 执行。
- `hasActiveOrQueuedAgentForCat`：判断某猫当前是否在跑 / 排队。
- `reconcileZombies`：检测并收敛"僵尸"调用（Zombie 在这里被回收，但状态**定义**在 BallCustody）。
- 核心：决定"这个调用**何时**真正执行"（资源调度），**不是**判断状态类别。
- 一句话：执行资源的调度层，按槽位把排队请求变成实际运行。

### 4. SessionChainStore —— 会话链（单猫上下文持久化 / 续跑）
- 每个猫**自己**的会话链：封口（seal）、压缩（compress）、运行时会话轮转、续跑胶囊（continuityCapsule）。
- 负责"这个猫的对话历史 / 上下文怎么存、怎么断点续跑"。
- 它和"多 Agent 协作调度"是**正交**的两件事：一个是单猫上下文持久化，一个是跨猫协作编排。
- 一句话：单猫维度的上下文记忆与可恢复性。

---

## 缺失的第 5 层：BallCustody（球权 / 任务状态机）

你提到的 **Idle / Zombie 的真正归属**在这里：
- 8 态纯函数状态机：`new / active / blocked / parked / dead / void / zombie / resolved`。
- `task.idle_long → zombie`；僵尸由队列 `reconcileZombies` + lifecycle sweep 回收。
- 还管"责任归属真相"：谁持球、谁该结算（`ActionSuccessorLease` / 持球门控的底座）。

讲架构时，这四个 + BallCustody 才是完整闭环：
**Router（WHO）→ Worklist（链成员）→ Queue（WHEN 执行）→ Session（单猫上下文）→ BallCustody（状态真相 + 责任归属）**。

---

## 简历 / 口述一句话总括

> "一次请求进来：AgentRouter 决定由哪个猫处理（WHO），WorklistRegistry 记录这条 A2A 协作链的成员与父子关系，InvocationQueue（队列处理器）按执行槽忙门控决定何时真正执行（WHEN），SessionChainStore 负责每个猫自己的会话上下文持久与续跑；贯穿全程的 BallCustody 状态机维护每个任务 / 持球的状态真相与责任归属（含 idle→zombie 的僵尸回收）。"
