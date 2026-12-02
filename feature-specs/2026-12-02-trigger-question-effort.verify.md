---
doc_kind: plan
created: 2026-12-02
topics: [memory, clarification, reasoning, verification]
status: implemented
---

# Verification: trigger-based curation, questions and effort

不变量唯一来源：[实施计划](2026-12-02-trigger-question-effort.md)。

| INV | 行为验证入口 | 对抗场景 |
|---|---|---|
| D1/D2 | knowledge-curation-workspace Node test + WorkspaceCuration/KnowledgeCuration Vitest | stale file/hash/revision, binary/oversize/denylist/traversal/symlink, no shared Marker writes, trigger/action draft contract |
| Q1/Q2/Q3 | question callback/messages/MessageStore/queue Node tests | wrong owner/thread/agent/version, worker bypass, concurrent answers, lost response, append before queue failure, restart, cancellation, old replay |
| Q4 | QuestionBlock/RichBlocks Vitest + browser fixture | current selected cat changes, adjacent questions, reload unknown, double click, send failure, same answer retry, saved pending vs delivered |
| E1/E2 | cli-effort shared tests; codex-model-catalog, thread-member-effort, CodexAgentService Node tests; ThreadEffortSettings/Hub Vitest | model catalog change, unsupported stored override, stale/fallback, freeform override precedence, TOML escaping |

新回归语料只标记可重复保护的行为。API tests 真正加载 dist，mutation 必须针对 dist 的唯一表达式；UI mutation 针对实际导入的 src。

验证命令：shared build，当前 worktree shared paths 的 API/Web TSC，新增/受影响测试，变更 TS/JS Biome、`git diff --check`、`pnpm regression:scan`、`pnpm regression:run --all` 与受影响 mutation probe。实际结果在交付前回填；不把已有基线红灯报告为通过。

## 本轮结果（2026-12-02，Asia/Shanghai）

- Shared build、API TSC、Web TSC、MCP build：通过。该工作树的 node_modules 链接到另一份检出目录，验证使用临时 paths/Node resolver 指向本工作树 shared/dist；临时配置不入库。
- API 相关用例：243 通过，涵盖实际 QueueProcessor、任务/Session 续接、工作区来源、模型目录、Thread effort 与 owner-only WebSocket。Codex provider effort/argv 另 7 通过；MCP callback 83 通过；shared effort 11 通过；Web 七个相关文件 129 通过。
- 回归语料完整运行：17/17。故障注入：15 killed，0 survived/unreached/invalid/baseline-red；另两组没有 mutation，不声称做过探针验证。
- 变更 TS/JS Biome error-level 与 `git diff --check`：通过。没有匹配设计稿，未做设计稿对照。
- 非作者审查发现的 P1 用户间消息泄漏、P2 取消状态重试、P2 目录未知被误报不支持均已修复；复审确认三项解决。额外核查并保护普通批处理与显式 Batch Steer 均不能合并受限问答 carrier。

## Dogfood

工作树：`C:/Users/22540/.codex/worktrees/context-recall-observability/clowder-ai`；隔离 URL：`http://127.0.0.1:51964/`。加载当前工作树真实 React 组件与已构建路由，SQLite 使用 `:memory:`，其余存储为内存实现，模型调用 0 次。

浏览器实际点击通过：工作区资料 → 固定工作流草稿 → 来源核验 → 确认发送；选回答 → 模拟首次入队失败 → 显示「已保存，尚未确认投递」→ 同答案重试 → 显示「已排队」；Codex 强度切换为 ultra → 刷新仍保留；替换提问 Session → 重新读取显示来源不可用并禁止续接。真实外部 CLI 和持久 Redis 未参与此夹具。

## 已知验证限制

- `pnpm gate` 未启动：Windows 环境没有 bash。不能据此声称完整合流门禁通过，也未执行 Redis 隔离套件。
- 现有 app-server protocol census 报 `unknown=[functionCallOutput]`；这是已有边界漂移，未在本轮混入协议升级。
- MCP tool-registration 的已有 `cat_cafe_spawn_temp_agent` dead agentKeyCatId schema 检查失败；本轮新增 request_user_input 与 callback tests 通过，未扩大范围修复临时 Agent 工具。
- convention graph 命令输出 `No projects matched the filters`，因此未获得图索引证据；本轮通过源码注册/消费链与契约测试核验。

上述限制使本分支仍需在具备完整环境的隔离 CI 中验证后再合入；本轮不部署、不合并。
