---
feature_ids: [F303]
related_features: [F153, F188, F302, F254]
topics: [agent, tool-call, observability, error-taxonomy, receipt]
doc_kind: spec
created: 2026-11-19
description: "把工具调用的 intent/outcome 两阶段收敛成一张回执：六个可观测执行状态 + 每条工具自适应的时间预算 + 证据指针，替代 ok/error/unknown 三态，让「交出去但没回来」成为一个显式状态而不是待猜的未知。"
description_source: human
description_author: operator
---

# F303: 工具执行回执（Tool Execution Receipt）

> **Status**: done（P1 投影层） | **Owner**: operator | **Priority**: P1
>
> 起点：operator 要求「先做回执，把工具的执行状态也区分开来」。

## 1. 为什么三态不够

现有工具面只会说三个词：`ok | error | unknown`（`MessageStore.StoredToolEvent.status`、
`ToolSpanTracker.ToolResultStatus`）。这三个词表达不了最需要决策的那一态：

> **调用交出去了，结果再也没回来。**

在这一态下，调用方只有两个错误选项：

- 当成失败 → 重跑，可能把已经落地的副作用做第二遍（转账、发消息、写文件）。
- 当成成功 → 继续，带着一个不存在的返回值往下走。

F302 的 `eval-tool-extract` 已经能配对 intent/outcome，并诚实地把未配对的调用记成
`status: 'pending'`、`ms: null`；缺的是**把它上升为一份带状态的正式回执**，以及
**区分「还没回来」和「永远不会回来」**。

## 2. 定位：回执是 transcript 的投影，不是新日志

三条 repo 家规决定形状：

1. **不建第二真相源**（LL-099）。回执从 `events.jsonl` 派生，只存指针与计数，不存结果正文。
   同日 `ToolEventLog` 已证明遥测日志不能当回执：TTL + summary 截断 1000 字符 + 非事务，
   最需要证据的时候证据已经过期。
2. **不判断，只索引**。回执回答「这一调用处于什么状态、证据在哪」，不回答「要不要重试」；
   处置由 `ErrorKind` 的 `dispositionOf()` 给出。
3. **不做没有生产者的枚举**。仓库里已有 `TurnExecutionKind = 'sub_agent'` 这种死枚举当反例。

## 3. 六个状态，每一个都能指出证据

| 状态 | 含义 | 证据 | 判定依据 |
|---|---|---|---|
| `pending` | 有 intent，无 outcome，且 invocation 可能还会产出 | `intentEventNo` | 未封盘 transcript / live |
| `succeeded` | outcome 到达且说成功 | `intentEventNo` + `outcomeEventNo` | `toolResultStatus='ok'`，或未报状态但结果存在 |
| `failed` | outcome 到达且说失败 | 同上 | `toolResultStatus='error'` 或 `is_error=true` |
| `declined` | outcome 到达，说这调用**从未获授权执行** | 同上 + `declineReason` | `toolResultErrorCode` 有值 |
| `indeterminate` | outcome 到达但没给可用判决 | 同上 | `toolResultStatus='unknown'` |
| `orphaned` | invocation 结束，outcome 永远没来 | `intentEventNo`，`outcomeEventNo=null` | 已封盘 transcript |

`pending` 与 `orphaned` 必须分开，因为两者授权相反的动作：**等**，还是**先探测再动**。

同时保留 `statusSource`：

- `reported` — provider 说的。
- `assumed` — provider 什么都没说，按 F302 既有约定记成功；回执把这个假设标出来，可单独计数。
- `none` — 根本没有 outcome。

### `declined`：只在有真实生产者之后才加

第一版明确不写这个状态，理由是「没有结构化拒绝回执，先加就是死枚举」。这个判断条件是
**生产者存在**，不是「拒绝不好区分」。后来发现生产者一直在：`codex-event-transform.ts`
对 MCP 调用会写 `toolResultErrorCode`，而且判定依据是**宿主能力**而不是结果文本——
`classifyCodexGithubAppApprovalFailure` 要求 `approvalSurface` 存在、限定 GitHub App 工具、
匹配上游精确字面量。所以这里缺的是索引，不是信号。

关键差别在于：provider 只有 `error` 这个词可用，但**这个调用根本没有跑**，副作用一定没发生。
把它记成 `failed` 会同时错两件事——归因（不是工具坏了）和授权（重试一个已经被拒绝的动作）。

`declineReason` 只有两个值，因为它对应两种真实处置：

| 原因 | 谁做的决定 | ErrorKind | 处置 |
|---|---|---|---|
| `user_rejected` | 人，在交互面上说不 | `refused` | `notAFailure=true`，不进失败率分母 |
| `confirmation_unavailable` | 没人做决定，宿主没有确认面 | `contract` | 补上确认面就能重试一次 |

把这两个并成一个 `declined` 状态而不带原因，就等于在回执层重复它要消除的那种扁平化。
缺原因时映射为 `unknown`——「有人拒绝了」和「没人被问过」不能靠默认值二选一。

### 仍然不做的两个状态

| 没做 | 原因 |
|---|---|
| `dispatched` | transcript 里 `tool_use` 在进程启动前后都会出现，没有任何一层记录交接点。声称能分辨就是编造。 |
| `expired` | 需要 deadline，而 transcript 不带 deadline。没有证据支撑的「超时」只是把 `pending` 换个名字。 |

## 4. 与 ErrorKind 的关系（回答「运行时面能不能也细分」）

可以细分，但**细分放在 `code`，不放在 `kind`**。

- `kind`（9 个）是处置：要不要重试、要不要先探测、算不算失败。它必须少而稳定。
- `code` 是来源层自己的原话：`exit_2`、`spawn_failed`、`toolUseId` 级原因。
- `layer` 是发生位置。

如果给每个来源都开一个 `kind`（`tool_error` / `runtime_timeout` / `mcp_error`），两个字段
就在说同一件事，`kind` 的处置语义被稀释，重试策略也会被钉死。

映射表（`agent-error-kind.ts`）：

| 回执状态 | ErrorKind | 处置 |
|---|---|---|
| `pending` | （无） | 仍在跑，不是错误；给出 kind 会授权对飞行中的工作做重试 |
| `pending` + 超预算 | `absent` | 存活性未知，先探测；`retryable=false` |
| `succeeded` | （无） | — |
| `failed` | `semantic` | 把 stderr/证据交给模型自己修，不直接转人工 |
| `declined` | `refused` / `contract` | 按 `declineReason` 分：人拒绝→不算失败；宿主无确认面→修前置条件后重试一次 |
| `indeterminate` | `unknown` | 有信号但推不出结论 |
| `orphaned` | `side_effect_unknown` | `retryable=false`、`probeRequired=true` |

**账本不动。** `eval_run_tools.errorCount` 仍然按 provider 的原话计数——被拒绝的调用在那里
依然是 error。理由是历史可比性：静默改一个已经写进账本、且被 baseline case 引用的指标，
会让所有过去的数字失去参照。回执负责把拒绝单独摘出来，账本负责记录当时听到的词；
要算「真实工具失败率」的人用 `dispositionOf(kind).notAFailure` 去减。

运行时面同理：超时→`absent`（存活性未知）、进程意外退出→`unknown`、spawn 失败→`structural`、
主动取消→`refused`、状态丢失→`contract`、资源耗尽→`quota`。这些是 `code` 的取值，
不是新的 `kind`；每条只有在**出现真实生产者**时才进映射表，`Record<源类型, ErrorKind>` 的
穷举声明会强制在编译期做决定。

## 5. 时间轴：按工具自适应的预算

一个全局超时两头都不对：30s 对 `Read` 太宽，对一次测试太紧。所以预算按 **toolName** 从同一
窗口的观测分布里派生，这是唯一知道「这个工具在这里通常要多久」的来源。

派生规则（`tool-latency-budget.ts`）：

| 规则 | 取值 | 为什么 |
|---|---|---|
| 分位 | p90 | 均值会让一次失控调用拉高此后所有调用的限额 |
| 倍数 | ×4 | p90 按定义忽略长尾，×4 留出余量，同时仍能抓住一个数量级的挂起 |
| 下限 | 500ms | 3ms 的工具不该被 12ms 预算约束，一次 GC 抖动就会超 |
| 上限 | 1h | 病态队列不能派生出永不触发的限额 |
| 最小样本 | 10 | 少于 10 条不是队列，是噪声；此时诚实的答案是「没有预算」，不是一个带小数点的数字 |

关键一条：**被判定的调用不参与自己的基线**。否则挂起的那次会抬高本该抓住它的分位——
10 个样本时 p90 就是第二大的值，一次挂起会躲在自己后面。

### 为什么不是 `expired` 状态

时间只能证明「这次比同类慢」，不能证明「这次失败了」或「这次不会回来了」。

- **仍在跑 + 超预算**：调用可能马上返回。判成 `expired` 会把一个健康的慢调用记成死亡，
  并授权重试一个还在飞行中的副作用——这正是回执存在的理由。
- **已封盘 + 超预算**：本来就是 `orphaned`。时间只说明「它有的是时间却没回来」，这让
  「先探测」比「继续等」更该做，但不改变它是什么。

所以预算是一条**正交的轴**（`ToolReceipt.budget`），不是状态。它改变的是处置：
`pending` + `exceeded` → `absent`（先探测），而不是 `null`（继续等）。

唯一能让 `expired` 成为事实的情况，是**有截止时间真的终止了这次调用**。仓库里确实有硬超时，
但它在 invocation 级（`CLI_TIMEOUT_MS × 2`），终态写在 `turnExecutionStore` 的
`terminalReason: 'invocation_timeout'`，transcript 里没有逐工具的截止事件。要加 `expired`，
得先让终止方把「因为 deadline 杀了它」写进工具事件——那才是生产者；否则只是又一次死枚举。

### 读法

- `budget: null` = 没有基线，不是「准时」。
- `budget.exceeded` = 超过同类 p90×4，且不低于 500ms。
- `orphaned` 不计算 `elapsedMs`：invocation 在未知时刻结束，`now - intentAt` 报的是
  「开始了多久」，不是「跑了多久」。

## 6. 静默轴：心跳看门狗

预算回答「它该动多久」，是业务属性——`Read` 3ms 和一次测试 3min 没有共同尺度，必须逐工具派生。
心跳回答「它还在动吗」，是工程属性——「多久没动静算卡住」对所有工具是同一个量级。两者正交，
谁都不能替代谁：只有预算，会把一个持续输出、跑了 8 分钟的健康工具判死；只有心跳，会把一个
每 100ms 上报进度的死循环当成健康。

### 只取两种信号

| 信号 | 来源 | 能回答 | 为什么取/不取 |
|---|---|---|---|
| 进度心跳 | ACP `tool_call_update`、MCP `notifications/progress` | 在推进，且卡了多久 | 取。这是唯一带因果归属的证据 |
| 进程心跳 | 子进程 CPU 采样（`busy-silent` / `idle-silent`） | 在算还是死锁 | **暂不取**。执行链没有暴露「本次调用对应的 PID」，声明它只会让每个调用都显示「未测」 |
| 事件流心跳 | stream 是否还有新事件 | 整条链路是否还有气息 | 不能当工具心跳：LLM 思考期同样静默，会误杀 |

所以能力位只有 `progress | none` 两档，`none` 不是缺陷而是诚实：**没有承诺过要说话的通道，
沉默不构成证据**。

### 静默 ≠ 停滞

`pnpm test` 静默三分钟是正常的，`Read` 一个 2MB 文件全程静默。因此判定必须同时满足四条，
缺一条就不判：

1. `expectsProgress` —— 该通道承诺过进度；
2. `trusted` —— 这个工具确实说过话：本调用报过进度，或同一批扫描里有人听它说过。
   **从没被听过的工具不判**：第一次沉默只能说明我们还不了解它，不能说明它卡住了。
   这类调用记为 `unsignalled`——是观测，不是结论，更不算失败；
3. 状态未结束 —— 已结束的调用有答案了；`orphaned` 只有在**已知 invocation 结束时刻**时才有窗口，
   因为「结束前它沉默了多久」是事实，「结束到现在多久」不是；
4. `quietMs > threshold` —— 说过话的看 `silenceMs`（距最后一次进度）；没说过的、但已取信的看
   `sinceStartMs`（活了多久一句话没说）。两者不能混用，否则一个爱说话的工具会看起来「安静了五分钟」。

`silenceMs` 用严格大于，阈值本身不算卡住，边界因此稳定。

`silenceMs` 在从未报过进度时是 `null`，而不是从 `intentAt` 算起的年龄。把年龄叫成沉默，正是这一轴
要避免的那种混淆：沉默以开口为前提，没开过口只有年龄。`sinceStartMs` 同时暴露，所以「活了 273s
一句话没说」仍然看得见，只是不叫 silence。

静默窗口的远端分两种：`pending` 用扫描时钟，`orphaned` 用 invocation 的 `endedAt`。这和预算的
规则刻意不同——预算要问「跑了多久」，所以 orphaned 算不出来；静默要问「安静了多久」，
只要知道结束时刻就能算。封盘 transcript 因此也能判，不必只能 `--live`。

### 先取信，再判静默

信任是**批次事实**，不是配置：扫描窗口内该工具只要有一次调用报过进度，就算取信；一次都没有，
就全员 `unsignalled`。这样做的理由只有一条——

> 一个从不发心跳的工具，只要被声明为「应该发心跳」，就会被判卡住。

实测能复现：`Bash` 有 2 条进度、静默 254s 判卡住；`Read` 一条都没有、静默 273s 同样被判卡住。
两条调用的 `progressCount` 是 2 和 0，数据早就能区分，只是判定没用它。

代价是明确的：新工具接入后要跑一段时间才具备看门狗能力。这个代价可以接受，因为误报会毁掉整个
指标的信任，而漏报只是少一个信号。CLI 上 `unsignalled=N` 与 `stalled=N` 并列打印，
`awaiting-first 273s (untrusted)` 标在行尾——「还没法判」必须看得见。

### 生产者与成本

`acp-event-transformer.ts` 原本把非 final 的 `tool_call_update` 显式丢弃（F197 KD-5：不能让
UI 重复 pending）。现在改为产出 `tool_progress`：仍不重复 `tool_use`，但把时间留下来。
按 `toolUseId` 节流 2s，且**只留时间戳不复制正文**——回执要知道「最后一次说话是什么时候」，
不需要知道它说了什么。

`eval-tool-extract.ts` 另外承认一种历史数据：provider 对同一 id 重发 `tool_use`（它没有别的
进度词汇），这在配对逻辑里本来就是同一调用，现在同时被计为一次心跳。

### 处置

`stalled` 优先于 `budget.exceeded`：前者是「这个调用自己不再说话」，后者是「比同类慢」，
前者是事实，后者是比较。两者都落到 `absent`——都不能证明副作用没落地，所以下一步都是
先探测，而不是重试。

### 边界与风险

- **假心跳**：死循环里循环上报进度，心跳常绿。因此预算的 ceiling 不能因为有心跳而取消，
  心跳只证明活着，不证明在做对的事。
- **写入成本**：progress 不逐条落盘，只在节流窗口外写一条 transcript 事件；内存里的
  `lastProgressAt` 才是判定来源。
- **ACP 只能会话级取消**：工具由 CLI 自己执行，我们最多 `cancelSession`，做不到单工具 kill。
  Antigravity 的 `withTimeout` 同理，只是弃等。

## 7. 落地

| 文件 | 内容 |
|---|---|
| `packages/shared/src/types/tool-receipt.ts` | `TOOL_EXECUTION_STATES` / `TOOL_DECLINE_REASONS` / `ToolReceipt` / `ToolReceiptBudget` / `ToolReceiptLiveness`（含 `expectsProgress` / `trusted` / `sinceStartMs`）/ `summarizeToolReceipts` / `isSettledToolState` / `isUnresolvedToolState` |
| `packages/api/src/domains/memory/eval-tool-extract.ts` | 追加 `toolUseId`、`intentEventNo`、`intentAt`、`outcomeSignal`、`declineReason`（只抄 `toolResultErrorCode`），配对逻辑不变 |
| `packages/api/src/domains/memory/tool-receipt.ts` | `deriveToolReceipts(calls, { invocationClosed })` + `annotateToolBudgets(...)` + `annotateToolLiveness(receipts, { expectsProgress, isTrusted, silenceMs, observedAt, endedAt })`，都是纯函数 |
| `packages/api/src/domains/memory/tool-latency-budget.ts` | 按 toolName 建基线；p90×4、下限/上限/最小样本；排除自身 |
| `packages/api/src/utils/agent-error-kind.ts` | `fromToolReceiptState(state, evidence?, declineReason?, budget?, liveness?)`；`stalled` 优先于超预算，都落 `absent`，但 code 不同 |
| `packages/api/src/scripts/tool-receipts.ts` | 只读 CLI；两趟扫描（先建基线再派生）；`--state` 取值从共享元组派生 |
| `packages/api/src/domains/cats/services/agents/providers/acp/acp-event-transformer.ts` | 非 final `tool_call_update` → `tool_progress`（按 `toolUseId` 节流 2s） |
| `packages/api/test/tool-receipt.test.js` | 状态派生 / 配对 / 指针 / 汇总 / 映射 / F302 无回归 |
| `packages/api/test/tool-budget.test.js` | 基线分桶 / 分位 / 排除自身 / 下限上限 / 三种 elapsed / 状态不被改写 |
| `packages/api/test/tool-liveness.test.js` | 进度归属 / 无 id 不猜 / 重复 use 计心跳 / 不占配额 / 四条件判定 / 首次沉默不算证据 / 跨调用取信 / 处置优先级 / CLI 开关 |

CLI：

```
pnpm --filter @cat-cafe/api build
node packages/api/dist/scripts/tool-receipts.js --days 1
node packages/api/dist/scripts/tool-receipts.js --thread <id> --state orphaned
node packages/api/dist/scripts/tool-receipts.js --days 7 --json
node packages/api/dist/scripts/tool-receipts.js --days 7 --budget-factor 6 --budget-floor 2000
node packages/api/dist/scripts/tool-receipts.js --days 7 --no-budget
node packages/api/dist/scripts/tool-receipts.js --days 1 --live --expect-progress
node packages/api/dist/scripts/tool-receipts.js --days 1 --expect-progress Bash,Read --stall-silence 60000
```

`--expect-progress` 默认关闭：未声明承诺的通道不该被判静默。头部 `stalled=off` 就是这个提醒，
不写 `0`。

## 8. ACP 通道的状态与 id（已完成）

回执把旧缺口暴露了出来：`acp-event-transformer.ts` 在 `tool_call` / `tool_call_update`
两处都已经拿到 `status ∈ {completed, failed}` 和 `toolCallId`，但产出的消息里两者都没带上。
后果是 ACP（Claude / Gemini / OpenCode / Kimi）的工具调用在回执里全部是
`succeeded`/`assumed`，F302 `errorCount` 在该通道系统性为 0，且只能 FIFO 配对。

修法是在转换层做纯映射，不改任何一处的判定逻辑：

| 位置 | 变更 |
|---|---|
| `tool_call` / `tool_call_update` 的 `tool_use` | 带上 `toolUseId`（原生 `toolCallId`） |
| 同上两处的 `tool_result` | 带上 `toolUseId` + `toolResultStatus`（`completed→ok`，`failed→error`） |
| `resultStatusOf()` | 唯一映射点；只认 `failed` 为 error，不从结果正文推断（F153 AC-J1） |

三个连带效果，都是**修掉假绿**而不是引入新语义：

1. **配对按身份**：`route-serial.consumePendingToolResult`、`ToolSpanTracker`、
   `eval-tool-extract` 都优先用 id。并发同名工具不再按到达顺序错配。
2. **真实耗时 span**：`tool_result` 现在能关闭 `tool_use` 打开的 span，MCP 类工具从
   legacy 零时长回退升级为真实区间；非 MCP 工具仍走原计数器路径（`start()` 内部委派，计数不变）。
3. **digest 不再吞失败**：`TranscriptWriter.generateExtractiveDigest` 原来只认 `is_error`，
   而当前没有任何 provider 写这个字段——工具失败从来没有进过 digest。现追加
   `toolResultStatus === 'error'`，`SessionBootstrap` 的 “Errors encountered” 才真的能看到它们。

刻意**没做**的：不为 `failed` 另开 `expired` 状态（见 §3）；不从 `content` 文本里补判状态或拒绝
（那会把 “Error: ...” 这种正常输出误判成失败，把工具自己的报错当成人的决定）。

## 9. 验收

- `packages/api/test/tool-receipt.test.js` 全绿，包含 `declined` 的六条：两种原因、拒绝压过矛盾状态、
  自由文本不产生拒绝、非 declined 状态 `declineReason` 必为 null、settled 归属、两种处置分叉。
- `packages/api/test/tool-budget.test.js` 全绿：基线分桶（`ms: null` 不参与）、最近秩分位、
  排除自身、最小样本/下限/上限、三种 `elapsedMs`（已配对 / 进行中 / orphaned 为 null），
  以及「超预算不改 state、只改处置」。
- `packages/api/test/acp/acp-event-transformer.test.js` 覆盖 `completed→ok` / `failed→error` /
  两处 `toolUseId` 透传。
- `packages/api/test/transcript-writer.test.js` 全绿（digest 错误判定对旧 `is_error` 仍兼容）。
- `packages/api/test/f302-*.test.js` 无回归：`ExtractedToolCall` 只加字段，`status` / `errorCount` /
  配对语义一律不动。
- `tool-receipts` 对真实 transcript 输出与 `eval-run-backfill --verify` 的工具计数一致。
