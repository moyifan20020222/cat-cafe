'use client';

/**
 * F302: the "relay console" view over the run ledger.
 *
 * One rule shapes the whole component: an absent number renders as "—", not 0.
 * `costUsd = 0` is a real (free) call; `null` means the provider never reported
 * one. Averaging those together is exactly the bug this dashboard exists to
 * expose, so the coverage line at the bottom always says how many rows are
 * missing what.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useCatData } from '@/hooks/useCatData';
import { resolveCatDisplayName } from '@/lib/cat-display-name';
import { apiFetch } from '@/utils/api-client';

interface LatencySummary {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  avg: number | null;
}

interface StatusCounts {
  total: number;
  succeeded: number;
  failed: number;
  canceled: number;
  canceledByUser: number;
  running: number;
  staleRunning: number;
  terminal: number;
  successRate: number | null;
}

interface OverviewBucket {
  bucketStart: number;
  runs: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  p95Ms: number | null;
}

interface OverviewGroup {
  key: string;
  provider: string | null;
  model: string | null;
  catId: string | null;
  runs: number;
  failed: number;
  successRate: number | null;
  latency: LatencySummary;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costCoveredRuns: number;
}

interface RecentRun {
  runId: string;
  catId: string;
  provider: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: string;
  terminalReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  costUsd: number | null;
  toolCallCount: number;
  toolErrorCount: number;
  toolWallMs: number;
  toolsScanned: boolean;
}

interface Overview {
  window: { from: number; to: number };
  bucketMs: number;
  status: StatusCounts;
  latency: LatencySummary;
  tokens: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    cacheReadShare: number | null;
  };
  cost: { totalUsd: number; avgUsdPerRun: number | null; coveredRuns: number };
  tools: { calls: number; errors: number; wallMs: number; errorRate: number | null };
  series: OverviewBucket[];
  byModel: OverviewGroup[];
  byCat: OverviewGroup[];
  failedReasons: Array<{ reason: string; count: number }>;
  recent: RecentRun[];
  coverage: {
    scanned: number;
    cap: number;
    truncated: boolean;
    missingUsage: number;
    missingCost: number;
    missingModel: number;
    missingDuration: number;
    staleRunning: number;
  };
  storeAvailable: boolean;
}

interface RunDetail {
  run: RecentRun & { usage: Record<string, number | undefined> | null };
  tools: Array<{
    seq: number;
    phase: string;
    name: string;
    ms: number | null;
    ok: number | boolean | null;
    resultChars: number | null;
    hits: number | null;
  }>;
}

const RANGES = [
  { hours: 1, label: '近 1 小时' },
  { hours: 6, label: '近 6 小时' },
  { hours: 24, label: '近 24 小时' },
  { hours: 168, label: '近 7 天' },
  { hours: 720, label: '近 30 天' },
] as const;

const DASH = '—';

function formatMs(ms: number | null): string {
  if (ms === null) return DASH;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatUsd(n: number | null): string {
  if (n === null) return DASH;
  if (n === 0) return '$0';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

function formatPercent(rate: number | null, digits = 1): string {
  if (rate === null) return DASH;
  return `${(rate * 100).toFixed(digits)}%`;
}

function formatClock(ts: number): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function formatDateTime(ts: number): string {
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day} ${formatClock(ts)}`;
}

function statusStyle(status: string): { color: string; label: string } {
  switch (status) {
    case 'succeeded':
      return { color: 'var(--semantic-success)', label: '成功' };
    case 'failed':
      return { color: 'var(--semantic-critical)', label: '失败' };
    case 'running':
      return { color: 'var(--semantic-info)', label: '进行中' };
    default:
      return { color: 'var(--cafe-muted)', label: '已取消' };
  }
}

export function LlmCallDashboard() {
  const { getCatById } = useCatData({ fetch: false });
  const [hours, setHours] = useState(24);
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, RunDetail>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/eval/overview?hours=${hours}&recent=25`);
      if (!res.ok) {
        setError(res.status === 503 ? '调用账本尚未初始化' : `读取失败 (${res.status})`);
        return;
      }
      setData((await res.json()) as Overview);
    } catch {
      setError('无法连接到服务器');
    } finally {
      setLoading(false);
    }
  }, [hours]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleRun = useCallback(
    async (runId: string) => {
      if (expanded === runId) {
        setExpanded(null);
        return;
      }
      setExpanded(runId);
      if (details[runId]) return;
      try {
        const res = await apiFetch(`/api/eval/runs/${encodeURIComponent(runId)}`);
        if (!res.ok) return;
        const detail = (await res.json()) as RunDetail;
        setDetails((current) => ({ ...current, [runId]: detail }));
      } catch {
        /* the row stays collapsed — no error banner for a detail fetch */
      }
    },
    [details, expanded],
  );

  const resolveCat = useCallback((catId: string) => resolveCatDisplayName(catId, getCatById), [getCatById]);

  if (error) {
    return (
      <div className="rounded-[20px] border border-conn-red-ring bg-conn-red-bg px-3 py-2 text-xs text-conn-red-text">
        {error}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="console-list-card rounded-xl p-6 text-xs text-cafe-muted shadow-[var(--shadow-elevation-2)]">
        读取调用账本中...
      </div>
    );
  }

  const hasRows = data.status.total > 0;

  return (
    <section className="space-y-4">
      <div className="console-list-card rounded-xl p-4 shadow-[var(--shadow-elevation-2)]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-cafe">调用看板</h3>
            <p className="text-label text-cafe-muted">每次 Agent 执行（含工具）的耗时、Token 与花费</p>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={hours}
              onChange={(event) => setHours(Number(event.target.value))}
              className="console-form-input text-xs"
            >
              {RANGES.map((range) => (
                <option key={range.hours} value={range.hours}>
                  {range.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void load()}
              disabled={loading}
              className="rounded-lg bg-[var(--console-card-bg)] px-3 py-1.5 text-xs text-cafe-secondary shadow-[var(--shadow-elevation-1)] transition-colors hover:bg-[var(--console-hover-bg)] disabled:opacity-50"
            >
              {loading ? '读取中...' : '刷新'}
            </button>
          </div>
        </div>

        {!hasRows ? (
          <div className="mt-4 rounded-xl border border-dashed border-[var(--console-border-soft)] py-8 text-center">
            <p className="text-xs text-cafe-muted">这个时间窗内还没有调用记录</p>
            <p className="text-label text-cafe-muted">猫猫跑过一轮之后，账本会自己长出数据</p>
          </div>
        ) : (
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <KpiCard
              label="调用数"
              value={data.status.total.toLocaleString()}
              sub={`成功 ${data.status.succeeded} · 失败 ${data.status.failed}`}
            />
            <KpiCard
              label="成功率"
              value={formatPercent(data.status.successRate)}
              sub={`分母 ${data.status.terminal} 条已结束`}
              color={
                data.status.successRate === null
                  ? undefined
                  : data.status.successRate >= 0.95
                    ? 'var(--semantic-success)'
                    : data.status.successRate >= 0.8
                      ? 'var(--semantic-warning)'
                      : 'var(--semantic-critical)'
              }
            />
            <KpiCard
              label="P95 耗时"
              value={formatMs(data.latency.p95)}
              sub={`P50 ${formatMs(data.latency.p50)} · 平均 ${formatMs(data.latency.avg)}`}
            />
            <KpiCard
              label="花费"
              value={formatUsd(data.cost.coveredRuns > 0 ? data.cost.totalUsd : null)}
              sub={
                data.cost.coveredRuns > 0
                  ? `均 ${formatUsd(data.cost.avgUsdPerRun)} · ${data.cost.coveredRuns} 条有报价`
                  : '没有一条带回成本'
              }
            />
            <KpiCard
              label="Token"
              value={formatTokens(data.tokens.inputTokens + data.tokens.outputTokens)}
              sub={`入 ${formatTokens(data.tokens.inputTokens)} / 出 ${formatTokens(
                data.tokens.outputTokens,
              )} · 缓存读 ${formatPercent(data.tokens.cacheReadShare, 0)}`}
            />
          </div>
        )}
      </div>

      {hasRows && (
        <>
          <LatencyTrend series={data.series} bucketMs={data.bucketMs} />

          {data.failedReasons.length > 0 && (
            <div className="console-list-card flex flex-wrap items-center gap-2 rounded-xl p-3 text-xs shadow-[var(--shadow-elevation-2)]">
              <span className="text-cafe-muted">失败原因</span>
              {data.failedReasons.map((reason) => (
                <span
                  key={reason.reason}
                  className="rounded-full px-2 py-0.5 text-label"
                  style={{
                    backgroundColor: 'var(--semantic-critical-surface)',
                    color: 'var(--semantic-critical)',
                  }}
                >
                  {reason.reason} × {reason.count}
                </span>
              ))}
            </div>
          )}

          <ModelTable groups={data.byModel} />
          <RecentCalls
            rows={data.recent}
            resolveCat={resolveCat}
            expanded={expanded}
            details={details}
            onToggle={toggleRun}
          />

          <CoverageNote data={data} />
        </>
      )}
    </section>
  );
}

function KpiCard({ label, value, sub, color }: { label: string; value: string; sub: string; color?: string }) {
  return (
    <div className="rounded-xl border border-[var(--console-border-soft)] p-3">
      <div className="text-label text-cafe-muted">{label}</div>
      <div className="mt-1 text-xl font-bold tabular-nums" style={color ? { color } : undefined}>
        {value}
      </div>
      <div className="mt-0.5 text-micro text-cafe-muted">{sub}</div>
    </div>
  );
}

/**
 * Two series on one axis, deliberately not a dual axis: bars are request count
 * (left-ish), the line is P95 latency. Both are normalized to their own max and
 * the legend says so, because a shared axis between "runs" and "ms" is a lie.
 */
function LatencyTrend({ series, bucketMs }: { series: OverviewBucket[]; bucketMs: number }) {
  const width = 640;
  const height = 120;
  const padding = 6;
  const maxRuns = Math.max(...series.map((bucket) => bucket.runs), 1);
  const maxP95 = Math.max(...series.map((bucket) => bucket.p95Ms ?? 0), 1);
  const step = series.length > 0 ? (width - padding * 2) / series.length : width;
  const barWidth = Math.max(1, step * 0.62);

  const points = series
    .map((bucket, index) => {
      if (bucket.p95Ms === null) return null;
      const x = padding + index * step + step / 2;
      const y = height - padding - (bucket.p95Ms / maxP95) * (height - padding * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .filter((point): point is string => point !== null)
    .join(' ');

  const first = series[0]?.bucketStart;
  const last = series[series.length - 1]?.bucketStart;
  const bucketLabel = bucketMs >= 86_400_000 ? '天' : '小时';

  return (
    <div className="console-list-card rounded-xl p-4 shadow-[var(--shadow-elevation-2)]">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-semibold text-cafe">调用量与 P95 耗时</h4>
        <div className="flex gap-4 text-micro text-cafe-muted">
          <span className="flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-sm" style={{ backgroundColor: 'var(--dataviz-mcp)' }} />
            调用数（峰值 {maxRuns}）
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-block h-0.5 w-3" style={{ backgroundColor: 'var(--dataviz-native)' }} />
            P95（峰值 {formatMs(maxP95)}）
          </span>
        </div>
      </div>
      {series.length === 0 ? (
        <p className="mt-3 text-xs text-cafe-muted">没有可绘制的时间桶</p>
      ) : (
        <>
          <svg viewBox={`0 0 ${width} ${height}`} className="mt-2 w-full" role="img" aria-label="调用量与 P95 耗时趋势">
            {series.map((bucket, index) => {
              const x = padding + index * step + (step - barWidth) / 2;
              const totalHeight = (bucket.runs / maxRuns) * (height - padding * 2);
              const failedHeight = bucket.runs > 0 ? (bucket.failed / maxRuns) * (height - padding * 2) : 0;
              return (
                <g key={bucket.bucketStart}>
                  <rect
                    x={x}
                    y={height - padding - totalHeight}
                    width={barWidth}
                    height={Math.max(totalHeight, bucket.runs > 0 ? 1 : 0)}
                    rx={1.5}
                    fill="var(--dataviz-mcp)"
                    opacity={0.45}
                  />
                  {failedHeight > 0 && (
                    <rect
                      x={x}
                      y={height - padding - failedHeight}
                      width={barWidth}
                      height={failedHeight}
                      rx={1.5}
                      fill="var(--semantic-critical)"
                      opacity={0.8}
                    />
                  )}
                </g>
              );
            })}
            {points && (
              <polyline
                points={points}
                fill="none"
                stroke="var(--dataviz-native)"
                strokeWidth={1.5}
                strokeLinejoin="round"
              />
            )}
            <line
              x1={padding}
              y1={height - padding}
              x2={width - padding}
              y2={height - padding}
              stroke="var(--console-border-soft)"
              strokeWidth={1}
            />
          </svg>
          <div className="flex justify-between text-micro text-cafe-muted">
            <span>{first !== undefined ? formatDateTime(first) : ''}</span>
            <span>每个柱 = 1 {bucketLabel}</span>
            <span>{last !== undefined ? formatDateTime(last) : ''}</span>
          </div>
        </>
      )}
    </div>
  );
}

function ModelTable({ groups }: { groups: OverviewGroup[] }) {
  if (groups.length === 0) return null;
  return (
    <div className="console-list-card overflow-hidden rounded-xl shadow-[var(--shadow-elevation-2)]">
      <div className="flex items-center justify-between px-4 py-3">
        <h4 className="text-xs font-semibold text-cafe">按模型</h4>
        <span className="text-micro text-cafe-muted">花费高 → 低</span>
      </div>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-t border-[var(--console-border-soft)] text-micro text-cafe-muted">
            <th className="px-4 py-2 text-left font-medium">模型</th>
            <th className="px-3 py-2 text-right font-medium">调用</th>
            <th className="px-3 py-2 text-right font-medium">成功率</th>
            <th className="px-3 py-2 text-right font-medium">P50</th>
            <th className="px-3 py-2 text-right font-medium">P95</th>
            <th className="px-3 py-2 text-right font-medium">入 / 出</th>
            <th className="px-4 py-2 text-right font-medium">花费</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <tr key={group.key} className="border-t border-[var(--console-border-soft)]">
              <td className="px-4 py-2">
                <div className="text-cafe">{group.model ?? '未知模型'}</div>
                <div className="text-micro text-cafe-muted">{group.provider ?? 'provider 未记录'}</div>
              </td>
              <td className="px-3 py-2 text-right tabular-nums text-cafe-secondary">{group.runs}</td>
              <td className="px-3 py-2 text-right tabular-nums text-cafe-secondary">
                {formatPercent(group.successRate)}
                {group.failed > 0 && <span className="ml-1 text-micro text-conn-red-text">({group.failed} 失败)</span>}
              </td>
              <td className="px-3 py-2 text-right tabular-nums text-cafe-secondary">{formatMs(group.latency.p50)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-cafe-secondary">{formatMs(group.latency.p95)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-cafe-secondary">
                {formatTokens(group.inputTokens)} / {formatTokens(group.outputTokens)}
              </td>
              <td className="px-4 py-2 text-right tabular-nums text-cafe-secondary">
                {formatUsd(group.costCoveredRuns > 0 ? group.costUsd : null)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecentCalls({
  rows,
  resolveCat,
  expanded,
  details,
  onToggle,
}: {
  rows: RecentRun[];
  resolveCat: (catId: string) => string;
  expanded: string | null;
  details: Record<string, RunDetail>;
  onToggle: (runId: string) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="console-list-card overflow-hidden rounded-xl shadow-[var(--shadow-elevation-2)]">
      <div className="flex items-center justify-between px-4 py-3">
        <h4 className="text-xs font-semibold text-cafe">最近调用</h4>
        <span className="text-micro text-cafe-muted">点一行展开工具时间线</span>
      </div>
      <div className="border-t border-[var(--console-border-soft)]">
        {rows.map((row) => {
          const style = statusStyle(row.status);
          const isOpen = expanded === row.runId;
          const detail = details[row.runId];
          return (
            <div key={row.runId} className="border-b border-[var(--console-border-soft)] last:border-b-0">
              <button
                type="button"
                onClick={() => onToggle(row.runId)}
                className="flex w-full items-center gap-3 px-4 py-2 text-left text-xs transition-colors hover:bg-[var(--console-hover-bg)]"
              >
                <span className="w-20 shrink-0 tabular-nums text-micro text-cafe-muted">
                  {formatDateTime(row.startedAt)}
                </span>
                <span className="w-20 shrink-0 truncate text-cafe-secondary">{resolveCat(row.catId)}</span>
                <span className="min-w-0 flex-1 truncate text-cafe">{row.model ?? '未知模型'}</span>
                <span className="w-16 shrink-0 text-right tabular-nums text-cafe-secondary">
                  {formatMs(row.durationMs)}
                </span>
                <span className="w-24 shrink-0 text-right tabular-nums text-micro text-cafe-muted">
                  {row.inputTokens === null
                    ? DASH
                    : `${formatTokens(row.inputTokens)}→${formatTokens(row.outputTokens ?? 0)}`}
                </span>
                <span className="w-16 shrink-0 text-right tabular-nums text-cafe-secondary">
                  {formatUsd(row.costUsd)}
                </span>
                <span className="w-16 shrink-0 text-right text-micro text-cafe-muted">
                  {row.toolsScanned ? `${row.toolCallCount} 工具` : '未扫描'}
                </span>
                <span className="w-14 shrink-0 text-right" style={{ color: style.color }}>
                  {style.label}
                </span>
              </button>
              {isOpen && (
                <div className="bg-[var(--console-card-bg)] px-4 pb-3 pt-1">
                  {!detail && <p className="text-micro text-cafe-muted">读取明细中...</p>}
                  {detail && detail.tools.length === 0 && (
                    <p className="text-micro text-cafe-muted">
                      {row.toolsScanned ? '这一轮没有调用工具' : '还没扫到这一轮的 transcript'}
                    </p>
                  )}
                  {detail && detail.tools.length > 0 && (
                    <ul className="space-y-1 pt-1">
                      {detail.tools.map((tool) => (
                        <li key={`${tool.phase}_${tool.seq}`} className="flex items-center gap-2 text-micro">
                          <span
                            className="w-14 shrink-0"
                            style={{
                              color:
                                tool.ok === false || tool.ok === 0
                                  ? 'var(--semantic-critical)'
                                  : 'var(--semantic-success)',
                            }}
                          >
                            {tool.ok === false || tool.ok === 0 ? '失败' : '成功'}
                          </span>
                          <span className="w-10 shrink-0 text-cafe-muted">
                            {tool.phase === 'context' ? '前置' : '执行'}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-cafe">{tool.name}</span>
                          <span className="w-16 shrink-0 text-right tabular-nums text-cafe-secondary">
                            {formatMs(tool.ms)}
                          </span>
                          <span className="w-20 shrink-0 text-right tabular-nums text-cafe-muted">
                            {tool.resultChars === null ? DASH : `${formatTokens(tool.resultChars)} 字符`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-micro text-cafe-muted">
                    {/* Full id, not a prefix: the next step is
                        `eval:case:freeze <runId>`, and a truncated id cannot be pasted. */}
                    <span className="flex items-center gap-1.5">
                      <span>run</span>
                      <code className="select-all font-mono text-cafe-secondary">{row.runId}</code>
                      <CopyRunId value={row.runId} />
                    </span>
                    {row.terminalReason && <span>原因 {row.terminalReason}</span>}
                    {row.cacheReadTokens !== null && <span>缓存读 {formatTokens(row.cacheReadTokens)}</span>}
                    {row.toolsScanned && <span>工具墙钟 {formatMs(row.toolWallMs)}</span>}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Copy the run id so it can be pasted into `eval:case:freeze`.
 *
 * Kept local instead of reusing CopyIdButton: that one is hover-only and
 * announces itself as a message id. Here the id is the point, so it stays
 * visible and the label says what it is.
 */
function CopyRunId({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  const handleClick = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context / permission denied). The id is
      // rendered with select-all, so it can still be copied by hand.
    }
  }, [value]);

  return (
    <button
      type="button"
      onClick={handleClick}
      className="cursor-pointer select-none rounded px-1 text-micro text-cafe-muted transition-colors hover:text-cafe-secondary"
      title={`复制 ${value} 用于 eval:case:freeze`}
      aria-label={`复制 run id: ${value}`}
    >
      {copied ? '已复制' : '复制'}
    </button>
  );
}

/**
 * Coverage note — the part that keeps the pretty numbers honest.
 */
function CoverageNote({ data }: { data: Overview }) {
  const notes: string[] = [];
  if (data.coverage.truncated) {
    notes.push(`窗口内超过 ${data.coverage.cap} 条，本次只统计了最近 ${data.coverage.scanned} 条`);
  }
  if (data.coverage.missingCost > 0) notes.push(`${data.coverage.missingCost} 条没有成本数据`);
  if (data.coverage.missingUsage > 0) notes.push(`${data.coverage.missingUsage} 条没有 token 数据`);
  if (data.coverage.missingModel > 0) notes.push(`${data.coverage.missingModel} 条模型未知`);
  if (data.coverage.missingDuration > 0) notes.push(`${data.coverage.missingDuration} 条没有耗时`);
  if (data.coverage.staleRunning > 0) notes.push(`${data.coverage.staleRunning} 条停在 running（可能进程已退出）`);

  return (
    <p className="px-1 text-micro text-cafe-muted">
      样本 {data.coverage.scanned} 条{notes.length > 0 ? ` · ${notes.join(' · ')}` : ' · 字段完整'}
      {!data.storeAvailable && ' · 账本不可读'}
    </p>
  );
}
