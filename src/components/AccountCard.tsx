import { useCallback, useState, useRef, useEffect } from "react";
import type { AccountResetCredits, AccountUsageStats as AccountUsageStatsInfo, AccountWithUsage } from "../types";
import { invokeBackend } from "../lib/platform";
import { AccountUsageStats } from "./AccountUsageStats";
import { ResetCreditsMenu } from "./ResetCreditsMenu";
import { getResetCreditsDisplayCount, queueResetCreditsCheck } from "../lib/resetCredits";
import { UsageBar } from "./UsageBar";
import {
  AlertTriangleIcon,
  BoltIcon,
  ChartIcon,
  CheckIcon,
  CloseIcon,
  EyeIcon,
  EyeOffIcon,
  RefreshIcon,
  RepeatIcon,
} from "./Icons";

const RESET_CREDITS_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const USAGE_STATS_OPEN_STORAGE_KEY_PREFIX = "usage-stats-open:";

interface AccountCardProps {
  account: AccountWithUsage;
  cachedStats?: AccountUsageStatsInfo;
  onStatsLoaded?: (stats: AccountUsageStatsInfo) => void;
  onSwitch: () => void;
  onWarmup: () => Promise<void>;
  onDelete: () => void;
  onRefresh: () => Promise<unknown>;
  onRename: (newName: string) => Promise<void>;
  switching?: boolean;
  switchDisabled?: boolean;
  codexRunning?: boolean;
  canAutoRestartDesktop?: boolean;
  warmingUp?: boolean;
  masked?: boolean;
  onToggleMask?: () => void;
  autoWarmupEnabled?: boolean;
  autoWarmupManagedByAll?: boolean;
  autoWarmupLabel?: string;
  onToggleAutoWarmup?: () => void;
}

function formatLastRefresh(date: Date | null): string {
  if (!date) return "Never";
  const now = new Date();
  const diff = Math.floor((now.getTime() - date.getTime()) / 1000);
  if (diff < 5) return "Just now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return date.toLocaleDateString();
}

function getSubscriptionStatus(timestamp: string | null | undefined): {
  label: string;
  className: string;
} {
  if (!timestamp) {
    return {
      label: "Expiry unavailable",
      className: "text-zinc-400 dark:text-zinc-500",
    };
  }

  const expiryDate = new Date(timestamp);
  const formattedDate = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(expiryDate);

  const remainingMs = expiryDate.getTime() - Date.now();
  if (remainingMs <= 0) {
    return {
      label: `Expired ${formattedDate}`,
      className: "text-red-600 dark:text-red-400",
    };
  }

  if (remainingMs <= 3 * 24 * 60 * 60 * 1000) {
    return {
      label: `Until ${formattedDate}`,
      className: "text-red-600 dark:text-red-400",
    };
  }

  if (remainingMs <= 7 * 24 * 60 * 60 * 1000) {
    return {
      label: `Until ${formattedDate}`,
      className: "text-amber-600 dark:text-amber-400",
    };
  }

  return {
    label: `Until ${formattedDate}`,
    className: "text-zinc-400 dark:text-zinc-500",
  };
}

function BlurredText({ children, blur }: { children: React.ReactNode; blur: boolean }) {
  return (
    <span
      className={`transition-[filter] duration-150 select-none ${blur ? "blur-sm" : ""}`}
      style={blur ? { userSelect: "none" } : undefined}
    >
      {children}
    </span>
  );
}

export function AccountCard({
  account,
  cachedStats,
  onStatsLoaded,
  onSwitch,
  onWarmup,
  onDelete,
  onRefresh,
  onRename,
  switching,
  switchDisabled,
  codexRunning = false,
  canAutoRestartDesktop = false,
  warmingUp,
  masked = false,
  onToggleMask,
  autoWarmupEnabled = false,
  autoWarmupManagedByAll = false,
  autoWarmupLabel,
  onToggleAutoWarmup,
}: AccountCardProps) {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(
    account.usage && !account.usage.error ? new Date() : null,
  );
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(account.name);
  const [resetCredits, setResetCredits] = useState<AccountResetCredits | null>(null);
  const [resetCreditsError, setResetCreditsError] = useState(false);
  const [resetCreditsFailures, setResetCreditsFailures] = useState(0);
  const [resetCreditsLoading, setResetCreditsLoading] = useState(false);
  const [statsOpen, setStatsOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      const stored = window.localStorage.getItem(
        `${USAGE_STATS_OPEN_STORAGE_KEY_PREFIX}${account.id}`,
      );
      if (stored !== null) return stored === "1";
    } catch {
      // Fall back to default.
    }
    return false;
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const resetRequestSeq = useRef(0);

  const toggleStatsOpen = () => {
    setStatsOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(
          `${USAGE_STATS_OPEN_STORAGE_KEY_PREFIX}${account.id}`,
          next ? "1" : "0",
        );
      } catch {
        // Ignore storage errors; stats still toggle for the current session.
      }
      return next;
    });
  };

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  useEffect(() => {
    if (account.usage && !account.usage.error) {
      setLastRefresh(new Date());
    }
  }, [account.usage]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await onRefresh();
      void loadResetCredits();
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleRename = async () => {
    const trimmed = editName.trim();
    if (trimmed && trimmed !== account.name) {
      try {
        await onRename(trimmed);
      } catch {
        setEditName(account.name);
      }
    } else {
      setEditName(account.name);
    }
    setIsEditing(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      void handleRename();
    } else if (e.key === "Escape") {
      setEditName(account.name);
      setIsEditing(false);
    }
  };

  const planDisplay = account.plan_type
    ? account.plan_type.charAt(0).toUpperCase() + account.plan_type.slice(1)
    : account.auth_mode === "api_key"
      ? "API Key"
      : "Unknown";

  const planColors: Record<string, string> = {
    pro: "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800/80",
    plus: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/80",
    team: "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800/80",
    enterprise: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/80",
    free: "bg-zinc-50 text-zinc-600 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
    api_key: "bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-950/50 dark:text-orange-300 dark:border-orange-800/80",
  };

  const planKey = account.plan_type?.toLowerCase() || "api_key";
  const planColorClass = planColors[planKey] || planColors.free;
  const showSubscriptionStatus =
    account.auth_mode === "chat_g_p_t" && account.plan_type?.toLowerCase() !== "free";
  const subscriptionStatus = getSubscriptionStatus(account.subscription_expires_at);
  const compactResetCredits = !account.is_active;
  const hasResetCredits = getResetCreditsDisplayCount(resetCredits) > 0;

  const loadResetCredits = useCallback(async () => {
    const requestId = ++resetRequestSeq.current;

    if (account.auth_mode !== "chat_g_p_t") {
      setResetCredits(null);
      setResetCreditsError(false);
      return;
    }

    setResetCreditsLoading(true);
    try {
      const credits = await queueResetCreditsCheck(() =>
        invokeBackend<AccountResetCredits>("get_account_reset_credits", {
          accountId: account.id,
        }),
      );
      if (requestId !== resetRequestSeq.current) return;
      setResetCredits(credits);
      setResetCreditsError(false);
      setResetCreditsFailures(0);
    } catch (error) {
      if (requestId !== resetRequestSeq.current) return;
      console.warn("Could not check reset credits:", error);
      setResetCreditsError(true);
      setResetCreditsFailures((failures) => Math.min(failures + 1, 4));
    } finally {
      if (requestId === resetRequestSeq.current) setResetCreditsLoading(false);
    }
  }, [account.auth_mode, account.id]);

  useEffect(() => {
    setResetCredits(null);
    setResetCreditsError(false);
    setResetCreditsFailures(0);

    void loadResetCredits();
    const timer = window.setInterval(() => {
      void loadResetCredits();
    }, RESET_CREDITS_REFRESH_INTERVAL_MS);

    return () => {
      resetRequestSeq.current += 1;
      window.clearInterval(timer);
    };
  }, [loadResetCredits]);

  useEffect(() => {
    if (!resetCreditsError || resetCreditsFailures < 1 || resetCreditsFailures > 3) return;
    const delays = [5, 15, 30] as const;
    const timer = window.setTimeout(
      () => void loadResetCredits(),
      (delays[resetCreditsFailures - 1] ?? 30) * 60 * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [loadResetCredits, resetCreditsError, resetCreditsFailures]);

  return (
    <div
      className={`relative rounded-xl border p-5 transition-colors duration-150 ${
        account.is_active
          ? "border-emerald-500/70 bg-white ring-1 ring-emerald-500/15 dark:border-emerald-500/60 dark:bg-zinc-900"
          : "border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700"
      }`}
    >
      {/* Header */}
      <div className="mb-4 min-w-0">
        <div className="mb-1 flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {account.is_active && (
              <span
                className="inline-flex h-2 w-2 shrink-0 rounded-full bg-emerald-500"
                aria-hidden="true"
              />
            )}
            {isEditing ? (
              <input
                ref={inputRef}
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                onBlur={() => void handleRename()}
                onKeyDown={handleKeyDown}
                aria-label="Account name"
                className="min-w-0 w-full rounded-lg border border-zinc-300 bg-zinc-50 px-2 py-0.5 text-sm font-semibold text-zinc-900 focus:border-zinc-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              />
            ) : (
              <h3
                className="min-w-0 flex-1 truncate cursor-pointer text-sm font-semibold text-zinc-900 transition-colors duration-150 hover:text-zinc-600 dark:text-zinc-100 dark:hover:text-zinc-300"
                onClick={() => {
                  if (masked) return;
                  setEditName(account.name);
                  setIsEditing(true);
                }}
                title={masked ? undefined : `Rename ${account.name}`}
              >
                <BlurredText blur={masked}>{account.name}</BlurredText>
              </h3>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={isRefreshing}
              aria-label="Refresh usage"
              title="Refresh usage"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-50 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              <RefreshIcon className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
            </button>
            {onToggleMask && (
              <button
                type="button"
                onClick={onToggleMask}
                aria-label={masked ? "Show account details" : "Hide account details"}
                title={masked ? "Show account details" : "Hide account details"}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                {masked ? <EyeOffIcon className="h-3.5 w-3.5" /> : <EyeIcon className="h-3.5 w-3.5" />}
              </button>
            )}
            <span className={`rounded-md border px-2 py-0.5 text-xs font-medium ${planColorClass}`}>
              {planDisplay}
            </span>
          </div>

          {hasResetCredits && !compactResetCredits && (
            <div className="flex basis-full justify-end md:basis-auto">
              <ResetCreditsMenu compact={false} resetCredits={resetCredits} />
            </div>
          )}
        </div>

        {account.email && (
          <p className="min-w-0 truncate text-xs text-zinc-500 dark:text-zinc-400">
            <BlurredText blur={masked}>{account.email}</BlurredText>
          </p>
        )}
        {hasResetCredits && compactResetCredits && (
          <div className="mt-1.5 flex min-w-0 justify-end">
            <ResetCreditsMenu compact={compactResetCredits} resetCredits={resetCredits} />
          </div>
        )}
        {resetCreditsError && (
          <button
            type="button"
            onClick={() => void loadResetCredits()}
            disabled={resetCreditsLoading}
            title="Reset credits could not be checked."
            className="mt-1 text-xs text-amber-700 underline decoration-dotted disabled:opacity-50 dark:text-amber-400"
          >
            {resetCreditsLoading ? "Checking resets..." : "Retry reset check"}
          </button>
        )}
      </div>

      {/* Usage bars */}
      <div className="mb-3">
        <UsageBar usage={account.usage} loading={isRefreshing || account.usageLoading} />
      </div>

      {/* Metadata footer */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
        <div className="text-zinc-400 dark:text-zinc-500">
          Updated {formatLastRefresh(lastRefresh)}
        </div>
        {showSubscriptionStatus && (
          <div className={`text-right ${subscriptionStatus.className}`}>
            {subscriptionStatus.label}
          </div>
        )}
      </div>

      {/* Action bar — uniform h-9 rounded-lg controls (U25) */}
      <div className="flex items-center gap-2">
        {account.is_active ? (
          <button
            type="button"
            disabled
            className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-sm font-medium text-zinc-500 cursor-default dark:border-zinc-800 dark:bg-zinc-800/60 dark:text-zinc-400"
          >
            <CheckIcon className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            <span>Active</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={onSwitch}
            disabled={switching || switchDisabled}
            className={`flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50 ${
              codexRunning && !canAutoRestartDesktop
                ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
                : "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            }`}
            title={
              codexRunning
                ? canAutoRestartDesktop
                  ? "Switch account and restart Codex desktop"
                  : "Close running Codex processes and switch account"
                : "Switch to this account"
            }
          >
            {codexRunning && !canAutoRestartDesktop && !switching && (
              <AlertTriangleIcon className="h-4 w-4" />
            )}
            <span>
              {switching
                ? codexRunning && canAutoRestartDesktop
                  ? "Restarting..."
                  : "Switching..."
                : "Switch"}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={() => void onWarmup()}
          disabled={warmingUp}
          aria-label="Send warm-up request"
          title={warmingUp ? "Sending warm-up request..." : "Send warm-up request"}
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors duration-150 disabled:opacity-50 ${
            warmingUp
              ? "bg-amber-100 text-amber-600 dark:bg-amber-950/60 dark:text-amber-300"
              : "bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/70"
          }`}
        >
          <BoltIcon className="h-4 w-4" />
        </button>

        {onToggleAutoWarmup && (
          <button
            type="button"
            onClick={onToggleAutoWarmup}
            disabled={autoWarmupManagedByAll}
            className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition-colors duration-150 disabled:opacity-60 ${
              autoWarmupEnabled
                ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-950"
                : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
            }`}
            title={
              autoWarmupManagedByAll
                ? "Auto warm-up is enabled for all accounts"
                : autoWarmupEnabled
                  ? "Disable auto warm-up"
                  : "Enable auto warm-up"
            }
          >
            <RepeatIcon className="h-3.5 w-3.5" />
            <span className="tabular-nums">
              {autoWarmupLabel ?? (autoWarmupEnabled ? "On" : "Off")}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={toggleStatsOpen}
          aria-label={statsOpen ? "Hide token stats" : "Show token stats"}
          aria-expanded={statsOpen}
          title={statsOpen ? "Hide token stats" : "Show token stats"}
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors duration-150 ${
            statsOpen
              ? "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
              : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
          }`}
        >
          <ChartIcon className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={onDelete}
          aria-label="Remove account"
          title="Remove account"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-500 transition-colors duration-150 hover:bg-red-50 hover:text-red-600 dark:bg-zinc-800 dark:text-zinc-400 dark:hover:bg-red-950/60 dark:hover:text-red-400"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
      </div>

      <AccountUsageStats
        accountId={account.id}
        enabled={account.auth_mode === "chat_g_p_t"}
        open={statsOpen}
        cachedStats={cachedStats}
        onStatsLoaded={onStatsLoaded}
      />
    </div>
  );
}
