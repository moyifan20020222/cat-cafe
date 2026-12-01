#!/usr/bin/env node
/**
 * scripts/daily-brief-help.mjs — 每日情报收集命令速查。
 * 运行：node scripts/daily-brief-help.mjs  （或 pnpm daily:help）
 */

const HELP = `
每日情报收集 (daily-info-collector) · 命令速查
================================================

【命令（pnpm）】
  pnpm daily:brief          采集今天（幂等：已存在则跳过）
  pnpm daily:brief:force    强制重采今天（忽略幂等）
  pnpm daily:board          打开交互板  http://localhost:8787
  pnpm daily:install        安装用户级每日 09:00 定时（无需管理员权限）
  pnpm daily:uninstall      卸载定时任务
  pnpm daily:help           显示本帮助
  pnpm daily:weekly         生成最近 7 天趋势周报（幂等）
  pnpm daily:weekly:force   强制重算周报
  pnpm daily:alert          高危差量快报检查（立即跑一次）
  pnpm daily:process        加工今天的情报（原始条目 → 可读简报，幂等）
  pnpm daily:process:force  强制重加工今天

【脚本直跑（node scripts/daily-brief.mjs）】
  --force              强制重采当天
  --date=YYYY-MM-DD    回填指定日期（如 --date=2026-11-01）
  --topic=<主题id>      只跑某个主题（如 --topic=ai-cve / steam-updates）
  --config=<路径>       使用别的配置文件
  --help               显示本帮助

【触发方式（三条路，互不冲突，靠幂等守卫去重）】
  · 定时：recurring 自动化 或 pnpm daily:install 的定时任务，每天 09:00 自动跑
  · 启动即跑：pnpm start 会在启动时幂等跑一次当天采集（失败不影响主启动）
  · 手动：pnpm daily:brief，或在交互板点“立即采集”
  · 幂等：当天文件 data/daily-brief/{日期}.md 已存在就跳过，绝不重复

【偏好配置 — scripts/daily-brief.config.json 的 preferences 块】
  steam.watchedGames      [{appId, name}]  你关注的游戏 → 有更新会高亮 + 进“特别关注”
  steam.favoriteGenres    ['Action','RPG'] 你偏好的类型 → 发现新游/特惠会推荐
  aiSecurity.minDanger    最低危险等级（low/medium/high）过滤
  aiSecurity.focusEcosystems ['pip','npm']   GitHub Advisory 关注的包生态

【知识库 / 术语名片卡】
  数据文件：cat-cafe-skills/daily-info-collector/refs/glossary.json
  · 可在交互板“知识库”页在线增删术语
  · digest 会同时生成 HTML 版（{日期}.html），命中知识库的术语自动变成
    可点击/悬停展开的名片卡（类似飞书下划线词）
  · 打开方式：pnpm daily:board → 历史 digest → 点“名片卡”

【高危实时快报（差量监控）】
  · pnpm daily:alert 立即跑一次差量扫描；新出现 KEV / 严重 / 高危 或 关注游戏出新补丁会写入
    data/daily-brief/alerts.json，交互板「🚨 高危实时快报」可见（与每日 09:00 日报互补）。
  · 推送：在 config.json 的 notifier 块填 webhook（飞书/企业微信/自定义）即可额外推送；留空则仅本地。
  · 频率建议：每 3 小时一次（recurring 自动化或系统定时），alert.windowHours / steamWindowHours 调时间窗。

【周报】
  · pnpm daily:weekly 聚合最近 7 天每日结构化数据 → data/daily-brief/weekly/{YYYY-Www}.md/.html
    （含危险趋势内联 SVG 图、Top 威胁、Steam 关注动态、本周快报数）。交互板「📈 每周趋势周报」可生成/查看。

【加工情报（LLM 精选简报）】
  · 解决的问题：原始采集是“条目堆”（CVE 编号+描述、游戏名+折扣），缺“为什么值得看”。加工层把它变成可读简报。
  · pnpm daily:process 读取当天的 {日期}.json 结构化侧车 → 输出 {日期}.processed.md / .json
    （去重 + 按危险度/KEV/偏好排序 + 标注“为什么重要” + LLM 总览与分段点评）。交互板「🧪 加工情报」可生成/查看。
  · LLM 为可选增强：在 config.json 的 llm 块或环境变量 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL 配置
    （支持任意 OpenAI 兼容端点：OpenAI / DeepSeek / Moonshot / 本地 llama 等）。未配置则自动降级为规则模板，
    method 字段会标明 llm 或 rule-based，recurring 自动化永不卡死。
  · 配合定时：建议在每日 09:00 采集之后加一步（如 09:15）跑 daily:process，让每天一睁眼就有“处理好的”情报。

【数据源（全部 keyless 免费，纯 fetch）】
  NVD CVE API 2.0 · GitHub Advisory · RSS 新闻源 · Steam GetNewsForApp+featuredcategories
  注：WebSearch 类主题仅 WorkBuddy agent 路径生效，CLI 版不含。

【加内容（零代码）】
  · 加 NVD 关键词 / Steam 游戏 / RSS 源 / 偏好：改 config.json 或交互板
  · 加术语名片：改 glossary.json 或交互板“知识库”
  · 加全新类型源：在 daily-brief.mjs 增加 collectXxx 分发分支
`;

console.log(HELP);
