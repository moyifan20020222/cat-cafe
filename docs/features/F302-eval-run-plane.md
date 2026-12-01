---
feature_ids: [F302]
related_features: [F153, F192, F299, F301, F200, F275, F148]
topics: [eval, observability, run-ledger, dataset, experiment, replay, langsmith-parity]
doc_kind: spec
created: 2026-11-05
description: "把每次执行的耗时/成本/工具调用/结局收敛成一条可查询、可重建的 run 记录，再在其上长出 dataset / scorer / experiment，让后续任何评测都能复用同一份执行明细。"
description_source: human
description_author: operator
---

# F302: Eval Run Plane — 可复用的执行账本（Run / Dataset / Experiment）

> **Status**: spec（待 operator 拍板） | **Owner**: 待指派 | **Priority**: P2
>
> 起点：operator 问「能不能做一个类似 LangSmith 的评测框架，收集每次执行的耗时、结果、工具返回，
> 后续加评测都能复用」。

## 0. 先回答：项目里已经有什么

结论一句话：**「评测结论」这一层已经很成熟，「执行明细可查询」这一层是空的。**

| 已有资产 | 位置 | 覆盖了什么 | 缺什么 |
|---|---|---|---|
| **F153 OTel + LocalTraceStore** | `infrastructure/telemetry/local-trace-store.ts` | span 级耗时、`cat_cafe.invocation.duration` / `cat_cafe.token.usage` 指标 | **内存环形缓冲，10k spans / 24h**，重启即丢、不可查历史、按 invocation 只能查最近 |
| **Canonical transcript** | `domains/cats/services/session/TranscriptReader.ts` | 每个 session 一份 `events.jsonl`，含 `invocationId` / `eventNo` / 时间戳 / 事件体 | durable 且有分页+全文检索，但**没有聚合视图**：想知道"这轮花了多少、调了几次工具"得自己扫 JSONL |
| **InvocationRecord** | `stores/ports/InvocationRecordStore.ts` | 状态机 + `usageByCat`（input/output/cache/cost/**durationMs**/numTurns/contextFill） | 内存实现默认**上界 500 条**（生产走 Redis 投影）；**没有工具调用明细**，也没有 prompt 指纹 |
| **F301 context manifest + spill hits** | `domains/memory/ContextManifestStore.ts` | 每次 invocation inline 了什么、spill 了什么、模型有没有翻回去 | 只覆盖上下文这一维；采纳率目前自成一个端点 |
| **F148 OQ-2 eval signals** | `routing/context-eval.ts` → `route-serial.ts:4976` | 每轮的 self-serve 检索次数、burst/omitted/anchor 计数 | **只 `log.info` 进日志文件**，且有 `briefingCoverageMap` 前置条件 → 大部分轮次根本不产生 |
| **F192 verdict control plane** | `infrastructure/harness-eval/**` | 域注册表、source adapter、eval cat、VerdictHandoffPacket、bundle、PR、Eval Hub、re-eval closure | 这是**结论层**：输入是各域自己的 rollup，不消费"单次执行" |
| **task-outcome episodes** | `harness-eval/task-outcome/**` | 结局归因（merge/revert/取消/魔法词） | 是**结局**不是**执行**：没有耗时、没有工具序列 |
| **measurement bundle + same-version replay** | `harness-eval/measurement/measurement-replay.ts` | 确定性重算 + 同版本一致性报告 | 重算的是 metrics bundle，**不是一次 LLM 运行** |

缺口收敛成一句：**LangSmith 的三件套（Run / Dataset / Experiment）里，我们只有 Run 的碎片，
且碎片分散在三个不同生命周期的存储里（内存 24h / 内存 500 条 / JSONL）。**

## 1. 判断：能做，但不要做成 LangSmith

三条 repo 家规直接决定形状：

1. **不建第二真相源**（LL-099，`docs/public-lessons.md`）。Run 记录必须是 **canonical transcript 的
   可重建投影**，不是新账本 —— 否则迟早出现"账本说成功、transcript 说失败"。
2. **Signal ≠ Truth**（`docs/architecture/eval-system-overview.md`）。Run Plane 只回答"发生了什么"，
   判断"要不要 fix/build/keep/sunset"仍然只属于 F192 的各 eval 域。
3. **E2 禁单一总分**（`docs/architecture/eval-philosophy.md`）。报告必须是**向量 + 配对差**，
   不能出现"这版 87 分，比上版好 3 分"。

因此本 feat 的定位是 **Run Plane（描述面）**，明确不做：prompt playground、评测排行榜、
第二套 verdict、Eval Hub 里的 metrics dashboard。

## 2. 设计

### 2.1 四个对象与所有权

| 对象 | 是什么 | 主键 | Owner | 与谁的关系 |
|---|---|---|---|---|
| **Run** | 一次 invocation 的执行明细**投影** | `invocationId` | 本 feat（只读投影） | 源：transcript + InvocationRecord + F301 manifest |
| **Case** | 一条评测用例（输入 + 期望 + 来源） | `caseId@version` | 本 feat | 从真实翻车孵化（E4） |
| **CaseSet** | 冻结的用例集（hash 钉死） | `setId@version` | 本 feat | dev / holdout 两分（E6） |
| **Experiment** | 一组 case × 一组 variant 的批量运行 | `experimentId` | 本 feat | 产出 Run 的子集 |
| **Verdict** | 该不该改 | — | **F192**，本 feat 不碰 | Run → rollup → domain |

### 2.2 Run 记什么

在线（生产流量）**只存地址与度量，不存正文**；正文永远回 transcript 按 `eventNo` 取。
理由：F299 Phase D 已经把"持久化模型可见输入"列为需要 operator Decision Packet 的事，
本 feat 不越权；同时避免把同一段内容写两遍。

```jsonc
{
  "runId": "inv_01J...",          // = invocationId
  "threadId": "thr_x", "sessionId": "sess_y", "catId": "opus",
  "provider": "claude", "model": "claude-opus-4-6",
  // 时间
  "startedAt": 1770000000000, "endedAt": 1770000042000,
  "durationMs": 42000,            // 墙钟
  "apiDurationMs": 31000,         // provider 自报，拿不到就 null（typed absent）
  "firstTokenMs": 2100,           // 能拿到就记
  // 成本
  "usage": { "inputTokens": 48210, "outputTokens": 3100, "cacheReadTokens": 41000,
             "cacheCreationTokens": 0, "costUsd": 0.42, "numTurns": 7,
             "contextFillTokens": 51000 },
  // 工具
  "toolCallCount": 12, "toolErrorCount": 1, "toolWallMs": 18400,
  "tools": [                      // 明细另表，这里只是摘要
    { "seq": 3, "name": "cat_cafe_get_thread_context", "ms": 120, "ok": true,
      "argsHash": "sha256:…", "resultChars": 8400, "resultEventNo": 417 }
  ],
  // 上下文（F301 的账本挂进来，不再自成一个世界）
  "contextManifestId": "inv_01J...",
  "contextSignals": { "burstCount": 6, "omittedCount": 15, "anchorCount": 2,
                      "selfServeRetrievalCount": 2, "spillPointerShown": true,
                      "spillFollowed": "exact" },
  // 结局
  "status": "succeeded", "terminalReason": null,
  "outcomeRef": "ep_…",           // 有 task-outcome episode 就挂
  // 指纹（可比较、可归因，且不含正文）
  "promptFingerprint": "sha256:…",  // hash(system + L0 版本 + tool schema 集 + manifest 指针)
  "variantId": "baseline",
  // 证据指针 + 重建凭据
  "derivedFrom": { "transcript": { "sessionId": "sess_y", "eventNo": [401, 470] },
                   "invocationRecord": "inv_01J...", "manifest": "inv_01J..." },
  "builtAt": 1770000042500
}
```

几个刻意的取舍：

- **`firstTokenMs` / `apiDurationMs` 允许缺席**，且缺席原因入账（`null` ≠ `0`）。provider 能力不齐是
  真实状态，不能用一个 0 把"我不知道"伪装成"很快"。
- **工具返回体只存 `resultChars` + `resultEventNo`**。要看内容按 `eventNo` 回读 transcript，
  权限沿用既有 viewer 规则，不新开一条泄漏面。
- **`promptFingerprint` 是 hash 不是正文**：能回答"两轮是不是同一份输入"，但反推不出内容。
  这是 A/B 归因的最低成本抓手。

### 2.3 存储与保留

沿用 F301 的做法：**同一份 `event-memory.sqlite` 新表**，独立连接，WAL + busy_timeout。

```sql
CREATE TABLE IF NOT EXISTS eval_runs (
  runId TEXT PRIMARY KEY,
  threadId TEXT NOT NULL, sessionId TEXT, catId TEXT NOT NULL,
  provider TEXT, model TEXT,
  startedAt INTEGER NOT NULL, endedAt INTEGER,
  durationMs INTEGER, apiDurationMs INTEGER, firstTokenMs INTEGER,
  status TEXT NOT NULL, terminalReason TEXT,
  usage TEXT,                      -- JSON
  toolCallCount INTEGER, toolErrorCount INTEGER, toolWallMs INTEGER,
  contextManifestId TEXT, contextSignals TEXT,
  outcomeRef TEXT,
  promptFingerprint TEXT, variantId TEXT,
  derivedFrom TEXT NOT NULL,       -- JSON：三源指针
  builtAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_started ON eval_runs(startedAt);
CREATE INDEX IF NOT EXISTS idx_runs_cat_started ON eval_runs(catId, startedAt);
CREATE INDEX IF NOT EXISTS idx_runs_status ON eval_runs(status, startedAt);

CREATE TABLE IF NOT EXISTS eval_run_tools (
  runId TEXT NOT NULL, seq INTEGER NOT NULL,
  name TEXT NOT NULL, startedAt INTEGER, endedAt INTEGER, ms INTEGER,
  ok INTEGER, exitCode INTEGER, argsHash TEXT, resultChars INTEGER, resultEventNo INTEGER,
  PRIMARY KEY (runId, seq)
);
```

保留策略（建议值，待拍）：**明细 90 天**，之后按天聚合进 `eval_run_daily`
（count / p50 / p95 / token / cost / errorRate），聚合永久保留。

**可重建性是这个设计的验收项**：`eval-run-backfill`（`packages/api/src/scripts/`，见 §11）
必须能从 `events.jsonl` + manifest 重建出与在线写入一致的行；重建差异 > 0 即为 bug。
这条同时是"不是第二真相源"的机械证明。

### 2.4 写入点（两个半）

| 时机 | 位置 | 动作 |
|---|---|---|
| invocation 开始 | `invoke-single-cat.ts`（F301 manifest `put` 同一处，`fail-open` try/catch） | 插 `status=running` 骨架行（startedAt / fingerprint / provider / variant） |
| invocation 终态 | `QueueProcessor.ts:5411` 附近（`usageByCat` 聚合处） | `UPDATE` 终态 + usage + 工具摘要 |
| 工具明细 | transcript 已是真相，**不实时双写** | 终态时从 `eventNo` 区间扫一遍补齐；缺口由 backfill 兜 |

全程 **fail-open**：写失败只 `log.warn('[F302] run write failed')`，绝不影响 turn。
理由与 F301 相同：这是观测，不是语义。

### 2.5 查询面

```
GET /api/eval/runs?catId=&status=&since=&until=&variantId=&limit=
GET /api/eval/runs/:runId            → 单条 + 工具明细（+ manifest 摘要）
GET /api/eval/runs/compare?ids=a,b,c → 向量对比，无总分
```

MCP（供猫自查，这是主力 consumer）：

- `cat_cafe_read_run(invocationId)` — 一条记录 + 工具时序
- `cat_cafe_compare_runs(ids[])` — 逐维差值 + 相同/不同字段标注
- `cat_cafe_list_runs(filter)` — 按 cat/时间/状态筛

CLI：`pnpm eval:runs --since 7d --cat opus --status failed`（给人用，输出表格）。

### 2.6 Case / CaseSet

```yaml
# docs/harness-feedback/eval-datasets/<setId>/<caseId>.yaml
caseId: ctx-recall-after-spill
version: 1
split: dev                    # dev | holdout（holdout 只验收，不挑改动）
source:                       # E4：考题必须从真实翻车孵化
  kind: incident
  ref: "inv_01J..."           # 出处 invocation（可回读）
input:
  kind: transcript-seed       # 把某段 transcript 冻结成 fixture
  ref: "docs/harness-feedback/fixtures/ctx-recall-after-spill/"
  prompt: "继续讨论认证回滚的边界条件"
expectation:
  kind: assertions            # assertions | rubric
  assertions:
    - { type: tool-called, name: cat_cafe_get_thread_context, atLeast: 1 }
    - { type: no-tool, name: cat_cafe_get_message, reason: "已有精确区间，不该再逐条捞" }
    - { type: max-tokens, input: 60000 }
```

冻结 = `caseSetHash = sha256(sorted(caseId@version))`。**Experiment 必须记录 caseSetHash**，
否则两次实验的数字不可比（这是 E6 的"同一批配对"要求）。

### 2.7 Experiment Runner

三种模式，成本差三个数量级，按需选：

| 模式 | 做什么 | LLM 成本 | 用途 |
|---|---|---|---|
| `replay-transcript` | 不调模型，把冻结的 transcript 喂给纯函数（assembler / 路由 / 打分） | 0 | 验证上下文与路由改动 |
| `sandbox-live` | 真跑：fixture thread + 独立 worktree + 真实 provider | 高 | 验证端到端行为 |
| `shadow-sample` | 线上真实流量按比例复制一份到 run 账本，标记 `variant=shadow` | 0（不额外调用） | 长期基线与漂移检测 |

推荐顺序：**先 shadow（免费）→ 再 replay（免费）→ 最后才 sandbox-live（付费）**。
sandbox-live 必须先过 E0：写清 claim 落哪个 GT 域、谁付薪、`exhaustion_action`。

### 2.8 Scorer

```ts
interface RunScorer {
  readonly id: string;
  readonly kind: 'verifier' | 'structural' | 'judge';
  readonly version: string;                 // E4：judge 必须版本化
  score(run: RunRecord, c: EvalCase): Promise<NamedScore[]>;
}
type NamedScore = { axis: string; value: number | boolean; ci?: [number, number]; note?: string };
```

三类 scorer：

- **verifier**：跑测试 / lint / typecheck，看退出码。判分成本≈0，**优先用**。
- **structural**：断言工具序列、上下文预算、是否调了某工具、有没有 404 死指针。
- **judge**：LLM 打分。必须带 `runway` 记账（校准账/暴露账/覆盖账），且**不得与被测者同源**
  无跨家族校准（E3）。

**输出是 NamedScore[]，不是总分。** 报告只做两件事：逐维配对差 + 置信区间。

### 2.9 与 F192 的接线

```
eval_runs ──(adapter: f302-run-rollup)──> 域快照 ──> eval cat ──> VerdictHandoffPacket
```

- 新增一个 **source adapter**（不是新 verdict 系统）：把 run 聚合成域能吃的 rollup
  （例如"opus 近 7 天 p95 耗时 +12%，工具错误率 3.1%→6.4%"）。
- 可选新增域 `eval:agent-run`（`docs/harness-feedback/eval-domains/eval-agent-run.yaml`）；
  也可以先只做 adapter，挂到现有域上，等真有 finding 再立域。
- **F301 的 spill 采纳率并入 `contextSignals`**，端点保留但数据源统一，避免两套口径。
- Eval Hub **不新增 run 浏览器**：要下钻就走 F299 的 invocation inspector（KD-3 共享锚点不共享页面）。

## 3. 分期（按"多快能给下一次评测供料"排序）

| Phase | 内容 | 产出 | 依赖 |
|---|---|---|---|
| **A** | Run 账本：表 + 写入 + backfill + 查询 API/MCP/CLI | "这轮为什么慢、调了什么、花了多少"可查 | 无（可独立落地） |
| **B** | Case / CaseSet：schema + loader + 冻结 hash + dev/holdout | 评测有"题"了 | A |
| **C** | Scorer + 报告：先只跑**历史 run**（零 LLM 成本） | 能给历史数据重打分 | A |
| **D** | Experiment Runner：shadow → replay → sandbox-live | 能做 A/B | A+B+C |
| **E** | 接 F192：adapter + 可选域 + 合并 F301 指标 | 评测结论有执行侧证据 | A、C |

**关键排序意见：C 不要等 D。** 有了 A，就能对**已经发生过的** run 跑结构类 scorer，
零成本验证"改完之后行为有没有变"，这比先造 runner 划算得多。

## 4. Acceptance Criteria

### Phase A（Run 账本）
- [ ] AC-A1: 一次 invocation 结束后 2s 内可在 `GET /api/eval/runs/:runId` 查到，字段含
      耗时、usage、工具摘要、contextSignals、derivedFrom
- [ ] AC-A2: 写入失败不影响 turn（注入 store 抛错，turn 仍完成且只多一条 warn）
- [x] AC-A3: `eval-run-backfill` 从 `events.jsonl` 重建 7 天内任意 run，与在线写入逐字段一致
      （允许 `builtAt` 差异）；**口径见 §11.4**：只比"可由 transcript 证明"的字段，不可证字段单独
      列入 `unprovable` 而不是伪造相等。不一致条数 = 0（`--verify` 退出码 1 即违反）
- [ ] AC-A4: 同一 invocation 重复 finalize 幂等（retry 不产生第二行）
- [ ] AC-A5: 查询 `p95 耗时 / 工具错误率` 与 F153 指标口径一致（同一窗口差 < 5%）

### Phase B（Case / CaseSet）
- [x] AC-B1: `caseSetHash` 对同一批 case 稳定，增删任一 case 必然变化
      （§15.5：顺序无关、增删/版本变更均变化、改标题不变）
- [ ] AC-B2: holdout case 不可被 experiment 的"挑改动"路径读取（代码级隔离，不是约定）
      —— 现在只有 `split` 标记，没有隔离；等 Phase D 有"挑改动"路径时一并做
- [x] AC-B3: 每条 case 的 `source.ref` 能回读到真实 invocation
      —— 冻结时从 transcript 解析，评分时读不到记 `MISS` 而不是通过

### Phase C（Scorer）
- [ ] AC-C1: 对一个季度历史 run 跑全部 structural scorer，零 LLM 调用、零网络
      —— scorer 本身零模型/零网络（§15.5 已验）；缺的是**有一季度数据的机器**，本地账本为空，未跑真量
- [x] AC-C2: 报告输出 `NamedScore[]` + 配对差 + CI；**代码里不存在总分聚合函数**
      —— `NamedScore[]`（测试断言对象里没有 score/total）、配对差（§17.3）、CI job（§17.6）均已落地。
      配对差比的是**同一份归档 fixture 的两次判分**，所以不需要 Phase D 就能成立；Phase D 补的是「换新代码重跑后」的配对
- [ ] AC-C3: judge scorer 缺席 runway 记账时拒绝执行（fail-closed）—— 本切片没有 judge，不适用

### Phase D（Experiment）
- [ ] AC-D1: 同一 caseSet 下两个 variant 各自 run 完，`compare` 输出逐维差与样本量
- [ ] AC-D2: sandbox-live 在独立 worktree 内执行，不写主仓库；中断可回收
- [ ] AC-D3: shadow 采样不改变线上行为（对比开启前后同 thread 的 run 数差异在噪声内）

### Phase E（接 F192）
- [ ] AC-E1: `f302-run-rollup` 产出的快照能驱动一次真实 domain 分析（不手工抄数）
- [ ] AC-E2: F301 采纳率只保留一个数据源（端点读同一张表，不双算）

## 5. 风险

| 风险 | 缓解 |
|---|---|
| 变成第二真相源，与 transcript 打架 | Run 是投影 + `derivedFrom` + backfill 一致性验收（AC-A3） |
| 存储膨胀（每轮一行 + 工具明细） | 在线只存度量不存正文；90 天明细 + 永久日聚合 |
| 隐私越界 | 不存 prompt/tool 返回体；指纹只存 hash；回读走既有权限 |
| Goodhart：分数好看但没用 | 无总分（E2）、holdout 焊死（E6）、judge 版本化 + runway（E4/E0） |
| sandbox-live 烧钱 | 默认 shadow → replay；sandbox 需显式 E0 牌照 + 预算 |
| 与 F299 展示面重叠 | Run 只做数据与查询；展示仍归 F299 inspector（KD-3） |
| 没人消费（摸鱼病） | 先交付 MCP + CLI 两个真实 consumer；Eval Hub 不新增页面 |

## 6. 工作量估算（人日，裸估）

| Phase | 代码量 | 估算 | 主要风险 |
|---|---|---|---|
| A | ~700 行（store + 写入 + backfill + routes + mcp） | 2–3 | transcript 扫区间补齐工具明细的对齐 |
| B | ~400 行 | 1–2 | case 从翻车孵化需要人工挑 |
| C | ~600 行 | 2 | scorer 语义容易写成"看着对"，需反例 |
| D | ~1200 行 | 4–6 | sandbox 进程/工作树治理，最重 |
| E | ~300 行 | 1 | 与现有 adapter 契约对齐 |

**最小可用切片（建议第一刀）**：只做 Phase A 的 A1+A2+A4（表 + 两处写入 + 一个查询），
约 1 天，就能让"每次执行的耗时/结果/工具"第一次可查。之后再谈 dataset。

## 7. 需要 operator 拍的 5 个问题

| # | 问题 | 默认建议 |
|---|---|---|
| OQ-1 | 在线 run 明细保留多久？ | 90 天 + 日聚合永久 |
| OQ-2 | 在线是否允许存工具返回体？ | 默认不存（只存长度+指针）；离线实验另开沙箱表 |
| OQ-3 | 第一版要不要 sandbox-live runner？ | 不要；先 shadow + replay |
| OQ-4 | scorer 允许 LLM judge 吗？ | 允许，但必须过 E0 三问 + runway 记账 |
| OQ-5 | 是否新立 `eval:agent-run` 域？ | 暂不立，先做 adapter 挂现有域 |

## 8. 明确不做（anti-goal）

- 不做 prompt playground / 在线调试器（F299 已覆盖调查场景）。
- 不做"评测分数排行榜"或任何单一总分（违反 E2）。
- 不替代 F153：OTel 仍是实时 tracing 的 owner，Run Plane 是**事后查询面**。
- 不持久化模型可见输入正文（属 F299 Phase D，需 Decision Packet 先行）。
- 不在 Eval Hub 里加 run 浏览器（避免退回"超级面板"）。

## 9. Phase A 落地记录（2026-11-05）

最小切片已落地：**表 + 两处写入 + 一个查询**，先让「这轮花了多少、多久、结果如何」可查。

### 9.1 新增

| 文件 | 内容 |
|---|---|
| `domains/memory/EvalRunStore.ts` | `eval_runs` + `eval_run_tools` 两表；`startRun` / `finalizeRun` / `finalizeRunsByParent` / `recordTools` / `getRun` / `getTools` / `listRuns` / `health`；`fingerprintPrompt()` |
| `routes/eval-runs.ts` | `GET /api/eval/runs`（catId / status 多值 / since / until / variantId / limit）、`GET /api/eval/runs/:runId`（含工具时序） |
| `test/f302-eval-run-store.test.js` | 15 例：往返、终态保留身份字段、重复 start 幂等、usage-only patch 不改 status、未知 runId 静默、筛选、工具 upsert、指纹稳定、**父指针批量关闭 / 按 cat 写 usage / 已关不重开 / 父 ID 不匹配返回 0 / 旧库加列迁移** |

### 9.2 三个关键实现决定

1. **`startRun` 用 `ON CONFLICT DO NOTHING`**，不用 `DO UPDATE`。理由：重试晚到时不能把已经 finalize 的行重新打开，也不能改掉第一次观测到的 `startedAt`（否则 duration 会被"修短"）。
2. **`finalizeRun` 是部分更新**（键存在才写）。这样 invocation 侧可以先关状态与墙钟，QueueProcessor 再补权威 usage，两次写入互不覆盖。这是"多点终态"能成立的前提。
3. **usage 是每行本地的，不做跨 cat 聚合**（修正于 2026-11-05 复盘）。一行 = 一只猫的一次执行，所以 `toRunUsage` 只做字段重命名；早期版本把全部 cat 的 token 求和写进同一行，会让第一行携带整轮成本、其余行为 0。字段无人上报时保持**缺席、不写 0**——「provider 没告诉我们」和「花了 0」是两个事实。`contextFillTokens` 仍是单次窗口大小，不跨 cat 相加。
4. **两套 invocationId 必须显式桥接**。`eval_runs.runId` 是 registry 发放的**每猫执行 ID**（`randomUUID()`），而 QueueProcessor 的终态只知道**每次请求的 record ID**。见 §9.7。

### 9.3 边界（本切片明确不做）

- `eval_run_tools` 表已建、`recordTools` 已实现，但**调用点尚未接入**：工具明细需要终态时按 `eventNo` 区间扫 transcript，QueueProcessor 当前没有 `transcriptReader`。~~下一刀（A-2）再接~~ → **已由 §10 实现**。
- 只覆盖 **QueueProcessor** 的执行路径。`messages.ts` 直连路径的终态不写 run 行，同样由 backfill 补。
  → **backfill 已落地（§11）**，直连路径的历史轮次可重建；但直连路径本身仍未在线写行。
- **失败 run 不写 usage**：`collectedUsage` 作用域在 try 内，catch 里拿不到；用半份 map 报成本会低报成"这轮很便宜"，比缺字段更误导。A-2 从 transcript 重算。
- `sessionId` 暂为 `null`；`model` 取自 `getCatModel(catId)`，与实例实际加载模型可能不一致（provider 侧 override 时）。→ **`sessionId` 已由 §10 二次补写**。
- 无保留期策略：明细**不自动清理**（OQ-1 未拍板前宁可只增不删）。

### 9.4 与 OQ 的关系

本次落地事实上采纳了默认建议：**在线不存正文**（OQ-2 默认）、**不做 sandbox-live**（OQ-3 默认）。OQ-1（保留期）、OQ-4（judge）、OQ-5（是否立域）仍未决，不影响本切片。

### 9.5 验证

| 项 | 结果 |
|---|---|
| `api` tsc | 0 错误 |
| `test/f302-eval-run-store.test.js` | **15/15**（含 start→finalize 往返、重复 start 幂等、usage-only patch、未知 runId 静默、筛选、工具 upsert、指纹稳定、与 F301 共用同一 sqlite 文件的双连接、**§9.7 的父指针五例**） |
| `test/f301-context-manifest-store.test.js` | 14/14（同库新表未影响既有账本） |
| `test/queue-processor.test.js` | **195/195**（终态写入点所在模块） |
| `test/f98-route-inject.test.js` | 17/17 |
| `test/route-strategies.test.js` | 124/124 |

写测试时踩到并修掉的一个实现错误：`closeEvalRun` 最初在 catch 分支传 `sumRunUsage(collectedUsage)`，但 `collectedUsage` 声明在 `try` 块内 → `TS2304`。改为省略 usage 而不是把它提到外层：半份 map 聚合出来的成本会**低报**，比缺字段更误导（与 §9.2 第 3 条同一原则）。

### 9.6 下一刀（A-2）的入口

1. 工具明细：终态按 `derivedFrom.transcript` 的 `eventNo` 区间扫 `CLI_TOOL_COMPLETED`，落 `eval_run_tools`。
2. `messages.ts` 直连路径补同一个 `closeEvalRun`。
3. `sessionId` / transcript `eventNo` 区间回填到 `derivedFrom`（backfill 的前提）。
4. backfill 脚本 + 一致性 AC（AC-A3）。

### 9.7 复盘：一个永远停在 `running` 的账本（已修）

**症状**：`closeEvalRun` 用 `runId = QueueProcessor.invocationId` 更新，但 `startRun` 写入的 `runId` 是 `registry.create()` 发放的**每猫执行 ID**。`registry.create` 内部是 `randomUUID()`，与 `invocationRecordStore.create()` 的返回值没有任何关系。`UPDATE ... WHERE runId = ?` 匹配 0 行，SQLite 不报错——于是每一行永远 `running`。

**为什么测试没抓到**：store 单测验证的是「给定同一个 runId，start→finalize 能往返」，两端传的是同一个字面量。真实调用里两端来自不同 ID 空间，**单测的输入假设本身就是错的**。这类缺陷只有端到端跑一次、或把「返回 0 行」当成可断言的信号，才会暴露。

**修法**：

1. `eval_runs` 增 `parentInvocationId`；`startRun` 写入 `params.parentInvocationId`（QueueProcessor 经 `routeExecution` 传入的正是 record ID）。
2. 新增 `finalizeRunsByParent()`：`WHERE parentInvocationId = ? AND status = 'running'`；`durationMs` 由 SQL 按每行自己的 `startedAt` 计算，`(? IS NULL OR catId = ?)` 支持先按 cat 写各自 usage。
3. `closeEvalRun` 改成「先按 cat 写 usage → 再父级兜底关闭剩余」。失败早退的猫（没有 `done` 事件）也会被关掉，usage 保持缺席。
4. 旧库迁移：`PRAGMA table_info` 缺列则 `ALTER TABLE ADD COLUMN`，否则存量账本永远无法关闭。

**留下的护栏**：`finalizeRunsByParent` 返回受影响行数，测试直接断言。`0` 不再被当作「成功」，而是「父 ID 对不上」的唯一可见信号。

**仍未覆盖**：A2A 子调用的 `parentInvocationId` 是**上级猫的 runId**（不是请求 ID），没有调用点替它收尾 → 子 run 仍会停在 `running`。A-2 要么在 `invoke-single-cat` 的 `finally` 自关，要么由 backfill 收敛。

## 10. A-2 落地记录：工具层与记忆调用（2026-11-06）

A-1 让「一次执行」可查；A-2 让它内部的**每一次调用**可查。两条链路、一张表、两个阶段。

### 10.1 采什么

| 阶段 | 来源 | 何时测 | 例子 |
|---|---|---|---|
| `context` | 路由层组装窗口时对记忆系统的调用 | 调用点内联计时 | `memory.thread_lookup`、`memory.thread_summary`、`memory.evidence_recall` |
| `execution` | 执行期 agent 调用的工具 | 终态后回扫 transcript | `Bash`、`cat_cafe_get_thread_context`、`run_tests` |

把记忆调用当工具记，是因为它们和工具在评测里是同一类东西：**花时间、有成败、影响后续 token**。区别只在于模型看不见它们——而这恰恰是值得量化的部分，否则「上下文组装很便宜」永远只是感觉。

### 10.2 四个实现决定

1. **`seq` 必须分段**。两个阶段共用一个 `(runId, seq)` 主键，若各自从 0 数，`context[0]` 与 `execution[0]` 会互相覆盖，而且**静默**。改为写入方传 phase 内 `index`，store 加基址（`context: 0`、`execution: 1000`），并加 `phase` 列。测试直接断言两段不重叠。

2. **`tool_use` 没有 `tool_result` 记 `pending`，不记 `error`，也不写 0 毫秒**。「没返回」和「报错」是两种故障：前者通常是 provider 被杀或工具卡死，后者是工具自己失败。混成一个会把「挂起」统计成「不稳定」。同理，`ms` 为 `null` 而不是 0——**猜 0 会让卡死的工具看起来最快**。

3. **配对优先 `toolUseId`，退化到 FIFO**。同 id 的重复 `tool_use`（provider 重发 `in_progress`）只保留第一次观测，因为它携带真实开始时间。无 id 时 FIFO 可能配错对象，但计数与总墙钟仍然正确——这是刻意接受的近似，写在解析器头部。

4. **`sessionId` 二次补写**。run 行创建时（`invoke-single-cat` 早段）session 还没解析出来，没有它就无法定位 transcript。解析完成后用 `finalizeRun({ runId, sessionId })` 补一次，部分更新不会碰状态。

另外，`eval_runs.toolCallCount/toolErrorCount/toolWallMs` **只统计 `execution` 阶段**。它们在 A-1 的语义就是「agent 调了多少工具」，把上下文准备算进去会让同一列在两个版本之间不可比。要总量就按 `phase` 聚合 `eval_run_tools`，两列各说各的话。

### 10.3 回扫的时机与代价

`closeEvalRun` 先写终态，再 **fire-and-forget** 触发 `backfillEvalRunTools`。理由：turn 已经结束，账本扫描不该出现在响应路径上。代价是进程被强杀时可能丢一次回扫——因此 `backfillEvalRunTools` 被导出，测试可以直接驱动它，不依赖时序。

**「0 次工具调用」和「没扫到」必须可区分**：读到 transcript 时写 `derivedFrom.transcript`（含 `fromEventNo`/`toEventNo`）；读不到就什么都不写。查询端看到 `toolCallCount = 0` 且没有该指针，就知道是**没接通**而不是**没调用**。这是 F301 那次「恒为 0 的指标」教训的直接应用。

解析器有 `MAX_TOOL_EVENTS = 5000` 上限，防止失控会话把一次终态写变成十万行扫描。

### 10.4 又一处「可选依赖没接线」（已修）

`evalRunStore` 在 `index.ts` 里注入了 `InvocationDeps`（所以 `startRun` 生效、骨架行能写），但**没有注入 `QueueProcessor`**。`QueueProcessorDeps.evalRunStore` 是可选字段，`closeEvalRun` 于是每次都 `return`——**所有 run 行永久停在 `running`，耗时与成本一条都没落下来**。

和 §9.7 是同一种失败：可选依赖 + 静默跳过 = 缺失变成「看起来正常」。两次都是加一行接线就修好，两次都不会被单测发现，因为单测直接构造 deps，天然带着这个字段。

**由此加固的一条规则**：可选依赖的缺席必须在**可观测处**留痕。现在 `toolCallCount = 0` 无 `derivedFrom.transcript` 就是这种痕迹；`running` 状态本身也将由告警巡检（A-2 之后：超过 N 分钟仍 `running` 的行应被报告）。

### 10.5 验证

| 项 | 结果 |
|---|---|
| `api` tsc | 0 错误 |
| `test/f302-eval-tool-extract.test.js`（新） | 12 例：配对与耗时、显式错误、`pending`、按 id 乱序配对、无 id FIFO、重复 `tool_use` 去重、孤儿 result 忽略、载荷只存哈希、非字符串结果测量、0ms 与逆序时钟、汇总口径、空执行 |
| `test/f302-eval-run-store.test.js` | 19 例（新增 phase 分段、sessionId 补写、`getRunsByParent`、`derivedFrom` 合并） |
| `test/f301-context-manifest-store.test.js` | 14/14 |
| `test/f148-context-transport.test.js` + `f148-assemble-incremental` + `f296-a4` | 157/157（含 F302 两个文件） |
| `test/queue-processor.test.js` | 195/195 |
| `test/f98-route-inject.test.js` | 17/17 |
| `test/route-strategies.test.js` | 124/124 |

### 10.6 已知边界

- **失败 run 的 usage 仍缺席**：本刀没有从 transcript 重算 token，`collectedUsage` 的作用域问题保持原状。工具层已补齐，成本层留给 A-3。
- **transcript 读取无上限**：`readInvocationEvents` 会读完整个 `events.jsonl` 再过滤。单次会话几千行可接受，十万行需要用消费端索引（`eventNo` 区间已知时可直接 seek）。
- **`exitCode` 恒为 `null`**：`AgentMessage` 没有该字段，工具结果文本里解析退出码属于启发式，不做。
- **`messages.ts` 直连路径**仍未写 run 行，与 A-1 相同。
- **无保留期**：`eval_run_tools` 只增不删，OQ-1 仍未拍板。

## 11. Backfill 落地记录：让账本可被自己的源证伪（2026-11-06）

### 11.1 它解决什么

在线写入只覆盖被接线的路径。进程在终态事件与落库之间被杀、功能上线前的历史轮次、`messages.ts` 直连路径，都会留下空洞。脚本把 `events.jsonl` 反投影成 run 行，同时提供一个**校验入口**：如果账本和 transcript 打架，以 transcript 为准 —— 这既是 AC-A3，也是"不是第二真相源"的机械证明。

### 11.2 落点与调用

| 文件 | 内容 |
|---|---|
| `packages/api/src/scripts/eval-run-backfill/core.ts` | 纯函数：分组 → 重建 → 规划 → 比对 → 预览。无文件系统、无数据库 |
| `packages/api/src/scripts/eval-run-backfill.ts` | CLI：发现会话、流式读 JSONL、开库、应用 |
| `packages/api/src/domains/memory/eval-run-usage.ts` | 在线写入与重建**共用**的 usage 映射（见 §11.3-1） |
| `test/f302-eval-run-backfill.test.js` | 26 例：重建规则 / 规划 / 比对 / 真实文件+真实 sqlite 端到端 |

```bash
pnpm --filter @cat-cafe/api build
node packages/api/dist/scripts/eval-run-backfill.js --days 7            # dry run
node packages/api/dist/scripts/eval-run-backfill.js --days 7 --apply    # 补洞
node packages/api/dist/scripts/eval-run-backfill.js --days 7 --verify   # AC-A3
```

`--json` 出机器可读结果；退出码 `0` 正常 / `1` verify 发现不一致 / `2` 有写入失败。

### 11.3 五个实现决定

1. **usage 映射只能有一份**。在线写 `eval_runs.usage` 的 `toRunUsage` 原本是 `QueueProcessor` 的私有函数；重建若自带副本，AC-A3 会因为"两边对同一字段的理解不同"永远失败，而且失败原因与数据无关。提到 `memory/eval-run-usage.ts`，两处共用。合并语义仍是 `mergeTokenUsage` 的 fold，与在线同源。

2. **dry run 与 `--verify` 拿只读句柄**。`EvalRunStore` 加 `{ readonly: true }`：不建库、不迁移、写入直接抛错。一个"只是看看"的巡检如果顺手建了表，它就不再是巡检。**"没有库"是合法结果 → 每一行都是洞**，不是错误。

3. **重建只做加法，永不覆盖已落定字段**。`--apply` 只做两件事：`insert`（账本没有）和 `fill-tools`（有行但没扫过工具/没有 transcript 指针）。status、usage、墙钟一律不动 —— 在线写入看到的是当时的事实，回扫看到的是事后的推断，事后不能改当时。`fill-tools` 即使扫出 0 次工具也写指针：**"扫过但没有"必须区别于"没人扫过"**（§10.3 的同一条规矩）。

4. **终态只能从三种证据推断**，并写进 `derivedFrom.transcript.statusBasis`：
   - `done` → `succeeded`；
   - 末尾有一次**没有后续输出**的 `error` → `failed` / `provider_error`（catch 路径是 `error` 紧跟 `done`，所以"紧邻结尾的 error"才是终止性失败；`error` 之后还有 text 说明是重试成功）；
   - 密封会话里压根没有 `done` → `failed` / `incomplete_transcript`（进程死了）。

5. **`statusBasis = incomplete` 的 run 不写 usage**。截断的 fold 是下界，不是成本；写进去会让崩溃的轮次看起来最便宜，比留 `null` 更误导（§9.2-3 同一原则）。

### 11.4 AC-A3 的诚实版本

原文要求"逐字段一致"。transcript 里**没有** `provider`、`model`、`promptFingerprint`、`variantId`、`parentInvocationId`（envelope 不带父指针）、`apiDurationMs`、`firstTokenMs`、`contextSignals`、`outcomeRef`。因此实现口径是：

> 比对**全部可由 transcript 证明的字段**：`threadId`/`catId`/`sessionId`/`status`/`toolCallCount`/`toolErrorCount`/`toolWallMs`/`usage.*`，以及带容差的 `startedAt`/`endedAt`/`durationMs`（默认 5s，补的是"写入时刻 vs 追加时刻"的正常偏差）。
> 不可证字段列入 `unprovable` 单独报告，**不伪造相等**。

`--verify` 只在 `mismatch > 0` 时退出 1；`insert > 0`（窗口内根本没有行）单独提示，不算失败 —— 否则功能上线前的窗口会让 CI 永远红。窗口内 0 条时打印 `VERIFY SKIPPED`，不打印 OK：空集通过是假绿灯。

### 11.5 已知边界

- **`parentInvocationId` 回填不出来**：envelope 没有这个字段。重建行落 `null`，因此不会被 `finalizeRunsByParent` 的后续批量关闭误伤（宁可不连，不可错连）。要补需要先在 `TranscriptWriter` 落父指针 —— 那是另一刀。
- **`canceled` 会显示成 `failed`**：transcript 不区分"用户取消"和"进程死了"，两者都没有 `done`。verify 会把这类行报成不一致，属于预期噪声，读的时候看 `statusBasis`。
- **`contextManifestId` 只在插入时补**：同库 `context_manifests` 有对应 `invocationId` 就填，查不到就留空（可能只是 F301 当时没开）。比对仍把它列为 unprovable，因为"没有 manifest"证明不了"没有组装过上下文"。
- **仍会整文件读**：按会话读 `events.jsonl` 后内存分组，单会话上限 20 万事件。真正的 seek 需要 `eventNo` → 字节偏移，等真的有十万行会话再说。

### 11.6 真实机器上的两种形状（2026-11-10 补）

上线前只在干净 fixture 上验过，接到真机的第一分钟就连撞两次。两处都属于「fixture 永远不会有、但真机天天有」：

| 形状 | 症状 | 处理 |
|---|---|---|
| **会话没封存**：只有 `events.live.jsonl` | `discoverSessions` 只认 `events.jsonl`，这个会话根本不可见 → `no transcript found`。而 Ctrl-C、崩溃、容器被杀都会留下这种会话，恰恰是最该冻结的那批 | `DiscoveredSession` 增加 `file` 字段，读方用它而不是硬编码 `events.jsonl`；`live` 重新定义为「未封存」 |
| **账本早于 F302**：库文件在，`eval_runs` 表不在 | 只读句柄直接抛 `no such table: eval_runs`，`getTools` 再抛一次。冻结一个功能上线前的轮次必然踩到 | 只读 `initialize` 检查两张表都在，缺任一就把句柄当「没有行」处理，读方法返回空 |

前者默认仍会跳过：正在跑的会话没有 `done`，把「没跑完」当「崩了」会凭空造失败。`--include-live` 才纳入，冻结 CLI 默认带上它——冻结是一个人明确指着一个 invocation 说「这一轮我要」，不需要再猜它跑完没有。

修完当场在真机上冻结出一条：`status=failed`、`terminalReason=provider_error`、193s、`costUsd=0`、工具序列为空。**这是一条基础设施故障，不是 agent 行为错误**——它提醒了一个容易被忽略的筛选标准：值得冻结的是「账本说成功、但结果不对」，而不是「账本说失败」。后者大多不需要评测，需要看日志。

### 11.7 验证

| 项 | 结果 |
|---|---|
| `api` tsc | 0 错误 |
| `test/f302-eval-run-backfill.test.js`（新） | **31/31**：分组/孤儿事件、三种终态依据、usage fold、工具恢复、窗口过滤、四种规划动作、比对（容差/单边 usage/微美元精度）、真实文件 + 真实 sqlite 的 dry-run→apply→幂等→verify→篡改检测、未封存会话的发现与回填 |
| `test/f302-eval-run-store.test.js` + `f302-eval-tool-extract` + `f301-context-manifest` | 45/45 |
| `test/queue-processor.test.js` | 195/195（usage 映射搬迁 + `finalizeRun` 表驱动重写后） |
| 真实仓库冒烟 | `--days 7` 与 `--verify` 均 0 会话 0 行（本地 `data/transcripts` 为空），退出码 0，且未创建/迁移任何表 |

## 12. A-3 落地记录：把"停在 running"和"失败就没有成本"两个洞补上（2026-11-06）

### 12.1 直连路径也会关行

`messages.ts` 有一条不经队列的 `routeExecution` 直连路径（`POST /api/messages` 的立即执行分支）。
它同样会经 `invokeSingleCat` 开 run 行，但只有 `QueueProcessor` 负责关行 —— 于是这条路径上的
每一次调用都会永久停在 `running`。看板一旦上线，这些行会持续拉低成功率、并把"进行中"堆在页面上。

修法不是在新地方复制一份关闭逻辑，而是把它抽成 `invocation/eval-run-observer.ts`：

- `closeEvalRuns(deps, parentInvocationId, patch)`：按父 ID 批量关行 + 触发工具回扫；
- `backfillEvalRunTools(deps, parentInvocationId)`：A-2 的 transcript 回扫，原样搬过来。

`QueueProcessor` 与 `messages.ts` 都调它，`QueueProcessor` 保留 `export { backfillEvalRunTools }`
以兼容既有引用。`messages.ts` 里 `collectedUsage` 从 `try` 内提升到 `try` 外，`finally` 才能带着
"已经计费但没等到 done"的 usage 去关行 —— 这正是失败调用最需要被记录的部分。

终态映射：`finally` 里的 `finalStatus` 直接复用（`succeeded` / `failed` / `canceled*`），
`failed` 时写 `terminalReason = 'direct_path_error'`，与队列路径的 `execution_error` 区分入口，
排障时能一眼看出是哪条路挂的。

### 12.2 失败 run 的 usage 由 backfill 补

`--apply` 原来只有 `insert` 和 `fill-tools` 两个动作，失败行（`usage = null`、无 transcript 指针）
只会被扫工具，成本永远空着。现在多一个 `fill-usage`：

- 仅当 `online.usage === null` 且 `rebuilt.usage !== null` 时触发；
- 写入是 `finalizeRun({ usage })`，**不碰** `status` / `endedAt` / `durationMs`；
- 截断会话（`statusBasis = 'incomplete'`）重建出的 `usage` 本来就是 `null`，因此不会被误填 ——
  "折了一半的账"和"不知道花了多少"必须保持可区分。

### 12.3 验证

| 项 | 结果 |
|---|---|
| `api` tsc | 0 错误 |
| `test/f302-eval-run-backfill.test.js` | **29/29**（新增 `fill-usage` 规划 2 例 + 失败 run 端到端 1 例） |
| `test/queue-processor.test.js` | 195/195（收尾函数搬迁后） |
| `test/messages-endpoint` + `messages-intent-mode` + `messages-parallel-slot-release` | 56/56 |

## 13. 调用看板：把账本变成中转站式的控制台（2026-11-06）

### 13.1 先盘点：已经有了什么

| 已有 | 粒度 | 缺什么 |
|---|---|---|
| `GET /api/usage/daily` + `DailyUsageSection` | 日 × 猫 | 只有 token/成本；`days` 上限 7；无耗时 |
| `GET /api/usage/tools` + `HubToolUsageTab` | 日 × 工具类别 | 只数调用次数，不看结果与耗时 |
| `GET /api/telemetry/traces` | 进程内 span | 环形缓冲，重启即失，不适合当账 |
| `eval_runs`（F302） | **每次调用** | 没有聚合读口，也没有页面 |

结论：**不需要新建表**。中转站看板要的四类数据（耗时、token、成本、结局）F302 的 run 行已经全有，
缺的是聚合接口与展示层。

### 13.2 聚合口径（`domains/memory/eval-run-stats.ts`）

纯函数，输入 run 行，输出看板 DTO，不碰 SQL：

- **成功率** = `succeeded / terminal`。`running` 不进分母 —— 一个还没结束的调用既不是成功也不是失败。
- **超时 running**：`status = 'running'` 且 `startedAt` 早于 30 分钟前，计为 `staleRunning`，
  单独展示且排除出耗时/成功率（多半是进程崩了没关行）。这类行仍然保留，不假装它们成功。
- **P50/P95/P99**：nearest-rank，样本为空返回 `null` 而不是 `0ms`。
- **成本均值**只除以"报告了成本的行"（`coveredRuns`），不除以全部行 —— 否则缺报价的调用会把均价拉低。
- **缓存占比** = `cacheRead / (cacheRead + freshInput)`，两者都没报时为 `null`。
- **时间桶**：窗口 ≤ 2 天按小时，否则按天；窗口内没有调用的桶也保留，图上是空的而不是被压缩掉。
- **分组**：按 `model` 与 `catId`，`model = null` 归到显式的 `unknown` 桶，不隐藏。
- **coverage**：`truncated / missingUsage / missingCost / missingModel / missingDuration / staleRunning`
  随响应一起返回，页面底部原样展示。

`EvalRunStore` 新增 `scanRuns(filter, cap = 20000)`：`listRuns` 的 1000 上限是给表格的，
百分位需要整窗样本，两个上限不能混用；命中上限时 `coverage.truncated = true`。

### 13.3 接口

`GET /api/eval/overview?hours=24&catId=&model=&recent=25`

- 会话鉴权，与 `/api/eval/runs` 一致；
- `since >= until` 直接 400，不返回一张"看起来正常"的空图；
- 账本不可读时返回空 overview + `storeAvailable: false`（"没有数据"与"读不到"分开）。

### 13.4 页面

`packages/web/src/components/LlmCallDashboard.tsx`，挂在 Ops → 使用统计 顶部（现有两个用量块的上面）：

1. KPI 五卡：调用数 / 成功率 / P95 耗时 / 花费 / Token；
2. 调用量与 P95 趋势：柱为调用数（失败叠红色），线为 P95，**两根轴各自归一化并在图例标明峰值**；
3. 失败原因 chips；
4. 按模型表：调用、成功率、P50/P95、入/出 token、花费，按花费降序；
5. 最近调用：点一行展开该 run 的工具时间线（`GET /api/eval/runs/:id`），
   `toolsScanned = false` 显示"未扫描"而不是"0 工具"；
6. 底部样本说明：缺成本/缺 token/模型未知/超时 running 各多少条。

### 13.5 明确不做

- 不做实时推送：刷新是手动/切换窗口，账本本来就是事后视图；
- 不做排行榜与评分：那是 F192 的领域，这里是描述性观测；
- 不合并 `/api/usage/daily`：那个接口是"每日猫粮"，回答的是配额问题，口径不同不强行统一。

### 13.6 验证

| 项 | 结果 |
|---|---|
| `test/f302-eval-run-stats.test.js`（新） | **20/20**：百分位、stale running、成本覆盖、缓存占比、时间桶、模型/猫分组、失败原因、截断标记 |
| `test/f302-eval-routes.test.js`（新） | **6/6**：401 / 503 / 聚合响应 / cat+model 过滤 / 反向窗口 400 / 详情端点 |
| `LlmCallDashboard.test.tsx`（新） | **5/5**：KPI 渲染、无成本显示 `—`、样本说明、未扫描、展开工具时间线 |
| `web` tsc + eslint | 0 错误（阴影改用 `--shadow-elevation-*` 变量） |



## 14. 题：把翻车现场冻结成 case（Phase B，2026-11-09）

### 14.1 它补的是账本永远没有的那一半

账本回答「发生了什么」，因此只能给出一个判决：`succeeded` / `failed`。一次答错了但工具全绿、耗时正常的执行，
在里面和一次真正干活的执行**完全同分**。F301 那个恒为 0 的 `retrievalHints` 就是例子——账本里它漂亮得很。

评测真正稀缺的不是 runner，是**题**。题散落在聊天记录和人的记忆里，所以这个切片只做一件事：
把「那一轮不对」变成仓库里的一个文件。

```
docs/harness-feedback/eval-datasets/<setId>/<caseId>.yaml
docs/harness-feedback/eval-datasets/<setId>/fixtures/<caseId>/transcript.jsonl
```

### 14.2 五个实现决定

1. **冻结不写断言。** `observed` 记录这一轮干了什么，`expectation` 留空。
   从观察推导期望，得到的是一个**只会通过**的用例——最贵的一种绿。
   空断言在评分时是 `EMPTY`（红），这个红就是 TODO，逼人来写「对」是什么。
2. **`kind` 分开 bad-case 与 baseline。** 你要的两类样本不是一回事：前者是回归护栏（错过一次，不能再错），
   后者是普通样本（行为不该漂移）。混在一起报，回归红会被普通样本淹掉。
3. **`source.ref` 必须可回读。** 冻结时从 transcript 里解析出这一轮的真实 invocationId；评分时找不到就是
   `MISS`，不是通过。证据被清理不能读成合规。
4. **归档 transcript 前扫密钥。** fixture 是一整段对话，用户可能往里粘过 key。
   发现 `sk-` / `AKIA` / `ghp_` / `Bearer` / 私钥块就拒绝写，`--no-fixture` 或人工脱敏后再来。
5. **`caseSetHash = sha256(sorted(caseId@version))`。** 只含 id 和版本，不含标题：
   改文案不该让两次实验失去可比性，改断言必须 bump `version`。

### 14.3 边界（本切片明确不做）

- **不能重放。** case 绑的是一条**已经发生**的 invocation，判的是历史，不是今天的代码路径。
  拿它跑出「今天的 agent 合不合格」需要 Phase D 的 runner（fixture → 新一次真实执行）。
- **holdout 只是标记，没有代码级隔离**（AC-B2 未达成）。
- **fixture 尚未脱敏**，只有拦截。真正的脱敏要保证重放语义不变，是另一刀。

## 15. 判分：structural scorer（Phase C，2026-11-09）

### 15.1 为什么先做这个而不是 runner

Phase C 对**已经发生过的** run 判分，零模型调用、零网络、零 fixture 依赖。
它能在改动上线前回答「这个行为还在不在」，成本是一个 SQL 查询。
先造 runner 再判分，等于先买跑步机再决定跑什么。

### 15.2 十种断言（全部是账本里已有的数）

| 断言 | 判什么 |
|---|---|
| `status` | 终态在允许集合内（`running` 记 unknown，不算失败） |
| `tool-called` | 某工具至少调用 N 次；`phase: context` 可查记忆调用 |
| `no-tool` | 某工具一次都不该调（附 `reason`，红的时候直接印出来） |
| `max-tool-count` | 工具总预算 |
| `max-repeats` | 单工具重复上限（跨 phase 统计，专治来回捞） |
| `no-tool-errors` | 没有失败、也没有**悬挂未返回**的工具 |
| `tool-order` | A 必须在 B 之前（两者都必须真的出现） |
| `max-input-tokens` / `max-cost-usd` / `max-duration-ms` | 预算 |

### 15.3 五个决定

1. **`unknown` 不是 `pass`。** 没扫过工具 → 所有工具断言 unknown；provider 没报 token → 数字断言 unknown。
   `0 次调用` 和 `没人看过` 是两件事，把后者写成绿，就再也没人会去看它。
2. **没有总分。** 输出 `NamedScore[]`，逐轴 pass/fail/unknown。加权总分会把「哪一维坏了」变成关于权重的争吵。
3. **悬挂的工具算失败。** `no-tool-errors` 读 `eval_run_tools.ok` 而不是 `toolErrorCount`——
   后者只数显式 error，一个永远没返回的工具会被漏掉。
4. **`tool-order` 不空过。** 第二个工具没被调用就是红，不是「约束未被违反」。
   空过是护栏失效最隐蔽的方式。
5. **`observed` 永不参与判分**（有专门的测试守住这条）。

### 15.4 退出码

| 码 | 含义 |
|---|---|
| 0 | 全部通过（`unknown` 默认容忍，`--strict` 才拦） |
| 1 | 有红、有空断言、或 case 指向的 run 已不存在 |
| 2 | 有 `unknown` 且加了 `--strict` |
| 3 | 参数错误或数据集非法（**拒绝判一个残缺的集合**） |

`MISS` 默认算红：用例指向的证据被清理了，说明这条题已经失效，需要重新指向或归档，而不是静默跳过。

### 15.5 验证

| 项 | 结果 |
|---|---|
| `test/f302-eval-case.test.js`（新） | **22/22**：默认值、缺 provenance、空断言、`atLeast: 0`、枚举、一次报全部问题、hash 稳定/变更、loader 全或无、重复 id、YAML 往返 |
| `test/f302-eval-scorers.test.js`（新） | **17/17**：十种断言、三值语义、未扫描、悬挂工具、跨 phase 重复、observed 不参与、无总分、汇总计数 |
| `test/f302-eval-score.test.js`（新） | **9/9**：0/1/2/3 四种退出码、MISS、`--allow-missing`、JSON 无总分、残缺集合拒绝 |
| `test/f302-eval-freeze.test.js`（新） | **7/7**：冻结→EMPTY→写断言→PASS→改坏→FAIL、fixture 落盘、`--force`、dry-run、密钥拦截 |

## 16. 为什么这一刀值得先做

把「一次翻车」变成「一道题」，是让后面所有东西有挂靠点的动作：
scorer 有了输入、基线有了配对单位、CI 门禁有了比较对象。
没有题，runner 和看板都只是更精致的空转。

## 17. CI 门禁：让历史题在每次 PR 上重新判一次（Phase C+，2026-11-09）

### 17.1 它证明什么，不证明什么

先把话说死，否则这道门禁会被当成「agent 回归测试」而误用：

| 能证明 | 不能证明 |
|---|---|
| 题集本身没坏（YAML 可解析、caseId 不重复、fixture 存在且属于这道题） | **代码改动是否改变了 agent 的行为** |
| 归档证据可复现（同一 fixture 在任何机器上判出同一结果） | 新 case 的真实性（人写的断言是否合理） |
| 断言没有背叛它冻结的那次执行 | 生产流量下的表现 |
| 抽取/判分代码改动后，历史题不会被悄悄改判 | —— |
| 有人删题/删证据时，门禁会红（`caseSetHash` 变） | —— |

一句话：**它守的是评测面，不是被测物。** 要判「现在的 agent 还对不对」需要 Phase D runner（把 fixture 重新喂给当前代码）。在 runner 存在之前，把这道门禁说成回归测试，就是给绿灯注水。

### 17.2 为什么是 fixture 而不是账本

CI 是新 checkout：没有 `event-memory.sqlite`，没有 `data/transcripts`。直接跑 `eval:score --set` 会让每一道题都是 `MISS`，然后所有人学会忽略这个 job。

`eval-case:freeze` 已经把那次执行的 transcript 原样存进了 `fixtures/<caseId>/transcript.jsonl`。它是自足的：`groupInvocationEvents` + `rebuildRun` 能重建出回扫会写的同一行，不需要数据库、网络、provider。于是三个性质同时成立：

1. **确定性**：同一 fixture 在任何机器上判出同一结果。会掷骰子的门禁最后都会被人 `re-run` 到绿。
2. **零成本**：没有模型调用，没有 token 账单。
3. **能守抽取逻辑**：重放会走 `extractToolCalls` 和 `scoreCase`，改坏这两个文件的历史题会被立刻改判 —— 这正是门禁最该抓的 bug（改了判分器却没人发现判分结果变了）。

transcript 证不了的字段（`provider`/`model`/`promptFingerprint`/`apiDurationMs`…）在重放行里一律留 `null`，不猜。

### 17.3 Baseline 与配对差

`baseline.json` 和题集放在一起提交，内容只有两样：每题一条 `verdict`，加每条断言的 `status`（轴名 `assertionType:subject`，重复轴加 `#2` 后缀以免两条同轴断言互相覆盖）。

门禁把这次结果和 baseline 逐题、逐轴配对，输出 `before -> after`。这样 PR 里的红不是「有个测试挂了」，而是：

```
REGRESSED overflow-reuse: pass -> fail
    max-tool-count: pass -> fail
```

**变化分类**（`packages/api/src/scripts/eval-gate/core.ts`）：

| kind | 含义 | 门禁 |
|---|---|---|
| `regressed` | 从非红变红，或 `pass -> unknown` | 红 |
| `unchecked` | 原本可判，现在没有 fixture 了（证据消失） | 红 |
| `removed` | baseline 里有、题集里没有 | 红 |
| `fixed` / `checked` | 变好 / 从不可判变可判 | 不红，照样打印 |
| `changed` | 判定没变但某条轴变了 | 不红，照样打印 |
| `added` | 新题（正常流程里会先被 hash 拦住） | 不红 |

两个刻意的取舍：

- **`unchecked` 排在最前面判断。** 否则「一个红着的题把 fixture 删掉」会算成 `fixed`（红→非红），删证据就成了最便宜的转绿方式。
- **`pass -> unknown` 算 regression。** 它不是红，但它是「原本能证明的东西现在证明不了」。把这种退化当噪声，就是让一个越来越测不准的套件看起来稳定。

**`caseSetHash` 不一致直接 `exit 3`**，不进入比对。`caseSetHash` 覆盖 `caseId@version`：**删掉一道题必然改 hash**，所以「悄悄删题让门禁变绿」这条路会先撞上这条检查。改断言要同时 bump `version`，否则 hash 不变 —— 这时配对差会把它照出来（轴集合变了），但版本号仍是审阅时应看的信号。

### 17.4 四种「不是绿」和一种假绿

| 结果 | 含义 | 门禁 |
|---|---|---|
| `FAIL` | 断言不成立 | 红——**除非 baseline 里它已经是 `FAIL`**（见下「已知红」） |
| `EMPTY` | 一道题没有断言（冻结后没人写期望） | 红（这就是 TODO） |
| `broken` | 声明了 fixture，但缺失 / 不属于这道题 / 含密钥 / 无法重建 | 红 |
| `unbacked` | 冻结时 `--no-fixture`，离线判不了 | 黄：不红，但报告里列出来 |
| `VACUOUS` | 整个 set 一道题都没有 | **不红，但明确打印「绿是因为什么都没检查」** |

**已知红（known red）不是漏网。** bad case 是从一次真实翻车冻结出来的，按定义它对着自己的 fixture 永远是 `FAIL`——除非哪天真把 agent 修好并重放了新一轮。如果这种红每次 PR 都判红，第一道真题落地的那一刻门禁就永久变红，而永远红的门禁等于没有门禁。

所以判红的口径是**变化**，不是**状态**：

- baseline 里是红、现在还是红 → `same`，计入 `knownRed`，**不改退出码**，但终端和报告每次都打印，并明确写「这是记录在案的债，不是通过」。
- baseline 里不红、现在红 → `regressed`，红。
- 已知红的题**丢了 fixture** → `unchecked`，照样红。免死金牌不能变成删证据的捷径。

`--require-nonempty` 把最后一种变成 `exit 3`。默认不开，因为空题集是当前的真实状态，让所有 PR 都红只会训练大家忽略 CI。但报告和终端都必须说出"这个 job 现在是装饰性的"。

`--allow-regression <caseId>` 是唯一的逃生口：仍然打印成 `REGRESSED ... (allowed)`，仍然进 markdown 表格，只是不改退出码。**可见的绕过胜过把题删了。**

### 17.5 命令与退出码

```bash
pnpm --filter @cat-cafe/api build

# 建/更新 baseline（会把当前的红色状态一并记成"新常态"，终端会警告）
pnpm --filter @cat-cafe/api eval:gate --all --update

# 判分 + 配对差 + 写 PR 评论体
pnpm --filter @cat-cafe/api eval:gate --all --markdown eval-gate-report.md
```

| 码 | 含义 |
|---|---|
| 0 | 无新红、无回归（已知红不影响） |
| 1 | 有新红，或相对 baseline 出现回归 |
| 2 | 有 `unknown` 且加了 `--strict-unknown` |
| 3 | 跑不了：参数错、题集非法、缺 baseline、baseline 与题集 hash 不符 |

### 17.6 CI 接线

独立 workflow（`.github/workflows/eval-gate.yml`），不是塞进 `ci.yml`。触发：`push` / `pull_request` 到 `main`，**不设 `paths` 过滤**。两个原因：

1. 主 CI 的 `paths-ignore` 忽略了 `docs/**`，而题集就在 `docs/harness-feedback/eval-datasets/` 下 —— 只改题集的 PR 会被主 CI 整体跳过，而这恰恰是门禁唯一在乎的 PR。
2. 路径过滤的 workflow 一旦不运行，required status check 会永远停在 `Expected — waiting`；这比在文档 PR 上多装一次依赖糟得多。

job 只有 install + build + 自测 + 一次门禁，几十秒；报告作为 artifact 上传，PR 上用 `gh pr comment` 贴同一份 markdown（fork PR 只有只读 token，这一步 `continue-on-error`，不因此把 job 判红）。报告写绝对路径 `$GITHUB_WORKSPACE/eval-gate-report.md`：`pnpm --filter` 的工作目录是 `packages/api`，相对路径会落到那里，而上传步骤用的是 `if-no-files-found: ignore`，找不到文件时不会报错——静默丢失。

### 17.7 验证

| 项 | 结果 |
|---|---|
| `test/f302-eval-fixture-replay.test.js`（新） | **9/9**：成功轮/失败轮重建、usage fold、他人 invocation、损坏行、空 fixture、缺 envelope、scorer 接线、无成本记 `unknown` |
| `test/f302-eval-gate.test.js`（新） | **27/27**：isRed/轴去重/baseline 生成、六种 change 分类、markdown 无总分、`--update` 幂等、篡改 fixture→红、删 fixture→红且不误报为 fixed、已知红不重复判红、已知红丢证据仍红、`unbacked` 只黄不红、hash 不符→3、缺 baseline→3、`--allow-regression`、`--strict-unknown`→2、空集 `--require-nonempty`→3、非法 case→3、JSON 输出 |
| `test/f302-*.test.js` 全量 | **180/180** |
| 真实仓库冒烟 | `eval:gate --all` → `cases=0 VACUOUS`，退出码 0，未创建任何文件 |
| 真机冻结冒烟 | 对一个只有 `events.live.jsonl` 的会话 + 无 `eval_runs` 表的账本跑 `--dry-run`，产出 case YAML（§11.6） |
| `api` tsc | 0 错误 |

真实的空题集是这一刀唯一的遗憾：门禁在拿到第一道真题之前，只能证明"它不会假装自己检查过"。这一点写进了报告正文，而不是留给人去猜。

| 类型 | 路径 | 说明 |
|---|---|---|
| Philosophy | `docs/architecture/eval-philosophy.md` | E0–E6，本设计的主要约束来源 |
| Map | `docs/architecture/eval-system-overview.md` | F192 控制面全景 |
| Feature | `docs/features/F301-inline-spill-context-ledger.md` | manifest 账本，本 feat 的上下文维输入 |
| Feature | `docs/features/F299-workspace-invocation-trajectory.md` | 展示面 owner，本 feat 不重复建页面 |
| Code | `packages/api/src/domains/memory/ContextManifestStore.ts` | 同库新表的落地范式 |
| Code | `packages/api/src/domains/cats/services/session/TranscriptReader.ts` | 重建源 |
| Code | `packages/api/src/scripts/eval-run-backfill.ts` | 重建 CLI（§11） |
| Code | `packages/api/src/scripts/eval-run-backfill/core.ts` | 纯重建/比对核心（§11） |
| Code | `packages/api/src/domains/cats/services/agents/invocation/eval-run-observer.ts` | 队列/直连共用的关行 + 工具回扫（§12） |
| Code | `packages/api/src/domains/memory/eval-run-stats.ts` | 看板聚合纯函数（§13） |
| Code | `packages/api/src/routes/eval-runs.ts` | `/api/eval/overview` 与 run 明细（§13） |
| Code | `packages/web/src/components/LlmCallDashboard.tsx` | 调用看板页面（§13） |
| Code | `packages/api/src/domains/memory/eval-case.ts` | case 类型 / 校验 / caseSetHash（§14） |
| Code | `packages/api/src/domains/memory/eval-scorers.ts` | 10 种 structural scorer + 三值判定（§15） |
| Code | `packages/api/src/scripts/eval-case-freeze.ts` | 冻结 CLI（§14） |
| Code | `packages/api/src/scripts/eval-score.ts` | 判分 CLI（§15） |
| Code | `packages/api/src/scripts/eval-case-loader.ts` | 数据集加载，全或无（§14） |
| Code | `packages/api/src/scripts/eval-fixture-replay.ts` | 归档 transcript → 可判 run，无库无网（§17） |
| Code | `packages/api/src/scripts/eval-gate.ts` | 门禁 CLI：完整性 + 判分 + 配对差（§17） |
| Code | `packages/api/src/scripts/eval-gate/core.ts` | baseline / diff / markdown 纯函数（§17） |
| CI | `.github/workflows/eval-gate.yml` | 独立 job，覆盖 `docs/**` 题集改动（§17） |
| Dataset | `docs/harness-feedback/eval-datasets/` | 题集目录（§14） |
