#!/usr/bin/env node
/**
 * scripts/daily-brief-process.mjs — 情报「加工层」：把每日采集的【原始条目】加工成【可读简报】。
 *
 * 设计原则：
 *  1. 规则化精选（去重 / 按危险度+KEV+偏好排序 / 分组 / 启发式“为什么重要”）永远执行，确定性、可离线。
 *  2. LLM 增强为【可选且非致命】：配置了 LLM_API_KEY（或 config.llm.apiKey）才走大模型生成叙事简报；
 *     任何失败自动降级为规则模板，method 标记为 'rule-based'，保证 recurring 自动化永不卡死。
 *
 * 输入：data/daily-brief/{date}.json（daily-brief.mjs 产出的结构化侧车）
 * 输出：data/daily-brief/{date}.processed.json + {date}.processed.md（幂等：已存在则跳过，除非 --force）
 *
 * 运行：node scripts/daily-brief-process.mjs [--date=YYYY-MM-DD] [--force] [--no-llm]
 * 环境变量：DAILY_BRIEF_OUTPUT_DIR（测试覆盖输出目录）、LLM_API_KEY、LLM_BASE_URL、LLM_MODEL
 */

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');

const DANGER_RANK = { 严重: 4, 高危: 3, 中危: 2, 低危: 1, 未知: 0 };

// ── 配置 / 路径 ──
async function readConfig() {
  try {
    return JSON.parse(await readFile(resolve(__dirname, 'daily-brief.config.json'), 'utf8'));
  } catch {
    return null;
  }
}

// ── 单条归类（三级分桶）+ 为什么重要 ──
// 三级：tier1=立即看（最高优先级）/ tier2=关注 / tier3=可暂缓·浏览
// 参考 Steam 新游策展范式（disturbine / Steam 个人日历 / hidden-gems 工作流）：
//   · 信号排序（折扣深度·类型匹配·新发售·评测）而非时间排序
//   · 编辑式筛选 + 三级关注；诚实约束：无 Steam 登录态，拿不到愿望单/玩家峰值等真实兴趣信号，
//     只能用 折扣深度 + 类型匹配 + 新发售 作代理信号。

const NOISE_TITLE = /(nft|crypto|play[- ]?to[- ]?earn|money\s*maker|clicker\s*tycoon|get\s*rich)/i;

// Steam 偏好类型新游/特惠 的信号打分 + 降噪
function scoreSteamDiscover(item, prefs) {
  const fav = (prefs.favoriteGenres || []).map((s) => s.toLowerCase());
  const gs = (item.genres || []).map((s) => String(s).toLowerCase());
  const matched = gs.filter((g) => fav.includes(g));
  let score = 0;
  score += Math.min(matched.length, 3) * 2; // 偏好匹配，最多 +6
  const d = item.discount || 0;
  if (d >= 50) score += 4;
  else if (d >= 30) score += 3;
  else if (d >= 10) score += 1;
  if (item.kind === 'new-release') score += 2;
  // B. 质量/口碑代理信号（无登录态拿不到愿望单/玩家峰值，用评测数/评分近似）
  const reviews = item.reviews || 0;
  if (reviews >= 5000) score += 2;
  else if (reviews >= 1000) score += 1;
  if (item.metacritic && item.metacritic >= 75) score += 1;
  // 多人/合作 是常见强偏好信号
  const cats = (item.categories || []).map((c) => String(c).toLowerCase());
  if (cats.some((c) => /co-?op|multi.?player/.test(c))) {
    score += 1;
    if (fav.some((g) => /multi|co.?op|rpg|action/.test(g))) score += 1;
  }
  return { score, matched };
}

function isSteamNoise(item) {
  const title = (item.title || item.name || '').toLowerCase();
  if (NOISE_TITLE.test(title)) return '疑似低质/投机内容（标题命中过滤词）';
  // 小额折扣且无新发售：信号太弱，仅值得“浏览”
  if (item.kind === 'discount' && (item.discount || 0) < 10 && item.kind !== 'new-release')
    return '小额折扣，信号弱';
  return null;
}

function classify(topic, item, prefs) {
  const reasons = [];
  if (item.kev) reasons.push('已被利用（KEV），优先级最高');
  if (item.danger === '严重') reasons.push('严重级别，建议立即评估');
  else if (item.danger === '高危') reasons.push('高危，建议本周内关注');

  if (topic.type === 'steam-discover') {
    const { score, matched } = scoreSteamDiscover(item, prefs);
    const noise = isSteamNoise(item);
    if (matched.length) reasons.push('匹配偏好类型：' + matched.join('/'));
    if (item.kind === 'discount' && item.discount >= 30) reasons.push('深度折扣 -' + item.discount + '%');
    if (item.kind === 'new-release') reasons.push('本周新发售');
    // B. 代理质量信号纳入“为什么重要”
    if (item.reviews != null) reasons.push('评测数 ' + item.reviews);
    if (item.metacritic != null) reasons.push('媒体评分 ' + item.metacritic);
    if ((item.categories || []).some((c) => /co-?op|multi.?player/i.test(c))) reasons.push('支持多人/合作');
    if (noise) reasons.push(noise);
    let tier;
    if (noise) tier = 'tier3';
    else if (matched.length && (item.discount >= 50 || (item.kind === 'new-release' && matched.length >= 2)))
      tier = 'tier1'; // 立即看：深度折扣，或新发售且多重类型强匹配
    else if (matched.length && (item.discount >= 30 || item.kind === 'new-release' || item.discount >= 10))
      tier = 'tier2'; // 关注：偏好匹配的新发售 / 中等折扣
    else tier = 'tier3'; // 可暂缓：小额折扣或非强匹配
    return { tier, why: reasons.join('；') || '非偏好类型/小额折扣，可暂缓', noise: !!noise, score };
  }
  if (topic.type === 'steam') {
    if (item.gameName) reasons.push('你关注的游戏');
    return { tier: item.gameName ? 'tier1' : 'tier3', why: reasons.join('；') || '其他游戏动态' };
  }
  if (topic.type === 'rss') {
    reasons.push('AI 安全相关资讯');
    return { tier: 'tier2', why: reasons.join('；') };
  }
  // nvd / github-advisory：与 aiSecurity.minDanger=medium 对齐，中危及以上进入“值得关注”
  if (item.danger === '中危') reasons.push('中危，可关注');
  const rank = DANGER_RANK[item.danger] || 0;
  let tier;
  if (item.kev || item.danger === '严重') tier = 'tier1';
  else if (rank >= 2) tier = 'tier2'; // 高危 / 中危 → 关注
  else tier = 'tier3';
  return { tier, why: reasons.join('；') || '低危，可暂缓' };
}

function buildSections(data, prefs) {
  const sections = [];
  for (const t of data.topics || []) {
    if (!t.enabled) continue;
    if (!t.items || !t.items.length) continue;
    const t1 = [], t2 = [], t3 = [];
    for (const it of t.items) {
      const c = classify(t, it, prefs);
      const entry = {
        ...it,
        // A. Steam 条目用 shortDescription 作为简报可读描述（NVD 条目侧车自带 description）
        description: it.shortDescription || it.description || null,
        why: c.why,
        tier: c.tier,
        noise: !!c.noise,
        score: c.score || 0,
      };
      if (c.tier === 'tier1') t1.push(entry);
      else if (c.tier === 'tier2') t2.push(entry);
      else t3.push(entry);
    }
    if (!t1.length && !t2.length && !t3.length) continue;
    // tier1 按危险度，tier2/tier3 按信号分（Steam）或危险度
    const byDanger = (a, b) =>
      (DANGER_RANK[a.danger] || 0) - (DANGER_RANK[b.danger] || 0) ||
      new Date(b.published || 0) - new Date(a.published || 0);
    const bySignal = (a, b) =>
      (b.score || 0) - (a.score || 0) || new Date(b.published || 0) - new Date(a.published || 0);
    t1.sort(byDanger);
    t2.sort(bySignal);
    t3.sort(bySignal);
    sections.push({
      id: t.id,
      title: t.label,
      type: t.type,
      source: t.source,
      tier1: t1,
      tier2: t2,
      tier3: t3,
      // 向后兼容字段（dashboard 预览用）
      highlights: t1,
      ignorable: t3,
    });
  }
  return sections;
}

// ── 规则模板摘要（降级路径也用） ──
function ruleSummary(section) {
  const n1 = section.tier1.length, n2 = section.tier2.length, n3 = section.tier3.length;
  if (!n1 && !n2 && !n3) return `（本板块无条目。）`;
  const focus = section.tier1[0] || section.tier2[0];
  const focusStr = focus
    ? `${focus.title || focus.name}${focus.discount ? '（-' + focus.discount + '%）' : ''}${(focus.genres || []).join('/')}`
    : '';
  const bits = [];
  if (n1) bits.push(`立即看 ${n1}`);
  if (n2) bits.push(`关注 ${n2}`);
  if (n3) bits.push(`可暂缓 ${n3}`);
  if (section.type === 'steam-discover') {
    return `偏好新游/特惠共 ${n1 + n2 + n3} 条，其中 ${bits.join('、')}。重点：${focusStr}。`;
  }
  if (section.type === 'steam') {
    return `关注游戏动态共 ${n1 + n2 + n3} 条，如 ${focusStr || '（见下方）'}。`;
  }
  if (section.type === 'rss') {
    return `AI 安全资讯共 ${n1 + n2 + n3} 条，建议浏览标题判断相关性。`;
  }
  const kev = section.tier1.filter((h) => h.kev).length;
  const sev = section.tier1.filter((h) => h.danger === '严重').length;
  return `漏洞共 ${n1 + n2 + n3} 条（立即看 ${n1}：严重 ${sev}、已在野利用 KEV ${kev}；关注 ${n2}）。最需关注：${focusStr}（${focus && focus.danger}${focus && focus.kev ? '·已被利用' : ''}）。`;
}

function ruleOverview(data, sections) {
  const t1 = sections.reduce((s, x) => s + x.tier1.length, 0);
  const t2 = sections.reduce((s, x) => s + x.tier2.length, 0);
  const t3 = sections.reduce((s, x) => s + x.tier3.length, 0);
  const ds = data.dangerSummary || {};
  const kev = sections.reduce((s, x) => s + x.tier1.filter((h) => h.kev).length, 0);
  return (
    `今日共加工出 ${t1} 条「立即看」、${t2} 条「关注」、${t3} 条「可暂缓/浏览」。` +
    `危险度分布：严重 ${ds.严重 || 0} / 高危 ${ds.高危 || 0} / 中危 ${ds.中危 || 0} / 低危 ${ds.低危 || 0}。` +
    (kev ? `其中有 ${kev} 条已在野利用（KEV），应最先处置。` : '') +
    `整体建议：先处理「严重 / 已被利用」的漏洞，再从偏好匹配的新游与深度折扣里挑「立即看」项。`
  );
}

// ── 单条渲染（md 用） ──
function trunc(s, n) {
  if (!s) return '';
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function renderHighlight(item) {
  const tag =
    item.danger && item.danger !== '未知'
      ? `[${item.danger}${item.kev ? '·已被利用' : ''}]`
      : item.kind === 'discount'
        ? `[-${item.discount || 0}%]`
        : item.kind === 'new-release'
          ? '[新发售]'
          : item.gameName
            ? '[关注游戏]'
            : '';
  const title = item.title || item.id || item.name || '(无标题)';
  const why = item.why ? ` — ${item.why}` : '';
  const url = item.url ? `\n  ${item.url}` : '';
  // A. 可读化：把漏洞/游戏的真实描述文本带进来，让简报“可读”而非只给一个指针
  const desc =
    item.description && item.description !== item.title
      ? `\n  ${trunc(item.description, 220)}`
      : '';
  // D. 跨天去重标注（首次出现 / 已连续出现 N 天 / 今天新增），由 buildSections 注入
  const note = item.seenNote ? `\n  （${item.seenNote}）` : '';
  return `- **${tag} ${title}**${why}${url}${desc}${note}`;
}

// ── LLM 增强（OpenAI 兼容） ──
function llmConfig(cfg) {
  const key = process.env.LLM_API_KEY || (cfg && cfg.llm && cfg.llm.apiKey);
  const base = (process.env.LLM_BASE_URL || (cfg && cfg.llm && cfg.llm.baseUrl) || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.LLM_MODEL || (cfg && cfg.llm && cfg.llm.model) || 'gpt-4o-mini';
  return { key, base, model };
}

async function callLLM(cfg, system, user, timeoutMs) {
  const { key, base, model } = llmConfig(cfg);
  if (!key) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 30000);
  try {
    const r = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.3,
        response_format: { type: 'json_object' },
      }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('LLM HTTP ' + r.status + ' ' + (await r.text().catch(() => '')));
    const d = await r.json();
    return d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
  } finally {
    clearTimeout(timer);
  }
}

const LLM_SYSTEM =
  '你是一名中文安全/游戏情报编辑。下面是一份已按优先级筛选好的原始情报条目（JSON）。' +
  '请输出 JSON：{ "overview": "2-4 句中文总览，告诉读者今天最该关注什么", ' +
  '"sections": [ { "id": "与输入一致的主题id", "summary": "1-2 句中文，说明该板块为什么值得关注、该做什么" } ] }。' +
  '语言简洁、不啰嗦，不要编造条目以外的数据。';

function llmUserPayload(sections) {
  const compact = sections.map((s) => ({
    id: s.id,
    title: s.title,
    highlights: [...s.tier1, ...s.tier2].slice(0, 12).map((h) => ({
      id: h.id || h.title,
      title: h.title,
      tier: h.tier,
      danger: h.danger || null,
      kev: !!h.kev,
      why: h.why,
      // A. 把描述文本一并交给 LLM，使其能基于真实漏洞/游戏文字写点评
      description: h.description ? trunc(h.description, 400) : null,
    })),
    ignorableCount: s.tier3.length,
  }));
  return JSON.stringify({ sections: compact }, null, 1);
}

// ── 渲染 md ──
function renderMd(date, method, model, overview, sections) {
  const lines = [];
  lines.push(`# 情报加工简报 · ${date}`);
  lines.push(`> 由「加工层」生成 · 方法：${method}${method === 'llm' ? '（' + model + '）' : '（规则模板，未配置 LLM）'} · 生成于 ${new Date().toLocaleString('zh-CN')}`);
  lines.push('');
  lines.push(`## 总览`);
  lines.push('');
  lines.push(overview);
  lines.push('');
  const any1 = sections.some((s) => s.tier1.length);
  if (any1) {
    lines.push(`## 立即看 · 最高优先级`);
    lines.push('');
    for (const s of sections) {
      if (!s.tier1.length) continue;
      lines.push(`### ${s.title}`);
      lines.push('');
      lines.push(s.summary);
      lines.push('');
      for (const h of s.tier1) lines.push(renderHighlight(h));
      lines.push('');
    }
  }
  const any2 = sections.some((s) => s.tier2.length);
  if (any2) {
    lines.push(`## 关注`);
    lines.push('');
    for (const s of sections) {
      if (!s.tier2.length) continue;
      lines.push(`### ${s.title}`);
      lines.push('');
      for (const h of s.tier2) lines.push(renderHighlight(h));
      lines.push('');
    }
  }
  const any3 = sections.some((s) => s.tier3.length);
  if (any3) {
    lines.push(`## 可暂缓 · 浏览`);
    lines.push('');
    for (const s of sections) {
      if (!s.tier3.length) continue;
      lines.push(`- **${s.title}**：${s.tier3.length} 条（${s.tier3.map((i) => i.title || i.name || i.id || '').filter(Boolean).slice(0, 6).join('、')}${s.tier3.length > 6 ? ' 等' : ''}）`);
    }
    lines.push('');
  }
  if (!any1 && !any2 && !any3) lines.push('_今日无采集内容。_');
  return lines.join('\n');
}

// ── D. 跨天去重：维护 seen-cves.json，给漏洞条目标注“首次出现 / 已连续出现 N 天” ──
function dayDiff(a, b) {
  return Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
}
function consecutiveStreak(days, today) {
  const sorted = [...days].sort();
  if (!sorted.includes(today)) return 1;
  let streak = 1;
  for (let i = sorted.length - 1; i > 0; i--) {
    if (dayDiff(sorted[i - 1], sorted[i]) === 1) streak++;
    else break;
  }
  return streak;
}

async function applySeen(briefDir, date, sections) {
  const path = resolve(briefDir, 'seen-cves.json');
  let seen = {};
  try {
    seen = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    /* 首次 */
  }
  for (const s of sections) {
    if (s.type !== 'nvd' && s.type !== 'github-advisory') continue;
    for (const tier of ['tier1', 'tier2', 'tier3']) {
      for (const it of s[tier]) {
        const id = it.id || it.title;
        if (!id) continue;
        const rec = seen[id] || { days: [], firstSeen: date };
        if (!rec.days.includes(date)) rec.days.push(date);
        rec.lastSeen = date;
        seen[id] = rec;
        const streak = consecutiveStreak(rec.days, date);
        it.seenNote = rec.days.length >= 2 ? `已连续出现 ${streak} 天（共 ${rec.days.length} 天）` : '首次出现';
      }
    }
  }
  await mkdir(briefDir, { recursive: true });
  await writeFile(path, JSON.stringify(seen, null, 2) + '\n', 'utf8');
  return seen;
}

// ── 主流程 ──
async function main() {
  const args = process.argv.slice(2);
  const getArg = (p) => {
    const f = args.find((a) => a.startsWith(p + '='));
    return f ? f.slice(p.length + 1) : null;
  };
  const force = args.includes('--force');
  const noLlm = args.includes('--no-llm');
  const date = getArg('--date') || new Date().toISOString().slice(0, 10);

  const cfg = (await readConfig()) || {};
  const outBase =
    process.env.DAILY_BRIEF_OUTPUT_DIR ||
    (cfg.settings && cfg.settings.outputDir) ||
    'data/daily-brief';
  const briefDir = resolve(projectRoot, outBase);

  const srcPath = resolve(briefDir, `${date}.json`);
  let data;
  try {
    data = JSON.parse(await readFile(srcPath, 'utf8'));
  } catch {
    console.error(`[process] 找不到 ${srcPath}；请先运行采集（pnpm daily:brief）生成结构化侧车。`);
    return 2;
  }

  const mdPath = resolve(briefDir, `${date}.processed.md`);
  const jsonPath = resolve(briefDir, `${date}.processed.json`);
  if (!force) {
    try {
      await stat(mdPath);
      console.log(`[process] ${date} 加工简报已存在，跳过（用 --force 重算）`);
      return 0;
    } catch {
      /* not exist, continue */
    }
  }

  console.log(`[process] 加工 ${date} …`);
  const prefs = (cfg.preferences || {}).steam || {};
  const sections = buildSections(data, prefs);
  // D. 跨天去重标注：维护 seen-cves.json，给漏洞条目加“首次出现 / 已连续出现 N 天”
  try {
    await applySeen(briefDir, date, sections);
  } catch (e) {
    console.log(`[process] 跨天去重状态更新失败（不影响主流程）：${e.message}`);
  }
  for (const s of sections) s.summary = ruleSummary(s);
  let overview = ruleOverview(data, sections);
  let method = 'rule-based';
  let model = llmConfig(cfg).model;

  if (!noLlm) {
    try {
      const content = await callLLM(
        cfg,
        LLM_SYSTEM,
        llmUserPayload(sections),
        (cfg.settings && cfg.settings.fetchTimeoutMs) || 30000,
      );
      if (content) {
        let parsed = null;
        try {
          parsed = JSON.parse(content);
        } catch {
          // 非 JSON：把整段当 overview，保留规则分段
          parsed = { overview: content, sections: [] };
        }
        if (parsed && parsed.overview) overview = parsed.overview;
        if (parsed && Array.isArray(parsed.sections)) {
          const map = new Map(parsed.sections.map((x) => [x.id, x.summary]));
          for (const s of sections) if (map.has(s.id) && map.get(s.id)) s.summary = map.get(s.id);
        }
        method = 'llm';
        console.log(`[process] LLM 增强成功（${model}）`);
      } else {
        console.log(`[process] 未配置 LLM，使用规则模板`);
      }
    } catch (e) {
      console.log(`[process] LLM 调用失败，降级规则模板：${e.message}`);
    }
  } else {
    console.log(`[process] --no-llm，使用规则模板`);
  }

  const out = {
    date,
    generatedAt: new Date().toISOString(),
    method,
    model: method === 'llm' ? model : null,
    overview,
    sections,
    counts: {
      tier1: sections.reduce((s, x) => s + x.tier1.length, 0),
      tier2: sections.reduce((s, x) => s + x.tier2.length, 0),
      tier3: sections.reduce((s, x) => s + x.tier3.length, 0),
      highlights: sections.reduce((s, x) => s + x.tier1.length, 0),
      ignorable: sections.reduce((s, x) => s + x.tier3.length, 0),
    },
  };
  const md = renderMd(date, method, model, overview, sections);

  await mkdir(briefDir, { recursive: true });
  await writeFile(jsonPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
  await writeFile(mdPath, md + '\n', 'utf8');
  console.log(
    `[process] 已生成 ${date}.processed.md / .json · 立即看 ${out.counts.tier1} · 关注 ${out.counts.tier2} · 可暂缓 ${out.counts.tier3} · 方法 ${method}`,
  );
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main()
    .then((c) => process.exit(c || 0))
    .catch((e) => {
      console.error('[process] 失败：', e);
      process.exit(1);
    });
}

export { main, buildSections, classify, ruleSummary, ruleOverview, llmConfig, renderHighlight, scoreSteamDiscover, applySeen };
