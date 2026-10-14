---
title: Ball Custody（持球）中断-续跑设计点
summary: 多智能体运行时中"长耗时/外部信号等待"的中断与续跑模型——以事件溯源的 AwaitState + 不可变续跑载体（WaitContinuationCarrier）代替 LangGraph 式节点图 checkpoint 重放，实现调度器非阻塞、等待不占运行槽。
tags: [interrupt, resumability, async, scheduler, event-sourcing, idempotency, design-point]
---

# Ball Custody（持球）中断-续跑设计点

> 适用场景：多智能体（Agent-as-subprocess）运行时中，某次调用需要等待长耗时工具、人工确认或外部 webhook 才能继续；系统不能在等待期间阻塞调度队列，也不能让"等待"白白占用运行资源。

## 1. 要解决的问题

- **工具不在框架内执行**：Agent 是外部 CLI 子进程，框架本身不跑工具，因此不存在"在函数中途挂起、保留现场、事后从断点继续"的语义。
- **等待不能占槽**：一个 invocation 在等外部信号时，不能占着运行槽，否则调度器被卡住、别的任务饿死。
- **续跑要可靠、可重放、可校验**：外部信号到达后，系统要能确定性地"接着干"，且不能因为重复信号、崩溃恢复而产生重复副作用或伪造的执行权。

## 2. 核心模型：持球（hold-ball），而非节点图 checkpoint

本项目**不**采用 LangGraph 那种"把整张 State 图 checkpoint 下来、下次从保存的节点重放"的做法，而是用一个更粗粒度但更简单的模型：

1. **一次 invocation 跑到一个干净的终态**（terminal state），而不是挂起。
2. 终态前持久化一个 **typed `AwaitState`**（携带 owner-generation 围栏、过期时间、匹配谓词的一次性消费语义）。
3. 同时产出一个 **不可变的 `WaitContinuationCarrierV1`**（续跑载体）——它只描述"谁被授权续跑、续跑什么"，**不能创建/续期/完成/重试一次等待**，也不能被当作新的执行权或子调用 lease。
4. 外部信号（webhook / 定时器 / 人工回调）到来 → `GitHubWaitLifecycleService.observe()` 等 lifecycle 服务检测到 → **重新入队一个全新的 invocation**，这个新 invocation 携带 `waitContinuationCarrier`，按载体指定的 continuation 直接执行。

一句话：**终态 + 消息重放 + 续跑载体门控**。没有图状态快照，没有 workflow engine，每次续跑都是"带着上下文信息重新执行一次"。

## 3. 关键机制

- **责任真相单一来源（事件溯源）**：`BallCustodyEventLog` 是 append-only 的唯一真相源；`BallCustodyProjection` 是可重建的投影（rebuild = replay，无漂移）。严格禁止引入第二个 canonical store。
- **状态机守护生命周期**：纯函数状态机执行 7 态球生命周期（active/blocked/parked/dead/void/zombie/resolved + `new`），全 event × state 穷举测试（INV-10）。
- **幂等只在变更边界做**：`ActionSuccessorLease`（TTL=0 CAS）作为责任对象；完成判定只允许 `recordCompletionCandidate → resolveCompletion → commitCompletionVerdict(verified)`，且**只接受机器域证据**（`queue:` / `invocation:` / `response:` / 人类文本都不算真相）。所有写操作都是状态转移，所以幂等集中在唯一的状态变更入口。
- **调度器永不阻塞**：`InvocationQueue` 只管"谁在等"，`InvocationTracker` 只管"谁在跑"。一个 invocation 一旦进入 terminal/await，它的槽立刻释放，下一个等待者立即被调度——等待期间不占用任何运行资源。
- **注意力/新鲜度独立事件流**：`FreshnessAttentionEventLog` + typed `causal.triggerMessageId` 做同波次兄弟消息抑制（same-wave sibling suppression），**不靠时间窗、NLU 或文案分类**。

## 4. 与 LangGraph checkpoint 的对比

| 维度 | 本项目（持球 / hold-ball） | LangGraph（节点图 checkpoint） |
|---|---|---|
| 恢复粒度 | 整次 invocation（粗） | 图节点（细） |
| 续跑方式 | 终态后新 invocation + 续跑载体重放 | 从保存的图状态快照在指定节点重放 |
| 状态保存 | 事件溯源日志 + 不可变 carrier | 图 State 序列化快照 |
| 阻塞调度 | 否（等待即释放槽） | 取决于实现，易在等待点占槽 |
| 事务补偿 | 显式不提供（KD-4：只读观测优先，不做 workflow engine） | 图层面可做节点级补偿/回滚 |
| 适用前提 | Agent 为外部子进程、框架不执行工具 | 框架在同一进程内驱动图执行 |

## 5. 设计取舍（为什么选更粗粒度）

- **简单性 > 细粒度恢复**：多智能体运行时里，图 checkpoint 重放要处理"快照是否过期、上下文是否被并发修改"等复杂问题；持球模型干脆每次从终态 + 载体重新执行，规避快照失效。
- **调度非阻塞是硬约束**：等待必须释放运行槽，这比"能从任意节点恢复"更影响系统可用性。
- **不追求 exactly-once 唤醒**：明确只做 best-effort 投递 + 可容忍的重复（重复由 carrier/lease 的 CAS 去重），不引入重量级唤醒事务。

## 6. 简历可用版本（可直接粘贴）

> **持球（Ball Custody）中断-续跑模型**：为 Agent-as-subprocess 运行时设计异步等待与续跑机制。invocation 运行至终态后持久化 typed `AwaitState` 与不可变 `WaitContinuationCarrier`；外部信号（webhook/定时器）经 lifecycle 服务重新入队一个携带续跑载体的全新 invocation。相较 LangGraph 的节点图 checkpoint 重放，采用"终态 + 消息重放 + 续跑载体门控"的更粗粒度方案，换得调度器永不阻塞、等待不占运行槽；以事件溯源日志为唯一责任真相、幂等集中在状态变更边界，避免快照失效与重复副作用。

---
*本设计点提炼自 `docs/architecture/ownership/cells/ball-custody.md`（cell: ball-custody，canonical features F167/F233/F254/F280）。*
