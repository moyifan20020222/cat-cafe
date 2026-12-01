---
doc_kind: plan
created: 2026-12-01
topics: [memory, curation, verification]
description: "整理入口与子任务续接的不变量验证和证据入口。"
status: ready_for_review
---

# Memory Curation and Continuation Verification Plan

本文件只引用 [实现计划](2026-12-01-memory-curation-continuation.md) 中定义的 INV；如果实现改变不变量，先修改实现计划，再修改本文件。

## INV-1

- entry: `packages/api/test/knowledge-curation-routes.test.js`，实际加载 `packages/api/dist/routes/knowledge-curation.js`。
- @invariant: 每个候选、整理上下文和回流结果都带可核验来源和授权结果；不可读来源不进入 prompt。
- @mutation: `if (parsed.data.expectedRevision !== revision) {` → `if (false) {`；同文件已标记 mutation 需单独人工 probe source ACL，当前覆盖源读取/上下文均检查权限。

## INV-2

- entry: `packages/api/test/knowledge-curation-routes.test.js` 与 `packages/web/src/components/workspace/__tests__/KnowledgeCuration.test.tsx`。
- @invariant: 整理只产生有来源草稿和缺口，不自动保存、启用规则或执行材料中的命令。
- @mutation: source prompt draft-only contract and UI task API allowlist are asserted by route/UI tests; no publish endpoint is invoked.

## INV-3

- entry: route preference tests and `KnowledgeCuration.test.tsx`。
- @invariant: 偏好按用户和 marker 隔离；失败、未知和空结果不会显示成零候选。
- @mutation: UI candidate revision validation is declared on `KnowledgeCuration.test.tsx`; unavailable read renders `?` in nav and an alert in panel. API preference revision mutation is in `knowledge-curation-routes.test.js`.

## INV-4

- entry: `packages/api/test/strict-session-continuation.test.js` plus multi-mention route/queue tests.
- @invariant: 整理任务有单一明确负责人和 Thread；并行分支不会被隐式合并成汇总 Agent。
- @mutation: route contract requires one target; completion records per response execution refs. Strict continuation tests must cover distinct worker execution selection.

## INV-5

- entry: `packages/api/test/strict-session-continuation.test.js`, `multi-mention-result-delivery.test.js`, and `multi-mention-b6-queue-dispatch.test.js`.
- @invariant: 子任务补充沿真实 parent/request/trigger/result/custody 关系回流；重复、旧或取消任务不产生新执行。
- @mutation: `active.id !== expected.managedSessionId` → `active.id === expected.managedSessionId` against the actually loaded API dist helper.

## INV-6

- entry: `packages/api/test/strict-session-continuation.test.js` and `turn-execution-session-binding.test.js` (JS/dist form required for corpus).
- @invariant: sourceSessionRef 不可变，continuationTarget 只有在执行锁和权威 SessionChain 索引核验后更新。
- @mutation: locked invocation path revalidates server-owned reference; route tests reject client-provided session identities and changed target.

## INV-7

- entry: session binding and result metadata tests。
- @invariant: Session 不可用、责任变化或信号缺失时返回 changed/unknown/unavailable，并保留恢复上下文。
- @mutation: unknown binding and changed target route responses stay typed unavailable/unknown; no provider-native continuity claim.

## INV-8

- entry: route auth tests and UI navigation fixture tests。
- @invariant: 查询、偏好、上下文构造和导航不扩大用户、Thread、collection 或 callback 权限。
- @mutation: API route rejects body identity; source/callback scope mismatch returns unavailable/404; UI create remains ordinary authenticated Message flow.

## AMB-1

- entry: `packages/api/test/knowledge-curation-routes.test.js` 与 `packages/web/src/components/workspace/__tests__/KnowledgeCuration.test.tsx`。
- contract: API 从认证 owner 生成稳定、不可读回身份的 scope hash；UI 将未决创建记录按此 scope 分区，恢复后阻止盲目重复创建，切换回原 owner 时仍能看到其记录。
- limitation: 标记仅存当前浏览器 localStorage；清除存储、换设备和多标签页并发不能由当前 Thread API 做服务端幂等保障。

## Required commands

```powershell
pnpm --filter @cat-cafe/shared build
pnpm --filter @cat-cafe/api build
pnpm --filter @cat-cafe/web exec vitest run src/components/workspace/__tests__/KnowledgeCuration.test.tsx
pnpm --filter @cat-cafe/api exec node --test test/knowledge-curation-routes.test.js test/strict-session-continuation.test.js test/turn-execution-session-binding.test.js
pnpm --filter @cat-cafe/web exec tsc --noEmit --incremental false
pnpm exec biome check <changed source/test files> --diagnostic-level=error
pnpm regression:scan
pnpm regression:run
pnpm regression:run --all
pnpm regression:probe
```

预期：新增测试先得到真实 RED，再在实现后 GREEN；shared/API build 串行执行。若 API build 最后被既有 Codex protocol census 阻断，必须单独记录“TypeScript 已编译、census 失败”，不能把它报告为全绿。浏览器验证使用隔离 fixture，不能连接在线运行时或真实模型。

## 本轮验证结果（2026-12-02）

- `pnpm --filter @cat-cafe/shared build`：PASS。
- `pnpm --filter @cat-cafe/api exec tsc --project tsconfig.codex-verify.json`：PASS。为避开 worktree 内指向主 checkout 的 shared junction，临时 config 将 `@cat-cafe/shared` 映射到当前 worktree 的 dist。
- `pnpm --filter @cat-cafe/web exec tsc --project tsconfig.codex-verify.json --noEmit`：PASS；同样使用临时 shared paths 映射。
- 定向 API：`knowledge-curation-routes.test.js`、`strict-session-continuation.test.js`、`turn-execution-session-binding.test.js`，42/42 PASS。
- 整理 UI：`KnowledgeCuration.test.tsx`，22/22 PASS，含 owner scope 切换后未决记录隔离。
- 隔离浏览器 fixture `http://127.0.0.1:51963/`：PASS，打开对话、预览服务端核验来源摘要，注入一次 message 503 后重试。两次 delivery 记录的 Thread ID 与幂等键完全相同；fixture 只使用内存 SQLite，不连接真实模型。临时服务已退出。
- `git diff --check`：PASS。
- `pnpm regression:scan`：PASS，扫描 13 项。
- `pnpm check:capability-tips`：失败，检查器现有基线列出 7 项其他 feature/skill 缺失 tip；本 feature 已声明 `tips_exempt`，不在失败项中。
- API TypeScript 编译后执行 `check-codex-app-server-protocol-census.mjs`：FAIL，已知基线 `unknown=[functionCallOutput]`。
- `node scripts/check-fallback-layers.mjs`：报告全仓累计变更触发自检（13 个文件达到 5 层）；该脚本聚合当前工作树全部 78 个已改文件，并非仅本功能。与本功能直接相关的 fallback 主要是严格 continuation 在缺失/过期 Session 证据时 fail closed；owner scope 仅作 hash 命名空间，不作为权限判断。
- `pnpm check:architecture-ownership`：本 checkout 未提供该脚本，命令不可用。
- `pnpm exec biome check --reporter=summary --diagnostic-level=error --line-ending=crlf <39 changed TS/JS files>`：PASS；安全格式化并整理 imports 后通过。
- `pnpm regression:run --all`：13/13 PASS。
- `pnpm regression:probe`：第一次执行有 1 个 invalid，因为变更后的 dist 格式不再匹配探针旧查找串；改用实际加载文件中的 scope 校验表达式后重跑，12/12 mutations killed，0 invalid/survived。
- multi-mention 路由、结果投递、队列 dispatch 与 Redis store test 文件的定向 Node 回归：75/75 PASS；Redis 专用集成块标记 `REDIS_URL not set` 被跳过。
- `pnpm --filter @cat-cafe/api run test:redis -- ...`：Windows 当前 shell 没有 `bash`，隔离 Redis harness 未启动。
