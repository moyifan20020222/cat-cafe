# 数据源明细（Tier 0/1 取数参考）

> SKILL.md 正文只放通用流程；各生态的精确端点、参数、限流、app-ID 配置下沉此处，按需读。
> 全部 **keyless / 免费**：AI 漏洞走 NVD + WebSearch；Steam 走 GetNewsForApp + store appdetails。
> **不要用 Google CSE / Bing 这类按量付费检索 API**——本 skill 的两个主题都不需要。

---

## 通用红线

- 所有检索限定**当天时间窗**；历史数据默认不入正文。
- 取数失败（限流/超时/网络）不致命：跳过该源，在 digest 的"采集说明"里注明"X 源当日不可用"。
- 任何请求走 HTTPS；不写死 token（NVD 免费 key 若使用，从环境变量 `NVD_API_KEY` 读）。

---

## NVD CVE API 2.0（AI 安全漏洞 · 结构化主源）

**端点**：`GET https://services.nvd.nist.gov/rest/json/cves/2.0`

**当天窗参数**：

- `pubStartDate` / `pubEndDate`：`YYYY-MM-DD'T'HH:mm:ss.SSS'Z'`（用**发布日期**窗，最贴合"当日新增漏洞"）
- 也可改用 `lastModStartDate`/`lastModEndDate`（NVD 官方推荐用于轮询变更）
- `keywordSearch`：如 `AI`、`LLM`、`machine%20learning`、`inference`（URL 编码空格）
- `resultsPerPage`：≤ 2000；每日小批量设 50–200 足够
- `cvssV3Severity`：`CRITICAL` / `HIGH` / `MEDIUM` / `LOW`（可选过滤）

**限流**：无 key 5 次/30s；免费 key 50 次/30s。每日一次小批量远不会触顶。

**返回关键字段**：

- `vulnerabilities[].cve.id` → CVE 编号（去重主键）
- `vulnerabilities[].cve.descriptions[].value` → 描述
- `vulnerabilities[].cve.metrics.cvssMetricV31[].cvssData.baseScore` / `baseSeverity` → CVSS
- `vulnerabilities[].cve.vulnStatus`、`published`、`lastModified`
- `cve.tags` 含 `KEV`（若被 CISA 列为已利用）

**AI 相关性再过滤**（rubric 相关性维度）：描述/配置里出现 AI/LLM/ML/推理/训练/模型等信号；避免"AI"泛化命中无关条目。

---

## Steam `GetNewsForApp`（游戏更新/补丁 · keyless）

**端点**：`GET https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/`

**参数**：

- `appid`：游戏 app-ID（见下方关注列表）
- `count`：返回条数（如 5–10）
- `maxlength`：内容截断长度（如 300，0 = 不截断）
- `format=json`

**返回**：`appnews.newsitems[]`，每条含 `gid`、`title`、`url`、`author`、`contents`、`date`（Unix 秒）、`feedlabel`。

**当天窗过滤**：用 `date` 与当日 00:00 比对；非当天新闻不入正文（除非重大补丁显式标"重温"）。

**注意**：Valve 新闻 feed 含营销/活动稿，rubric 信号强度维度要判别"真补丁/更新" vs 水稿。

---

## Steam store appdetails（游戏元数据 · keyless，可选）

**端点**：`GET https://store.steampowered.com/api/appdetails?appids={appid}`

用于补游戏名称、是否仍在售/近期有无更新标记。返回 `{"{appid}":{"success":true,"data":{...}}}`。限流宽松但别高频。

---

## Steam app-ID 关注列表（可配置）

写入技能/自动化的配置（推荐默认一批热门游戏，用户可改）：

| 游戏 | appid |
|---|---|
| Counter-Strike 2 | 730 |
| Dota 2 | 570 |
| Steam（平台公告） | 593110 |
| Baldur's Gate 3 | 1086940 |
| Cyberpunk 2077 | 1091500 |
| Apex Legends | 1172470 |
| Elden Ring | 1245620 |
| Valheim | 892970 |

> 改列表即可换关注对象；无需改 skill 逻辑。

---

## WebSearch（AI 安全新闻 · WorkBuddy 专属，无额外费用）

> ⚠️ **仅 WorkBuddy agent 路径可用**：WebSearch 是 WorkBuddy 内置工具，纯 Node 项目里调用不到。
> 项目原生 CLI（`scripts/daily-brief.mjs`）据此**不含**此源；若需"AI 安全新闻/分析"类非结构化补充，
> 请在 WorkBuddy 中走本 skill 的 agent 路径，或后续给 CLI 接入免费 RSS。

Agent 侧工具，用于补 NVD 之外的 AI 安全新闻/分析。检索词建议带日期/今日，例如：
`AI 安全漏洞 今日`、`LLM 安全 披露 {YYYY-MM-DD}`、`模型安全事件 今天`。

---

## 取数脚本

`scripts/collect.mjs`（无依赖，Node 22+ 自带 fetch，含 10s 超时）：

```bash
node scripts/collect.mjs nvd "LLM" 2026-11-02
node scripts/collect.mjs steam 730 5
```

- `nvd` 子命令：按关键词 + 当天发布窗拉 CVE，输出含 id/CVSS/KEV/描述/发布日期的 JSON 数组。
- `steam` 子命令：按 appid 拉最近 N 条新闻，输出含 title/url/date/contents 的 JSON 数组。
- WebSearch 部分由 Agent 直接调用，不进脚本。
