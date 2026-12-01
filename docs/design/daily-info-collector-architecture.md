---
title: "每日情报收集系统 · 框架与执行流"
summary: "daily-info-collector 从 Skill 方法论落地为 Clowder 项目原生可执行系统的整体框架、执行流程与扩展指南。"
status: "implemented"
tags: ["architecture", "info-collector", "automation", "security"]
---

# 每日情报收集系统 · 框架与执行流

> 本文讲清这个情报收集系统的**整体框架**与**执行流程**，以及你后续怎么往里加内容。
> 它是 `daily-info-collector` skill（方法论）的工程落地：把"采集什么"从代码里抽出来，变成一份可编辑的中央配置 + 一个 Web 交互板。

## 1. 四个组成部件

| 部件 | 文件 / 命令 | 职责 |
|---|---|---|
| **配置板（真相源）** | `scripts/daily-brief.config.json` + `daily-brief.config.schema.json` | 决定"采集什么"：主题、关键词、Steam 游戏、是否启用。改这里即可扩展，不动代码。 |
| **采集器** | `scripts/daily-brief.mjs` | 读取配置，按 `type` 泛型分发到 NVD / Steam / WebSearch；幂等；单源失败不致命。 |
| **交互板（面板）** | `scripts/daily-brief-dashboard.mjs`（`pnpm daily:board`） | 浏览器里在线增删主题/关键词/游戏、触发采集、浏览历史 digest。 |
| **触发源（四选一）** | 见 §3 | `pnpm start`、`daily:install` 定时任务、WorkBuddy 自动化、交互板手动。 |

## 2. 整体框架图

```mermaid
flowchart TD
  T[触发源 四选一] --> G[幂等守卫]
  G --> C[配置板 config.json + preferences]
  C --> R[采集器 daily-brief.mjs]
  R -->|nvd| N[NVD CVE API]
  R -->|github-advisory| GH[GitHub Advisory]
  R -->|rss| RS[RSS 源]
  R -->|steam| S[Steam GetNewsForApp]
  R -->|steam-discover| SD[featuredcategories+appdetails]
  R -->|websearch| W[WebSearch 仅 WorkBuddy]
  N --> E[富化层 危险评级+术语速查]
  GH --> E
  RS --> E
  S --> P[个性化层 偏好匹配]
  SD --> P
  W --> E
  E --> D[写 digest data/daily-brief/YYYY-MM-DD.md]
  P --> D
  D --> B[交互板浏览 / 汇报]
  B -.在线编辑.-> C
```

## 3. 触发矩阵（四种方式，互不冲突）

| 触发方式 | 命令 / 机制 | 是否需要权限 | 当天重复 |
|---|---|---|---|
| **开工即跑**（兜底） | `pnpm start` → `start-entry.mjs` detached 触发一次 | 无（随主启动） | 由幂等守卫拦截 |
| **系统定时**（真·每天 09:00） | `pnpm daily:install` → 用户级 systemd / Windows 计划任务 / launchd | 用户级，**无需 root/管理员** | 由幂等守卫拦截 |
| **WorkBuddy 自动化** | 应用层 recurring 09:00（已建） | 无 | 由幂等守卫拦截 |
| **交互板手动** | `pnpm daily:board` → 面板"立即采集" | 无 | 由幂等守卫拦截 |

> 关键是：**所有触发源都写同一个 `data/daily-brief/{date}.md`**，幂等守卫保证"谁先跑谁赢、当天不重复"。所以你可以同时开着定时任务和 WorkBuddy，不会双采。

## 4. 执行流程（8 步）

1. **幂等守卫**：先查 `data/daily-brief/{date}.md` 是否存在。存在 → 直接返回、不重采（`--force` 可强制）。
2. **读配置板**：`daily-brief.mjs` 读 `daily-brief.config.json`（含 `preferences`），筛出 `enabled` 的主题（`--topic=<id>` 可只跑一个）。
3. **按 type 分发采集**：
   - `nvd` → 对主题的每个 `keywords` 调 NVD CVE API 2.0，限当天窗口，按 `severityMin` 与 AI 相关性过滤。
   - `github-advisory` → 对每个 `ecosystems`（pip/npm…）调 GitHub Advisory，限当天、按关键词过滤 AI 相关包公告。
   - `rss` → 对每个 `feeds` 取 XML，解析 item，限当天窗口、按 `keywords` 过滤 AI 相关新闻。
   - `steam` → 对 `appIds`（或 `appIdsFrom: preferences.steam.watchedGames`）调 `GetNewsForApp`，按新闻 `date` 过滤当天。
   - `steam-discover` → 取 `featuredcategories`（new_releases / specials），再 `appdetails` 按 `favoriteGenres` 过滤出偏好类型新游/特惠。
   - `websearch` → CLI 跳过（仅 WorkBuddy agent 路径可用）。
4. **富化层（v2）**：危险评级——CVSS `baseSeverity` + KEV 映射为中文危险等级（严重/高危/中危/低危，KEV 至少高危）；术语速查——读取 `refs/glossary.json`（可编辑知识库），只展开当日情报中实际出现过的术语；同时把 digest 渲染为 HTML 版，**命中知识库的术语变成可点击/悬停展开的名片卡**（类似飞书下划线词）。
5. **个性化层（v2）**：`steam` 结果命中 `preferences.steam.watchedGames` → 关注游戏更新高亮（带游戏名）；`steam-discover` 命中 `preferences.steam.favoriteGenres` → 偏好类型推荐。生成 digest『特别关注（基于你的偏好）』段。
6. **五维 Rubric 过滤**：相关性 / 来源可信度 / 时效 / 去重 / 信号强度。只把过线情报留在正文，低信号项下沉/丢弃。
7. **写 digest**：落盘 `data/daily-brief/{date}.md`（该文件本身即幂等标记）。单源失败在"采集说明"注明，不中断。
8. **汇报 / 展示**：返回要点摘要；交互板可读历史 digest；若发现 CRITICAL/KEV 的 AI 漏洞可 `next` 到 `incident-response`。

## 5. 怎么往里加内容（核心诉求）

**改关键词 / 换 Steam 游戏 / 调偏好**：全部在 `daily-brief.config.json` 里改——`topics[].keywords`、`preferences.steam.watchedGames`（增删 appId+name 即同时驱动 `steam-updates` 与关注高亮）、`preferences.steam.favoriteGenres`（驱动 `steam-discover` 推荐）。零代码。
**加一个 RSS 源 / GitHub Advisory 生态**：在对应主题的 `feeds` / `ecosystems` 数组追加一项即可——这两个 `type` 已内置。
**加一个全新主题类型**（如"GitHub Advisory"在 v2 之前需要写代码，现在已内置）：目前内置 `nvd` / `github-advisory` / `rss` / `steam` / `steam-discover` / `websearch` 六种 `type`。若需第 7 种（如某免费 API），在 `daily-brief.mjs` 加一个 `collectXxx` 分发分支 + 在 schema 的 `enum` 加值即可。纯参数级扩展（关键词/游戏/偏好/源地址）则零代码。
**经交互板**：`pnpm daily:board` 打开面板 → 改 config（含 preferences）→ 保存 → 下次采集生效；也可在面板里点"立即采集"验证。
**加术语名片（知识库）**：编辑 `cat-cafe-skills/daily-info-collector/refs/glossary.json`（每条 `term / definition / category / aliases`），或在交互板「📖 知识库」页在线添加。HTML 版 digest 会自动把命中词做成名片卡。
**看命令速查**：`pnpm daily:help` 打印全部命令（采集 / 交互板 / 定时 / 偏好 / 知识库 / 数据源）。

## 6. 容错设计

- **取数超时**：每个源 10s（`settings.fetchTimeoutMs`）超时兜底，绝不挂起。
- **单源失败不致命**：某源不可达 → 跳过并在"采集说明"标注，其余源照常。
- **启动零侵入**：`pnpm start` 里的触发是 detached + unref，失败/被禁都**不阻塞主启动**。
- **定时任务用户级**：`daily:install` 走用户级 systemd / 计划任务 / launchd，不碰系统权限。

## 7. 落地产物清单

- `scripts/daily-brief.config.json` / `.schema.json` — 交互板数据底座（含 `preferences` 偏好块）
- `scripts/daily-brief.mjs` — 配置驱动的采集器（v2：6 种 type + 危险评级 + 术语速查 + 个性化层）
- `scripts/daily-brief-dashboard.mjs` — Web 交互板（`pnpm daily:board` → http://localhost:8787）
- `scripts/daily-brief-service/` — 三套定时安装模板 + 跨平台分发器（`install.mjs`）
- `cat-cafe-skills/daily-info-collector/refs/glossary.json` — **术语知识库（可编辑，交互板可增删）**；digest HTML 版据此生成名片卡
- `cat-cafe-skills/daily-info-collector/refs/ai-security-glossary.md` — 术语的人类可读副本（规范源是 glossary.json）
- `scripts/daily-brief-help.mjs` — 命令速查（`pnpm daily:help`）
- `package.json` — `daily:brief` / `daily:brief:force` / `daily:board` / `daily:install` / `daily:uninstall` / `daily:help` / `daily:weekly` / `daily:weekly:force` / `daily:alert`
- `cat-cafe-skills/daily-info-collector/` — 方法论 skill（frontmatter + rubric，已与本项目原生执行对齐）
- `cat-cafe-skills/manifest.yaml` — 已注册（分类：调研与知识）

## 8. 衍生自动化：周报 + 高危实时快报

在"每日批发"之上叠加两层，让系统既能"看一周的势"也能"有事立刻叫你"：

```mermaid
flowchart TD
  C[采集器 daily-brief.mjs] -->|落盘 {date}.json 结构化侧车| J[(每日结构化数据)]
  C --> MD[{date}.md / .html 名片卡]
  J --> W[周报 daily-brief-weekly.mjs]
  C -->|差量扫描 NVD 48h / Steam 24h| A[快报 daily-brief-alert.mjs]
  A -->|新高危/关注补丁| AL[(alerts.json 快报)]
  A -->|已见 id 去重| ST[(.alert-state.json)]
  W --> WM[{YYYY-Www}.md / .html 趋势图]
  AL --> D[交互板 🚨 快报收件箱]
  WM --> D
  N2[recurring · 每 3h] --> A
  N3[recurring · 每周一 09:30] --> W
```

**周报（`daily-brief-weekly.mjs`）**：聚合最近 7 天 `{date}.json` → 危险趋势（内联 SVG 堆叠柱图）、Top 威胁（按危险等级）、Steam 关注动态、本周快报数、源健康。落盘 `data/daily-brief/weekly/{YYYY-Www}.md/.html`。幂等。`pnpm daily:weekly` / `--force`。

**高危实时快报（`daily-brief-alert.mjs`）**：按更短窗口做**差量**扫描，仅在新出现 KEV / 严重 / 高危 或 关注游戏出新补丁时写 `alerts.json`；`.alert-state.json` 记录已见 id 保证幂等。`notifier.webhook` 可把快报额外推到飞书等。落盘 `data/daily-brief/alerts.json`。`pnpm daily:alert`。

**三套调度共存**：每日 09:00 日报（幂等于 `{date}.md`）、每周一 09:30 周报（幂等于 `{YYYY-Www}.md`）、每 3h 快报（幂等于 `.alert-state.json` 已见 id），各自状态文件去重，互不冲突。

## 9. 加工层：把"原始条目"变成"可读简报"

每日采集产出的 `{date}.json` 本质是"条目堆"（CVE 编号+描述、游戏名+折扣），缺"为什么值得看"。加工层（`daily-brief-process.mjs`）在其上叠加一层精炼：

```mermaid
flowchart TD
  J[{date}.json 结构化侧车] --> P[加工层 daily-brief-process.mjs]
  P -->|规则精选: 去重/排序/分组/为什么重要| R[规则模板简报]
  P -->|可选 LLM 增强: 总览+分段点评| L[LLM 叙事简报]
  L -->|失败自动降级| R
  P --> PM[{date}.processed.md / .json]
  PM --> D[交互板 🧪 加工情报]
  N4[recurring · 每日 09:15] --> P
```

**两层始终在跑**：
- 规则化精选（确定性、可离线）：对每条做**三级分桶**——`立即看`(tier1) / `关注`(tier2) / `可暂缓·浏览`(tier3)，并按"为什么重要"标注（如"已被利用（KEV）""匹配偏好类型：RPG""深度折扣 -50%""本周新发售"）。漏洞与 `aiSecurity.minDanger=medium` 对齐：严重/KEV→立即看，高危/中危→关注，低危→可暂缓。
- LLM 增强（可选且非致命）：配置 `LLM_API_KEY`（或 `config.llm.apiKey`，支持任意 OpenAI 兼容端点）后才走大模型生成自然语言总览与分段点评；任何失败自动降级为规则模板，`method` 字段标明 `llm` 或 `rule-based`，保证 recurring 永不卡死。

**Steam 新游的"策展式"加工（参考 disturbine / Steam 个人日历 / hidden-gems 工作流）**：
原始 `featuredcategories` 是"条目堆"，加工层按策展范式重排：
1. **去噪**：标题命中投机过滤词（NFT/crypto/play-to-earn…）或小额定折且无新发售 → 降为 `可暂缓` 并标注降噪原因。
2. **信号排序**（无 Steam 登录态，拿不到愿望单/玩家峰值，用代理信号）：折扣深度(≥50 / 30-49 / 10-29) + 偏好类型匹配(重匹配加倍) + 是否新发售。
3. **三级分桶**：`立即看`=深度折扣≥50 或 新发售且多重类型强匹配；`关注`=偏好匹配的新发售/中等折扣；`可暂缓`=小额折扣或非强匹配。
4. **双车道**：每日产出即"New Today"；周报里另聚合窗口内 Steam tier2/tier3 条目、按 appId 去重并以"出现天数"作涨势信号，形成"本周涌现（Newly Noticed）"车道（`daily-brief-weekly.mjs` 复用同一 `classify`）。

**输出**：`data/daily-brief/{date}.processed.md`（可读简报：总览 + 三级明细（立即看/关注/可暂缓））与 `.json`（`counts` 含 tier1/tier2/tier3）。幂等（已存在则跳过，`--force` 重算）。`pnpm daily:process` / `daily:process:force`。

**调度建议**：在每日 09:00 采集之后加一步（如 09:15）跑加工，让每天一睁眼就有"处理好的"情报，而不是原始堆。

### 9.1 后续增强（A/B/C/D，已落地）

在加工层与采集器之上，又叠了四层改进，均保持"规则层始终跑 + 密封测试覆盖 + 不碰真实数据"的作风：

- **A. 简报可读化**：`renderHighlight` 现渲染 NVD 条目的真实 `description`（截断 220 字）与 Steam 的 `shortDescription`，简报从"指针"变成"可读内容"；同时把 `description` 送入 LLM 上下文，使大模型点评能基于真实漏洞/游戏文字。
- **B. Steam 数据增肥**：`collectSteamDiscover` 从 `appdetails` 额外抽取 `categories`（含 Single-player/Co-op 等）、`recommendations.total`（评测数）、`metacritic.score`、`shortDescription`、`developers`，写入侧车；`scoreSteamDiscover` 引入**评测数阈值 + 媒体评分加成 + 多人/合作信号**，`classify` 的"为什么重要"也会带上这些理由。诚实约束：无登录态拿不到愿望单/玩家峰值，`reviews/metacritic` 是最近似的质量代理信号（今日新游多为 null，属正常）。
- **C. 源健康可视化 + 失联告警**：`daily-brief.mjs` 新增 `updateSourceHealth` 状态机，每次采集维护 `data/daily-brief/source-health.json`（每源 `fails/lastDate/firstFail`），**同一天重复采集不重复计数**，恢复 `ok` 立即清零；连续失败达 `alert.sourceFailThreshold`（默认 3）写入"源失联"告警到 `alerts.json`。仪表板新增「📡 数据源健康」卡片 + `GET /api/health` 路由（绿/黄/红徽章，黄=今日失败、红=连续失联）；周报「数据源健康」段也会标注"连续失败 N 次"。
- **D. 跨天去重 / 持续威胁**：加工层维护 `data/daily-brief/seen-cves.json`（CVE → 出现日期集合），给每条漏洞标注"首次出现 / 已连续出现 N 天"，减少每天重复列同一 CVE 的噪声；周报新增「持续威胁（跨天去重）」车道，聚合窗口内**出现于 ≥3 个不同采集日**的 CVE，与快报的 `.alert-state.json` 解耦（alert 记"是否发过告警"，此处记"是否已在日报见过"）。

**验证**：密封测试 26/26 通过（A 渲染、B 打分/理由、C 状态机阈值/去重/重置含修复的"同日本日恢复即清零"bug、D computePersistent + applySeen 端到端），测完清理。真实数据实跑：`2026-11-03` 加工简报含 CVE 描述与 Steam 简介、源健康文件生成、周报含持续威胁段与连续失败标注。

