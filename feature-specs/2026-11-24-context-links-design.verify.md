---
doc_kind: plan
created: 2026-11-24
topics: [context, provenance, verification]
description: "上下文引用关系方案的验证入口、对抗场景与发布前证据要求。"
status: draft
---

# 上下文引用关系验证计划

本文是 [技术方案](2026-11-24-context-links-design.md) 的配套验证计划。INV 语义只由主方案第 10 节定义。以下新文件、测试和命令属于拟实施内容，不能作为已经通过的验证证据。

## 1. 用同一组数据验证正查、反查与续读

构造可重复的离线夹具，不访问生产 Redis、SQLite 或运行服务：

- 用户 U1 在 Thread T1 写消息 M0，产生父请求 R1；两个单猫执行 EA/EB 属于 R1，并具有明确的同批次见证。
- EA 与 Session SA1 绑定，轮转后追加 SA2。另有一次执行复用 SA2，验证 Session 与 execution 不是一对一。
- EA 在同一个 attempt 并发调用同名工具 C1/C2，native ID 不同；C2 先成功，C1 后失败。再增加缺 native ID、重复结果、未知 ID 和重复 provider ID 的反例。
- EB 输出 M1，并向 T2 发送 MC，crossPost 明确记录 source thread/execution；MC 触发 EC。另一个晚于 EA/EB 的无关执行 ED 不依赖它们。
- 文档 D1 带明确的 MC 来源；另一个语义相似文档 D2 没有来源字段，只能是搜索候选。
- Agent A 可看共享消息但不能看 B 的原始 Session；U2 无权读取 U1 的私有 Thread。加入 whisper、play/debug、queued 未公开、删除/恢复和私有 collection 夹具。
- transcript 包含一个超长 Unicode 工具结果；live 重启合并和 seal 前后读取同一新 eventId；旧 eventNo 引用携带 sealed revision。

三条完整演示：错误结果→工具→EA→M0/T1；M0→EA/EB→MC→EC；D1→MC→EB 的可授权来源。并行分支以多条关系返回，ED 和 D2 不被补成因果边。每个工具返回复制 read/expand 参数直接调用即可继续，不要求模型猜另一个 ID。

## 2. INV 对应验证入口

`entry` 均指向测试实际加载的 build 产物；mutation 在函数实现后再固定唯一匹配字符串。当前尚无新实现，所有 mutation 均为 pending，不得登记为已经反证通过。

### INV-1

- 测试：拟新增 `packages/api/test/context-links-identity.test.js`、`packages/shared/src/__tests__/context-links.test.ts`。
- entry：`packages/api/dist/domains/cats/services/context-links/context-ref.js`；shared 测试按其现有 Vitest 约定直接加载 shared 类型/schema。
- `@invariant`：引用主方案 INV-1；测试中使用完全相同的字符串作为 request/execution/session ID，仍保持不同对象；standalone 自身回落不形成依赖。
- `@mutation`：pending；计划移除 ref.kind 参与 identity 的分支，或错误把 parent 当 execution 的分支，必须触发失败。

### INV-2

- 测试：拟新增 `packages/api/test/context-links-service.test.js`、`packages/api/test/context-links-index.test.js`。
- entry：`packages/api/dist/domains/cats/services/context-links/ContextLinksService.js` 及 owner 的实际 dist reader。
- `@invariant`：引用主方案 INV-2；同一 triggered 关系从 M0 与 EA 查询时 ID/from/to/witness 一致；伪造索引候选经源记录重验被剔除。
- `@mutation`：pending；计划颠倒反查 from/to 或移除 witness 重验，必须失败。

### INV-3

- 测试：拟新增 `packages/api/test/context-links-causality.test.js`；扩展现有 `packages/api/test/f302-eval-tool-extract.test.js` 的适配断言。
- entry：`packages/api/dist/domains/cats/services/context-links/adapters/message-execution.js`、`adapters/transcript.js`。
- `@invariant`：引用主方案 INV-3；R1/batch 只生成分组，covered input 只生成 context_included；native ID 逆序并发配对准确；无 ID 并发只报告歧义。
- `@mutation`：pending；计划把 member_of_batch 变成 depends_on 或允许弱配对成为准确边，必须失败。
- Inline & Spill 暴露矩阵：实际进入 prompt 的完整正文产生 `context_included/body`；有可验证范围的截断内容产生 `context_included/excerpt`；只有坐标的 F301 pointer 产生 `referenced_in_context/pointer`；spill 只保留续读入口，不得声称正文已注入。`coveredMessageIds` 和 manifest 候选列表本身不能证明最终渲染内容。
- 对抗：excerpt 缺少可信范围时不得伪造字符 offset；pointer 被当成正文、spill 被当成已读、正文被误降为 pointer 均须失败。

### INV-4

- 测试：拟新增 `packages/api/test/context-links-access.test.js`、`packages/mcp-server/test/context-links-tools.test.js`；复用 callback/session 原有权限夹具。
- entry：`packages/api/dist/routes/callback-context-links.js`、`packages/api/dist/domains/cats/services/context-links/ContextLinksAccessPolicy.js`、`packages/mcp-server/dist/tools/context-links-tools.js`。
- `@invariant`：引用主方案 INV-4；共享消息可见时，其他猫的 Session 仍不可读；两端、witness、摘要、边数和 cursor 均不能越权泄漏。
- `@mutation`：pending；计划去掉目标节点或 witness 的授权检查，必须失败。
- 对抗：把 U1 的 cursor 交给 U2；在两页之间撤权；同 Thread 私语；删除后恢复；私有 collection 名称和数量探测；浏览器身份 header 冒充；callback agent-key selector 篡改。
- 差分隐私回归：固定可见对象与查询，仅增删调用者不可见的分支；调用者可见的边、响应计数及 coverage status/reasons 必须相同。分页期间做同样的隐藏分支变更，可见 cursor 仍有效，`next` 和覆盖结果不变；不能出现全局 generation/watermark 或扫描量差异。

### INV-5

- 测试：拟新增 `packages/api/test/context-links-pagination.test.js`、`packages/mcp-server/test/context-links-budget.test.js`。
- entry：`packages/api/dist/domains/cats/services/context-links/context-links-cursor.js` 和 `ContextLinksService.js`。
- `@invariant`：引用主方案 INV-5；keyset + 高水位收集的 ID 集合与允许范围一致，无丢失重复；超过数量、序列化字符数或 deadline 后仍保留有效 next/重读原因。
- `@mutation`：pending；计划去掉 cursor 的 root/filter/scope 绑定或改变边界比较，必须失败。
- 对抗：分页期间新增来源、索引重建换代、相同时间戳、高出度节点、超长 ID/preview、多个 adapter 超时、被过滤候选占满扫描预算；不得退化成在线全库 SCAN。

### INV-6

- 测试：拟新增 `packages/api/test/context-links-event-identity.test.js`，扩展 `transcript-writer.test.js`、`f98-session-query-tools.test.js`、MCP `recall-chain.test.js`。
- entry：`packages/api/dist/domains/cats/services/session/TranscriptWriter.js` / `TranscriptReader.js`、owner 的 session binding 实现。
- `@invariant`：引用主方案 INV-6；eventId 经 live append→进程重启→merge→seal 不变；旧 revision 不匹配拒绝错读；一次 execution 的 SA1/SA2 绑定都保留。
- `@mutation`：pending；计划 seal 时重新生成 eventId、忽略旧 revision 或覆盖 Session 绑定，必须失败。
- 对抗：原文已发布但索引尚未发布、磁盘追加失败、重复 seal、空 buffer 恢复、相同内容相同时间的不同事件、JSONL 尾部半行。

### INV-7

- 测试：拟新增 `packages/api/test/context-links-rebuild.test.js`；扩展 memory/Redis store 的对等性测试。
- entry：各 owner 新增的 dist rebuild/read port；Redis 夹具使用项目已有隔离测试封装。
- `@invariant`：引用主方案 INV-7；清除测试实例的派生索引后，从同一原始夹具重建得到同样允许边；正文/执行终态/forget 状态的哈希保持一致。
- `@mutation`：pending；计划未完成 generation 就切换 ready 或省略来源校验，必须失败。
- 对抗：create record 与 index 更新中途 crash、重建中断重试、双 writer、stale 多报、历史漏报、TTL 源过期、用户归属变化。测试夹具可销毁，禁止对生产持久数据执行删除或 flush。
- 故障注入：canonical source 已提交后，让新增反向索引写入报错（至少覆盖错误键类型/Redis WRONGTYPE）；源记录应保留原 admission 结果并标记 pending/partial，不能误报 ready。修复应幂等补齐索引，且不能再次启动 provider、工具或调度。

### INV-8

- 测试：拟新增 `packages/api/test/context-links-coverage.test.js`。
- entry：`packages/api/dist/domains/cats/services/context-links/ContextLinksService.js` 和各 adapter。
- `@invariant`：引用主方案 INV-8；完整空、索引未完成、源不可用、legacy 缺字段、未支持 relation、无 native ID 分别给出授权范围内的正确状态。
- `@mutation`：pending；计划把 partial 转成 complete，必须失败。
- 对抗：F302 没有 run/session patch，但 canonical source 仍存在；Registry 过期；内存模式已淘汰记录；不可见来源不得通过不同 gap/数量暴露存在。
- v1 边界：从真实 `spawn_temp_agent` 路由夹具触发查询时，应返回 `unsupported_relation`/明确 coverage gap，不得从 WorklistRegistry 内存态伪造可持久的 `spawned` 事实。未来若接通正式持久执行链，则扩展验收必须覆盖该路由创建、进程重启和 reader 反查。

### INV-9

- 测试：拟新增 `packages/api/test/context-links-noninterference.test.js`；使用实际 invocation/source capture 的依赖注入夹具。
- entry：`packages/api/dist/domains/cats/services/context-links/ContextLinksService.js`、`invoke-single-cat.js` 的新补记 seam。
- `@invariant`：引用主方案 INV-9；查询与重建只读原始 owner，补记故障不多开一次 provider/工具调用、不改 terminal，也不新增导航专属执行阻断。
- `@mutation`：pending；计划在 metadata 错误路径抛出终止执行或触发补跑，必须失败。
- 联合故障场景：在 INV-7 的 source 已提交/索引失败夹具中记录 provider 调用计数；索引修复及再次查询前后计数不变，TurnExecution terminal 不变。

## 3. 实施时的命令与预期结果

下列编译/测试入口已从当前 package.json 与脚本核对；新增文件名称为拟定测试落点。命令都在实施工作树执行，测试依赖先按实际环境确认，不在方案阶段安装。

```powershell
pnpm --filter @cat-cafe/shared build
pnpm --filter @cat-cafe/api build
pnpm --filter @cat-cafe/mcp-server build
```

预期：新增契约、owner store/codec 与 API/MCP 全部编译成功。必须包含旧记录解码测试，单纯编译不能证明序列化兼容。

```powershell
node --test packages/api/test/context-links-identity.test.js packages/api/test/context-links-service.test.js packages/api/test/context-links-index.test.js packages/api/test/context-links-causality.test.js packages/api/test/context-links-access.test.js packages/api/test/context-links-pagination.test.js packages/api/test/context-links-event-identity.test.js packages/api/test/context-links-rebuild.test.js packages/api/test/context-links-coverage.test.js packages/api/test/context-links-noninterference.test.js
node --test packages/mcp-server/test/context-links-tools.test.js packages/mcp-server/test/context-links-budget.test.js packages/mcp-server/test/recall-chain.test.js packages/mcp-server/test/tool-registration.test.js
pnpm --filter @cat-cafe/shared exec vitest run src/__tests__/context-links.test.ts
```

预期：先保留预期行为失败的 RED 输出，再对同一用例获得 GREEN。API 的测试若要求 registry 初始化，沿用 `packages/api/test/helpers/setup-cat-registry.js`，Windows 的 `--import` 使用 file URL；不要将环境失败当行为 RED。

Redis 原子性验证使用项目已有 `packages/api/scripts/run-isolated-redis-tests.sh` 路径与隔离实例规则；由实施时实际新增 Redis 测试文件选择 targeted 入口，不运行生产端口。owner 索引的 Lua 事务、replay/conflict、补丁路径与内存实现必须分别覆盖。

格式命令来源于根 package.json 的 Biome 配置及 writing-plans 规范：

```powershell
pnpm biome format --write packages/shared/src/types/context-links.ts packages/api/src/domains/cats/services/context-links packages/api/src/routes/callback-context-links.ts packages/mcp-server/src/tools/context-links-tools.ts
pnpm check
pnpm regression:run --all
```

预期：改动源文件格式通过，规定的契约/治理门禁通过，所有已登记回归通过。修改其他既有文件时，把其路径显式加入 format 列表，不运行全仓自动修复。`pnpm check` 范围较广，失败需区分本轮回归、已有未提交基线和 Windows 环境；不能把未运行/未通过报告为通过。

mutation 落点固定为实际 import 的唯一 dist 文件后运行：

```powershell
pnpm regression:probe -- --case=api/test/context-links-causality
pnpm regression:probe -- --case=api/test/context-links-access
pnpm regression:probe -- --case=api/test/context-links-event-identity
```

预期：对应 mutation 被 killed；survived/unreached/ambiguous/invalid 均不能作为通过证据。变异完成恢复后再运行完整已登记回归。source/test 文件注释只登记长期保护行为，临时调查不纳入 corpus。

## 4. 证据与独立审查

实现报告要包含：实际 changed files、INV→用例结果、三条场景的工具输入/输出、索引重建前后比较、旧记录兼容结果、性能夹具数据和已知 legacy gaps。测试数据只能使用夹具或经授权且脱敏的记录，禁止把凭据、完整私人记忆写进报告。

真实性分开报告：源字段已存在、索引已覆盖、API 已通、MCP 已通、真实 CLI 已产生该字段，是五个不同声明。离线工具回放不证明真实供应商会暴露所有内部错误。

独立 reviewer 应检查最终实质内容，重点是：跨用户/跨猫泄漏、parent 与 execution 混淆、批次误当依赖、Session 多绑定、live 事件稳定性、索引 crash window、分页水位与不完整空结果。作者自检不充当独立 review。

本轮为方案交付，仅做源码交叉核查、文档结构与链接校验及设计内容 review；不运行上述尚未实现的行为测试，不宣布运行功能已完成。
