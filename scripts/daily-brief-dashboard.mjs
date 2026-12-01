#!/usr/bin/env node
/**
 * scripts/daily-brief-dashboard.mjs — 每日情报收集『交互板』。
 *
 * 无依赖 Node HTTP 服务，提供可视化面板：
 *   - 查看 / 编辑 daily-brief.config.json（增删主题、关键词、Steam 游戏、开关）
 *   - 一键触发采集（pnpm daily:brief --force）
 *   - 浏览历史 digest（data/daily-brief/*.md）
 *
 * 启动：pnpm daily:board  →  http://localhost:8787
 * 端口可用 DAILY_BRIEF_BOARD_PORT 覆盖。
 */

import { createServer } from 'node:http';
import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const CONFIG_PATH = resolve(__dirname, 'daily-brief.config.json');
const GLOSSARY_JSON = resolve(projectRoot, 'cat-cafe-skills/daily-info-collector/refs/glossary.json');
const PORT = Number(process.env.DAILY_BRIEF_BOARD_PORT || 8787);

// ── 工具 ──
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
async function readConfig() {
  try {
    return JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}
async function saveConfig(body) {
  const existing = (await readConfig()) || {};
  const next = {
    version: 1,
    _comment: existing._comment || '每日情报收集『交互板』配置：改这里即可增删采集主题，无需动代码。',
    settings: body.settings || existing.settings || {},
    topics: Array.isArray(body.topics) ? body.topics : existing.topics || [],
  };
  await writeFile(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}
async function listDigests() {
  const dir = resolve(projectRoot, 'data', 'daily-brief');
  try {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort().reverse();
    const out = [];
    for (const f of files) {
      try {
        const s = await stat(join(dir, f));
        out.push({ date: f.replace(/\.md$/, ''), size: s.size, mtime: s.mtimeMs });
      } catch {
        /* skip */
      }
    }
    return out;
  } catch {
    return [];
  }
}
async function listWeekly() {
  const dir = resolve(projectRoot, 'data', 'daily-brief', 'weekly');
  try {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort().reverse();
    const out = [];
    for (const f of files) {
      try {
        const s = await stat(join(dir, f));
        out.push({ id: f.replace(/\.md$/, ''), size: s.size, mtime: s.mtimeMs });
      } catch {
        /* skip */
      }
    }
    return out;
  } catch {
    return [];
  }
}
async function readAlerts() {
  try {
    const j = JSON.parse(await readFile(resolve(projectRoot, 'data', 'daily-brief', 'alerts.json'), 'utf8'));
    return Array.isArray(j) ? j : j.alerts || [];
  } catch {
    return [];
  }
}
async function listProcessed() {
  const dir = resolve(projectRoot, 'data', 'daily-brief');
  try {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.processed.md')).sort().reverse();
    const out = [];
    for (const f of files) {
      try {
        const s = await stat(join(dir, f));
        out.push({ id: f.replace(/\.processed\.md$/, ''), size: s.size, mtime: s.mtimeMs });
      } catch {
        /* skip */
      }
    }
    return out;
  } catch {
    return [];
  }
}
async function readProcessedJson(id) {
  try {
    return JSON.parse(await readFile(resolve(projectRoot, 'data', 'daily-brief', `${id}.processed.json`), 'utf8'));
  } catch {
    return null;
  }
}

// ── 术语知识库 ──
async function readGlossary() {
  try {
    return JSON.parse(await readFile(GLOSSARY_JSON, 'utf8'));
  } catch {
    return null;
  }
}
async function saveGlossary(json) {
  await writeFile(GLOSSARY_JSON, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return json;
}

// ── 触发采集 ──
function runCollect({ topic, force }) {
  return new Promise((done) => {
    const args = [resolve(__dirname, 'daily-brief.mjs')];
    if (force) args.push('--force');
    if (topic) args.push(`--topic=${topic}`);
    const child = spawn(process.execPath, args, { cwd: projectRoot });
    let out = '';
    const onData = (b) => {
      out += b.toString();
      if (out.length > 20000) out = out.slice(-20000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done({ exitCode: 'timeout', output: out + '\n[timeout: 进程超过 90s 被终止]' });
    }, 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ exitCode: code ?? 0, output: out });
    });
  });
}
// 通用脚本运行（周报 / 快报 复用）
function runScript(scriptFile, extraArgs) {
  return new Promise((done) => {
    const args = [resolve(__dirname, scriptFile), ...(extraArgs || [])];
    const child = spawn(process.execPath, args, { cwd: projectRoot });
    let out = '';
    const onData = (b) => {
      out += b.toString();
      if (out.length > 20000) out = out.slice(-20000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done({ exitCode: 'timeout', output: out + '\n[timeout: 进程超过 90s 被终止]' });
    }, 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ exitCode: code ?? 0, output: out });
    });
  });
}

// ── HTML 面板 ──
function htmlPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>每日情报收集 · 交互板</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --ink:#1f2329; --muted:#6b7280; --line:#e5e7eb; --accent:#2563eb; --green:#16a34a; --red:#dc2626; }
  * { box-sizing:border-box; }
  body { margin:0; font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif; color:var(--ink); background:var(--bg); }
  header { padding:18px 24px; background:var(--card); border-bottom:1px solid var(--line); display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; }
  header h1 { font-size:18px; margin:0; }
  .wrap { max-width:1080px; margin:0 auto; padding:24px; display:grid; gap:20px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px 20px; }
  .card h2 { font-size:15px; margin:0 0 12px; display:flex; align-items:center; gap:8px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin:8px 0; }
  label { font-weight:600; color:var(--muted); min-width:96px; }
  input[type=text], textarea, select { flex:1; min-width:200px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; font:inherit; background:#fff; color:var(--ink); }
  textarea { min-height:54px; resize:vertical; }
  .topic { border:1px solid var(--line); border-radius:10px; padding:14px; margin:12px 0; background:#fafbfc; }
  .topic .head { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  .pill { font-size:12px; padding:2px 8px; border-radius:999px; background:#eef2ff; color:#3730a3; }
  .pill.steam { background:#ecfdf5; color:#065f46; }
  .pill.websearch { background:#fef3c7; color:#92400e; }
  .pill.c-green { background:#dcfce7; color:#166534; }
  .pill.c-yellow { background:#fef9c3; color:#854d0e; }
  .pill.c-red { background:#fee2e2; color:#991b1b; }
  button { cursor:pointer; border:1px solid var(--line); background:#fff; color:var(--ink); padding:8px 14px; border-radius:8px; font:inherit; font-weight:600; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.danger { color:var(--red); border-color:#fecaca; }
  button:hover { filter:brightness(0.97); }
  .small { color:var(--muted); font-size:12px; }
  .switch { display:inline-flex; align-items:center; gap:6px; }
  pre.log { background:#0f172a; color:#e2e8f0; padding:12px; border-radius:8px; max-height:320px; overflow:auto; white-space:pre-wrap; font:12px/1.5 ui-monospace,Menlo,Consolas,monospace; }
  .digests a { color:var(--accent); text-decoration:none; }
  .digest-view { white-space:pre-wrap; background:#fff; border:1px solid var(--line); border-radius:8px; padding:14px; max-height:420px; overflow:auto; }
  .hint { background:#eff6ff; border:1px solid #bfdbfe; color:#1e40af; padding:10px 12px; border-radius:8px; }
  .tag-ok { color:var(--green); } .tag-fail { color:var(--red); }
  .kb-list { display:grid; gap:12px; }
  .kb-item { border:1px solid var(--line); border-radius:10px; padding:12px; background:#fafbfc; }
  .kb-row { display:flex; gap:10px; align-items:center; margin-bottom:8px; }
  .kb-term { min-width:160px; font-weight:600; }
  .kb-cat { min-width:120px; }
  .kb-item textarea { width:100%; min-height:58px; }
  .kb-item input[data-f=aliases] { width:100%; margin-top:6px; }
  .kb-overlay { position:fixed; inset:0; background:rgba(15,23,42,0.45); display:flex; align-items:center; justify-content:center; z-index:50; }
  .kb-modal { background:#fff; border-radius:12px; max-width:560px; width:90%; max-height:82vh; overflow:auto; padding:18px 20px; }
  .kb-modal-h { display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; }
  .kb-modal-h .kb-close { border:none; background:#f1f5f9; }
  .kb-modal-b .kb-pill { display:inline-block; margin:4px 8px 2px 0; padding:3px 11px; border-radius:999px; background:#eef2ff; color:#3730a3; cursor:pointer; font-weight:600; }
  .kb-card { border:1px solid var(--line); border-radius:8px; padding:10px 12px; margin:4px 0 12px; background:#fff; }
  .kb-card-cat { font-size:12px; color:var(--muted); margin-bottom:4px; }
  .kb-card-def { line-height:1.6; }
  .kb-card-alias { font-size:12px; color:var(--muted); margin-top:6px; }
</style>
</head>
<body>
<header>
  <h1>🗂️ 每日情报收集 · 交互板</h1>
  <div class="row">
    <button class="primary" id="btnRun">▶ 立即采集今天</button>
    <button id="btnSave">💾 保存配置</button>
  </div>
</header>
<div class="wrap">
  <div class="hint">改这里即可增删采集内容，无需动代码。保存后下次采集（手动或定时）即生效。NVD / Steam 均为 keyless 免费源。</div>

  <div class="card">
    <h2>⚙️ 全局设置</h2>
    <div class="row"><label>输出目录</label><input type="text" id="set_outputDir" /></div>
    <div class="row"><label>时间窗(天)</label><input type="text" id="set_windowDays" /></div>
    <div class="row"><label>取数超时(ms)</label><input type="text" id="set_fetchTimeoutMs" /></div>
    <div class="row"><label>每游戏新闻数</label><input type="text" id="set_steamNewsCount" /></div>
    <div class="row"><label>建议触发时间</label><input type="text" id="set_scheduleHint" /></div>
  </div>

  <div class="card">
    <h2>📡 采集主题 <span class="small">（增删内容主要改这里）</span></h2>
    <div id="topics"></div>
    <div class="row" style="margin-top:14px">
      <button id="btnAddTopic">＋ 新增主题</button>
    </div>
  </div>

  <div class="card">
    <h2>▶ 采集控制台</h2>
    <div class="row">
      <label>仅跑主题</label>
      <select id="runTopic"><option value="">（全部启用主题）</option></select>
    </div>
    <div class="row">
      <button class="primary" id="btnRun2">立即采集</button>
      <span class="small" id="runStatus"></span>
    </div>
    <pre class="log" id="log">— 点击“立即采集”开始 —</pre>
  </div>

  <div class="card">
    <h2>📚 历史 digest</h2>
    <div id="digests" class="digests"><span class="small">加载中…</span></div>
    <div class="digest-view" id="digestView" style="margin-top:12px; display:none;"></div>
  </div>

  <div class="card">
    <h2>📖 知识库（术语名片）· 编辑区</h2>
    <div class="small" style="margin-bottom:10px">命中的术语会在 digest 的 HTML 版里变成可点开的名片卡（类似飞书下划线词）。在这里在线增 / 删 / 改术语，改完点「保存知识库」即写回 glossary.json。</div>
    <div class="row" id="kbToolbar" style="margin-bottom:12px">
      <input type="text" id="kbSearch" placeholder="搜索术语 / 解释 / 分类…" style="min-width:200px" />
      <select id="kbCatFilter" style="min-width:140px"><option value="">全部分类</option></select>
      <button id="btnKbAdd">＋ 新增术语</button>
      <button class="primary" id="btnKbSave">💾 保存知识库</button>
      <button id="btnKbPreview">👁 预览名片卡</button>
    </div>
    <div id="glossary" class="kb-list"></div>
    <div class="small" id="kbCount" style="margin-top:10px"></div>
  </div>
  <div class="card">
    <h2>🚨 高危实时快报</h2>
    <div class="small" style="margin-bottom:10px">差量监控：新出现 KEV / 严重 / 高危 或 关注游戏出新补丁时，自动写入下方快报列表，并可推送到飞书等（配置 notifier.webhook）。点「立即检查」现在跑一次差量扫描。</div>
    <div class="row">
      <button class="primary" id="btnAlert">⚡ 立即检查</button>
      <span class="small" id="alertStatus"></span>
    </div>
    <div id="alerts" class="kb-list" style="margin-top:12px"></div>
  </div>

  <div class="card">
    <h2>📈 每周趋势周报</h2>
    <div class="small" style="margin-bottom:10px">聚合最近 7 天每日结构化数据，生成危险趋势（带内联 SVG 图）、Top 威胁、Steam 关注动态与本周快报数。点「生成周报」现在聚合（幂等）。</div>
    <div class="row">
      <button class="primary" id="btnWeekly">📊 生成周报</button>
      <span class="small" id="weeklyStatus"></span>
    </div>
    <div id="weekly" class="digests" style="margin-top:12px"><span class="small">加载中…</span></div>
    <div class="digest-view" id="weeklyView" style="margin-top:12px; display:none;"></div>
  </div>

  <div class="card">
    <h2>🧪 加工情报（LLM 精选简报）</h2>
    <div class="small" style="margin-bottom:10px">把每天的【原始采集条目】加工成【可读简报】：去重、按危险度/KEV/偏好排序，标注「为什么重要」，并用 LLM 写总览与分段点评（未配 LLM 时自动降级为规则模板）。点「加工今天」现在跑。</div>
    <div class="row">
      <button class="primary" id="btnProcess">✨ 加工今天</button>
      <span class="small" id="processStatus"></span>
    </div>
    <div id="processed" class="digests" style="margin-top:12px"><span class="small">加载中…</span></div>
    <div class="digest-view" id="processView" style="margin-top:12px; display:none;"></div>
  </div>

  <div class="card">
    <h2>📡 数据源健康</h2>
    <div class="small" style="margin-bottom:10px">每个采集源的实时状态（绿=正常 / 黄=今日失败 / 红=连续失败已达告警阈值）。连续失败达阈值会在「🚨 高危快报」里写入「源失联」告警。点「刷新」重新读取。</div>
    <div class="row">
      <button class="primary" id="btnHealth">🔄 刷新</button>
      <span class="small" id="healthStatus"></span>
    </div>
    <div id="health" class="kb-list" style="margin-top:12px"><span class="small">加载中…</span></div>
  </div>
</div>

<script>
const $ = (s) => document.querySelector(s);
let CFG = null;

async function load() {
  const r = await fetch('/api/config'); CFG = await r.json();
  // 全局设置
  $('#set_outputDir').value = CFG.settings.outputDir ?? '';
  $('#set_windowDays').value = CFG.settings.windowDays ?? '';
  $('#set_fetchTimeoutMs').value = CFG.settings.fetchTimeoutMs ?? '';
  $('#set_steamNewsCount').value = CFG.settings.steamNewsCount ?? '';
  $('#set_scheduleHint').value = CFG.settings.scheduleHint ?? '';
  renderTopics();
  renderRunTopicOptions();
  loadDigests();
  loadGlossary();
  loadAlerts();
  loadWeekly();
  loadProcessed();
  loadHealth();
}
function renderTopics() {
  const box = $('#topics'); box.innerHTML = '';
  CFG.topics.forEach((t, i) => {
    const div = document.createElement('div'); div.className = 'topic';
    const pillClass = t.type === 'steam' ? 'steam' : t.type === 'websearch' ? 'websearch' : '';
    let extra = '';
    if (t.type === 'nvd') extra = '<div class="row"><label>关键词</label><textarea data-k="keywords">'+(t.keywords||[]).join(', ')+'</textarea></div>';
    if (t.type === 'steam') extra = '<div class="row"><label>Steam appid</label><textarea data-k="appIds">'+(t.appIds||[]).join(', ')+'</textarea></div>';
    if (t.type === 'websearch') extra = '<div class="row"><label>检索词</label><textarea data-k="queries">'+(t.queries||[]).join(', ')+'</textarea></div>';
    div.innerHTML = \`
      <div class="head">
        <span class="pill \${pillClass}">\${t.type}</span>
        <input type="text" data-k="label" value="\${t.label||''}" style="min-width:220px" placeholder="章节标题" />
        <span class="switch"><input type="checkbox" data-k="enabled" \${t.enabled?'checked':''}/> 启用</span>
        <button class="danger" data-del="\${i}">✕ 删除</button>
      </div>
      <div class="row"><label>id</label><input type="text" data-k="id" value="\${t.id||''}" placeholder="唯一标识" /></div>
      \${extra}
      \${t.type==='nvd'?'<div class="row"><label>最低严重度</label><select data-k="severityMin"><option '+(t.severityMin==='LOW'?'selected':'')+'>LOW</option><option '+(t.severityMin==='MEDIUM'?'selected':'')+'>MEDIUM</option><option '+(t.severityMin==='HIGH'?'selected':'')+'>HIGH</option><option '+(t.severityMin==='CRITICAL'?'selected':'')+'>CRITICAL</option></select></div>':''}
      \${t.type==='steam'?'<div class="row"><label>每游戏条数</label><input type="text" data-k="newsCount" value="'+(t.newsCount||'')+'" /></div>':''}
      <div class="row"><label>备注</label><input type="text" data-k="note" value="\${t.note||''}" /></div>
    \`;
    box.appendChild(div);
  });
  box.querySelectorAll('[data-del]').forEach((b)=>b.onclick=()=>{ CFG.topics.splice(+b.dataset.del,1); renderTopics(); });
}
function renderRunTopicOptions() {
  const sel = $('#runTopic'); sel.innerHTML = '<option value="">（全部启用主题）</option>';
  CFG.topics.filter(t=>t.enabled).forEach(t=>{ const o=document.createElement('option'); o.value=t.id; o.textContent=t.label+' ('+t.id+')'; sel.appendChild(o); });
}
function collectForm() {
  CFG.settings.outputDir = $('#set_outputDir').value;
  CFG.settings.windowDays = Number($('#set_windowDays').value)||1;
  CFG.settings.fetchTimeoutMs = Number($('#set_fetchTimeoutMs').value)||10000;
  CFG.settings.steamNewsCount = Number($('#set_steamNewsCount').value)||6;
  CFG.settings.scheduleHint = $('#set_scheduleHint').value;
  document.querySelectorAll('.topic').forEach((div)=>{
    const getData = (k)=>{ const el=div.querySelector('[data-k="'+k+'"]'); return el?el.value:undefined; };
    const t = CFG.topics[+div.querySelector('[data-del]').dataset.del];
    t.label = getData('label'); t.id = getData('id'); t.enabled = !!div.querySelector('[data-k="enabled"]').checked; t.note = getData('note');
    if (t.type==='nvd'){ t.keywords = getData('keywords').split(',').map(s=>s.trim()).filter(Boolean); t.severityMin = getData('severityMin'); }
    if (t.type==='steam'){ t.appIds = getData('appIds').split(',').map(s=>s.trim()).filter(Boolean).map(Number); t.newsCount = Number(getData('newsCount'))||6; }
    if (t.type==='websearch'){ t.queries = getData('queries').split(',').map(s=>s.trim()).filter(Boolean); }
  });
  return CFG;
}
$('#btnSave').onclick = async () => {
  const body = collectForm();
  const r = await fetch('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
  alert(r.ok ? '配置已保存 ✅' : '保存失败：'+(await r.text()));
  load();
};
$('#btnAddTopic').onclick = () => {
  const type = prompt('主题类型？输入 nvd / steam / websearch', 'nvd');
  if (!['nvd','steam','websearch'].includes(type)) return;
  const base = { id:'new-topic-'+Date.now(), label:'新主题', type, enabled:true };
  if (type==='nvd') base.keywords=['AI']; else if (type==='steam') base.appIds=[730]; else base.queries=['关键词'];
  CFG.topics.push(base); renderTopics(); renderRunTopicOptions();
};
async function doRun(force=true) {
  $('#runStatus').textContent = '采集中…'; $('#log').textContent = '';
  const topic = $('#runTopic').value;
  const r = await fetch('/api/run', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ topic, force }) });
  const j = await r.json();
  $('#log').textContent = (j.output||'') + '\\n\\n[exitCode='+j.exitCode+']';
  $('#runStatus').textContent = '完成';
  loadDigests();
}
$('#btnRun').onclick = () => doRun(true);
$('#btnRun2').onclick = () => doRun(true);

async function loadDigests() {
  const r = await fetch('/api/digests'); const list = await r.json();
  const box = $('#digests');
  if (!list.length) { box.innerHTML = '<span class="small">暂无 digest（点“立即采集”生成）</span>'; return; }
  box.innerHTML = '';
  list.slice(0,30).forEach(d=>{
    const a = document.createElement('a'); a.href='#'; a.textContent = d.date+'  ('+(d.size/1024).toFixed(1)+' KB)';
    a.onclick = async (e)=>{ e.preventDefault(); const r=await fetch('/api/digest/'+d.date); $('#digestView').style.display='block'; $('#digestView').textContent = await r.text(); };
    const a2 = document.createElement('a'); a2.href = '/api/digest-html/'+d.date; a2.target='_blank'; a2.textContent='名片卡'; a2.style.marginLeft='10px';
    const p = document.createElement('div'); p.appendChild(a); p.appendChild(a2); box.appendChild(p);
  });
}
function escapeHtml(s){ return (s==null?'':String(s)).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

let GLOSS = { version: 1, terms: [] };
async function loadGlossary() {
  try { GLOSS = await (await fetch('/api/glossary')).json(); } catch { GLOSS = { version: 1, terms: [] }; }
  if (!GLOSS || !Array.isArray(GLOSS.terms)) GLOSS = { version: 1, terms: [] };
  renderGlossary();
}
function kbCategories() { return [...new Set(GLOSS.terms.map((t) => t.category).filter(Boolean))]; }
function renderKbCatFilter() {
  const sel = $('#kbCatFilter'); const cur = sel.value;
  sel.innerHTML = '<option value="">全部分类</option>';
  kbCategories().forEach((c) => { const o = document.createElement('option'); o.value = c; o.textContent = c; sel.appendChild(o); });
  sel.value = cur;
}
function renderGlossary() {
  renderKbCatFilter();
  const q = $('#kbSearch').value.trim().toLowerCase();
  const cf = $('#kbCatFilter').value;
  const box = $('#glossary'); box.innerHTML = '';
  const list = GLOSS.terms.filter((t) => {
    if (cf && t.category !== cf) return false;
    if (q) {
      const hay = (t.term + ' ' + (t.definition || '') + ' ' + (t.category || '') + ' ' + (t.aliases || []).join(' ')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  $('#kbCount').textContent = '共 ' + GLOSS.terms.length + ' 条，当前显示 ' + list.length + ' 条';
  if (!list.length) { box.innerHTML = '<div class="small">（无匹配术语）</div>'; return; }
  list.forEach((t) => {
    const div = document.createElement('div'); div.className = 'kb-item';
    div.innerHTML =
      '<div class="kb-row">' +
        '<input type="text" class="kb-term" data-f="term" value="' + escapeHtml(t.term) + '" placeholder="术语" />' +
        '<input type="text" class="kb-cat" data-f="category" value="' + escapeHtml(t.category) + '" placeholder="分类" />' +
        '<button class="danger kb-del">✕ 删除</button>' +
      '</div>' +
      '<textarea data-f="definition" placeholder="解释（作为名片卡内容）">' + escapeHtml(t.definition) + '</textarea>' +
      '<input type="text" data-f="aliases" value="' + escapeHtml((t.aliases || []).join(', ')) + '" placeholder="别名(逗号分隔，可选)" />';
    box.appendChild(div);
    const idx = GLOSS.terms.indexOf(t);
    div.querySelectorAll('[data-f]').forEach((el) => {
      el.oninput = () => {
        const f = el.dataset.f; const val = el.value;
        if (f === 'aliases') t.aliases = val.split(',').map((s) => s.trim()).filter(Boolean);
        else t[f] = val;
      };
    });
    div.querySelector('.kb-del').onclick = () => {
      if (!confirm('确认删除术语「' + (t.term || '') + '」？')) return;
      if (idx >= 0) GLOSS.terms.splice(idx, 1);
      renderGlossary();
    };
  });
}
$('#kbSearch').oninput = renderGlossary;
$('#kbCatFilter').onchange = renderGlossary;
$('#btnKbAdd').onclick = () => {
  GLOSS.terms.unshift({ term: '新术语', category: '', definition: '', aliases: [] });
  $('#kbSearch').value = ''; $('#kbCatFilter').value = '';
  renderGlossary();
  const first = document.querySelector('#glossary .kb-item .kb-term');
  if (first) first.focus();
};
$('#btnKbSave').onclick = async () => {
  const terms = GLOSS.terms.map((t) => ({
    term: (t.term || '').trim(),
    category: (t.category || '').trim(),
    definition: (t.definition || '').trim(),
    aliases: Array.isArray(t.aliases) ? t.aliases.map((s) => String(s).trim()).filter(Boolean) : String(t.aliases || '').split(',').map((s) => s.trim()).filter(Boolean),
  })).filter((t) => t.term);
  const r = await fetch('/api/glossary', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: GLOSS.version || 1, terms }) });
  if (r.ok) { alert('知识库已保存 ✅'); await loadGlossary(); }
  else alert('保存失败：' + (await r.text()));
};
$('#btnKbPreview').onclick = () => {
  const overlay = document.createElement('div'); overlay.className = 'kb-overlay';
  const modal = document.createElement('div'); modal.className = 'kb-modal';
  modal.innerHTML = '<div class="kb-modal-h"><strong>名片卡预览</strong><button class="kb-close">✕ 关闭</button></div><div class="kb-modal-b"></div>';
  const body = modal.querySelector('.kb-modal-b');
  GLOSS.terms.forEach((t) => {
    if (!t.term) return;
    const pill = document.createElement('span'); pill.className = 'kb-pill'; pill.textContent = t.term;
    const card = document.createElement('div'); card.className = 'kb-card'; card.style.display = 'none';
    card.innerHTML = '<div class="kb-card-cat">' + escapeHtml(t.category || '未分类') + '</div>' +
                     '<div class="kb-card-def">' + escapeHtml(t.definition) + '</div>' +
                     ((t.aliases || []).length ? '<div class="kb-card-alias">别名：' + escapeHtml((t.aliases || []).join('、')) + '</div>' : '');
    pill.onclick = () => { card.style.display = card.style.display === 'none' ? 'block' : 'none'; };
    body.appendChild(pill); body.appendChild(card);
  });
  modal.querySelector('.kb-close').onclick = () => overlay.remove();
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.appendChild(modal); document.body.appendChild(overlay);
};
async function loadAlerts() {
  const list = await (await fetch('/api/alerts')).json();
  const box = $('#alerts');
  if (!list.length) { box.innerHTML = '<div class="small">暂无快报（运行「立即检查」或等定时任务产生）。</div>'; return; }
  box.innerHTML = '';
  const color = { 严重: '#dc2626', 高危: '#ea580c', 关注: '#2563eb', 中危: '#d97706', 低危: '#16a34a' };
  list.slice(0, 40).forEach((a) => {
    const div = document.createElement('div'); div.className = 'kb-item';
    const t = a.ts ? new Date(a.ts).toLocaleString('zh-CN') : '';
    const badge = '<span class="pill" style="background:' + (color[a.level] || '#64748b') + '22;color:' + (color[a.level] || '#64748b') + '">' + (a.level || '未知') + '</span>';
    const src = '<span class="pill">' + (a.source || '') + '</span>';
    const link = a.url ? ' <a href="' + a.url + '" target="_blank" style="color:var(--accent)">来源</a>' : '';
    div.innerHTML = badge + ' ' + src + ' <strong style="margin-left:6px">' + escapeHtml(a.title || a.id || '') + '</strong>' +
      '<div class="small" style="margin-top:4px">' + escapeHtml(a.detail || '') + link + (t ? ' · ' + t : '') + '</div>';
    box.appendChild(div);
  });
}
$('#btnAlert').onclick = async () => {
  $('#alertStatus').textContent = '检查中…';
  const r = await fetch('/api/alert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const j = await r.json();
  $('#alertStatus').textContent = '完成（' + ((j.output || '').split('\n').filter((l) => l.includes('[alert]')).pop() || '') + '）';
  loadAlerts();
};
async function loadWeekly() {
  const list = await (await fetch('/api/weekly')).json();
  const box = $('#weekly');
  if (!list.length) { box.innerHTML = '<span class="small">暂无周报（点「生成周报」聚合最近 7 天）。</span>'; return; }
  box.innerHTML = '';
  list.slice(0, 20).forEach((d) => {
    const a = document.createElement('a'); a.href = '#'; a.textContent = d.id + '  (' + (d.size / 1024).toFixed(1) + ' KB)';
    a.onclick = async (e) => { e.preventDefault(); const r = await fetch('/api/weeklymd/' + d.id); $('#weeklyView').style.display = 'block'; $('#weeklyView').textContent = await r.text(); };
    const a2 = document.createElement('a'); a2.href = '/api/weekly-html/' + d.id; a2.target = '_blank'; a2.textContent = '图表版'; a2.style.marginLeft = '10px';
    const p = document.createElement('div'); p.appendChild(a); p.appendChild(a2); box.appendChild(p);
  });
}
$('#btnWeekly').onclick = async () => {
  $('#weeklyStatus').textContent = '生成中…';
  const r = await fetch('/api/weekly', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const j = await r.json();
  $('#weeklyStatus').textContent = '完成（' + ((j.output || '').split('\n').filter((l) => l.includes('[weekly]')).pop() || '') + '）';
  loadWeekly();
};
async function loadProcessed() {
  const list = await (await fetch('/api/process')).json();
  const box = $('#processed');
  if (!list.length) { box.innerHTML = '<span class="small">暂无加工简报（点「加工今天」生成）。</span>'; return; }
  box.innerHTML = '';
  list.slice(0, 20).forEach((d) => {
    const a = document.createElement('a'); a.href = '#'; a.textContent = d.id + '  (' + (d.size / 1024).toFixed(1) + ' KB)';
    a.onclick = async (e) => { e.preventDefault(); const r = await fetch('/api/process/' + d.id); $('#processView').style.display = 'block'; $('#processView').textContent = await r.text(); };
    const a2 = document.createElement('a'); a2.href = '/api/process-json/' + d.id; a2.target = '_blank'; a2.textContent = 'JSON'; a2.style.marginLeft = '10px';
    const p = document.createElement('div'); p.appendChild(a); p.appendChild(a2); box.appendChild(p);
  });
}
$('#btnProcess').onclick = async () => {
  $('#processStatus').textContent = '加工中…';
  const r = await fetch('/api/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const j = await r.json();
  $('#processStatus').textContent = '完成（' + ((j.output || '').split('\n').filter((l) => l.includes('[process]')).pop() || '') + '）';
  loadProcessed();
};

// ── C. 数据源健康卡片 ──
async function loadHealth() {
  const box = $('#health');
  try {
    const h = await (await fetch('/api/health')).json();
    const entries = Object.entries(h.health || {});
    if (!entries.length) { box.innerHTML = '<span class="small">暂无源健康记录（运行一次采集后生成）。</span>'; return; }
    box.innerHTML = '';
    const threshold = h.threshold || 3;
    for (const [id, st] of entries) {
      const fails = st.fails || 0;
      const today = (h.today && h.today[id]) || st.status || '';
      let cls = 'c-green', label = '正常';
      if (fails > 0 && fails < threshold) { cls = 'c-yellow'; label = '今日失败'; }
      else if (fails >= threshold) { cls = 'c-red'; label = '连续失联 ' + fails + ' 次'; }
      const div = document.createElement('div'); div.className = 'kb-item';
      div.innerHTML = '<span class="pill ' + cls + '">' + label + '</span> <b>' + id + '</b> <span class="small">' + escapeHtml(String(today).slice(0, 60)) + '</span>';
      box.appendChild(div);
    }
  } catch (e) {
    box.innerHTML = '<span class="small">读取源健康失败：' + escapeHtml(e.message || e) + '</span>';
  }
}
$('#btnHealth').onclick = () => { $('#healthStatus').textContent = '刷新中…'; loadHealth().then(() => $('#healthStatus').textContent = '已刷新'); };

load();
</script>
</body>
</html>`;
}

// ── 路由 ──
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlPage());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const cfg = await readConfig();
      return sendJson(res, cfg ? 200 : 500, cfg || { error: 'config missing' });
    }
    if (req.method === 'POST' && url.pathname === '/api/config') {
      let body = '';
      for await (const c of req) body += c;
      const parsed = JSON.parse(body);
      const saved = await saveConfig(parsed);
      return sendJson(res, 200, saved);
    }
    if (req.method === 'GET' && url.pathname === '/api/digests') {
      return sendJson(res, 200, await listDigests());
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/digest/')) {
      const date = url.pathname.split('/').pop();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { error: 'bad date' });
      const file = resolve(projectRoot, 'data', 'daily-brief', `${date}.md`);
      try {
        const txt = await readFile(file, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(txt);
      } catch {
        return sendJson(res, 404, { error: 'not found' });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      let body = '';
      for await (const c of req) body += c;
      let opts = {};
      try { opts = JSON.parse(body || '{}'); } catch { /* ignore */ }
      const result = await runCollect(opts);
      return sendJson(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname === '/api/glossary') {
      const g = await readGlossary();
      return sendJson(res, 200, g || { version: 1, terms: [] });
    }
    if (req.method === 'POST' && url.pathname === '/api/glossary') {
      let body = '';
      for await (const c of req) body += c;
      let term;
      try {
        term = JSON.parse(body);
      } catch {
        return sendJson(res, 400, { error: 'bad json' });
      }
      if (!term || !term.term || !term.definition) return sendJson(res, 400, { error: '需要 term 与 definition' });
      const g = (await readGlossary()) || { version: 1, terms: [] };
      if (!Array.isArray(g.terms)) g.terms = [];
      const exists = g.terms.find((t) => (t.term || '').toLowerCase() === term.term.toLowerCase());
      if (exists) {
        exists.definition = term.definition;
        if (term.category) exists.category = term.category;
        if (Array.isArray(term.aliases)) exists.aliases = term.aliases;
      } else {
        g.terms.push({
          term: term.term,
          definition: term.definition,
          category: term.category || '',
          aliases: Array.isArray(term.aliases) ? term.aliases : [],
        });
      }
      await saveGlossary(g);
      return sendJson(res, 200, g);
    }
    if (req.method === 'PUT' && url.pathname === '/api/glossary') {
      let body = '';
      for await (const c of req) body += c;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        return sendJson(res, 400, { error: 'bad json' });
      }
      if (!parsed || !Array.isArray(parsed.terms)) return sendJson(res, 400, { error: '需要 { terms: [...] }' });
      const seen = new Set();
      const terms = [];
      for (const t of parsed.terms) {
        if (!t || typeof t !== 'object') continue;
        const term = String(t.term || '').trim();
        const definition = String(t.definition || '').trim();
        if (!term) continue;
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const aliases = Array.isArray(t.aliases)
          ? t.aliases.map((s) => String(s).trim()).filter(Boolean)
          : String(t.aliases || '').split(',').map((s) => s.trim()).filter(Boolean);
        terms.push({ term, category: String(t.category || '').trim(), definition, aliases });
      }
      const g = { version: parsed.version || 1, terms };
      await saveGlossary(g);
      return sendJson(res, 200, g);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/digest-html/')) {
      const date = url.pathname.split('/').pop();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { error: 'bad date' });
      const file = resolve(projectRoot, 'data', 'daily-brief', `${date}.html`);
      try {
        const txt = await readFile(file, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(txt);
      } catch {
        return sendJson(res, 404, { error: 'HTML 版不存在，请先运行采集生成' });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/weekly') {
      return sendJson(res, 200, await listWeekly());
    }
    if (req.method === 'POST' && url.pathname === '/api/weekly') {
      const result = await runScript('daily-brief-weekly.mjs', ['--force']);
      return sendJson(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/weeklymd/')) {
      const id = url.pathname.split('/').pop();
      if (!/^\d{4}-W\d{2}$/.test(id)) return sendJson(res, 400, { error: 'bad id' });
      const file = resolve(projectRoot, 'data', 'daily-brief', 'weekly', `${id}.md`);
      try {
        const txt = await readFile(file, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(txt);
      } catch {
        return sendJson(res, 404, { error: 'not found' });
      }
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/weekly-html/')) {
      const id = url.pathname.split('/').pop();
      if (!/^\d{4}-W\d{2}$/.test(id)) return sendJson(res, 400, { error: 'bad id' });
      const file = resolve(projectRoot, 'data', 'daily-brief', 'weekly', `${id}.html`);
      try {
        const txt = await readFile(file, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(txt);
      } catch {
        return sendJson(res, 404, { error: 'HTML 版不存在，请先生成周报' });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/alerts') {
      return sendJson(res, 200, await readAlerts());
    }
    if (req.method === 'POST' && url.pathname === '/api/alert') {
      const result = await runScript('daily-brief-alert.mjs', []);
      return sendJson(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname === '/api/process') {
      return sendJson(res, 200, await listProcessed());
    }
    if (req.method === 'POST' && url.pathname === '/api/process') {
      const result = await runScript('daily-brief-process.mjs', ['--force']);
      return sendJson(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/process/')) {
      const id = url.pathname.split('/').pop();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(id)) return sendJson(res, 400, { error: 'bad date' });
      const file = resolve(projectRoot, 'data', 'daily-brief', `${id}.processed.md`);
      try {
        const txt = await readFile(file, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(txt);
      } catch {
        return sendJson(res, 404, { error: '加工简报不存在，请先点「加工今天」' });
      }
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/process-json/')) {
      const id = url.pathname.split('/').pop();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(id)) return sendJson(res, 400, { error: 'bad date' });
      const j = await readProcessedJson(id);
      if (!j) return sendJson(res, 404, { error: 'not found' });
      return sendJson(res, 200, j);
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      const cfg = await readConfig();
      const outBase = (cfg && cfg.settings && cfg.settings.outputDir) || 'data/daily-brief';
      const briefDir = resolve(projectRoot, outBase);
      const health = {};
      try {
        Object.assign(health, JSON.parse(await readFile(resolve(briefDir, 'source-health.json'), 'utf8')));
      } catch {}
      const today = new Date().toISOString().slice(0, 10);
      const todaySrc = {};
      try {
        const d = JSON.parse(await readFile(resolve(briefDir, `${today}.json`), 'utf8'));
        for (const t of d.topics || []) todaySrc[t.id] = t.source;
      } catch {}
      const threshold = (cfg && cfg.alert && cfg.alert.sourceFailThreshold) || 3;
      return sendJson(res, 200, { health, today: todaySrc, threshold });
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (e) {
    sendJson(res, 500, { error: String(e && e.message) });
  }
});

server.listen(PORT, () => {
  console.log(`[daily-brief-dashboard] 面板已启动 → http://localhost:${PORT}`);
  console.log(`[daily-brief-dashboard] 配置: ${CONFIG_PATH}`);
});
