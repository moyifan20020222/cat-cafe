#!/usr/bin/env node
/**
 * scripts/daily-brief-weekly.mjs — 周一趋势周报聚合器。
 *
 * 读取最近 N 天（默认 7）的每日结构化侧车 data/daily-brief/{date}.json，
 * 聚合成一份周报：危险趋势、Top 威胁、Steam 关注动态、本周快报数、源健康。
 * 同时生成带内联 SVG 趋势图的 HTML 版（无需任何图表库）。
 *
 * 用法：
 *   node scripts/daily-brief-weekly.mjs                 # 聚合最近 7 天（幂等）
 *   node scripts/daily-brief-weekly.mjs --force         # 强制重算
 *   node scripts/daily-brief-weekly.mjs --days=14       # 聚合最近 14 天
 *
 * 产出：
 *   data/daily-brief/weekly/{YYYY}-W{ww}.md
 *   data/daily-brief/weekly/{YYYY}-W{ww}.html
 */

import { writeFile, mkdir, access, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify } from './daily-brief-process.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const DEFAULT_CONFIG = resolve(__dirname, 'daily-brief.config.json');

let FORCE = false;
let DAYS = 7;
for (const a of process.argv.slice(2)) {
  if (a === '--force') FORCE = true;
  else if (a.startsWith('--days=')) DAYS = Math.max(1, parseInt(a.slice('--days='.length), 10) || 7);
  else if (a === '--help' || a === '-h') {
    console.log('用法：node scripts/daily-brief-weekly.mjs [--force] [--days=N]');
    process.exit(0);
  }
}

const DANGER_ORDER = ['严重', '高危', '中危', '低危'];
const DANGER_COLOR = { 严重: '#dc2626', 高危: '#ea580c', 中危: '#d97706', 低危: '#16a34a' };
const DANGER_RANK = { 严重: 0, 高危: 1, 中危: 2, 低危: 3, 未知: 9, '': 9, null: 9 };

function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function isoWeek(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  const day = (d.getDay() + 6) % 7; // 周一=0
  d.setDate(d.getDate() - day + 3); // 移到本周周四
  const firstThursday = new Date(d.getFullYear(), 0, 4);
  const week = 1 + Math.round(((d - firstThursday) / 86400000 - 3 + ((firstThursday.getDay() + 6) % 7)) / 7);
  return { year: d.getFullYear(), week };
}

async function readConfig() {
  try {
    const raw = await readFile(DEFAULT_CONFIG, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { settings: { outputDir: 'data/daily-brief' } };
  }
}

async function readStructured(briefDir, date) {
  try {
    const txt = await readFile(resolve(briefDir, `${date}.json`), 'utf8');
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

async function readAlerts(briefDir) {
  try {
    const txt = await readFile(resolve(briefDir, 'alerts.json'), 'utf8');
    const j = JSON.parse(txt);
    return Array.isArray(j) ? j : j.alerts || [];
  } catch {
    return [];
  }
}

function dangerRankOf(it) {
  const d = it && it.danger;
  return DANGER_RANK[d] ?? 9;
}

// 内联 SVG 趋势图（每天堆叠柱状：低/中/高/严重）
function trendSvg(days) {
  const W = 760, H = 240, L = 38, R = 14, T = 14, B = 30;
  const plotW = W - L - R, plotH = H - T - B;
  const maxTotal = Math.max(1, ...days.map((d) => DANGER_ORDER.reduce((s, k) => s + (d.summary[k] || 0), 0)));
  const scale = plotH / maxTotal;
  const slot = plotW / Math.max(1, days.length);
  const barW = Math.min(54, slot * 0.6);
  let bars = '';
  days.forEach((d, i) => {
    const cx = L + slot * (i + 0.5);
    const x = cx - barW / 2;
    let yTop = T + plotH;
    for (const k of ['低危', '中危', '高危', '严重']) {
      const v = d.summary[k] || 0;
      if (!v) continue;
      const h = v * scale;
      yTop -= h;
      bars += `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${DANGER_COLOR[k]}"/>`;
    }
    bars += `<text x="${cx.toFixed(1)}" y="${(T + plotH + 16).toFixed(1)}" text-anchor="middle" font-size="10" fill="#6b7280">${d.label}</text>`;
  });
  let legend = '';
  DANGER_ORDER.forEach((k, i) => {
    const lx = L + i * 92;
    legend += `<rect x="${lx}" y="${T - 2}" width="10" height="10" fill="${DANGER_COLOR[k]}"/><text x="${lx + 14}" y="${T + 7}" font-size="10" fill="#374151">${k}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" style="max-width:${W}px;background:#fff;border:1px solid #e5e7eb;border-radius:10px">${bars}${legend}</svg>`;
}

function renderWeekly(weekId, days, agg, alertsInWindow) {
  const trend = trendSvg(days.map((d) => ({ label: d.date.slice(5), summary: d.summary })));
  const lines = [];
  lines.push(`# 每周情报周报 ${weekId}\n`);
  lines.push(`> 聚合窗口：${days[0].date} ~ ${days[days.length - 1].date}（${days.length} 天）。数据源同每日采集；本文件即幂等标记。\n`);
  lines.push(`## 一、危险趋势\n`);
  lines.push(`- 全周高危以上（严重+高危）合计：**${agg.highAbove}** 条；其中严重 **${agg.byLevel['严重']}**、高危 **${agg.byLevel['高危']}**。`);
  lines.push(`- 中危 **${agg.byLevel['中危']}**、低危 **${agg.byLevel['低危']}**。\n`);
  lines.push(`![趋势图](${weekId}.svg)\n`);
  lines.push(`## 二、Top 威胁（按危险等级）\n`);
  if (!agg.topThreats.length) lines.push(`- 本周无高危以上条目。\n`);
  else
    for (const t of agg.topThreats)
      lines.push(`- **[${t.danger}${t.kev ? ' · 已被利用' : ''}] ${t.id}**：${(t.description || '').slice(0, 160)}\n  来源：${t.url || 'NVD'}`);
  lines.push(`\n## 三、Steam 关注动态\n`);
  if (!agg.watchedItems.length) lines.push(`- 本周关注清单无新增更新公告。\n`);
  else
    for (const it of agg.watchedItems.slice(0, 12))
      lines.push(`- **${it.gameName || `app ${it.appid}`}**：${it.title}\n  ${it.url}`);
  lines.push(`\n## 四、本周新游涌现（Newly Noticed）\n`);
  if (!agg.newlyNoticed.length)
    lines.push(`- 本周偏好类型新游/特惠中，无持续涌现项（零星“关注”项已并入每日简报）。\n`);
  else {
    lines.push(`- 以下为本周窗口内出现、值得本周内留意的偏好新游/特惠（按出现天数 / 信号排序，出现 ≥2 天视为持续涌现）：\n`);
    for (const r of agg.newlyNoticed.slice(0, 15))
      lines.push(
        `- **${r.title}**${(r.genres || []).join('/') ? ' · ' + (r.genres || []).join('/') : ''}${r.discount ? ' · -' + r.discount + '%' : ''} · 出现 ${r.days.size} 天${r.kind === 'new-release' ? ' · 新发售' : ''}\n  ${r.url || ''}`,
      );
  }
  lines.push(`\n## 五、本周快报\n`);
  lines.push(`- 本周触发高危快报 **${alertsInWindow.length}** 条（详见交互板「🚨 高危快报」）。\n`);
  lines.push(`## 六、持续威胁（跨天去重）\n`);
  if (!agg.persistentThreats.length)
    lines.push(`- 本周无在 ≥3 个采集日重复出现的漏洞（窗口较短时常见，属正常）。\n`);
  else {
    lines.push(`- 以下漏洞在窗口内出现于 ≥3 个不同采集日（与"已连续出现 N 天"标注同源），值得持续跟踪：\n`);
    for (const r of agg.persistentThreats)
      lines.push(
        `- **[${r.danger}${r.kev ? ' · 已被利用' : ''}] ${r.id}** ×${r.days.size} 天：${(r.description || '').slice(0, 140)}\n  来源：${r.url || 'NVD'}`,
      );
  }
  lines.push(`\n## 七、数据源健康\n`);
  for (const [name, st] of Object.entries(agg.sourceHealth))
    lines.push(`- ${name}：${st}`);
  return { md: lines.join('\n'), trend };
}

function renderWeeklyHtml(weekId, md, trend) {
  // 极简 markdown→html（仅本报告中用到的片段）
  const body = md
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^> (.*)$/gm, '<blockquote>$1</blockquote>')
    .replace(/^!\[.*?\]\((.*?)\)/gm, trend)
    .replace(/^- (.*)$/gm, '<li>$1</li>')
    .replace(/<\/li>\n<li>/g, '</li><li>')
    .replace(/(<li>[\s\S]*?<\/li>)/g, '<ul>$1</ul>')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>周报 ${weekId}</title><style>body{margin:0;font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329;background:#f6f7f9}.wrap{max-width:840px;margin:20px auto;padding:0 20px 60px}.wrap h1{font-size:22px}.wrap h2{font-size:17px;margin-top:28px;border-left:3px solid #2563eb;padding-left:10px}blockquote{background:#eff6ff;border-left:3px solid #bfdbfe;margin:12px 0;padding:8px 12px;color:#1e40af;border-radius:6px}ul{margin:8px 0;padding-left:22px}li{margin:4px 0}strong{color:#111}</style></head><body><div class="wrap" id="c">${body}</div></body></html>`;
}

// ── D. 持续威胁（跨天去重核心）：窗口内出现于 ≥3 个不同采集日的 CVE ──
export function computePersistent(days) {
  const persistent = new Map();
  for (const d of days) {
    for (const t of d.raw.topics || []) {
      if (t.type !== 'nvd' && t.type !== 'github-advisory') continue;
      for (const it of t.items || []) {
        const key = it.id || it.title;
        if (!key) continue;
        const rec =
          persistent.get(key) ||
          { id: it.id, title: it.id || it.title, danger: it.danger, kev: it.kev, description: it.description, url: it.url, days: new Set() };
        rec.days.add(d.date);
        persistent.set(key, rec);
      }
    }
  }
  return [...persistent.values()]
    .filter((r) => r.days.size >= 3)
    .sort((a, b) => b.days.size - a.days.size || dangerRankOf(a) - dangerRankOf(b))
    .slice(0, 12);
}

async function main() {
  const cfg = await readConfig();
  const outBase = process.env.DAILY_BRIEF_OUTPUT_DIR || (cfg.settings && cfg.settings.outputDir) || 'data/daily-brief';
  const briefDir = resolve(projectRoot, outBase);
  const weeklyDir = resolve(briefDir, 'weekly');
  const today = localDate();
  const week = isoWeek(today);
  const weekId = `${week.year}-W${String(week.week).padStart(2, '0')}`;
  const outMd = resolve(weeklyDir, `${weekId}.md`);
  try {
    await access(outMd);
    if (!FORCE) {
      console.log(`[weekly] 本周(${weekId})已生成，跳过。路径: ${outMd}`);
      return 0;
    }
  } catch {
    /* 不存在 */
  }

  const days = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const d = new Date(`${today}T00:00:00`);
    d.setDate(d.getDate() - i);
    const date = localDate(d);
    const s = await readStructured(briefDir, date);
    if (!s) continue;
    days.push({ date, summary: s.dangerSummary || { 严重: 0, 高危: 0, 中危: 0, 低危: 0 }, raw: s });
  }
  if (!days.length) {
    console.log('[weekly] 窗口内没有可用的每日结构化数据（先跑过 daily:brief 才有）。');
    return 0;
  }

  const byLevel = { 严重: 0, 高危: 0, 中危: 0, 低危: 0 };
  const topMap = new Map();
  const watchedItems = [];
  const sourceHealth = {};
  const prefs = (cfg.preferences || {}).steam || {};
  let health = {};
  try {
    health = JSON.parse(await readFile(resolve(briefDir, 'source-health.json'), 'utf8'));
  } catch {
    /* 无则忽略 */
  }
  // 本周涌现（Newly Noticed）：窗口内 Steam 偏好新游/特惠 的 tier2(关注)/tier3(可暂缓) 项，
  // 按 appId 去重，并以“出现天数”作为涨势/持续性代理信号（无登录态拿不到真实玩家峰值）。
  const noticed = new Map();
  for (const d of days) {
    for (const k of DANGER_ORDER) byLevel[k] += d.summary[k] || 0;
    for (const t of d.raw.topics || []) {
      if (t.type === 'nvd' || t.type === 'github-advisory') {
        for (const it of t.items || []) {
          if (it.danger === '严重' || it.danger === '高危') {
            if (!topMap.has(it.id)) topMap.set(it.id, it);
          }
        }
      }
      if (t.type === 'steam-discover') {
        for (const it of t.items || []) {
          const c = classify(t, it, prefs);
          if (c.tier === 'tier1') continue; // 当日“立即看”已在每日简报；周报聚焦本周涌现
          const key = it.appId || it.id || it.name;
          if (!key) continue;
          const rec = noticed.get(key) || { title: it.name || it.title, genres: it.genres || [], discount: it.discount || 0, kind: it.kind, url: it.url, days: new Set(), score: c.score || 0, tier: c.tier };
          rec.days.add(d.date);
          rec.score = Math.max(rec.score, c.score || 0);
          if (c.tier === 'tier2') rec.tier = 'tier2';
          noticed.set(key, rec);
        }
      }
      if (typeof t.source === 'string') {
        let st = t.source === 'ok' ? '正常' : t.source;
        if (health[t.id] && health[t.id].fails) st += `（连续失败 ${health[t.id].fails} 次）`;
        sourceHealth[t.id] = st;
      }
    }
    const pers = d.raw.personalization || {};
    for (const it of pers.watchedItems || []) watchedItems.push(it);
  }
  const newlyNoticed = [...noticed.values()]
    .filter((r) => r.tier === 'tier2' || r.days.size >= 2) // 关注项，或持续多日出现的可暂缓项
    .sort((a, b) => b.days.size - a.days.size || b.score - a.score)
    .slice(0, 15);
  const topThreats = [...topMap.values()].sort((a, b) => dangerRankOf(a) - dangerRankOf(b) || new Date(b.published || 0) - new Date(a.published || 0)).slice(0, 12);
  const highAbove = byLevel['严重'] + byLevel['高危'];
  // D. 持续威胁：出现于 ≥3 个不同采集日的 CVE（跨天去重后的“持续存在”信号）
  const persistentThreats = computePersistent(days);

  const alerts = await readAlerts(briefDir);
  const winStart = new Date(`${days[0].date}T00:00:00`).getTime();
  const winEnd = new Date(`${days[days.length - 1].date}T23:59:59`).getTime();
  const alertsInWindow = alerts.filter((a) => {
    const ts = a.ts ? new Date(a.ts).getTime() : NaN;
    return !Number.isNaN(ts) && ts >= winStart && ts <= winEnd;
  });

  const agg = { byLevel, topThreats, watchedItems, sourceHealth, highAbove, newlyNoticed, persistentThreats };
  const { md, trend } = renderWeekly(weekId, days, agg, alertsInWindow);
  await mkdir(weeklyDir, { recursive: true });
  await writeFile(outMd, md, 'utf8');
  await writeFile(resolve(weeklyDir, `${weekId}.svg`), trend.replace(/<svg[^>]*>/, '<svg xmlns="http://www.w3.org/2000/svg"'), 'utf8');
  await writeFile(resolve(weeklyDir, `${weekId}.html`), renderWeeklyHtml(weekId, md, trend), 'utf8');
  console.log(`[weekly] 已生成 ${outMd}（覆盖 ${days.length} 天，高危以上 ${highAbove} 条，Top 威胁 ${topThreats.length}，快报 ${alertsInWindow.length}）`);
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main()
    .then((c) => process.exit(c ?? 0))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}

export { main, renderWeekly, renderWeeklyHtml, readConfig, readStructured };
