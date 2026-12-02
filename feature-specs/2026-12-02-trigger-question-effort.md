---
doc_kind: plan
created: 2026-12-02
topics: [memory, clarification, codex, reasoning]
status: implemented
tips_exempt: additions extend existing memory, interactive-card and member-settings entry points with in-place guidance
---

# Trigger-based curation, bound questions and Codex effort

**Goal:** 用户从原始文档得到明确的触发条件与执行内容；补充答案沿原任务责任链回到主 Agent；Codex 思考强度独立可调并跟随模型能力目录。
**Acceptance Criteria:**
1. 工作区完整可读文本可交给 Agent 整理，服务端重读并核验原文版本；整理预览和 prompt 明确触发条件、排除条件、执行内容、验证与失败分支。沿上轮受控任务管线执行，产物仍为草稿。
2. 用户级任务负责人可发起持久绑定的问题，提供选项及自由补充；子 Agent 返回缺口给上游。答案按 question/version 绑定原发问主 Agent 与 Thread，以新调用继续；重复、并发、源取消、越权与投递失败不得产生错误执行或虚假成功。
3. Codex 的独立强度控件复用成员/Thread 设置，档位来自实际 CLI 模型目录。覆盖与实际 CLI 启动参数一致，普通自由 config 不覆盖结构化强度。
**Architecture cell:** memory / dispatch / identity-session / provider
**Map delta:** none
**Map delta why:** 复用受控整理入口、消息与队列、既有 rich interactive 和 CLI adapter；不新增汇总 Agent、独立工作流执行器或问题数据库。
**Tech Stack:** Fastify / TypeScript / React / SQLite / existing MessageStore and queue custody.
**前端验证:** Yes — 隔离 fixture，禁接生产端口；模拟模型与消息投递。

## 不变量

- **INV-D1:** 工作区资料只由服务器在已有安全路径解析后读取，客户端正文不作为来源；prepare/confirm 都核验 revision，不将私有文档复制进共享 Marker。
- **INV-D2:** 整理结果分开触发条件与执行内容，并保留来源、范围、反例和验证；开始整理不自动启用 Guard、工作流或保存知识。
- **INV-Q1:** 问题的用户、Thread、主 Agent、原 invocation/parent 和版本来自服务端真实执行；客户端不能重写目标或凭普通 rich block 伪造绑定。
- **INV-Q2:** 一版问题至多接受一个 canonical answer；并发不同答案拒绝，重复答案复用同一 message/queue identity，5 分钟后或重启后仍不重新执行。
- **INV-Q3:** 答案持久保存和执行投递分别报告。网络/入队失败允许原答案重试；已取消或终态 carrier 不自动重投；主 Agent 自行决定是否再通过 continueFrom 派回 worker。
- **INV-Q4:** UI 不使用当前选猫/当前聊天作为回答收件人；不走普通交互卡片文本事件和合组路径；未知、失败、取消不显示已完成。
- **INV-E1:** Codex 独立强度选项取决于当前模型实际声明的能力；新鲜目录明确不支持的旧 Thread override 保留但不应用。目录陈旧、不可用或未收录型号时标记能力未知，保留已选值交给 CLI 校验，UI 与启动参数保持一致。现有成员原生默认值语义保留。
- **INV-E2:** 最终结构化强度只能影响本次调用，正确序列化到 model_reasoning_effort；不改用户运行配置，不被自由 config 覆盖。

## 生命周期与验证边

| 对象与 owner | 状态/事件 | 约束 |
|---|---|---|
| 文档来源（workspace owner） | displayed → verified → confirmed；编辑/权限变更使旧 revision 失效 | 缺失、binary、超限、symlink/denylist 拒绝，不截断后声称完整 |
| 整理提交（既有 Thread/message） | 复用上轮 prepared/creating/uncertain/sending/delivered | 未决创建先核实，已知 Thread 发送重试保持 identity |
| 问题（持久 source message） | open → canonical answer 或 source cancelled/unavailable | generic block-state 不得修改绑定，已删除/不可见来源不可回答 |
| 答案（既有 MessageStore/queue） | append winner → queued → delivered/terminal；失败保留待投递 | 双写、响应丢失、append 后退出、队列失败和旧答案重放要有断言 |
| effort（现有成员/Thread） | inherited ↔ override；model/catalog 变更重新投影 | fresh/stale/fallback 诚实展示，不能把未知能力当已验证 |

## 实施顺序

1. 分域沿既有控件/存储补测试并实现文档来源适配、问题 callback/answer 接入、Codex 动态 effort。API 编译由 root 串行执行，避免并发 dist 写入。
2. 问题 UI 单独渲染，初始读取真实状态，明确提交/等待/错误/重试。相邻问题不能被旧 interactive group 自动合组。
3. shared build → 临时 paths 的 API/Web TSC → 对应 Node/Vitest → `pnpm exec biome check --line-ending=crlf <changed TS/JS>` → `git diff --check` → `pnpm regression:run --all`。隔离浏览器验证资料预览、问答失败重试和 effort 控件。
4. 非作者审查权限、答案并发和 continuation 来源一致性。更新验证记录，显式挑选文件提交并 push 当前 codex 分支，排除 docs/career。

## 使用入口与执行边界

1. 工作区打开完整文本文件，在工具栏点击「交给 Agent 整理」，选择经验、提醒、Guard 或固定工作流，预览核验的来源，再确认开始。整理任务包含分开的触发条件和执行内容；产物保留在整理对话中供用户审阅，不自动启用。
2. 当前用户任务负责人通过 `cat_cafe_request_user_input` 提问后结束本轮。用户在卡片选择或填写补充，回答沿原 Thread、Agent、parent invocation 和实际 CLI Session 新建一次受限续接。子任务缺口先回主 Agent，由主 Agent 决定是否再次 `multi_mention continueFrom`。Session 已替换、封存或原任务取消时拒绝续接；卡片保留真实状态。该工具不是权限批准机制。
3. 成员编辑器「高级设置 → 思考强度」设置成员原生默认值；对话设置「思考强度」可单独覆盖，从下一次调用生效。模型目录来自已安装 CLI，支持档位随目录刷新更新；与速度档位独立。

交付为功能分支的提交与推送，不合入 main、不重启运行服务。本轮只用隔离内存 API 和模拟模型验证；真实 Redis 与完整跨平台门禁限制见验证记录。

## 官方依据（2026-12-02）

- https://developers.openai.com/codex/config-reference ：`model_reasoning_effort` 为所选模型 advertised effort string，可选值依模型/客户端而定。
- 本机 `codex-cli 0.172.0` 的 `codex exec --help`：`-c, --config <key=value>` 临时覆盖配置，值按 TOML 解析。
- 已有 `config/codex-model-catalog.ts` 通过 `codex debug models` 取得 supported/default reasoning levels；复用该事实源，不再按旧版本字符串硬编码新模型能力。
