/**
 * F-REVIEW Phase 2 (supply-chain, Node/npm): 依赖来源安全初判（Node 版）
 *
 * 背景：原 `PypiProvenance` 只覆盖 Python/PyPI，但 clowder-ai 本身是 pnpm 管理的
 * TS monorepo，真实 PR 的依赖是 `package.json` + lockfile，不是 Python 包。于是
 * supply-chain 检测在本项目自己的 PR 上基本不生效。本模块把同样的"下载量 / 首次上传
 * 时间 / 热门包名相似度"启发式搬到 npm registry，让检测在真实项目上真正可用。
 *
 * 与 `PypiProvenance` 完全同构：
 *   1) `extractNodeDeps(diff)` —— 纯函数，从 diff 新增行解析新增 npm 包名；
 *   2) `assessNpmProvenance(info, opts)` —— 纯函数，依据相似度 / 下载量 / 首传时间给风险；
 *   3) `fetchNpmPackageInfo(name, opts)` —— 经可注入 fetch 拉取 registry + downloads；
 *   4) `buildNpmDependencyReviewContext(diff, opts)` —— 编排，生成可注入 reviewer 的段落。
 *
 * 优雅降级：无网络 / 包不存在 / fetch 失败 → 退化为仅列出导入名、标注"无法核对"，不阻塞 review。
 * 注意：这只是**初步信号**，最终是否采纳依赖由 reviewer 结合代码用法决定（人类在环）。
 */

/** 归一化后的 npm 包元数据（供纯函数 `assessNpmProvenance` 评估）。 */
export interface NpmPackageInfo {
  name: string;
  version: string;
  /** 包首次发布时间（ISO 8601），来自 registry 的 `time.created`，用于"近期新建"信号。 */
  firstUploadIso?: string;
  /** 近 30 天下载量（best-effort，来自 api.npmjs.org）。 */
  recentDownloads?: number;
  /** 包名与某热门包近似（拼写劫持核心信号），由评估函数回填。 */
  similarToPopular?: string;
}

/** 可注入的 fetch（便于单测，不触网）。与全局 fetch 签名对齐。 */
export type FetchLike = (
  url: string,
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const NPM_REGISTRY = (name: string): string =>
  `https://registry.npmjs.org/${encodeURIComponent(name.toLowerCase())}`;
const NPM_DOWNLOADS = (name: string): string =>
  `https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(name.toLowerCase())}`;

/** 已知热门 npm 包（拼写劫持比对基准）。覆盖最常用的几个，足以命中常见 typo 变形。 */
export const POPULAR_NPM: string[] = [
  'react', 'react-dom', 'lodash', 'express', 'axios', 'chalk', 'commander', 'debug',
  'moment', 'webpack', 'babel', 'typescript', 'eslint', 'prettier', 'jest', 'vue',
  'next', '@types/node', '@babel/core', 'rimraf', 'glob', 'yargs', 'dotenv',
  'sequelize', 'mongoose', 'pg', 'socket.io', 'jsonwebtoken', 'bcrypt', 'stripe',
  'aws-sdk', 'firebase', 'tailwindcss', 'd3', 'three', 'redux', 'vuex', 'pinia',
  'vite', 'rollup', 'esbuild', 'tslib', 'semver', 'minimatch', 'async', 'qs',
  'body-parser', 'cors', 'helmet', 'passport', 'nodemailer', 'sharp', 'pdfkit',
];

/** 把包名归一为 scope 形式（@scope/name 保留两级，否则取顶层）。 */
export function normalizeScope(name: string): string {
  return name.startsWith('@')
    ? name.split('/').slice(0, 2).join('/')
    : name.split('/')[0];
}

/**
 * 纯函数：从 diff 文本解析新增（`+` 行）的 npm 包名，去重返回。
 * 支持两类信号：
 *   1) `package.json` 依赖块内新增声明（`"lodash": "^4.17"`）—— 仅当处于
 *      dependencies / devDependencies / peerDependencies / optionalDependencies 块内；
 *   2) 包管理器命令（`npm/pnpm/yarn/bun add <pkg>`）中出现的包名。
 * 不扫描 lockfile 内部（仅作初步信号）；上下文行与删除行忽略。
 */
export function extractNodeDeps(diff: string): string[] {
  const names = new Set<string>();
  let inDepBlock = false;
  for (const raw of diff.split('\n')) {
    // 统一 diff 内容行以 '+'(新增) / '-'(删除) / ' '(上下文) 开头；其余为元信息
    // 行（@@、+++ / ---、diff --git、\ No newline 等），直接跳过。
    // 关键：依赖块的开/闭往往是上下文行（如 `"dependencies": {` 与 `}`），
    // 必须用所有内容行跟踪 inDepBlock；但**只从新增行提取**依赖名——上下文行
    // 与删除行中的既有声明一律忽略（避免对"保持/移除"的包重复告警）。
    let line: string;
    if (raw.startsWith('+') || raw.startsWith('-') || raw.startsWith(' ')) {
      line = raw.slice(1).trim();
    } else {
      continue; // 元信息行
    }
    if (!line || line.startsWith('#')) continue;

    if (/^"(?:devDependencies|dependencies|peerDependencies|optionalDependencies)":\s*\{/.test(line)) {
      inDepBlock = true;
      continue;
    }
    if (inDepBlock && /^\}/.test(line)) {
      inDepBlock = false;
      continue;
    }
    if (inDepBlock && raw.startsWith('+')) {
      const dep = /^"(@?[a-z0-9][\w./@-]*)":/.exec(line);
      if (dep) names.add(normalizeScope(dep[1]));
      continue;
    }

    // 包管理器命令：`npm/pnpm/yarn/bun add|install|i <pkg>`（仅新增行）
    if (raw.startsWith('+')) {
      const m = /(?:npm|pnpm|yarn|bun)\s+(?:add|install|i)\b/i.exec(line);
      if (m) {
        const rest = line.slice(m[0].length).trim();
        for (const tok of rest.split(/\s+/)) {
          if (tok.startsWith('-')) continue;
          if (/^[@a-z0-9][\w./@-]*$/.test(tok)) {
            names.add(normalizeScope(tok));
            break;
          }
        }
      }
    }
  }
  return [...names];
}

export interface ProvenanceAssessment {
  risk: 'high' | 'medium' | 'low';
  reasons: string[];
}

export interface AssessOptions {
  /** 已知热门包名清单（拼写劫持比对基准）。 */
  popularNames?: string[];
  /** 低于此下载量视为"低下载量"，默认 1000。 */
  minDownloads?: number;
  /** 首次上传距今小于此天数视为"近期新建"，默认 30。 */
  maxAgeDays?: number;
  /** 注入用"当前时间"，便于单测。 */
  now?: Date;
}

/**
 * 纯函数：依据元数据给出伪造/拼写劫持风险。信号权重与 PyPI 版一致：
 * 包名近似热门包 → 直接 high；低下载量 → 至少 medium；近期新建 → 至少 medium；
 * 低下载量 + 近期新建 同时存在 → high。无任何异常 → low（仍标注需人工确认）。
 */
export function assessNpmProvenance(
  info: NpmPackageInfo,
  opts: AssessOptions = {},
): ProvenanceAssessment {
  const popularNames = opts.popularNames ?? POPULAR_NPM;
  const minDownloads = opts.minDownloads ?? 1000;
  const maxAgeDays = opts.maxAgeDays ?? 30;
  const now = opts.now ?? new Date();
  const reasons: string[] = [];
  let risk: 'high' | 'medium' | 'low' = 'low';

  const lower = info.name.toLowerCase();
  for (const pop of popularNames) {
    const popLower = pop.toLowerCase();
    if (popLower === lower) continue;
    const d = levenshtein(lower, popLower);
    const maxLen = Math.max(lower.length, popLower.length);
    if (d <= 2 && maxLen > 2) {
      info.similarToPopular = pop;
      reasons.push(`包名与热门包 "${pop}" 近似（编辑距离 ${d}），疑似拼写劫持`);
      risk = 'high';
      break;
    }
  }

  const lowDownloads = info.recentDownloads !== undefined && info.recentDownloads < minDownloads;
  if (lowDownloads) {
    reasons.push(`下载量极低（近 30 天 ≈ ${info.recentDownloads}）`);
    if (risk !== 'high') risk = 'medium';
  }

  if (info.firstUploadIso) {
    const ageDays = (now.getTime() - new Date(info.firstUploadIso).getTime()) / 86_400_000;
    if (!Number.isNaN(ageDays) && ageDays < maxAgeDays) {
      reasons.push(`包首次发布于 ${info.firstUploadIso.slice(0, 10)}（约 ${Math.floor(ageDays)} 天前，疑似新建）`);
      if (risk === 'low') risk = 'medium';
      if (risk === 'medium' && lowDownloads) risk = 'high';
    }
  }

  if (reasons.length === 0) reasons.push('元数据未见明显异常（仍需人工确认）');
  return { risk, reasons };
}

/**
 * 经可注入 fetch 拉取 npm 元数据；失败 / 包不存在返回 null（优雅降级）。
 * 下载量来自 api.npmjs.org（best-effort，失败则留空，不影响其余信号）。
 */
export async function fetchNpmPackageInfo(
  name: string,
  options: { fetchFn?: FetchLike } = {},
): Promise<NpmPackageInfo | null> {
  const doFetch = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike | undefined);
  if (!doFetch) return null;
  try {
    const res = await doFetch(NPM_REGISTRY(name));
    if (!res.ok) return null;
    const data = (await res.json()) as {
      name?: string;
      'dist-tags'?: { latest?: string };
      time?: Record<string, string>;
    };
    let recentDownloads: number | undefined;
    try {
      const sres = await doFetch(NPM_DOWNLOADS(name));
      if (sres.ok) {
        const sdata = (await sres.json()) as { downloads?: number };
        if (typeof sdata.downloads === 'number') recentDownloads = sdata.downloads;
      }
    } catch {
      /* 下载量非必需，忽略 */
    }
    return {
      name: String(data.name ?? name).toLowerCase(),
      version: String(data['dist-tags']?.latest ?? ''),
      firstUploadIso: typeof data.time?.created === 'string' ? data.time.created : undefined,
      recentDownloads,
    };
  } catch {
    return null;
  }
}

export interface DependencyReviewResult {
  /** 可直接注入 reviewer 猫上下文的 supply-chain 段落。 */
  depSection: string;
  /** 被判为高危的导入名。 */
  riskyImports: string[];
}

export interface BuildDepOptions extends AssessOptions {
  fetchFn?: FetchLike;
  /** 单 PR 最多核对的导入数，防网络放大。默认 30。 */
  maxImports?: number;
}

/**
 * 编排：解析导入 → 逐个核对 npm → 生成可注入 reviewer 的 supply-chain 段落。
 * 无导入返回 null；网络不可用 / 包不存在 → 退化为仅列出导入名并标注"无法核对"，仍返回段落。
 */
export async function buildNpmDependencyReviewContext(
  diff: string,
  options: BuildDepOptions = {},
): Promise<DependencyReviewResult | null> {
  const imports = extractNodeDeps(diff);
  if (imports.length === 0) return null;
  const capped = imports.slice(0, options.maxImports ?? 30);
  const risky: string[] = [];
  const lines: string[] = [
    '## 第三方依赖来源安全初判（supply-chain · npm）',
    '',
    '以下为本次 diff 新增的 npm 依赖，已对照 npm registry 官方元数据做伪造/拼写劫持初判：',
  ];
  for (const name of capped) {
    const info = await fetchNpmPackageInfo(name, { fetchFn: options.fetchFn });
    if (!info) {
      lines.push(`- \`${name}\`：无法核对（网络不可用 / 包不存在），请人工确认来源`);
      continue;
    }
    const a = assessNpmProvenance(info, options);
    const tag = a.risk === 'high' ? '**高危**' : a.risk === 'medium' ? '中危' : '低危';
    const meta = [
      info.recentDownloads !== undefined ? `下载≈${info.recentDownloads}` : '下载量未知',
      info.firstUploadIso ? `首传 ${info.firstUploadIso.slice(0, 10)}` : '首传未知',
    ].join('，');
    lines.push(`- \`${name}\`（${meta}）${tag}：${a.reasons.join('；')}`);
    if (a.risk === 'high') risky.push(name);
  }
  lines.push('');
  lines.push('（以上为初步判断，最终是否采纳依赖由 reviewer 结合代码用法决定；误报请人工复核）');
  return { depSection: lines.join('\n'), riskyImports: risky };
}

// 复用 PyPI 版的编辑距离实现，避免重复。
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[n];
}
