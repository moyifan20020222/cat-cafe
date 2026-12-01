#!/usr/bin/env node
// dependency-vet: 无依赖取数脚本（Node 22+ 自带 fetch）。
// 用途：拉取 PyPI / npm / Maven 的元数据，输出五轴原始信号 JSON。
// 判定（红灯 / Verdict）由 agent 基于 SKILL.md 给出，本脚本只取数。
//
// 用法：
//   node vet_package.mjs pypi <name>
//   node vet_package.mjs npm  <name>
//   node vet_package.mjs maven <groupId> <artifactId>
//
// 退出码：0 = 取数成功；2 = 参数错误；3 = 取数失败（包不存在 / 网络 / 非官方域）。

const OFFICIAL = {
  pypi: "https://pypi.org",
  npm: "https://registry.npmjs.org",
  maven: "https://search.maven.org",
};

function fail(code, message, extra = {}) {
  console.error(JSON.stringify({ ok: false, error: message, ...extra }));
  process.exit(code);
}

function fmtDate(iso) {
  return iso ? new Date(iso).toISOString().slice(0, 10) : null;
}

const FETCH_TIMEOUT_MS = 10_000;

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function vetPypi(name) {
  const data = await fetchJson(`${OFFICIAL.pypi}/pypi/${encodeURIComponent(name)}/json`);
  const info = data.info || {};
  const versions = Object.values(data.releases || {}).flat();
  const times = versions.map((v) => v.upload_time_iso_8601).filter(Boolean).sort();
  return {
    ecosystem: "pypi",
    name: info.name,
    found: true,
    official_source: true,
    latest_version: info.version ?? null,
    first_publish: times.length ? fmtDate(times[0]) : null,
    last_publish: times.length ? fmtDate(times[times.length - 1]) : null,
    version_count: times.length,
    maintainers: [info.maintainer, info.author].filter(Boolean),
    repository: (info.project_urls && (info.project_urls.Source || info.project_urls.source)) || null,
    provenance: "pypi 无统一 provenance 字段；缺失记为弱信号",
    note: "下载量需走 pypistats.org（相对量级参考）",
  };
}

async function vetNpm(name) {
  const data = await fetchJson(`${OFFICIAL.npm}/${encodeURIComponent(name)}`);
  const latest = (data["dist-tags"] && data["dist-tags"].latest) || null;
  const latestVer = (data.versions && latest && data.versions[latest]) || {};
  const repoUrl =
    (typeof data.repository === "string" && data.repository) ||
    (data.repository && data.repository.url) || null;
  let downloads = null;
  try {
    const dl = await fetchJson(`https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(name)}`);
    downloads = dl.downloads ?? null;
  } catch {
    downloads = null; // 下载量失败不致命
  }
  return {
    ecosystem: "npm",
    name: data.name,
    found: true,
    official_source: true,
    latest_version: latest,
    first_publish: data.time && data.time.created ? fmtDate(data.time.created) : null,
    last_publish: data.time && data.time.modified ? fmtDate(data.time.modified) : null,
    version_count: data.time ? Object.keys(data.time).filter((k) => k !== "created" && k !== "modified").length : null,
    maintainers: Array.isArray(data.maintainers) ? data.maintainers.map((m) => m.name) : [],
    repository: repoUrl,
    integrity: (latestVer.dist && latestVer.dist.integrity) || null,
    install_scripts: latestVer.scripts || null,
    downloads_last_week: downloads,
    provenance: "provenance 走 /-/npm/v1/attestations/{name}@{version}（弱信号）",
  };
}

async function vetMaven(groupId, artifactId) {
  const q = `g:"${groupId}" AND a:"${artifactId}"`;
  const url = `https://search.maven.org/solrsearch/select?q=${encodeURIComponent(q)}&core=gav&rows=10&wt=json`;
  const data = await fetchJson(url);
  const docs = (data.response && data.response.docs) || [];
  if (!docs.length) throw new Error(`Maven Central 未找到 ${groupId}:${artifactId}`);
  const timestamps = docs.map((d) => d.timestamp).filter(Boolean).sort((a, b) => a - b);
  const latestDoc = docs.find((d) => d.latestVersion) || docs[0];
  return {
    ecosystem: "maven",
    name: `${groupId}:${artifactId}`,
    found: true,
    official_source: true,
    latest_version: latestDoc.latestVersion || null,
    first_publish: timestamps.length ? fmtDate(new Date(timestamps[0]).toISOString()) : null,
    last_publish: timestamps.length ? fmtDate(new Date(timestamps[timestamps.length - 1]).toISOString()) : null,
    version_count: docs.length,
    group_id: latestDoc.g || null,
    artifact_id: latestDoc.a || null,
    packaging: latestDoc.p || null,
    provenance: "校验 .jar.sha1 / .asc（GPG 签名）；group 拼写须与官方一致（typosquat 常用相似 groupId）",
  };
}

async function main() {
  const [ecosystem, arg1, arg2] = process.argv.slice(2);
  if (!ecosystem || !arg1 || (ecosystem === "maven" && !arg2)) {
    fail(2, "用法: vet_package.mjs <pypi|npm|maven> <name>  或  vet_package.mjs maven <groupId> <artifactId>");
  }
  let result;
  try {
    if (ecosystem === "pypi") result = await vetPypi(arg1);
    else if (ecosystem === "npm") result = await vetNpm(arg1);
    else if (ecosystem === "maven") result = await vetMaven(arg1, arg2);
    else fail(2, `未知 ecosystem: ${ecosystem}（支持 pypi / npm / maven）`);
  } catch (err) {
    fail(3, `取数失败: ${err.message}`, { ecosystem });
  }
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

main();
