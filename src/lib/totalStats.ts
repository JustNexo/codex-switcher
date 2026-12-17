import type { AccountDailyUsage, AccountInfo, AccountUsageStats } from "../types";

export interface PerAccountTokenBreakdown {
  accountId: string;
  name: string;
  email: string | null;
  planType: string | null;
  lifetimeTokens: number | null;
  sevenDayTokens: number | null;
  todayTokens: number | null;
  sharePercent: number;
  cached: boolean;
}

export interface AggregatedUsageStats {
  eligibleCount: number;
  cachedCount: number;
  missingCount: number;
  totalLifetimeTokens: number | null;
  todayTokens: number | null;
  last7DaysTokens: number | null;
  last30DaysTokens: number | null;
  totalThreads: number | null;
  peakCombinedDay: AccountDailyUsage | null;
  daily: AccountDailyUsage[];
  perAccount: PerAccountTokenBreakdown[];
  latestCachedAt: string | null;
  oldestCachedAt: string | null;
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "--";
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return `${Math.round(tokens)}`;
}

export function formatExactNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--";
  return new Intl.NumberFormat().format(Math.round(value));
}

export function localDayKey(offsetDays: number, now: Date = new Date()): string {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  date.setDate(date.getDate() - offsetDays);
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function sumDailyWindow(
  daily: AccountDailyUsage[],
  days: number,
  now: Date = new Date(),
): number {
  const keys = new Set(Array.from({ length: days }, (_, index) => localDayKey(index, now)));
  return daily.reduce((total, entry) => (keys.has(entry.date) ? total + entry.tokens : total), 0);
}

export function formatRelativeTimestamp(value: string | null | undefined, nowMs = Date.now()): string {
  if (!value) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "";
  const diff = Math.max(0, nowMs - parsed.getTime());
  if (diff < 60_000) return "just now";
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 24 * 60 * 60_000) return `${Math.floor(diff / (60 * 60_000))}h ago`;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(parsed);
}

function effectiveLifetimeTokens(stats: AccountUsageStats): number | null {
  if (typeof stats.summary.lifetime_tokens === "number" && Number.isFinite(stats.summary.lifetime_tokens)) {
    return stats.summary.lifetime_tokens;
  }
  if (stats.daily.length > 0) {
    return stats.daily.reduce((sum, entry) => sum + entry.tokens, 0);
  }
  return null;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

export function aggregateAccountUsageStats(
  accounts: Pick<AccountInfo, "id" | "name" | "email" | "plan_type" | "auth_mode">[],
  statsByAccountId: Record<string, AccountUsageStats | undefined>,
  now: Date = new Date(),
): AggregatedUsageStats {
  const eligibleAccounts = accounts.filter((account) => account.auth_mode === "chat_g_p_t");
  const dailyTotals = new Map<string, number>();

  let cachedCount = 0;
  let lifetimeSum = 0;
  let hasLifetime = false;
  let threadsSum = 0;
  let hasThreads = false;
  let latestTs: { ms: number; iso: string } | null = null;
  let oldestTs: { ms: number; iso: string } | null = null;

  const rawRows: Omit<PerAccountTokenBreakdown, "sharePercent">[] = [];

  for (const account of eligibleAccounts) {
    const stats = statsByAccountId[account.id];
    const isCached = Boolean(stats && stats.available && !stats.error);

    if (!isCached || !stats) {
      rawRows.push({
        accountId: account.id,
        name: account.name,
        email: account.email,
        planType: account.plan_type,
        lifetimeTokens: null,
        sevenDayTokens: null,
        todayTokens: null,
        cached: false,
      });
      continue;
    }

    cachedCount += 1;

    const lifetime = effectiveLifetimeTokens(stats);
    if (lifetime !== null) {
      lifetimeSum += lifetime;
      hasLifetime = true;
    }

    if (typeof stats.activity.total_threads === "number" && Number.isFinite(stats.activity.total_threads)) {
      threadsSum += stats.activity.total_threads;
      hasThreads = true;
    }

    for (const bucket of stats.daily) {
      dailyTotals.set(bucket.date, (dailyTotals.get(bucket.date) ?? 0) + bucket.tokens);
    }

    const timestampIso = stats.cached_at ?? stats.generated_at;
    const timestampMs = parseTimestampMs(timestampIso);
    if (timestampIso && timestampMs !== null) {
      if (!latestTs || timestampMs > latestTs.ms) {
        latestTs = { ms: timestampMs, iso: timestampIso };
      }
      if (!oldestTs || timestampMs < oldestTs.ms) {
        oldestTs = { ms: timestampMs, iso: timestampIso };
      }
    }

    rawRows.push({
      accountId: account.id,
      name: account.name,
      email: account.email,
      planType: account.plan_type,
      lifetimeTokens: lifetime,
      sevenDayTokens: sumDailyWindow(stats.daily, 7, now),
      todayTokens: sumDailyWindow(stats.daily, 1, now),
      cached: true,
    });
  }

  const daily: AccountDailyUsage[] = Array.from(dailyTotals.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, tokens]) => ({ date, tokens }));

  let peakCombinedDay: AccountDailyUsage | null = null;
  for (const entry of daily) {
    if (entry.tokens > 0 && (!peakCombinedDay || entry.tokens > peakCombinedDay.tokens)) {
      peakCombinedDay = entry;
    }
  }

  const denominator = hasLifetime && lifetimeSum > 0 ? lifetimeSum : 0;
  const perAccount: PerAccountTokenBreakdown[] = rawRows
    .map((row) => ({
      ...row,
      sharePercent:
        denominator > 0 && row.lifetimeTokens !== null && row.lifetimeTokens > 0
          ? (row.lifetimeTokens / denominator) * 100
          : 0,
    }))
    .sort((a, b) => {
      if (a.cached !== b.cached) return a.cached ? -1 : 1;
      const aTokens = a.lifetimeTokens ?? -1;
      const bTokens = b.lifetimeTokens ?? -1;
      if (aTokens !== bTokens) return bTokens - aTokens;
      return a.name.localeCompare(b.name);
    });

  return {
    eligibleCount: eligibleAccounts.length,
    cachedCount,
    missingCount: Math.max(0, eligibleAccounts.length - cachedCount),
    totalLifetimeTokens: hasLifetime ? lifetimeSum : null,
    todayTokens: cachedCount > 0 ? sumDailyWindow(daily, 1, now) : null,
    last7DaysTokens: cachedCount > 0 ? sumDailyWindow(daily, 7, now) : null,
    last30DaysTokens: cachedCount > 0 ? sumDailyWindow(daily, 30, now) : null,
    totalThreads: hasThreads ? threadsSum : null,
    peakCombinedDay,
    daily,
    perAccount,
    latestCachedAt: latestTs?.iso ?? null,
    oldestCachedAt: oldestTs?.iso ?? null,
  };
}
