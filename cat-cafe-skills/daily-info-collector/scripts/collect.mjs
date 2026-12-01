#!/usr/bin/env node
// daily-info-collector: 无依赖取数脚本（Node 22+ 自带 fetch）。
// 用途：拉取 NVD CVE（按关键词 + 当天发布窗）与 Steam 新闻（按 appid）。
// WebSearch 部分由 Agent 直接调用，不进本脚本。
//
// 用法：
//   node collect.mjs nvd <keyword> <YYYY-MM-DD>
//   node collect.mjs steam <appid> [count]
//
// 退出码：0 = 取数成功；2 = 参数错误；3 = 取数失败（限流/超时/网络）。

const FETCH_TIMEOUT_MS = 10_000;

function fail(code, message, extra = {}) {
  console.error(JSON.stringify({ ok: false, error: message, ...extra }));
  process.exit(code);
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", ...(process.env.NVD_API_KEY ? { apiKey: process.env.NVD_API_KEY } : {}) },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

// NVD：按关键词 + 当天（UTC 全天）发布窗拉 CVE
async function collectNvd(keyword, date) {
  const start = `${date}T00:00:00.000Z`;
  const end = `${date}T23:59:59.999Z`;
  const base = "https://services.nvd.nist.gov/rest/json/cves/2.0";
  const qs = new URLSearchParams({
    pubStartDate: start,
    pubEndDate: end,
    keywordSearch: keyword,
    resultsPerPage: "200",
  });
  const data = await fetchJson(`${base}?${qs.toString()}`);
  const list = (data.vulnerabilities || []).map((v) => {
    const cve = v.cve || {};
    const cvss =
      (cve.metrics && cve.metrics.cvssMetricV31 && cve.metrics.cvssMetricV31[0] && cve.metrics.cvssMetricV31[0].cvssData) ||
      (cve.metrics && cve.metrics.cvssMetricV30 && cve.metrics.cvssMetricV30[0] && cve.metrics.cvssMetricV30[0].cvssData) ||
      (cve.metrics && cve.metrics.cvssMetricV2 && cve.metrics.cvssMetricV2[0] && cve.metrics.cvssMetricV2[0].cvssData) ||
      null;
    const desc = (cve.descriptions || []).find((d) => d.lang === "en") || (cve.descriptions || [])[0];
    return {
      id: cve.id,
      published: cve.published || null,
      lastModified: cve.lastModified || null,
      severity: cvss ? cvss.baseSeverity : null,
      baseScore: cvss ? cvss.baseScore : null,
      kev: Array.isArray(cve.tags) && cve.tags.includes("KEV"),
      description: desc ? desc.value : null,
    };
  });
  return { source: "nvd", keyword, dateWindow: [start, end], count: list.length, items: list };
}

// Steam：按 appid 拉最近 count 条新闻
async function collectSteam(appid, count) {
  const qs = new URLSearchParams({
    appid: String(appid),
    count: String(count || 5),
    maxlength: "300",
    format: "json",
  });
  const url = `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?${qs.toString()}`;
  const data = await fetchJson(url);
  const items = ((data.appnews && data.appnews.newsitems) || []).map((n) => ({
    appid: data.appnews.appid,
    gid: n.gid,
    title: n.title,
    url: n.url,
    author: n.author,
    date: n.date ? new Date(n.date * 1000).toISOString() : null,
    contents: n.contents,
  }));
  return { source: "steam", appid: Number(appid), count: items.length, items };
}

async function main() {
  const [cmd, arg1, arg2] = process.argv.slice(2);
  if (!cmd) fail(2, "用法: collect.mjs nvd <keyword> <YYYY-MM-DD>  或  collect.mjs steam <appid> [count]");
  let result;
  try {
    if (cmd === "nvd") {
      if (!arg1 || !arg2) fail(2, "nvd 需要 <keyword> 和 <YYYY-MM-DD>");
      result = await collectNvd(arg1, arg2);
    } else if (cmd === "steam") {
      if (!arg1) fail(2, "steam 需要 <appid>");
      result = await collectSteam(arg1, Number(arg2) || 5);
    } else {
      fail(2, `未知子命令: ${cmd}（支持 nvd / steam）`);
    }
  } catch (err) {
    fail(3, `取数失败: ${err.message}`, { cmd });
  }
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

main();
