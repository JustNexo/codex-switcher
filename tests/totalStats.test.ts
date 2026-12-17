import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateAccountUsageStats,
  formatTokens,
  sumDailyWindow,
} from "../src/lib/totalStats.ts";
import type { AccountInfo, AccountUsageStats } from "../src/types/index.ts";

function account(
  id: string,
  name: string,
  authMode: AccountInfo["auth_mode"] = "chat_g_p_t",
): Pick<AccountInfo, "id" | "name" | "email" | "plan_type" | "auth_mode"> {
  return {
    id,
    name,
    email: `${name}@example.com`,
    plan_type: "plus",
    auth_mode: authMode,
  };
}

function stats(
  accountId: string,
  lifetimeTokens: number | null,
  daily: { date: string; tokens: number }[],
  overrides: Partial<AccountUsageStats> = {},
): AccountUsageStats {
  return {
    account_id: accountId,
    available: true,
    source: "Codex usage stats via ChatGPT backend",
    generated_at: "2026-06-26T10:00:00Z",
    stats_as_of: "2026-06-26",
    cached_at: "2026-06-26T12:00:00Z",
    summary: {
      lifetime_tokens: lifetimeTokens,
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
      total_threads: 10,
    },
    daily,
    top_invocations: [],
    reset_credits: null,
    error: null,
    ...overrides,
  };
}

test("aggregates lifetime, windowed daily totals, threads, peak day, and shares across accounts", () => {
  const now = new Date(2026, 5, 26, 15, 0, 0); // 2026-06-26 local time
  const accounts = [
    account("a", "Alpha"),
    account("b", "Beta"),
    account("c", "Uncached"),
    account("api", "API Key", "api_key"),
  ];

  const statsMap: Record<string, AccountUsageStats> = {
    a: stats(
      "a",
      300_000_000,
      [
        { date: "2026-06-26", tokens: 10_000_000 },
        { date: "2026-06-24", tokens: 20_000_000 },
        { date: "2026-06-05", tokens: 30_000_000 },
      ],
      {
        cached_at: "2026-06-26T11:00:00Z",
        activity: {
          fast_mode_percent: null,
          reasoning_effort: null,
          reasoning_effort_percent: null,
          skills_explored: null,
          total_skills_used: null,
          total_threads: 120,
        },
      },
    ),
    b: stats(
      "b",
      700_000_000,
      [
        { date: "2026-06-26", tokens: 15_000_000 },
        { date: "2026-06-24", tokens: 50_000_000 },
        { date: "2026-05-01", tokens: 40_000_000 },
      ],
      {
        cached_at: "2026-06-26T14:00:00Z",
        activity: {
          fast_mode_percent: null,
          reasoning_effort: null,
          reasoning_effort_percent: null,
          skills_explored: null,
          total_skills_used: null,
          total_threads: 80,
        },
      },
    ),
  };

  const result = aggregateAccountUsageStats(accounts, statsMap, now);

  assert.equal(result.eligibleCount, 3);
  assert.equal(result.cachedCount, 2);
  assert.equal(result.missingCount, 1);
  assert.equal(result.totalLifetimeTokens, 1_000_000_000);
  assert.equal(result.todayTokens, 25_000_000);
  assert.equal(result.last7DaysTokens, 95_000_000);
  assert.equal(result.last30DaysTokens, 125_000_000);
  assert.equal(result.totalThreads, 200);
  assert.deepEqual(result.peakCombinedDay, { date: "2026-06-24", tokens: 70_000_000 });
  assert.equal(result.latestCachedAt, "2026-06-26T14:00:00Z");
  assert.equal(result.oldestCachedAt, "2026-06-26T11:00:00Z");

  assert.deepEqual(
    result.perAccount.map((row) => ({
      id: row.accountId,
      cached: row.cached,
      share: Math.round(row.sharePercent),
    })),
    [
      { id: "b", cached: true, share: 70 },
      { id: "a", cached: true, share: 30 },
      { id: "c", cached: false, share: 0 },
    ],
  );
});

test("ignores unavailable or errored cached entries and handles empty cache cleanly", () => {
  const now = new Date(2026, 5, 26, 15, 0, 0);
  const accounts = [account("a", "Alpha")];
  const errored = stats("a", 500, [{ date: "2026-06-26", tokens: 500 }], {
    available: false,
    error: "429",
  });

  const result = aggregateAccountUsageStats(accounts, { a: errored }, now);

  assert.equal(result.eligibleCount, 1);
  assert.equal(result.cachedCount, 0);
  assert.equal(result.missingCount, 1);
  assert.equal(result.totalLifetimeTokens, null);
  assert.equal(result.todayTokens, null);
  assert.equal(result.peakCombinedDay, null);
  assert.equal(result.daily.length, 0);
});

test("formatTokens and sumDailyWindow format compact magnitudes cleanly", () => {
  assert.equal(formatTokens(null), "--");
  assert.equal(formatTokens(420), "420");
  assert.equal(formatTokens(1_500), "1.5K");
  assert.equal(formatTokens(12_000_000), "12M");
  assert.equal(formatTokens(1_540_000_000), "1.54B");

  const now = new Date(2026, 5, 26, 12, 0, 0);
  assert.equal(
    sumDailyWindow(
      [
        { date: "2026-06-26", tokens: 10 },
        { date: "2026-06-20", tokens: 20 },
        { date: "2026-06-19", tokens: 30 },
      ],
      7,
      now,
    ),
    30,
  );
});
