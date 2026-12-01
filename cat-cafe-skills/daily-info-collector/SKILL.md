---
name: daily-info-collector
description: >
  每日情报收集 Agent 的方法论与质量门禁：自动检索 + 五维打分 + 整合出当天 digest。
  v2 扩展：危险评级（CVSS+KEV→严重/高危/中危/低危）、术语速查（按需展开 CVE/CVSS/KEV…）、
  偏好个性化（Steam 关注游戏高亮 + 偏好类型新游/特惠推荐）、新增 GitHub Advisory 与 RSS 免费源。
  Use when: 要做每日/定期的信息情报收集（如 AI 安全漏洞、Steam 游戏更新/补丁新闻）、
  需要把多源检索结果做质量判断与去重整合、希望 Agent 自主定时跑而不漏不重。
  Not for: 实时交互式问答；单次深度调研（用 deep-research）；审计外部 claim/结论（用 source-audit）。
  Output: 当天 digest（data/daily-brief/YYYY-MM-DD.md）+ 按日期幂等的 last-run 状态；reject/低信号项不入正文。
triggers:
  - "每日情报"
  - "daily brief"
  - "信息收集"
  - "资讯汇总"
  - "AI 安全漏洞"
  - "Steam 更新"
  - "情报收集 Agent"
---

# Daily Info Collector — 每日情报收集 Agent

> **定位**：信息检索与整合的**方法论 + 门禁** skill（范本 `deep-research` 的轻量日常版 + `dependency-vet` 的评分风格）。
> 教 Agent 如何**自主**完成"检索 → 质量判断 → 整合"闭环，而不是每次都临时拼流程。

## 价值门禁：为什么它是 Skill 而非"让模型去搜"

- **行为刹车**：每日自动跑，要求"不漏主题、不重复采集、当天窗口"——这是跨压缩持续的行为约束，不是单轮反射。
- **证据标准**：明确"什么算一条值得入 digest 的情报"（五维 rubric），不是"搜到了就罗列"。
- **领域 know-how**：两个主题都能用 **keyless 免费**源覆盖（NVD CVE API 2.0、Steam `GetNewsForApp`、内置 WebSearch），避开 Google CSE / Bing 等付费检索 API。
- **认知路径**：让 Agent 想到"先查状态文件做幂等 → 再按源检索 → 再打分 → 再整合"，而不是一上来就 WebSearch 一把梭。

## 触发与排除

**Use when（命中任一即跑）**

- 要做每日 / 定期情报收集（项目里默认两个主题：`AI 安全漏洞`、`Steam 游戏更新/补丁新闻`）
- 需要把多源检索结果做质量判断、去重、整合为一份当天摘要
- 希望 Agent 在定时或手动触发下**自主**完成，且当天不重复执行

**Not for（反例，正文再次出现一次）**

- 实时交互式问答（用户问一句答一句，不走"当日 digest"闭环）
- 单次深度调研（用 `deep-research`；本 skill 是轻量日常版，不做多源深挖）
- 审计外部 claim/结论的可信度（用 `source-audit`；本 skill 是"收集新情报"，不是"审旧结论"）

## 核心纪律：幂等与当天窗口

**第一步不是检索，是查状态文件。** 自动化/手动触发都要先确认今天还没跑过：

1. 目标产物：`data/daily-brief/{YYYY-MM-DD}.md`
2. 若该文件**已存在** → 直接返回"今日已采集"，附路径，**不重复检索**
3. 若不存在 → 采集，写完后落盘该文件即天然成为幂等标记
4. 所有检索限定**当天时间窗**（NVD 用 `pubStartDate`/`pubEndDate`；Steam 用新闻 `date` 过滤；WebSearch 加 `today`/日期词）

> 这同时满足用户的两条诉求：每日定时自动跑 **和** "当天执行过就不再执行"——定时与手动走同一状态文件，互不冲突。

## 检索层（全部免费、keyless）

| 主题 | 数据源 | 是否需 key | 说明 |
|---|---|---|---|
| AI 安全漏洞 | **NVD CVE API 2.0**（`services.nvd.nist.gov/rest/json/cves/2.0`） | 否（限流 5 次/30s，免费 key 提到 50） | 按日期窗 + 关键词拉 CVE，含 CVSS、KEV 标记 |
| AI 安全漏洞 | **GitHub Advisory**（`api.github.com/advisories`） | 否（限流 60 次/小时，免费 token 提到 5000） | 按生态（pip/npm）+ 关键词过滤 AI 相关包的安全公告，补 NVD 的"包层面"视角 |
| AI 安全新闻 | **RSS**（The Hacker News / BleepingComputer / Krebs 等） | 否 | 纯 Node 可采集，**不再依赖 WebSearch**，仅保留命中 AI 关键词的条目 |
| AI 安全新闻 | **WebSearch**（内置） | 否 | 仅 WorkBuddy agent 路径；CLI 跳过（CLI 用 RSS 替代） |
| Steam 更新/补丁 | **`GetNewsForApp/v2`**（`api.steampowered.com`，keyless） | 否 | 按 app-ID 拉游戏新闻/补丁，关注清单来自 `preferences.steam.watchedGames` |
| Steam 偏好推荐 | **featuredcategories + appdetails**（`store.steampowered.com`，keyless） | 否 | 按 `preferences.steam.favoriteGenres` 发现新发售 / 特惠游戏 |

- 精确端点、参数、限流、关注列表配置 → `refs/sources.md`
- 主采集器：`scripts/daily-brief.mjs`（配置驱动，含全部类型：nvd / github-advisory / rss / steam / steam-discover / websearch）。
- 另有轻量取数 `cat-cafe-skills/daily-info-collector/scripts/collect.mjs`（仅 nvd/steam 子命令，保留作快速探测）。

### v2 富化与个性化

- **危险评级**：CVSS `baseSeverity` + KEV 标记映射为中文危险等级 `严重 / 高危 / 中危 / 低危`（KEV 命中至少按高危）。digest 中每条漏洞标注 `[危险等级 分值 · 已被利用]`。
- **术语速查 / 知识库**：规范源是 `refs/glossary.json`（可编辑，含 `term / definition / category / aliases`），在 digest 末尾**只展开当日情报中实际出现过的术语**（CVE / CVSS / KEV / EPSS / prompt injection / RAG / 供应链攻击…）。
  - digest 同时生成 **HTML 版** `data/daily-brief/{date}.html`：命中知识库的术语自动变成**可点击/悬停展开的名片卡**（类似飞书下划线词）。打开方式：交互板「历史 digest」→ 点「名片卡」。
  - 增删术语：改 `glossary.json`，或在交互板「📖 知识库」页在线添加。
- **偏好个性化**：`preferences` 块定义 Steam 关注游戏与偏好类型；digest 新增『特别关注（基于你的偏好）』段——
  - 关注游戏更新：Steam 新闻命中 `watchedGames` → 高亮（带游戏名）
  - 偏好类型推荐：`steam-discover` 命中 `favoriteGenres` 的新游 / 特惠 → 推荐列表

### 项目原生执行（CLI + 交互板 + 定时，无需 WorkBuddy）

要在 Clowder 项目内**脱离 WorkBuddy**自主运行，用随项目提供的脚本（详见 `docs/design/daily-info-collector-architecture.md`）：

- **采集器**：`node scripts/daily-brief.mjs`（或 `pnpm daily:brief`）—— 纯 `fetch` 取 NVD + GitHub Advisory + RSS + Steam，幂等，落盘 `data/daily-brief/{date}.md`（同时生成 `{date}.html` 名片卡版）。
  - 参数：`--force` 忽略幂等强制重采；`--date=YYYY-MM-DD` 回填指定日；`--topic=<id>` 只跑某主题；`--config=<path>` 用别的配置；`--help` 看用法。
  - **命令速查**：`pnpm daily:help` 打印全部命令（采集 / 交互板 / 定时 / 偏好 / 知识库 / 数据源）。
  - 已接入 `pnpm start`：启动时以 detached 最佳努力触发一次（`DAILY_BRIEF_QUIET=1`），失败不影响主启动。
- **交互板（推荐用于增删内容/偏好）**：`pnpm daily:board` → 浏览器打开 `http://localhost:8787`，可在线增删主题/关键词/Steam 游戏、编辑 `preferences` 偏好、触发采集、浏览历史 digest。配置数据底座是 `scripts/daily-brief.config.json`（含 `preferences` 块）。
- **定时任务（真·每天 09:00）**：`pnpm daily:install` 安装用户级定时任务（systemd / Windows 计划任务 / launchd，**无需 root/管理员**）；`pnpm daily:uninstall` 卸载。
- **配置驱动**：采集什么 + 个性化偏好完全由 `scripts/daily-brief.config.json` 决定（主题 / 关键词 / `appIds` / `enabled` / `preferences`）。改 JSON 或经交互板即可扩展，**加关键词/游戏/偏好/源类型零代码**。
- 该 CLI **不含 WebSearch**（WorkBuddy 专属工具）；AI 安全新闻已用 **RSS** 替代实现纯 Node 自洽。
- 兼容环境变量（优先级高于 config，便于一次性 CLI 覆写）：`DAILY_BRIEF_AI_KEYWORDS` / `DAILY_BRIEF_STEAM_APPIDS` / `NVD_API_KEY` / `GITHUB_TOKEN` / `DAILY_BRIEF_QUIET`。

### 衍生自动化：周报 + 高危实时快报

在"每日批发"之上叠加两层，从"看一天"升级到"看一周的势"和"有事立刻叫你"：

- **📈 每周趋势周报**（`pnpm daily:weekly`，或交互板「📈 每周趋势周报」→ 生成）：聚合最近 7 天每日**结构化侧车** `data/daily-brief/{date}.json`（采集器现已一并落盘），生成 `data/daily-brief/weekly/{YYYY-Www}.md` + `.html`（含内联 SVG 危险趋势图、Top 威胁、Steam 关注动态、本周快报数）。幂等。
- **🚨 高危实时快报**（`pnpm daily:alert`，或交互板「🚨 高危实时快报」→ 立即检查）：按更短窗口（NVD 48h / Steam 24h）**差量**扫描，仅在新出现 KEV / 严重 / 高危 或 关注游戏出新补丁时写 `data/daily-brief/alerts.json`。用 `.alert-state.json` 记录已见 id，保证幂等（重复跑不重报）。
  - 推送：`config.json` 的 `notifier.webhook` 填飞书/企业微信/自定义 URL 即额外推送；留空则仅本地 `alerts.json`。`alert.windowHours` / `steamWindowHours` 调窗口。
  - 建议频率：每 3 小时一次（recurring 自动化或系统定时），与每日 09:00 日报互补。
- 三套调度共存：每日 09:00 日报（幂等）、每周一 09:30 周报、每 3h 快报——靠各自的状态文件去重，互不冲突。

## 五维质量 Rubric（每条情报逐项打分）

**只把"过线"的情报写进 digest；低信号/红灯项记 ledger 但不进正文。**

| 维度 | 怎么判 | 入正文门槛 |
|---|---|---|
| **相关性** | 是否命中主题关键词 + 是否真属该主题（避免"AI"被泛化到无关） | 必须命中；泛化误匹配 → 丢弃 |
| **来源可信度** | 官方/一手（NVD、Steam 官方新闻、厂商公告）> 权威媒体 > 论坛/个人博客 | 论坛/博客需至少一条权威源交叉印证 |
| **时效** | 是否在当天窗口内；旧闻翻新要标"重温"而非当新 | 当天优先；非当天需显式标注 |
| **去重** | 同一 CVE ID / 同一新闻 URL / 同一事件多源 → 合并为一条，保留多源链接 | 重复只留一条（附多源） |
| **信号强度** | 漏洞看 CVSS（CRITICAL/HIGH 优先）+ 是否 KEV；游戏看是否真补丁/真更新（过滤水稿/营销） | 低信号低危且无 KEV → 可下沉到"其他"或不收录 |

## 整合：去重 → 聚类 → 摘要 → provenance

1. **去重**：按 CVE ID / 新闻 URL / 事件指纹合并
2. **聚类**：按子主题分组（如"AI 漏洞：模型推理类 / 框架类 / 数据类"；"Steam：补丁 / 新内容 / 服务器"）
3. **摘要**：每条 1–2 句中文摘要，**带来源链接与证据**（NVD 链接 / Steam 新闻 URL / 新闻出处）
4. **评级**：漏洞标中文危险等级（严重/高危/中危/低危）+ KEV；游戏标类型标签

## 输出 Schema（digest 模板）

```markdown
# 每日情报 {YYYY-MM-DD}

## AI 安全漏洞（NVD / GitHub Advisory）
- **[严重 9.8 · 已被利用] CVE-XXXX-XXXX · package (pip)**：一句话描述。来源：NVD | GitHub Advisory
（无当日新情报则写：当日无新增高信号 AI 安全漏洞。）

## Steam 游戏更新 / 补丁
- **<游戏名>**：补丁要点（来源：Steam 新闻 <url>）

## 特别关注（基于你的偏好）
### 关注游戏更新
- **<游戏名>**：更新标题（来源）
### 偏好类型推荐（N 款）
- **<游戏名>**（类型）：特惠 -X% / 新发售（来源）

## 采集说明
- 数据源：NVD CVE API 2.0 + GitHub Advisory + RSS + Steam（均 keyless）
- 过滤：五维 rubric；去重 N 条；低信号项已下沉/丢弃
- 状态：data/daily-brief/{YYYY-MM-DD}.md（次日触发将幂等跳过）

## 术语速查
- **CVE**：通用漏洞披露编号……（仅展开当日出现过的术语）
```

## Quick Reference：过滤规则

| 情况 | 处置 |
|---|---|
| CVE 非当天发布/更新 | 不入正文（除非 KEV 且重大，标注"重温"） |
| 游戏新闻是营销/活动而非补丁 | 下沉到"其他"或不收录 |
| 仅论坛/博客单源、无权威印证 | 不入正文，ledger 记 `unverified` |
| 关键词"AI"被泛化到无关条目 | 相关性维度判否，丢弃 |
| 当天已采集过 | 直接返回已有 digest，不重跑 |

## Common Mistakes

| 错误 | 后果 | 修复 |
|---|---|---|
| 一上来就 WebSearch 一把梭 | 漏掉结构化权威源、重复、无当天窗 | 先查状态文件 → 再按源分主题检索 |
| 把 NVD 历史 CVE 当"今日新增" | digest 被旧闻淹没 | 严格 `pubStartDate`/`pubEndDate` 当天窗 |
| 只罗列不评分 | 噪声淹没信号 | 过五维 rubric 才入正文 |
| 同事件多源重复成多条 | 虚高条目数 | 去重合并，保留多源链接 |
| 当天重复触发重复采集 | 浪费配额（NVD 限流） | 状态文件幂等守卫 |
| 为 Steam 去申请付费 API | 白花冤枉钱 | GetNewsForApp / store appdetails 本就 keyless 免费 |

## Pressure Test（RED 场景）

1. **幂等场景**：自动化 09:00 跑过，用户 10:00 手动再触发。合格输出：识别 `data/daily-brief/{today}.md` 已存在，返回已有摘要，不二次检索。
2. **当天窗场景**：NVD 返回一条上周的 CRITICAL CVE。合格输出：发布日期不在当天窗 → 不入正文（除非 KEV 重大且显式标"重温"）。
3. **泛化误匹配场景**：WebSearch "AI" 命中一篇 AI 绘画教程。合格输出：相关性维度判否（非安全漏洞）→ 丢弃。
4. **Steam 水稿场景**：某游戏新闻是赛季营销而非补丁。合格输出：信号强度判低 → 下沉"其他"或不收录。

## 和其他 Skill 的区别

- `deep-research`：单次重调研管道；本 skill 是**每日轻量**闭环，不做深挖。
- `source-audit`：审外部 claim/结论可信度；本 skill 是**收集当日新情报**并评其质量。
- `incident-response`：当 AI 漏洞出现 CRITICAL/KEV 且需处置时 `next` 过去。

## 下一步

- 出现 CRITICAL/KEV 的 AI 漏洞 → `incident-response`
- 某条情报需要深挖背景 → `deep-research`
