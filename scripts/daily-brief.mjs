#!/usr/bin/env node
/**
 * scripts/daily-brief.mjs — 自包含每日情报收集（Clowder 项目原生，无需 WorkBuddy）。
 *
 * 数据源（全部 keyless 免费，纯 fetch）：
 *   - NVD CVE API 2.0       → AI 安全漏洞（结构化主源，type=nvd）
 *   - GitHub Advisory       → AI 相关包生态安全公告（type=github-advisory）
 *   - RSS                   → AI 安全新闻（type=rss，纯 Node 自洽，不依赖 WebSearch）
 *   - Steam GetNewsForApp   → 关注游戏更新 / 补丁（type=steam）
 *   - Steam featuredcategories + appdetails → 偏好类型新游 / 特惠（type=steam-discover）
 *   - WebSearch             → 仅 WorkBuddy agent 路径（type=websearch，CLI 跳过）
 *
 * ★ 配置驱动：采集什么 + 个性化偏好完全由 scripts/daily-brief.config.json 决定。
 *   增删主题 / 关键词 / 游戏 / 偏好，只改 JSON，不动本脚本。
 *
 * v2 富化与个性化：
 *   - 危险评级：CVSS severity + KEV 映射为中文危险等级（严重/高危/中危/低危）。
 *   - 术语速查：读取 refs/ai-security-glossary.md，仅展开当日情报中实际出现过的术语。
 *   - 个性化层：steam 命中 watchedGames → 关注游戏更新高亮；steam-discover 命中
 *     favoriteGenres → 偏好类型推荐。digest 新增『特别关注（基于你的偏好）』段。
 *
 * 关键边界：
 *   - 幂等：data/daily-brief/{YYYY-MM-DD}.md 已存在则跳过（除非 --force）。
 *   - 单源失败不致命：跳过该源并在 digest 的『采集说明』注明，不中断整体。
 *
 * 用法：
 *   node scripts/daily-brief.mjs                              # 采集今天（幂等）
 *   node scripts/daily-brief.mjs --force                      # 强制重采今天
 *   node scripts/daily-brief.mjs --date=2026-11-01 --force    # 回填某天
 *   node scripts/daily-brief.mjs --topic=ai-cve               # 只跑某个主题
 *   node scripts/daily-brief.mjs --config=./other.config.json # 用别的配置
 *
 * 兼容环境变量（优先级高于 config，便于一次性 CLI 覆写）：
 *   DAILY_BRIEF_AI_KEYWORDS    逗号分隔的 NVD 关键词
 *   DAILY_BRIEF_STEAM_APPIDS   逗号分隔的 Steam appid
 *   NVD_API_KEY                可选，免费申请可把限流从 5 提到 50 次 / 30s
 *   GITHUB_TOKEN               可选，把 GitHub Advisory 限流从 60 提到 5000 次 / 小时
 *   DAILY_BRIEF_QUIET=1        静默模式（仅打印一行），适合接入 pnpm start
 */

import { writeFile, mkdir, access, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const DEFAULT_CONFIG = resolve(__dirname, 'daily-brief.config.json');
const GLOSSARY_FILE = resolve(projectRoot, 'cat-cafe-skills/daily-info-collector/refs/ai-security-glossary.md');
const GLOSSARY_JSON = resolve(projectRoot, 'cat-cafe-skills/daily-info-collector/refs/glossary.json');

// ── 参数解析 ──
let FORCE = false;
let OVERRIDE_DATE = null;
let CONFIG_PATH = DEFAULT_CONFIG;
let TOPIC_FILTER = null;
for (const a of process.argv.slice(2)) {
  if (a === '--force') FORCE = true;
  else if (a.startsWith('--date=')) OVERRIDE_DATE = a.slice('--date='.length);
  else if (a.startsWith('--config=')) CONFIG_PATH = resolve(a.slice('--config='.length));
  else if (a.startsWith('--topic=')) TOPIC_FILTER = a.slice('--topic='.length);
}
function log(...args) {
  if (process.env.DAILY_BRIEF_QUIET !== '1') console.log(...args);
}

// ── --help ──
if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  console.log('用法：node scripts/daily-brief.mjs [--force] [--date=YYYY-MM-DD] [--topic=<id>] [--config=<path>] [--help]');
  console.log('完整命令速查请运行：pnpm daily:help');
  process.exit(0);
}

// ── 配置加载 ──
const FALLBACK_CONFIG = {
  version: 1,
  settings: { outputDir: 'data/daily-brief', windowDays: 1, fetchTimeoutMs: 10000, steamNewsCount: 6, scheduleHint: '09:00', glossary: true, enrichDanger: true },
  preferences: {
    steam: { watchedGames: [{ appId: 730, name: 'CS2' }], favoriteGenres: ['Action', 'RPG'], alertTriggers: ['update', 'patch', 'discount', 'new-release'] },
    aiSecurity: { minDanger: 'medium', focusEcosystems: ['pip', 'npm'] },
  },
  topics: [
    { id: 'ai-cve', label: 'AI 安全漏洞 (NVD CVE)', type: 'nvd', enabled: true, keywords: ['AI', 'LLM', 'machine learning', 'inference'], severityMin: 'LOW' },
    { id: 'ai-advisory', label: 'AI 相关包安全公告 (GitHub Advisory)', type: 'github-advisory', enabled: true, ecosystems: ['pip', 'npm'], keywords: ['llm', 'ai'], severityMin: 'LOW' },
    { id: 'ai-news-rss', label: 'AI 安全新闻 (RSS)', type: 'rss', enabled: true, feeds: ['https://feeds.feedburner.com/TheHackersNews'], keywords: ['AI', 'LLM', 'machine learning'] },
    { id: 'steam-updates', label: 'Steam 游戏更新 / 补丁', type: 'steam', enabled: true, appIdsFrom: 'preferences.steam.watchedGames', newsCount: 6 },
    { id: 'steam-discover', label: 'Steam 偏好类型新游 / 特惠', type: 'steam-discover', enabled: true, genresFrom: 'preferences.steam.favoriteGenres', includeNewRelease: true, includeSpecials: true },
  ],
};
function resolvePath(obj, path) {
  if (!path) return undefined;
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
async function loadConfig() {
  try {
    const raw = await readFile(CONFIG_PATH, 'utf8');
    const cfg = JSON.parse(raw);
    return {
      settings: { ...FALLBACK_CONFIG.settings, ...(cfg.settings || {}) },
      preferences: { ...FALLBACK_CONFIG.preferences, ...(cfg.preferences || {}) },
      topics: Array.isArray(cfg.topics) && cfg.topics.length ? cfg.topics : FALLBACK_CONFIG.topics,
    };
  } catch (e) {
    log(`[daily-brief] 配置读取失败(${e.message})，使用内置默认值。`);
    return FALLBACK_CONFIG;
  }
}

// ── 日期工具 ──
function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
const DATE = OVERRIDE_DATE || localDate();
function windowRange(dateStr, windowDays) {
  const end = new Date(`${dateStr}T23:59:59.999`);
  const start = new Date(end);
  start.setDate(start.getDate() - Math.max(0, (windowDays || 1) - 1));
  start.setHours(0, 0, 0, 0);
  return { start, end };
}

// ── fetch 兜底（超时）──
function makeRequester(timeoutMs) {
  async function raw(url, headers, asText) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const h = { ...headers };
      if (process.env.NVD_API_KEY) h.apiKey = process.env.NVD_API_KEY;
      if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      h['User-Agent'] = 'clowder-daily-brief';
      const res = await fetch(url, { headers: h, signal: ctrl.signal });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return asText ? await res.text() : await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    json: (url, headers = {}) => raw(url, { Accept: 'application/json', ...headers }, false),
    text: (url, headers = {}) => raw(url, { Accept: 'application/xml, text/xml, application/rss+xml, */*', ...headers }, true),
  };
}

// ── 术语速查（按需展开）──
async function loadGlossary() {
  // 1) JSON 知识库（可编辑，交互板可增删）—— 主源
  try {
    const json = JSON.parse(await readFile(GLOSSARY_JSON, 'utf8'));
    const terms = Array.isArray(json.terms) ? json.terms : [];
    const map = {};
    for (const t of terms) if (t.term) map[t.term] = t.definition || '';
    return { map, terms: terms.filter((t) => t.term && t.definition) };
  } catch {
    /* fall through */
  }
  // 2) Markdown 兜底（兼容旧格式）
  try {
    const md = await readFile(GLOSSARY_FILE, 'utf8');
    const map = {};
    const lines = md.split('\n');
    let cur = null;
    for (const line of lines) {
      const m = /^##\s+(.+?)\s*$/.exec(line);
      if (m) {
        cur = m[1].trim();
        map[cur] = '';
      } else if (cur && line.trim()) {
        map[cur] = (map[cur] ? map[cur] + ' ' : '') + line.trim();
      }
    }
    return { map, terms: Object.entries(map).map(([term, definition]) => ({ term, definition })) };
  } catch {
    return null;
  }
}
function glossaryFooter(glossaryMap, corpus) {
  if (!glossaryMap) return '';
  const lines = [];
  for (const [term, exp] of Object.entries(glossaryMap)) {
    const safe = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(safe, 'i').test(corpus)) lines.push(`- **${term}**：${exp}`);
  }
  return lines.join('\n');
}

// ── 危险评级 ──
const DANGER_RANK = { 严重: 0, 高危: 1, 中危: 2, 低危: 3, 未知: 9 };
const SEVERITY_TO_DANGER = { CRITICAL: '严重', HIGH: '高危', MEDIUM: '中危', LOW: '低危' };
function dangerLevel(severity, kev) {
  let level = SEVERITY_TO_DANGER[(severity || '').toUpperCase()] || '未知';
  if (kev && DANGER_RANK[level] > 1) level = '高危'; // KEV：至少高危
  return level;
}
function dangerRankOf(it) {
  return DANGER_RANK[dangerLevel(it.severity, it.kev)] ?? 9;
}

// ── NVD：按关键词 + 时间窗拉 CVE ──
const AI_TERMS = /\b(ai|llm|machine learning|ml|inference|model|neural|gpt|transformer|agent|rag|prompt|deep learning)\b/i;
function isAiRelated(text) {
  return AI_TERMS.test(text || '');
}
async function collectNvd(topic, api, date) {
  const { start, end } = windowRange(date, topic.windowDays ?? 1);
  const keywords = (process.env.DAILY_BRIEF_AI_KEYWORDS || '').split(',').map((s) => s.trim()).filter(Boolean).length
    ? process.env.DAILY_BRIEF_AI_KEYWORDS.split(',').map((s) => s.trim()).filter(Boolean)
    : topic.keywords || [];
  const out = [];
  const seen = new Set();
  for (const kw of keywords) {
    const qs = new URLSearchParams({
      pubStartDate: start.toISOString(),
      pubEndDate: end.toISOString(),
      keywordSearch: kw,
      resultsPerPage: '200',
    });
    const data = await api.json(`https://services.nvd.nist.gov/rest/json/cves/2.0?${qs.toString()}`);
    for (const v of data.vulnerabilities || []) {
      const cve = v.cve || {};
      const m = cve.metrics || {};
      const cvss =
        (m.cvssMetricV31 && m.cvssMetricV31[0] && m.cvssMetricV31[0].cvssData) ||
        (m.cvssMetricV30 && m.cvssMetricV30[0] && m.cvssMetricV30[0].cvssData) ||
        (m.cvssMetricV2 && m.cvssMetricV2[0] && m.cvssMetricV2[0].cvssData) ||
        null;
      const severity = cvss ? cvss.baseSeverity : null;
      const desc = (cve.descriptions || []).find((d) => d.lang === 'en') || (cve.descriptions || [])[0];
      if (!isAiRelated(desc ? desc.value : '')) continue;
      if (seen.has(cve.id)) continue;
      seen.add(cve.id);
      const kev = Array.isArray(cve.tags) && cve.tags.includes('KEV');
      out.push({
        id: cve.id,
        published: cve.published || null,
        severity,
        baseScore: cvss ? cvss.baseScore : null,
        kev,
        description: desc ? desc.value : null,
        url: `https://nvd.nist.gov/vuln/detail/${cve.id}`,
      });
    }
  }
  return out;
}

// ── GitHub Advisory：按生态 + 关键词 + 时间窗 ──
async function collectGithubAdvisory(topic, api, date) {
  const { start } = windowRange(date, topic.windowDays ?? 1);
  const ecosystems = topic.ecosystems && topic.ecosystems.length ? topic.ecosystems : ['pip', 'npm'];
  const keywords = (topic.keywords || []).map((s) => s.toLowerCase());
  const out = [];
  const seen = new Set();
  for (const eco of ecosystems) {
    const qs = new URLSearchParams({
      type: 'reviewed',
      ecosystem: eco,
      published: `>=${start.toISOString().slice(0, 10)}`,
      per_page: '100',
    });
    const data = await api.json(`https://api.github.com/advisories?${qs.toString()}`);
    for (const a of Array.isArray(data) ? data : []) {
      const summary = a.summary || '';
      if (keywords.length && !keywords.some((k) => summary.toLowerCase().includes(k))) continue;
      const id = a.cve_id || a.ghsa_id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const vuln = (a.vulnerabilities && a.vulnerabilities[0]) || null;
      out.push({
        id,
        published: a.published_at || null,
        severity: (a.severity || 'low').toUpperCase(),
        baseScore: null,
        kev: false,
        description: summary,
        package: vuln ? `${vuln.package && vuln.package.name} (${vuln.package && vuln.package.ecosystem})` : null,
        url: a.html_url || `https://github.com/advisories/${a.ghsa_id}`,
      });
    }
  }
  return out;
}

// ── RSS：XML 解析 + 时间窗 + 关键词 ──
function decodeHtml(s) {
  return (s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
function parseRss(xml) {
  const items = [];
  const itemRe = /<item[\s>][\s\S]*?<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml))) {
    const block = m[0];
    const field = (tag) => {
      const mm = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
      return mm ? decodeHtml(mm[1]) : '';
    };
    const title = field('title');
    const link = field('link');
    if (!title && !link) continue;
    items.push({ title, link, pubDate: field('pubDate'), description: field('description') });
  }
  return items;
}
async function collectRss(topic, api, date) {
  const { start, end } = windowRange(date, topic.windowDays ?? 1);
  const feeds = topic.feeds || [];
  const keywords = (topic.keywords || []).map((s) => s.toLowerCase());
  const out = [];
  const seen = new Set();
  for (const feed of feeds) {
    const xml = await api.text(feed);
    for (const it of parseRss(xml)) {
      const ts = it.pubDate ? new Date(it.pubDate).getTime() : NaN;
      if (Number.isNaN(ts) || ts < start.getTime() || ts > end.getTime()) continue;
      const hay = `${it.title} ${it.description}`.toLowerCase();
      if (keywords.length && !keywords.some((k) => hay.includes(k))) continue;
      if (seen.has(it.link)) continue;
      seen.add(it.link);
      out.push({ id: it.link, published: it.pubDate || null, title: it.title, url: it.link, description: it.description });
    }
  }
  return out;
}

// ── Steam：按 appid 拉新闻，过滤时间窗 ──
const PATCH_TERMS = /(update|patch|fix|hotfix|补丁|更新|维护|server|serving|maintenance|release)/i;
function classifySteam(item) {
  const text = `${item.title} ${item.contents || ''}`;
  return PATCH_TERMS.test(text) ? 'patch' : 'other';
}
function resolveAppIds(topic, cfg) {
  let ids = Array.isArray(topic.appIds) ? [...topic.appIds] : [];
  if (topic.appIdsFrom) {
    const arr = resolvePath(cfg, topic.appIdsFrom) || [];
    for (const g of arr) if (g && g.appId != null) ids.push(g.appId);
  }
  return [...new Set(ids)];
}
async function collectSteam(topic, api, date, cfg) {
  const { start, end } = windowRange(date, topic.windowDays ?? 1);
  const appIds = (process.env.DAILY_BRIEF_STEAM_APPIDS || '').split(',').map((s) => s.trim()).filter(Boolean).length
    ? process.env.DAILY_BRIEF_STEAM_APPIDS.split(',').map((s) => s.trim()).filter(Boolean).map(Number)
    : resolveAppIds(topic, cfg);
  const count = topic.newsCount || topic.steamNewsCount || 6;
  const out = [];
  const seen = new Set();
  for (const appid of appIds) {
    const qs = new URLSearchParams({ appid: String(appid), count: String(count), maxlength: '400', format: 'json' });
    const data = await api.json(`https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?${qs.toString()}`);
    for (const n of (data.appnews && data.appnews.newsitems) || []) {
      const item = {
        appid: data.appnews.appid,
        title: n.title,
        url: n.url,
        date: n.date ? new Date(n.date * 1000).toISOString() : null,
        contents: n.contents || '',
      };
      const ts = item.date ? new Date(item.date).getTime() : null;
      if (ts == null || ts < start.getTime() || ts > end.getTime()) continue;
      const key = `${item.appid}:${item.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...item, type: classifySteam(item) });
    }
  }
  return out;
}

// ── Steam 发现：按偏好类型找新游 / 特惠 ──
function resolveGenres(topic, cfg) {
  if (Array.isArray(topic.genres) && topic.genres.length) return topic.genres;
  if (topic.genresFrom) return resolvePath(cfg, topic.genresFrom) || [];
  return [];
}
async function collectSteamDiscover(topic, api, date, cfg) {
  const genres = resolveGenres(topic, cfg).map((s) => s.toLowerCase());
  if (!genres.length) return [];
  const fc = await api.json('https://store.steampowered.com/api/featuredcategories');
  const cands = [];
  const seenId = new Set();
  const take = (arr, kind) => {
    for (const it of (arr || []).slice(0, 40)) {
      if (it.id && !seenId.has(it.id)) {
        seenId.add(it.id);
        cands.push({ id: it.id, name: it.name, kind, discount: it.discount_percent || 0 });
      }
    }
  };
  if (topic.includeNewRelease !== false) take(fc.new_releases && fc.new_releases.items, 'new-release');
  if (topic.includeSpecials !== false) take(fc.specials && fc.specials.items, 'discount');
  if (!cands.length) return [];
  const ids = cands.map((c) => c.id).slice(0, 30); // 限制拉取数量，避免过多请求
  // 逐 appid 拉取详情：当前网络下 Steam 商店接口拒绝多 id 合并请求（≥2 即 400），
  // 单 id 请求稳定 200，故改为逐 id 并发拉取（带并发上限，单条失败不致命）。
  const det = {};
  const CONC = 8;
  for (let i = 0; i < ids.length; i += CONC) {
    const batch = ids.slice(i, i + CONC);
    const results = await Promise.all(
      batch.map((id) =>
        api.json(`https://store.steampowered.com/api/appdetails?appids=${id}&cc=us&l=english`)
          .then((d) => [id, d])
          .catch(() => [id, null])
      )
    );
    for (const [id, d] of results) if (d) det[id] = d;
  }
  const gset = new Set(genres);
  const out = [];
  for (const c of cands) {
    const e = det[c.id] && det[c.id][c.id] && det[c.id][c.id].success ? det[c.id][c.id].data : null;
    if (!e) continue;
    const eg = (e.genres || []).map((x) => x.description.toLowerCase());
    if (!eg.some((g) => gset.has(g))) continue;
    // B. 数据增肥：在没 Steam 登录态（拿不到愿望单/玩家峰值）的前提下，
    //    从 appdetails 抽取最接近“相似度 + 质量”的代理信号：用户分类(categories)、
    //    评测数(recommendations.total)、媒体评分(metacritic)、简介、开发商。
    const cats = (e.categories || []).map((x) => x.description);
    out.push({
      appId: c.id,
      name: e.name,
      genres: (e.genres || []).map((x) => x.description),
      releaseDate: (e.release_date && e.release_date.date) || null,
      discount: c.discount,
      url: `https://store.steampowered.com/app/${c.id}`,
      kind: c.kind,
      categories: cats,
      reviews: e.recommendations && typeof e.recommendations.total === 'number' ? e.recommendations.total : null,
      metacritic: e.metacritic && typeof e.metacritic.score === 'number' ? e.metacritic.score : null,
      shortDescription: (e.short_description || '').slice(0, 200) || null,
      developers: (e.developers || []).slice(0, 2),
    });
  }
  return out;
}

// ── 个性化层 ──
function personalize(cfg, results) {
  const prefs = cfg.preferences || {};
  const steam = prefs.steam || {};
  const watched = new Map((steam.watchedGames || []).map((g) => [g.appId, g.name]));
  const watchedItems = [];
  const genreItems = [];
  for (const topic of cfg.topics) {
    const items = results[topic.id] || [];
    if (topic.type === 'steam') {
      for (const it of items) {
        if (watched.has(it.appid)) watchedItems.push({ ...it, gameName: watched.get(it.appid) });
      }
    } else if (topic.type === 'steam-discover') {
      for (const it of items) genreItems.push(it);
    }
  }
  return { watchedItems, genreItems };
}

// ── 渲染 ──

// ── 术语知识库 → HTML 名片卡（类似飞书下划线词）──
function escapeHtml(s) {
  return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function inlineMd(s) {
  return s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}
function mdToHtml(md) {
  const lines = (md || '').split('\n');
  let html = '';
  let listOpen = false;
  const closeList = () => {
    if (listOpen) {
      html += '</ul>\n';
      listOpen = false;
    }
  };
  for (const raw of lines) {
    if (/^\s*$/.test(raw)) {
      closeList();
      continue;
    }
    let m;
    if ((m = raw.match(/^(#{1,3})\s+(.*)$/))) {
      closeList();
      const lvl = m[1].length;
      html += `<h${lvl}>${inlineMd(escapeHtml(m[2]))}</h${lvl}>\n`;
    } else if ((m = raw.match(/^>\s?(.*)$/))) {
      closeList();
      html += `<blockquote>${inlineMd(escapeHtml(m[1]))}</blockquote>\n`;
    } else if ((m = raw.match(/^[-*]\s+(.*)$/))) {
      if (!listOpen) {
        html += '<ul>\n';
        listOpen = true;
      }
      html += `<li>${inlineMd(escapeHtml(m[1]))}</li>\n`;
    } else {
      closeList();
      html += `<p>${inlineMd(escapeHtml(raw))}</p>\n`;
    }
  }
  closeList();
  return html;
}

const HTML_DIGEST_HEAD = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>每日情报 __DATE__ · 术语名片卡</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--ink:#1f2329;--muted:#6b7280;--line:#e5e7eb;--accent:#2563eb;}
*{box-sizing:border-box;}
body{margin:0;font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;color:var(--ink);background:var(--bg);}
.bar{padding:12px 20px;background:var(--card);border-bottom:1px solid var(--line);color:var(--muted);font-size:13px;position:sticky;top:0;z-index:5;}
.digest{max-width:900px;margin:20px auto;padding:0 20px 60px;}
.digest h1{font-size:22px;} .digest h2{font-size:17px;margin-top:28px;border-left:3px solid var(--accent);padding-left:10px;} .digest h3{font-size:15px;color:#3730a3;}
.digest blockquote{background:#eff6ff;border-left:3px solid #bfdbfe;margin:12px 0;padding:8px 12px;color:#1e40af;border-radius:6px;}
.digest ul{margin:8px 0;padding-left:22px;} .digest li{margin:4px 0;}
.digest p{margin:8px 0;} .digest code{background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:12px;}
.digest strong{color:#111;}
.term{border-bottom:1px dashed var(--accent);color:var(--accent);cursor:help;font-weight:600;}
.term:hover{background:#eff6ff;}
.card-pop{position:fixed;z-index:50;max-width:340px;background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.25);font-size:13px;line-height:1.6;}
.card-pop .pterm{font-weight:700;font-size:14px;color:#fff;margin-bottom:4px;}
.card-pop .pcat{display:inline-block;font-size:11px;color:#93c5fd;background:rgba(147,197,253,.15);padding:1px 7px;border-radius:999px;margin-bottom:6px;}
.card-pop .pdef{color:#cbd5e1;}
</style>
</head>
<body>
<div class="bar">每日情报 __DATE__ · 术语名片卡：点击或悬停文中<span style="border-bottom:1px dashed var(--accent);color:var(--accent)">下划线词</span>查看解释（类似飞书术语名片）</div>
<div class="digest" id="digest">__BODY__</div>
__SCRIPT__
</body>
</html>`;

const CLIENT_JS = `(function(){
  if(!window.KB||!KB.length) return;
  var RE=new RegExp('('+KB_REGEX+')','gi');
  function escapeHtml(s){return (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
  function highlight(root){
    var walker=document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode:function(n){ return (n.parentElement&&n.parentElement.closest('.term'))?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT; }
    });
    var nodes=[]; while(walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function(node){
      var text=node.nodeValue; if(!RE.test(text)) return; RE.lastIndex=0;
      var frag=document.createDocumentFragment(); var last=0; var m;
      while((m=RE.exec(text))){
        var matched=m[0];
        if(m.index>last) frag.appendChild(document.createTextNode(text.slice(last,m.index)));
        var key=matched.toLowerCase(); var info=KB_DEFMAP[key]||{};
        var span=document.createElement('span'); span.className='term';
        span.textContent=matched; span.dataset.def=info.def||''; span.dataset.cat=info.cat||'';
        frag.appendChild(span); last=m.index+matched.length;
        if(m.index===RE.lastIndex) RE.lastIndex++;
      }
      if(last<text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag,node);
    });
  }
  highlight(document.getElementById('digest'));
  var activeCard=null, pinned=false;
  function hideCard(){ if(activeCard){ activeCard.remove(); activeCard=null; } }
  function showCard(span){
    hideCard();
    var card=document.createElement('div'); card.className='card-pop';
    var cat=span.dataset.cat?('<div class="pcat">'+escapeHtml(span.dataset.cat)+'</div>'):'';
    card.innerHTML='<div class="pterm">'+escapeHtml(span.textContent)+'</div>'+cat+'<div class="pdef">'+escapeHtml(span.dataset.def||'（暂无解释）')+'</div>';
    document.body.appendChild(card);
    var r=span.getBoundingClientRect();
    var left=Math.min(r.left, window.innerWidth-card.offsetWidth-12);
    if(left<8) left=8;
    card.style.left=left+'px'; card.style.top=(r.bottom+8)+'px';
    activeCard=card;
  }
  document.addEventListener('click', function(e){
    var t=e.target.closest('.term');
    if(t){ e.stopPropagation(); if(pinned&&activeCard&&activeCard._term===t){ pinned=false; hideCard(); } else { pinned=true; showCard(t); if(activeCard) activeCard._term=t; } }
    else { pinned=false; hideCard(); }
  });
  document.addEventListener('mouseover', function(e){ var t=e.target.closest('.term'); if(t&&!pinned) showCard(t); });
  document.addEventListener('mouseout', function(e){ var t=e.target.closest('.term'); if(t&&!pinned) hideCard(); });
  document.addEventListener('keydown', function(e){ if(e.key==='Escape'){ pinned=false; hideCard(); } });
})();`;

// 服务端构造正则与定义映射（避免客户端模板转义把反斜杠弄坏）
function buildRegexSource(terms) {
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return terms
    .map((t) => {
      const subs = [t.term, ...(t.aliases || [])].filter(Boolean).map(escRe);
      return subs
        .map((s) => {
          const ascii = /^[\x00-\x7F]+$/.test(s) && s.length >= 3;
          return ascii ? `(?<![A-Za-z0-9])${s}(?![A-Za-z0-9])` : s;
        })
        .join('|');
    })
    .join('|');
}
function buildDefMap(terms) {
  const m = {};
  for (const t of terms) {
    for (const f of [t.term, ...(t.aliases || [])]) {
      if (f) m[String(f).toLowerCase()] = { def: t.definition || '', cat: t.category || '' };
    }
  }
  return m;
}

function renderDigestHtml(date, cfg, results, sources, glossary) {
  if (!glossary || !glossary.terms || !glossary.terms.length) return null;
  const md = renderDigest(date, cfg, results, sources, glossary);
  const body = mdToHtml(md);
  const kb = glossary.terms.map((t) => ({
    term: t.term,
    definition: t.definition || '',
    category: t.category || '',
    aliases: Array.isArray(t.aliases) ? t.aliases : [],
  }));
  const kbJson = JSON.stringify(kb).replace(/</g, '\\u003c');
  const regexSrc = buildRegexSource(kb);
  const defMap = buildDefMap(kb);
  const script =
    '<script>\n' +
    'var KB=' + kbJson + ';\n' +
    'var KB_REGEX=' + JSON.stringify(regexSrc).replace(/</g, '\\u003c') + ';\n' +
    'var KB_DEFMAP=' + JSON.stringify(defMap).replace(/</g, '\\u003c') + ';\n' +
    CLIENT_JS +
    '\n</script>';
  return HTML_DIGEST_HEAD.replace('__DATE__', date).replace('__BODY__', body).replace('__SCRIPT__', script);
}

function dangerTag(it) {
  const lvl = dangerLevel(it.severity, it.kev);
  return `${lvl}${it.baseScore != null ? ' ' + it.baseScore : ''}${it.kev ? ' · 已被利用' : ''}`;
}
function byDanger(a, b) {
  return dangerRankOf(a) - dangerRankOf(b) || new Date(b.published || 0) - new Date(a.published || 0);
}
function renderVulnItem(it) {
  const pkg = it.package ? ` · ${it.package}` : '';
  const desc = (it.description || '').slice(0, 240);
  return `- **[${dangerTag(it)}] ${it.id}**${pkg}：${desc}\n  来源：${it.url || 'NVD'}`;
}
function renderTopicSection(topic, items) {
  const lines = [];
  lines.push(`\n## ${topic.label}\n`);
  if (topic.type === 'nvd' || topic.type === 'github-advisory') {
    if (!items.length) lines.push(`- 当日无新增高信号条目。\n`);
    else for (const it of items.sort(byDanger)) lines.push(renderVulnItem(it));
  } else if (topic.type === 'steam') {
    const patch = items.filter((s) => s.type === 'patch');
    const other = items.filter((s) => s.type === 'other');
    if (!patch.length && !other.length) lines.push(`- 当日关注清单无新增更新公告。\n`);
    else {
      for (const s of patch) lines.push(`- **[补丁] <app ${s.appid}>**：${s.title}\n  来源：Steam 新闻 ${s.url}`);
      if (other.length) lines.push(`\n（另有 ${other.length} 条当日非补丁类新闻未列入正文。）`);
    }
  } else if (topic.type === 'rss') {
    if (!items.length) lines.push(`- 当日命中关键词的 AI 安全新闻为空。\n`);
    else
      for (const it of items.sort((a, b) => new Date(b.published || 0) - new Date(a.published || 0)))
        lines.push(`- **${it.title}**\n  ${it.description.slice(0, 160)}\n  来源：${it.url}`);
  } else if (topic.type === 'steam-discover') {
    if (!items.length) lines.push(`- 当日偏好类型（${resolveGenres(topic, {}).join(' / ') || '未配置'}）无新游 / 特惠命中。\n`);
    else
      for (const it of items)
        lines.push(`- **[${it.kind === 'discount' ? `特惠 -${it.discount}%` : '新发售'}] ${it.name}**（${(it.genres || []).join(', ')}）\n  来源：${it.url}`);
  } else {
    lines.push(`- 本主题(type=${topic.type}) 在 CLI 路径下不采集（${topic.note || '需专用工具'}）。\n`);
  }
  return lines.join('\n');
}
function renderPersonalization(pers) {
  const lines = [];
  lines.push(`\n## 特别关注（基于你的偏好）\n`);
  if (!pers.watchedItems.length && !pers.genreItems.length) {
    lines.push(`- 当日无命中你偏好的内容。\n`);
    return lines.join('\n');
  }
  if (pers.watchedItems.length) {
    lines.push(`### 关注游戏更新\n`);
    for (const it of pers.watchedItems)
      lines.push(`- **${it.gameName || `app ${it.appid}`}**：${it.title}\n  ${it.url}`);
  }
  if (pers.genreItems.length) {
    lines.push(`\n### 偏好类型推荐（${pers.genreItems.length} 款）\n`);
    for (const it of pers.genreItems)
      lines.push(`- **${it.name}**（${(it.genres || []).join(', ')}）· ${it.kind === 'discount' ? `特惠 -${it.discount}%` : '新发售'}\n  ${it.url}`);
  }
  return lines.join('\n');
}
function renderDigest(date, cfg, results, sources, glossary) {
  const lines = [];
  lines.push(`# 每日情报 ${date}\n`);
  lines.push(
    `> 生成方式：scripts/daily-brief.mjs（Clowder 项目原生，纯 fetch，配置驱动）。运行：\`pnpm daily:brief\` 或随 \`pnpm start\` 启动即跑。\n`,
  );
  for (const topic of cfg.topics) {
    if (TOPIC_FILTER && topic.id !== TOPIC_FILTER) continue;
    if (!topic.enabled) {
      lines.push(`\n## ${topic.label}\n`);
      lines.push(`- 已禁用（enabled=false），跳过采集。\n`);
      continue;
    }
    lines.push(renderTopicSection(topic, results[topic.id] || []));
  }

  const pers = personalize(cfg, results);
  if (!TOPIC_FILTER || TOPIC_FILTER === 'steam-updates' || TOPIC_FILTER === 'steam-discover') {
    lines.push(renderPersonalization(pers));
  }

  lines.push(`\n## 采集说明\n`);
  lines.push(
    `- 数据源：NVD CVE API 2.0（keyless）+ GitHub Advisory（keyless）+ RSS（keyless）+ Steam GetNewsForApp / featuredcategories（keyless）。WebSearch 类主题仅 WorkBuddy 路径生效。`,
  );
  for (const topic of cfg.topics) {
    if (TOPIC_FILTER && topic.id !== TOPIC_FILTER) continue;
    const st = sources[topic.id];
    if (st === undefined) continue;
    const count = (results[topic.id] || []).length;
    lines.push(`- ${topic.label}：${st === 'ok' ? `命中 ${count} 条` : st}。`);
  }
  lines.push(
    `- 配置：scripts/daily-brief.config.json（交互板 \`pnpm daily:board\` 可在线编辑；偏好在 preferences 块）。`,
  );
  lines.push(
    `- 状态：本文件即幂等标记；再次触发（pnpm start 或 pnpm daily:brief）若已存在则跳过，当天不重复采集。`,
  );

  if (cfg.settings.glossary !== false && glossary) {
    const corpus = Object.values(results)
      .flat()
      .map((it) => `${(it.description || '')} ${(it.title || '')}`)
      .join(' ');
    const gf = glossaryFooter(glossary ? glossary.map : null, corpus);
    if (gf) lines.push(`\n## 术语速查\n${gf}`);
  }
  return lines.join('\n');
}

// ── 结构化 JSON 侧车（供周报 / 快报差量复用，避免脆弱的 markdown 解析）──
function buildStructured(date, cfg, results, sources, pers) {
  const topics = [];
  const dangerSummary = { 严重: 0, 高危: 0, 中危: 0, 低危: 0, 未知: 0 };
  for (const topic of cfg.topics) {
    if (TOPIC_FILTER && topic.id !== TOPIC_FILTER) continue;
    if (!topic.enabled) {
      topics.push({ id: topic.id, label: topic.label, type: topic.type, enabled: false, source: 'disabled', items: [] });
      continue;
    }
    const items = (results[topic.id] || []).map((it) => {
      const base = { source: topic.id, type: topic.type };
      if (topic.type === 'nvd' || topic.type === 'github-advisory') {
        const danger = dangerLevel(it.severity, it.kev);
        dangerSummary[danger] = (dangerSummary[danger] || 0) + 1;
        return { ...base, id: it.id, danger, severity: it.severity, kev: !!it.kev, published: it.published, title: it.id, description: it.description, url: it.url, package: it.package || null };
      }
      if (topic.type === 'rss') {
        return { ...base, id: it.id, danger: null, published: it.published, title: it.title, description: it.description, url: it.url };
      }
      if (topic.type === 'steam') {
        return { ...base, appid: it.appid, danger: null, published: it.date, title: it.title, url: it.url, steamType: it.type, gameName: it.gameName || null };
      }
      if (topic.type === 'steam-discover') {
        return { ...base, appId: it.appId, danger: null, title: it.name, genres: it.genres, url: it.url, kind: it.kind, discount: it.discount, categories: it.categories || null, reviews: it.reviews == null ? null : it.reviews, metacritic: it.metacritic == null ? null : it.metacritic, shortDescription: it.shortDescription || null, developers: it.developers || null };
      }
      return { ...base, id: it.id || null, title: it.title || null, url: it.url || null };
    });
    topics.push({ id: topic.id, label: topic.label, type: topic.type, enabled: true, source: sources[topic.id] || 'unknown', items });
  }
  return {
    date,
    generatedAt: new Date().toISOString(),
    topics,
    personalization: {
      watchedItems: (pers.watchedItems || []).map((it) => ({ appid: it.appid, gameName: it.gameName, title: it.title, url: it.url })),
      genreItems: (pers.genreItems || []).map((it) => ({ name: it.name, url: it.url, kind: it.kind, discount: it.discount })),
    },
    dangerSummary,
  };
}

// ── 源健康状态机（C：数据源健康可视化 + 失联告警）──
// 记录每个源连续失败天数；跨阈值（默认 3 次）写入“源失联”告警到 alerts.json，
// 并维护 source-health.json 供仪表板「📡 数据源健康」卡片读取。同一天重复采集不重复计数。
async function appendSourceAlerts(alerts, briefDir) {
  const path = resolve(briefDir, 'alerts.json');
  let arr = [];
  try {
    const j = JSON.parse(await readFile(path, 'utf8'));
    arr = Array.isArray(j) ? j : j.alerts || [];
  } catch {
    /* 无则新建 */
  }
  const stamp = new Date().toISOString();
  for (const a of alerts) {
    arr.unshift({
      source: 'SOURCE-HEALTH',
      id: `src:${a.id}`,
      title: `数据源「${a.id}」已连续 ${a.fails} 次采集失败`,
      detail: a.status,
      danger: '低',
      date: DATE,
      generatedAt: stamp,
    });
  }
  arr = arr.slice(0, 200);
  await writeFile(path, JSON.stringify(arr, null, 2) + '\n', 'utf8');
}

async function updateSourceHealth(sources, briefDir, cfg) {
  const path = resolve(briefDir, 'source-health.json');
  let health = {};
  try {
    health = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    /* 首次 */
  }
  const threshold = (cfg.alert && cfg.alert.sourceFailThreshold) || 3;
  const newAlerts = [];
  for (const [id, status] of Object.entries(sources)) {
    const ok = status === 'ok';
    const prev = health[id] || { fails: 0, lastDate: null, firstFail: null, lastAlertDate: null };
    const sameDay = prev.lastDate === DATE;
    if (ok) {
      // 恢复：无论是否同一天都立即清零（同一天先失败后恢复也应重置）
      prev.fails = 0;
      prev.firstFail = null;
    } else if (!sameDay) {
      // 失败且跨天：累加连续失败天数（同一天重复采集不重复计数）
      if (!prev.firstFail) prev.firstFail = DATE;
      prev.fails += 1;
    }
    prev.lastDate = DATE;
    prev.status = status;
    health[id] = prev;
    if (!ok && prev.fails >= threshold && prev.lastAlertDate !== DATE) {
      newAlerts.push({ id, status, fails: prev.fails, since: prev.firstFail });
      prev.lastAlertDate = DATE;
    }
  }
  await mkdir(briefDir, { recursive: true });
  await writeFile(path, JSON.stringify(health, null, 2) + '\n', 'utf8');
  if (newAlerts.length) await appendSourceAlerts(newAlerts, briefDir);
  return health;
}

// ── 主流程 ──
async function main() {
  const cfg = await loadConfig();
  const BRIEF_DIR = resolve(projectRoot, cfg.settings.outputDir || 'data/daily-brief');
  const api = makeRequester(cfg.settings.fetchTimeoutMs || 10000);
  const outFile = resolve(BRIEF_DIR, `${DATE}.md`);
  try {
    await access(outFile);
    if (!FORCE) {
      log(`[daily-brief] 今日(${DATE})已采集，跳过。路径: ${outFile}`);
      return 0;
    }
  } catch {
    /* 不存在，继续 */
  }

  const activeTopics = cfg.topics.filter((t) => t.enabled && (!TOPIC_FILTER || t.id === TOPIC_FILTER));
  if (!activeTopics.length) {
    log(`[daily-brief] 没有命中的启用主题（topic 过滤=${TOPIC_FILTER || '无'}）。`);
    return 0;
  }
  log(`[daily-brief] 开始采集 ${DATE}（主题：${activeTopics.map((t) => t.id).join(', ')}）…`);

  const results = {};
  const sources = {};
  for (const topic of activeTopics) {
    try {
      if (topic.type === 'nvd') results[topic.id] = await collectNvd(topic, api, DATE);
      else if (topic.type === 'github-advisory') results[topic.id] = await collectGithubAdvisory(topic, api, DATE);
      else if (topic.type === 'rss') results[topic.id] = await collectRss(topic, api, DATE);
      else if (topic.type === 'steam') results[topic.id] = await collectSteam(topic, api, DATE, cfg);
      else if (topic.type === 'steam-discover') results[topic.id] = await collectSteamDiscover(topic, api, DATE, cfg);
      else results[topic.id] = []; // websearch 等 CLI 不支持的类型
      sources[topic.id] = 'ok';
    } catch (e) {
      results[topic.id] = [];
      sources[topic.id] = `失败: ${e.message}`;
    }
  }

  const glossary = cfg.settings.glossary !== false ? await loadGlossary() : null;
  const md = renderDigest(DATE, cfg, results, sources, glossary);
  await mkdir(BRIEF_DIR, { recursive: true });
  await writeFile(outFile, md, 'utf8');
  log(`[daily-brief] 已写入 ${outFile}`);
  try {
    const html = renderDigestHtml(DATE, cfg, results, sources, glossary);
    if (html) {
      const htmlFile = resolve(BRIEF_DIR, `${DATE}.html`);
      await writeFile(htmlFile, html, 'utf8');
      log(`[daily-brief] 已写入 HTML 版（带术语名片卡） ${htmlFile}`);
    }
  } catch (e) {
    log(`[daily-brief] HTML 版生成失败（不影响 .md）：${e.message}`);
  }
  try {
    const structured = buildStructured(DATE, cfg, results, sources, personalize(cfg, results));
    await writeFile(resolve(BRIEF_DIR, `${DATE}.json`), JSON.stringify(structured, null, 2) + '\n', 'utf8');
    log(`[daily-brief] 已写入结构化数据 ${resolve(BRIEF_DIR, `${DATE}.json`)}`);
  } catch (e) {
    log(`[daily-brief] JSON 侧车生成失败（不影响 .md/.html）：${e.message}`);
  }
  // C. 源健康状态机：更新连续失败计数，跨阈值写“源失联”告警
  try {
    const health = await updateSourceHealth(sources, BRIEF_DIR, cfg);
    const down = Object.entries(health).filter(([, h]) => h.fails > 0);
    if (down.length) log(`[daily-brief] 源健康：有 ${down.length} 个源存在失败记录` + (down.some(([, h]) => h.fails >= 3) ? '（含连续失联，已写入告警）' : ''));
  } catch (e) {
    log(`[daily-brief] 源健康状态更新失败（不影响主流程）：${e.message}`);
  }
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main()
    .then((code) => process.exit(code ?? 0))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}

export { main, updateSourceHealth, appendSourceAlerts };
