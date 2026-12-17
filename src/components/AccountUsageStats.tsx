import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AccountDailyUsage,
  AccountTopInvocation,
  AccountUsageStats as AccountUsageStatsInfo,
} from "../types";
import { invokeBackend } from "../lib/platform";
import {
  formatExactNumber,
  formatRelativeTimestamp,
  formatTokens,
  localDayKey,
  sumDailyWindow,
} from "../lib/totalStats";
import { ChevronDownIcon, RefreshIcon } from "./Icons";

interface AccountUsageStatsProps {
  accountId: string;
  enabled: boolean;
  open: boolean;
  cachedStats?: AccountUsageStatsInfo;
  onStatsLoaded?: (stats: AccountUsageStatsInfo) => void;
}

function emptyStats(accountId: string, error: string): AccountUsageStatsInfo {
  return {
    account_id: accountId,
    available: false,
    source: "Codex usage stats via ChatGPT backend",
    generated_at: null,
    stats_as_of: null,
    cached_at: null,
    summary: {
      lifetime_tokens: null,
      peak_daily_tokens: null,
      longest_task_seconds: null,
      current_streak_days: null,
      longest_streak_days: null,
    },
    activity: {
      fast_mode_percent: null,
      reasoning_effort: null,
      reasoning_effort_percent: null,
      skills_explored: null,
      total_skills_used: null,
      total_threads: null,
    },
    daily: [],
    top_invocations: [],
    reset_credits: null,
    error,
  };
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--";
  return `${Math.round(value)}%`;
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "--";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function formatDateLabel(date: string): string {
  const parsed = new Date(`${date}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return date;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(parsed);
}

type ActivityRange = 30 | 90 | 180 | "all";

const ACTIVITY_RANGE_OPTIONS: { value: ActivityRange; label: string }[] = [
  { value: 30, label: "30d" },
  { value: 90, label: "3m" },
  { value: 180, label: "6m" },
  { value: "all", label: "All" },
];

function recentDailyBars(daily: AccountDailyUsage[], range: ActivityRange): AccountDailyUsage[] {
  if (range === "all") {
    return [...daily].sort((a, b) => a.date.localeCompare(b.date));
  }

  const byDate = new Map(daily.map((day) => [day.date, day.tokens]));
  return Array.from({ length: range }, (_, index) => {
    const date = localDayKey(range - index - 1);
    return { date, tokens: byDate.get(date) ?? 0 };
  });
}

function TokenActivity({ daily }: { daily: AccountDailyUsage[] }) {
  const [range, setRange] = useState<ActivityRange>(30);
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const bars = useMemo(() => recentDailyBars(daily, range), [daily, range]);
  const maxTokens = Math.max(1, ...bars.map((day) => day.tokens));
  const hoveredBar = hoveredDate ? bars.find((bar) => bar.date === hoveredDate) ?? null : null;

  if (bars.length === 0 || !bars.some((day) => day.tokens > 0)) {
    return (
      <div className="py-3 text-xs text-zinc-400 dark:text-zinc-500">
        No daily token activity yet
      </div>
    );
  }

  return (
    <div className="pt-1">
      <div className="mb-2 flex items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="font-medium text-zinc-700 dark:text-zinc-300">Daily tokens</span>
          {hoveredBar && (
            <span className="truncate text-zinc-500 dark:text-zinc-400 tabular-nums">
              {formatDateLabel(hoveredBar.date)}: {formatTokens(hoveredBar.tokens)}
            </span>
          )}
        </div>
        <div
          role="group"
          aria-label="Account daily tokens range"
          className="inline-flex items-center rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800"
        >
          {ACTIVITY_RANGE_OPTIONS.map((option) => (
            <button
              key={option.label}
              type="button"
              onClick={() => setRange(option.value)}
              className={`h-6 rounded-md px-2 text-[11px] font-medium transition-colors duration-150 ${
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
        className="grid h-14 grid-flow-col auto-cols-fr items-end gap-px border-b border-zinc-200 pb-px sm:gap-1 dark:border-zinc-800"
        onMouseLeave={() => setHoveredDate(null)}
      >
        {bars.map((day) => {
          const height = day.tokens > 0 ? Math.max(4, Math.round((day.tokens / maxTokens) * 52)) : 2;
          const isEmpty = day.tokens === 0;
          const isHovered = hoveredDate === day.date;
          const maxWidth = bars.length > 90 ? "max-w-1.5" : bars.length > 45 ? "max-w-2" : "max-w-3";
          return (
            <div
              key={day.date}
              className="flex h-14 items-end justify-center"
              onMouseEnter={() => setHoveredDate(day.date)}
            >
              <div
                className={`w-full ${maxWidth} rounded-t-xs transition-colors duration-150 ${
                  isEmpty
                    ? "bg-zinc-200/70 dark:bg-zinc-800"
                    : isHovered
                      ? "bg-emerald-500 dark:bg-emerald-400"
                      : "bg-zinc-700 dark:bg-zinc-300"
                }`}
                style={{ height }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DetailPanel({
  activity,
  thirtyDayTokens,
  summary,
  topInvocations,
}: {
  activity: AccountUsageStatsInfo["activity"];
  thirtyDayTokens: number | null;
  summary: AccountUsageStatsInfo["summary"];
  topInvocations: AccountTopInvocation[];
}) {
  const hasActivity =
    activity.fast_mode_percent !== null ||
    activity.reasoning_effort !== null ||
    activity.skills_explored !== null ||
    activity.total_threads !== null;
  const [open, setOpen] = useState(false);

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="border-t border-zinc-100 pt-2.5 dark:border-zinc-800"
    >
      <summary className="flex list-none items-center justify-between text-xs font-medium text-zinc-600 transition-colors duration-150 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100">
        <span>More details</span>
        <ChevronDownIcon
          className={`h-4 w-4 transition-transform duration-150 ${open ? "rotate-180" : ""}`}
        />
      </summary>
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <dl className="grid grid-cols-3 gap-3 sm:col-span-2">
          <div>
            <dt className="text-xs text-zinc-500 dark:text-zinc-400">30 days</dt>
            <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
              {formatTokens(thirtyDayTokens)}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500 dark:text-zinc-400">Longest task</dt>
            <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
              {formatDuration(summary.longest_task_seconds)}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500 dark:text-zinc-400">Longest streak</dt>
            <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
              {summary.longest_streak_days !== null
                ? `${formatExactNumber(summary.longest_streak_days)}d`
                : "--"}
            </dd>
          </div>
        </dl>

        {hasActivity && (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Activity</div>
            <div className="flex justify-between gap-2 text-xs">
              <span className="text-zinc-500 dark:text-zinc-400">Fast mode</span>
              <span className="text-zinc-800 dark:text-zinc-100 tabular-nums">
                {formatPercent(activity.fast_mode_percent)}
              </span>
            </div>
            <div className="flex justify-between gap-2 text-xs">
              <span className="text-zinc-500 dark:text-zinc-400">Reasoning</span>
              <span className="text-zinc-800 dark:text-zinc-100 tabular-nums">
                {activity.reasoning_effort ?? "--"}
                {activity.reasoning_effort_percent !== null &&
                  ` (${formatPercent(activity.reasoning_effort_percent)})`}
              </span>
            </div>
            <div className="flex justify-between gap-2 text-xs">
              <span className="text-zinc-500 dark:text-zinc-400">Skills used</span>
              <span className="text-zinc-800 dark:text-zinc-100 tabular-nums">
                {formatExactNumber(activity.skills_explored)}
              </span>
            </div>
            <div className="flex justify-between gap-2 text-xs">
              <span className="text-zinc-500 dark:text-zinc-400">Threads</span>
              <span className="text-zinc-800 dark:text-zinc-100 tabular-nums">
                {formatExactNumber(activity.total_threads)}
              </span>
            </div>
          </div>
        )}

        {topInvocations.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Top plugins and skills
            </div>
            {topInvocations.slice(0, 5).map((invocation) => (
              <InvocationRow
                key={`${invocation.kind}-${invocation.display_name}-${invocation.usage_count}`}
                invocation={invocation}
              />
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

function InvocationRow({ invocation }: { invocation: AccountTopInvocation }) {
  const prefix = invocation.kind === "plugin" ? "@" : "$";
  return (
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="min-w-0 truncate text-zinc-700 dark:text-zinc-200">
        {prefix}
        {invocation.display_name}
      </span>
      <span className="shrink-0 text-zinc-500 dark:text-zinc-400 tabular-nums">
        {formatExactNumber(invocation.usage_count)}
      </span>
    </div>
  );
}

export function AccountUsageStats({
  accountId,
  enabled,
  open,
  cachedStats,
  onStatsLoaded,
}: AccountUsageStatsProps) {
  const [localStats, setLocalStats] = useState<AccountUsageStatsInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const requestSeq = useRef(0);
  const autoLoadedAccountRef = useRef<string | null>(null);

  const loadStats = useCallback(
    async (forceRefresh = false) => {
      const requestId = ++requestSeq.current;

      if (!enabled) {
        setLocalStats(emptyStats(accountId, "Usage stats are available for ChatGPT accounts only."));
        setLoading(false);
        return;
      }

      setLoading(true);
      try {
        const next = await invokeBackend<AccountUsageStatsInfo>("get_account_usage_stats", {
          accountId,
          forceRefresh,
        });
        if (requestId !== requestSeq.current) return;
        setLocalStats(next);
        if (next.available && !next.error) {
          onStatsLoaded?.(next);
        }
      } catch (err) {
        if (requestId !== requestSeq.current) return;
        setLocalStats(emptyStats(accountId, err instanceof Error ? err.message : String(err)));
      } finally {
        if (requestId === requestSeq.current) {
          setLoading(false);
        }
      }
    },
    [accountId, enabled, onStatsLoaded],
  );

  useEffect(() => {
    requestSeq.current += 1;
    autoLoadedAccountRef.current = null;
    setLocalStats(null);
    setLoading(false);
  }, [accountId]);

  const effectiveStats =
    localStats?.account_id === accountId
      ? localStats
      : cachedStats?.account_id === accountId
        ? cachedStats
        : null;

  // When opened with no cached stats yet, load once (reads disk cache first, fetches live only on miss).
  useEffect(() => {
    if (!open || !enabled) return;
    if (effectiveStats?.available) return;
    if (autoLoadedAccountRef.current === accountId) return;
    autoLoadedAccountRef.current = accountId;
    void loadStats(false);
  }, [accountId, effectiveStats?.available, enabled, loadStats, open]);

  if (!open) return null;

  const freshnessLabel = effectiveStats?.cached_at
    ? `Cached ${formatRelativeTimestamp(effectiveStats.cached_at)}`
    : effectiveStats?.generated_at
      ? `Updated ${formatRelativeTimestamp(effectiveStats.generated_at)}`
      : effectiveStats?.stats_as_of
        ? `As of ${effectiveStats.stats_as_of}`
        : "Token usage";

  const todayTokens = effectiveStats ? sumDailyWindow(effectiveStats.daily, 1) : null;
  const sevenDayTokens = effectiveStats ? sumDailyWindow(effectiveStats.daily, 7) : null;
  const thirtyDayTokens = effectiveStats ? sumDailyWindow(effectiveStats.daily, 30) : null;

  return (
    <div className="mt-4 border-t border-zinc-100 pt-4 dark:border-zinc-800">
      <div className="mb-3 flex items-center justify-between gap-3">
        <span className="truncate text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
          {freshnessLabel}
        </span>
        <button
          type="button"
          onClick={() => void loadStats(true)}
          disabled={loading || !enabled}
          aria-label="Refresh account token stats"
          title="Refresh account token stats"
          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-600 transition-colors duration-150 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
        >
          <RefreshIcon className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>{loading ? "Refreshing..." : "Refresh"}</span>
        </button>
      </div>

      {loading && !effectiveStats ? (
        <div className="flex items-center gap-4 py-2">
          <div className="h-7 w-24 animate-pulse rounded-md bg-zinc-100 dark:bg-zinc-800" />
          <div className="h-5 w-40 animate-pulse rounded-md bg-zinc-100 dark:bg-zinc-800" />
        </div>
      ) : effectiveStats?.available ? (
        <div className="space-y-4">
          {/* Hero lifetime figure + subordinate secondary figures (U23) */}
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">Lifetime</div>
              <div
                className="mt-0.5 text-2xl font-semibold tracking-tight text-zinc-950 dark:text-zinc-50 tabular-nums"
                title={
                  effectiveStats.summary.lifetime_tokens !== null
                    ? `${formatExactNumber(effectiveStats.summary.lifetime_tokens)} tokens`
                    : undefined
                }
              >
                {formatTokens(effectiveStats.summary.lifetime_tokens)}
              </div>
            </div>

            <dl className="flex flex-wrap items-end gap-x-5 gap-y-2">
              <div>
                <dt className="text-xs text-zinc-500 dark:text-zinc-400">Today</dt>
                <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                  {formatTokens(todayTokens)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500 dark:text-zinc-400">7 days</dt>
                <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                  {formatTokens(sevenDayTokens)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-zinc-500 dark:text-zinc-400">Peak day</dt>
                <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                  {formatTokens(effectiveStats.summary.peak_daily_tokens)}
                </dd>
              </div>
              {effectiveStats.summary.current_streak_days !== null && (
                <div>
                  <dt className="text-xs text-zinc-500 dark:text-zinc-400">Streak</dt>
                  <dd className="mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                    {formatExactNumber(effectiveStats.summary.current_streak_days)}d
                  </dd>
                </div>
              )}
            </dl>
          </div>

          <TokenActivity daily={effectiveStats.daily} />

          <DetailPanel
            activity={effectiveStats.activity}
            thirtyDayTokens={thirtyDayTokens}
            summary={effectiveStats.summary}
            topInvocations={effectiveStats.top_invocations}
          />
        </div>
      ) : (
        <div className="rounded-lg border border-dashed border-zinc-200 px-3 py-3 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          {effectiveStats?.error ?? "Usage stats unavailable."}
        </div>
      )}
    </div>
  );
}
