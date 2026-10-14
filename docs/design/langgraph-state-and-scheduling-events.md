---
title: LangGraph 状态定义与状态驱动调度事件设计点
summary: 把多智能体异步运行时（持球 / await / 续跑）的语义映射到 LangGraph 的真实机制——TypedDict 状态 + Annotated reducer 实现事件溯源式追加真相，add_conditional_edges 实现可执行性闸门，interrupt/Command 与 send() 实现状态驱动的调度事件与续跑。
tags: [langgraph, state-graph, state-schema, scheduling-event, interrupt, checkpoint, design-point]
---

# LangGraph 状态定义与状态驱动调度事件设计点

> 目标：在 LangGraph 框架内，用"图状态 + 状态转移触发的调度事件"表达多智能体运行时里的长耗时等待、异步续跑与优先级调度。可作为简历项目 B（LangGraph 工作流/评测）的设计说明，并与 clowder-ai 的持球模型做对照。

## 1. 设计目标（与持球模型对齐的契约）

| 需求 | LangGraph 表达 |
|---|---|
| 责任真相单一来源 | `StateGraph` 的 typed state 即唯一可变真相；reducer 是唯一写入入口 |
| 等待不占运行槽 | `interrupt()` 挂起当前 graph run，checkpointer 持久化该点快照，线程/进程释放 |
| 续跑确定性 | 续跑载体（`WaitContinuationCarrier`）存于 state；`Command(resume=...)` 或新 graph run 携带它重入 |
| 可执行性闸门 | `add_conditional_edges` 按 state 路由：非终态/await 才进入执行节点，否则走 terminal |
| 幂等边界 | reducer（状态变更唯一入口）+ `thread_id`/`idempotencyKey` 去重 |
| 优先级调度 | state 内含 `priority`/`scope_key`/`position`；外部调度器读 state 排序后 `send()` 到目标节点 |

## 2. 状态定义（StateGraph + TypedDict + Annotated reducer）

LangGraph 的状态是图的**唯一可变真相**，所有写入都经由 reducer 函数。这里用 reducer 实现"事件溯源式追加"——状态不直接被覆盖，而是把新事实 `reduce` 进旧状态，等价于持球模型的 `BallCustodyEventLog` append + `BallCustodyProjector.apply`。

```python
from typing import TypedDict, Annotated
from langgraph.graph import StateGraph, START, END

def _append_events(old: list, new: list) -> list:
    # 追加式真相源：Event Log 唯一写入入口，绝不覆盖历史
    return old + new

def _merge_custody(old: dict, new: dict) -> dict:
    # owner-generation fence：新 owner 必须显式带 generation，否则沿用旧值（fail-closed）
    if new and new.get("generation", -1) > old.get("generation", -1):
        return new
    return old

class AgentState(TypedDict):
    thread_id: str
    scope_key: str                 # threadId:userId —— 每用户 FIFO 桶
    priority: Annotated[int, lambda a, b: min(a, b)]   # PRIORITY_RANK: urgent=0, normal=1
    position: int                  # 同用户拖拽顺序
    ball_holder: Annotated[dict, _merge_custody]       # 谁持有执行权（owner-generation fence）
    await_state: dict | None       # typed AwaitState：owner fence / expiresAt / 一次性消费谓词
    continuation_carrier: dict | None                  # WaitContinuationCarrierV1（不可变续跑载体）
    events: Annotated[list, _append_events]            # 事件溯源日志（append-only）
    status: str                    # queued | running | awaiting | succeeded | failed | canceled
```

要点：
- **reducer 即幂等边界**：`events` 用 `_append_events` 只增不改；`ball_holder` 用 `_merge_custody` 把"owner fence + generation"作为 CAS，旧 generation 的写入被拒绝——对应持球模型的 `ActionSuccessorLease` TTL=0 CAS。
- **状态定义可执行性**：`status` 不在 `{queued, awaiting}` 时，`add_conditional_edges` 不会把它路由进执行节点（闸门）。

## 3. 状态机守护（可执行性闸门）

持球模型用纯函数状态机管 7 态球生命周期（`TERMINAL_STATES` 禁转移）。在 LangGraph 里，这张"状态机"就是 **conditional edges 的路由函数**：

```python
def route_by_status(state: AgentState) -> str:
    # 可执行性闸门：只有合法状态能进入执行/续跑节点
    if state["status"] == "awaiting" and state.get("continuation_carrier"):
        return "resume_execution"     # 带续跑载体 → 续跑
    if state["status"] == "queued":
        return "run_execution"        # 新任务 → 首次执行
    if state["status"] in ("succeeded", "failed", "canceled"):
        return END                    # 终态禁转移
    return END                        # 兜底 fail-closed
```

等价于 `invocation-state-machine.ts` 的 `isValidTransition` + `TERMINAL_STATES`：转移只允许在状态机显式允许时发生，从终态再转移一律拒绝。

## 4. 中断与续跑（interrupt / Command）

这是与 clowder-ai 持球模型**最关键的分歧点**，也是简历里值得讲清的"取舍"：

- **LangGraph 原生做法（checkpoint 重放）**：在需要等待外部信号的节点调用 `interrupt(payload)`。LangGraph 把**当前图状态快照**写入 checkpointer，挂起当前 run，释放线程。外部信号到达后 `graph.invoke(Command(resume=signal), config={"configurable": {"thread_id": ...}})`，执行从 `interrupt()` 那一行**原处续跑**——这就是你提到的"节点图 checkpoint 能恢复到指定信息上"。

```python
def wait_for_signal(state: AgentState):
    signal = interrupt({"await_state": state["await_state"]})
    # —— 上面这一行就是断点；resume 后从这里继续 ——
    state["continuation_carrier"] = build_carrier(state["await_state"], signal)
    return {"status": "running", "events": [_evt("signal_received")]}
```

- **持球模型做法（终态 + 重放）**：不挂起，而是跑到终态、持久化 `AwaitState` + 不可变 `WaitContinuationCarrier`，然后**重新入队一个全新 invocation** 携带 carrier 从头执行。粒度更粗，但规避"快照过期/并发改上下文"的复杂度。

> 简历写法上的关键区分：**LangGraph 是"暂停 + 从断点重放"，持球模型是"终态 + 从载体重放"**。前者恢复粒度细（节点级、可做补偿），后者调度非阻塞更强（等待即释放槽、无运行资源占用）。

## 5. 状态调度事件（state → event → re-enqueue）

"状态驱动调度事件"指：**某次状态转移发生后，由该转移派生出一个调度事件，交给外部调度器决定何时重新入队**。这是把持球模型里 `InvocationQueue`（谁在等）/ `InvocationTracker`（谁在跑）/ `GitHubWaitLifecycleService.observe()` 的语义搬进 LangGraph。

```python
def emit_schedule_event(state: AgentState):
    # 只有进入 awaiting 才派生调度事件；running/terminal 不派生
    if state["status"] == "awaiting":
        evt = {
            "kind": "await_persisted",
            "scope_key": state["scope_key"],
            "priority": state["priority"],
            "continuation_carrier": state["continuation_carrier"],
            "expires_at": state["await_state"]["expires_at"],
        }
        # fire-and-forget 给外部调度总线（不阻塞主流程，对应 community-auto-tracking 的"副作用不放 projector"）
        scheduler_bus.publish(evt)
    return {}
```

调度器消费事件后：
- 按 `compare_entries(scope_key, priority, position, created_at)` 多维排序（对应持球模型 `compareEntries`）；
- 用 `send()` 把续跑任务**动态派发**到指定 agent 节点（LangGraph `send` 支持把特定输入发给特定 node，等价于 `InvocationQueue` 释放槽后调度下一个等待者）。

```python
from langgraph.types import Send

def dispatch_waiters(pending: list[dict]) -> list[Send]:
    # 等价于 InvocationQueue 释放一个槽后，按优先级调度下一个 awaiting 任务
    pending.sort(key=lambda e: (e["priority"], e["position"]))
    return [Send("resume_execution", {"continuation_carrier": e["continuation_carrier"]})
            for e in pending]
```

调度非阻塞的核心：**`awaiting` 状态不占 `running` 槽**——`InvocationTracker` 只数 `running`，`InvocationQueue` 只数 `awaiting/queued`，二者解耦，等待期间运行资源为 0。

## 6. 幂等边界

- **reducer 唯一入口**：所有状态写入都走 `Annotated` reducer（`_append_events` / `_merge_custody`），业务代码不直接改 state——对应 `InvocationRecordStore.update()` 的 `isValidTransition` + CAS `expectedStatus` 双守卫。
- **请求级去重**：`idempotency_key = f"{thread_id}:{user_id}:{key}"`，5min TTL，作为第一道防线（与本项目一致）。
- **一次性消费**：`await_state` 的 `matched_predicate` 只能 CAS-consume 一次（对应 F280 one-shot consume），重复信号 fail-closed。

## 7. 与 clowder-ai 持球模型对照（简历项目 B 用）

| 维度 | LangGraph（节点图 checkpoint） | clowder-ai（持球 / hold-ball） |
|---|---|---|
| 恢复粒度 | 图节点（细），可从断点重放 | 整次 invocation（粗），终态 + 载体重放 |
| 状态保存 | 图 State 序列化快照（Checkpointer） | 事件溯源日志 + 不可变 carrier |
| 中断原语 | `interrupt()` + `Command(resume=)` | 终态 + `AwaitState` + 重新入队 |
| 阻塞调度 | 等待点可占线程，需显式释放 | 等待即释放槽，天然非阻塞 |
| 事务补偿 | 图层面可做节点级补偿/回滚 | 显式不提供（不做 workflow engine） |
| 状态→事件 | `add_conditional_edges` + `send()` + 外部 bus | `InvocationQueue`/`Tracker` + lifecycle observe |

## 8. 简历可粘贴 bullet（项目 B）

> **LangGraph 状态定义与状态驱动调度事件设计**：在 LangGraph `StateGraph` 中以 `TypedDict` + `Annotated` reducer 定义多智能体异步状态（owner-generation fence、append-only 事件日志、typed `await_state` 与不可变续跑载体），reducer 作为唯一写入入口承载幂等边界；用 `add_conditional_edges` 按 `status` 实现可执行性闸门（终态禁转移），用 `interrupt()`/`Command(resume=)` 实现节点级断点续跑，并将"进入 awaiting 状态"派生为调度事件，由外部总线按 `scope_key/priority/position` 多维排序后经 `send()` 动态派发续跑任务。对比 clowder-ai 持球模型的"终态 + 载体重放"方案，明确两者在恢复粒度（节点 vs 整次调用）、阻塞性与事务补偿上的 trade-off。

---

*本设计点基于 clowder-ai 的 `docs/architecture/ownership/cells/ball-custody.md`（canonical F167/F233/F254/F280）与 `docs/design/ball-custody-design-point.md` 的语义，映射到 LangGraph 机制；用于简历项目 B（LangGraph 工作流/评测）的设计说明。*
