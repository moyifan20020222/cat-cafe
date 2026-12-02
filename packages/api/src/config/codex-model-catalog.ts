import { spawn } from 'node:child_process';
import { normalizeModelSlug } from '@cat-cafe/shared';
import { resolveCliCommand } from '../utils/cli-resolve.js';
import { resolveWindowsSpawnPlan } from '../utils/cli-spawn-win.js';

const CATALOG_TTL_MS = 5 * 60 * 1000;
const FAILED_REFRESH_TTL_MS = 30 * 1000;
const COMMAND_TIMEOUT_MS = 8_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const REASONING_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

export interface CodexModelCatalogEntry {
  slug: string;
  displayName: string;
  defaultReasoningLevel?: string;
  supportedReasoningLevels: string[];
}

export interface CodexModelCatalogResponse {
  provider: 'codex';
  source: 'codex-cli' | 'template-fallback';
  freshness: 'fresh' | 'stale' | 'fallback';
  cliVersion?: string;
  fetchedAt?: string;
  warning?: string;
  models: CodexModelCatalogEntry[];
}

export interface CodexModelCatalogFallback {
  defaultModel?: string;
  models: string[];
}

/** Use only exact CLI metadata; a template suggestion makes no capability claim. */
export function findCodexReasoningLevels(
  catalog: Pick<CodexModelCatalogResponse, 'source' | 'models'>,
  model: string,
): readonly string[] | undefined {
  if (catalog.source !== 'codex-cli') return undefined;
  const slug = normalizeModelSlug(model);
  return catalog.models.find((entry) => normalizeModelSlug(entry.slug) === slug)?.supportedReasoningLevels;
}

export async function resolveCodexReasoningLevels(model: string): Promise<readonly string[] | undefined> {
  const capability = await resolveCodexReasoningCapabilities(model);
  return capability.freshness === 'fresh' ? capability.levels : undefined;
}

export interface CodexReasoningCapabilities {
  levels?: readonly string[];
  freshness: 'fresh' | 'stale' | 'fallback' | 'unknown-model';
}

export function projectCodexReasoningCapabilities(
  catalog: CodexModelCatalogResponse,
  model: string,
): CodexReasoningCapabilities {
  const levels = findCodexReasoningLevels(catalog, model);
  return {
    levels,
    freshness: catalog.source !== 'codex-cli' ? 'fallback' : levels === undefined ? 'unknown-model' : catalog.freshness,
  };
}

export async function resolveCodexReasoningCapabilities(model: string): Promise<CodexReasoningCapabilities> {
  return projectCodexReasoningCapabilities(await codexModelCatalogService.getCatalog({ models: [] }), model);
}

interface CatalogDependencies {
  resolveCommand?: () => string | null;
  runCommand?: (command: string, args: readonly string[]) => Promise<string>;
  now?: () => number;
  ttlMs?: number;
  failedRefreshTtlMs?: number;
}

interface LoadedCatalog {
  command: string;
  loadedAt: number;
  fetchedAt: string;
  cliVersion?: string;
  models: CodexModelCatalogEntry[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseModelEntry(value: unknown): CodexModelCatalogEntry | null {
  const record = asRecord(value);
  if (!record) return null;

  const slug = typeof record.slug === 'string' ? record.slug.trim() : '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(slug)) return null;
  if (record.visibility === 'hide' || record.visibility === 'hidden' || record.supported_in_api === false) return null;

  const displayName = typeof record.display_name === 'string' ? record.display_name.trim().slice(0, 160) : slug;
  const rawDefault = typeof record.default_reasoning_level === 'string' ? record.default_reasoning_level : undefined;
  const defaultReasoningLevel = rawDefault && REASONING_LEVELS.has(rawDefault) ? rawDefault : undefined;
  const supportedReasoningLevels = Array.isArray(record.supported_reasoning_levels)
    ? record.supported_reasoning_levels
        .map((level) => asRecord(level)?.effort)
        .filter((effort): effort is string => typeof effort === 'string' && REASONING_LEVELS.has(effort))
    : [];

  return {
    slug,
    displayName: displayName || slug,
    ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
    supportedReasoningLevels: [...new Set(supportedReasoningLevels)],
  };
}

/** Parse the CLI catalog and intentionally project away instructions and other raw metadata. */
export function parseCodexModelCatalog(input: unknown): CodexModelCatalogEntry[] {
  let value = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input) as unknown;
    } catch {
      throw new Error('Codex CLI returned invalid model catalog JSON');
    }
  }

  const root = asRecord(value);
  if (!root || !Array.isArray(root.models)) throw new Error('Codex CLI model catalog has an unsupported shape');

  const seen = new Set<string>();
  const models: CodexModelCatalogEntry[] = [];
  for (const candidate of root.models) {
    const model = parseModelEntry(candidate);
    if (!model || seen.has(model.slug)) continue;
    seen.add(model.slug);
    models.push(model);
  }

  if (models.length === 0) throw new Error('Codex CLI model catalog contains no selectable models');
  return models;
}

function parseCliVersion(output: string): string | undefined {
  const normalized = output.trim().slice(0, 200);
  const match = normalized.match(/\bcodex-cli\s+([^\s]+)/i);
  return match?.[1] ?? (normalized || undefined);
}

function makeFallback(fallback: CodexModelCatalogFallback): CodexModelCatalogResponse {
  const seen = new Set<string>();
  const models = fallback.models
    .filter((slug) => /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(slug))
    .filter((slug) => {
      if (seen.has(slug)) return false;
      seen.add(slug);
      return true;
    })
    .map((slug) => ({ slug, displayName: slug, supportedReasoningLevels: [] }));

  if (
    fallback.defaultModel &&
    /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(fallback.defaultModel) &&
    !seen.has(fallback.defaultModel)
  ) {
    models.unshift({ slug: fallback.defaultModel, displayName: fallback.defaultModel, supportedReasoningLevels: [] });
  }

  return {
    provider: 'codex',
    source: 'template-fallback',
    freshness: 'fallback',
    warning: 'Codex CLI model catalog is unavailable; showing template suggestions.',
    models,
  };
}

async function runCodexCommand(command: string, args: readonly string[]): Promise<string> {
  const plan =
    process.platform === 'win32'
      ? resolveWindowsSpawnPlan(command, args)
      : { command, args: [...args], mode: 'native-exe' as const };

  return await new Promise<string>((resolve, reject) => {
    let stdoutBytes = 0;
    const stdout: Buffer[] = [];
    const child = spawn(plan.command, plan.args, {
      ...(plan.shell !== undefined ? { shell: plan.shell } : {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let settled = false;
    const finish = (error?: Error, value?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value ?? '');
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Codex CLI model catalog command timed out'));
    }, COMMAND_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buffer.byteLength;
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        child.kill();
        finish(new Error('Codex CLI model catalog output exceeded the size limit'));
        return;
      }
      stdout.push(buffer);
    });
    child.once('error', () => finish(new Error('Unable to start Codex CLI model catalog command')));
    child.once('close', (code) => {
      if (code !== 0) {
        finish(new Error(`Codex CLI model catalog command exited with code ${String(code)}`));
        return;
      }
      finish(undefined, Buffer.concat(stdout).toString('utf8'));
    });
  });
}

export function createCodexModelCatalogService(dependencies: CatalogDependencies = {}) {
  const resolveCommand = dependencies.resolveCommand ?? (() => resolveCliCommand('codex'));
  const runCommand = dependencies.runCommand ?? runCodexCommand;
  const now = dependencies.now ?? Date.now;
  const ttlMs = dependencies.ttlMs ?? CATALOG_TTL_MS;
  const failedRefreshTtlMs = dependencies.failedRefreshTtlMs ?? FAILED_REFRESH_TTL_MS;

  let lastGood: LoadedCatalog | undefined;
  let lastFailure: { command: string; at: number } | undefined;
  let inFlight: { command: string; promise: Promise<LoadedCatalog> } | undefined;

  const toResponse = (catalog: LoadedCatalog, freshness: 'fresh' | 'stale', warning?: string) => ({
    provider: 'codex' as const,
    source: 'codex-cli' as const,
    freshness,
    ...(catalog.cliVersion ? { cliVersion: catalog.cliVersion } : {}),
    fetchedAt: catalog.fetchedAt,
    ...(warning ? { warning } : {}),
    models: catalog.models,
  });

  return {
    async getCatalog(fallback: CodexModelCatalogFallback): Promise<CodexModelCatalogResponse> {
      let command: string | null;
      try {
        command = resolveCommand();
      } catch {
        command = null;
      }
      if (!command) return makeFallback(fallback);

      const currentTime = now();
      if (lastGood?.command === command && currentTime - lastGood.loadedAt < ttlMs) {
        return toResponse(lastGood, 'fresh');
      }
      if (lastFailure?.command === command && currentTime - lastFailure.at < failedRefreshTtlMs) {
        return lastGood?.command === command
          ? toResponse(lastGood, 'stale', 'Codex CLI model catalog refresh failed; showing the last known catalog.')
          : makeFallback(fallback);
      }

      let promise: Promise<LoadedCatalog>;
      if (inFlight?.command === command) {
        promise = inFlight.promise;
      } else {
        promise = (async () => {
          const [versionOutput, modelOutput] = await Promise.all([
            runCommand(command as string, ['--version']),
            runCommand(command as string, ['debug', 'models']),
          ]);
          const models = parseCodexModelCatalog(modelOutput);
          const fetchedAtMs = now();
          return {
            command: command as string,
            loadedAt: fetchedAtMs,
            fetchedAt: new Date(fetchedAtMs).toISOString(),
            cliVersion: parseCliVersion(versionOutput),
            models,
          };
        })();
        inFlight = { command, promise };
      }

      try {
        const loaded = await promise;
        if (loaded.command === command) {
          lastGood = loaded;
          lastFailure = undefined;
        }
        return toResponse(loaded, 'fresh');
      } catch {
        lastFailure = { command, at: now() };
        return lastGood?.command === command
          ? toResponse(lastGood, 'stale', 'Codex CLI model catalog refresh failed; showing the last known catalog.')
          : makeFallback(fallback);
      } finally {
        if (inFlight?.promise === promise) inFlight = undefined;
      }
    },
  };
}

export const codexModelCatalogService = createCodexModelCatalogService();
