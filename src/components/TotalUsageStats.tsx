import { useMemo, useState } from "react";
import type { AccountDailyUsage, AccountInfo, AccountUsageStats } from "../types";
import {
  aggregateAccountUsageStats,
  formatExactNumber,
  formatRelativeTimestamp,
  formatTokens,
  localDayKey,
} from "../lib/totalStats";
import { ChevronDownIcon, RefreshIcon } from "./Icons";

interface TotalUsageStatsProps {
  accounts: AccountInfo[];
  statsByAccountId: Record<string, AccountUsageStats | undefined>;
  maskedAccounts: Set<string>;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  statusNote: string | null;
  onSyncMissing: () => Promise<void>;
  onRefreshAll: () => Promise<void>;
  onFetchAccount: (accountId: string) => Promise<void>;
}

type ChartRange = 30 | 90 | 180 | "all";

const RANGE_OPTIONS: { value: ChartRange; label: string }[] = [
  { value: 30, label: "30d" },
  { value: 90, label: "3m" },
  { value: 180, label: "6m" },
  { value: "all", label: "All" },
];

function buildChartBars(daily: AccountDailyUsage[], range: ChartRange): AccountDailyUsage[] {
  if (range === "all") {
    return [...daily].sort((a, b) => a.date.localeCompare(b.date));
  }
  const byDate = new Map(daily.map((day) => [day.date, day.tokens]));
  return Array.from({ length: range }, (_, index) => {
    const date = localDayKey(range - index - 1);
    return { date, tokens: byDate.get(date) ?? 0 };
  });
}

function formatDayLabel(date: string): string {
  const parsed = new Date(`${date}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return date;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(parsed);
}

export function TotalUsageStats({
  accounts,
  statsByAccountId,
  maskedAccounts,
  loading,
  refreshing,
  error,
  statusNote,
  onSyncMissing,
  onRefreshAll,
  onFetchAccount,
}: TotalUsageStatsProps) {
  const [range, setRange] = useState<ChartRange>(30);
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [fetchingAccountId, setFetchingAccountId] = useState<string | null>(null);

  const aggregated = useMemo(
    () => aggregateAccountUsageStats(accounts, statsByAccountId),
    [accounts, statsByAccountId],
  );

  const bars = useMemo(
    () => buildChartBars(aggregated.daily, range),
    [aggregated.daily, range],
  );

  const hasChartData = bars.some((bar) => bar.tokens > 0);
  const maxBarTokens = Math.max(1, ...bars.map((bar) => bar.tokens));
  const hoveredBar = hoveredDate ? bars.find((bar) => bar.date === hoveredDate) ?? null : null;

  if (aggregated.eligibleCount === 0) return null;

  const cachedLabel = aggregated.latestCachedAt
    ? `Cached ${formatRelativeTimestamp(aggregated.latestCachedAt)}`
    : null;

  const coverageText =
    aggregated.cachedCount === aggregated.eligibleCount
      ? `${aggregated.cachedCount} ${aggregated.cachedCount === 1 ? "account" : "accounts"}`
      : `${aggregated.cachedCount} of ${aggregated.eligibleCount} accounts cached`;

  const handleFetchSingle = async (accountId: string) => {
    setFetchingAccountId(accountId);
    try {
      await onFetchAccount(accountId);
    } finally {
      setFetchingAccountId((current) => (current === accountId ? null : current));
    }
  };

  return (
    <section
      aria-label="Total token usage"
      className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900"
    >
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
            Total token usage
          </h2>
          <span className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
            {coverageText}
          </span>
          {cachedLabel && (
            <span className="text-xs text-zinc-400 dark:text-zinc-500 tabular-nums">
              {cachedLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {aggregated.missingCount > 0 && aggregated.cachedCount > 0 && (
            <button
              type="button"
              onClick={() => void onSyncMissing()}
              disabled={refreshing || loading}
              className="inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-xs font-medium text-zinc-700 transition-colors duration-150 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
            >
              {refreshing ? "Loading..." : `Fetch missing (${aggregated.missingCount})`}
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              void (aggregated.cachedCount === 0 ? onSyncMissing() : onRefreshAll())
            }
            disabled={refreshing || loading}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors duration-150 disabled:opacity-50 ${
              aggregated.cachedCount === 0
                ? "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
            }`}
            title={
              aggregated.cachedCount === 0
                ? "Fetch and cache token stats for all ChatGPT accounts"
                : "Refresh token stats from ChatGPT for all accounts"
            }
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            <span>
              {refreshing
                ? "Refreshing..."
                : aggregated.cachedCount === 0
                  ? "Load stats"
                  : "Refresh"}
            </span>
          </button>
        </div>
      </div>

      {/* Body */}
      {loading && aggregated.cachedCount === 0 ? (
        <div className="mt-4 flex items-center gap-4">
          <div className="h-9 w-32 animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-800" />
          <div className="h-5 w-48 animate-pulse rounded-md bg-zinc-100 dark:bg-zinc-800" />
        </div>
      ) : aggregated.cachedCount === 0 ? (
        <div className="mt-4 text-sm text-zinc-500 dark:text-zinc-400">
          No cached token stats yet. Load once to save locally and avoid extra backend requests.
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          {/* Primary metric with subordinate secondary figures (avoids U23 flat equal cards) */}
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0">
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                Lifetime tokens
              </div>
              <div
                className="mt-1 text-3xl font-semibold tracking-tight text-zinc-950 dark:text-zinc-50 tabular-nums"
                title={
                  aggregated.totalLifetimeTokens !== null
                    ? `${formatExactNumber(aggregated.totalLifetimeTokens)} tokens`
                    : undefined
                }
              >
                {formatTokens(aggregated.totalLifetimeTokens)}
              </div>
            </div>

            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:flex sm:flex-wrap sm:items-end sm:gap-x-6 sm:gap-y-2">
              <div>
                <dt className="text-xs text-zinc-500 dark:text-zinc-400">Today</dt>
                <dd
                  className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums"
                  title={
                    aggregated.todayTokens !== null
                      ? `${formatExactNumber(aggregated.todayTokens)} tokens`
                      : undefined
                  }
                >
                  {formatTokens(aggregated.todayTokens)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500 dark:text-zinc-400">7 days</dt>
                <dd
                  className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums"
                  title={
                    aggregated.last7DaysTokens !== null
                      ? `${formatExactNumber(aggregated.last7DaysTokens)} tokens`
                      : undefined
                  }
                >
                  {formatTokens(aggregated.last7DaysTokens)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500 dark:text-zinc-400">30 days</dt>
                <dd
                  className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums"
                  title={
                    aggregated.last30DaysTokens !== null
                      ? `${formatExactNumber(aggregated.last30DaysTokens)} tokens`
                      : undefined
                  }
                >
                  {formatTokens(aggregated.last30DaysTokens)}
                </dd>
              </div>
              {aggregated.peakCombinedDay && (
                <div>
                  <dt className="text-xs text-zinc-500 dark:text-zinc-400">Peak day</dt>
                  <dd
                    className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums"
                    title={`${formatDayLabel(aggregated.peakCombinedDay.date)}: ${formatExactNumber(aggregated.peakCombinedDay.tokens)} tokens`}
                  >
                    {formatTokens(aggregated.peakCombinedDay.tokens)}
                  </dd>
                </div>
              )}
              {aggregated.totalThreads !== null && (
                <div>
                  <dt className="text-xs text-zinc-500 dark:text-zinc-400">Threads</dt>
                  <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                    {formatExactNumber(aggregated.totalThreads)}
                  </dd>
                </div>
              )}
            </dl>
          </div>

          {/* Combined daily activity chart (U15: hairline baseline, no nested box chrome) */}
          {hasChartData && (
            <div className="border-t border-zinc-100 pt-4 dark:border-zinc-800">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-baseline gap-2 text-xs">
                  <span className="font-medium text-zinc-700 dark:text-zinc-300">
                    Daily tokens
                  </span>
                  {hoveredBar ? (
                    <span className="truncate text-zinc-500 dark:text-zinc-400 tabular-nums">
                      {formatDayLabel(hoveredBar.date)}: {formatTokens(hoveredBar.tokens)}
                    </span>
                  ) : (
                    bars.length > 1 && (
                      <span className="truncate text-zinc-400 dark:text-zinc-500 tabular-nums">
                        {formatDayLabel(bars[0].date)}–{formatDayLabel(bars[bars.length - 1].date)}
                      </span>
                    )
                  )}
                </div>

                <div
                  role="group"
                  aria-label="Daily tokens range"
                  className="inline-flex items-center rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800"
                >
                  {RANGE_OPTIONS.map((option) => (
                    <button
                      key={option.label}
                      type="button"
                      onClick={() => setRange(option.value)}
                      className={`h-6 rounded-md px-2 text-xs font-medium transition-colors duration-150 ${
                        range === option.value
                          ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                      }`}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>

              <div
                className="grid h-16 grid-flow-col auto-cols-fr items-end gap-px border-b border-zinc-200 pb-px sm:gap-1 dark:border-zinc-800"
                onMouseLeave={() => setHoveredDate(null)}
              >
                {bars.map((day) => {
                  const height =
                    day.tokens > 0
                      ? Math.max(4, Math.round((day.tokens / maxBarTokens) * 60))
                      : 2;
                  const isHovered = hoveredDate === day.date;
                  const maxWidth =
                    bars.length > 90 ? "max-w-1.5" : bars.length > 45 ? "max-w-2" : "max-w-3.5";
                  return (
                    <div
                      key={day.date}
                      className="flex h-16 items-end justify-center"
                      onMouseEnter={() => setHoveredDate(day.date)}
                    >
                      <div
                        className={`w-full ${maxWidth} rounded-t-xs transition-colors duration-150 ${
                          day.tokens === 0
                            ? "bg-zinc-200/70 dark:bg-zinc-800"
                            : isHovered
                              ? "bg-emerald-500 dark:bg-emerald-400"
                              : "bg-zinc-800 dark:bg-zinc-300"
                        }`}
                        style={{ height }}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Per-account breakdown */}
          {aggregated.perAccount.length > 1 && (
            <div className="border-t border-zinc-100 pt-3 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setBreakdownOpen((prev) => !prev)}
                aria-expanded={breakdownOpen}
                className="flex w-full items-center justify-between text-xs font-medium text-zinc-600 transition-colors duration-150 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
              >
                <span>Breakdown by account</span>
                <ChevronDownIcon
                  className={`h-4 w-4 transition-transform duration-150 ${breakdownOpen ? "rotate-180" : ""}`}
                />
              </button>

              {breakdownOpen && (
                <div className="mt-3 space-y-2.5">
                  {aggregated.perAccount.map((row) => {
                    const masked = maskedAccounts.has(row.accountId);
                    const isFetchingRow = fetchingAccountId === row.accountId;
                    return (
                      <div key={row.accountId} className="space-y-1">
                        <div className="flex items-center justify-between gap-3 text-xs">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`truncate font-medium text-zinc-800 dark:text-zinc-200 ${
                                masked ? "blur-sm select-none" : ""
                              }`}
                            >
                              {row.name}
                            </span>
                            {row.cached && row.sharePercent >= 1 && (
                              <span className="shrink-0 text-zinc-400 dark:text-zinc-500 tabular-nums">
                                {Math.round(row.sharePercent)}%
                              </span>
                            )}
                          </div>

                          {row.cached ? (
                            <div className="flex shrink-0 items-center gap-3 tabular-nums">
                              {row.sevenDayTokens !== null && row.sevenDayTokens > 0 && (
                                <span className="text-zinc-400 dark:text-zinc-500">
                                  7d {formatTokens(row.sevenDayTokens)}
                                </span>
                              )}
                              <span
                                className="font-medium text-zinc-900 dark:text-zinc-100"
                                title={
                                  row.lifetimeTokens !== null
                                    ? `${formatExactNumber(row.lifetimeTokens)} tokens`
                                    : undefined
                                }
                              >
                                {formatTokens(row.lifetimeTokens)}
                              </span>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handleFetchSingle(row.accountId)}
                              disabled={isFetchingRow || refreshing}
                              className="shrink-0 text-xs font-medium text-zinc-500 underline decoration-zinc-300 underline-offset-2 transition-colors duration-150 hover:text-zinc-900 disabled:opacity-50 dark:text-zinc-400 dark:decoration-zinc-700 dark:hover:text-zinc-100"
                            >
                              {isFetchingRow ? "Loading..." : "Not cached, fetch"}
                            </button>
                          )}
                        </div>
                        <div className="h-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                          <div
                            className="h-full rounded-full bg-zinc-700 transition-[width] duration-150 dark:bg-zinc-300"
                            style={{
                              width: `${row.cached ? Math.max(row.sharePercent > 0 ? 2 : 0, Math.min(100, row.sharePercent)) : 0}%`,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {statusNote && !error && (
        <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">{statusNote}</p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </section>
  );
}
