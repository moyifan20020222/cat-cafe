#!/usr/bin/env node
/**
 * scripts/daily-brief-alert.mjs — 高危实时快报（差量监控）。
 *
 * 与每日 digest 解耦：按更短的时间窗（默认 NVD 48h / Steam 24h）轮询，
 * 仅在新出现 KEV / Critical / 高危 或 关注游戏出新补丁 时才发快报，
 * 写进 data/daily-brief/alerts.json 并调用可插拔通知器（本地默认 + 可选 webhook）。
 * 用 .alert-state.json 记录已见 id，保证幂等（重复跑不重报）。
 *
 * 用法：
 *   node scripts/daily-brief-alert.mjs            # 差量检查（幂等）
 *   node scripts/daily-brief-alert.mjs --force    # 忽略 state，把当前窗内全部当作新快报
 *
 * 通知配置（scripts/daily-brief.config.json 的 notifier 块）：
 *   notifier.webhook       webhook URL（飞书/企业微信/自定义）。留空=仅本地 alerts.json
 *   notifier.webhookType  "feishu" | "generic"
 *   notifier.email        暂未实现（无 SMTP 依赖），设置会给出明确提示，建议改用 webhook
 */

import { writeFile, mkdir, readFile, access } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const DEFAULT_CONFIG = resolve(__dirname, 'daily-brief.config.json');

let FORCE = false;
for (const a of process.argv.slice(2)) {
  if (a === '--force') FORCE = true;
  else if (a === '--help' || a === '-h') {
    console.log('用法：node scripts/daily-brief-alert.mjs [--force]');
    process.exit(0);
  }
}

const AI_TERMS = /\b(ai|llm|machine learning|ml|inference|model|neural|gpt|transformer|agent|rag|prompt|deep learning)\b/i;
function isAiRelated(text) {
  return AI_TERMS.test(text || '');
}
const DANGER_RANK = { 严重: 0, 高危: 1, 中危: 2, 低危: 3, 未知: 9 };
const SEVERITY_TO_DANGER = { CRITICAL: '严重', HIGH: '高危', MEDIUM: '中危', LOW: '低危' };
function dangerLevel(severity, kev) {
  let level = SEVERITY_TO_DANGER[(severity || '').toUpperCase()] || '未知';
  if (kev && DANGER_RANK[level] > 1) level = '高危';
  return level;
}
function isUrgent(it) {
  const lvl = dangerLevel(it.severity, it.kev);
  if (it.kev) return true; // KEV 必报
  if (lvl === '严重' || lvl === '高危') return true;
  return false;
}

async function readConfig() {
  try {
    const raw = await readFile(DEFAULT_CONFIG, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { settings: { outputDir: 'data/daily-brief' }, notifier: {} };
  }
}

function makeRequester(timeoutMs) {
  return async function json(url, headers = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const h = { Accept: 'application/json', 'User-Agent': 'clowder-daily-brief-alert', ...headers };
      if (process.env.NVD_API_KEY) h.apiKey = process.env.NVD_API_KEY;
      const res = await fetch(url, { headers: h, signal: ctrl.signal });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };
}
function resolveAppIds(topic, cfg) {
  let ids = Array.isArray(topic.appIds) ? [...topic.appIds] : [];
  if (topic.appIdsFrom) {
    const arr = topic.appIdsFrom.split('.').reduce((o, k) => (o == null ? undefined : o[k]), cfg) || [];
    for (const g of arr) if (g && g.appId != null) ids.push(g.appId);
  }
  return [...new Set(ids)];
}

async function loadState(statePath) {
  try {
    return JSON.parse(await readFile(statePath, 'utf8'));
  } catch {
    return { seenNvd: {}, seenSteam: {}, lastRun: null };
  }
}
function pruneOld(obj, maxAgeMs) {
  const now = Date.now();
  for (const k of Object.keys(obj)) if (now - (obj[k] || 0) > maxAgeMs) delete obj[k];
}

async function collectNvdUrgent(topics, api, windowHours) {
  const start = new Date(Date.now() - windowHours * 3600 * 1000);
  const end = new Date();
  const out = [];
  for (const topic of topics) {
    if (topic.type !== 'nvd' || !topic.enabled) continue;
    const keywords = (process.env.DAILY_BRIEF_AI_KEYWORDS || '').split(',').map((s) => s.trim()).filter(Boolean).length
      ? process.env.DAILY_BRIEF_AI_KEYWORDS.split(',').map((s) => s.trim()).filter(Boolean)
      : topic.keywords || [];
    for (const kw of keywords) {
      const qs = new URLSearchParams({
        pubStartDate: start.toISOString(),
        pubEndDate: end.toISOString(),
        keywordSearch: kw,
        resultsPerPage: '200',
      });
      let data;
      try {
        data = await api(`https://services.nvd.nist.gov/rest/json/cves/2.0?${qs.toString()}`);
      } catch (e) {
        console.log(`[alert] NVD(${kw}) 取数失败：${e.message}`);
        continue;
      }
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
        const text = desc ? desc.value : '';
        if (!isAiRelated(text) && !cve.tags?.includes('KEV')) continue;
        const kev = Array.isArray(cve.tags) && cve.tags.includes('KEV');
        const it = { id: cve.id, severity, kev, description: text, url: `https://nvd.nist.gov/vuln/detail/${cve.id}` };
        if (isUrgent(it)) out.push(it);
      }
    }
  }
  return out;
}

async function collectSteamWatched(topics, api, cfg, steamWindowHours, alertTriggers) {
  const start = Date.now() - steamWindowHours * 3600 * 1000;
  const out = [];
  const watched = new Map((cfg.preferences?.steam?.watchedGames || []).map((g) => [g.appId, g.name]));
  for (const topic of topics) {
    if (topic.type !== 'steam' || !topic.enabled) continue;
    const appIds = (process.env.DAILY_BRIEF_STEAM_APPIDS || '').split(',').map((s) => s.trim()).filter(Boolean).length
      ? process.env.DAILY_BRIEF_STEAM_APPIDS.split(',').map((s) => s.trim()).filter(Boolean).map(Number)
      : resolveAppIds(topic, cfg);
    const count = topic.newsCount || topic.steamNewsCount || 8;
    for (const appid of appIds) {
      const qs = new URLSearchParams({ appid: String(appid), count: String(count), maxlength: '400', format: 'json' });
      let data;
      try {
        data = await api(`https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?${qs.toString()}`);
      } catch (e) {
        console.log(`[alert] Steam(${appid}) 取数失败：${e.message}`);
        continue;
      }
      for (const n of (data.appnews && data.appnews.newsitems) || []) {
        const ts = n.date ? n.date * 1000 : null;
        if (ts == null || ts < start) continue;
        const text = `${n.title} ${n.contents || ''}`;
        const isPatch = /(update|patch|fix|hotfix|补丁|更新|维护|serving|maintenance|release)/i.test(text);
        if (!isPatch) continue;
        const trig = (alertTriggers || []).some((t) => text.toLowerCase().includes(t.toLowerCase())) || isPatch;
        if (!trig) continue;
        out.push({
          key: `${appid}:${n.url}`,
          appid,
          title: n.title,
          url: n.url,
          gameName: watched.get(appid) || `app ${appid}`,
        });
      }
    }
  }
  return out;
}

async function readAlerts(briefDir) {
  try {
    const j = JSON.parse(await readFile(resolve(briefDir, 'alerts.json'), 'utf8'));
    return Array.isArray(j) ? j : j.alerts || [];
  } catch {
    return [];
  }
}

async function notify(cfg, newAlerts, briefDir) {
  if (!newAlerts.length) return;
  const notifier = cfg.notifier || {};
  // 本地：始终写 alerts.json（briefDir 由 main 解析，已含 DAILY_BRIEF_OUTPUT_DIR 覆盖，保持一致）
  const outDir = briefDir || resolve(projectRoot, (cfg.settings && cfg.settings.outputDir) || 'data/daily-brief');
  const alerts = await readAlerts(outDir);
  for (const a of newAlerts) alerts.unshift(a);
  while (alerts.length > 200) alerts.pop();
  await mkdir(outDir, { recursive: true });
  await writeFile(resolve(outDir, 'alerts.json'), JSON.stringify(alerts, null, 2) + '\n', 'utf8');

  if (notifier.email) console.log('[alert] 注意：email 通知器未实现（无 SMTP 依赖），请用 notifier.webhook 代替。已写入本地 alerts.json。');
  if (notifier.webhook) {
    const text = '🚨 每日情报·高危快报\n' + newAlerts.map((a) => `- [${a.level}] ${a.id || a.title}\n  ${a.detail || ''}\n  ${a.url || ''}`).join('\n');
    try {
      if ((notifier.webhookType || 'feishu') === 'feishu') {
        await fetch(notifier.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg_type: 'text', content: { text } }) });
      } else {
        await fetch(notifier.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, alerts: newAlerts }) });
      }
      console.log(`[alert] 已推送 ${newAlerts.length} 条到 webhook（${notifier.webhookType || 'feishu'}）。`);
    } catch (e) {
      console.log(`[alert] webhook 推送失败（本地 alerts.json 已存）：${e.message}`);
    }
  }
}

async function main() {
  const cfg = await readConfig();
  const outBase = process.env.DAILY_BRIEF_OUTPUT_DIR || (cfg.settings && cfg.settings.outputDir) || 'data/daily-brief';
  const briefDir = resolve(projectRoot, outBase);
  const statePath = resolve(briefDir, '.alert-state.json');
  const windowHours = (cfg.alert && cfg.alert.windowHours) || 48;
  const steamWindowHours = (cfg.alert && cfg.alert.steamWindowHours) || 24;
  const alertTriggers = (cfg.preferences?.steam?.alertTriggers) || ['update', 'patch', 'discount', 'new-release'];
  const api = makeRequester((cfg.settings && cfg.settings.fetchTimeoutMs) || 10000);
  const state = await loadState(statePath);
  if (FORCE) {
    state.seenNvd = {};
    state.seenSteam = {};
  }
  state.seenNvd = state.seenNvd || {};
  state.seenSteam = state.seenSteam || {};

  console.log(`[alert] 差量检查（NVD 窗 ${windowHours}h / Steam 窗 ${steamWindowHours}h）…`);
  const nvdItems = await collectNvdUrgent(cfg.topics || [], api, windowHours);
  const steamItems = await collectSteamWatched(cfg.topics || [], api, cfg, steamWindowHours, alertTriggers);

  const newAlerts = [];
  const now = Date.now();
  for (const it of nvdItems) {
    if (!FORCE && state.seenNvd[it.id]) continue;
    state.seenNvd[it.id] = now;
    const lvl = dangerLevel(it.severity, it.kev);
    newAlerts.push({ ts: new Date().toISOString(), level: lvl, source: 'NVD', id: it.id, title: it.id, url: it.url, detail: (it.description || '').slice(0, 200), kev: !!it.kev });
  }
  for (const it of steamItems) {
    if (!FORCE && state.seenSteam[it.key]) continue;
    state.seenSteam[it.key] = now;
    newAlerts.push({ ts: new Date().toISOString(), level: '关注', source: 'Steam', id: it.key, title: `${it.gameName}：${it.title}`, url: it.url, detail: `${it.gameName} 有新补丁/更新` });
  }

  pruneOld(state.seenNvd, windowHours * 2 * 3600 * 1000);
  pruneOld(state.seenSteam, steamWindowHours * 2 * 3600 * 1000);
  state.lastRun = new Date().toISOString();
  await mkdir(briefDir, { recursive: true });
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');

  if (newAlerts.length) {
    await notify(cfg, newAlerts, briefDir);
    console.log(`[alert] 发现 ${newAlerts.length} 条新快报（NVD ${newAlerts.filter((a) => a.source === 'NVD').length} / Steam ${newAlerts.filter((a) => a.source === 'Steam').length}）。`);
  } else {
    console.log('[alert] 本窗内无新高危 / 关注游戏无新补丁。');
  }
  console.log(`[alert] 已见 NVD ${Object.keys(state.seenNvd).length} · Steam ${Object.keys(state.seenSteam).length}`);
  return 0;
}

main()
  .then((c) => process.exit(c ?? 0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
