---
feature_ids: [F301]
related_features: [F148, F296, F263, F299]
topics: [context-transport, prompt-injection, inline-spill, context-budget, provenance]
doc_kind: spec
created: 2026-11-05
description: "把 Inline & Spill 的续读指针变成可执行参数，并为每次 invocation 记录可查询的上下文账本（inline/spill），同时把 prompt 内重复的覆盖度声明收敛为一处。"
description_source: human
description_author: operator
tips_exempt: "内部 context transport 契约；不新增用户可操作入口，只为 prompt 预算与可审计性服务。"
---

# F301: Inline & Spill Context Ledger — 可执行续读指针 + 每次执行的上下文账本

> **Status**: Step 1–4 landed | **Owner**: Maine Coon (@codex) | **Priority**: P2
>
> 起点：operator 读《Super-agent 设计探索》后提出「Thread/Session + Inline & Spill + 每次执行附 ID」，
> 要求先与现有 F148 对照，避免重复造轮子。

Architecture cell: `identity-session` + `memory`（沿用 F148/F296 的边界，不新建 store 家族）

Map delta: **none** — reuse `event-memory.sqlite`（同库新表，可 JOIN `event_memory`）、reuse
`cat_cafe_get_thread_context` / `cat_cafe_get_message` / `cat_cafe_search_evidence` 作为下钻入口。

## Why

F148 已经实现了 Inline & Spill 的两半：inline 侧有 burst / anchors / tombstone，spill 侧有
`buildTombstone` 的省略摘要。但落地时有三处断点，导致「模型知道被省略了，却翻不回去」：

1. **续读入口是关键词，不是坐标**。`buildTombstone` 手里已有 `omitted[0].id` 与
   `omitted[last].id`，却只输出 `search_evidence("关键词")`——模糊匹配，可能搜到别的，也可能搜不到。
   `get_thread_context` 本身已支持 `messageId` 窗口读，基础设施是现成的。
2. **没有 per-invocation 的上下文清单**。`CoverageMap` 只作为 briefing 卡片/返回值存在，
   「这次调用到底 inline 了什么、spill 了什么」既不可审计，也无法统计 spill 命中率。
3. **同一个事实说三遍**：信封头（`N 条已摘要`）、`[Context Coverage Map]` JSON、tombstone。
   其中 JSON 最贵且模型无法直接使用（anchorIds 等长 ID 全在里头）。

## What

### Step 1 — 续读指针可执行化

`context-transport.ts`：

- `ContextTombstone` 增加 `fromMessageId` / `toMessageId` / `threadId` / `resumePointer`。
- `resumePointer` 形如
  `cat_cafe_get_thread_context(threadId="thr_x", messageId="…", before=37, after=0)`；
  `before` 按 `get_thread_context` 的 schema 上限夹到 50，超出时追加
  `// range longer than 50: chain from the oldest returned messageId`——否则模型会误以为一次读全。
- `formatTombstone` 输出 `Range: <from>..<to>` 与 `Resume:`（精确指针在前，关键词 hint 兜底）。
- `formatAnchors`：anchor 正文被截断时追加
  `-> cat_cafe_get_message(messageId="…", mode="full")`。

### Step 2 — ContextManifestStore（可查询账本）

新表落在 `event-memory.sqlite`（同库以便 JOIN，独立连接）：

```sql
CREATE TABLE IF NOT EXISTS context_manifests (
  invocationId TEXT PRIMARY KEY,
  threadId     TEXT NOT NULL,
  catId        TEXT NOT NULL,
  createdAt    INTEGER NOT NULL,
  manifest     TEXT NOT NULL   -- JSON: inline + spill
);

-- Step 4：spill 采纳率（一次 windowed thread 读 = 一行）
CREATE TABLE IF NOT EXISTS context_spill_hits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  invocationId TEXT NOT NULL,   -- JOIN context_manifests
  threadId     TEXT NOT NULL,   -- 这次读的是哪个 thread
  messageId    TEXT NOT NULL,   -- 窗口中心
  beforeN      INTEGER,
  afterN       INTEGER,
  outcome      TEXT NOT NULL,   -- 'ok' | 'not_found'
  at           INTEGER NOT NULL
);
```

manifest 只存**地址与边界**，不存正文、不存 token 数（可由 `count`/`chars` 推导，避免引入分词器依赖）：

```json
{"v":1,"threadId":"thr_x",
 "inline":{"burst":{"count":3,"fromMessageId":"…010","toMessageId":"…012"},
           "anchors":[{"messageId":"…001","reason":"thread_opener","chars":400}],
           "pointers":[{"kind":"doc","id":"docs/…md#L120"}]},
 "spill":[{"kind":"message_range","fromMessageId":"…000","toMessageId":"…009",
           "count":10,"requiresChaining":false,
           "expand":{"tool":"cat_cafe_get_thread_context",
                     "args":{"threadId":"thr_x","messageId":"…009","before":10,"after":0}},
           "reason":"omitted","pointerShown":true}]}
```

`spill[]` 的两个新字段各自堵一个洞：

| 字段 | 不记会怎样 |
|---|---|
| `reason: 'omitted' \| 'burst_trim'` | 预算把 burst 头裁掉时，那批消息既不在 inline 也不在 `omitted` —— 账本会出现静默空洞，而这正是账本存在的理由 |
| `pointerShown: boolean` | tombstone 被预算裁掉后模型从未见过指针；若仍计入分母，采纳率会读成「无视了一个它根本没看到的指针」 |

写入链路（全程 **fail-open**，写失败只 `log.warn('[F301] context manifest write failed')`，不影响 turn）：

`assembleSmartWindowContext`（token 裁剪之后构造）→ `IncrementalContextResult.contextManifest`
→ `route-serial` / `route-parallel` 传给 `invokeSingleCat` → invocationId 生成后、provider 启动前落库。

读取链路：

- `GET /api/sessions/:sessionId/invocations/:invocationId` 多返回一个可选 `contextManifest`。
- MCP `read_invocation_detail` 在事件列表之上渲染一段：

```
[context manifest] inline: 3 msg(s) (…010..…012), 1 anchor(s), 0 pointer(s) | spill: 1 range(s)
  spill: 10 msg(s) …000..…009
    expand: cat_cafe_get_thread_context(threadId="thr_x", messageId="…009", before=10, after=0)
```

warm path（无 spill）不产出 manifest，`read_invocation_detail` 输出与旧版逐字一致。

### Step 3 — prompt 内覆盖度声明收敛为一处

- 删除 `[Context Coverage Map]` 的 JSON 序列化；`coverageMap` **仍以结构化对象随 packet 返回**，
  由 eval / briefing 卡片 / manifest 消费。
- prompt 里省略事实只由 tombstone 声明一次（区间 + 续读）；信封头保留其信封语义
  （`N 条已摘要 / M 条详细`，用于剥离注入块与给人看的方向感）。
- 降级阶梯同步收敛：`recall pointer → thread memory → anchors → tombstone → burst`。

**对 F148 AC-D2 的修订**：原 AC 写的是「coverage map JSON 对象随 context packet 投递」。
本次保留"随 packet 投递"（结构化字段），去掉"序列化进 prompt"。理由：JSON 里的每一项
（omitted/burst/anchorIds/participants/timeRange）tombstone 已用一行说清，而 anchorIds 是 30+ 字符
的长 ID，纯付 token 无收益。

### Step 4 — spill 采纳率埋点

**埋点位置**：`GET /api/callbacks/thread-context` 的 `messageId` 分支。这是全流程唯一同时握有
「调用方 `invocationId`」和「实际读取参数（threadId/messageId/before/after）」的点。窗口读是唯一
能执行 spill `expand` 的调用形状，所以只用它做分母；`get_message` 走的是另一套 anchor 遥测（F236）。

**记录时机**：命中（`ok`）与 404（`not_found`）都记。**「跟着指针去但扑空」比「根本没去」更值得报警**
——那说明 `toMessageId` 落库时就已经失效了。

**聚合**：`GET /api/telemetry/context-spill?hours=24`（需 session auth）

```json
{"window":{"startMs":0,"endMs":0},
 "invocationsWithSpill":12,            // 有 spill 的 invocation
 "invocationsWithVisiblePointer":11,   // 其中指针真的进了窗口（真实分母）
 "exactPointerFollows":6,              // 命中 toMessageId
 "inRangeFollows":2,                   // 在区间内翻页但没从右端进
 "unrelatedThreadReads":1,             // 同 thread 但落在区间外
 "failedPointerAttempts":0,            // 跟着指针走却 404
 "orphanHits":0,                       // 有 hit 无 manifest（接线信号）
 "pointerAdoptionRate":0.5455,
 "rangeAdoptionRate":0.7273}
```

口径三条，写死在 `getSpillAdoption` 里：

1. **分母只算 `pointerShown !== false`**。tombstone 被裁掉的 spill 照样记账，但不参与采纳率。
2. **`exact` 与 `inRange` 分开计**，且 `exact` 优先——一次调用只归类一次，避免重复计数。
3. **这是相关性，不是因果**。模型可能出于自己的理由读那一段，所以这个数只能用来发现
   「指针全死」「inline 预算切错」，不能当作「模型引用了它」的证据。

第 4 条口径（易踩错，单独说）：`unrelatedThreadReads` 的判定基准是**全部 spill 区间**，不是
「可见区间」。`burst_trim` 那段没有指针、但地址空间真实存在；若模型恰好读到那里，那是
「不可测量的命中」，不是「无关读取」。用可见区间做基准会把这类读取误报成无关，
进而高估 inline 切得不准的程度。


不跑服务时的等价查询（`sqlite3 data/event-memory.sqlite`）：

```sql
SELECT m.invocationId, m.manifest IS NOT NULL AS has_manifest, COUNT(h.id) AS window_reads
  FROM context_manifests m
  LEFT JOIN context_spill_hits h ON h.invocationId = m.invocationId
 WHERE m.createdAt >= (strftime('%s','now') - 86400) * 1000
 GROUP BY m.invocationId
 ORDER BY m.createdAt DESC;
```

## Non-goals

- 不做 LLM 语义压缩（长程记忆仍是开放问题；先解决指针形状，压缩是另一个量级的成本与不确定性）。
- manifest **不进窗口**。窗口里只有那 1 行 tombstone；账本只进库，供审计/命中率统计。
- 不新增 `spill → 触发它的 invocationId` 之外的图能力（该边已随 manifest 落地：谁把这段挤出去的，
  查 invocation 即知）。

## Verification

| 套件 | 覆盖 | 结果 |
|---|---|---|
| `api/test/f148-context-transport.test.js` | F301 精确指针 / anchor 续读 / manifest 构造（含 `reason` / `pointerShown` / `burst_trim`） | pass |
| `api/test/f301-context-manifest-store.test.js` | store round-trip、幂等 replace、采纳率口径（exact / inRange / 分母过滤 / 404 / orphan / 窗口外 / 隐藏区间不算无关） | pass |
| `api/test/f148-assemble-incremental.test.js` | AC-D2 改为断言结构化返回 + prompt 不含 JSON | pass |
| `api/test/f296-a4-sparse-prompt-acceptance.test.js` | prompt 段落白名单去掉 coverage map；新增「省略事实恰好出现一次」 | pass |
| `mcp-server/test/f301-context-manifest.test.js` | `read_invocation_detail` 渲染 manifest 摘要；无 manifest 时逐字不变 | 4/4 pass |
| 上述四个 api 套件合跑 | — | 139/139 pass |
| 上下文/路由回归（`f98-route-inject`、`route-strategies`、`incremental-context-budget`、`incremental-context-prompt-budget`、`context-assembler`、`thread-context-keyword-scan`、`f148-context-briefing`、`f148-context-eval`、`f296-context-continuity`） | 改动未波及既有契约 | 单跑/拆分后全绿（`route-strategies` 124/124） |
| `api/test/callback-routes*.test.js` | 埋点所在路由（含 `messageId` 窗口读与 404 分支）无回归 | 205/205 pass |

回归 note：本沙箱发现三处**既有**的 Windows 环境问题，均已顺手修掉或标注，与 F301 逻辑无关：

1. `context-assembler.test.js` 用 `new URL(...).pathname` 取模板路径，Windows 下得到 `/D:/…`，
   `after` hook `ENOENT` 并连带 3 个断言失败 → 改 `fileURLToPath`。
2. `callback-routes.test.js` 用 `startsWith('/')` 判断图片路径是否绝对 → Windows 盘符路径不满足，
   改 `path.isAbsolute`。
3. 9 个 api 测试文件同一进程并行跑会偶发 `EPERM mkdir …data/logs/api`（多 suite 抢日志目录），
   单跑必绿——批量回归不要用「一次传 9 个文件」判红绿。



## Known gaps

- 中文关键词抽取按非 CJK 切词，会把整个短句当"词"（`继续讨论认证回滚的边界条件`）。Step 1 之后
  它已降级为兜底入口，影响变小；彻底修需引入分词，属 P3。
- 采纳率是**相关性代理**，且只覆盖 `get_thread_context` 的窗口读。模型若改用 `search_evidence`
  或 `get_message` 找回同一段内容，不计入分子——宁可低估，不要虚高。
- 只记录「读了哪一段」，不记录「读到的东西有没有被用进回答」。后者需要答案侧归因，不在本次范围。
