---
doc_kind: plan
created: 2026-12-01
topics: [memory, curation, collaboration, session-continuity]
description: "知识动态委托整理与子任务会话关联的实施计划。"
status: ready_for_review
tips_exempt: incremental entry within the existing memory hub; in-place source and draft guidance is included in the UI
---

# Memory Curation and Continuation Implementation Plan

**Feature:** 待立项 — `docs/design/memory-curation-and-continuation.md`
**Goal:** 让用户从有权限的知识动态选择原始资料，交给指定 Agent 在明确的新 Thread 中生成有来源的整理草稿，并在既有 multi-mention 子任务回流与补充时保留责任、上下文和实际 Session 绑定。
**Acceptance Criteria:**
1. 知识动态提供权限过滤后的待整理候选、推荐原因、来源摘要和稍后/忽略偏好。
2. 用户可选择候选、产物类型、可用 Agent 和补充要求，预览重新核验的来源后生成受控整理上下文，创建一个新 Thread 并沿现有 Message/Invocation 执行；系统不自动保存、启用 Guard 或发布工作流。
3. multi-mention 子任务结果、缺口和失败原因沿现有责任链回到直接调用者；可使用单目标 continueFrom 发起新补充，以新幂等身份引用原任务和结果，并在执行前后保留可核验的来源、上下文和实际 Session 绑定。
4. 目标 Session 不可验证时，系统显示明确的降级状态，不把同 Agent+Thread 或最近 active Session 当作原 Session 证据。
5. 本轮不实现错误自动聚类、自动启用规则、整理草稿自动写回、任意交互问题绑定、同 Thread 多独立 Session 或跨重启完整问答恢复；multi-mention request 仍是进程内对象。
6. Thread 创建接口当前不接收服务端幂等键；本轮用按认证 owner 隔离的浏览器未决标记和用户显式核对阻止盲目重建。浏览器存储被清理、切换设备或多标签页并发时，客户端无法证明之前的创建是否成功，服务端幂等创建记录属于后续能力。
**Architecture cell:** memory / dispatch / identity-session
**Map delta:** none
**Map delta why:** 只在既有 memory、dispatch 和 identity-session ownership 内增加读组合与关联字段，不新增顶层所有权。
**Architecture:** 原始 Marker、Thread、Invocation、TurnExecution 和 SessionChain 继续由各自 owner 保存。新整理入口只生成受控 prompt 和普通任务；续接关联复用现有责任链、continuity capsule、TurnExecution 和 SessionChain 真相源，不能另建并行队列或用推断状态覆盖原记录。
**Tech Stack:** TypeScript、Fastify、SQLite presentation table、现有 MarkerQueue/Thread/Invocation/Session stores、React/Next、Vitest/Node test。
**前端验证:** Yes — 需要用隔离 fixture 验证 loading、empty、error、来源不可读、禁双击、失败重试和任务导航。

## 生命周期对象与状态门禁

| 对象 | 唯一 owner | 状态转移 | 旁路 API 禁止事项 |
|---|---|---|---|
| Curation candidate projection | MarkerQueue；用户偏好由 knowledge curation presentation table 持有 | visible → snoozed/dismissed → visible（到期或用户恢复）；candidate 本身沿既有 captured/normalized/needs_review 流转 | 不得用前端筛选绕过 source collection ACL；不得把整理状态写进 Marker 的运行状态 |
| Curation submission | 新建 Thread 与既有 Message/Invocation/Queue 组合 | preparing → prepared → creating_thread → sending → delivered；发送重试复用 Thread 与幂等键；执行状态在该 Thread 查看 | 不得用模型自述伪造进度；不得自动启用 Guard/workflow；不能把 HTTP 接收当模型完成 |
| Strict continuation reference | source facts 不可变；执行入口核验目标 | referenced → admitted → verified，或 target_changed/unknown/unavailable；terminal source 只能作为历史来源 | 不得复活 sealed Session、复用旧 callback token、静默 reborn 或按最近 active 猜目标 |
| Session binding projection | SessionChain/invocation execution owner | requested → verified_same_logical_chain / verified_new_session / unknown / unavailable | 不得只凭 resume 参数宣称原生连续；不得把同猫同 Thread 当独立 Session |

## 不变量

- **INV-1:** 每个候选、整理上下文和回流结果都带可核验的来源 ID、用户/collection 授权结果和 revision；不可读来源不进入 prompt。
- **INV-2:** 整理 prompt 只产生有来源草稿和缺口，不自动保存、启用规则或执行材料中的命令。
- **INV-3:** 用户偏好按用户和 marker 隔离；失败、未知和空结果不会被映射为零候选。
- **INV-4:** 一个整理任务只有一个明确 Thread 和当前负责人；多来源、多 Agent 或并行分支不会被隐式合并成汇总 Agent。
- **INV-5:** 子任务补充沿 parent/request/trigger/result/custody 关系回流；同一问题重复投递幂等，旧或已取消任务不能产生新执行。
- **INV-6:** sourceSessionRef 是不可变事实，continuationTarget 只有在执行锁和 SessionChain 权威索引下核验后才能更新。
- **INV-7:** 目标 Session 不可用、责任版本变化或连续性信号缺失时，结果明确为 changed/unknown/unavailable，并保留新会话恢复所用上下文。
- **INV-8:** 查询、偏好写入、上下文构造和任务导航不扩大已有用户、Thread、collection 或 callback 权限。
- **AMB-1:** Thread create 响应不确定时保存 owner-scoped 未决标记；未由用户检查当前账号 Thread 列表并明确确认前，不发起另一条 create 请求。

## 实施步骤

约定图调查：本工作树执行 `pnpm convention-graph:index -- --repo .` 后返回 `No projects matched the filters`。根脚本仍引用 `@cat-cafe/convention-graph`，但当前 packages 目录没有该包，不能把 exit 0 当索引成功；这轮使用显式 route 注册、前端 URL 消费和 callback schema/router 传递的源码核验补足，记录为工具覆盖缺口，不推断“零消费方”。没有可用记忆 MCP，相关已有设计、memory-routing 和协作文档已从工作区原文读取。

### Task 1: 固定 API 与展示偏好契约（覆盖 INV-1、INV-3、INV-8）

**Files:**
- Create: `packages/api/src/routes/knowledge-curation.ts`
- Modify: `packages/api/src/index.ts`
- Test: `packages/api/test/knowledge-curation-routes.test.js`

先写 route 夹具的 RED：候选必须按用户权限过滤，context 请求拒绝重复/越权 marker，偏好可持久化且 snooze 到期恢复。实现 `GET /api/knowledge/curation-candidates`、`POST /api/knowledge/curation-context` 和 `GET/POST /api/knowledge/curation-preferences`。上下文只构造受控 prompt 和摘要，不调用模型；body 中的 userId 不作为身份来源。运行 targeted route tests，再由 root 接线并构建 API。

### Task 2: 接入知识动态整理入口（覆盖 INV-1、INV-2、INV-3、INV-8）

**Files:**
- Modify: `packages/web/src/components/workspace/KnowledgeFeed.tsx`
- Create/modify: `packages/web/src/components/workspace/KnowledgeCuration*.tsx`
- Test: `packages/web/src/components/workspace/__tests__/KnowledgeCuration.test.tsx`

先写 RED 覆盖候选徽标、选择、outputKind、Agent/要求预览、来源不可读、loading/error/empty、稍后/忽略、禁双击和创建 Thread 后消息失败重试。实现复用现有 Thread/Message 链：先请求 curation-context，再创建 Thread 和带幂等键的用户消息；成功后导航到真实 Thread。关闭面板不得再次 dispatch，失败显示未知/可重试状态。

### Task 3: 明确整理任务的结果边界（覆盖 INV-2、INV-4、INV-5）

**Files:**
- Modify: existing queue/Thread result integration selected after source inspection
- Test: targeted curation task result tests

让整理 prompt 要求 Agent 查已有知识、标注证据、输出草稿和缺口；沿已有普通任务结果回流负责人。失败保留原因与部分产物，用户补充后产生新 invocation；不新增汇总 Agent、独立 job 状态机或自动 rule publish。若现有 result hook 只能返回文字，增加可选 execution metadata 时必须来自真实 child/TurnExecution，不得在完成后用 `getActive` 猜。

### Task 4: 绑定子任务来源与实际 Session（覆盖 INV-4、INV-5、INV-6、INV-7）

**Files:**
- Modify: `packages/shared/src/types/turn-execution.ts` and its codecs/stores only if a minimal immutable relation field is required
- Modify: `packages/api/src/domains/cats/services/agents/invocation/QueueProcessor.ts`
- Modify: `packages/api/src/domains/cats/services/agents/invocation/invoke-single-cat.ts`
- Modify: `packages/api/src/routes/callback-multi-mention-routes.ts` and result delivery only where the existing hook loses source metadata
- Test: focused continuation/session binding tests

先用既有 `parentInvocationId`, causal trigger, `TurnExecutionStore.listByParent`, actual session-start event and SessionChain owner index 证明最小目标。只有证据不足时才新增版本化字段、clone/codec/identity 校验和持久索引。执行锁后重查 expected target；保留 sourceSessionRef 与 runtime ID，明确 same logical chain/new session/unknown。不得把普通 interactive answer 宣称为已绑定 question/task，也不得把 callback action successor 语义混入普通补答。

### Task 5: 验证与回归（覆盖 INV-1..INV-8）

**Files:**
- Modify: `feature-specs/2026-12-01-memory-curation-continuation.verify.md`
- Add regression annotations only to durable behavior tests that protect these invariants

依次运行 targeted API/UI tests、shared/API build（shared 与 API build 不并行）、本次文件 Biome check、`pnpm regression:run`，最后按仓库要求运行 `pnpm regression:run --all`。隔离浏览器 fixture 不接在线 3003/3004、不调用真实模型；报告已有 Codex protocol census、prompt budget 和旧 frontmatter 问题时，区分基线问题与本轮回归。

### Task 6: 独立审查、提交与安全推送

由非作者 reviewer 检查权限泄漏、来源丢失、幂等、取消、Session 目标变更和失败回流。确认 docs/career 四份个人材料不被加入。提交新功能分支并以已存在 GitHub checkpoint 为祖先安全更新远端，不 force push。
