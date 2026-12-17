import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useAccounts } from "./hooks/useAccounts";
import { useDesktopReopen } from "./hooks/useDesktopReopen";
import { useCodexClosePreference } from "./hooks/useCodexClosePreference";
import { SessionRecoveryPanel } from "./components/SessionRecoveryPanel";
import { SettingsModal } from "./components/SettingsModal";
import { finishForceClose, type DesktopReopenPreference } from "./lib/desktopReopen";
import type { CodexClosePreference } from "./lib/codexClosePreference";
import { useForceCloseCodexProcesses } from "./hooks/useForceCloseCodexProcesses";
import {
  AccountCard,
  AddAccountModal,
  TotalUsageStats,
  UpdateChecker,
  WindowResizeBorders,
} from "./components";
import {
  BoltIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  EyeIcon,
  EyeOffIcon,
  MoonIcon,
  MoreVerticalIcon,
  RefreshIcon,
  SearchIcon,
  SunIcon,
} from "./components/Icons";
import type {
  AccountUsageStats,
  AccountWithUsage,
  CodexProcessInfo,
  DockDisplayMode,
  RefreshAllStatsResult,
  UsageInfo,
} from "./types";
import {
  exportFullBackupFile,
  importFullBackupFile,
  isTauriRuntime,
  invokeBackend,
} from "./lib/platform";
import {
  applyTheme,
  readStoredTheme,
  THEME_CHANGED_EVENT,
  THEME_STORAGE_KEY,
  type ThemeMode,
} from "./lib/theme";
import {
  AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
  AUTO_WARMUP_ALL_CHANGED_EVENT,
  AUTO_WARMUP_LEDGER_STORAGE_KEY,
  TIMED_WARMUP_LEDGER_STORAGE_KEY,
  normalizeTimedWarmupTimes,
  readAutoWarmupAllEnabled,
  readTimedWarmupEnabled,
  readTimedWarmupTimes,
  writeAutoWarmupAllEnabled,
  writeTimedWarmupEnabled,
  writeTimedWarmupTimes,
} from "./lib/autoWarmup";
import {
  getAutoWarmupWindowKey,
  getAutoWarmupWindowKind,
  getDueAutoWarmupWindow,
  type AutoWarmupWindow,
  type AutoWarmupWindowKind,
} from "./lib/autoWarmupPolicy";
import { getTauriWindow } from "./lib/tauriWindow";
import { readAutoResumeSessions, writeAutoResumeSessions, type RecoveryState, type RecoveryProgress, type RecoveryReport } from "./lib/sessionRecovery";
import "./App.css";

const AUTO_WARMUP_CHECK_INTERVAL_MS = 30 * 1000;
const AUTO_WARMUP_RETRY_BACKOFF_MS = 60 * 1000;
const LIMIT_FULL_THRESHOLD = 99.5;
const ACCOUNT_SEARCH_THRESHOLD = 8;
const SWITCH_ACCOUNT_BLOCKED_EVENT = "switch-account-blocked";
const CLOSE_BEHAVIOR_REQUESTED_EVENT = "close-behavior-requested";
interface SwitchAccountBlockedPayload {
  accountId?: string;
  error?: string;
}
const AUTO_SWITCH_STATUS_EVENT = "auto-switch-status";
const AUTO_SWITCH_RECOVERY_STARTED_EVENT = "auto-switch-recovery-started";
const AUTO_SWITCH_RECOVERY_PROGRESS_EVENT = "auto-switch-recovery-progress";
const AUTO_SWITCH_RECOVERY_COMPLETE_EVENT = "auto-switch-recovery-complete";
const AUTO_SWITCH_RECOVERY_ERROR_EVENT = "auto-switch-recovery-error";
interface AutoSwitchStatusPayload {
  kind: "switching" | "switched" | "no_quota" | "error";
  message: string;
  accountName?: string;
}
interface RecoveryStartedPayload {
  total: number;
}
interface RecoveryErrorPayload {
  message: string;
}
interface CloseBehaviorRequestedPayload {
  requestId?: number;
}
type AutoWarmupLedger = Record<
  string,
  {
    lastSuccessfulWarmupAt?: number;
    lastAutoWindowKey?: string;
    lastAutoWindowKind?: AutoWarmupWindowKind;
  }
>;
// Desktop auto warm-ups run in the native scheduler (src-tauri/src/auto_warmup.rs)
// because macOS suspends this webview while the window is closed to the menu bar.
const NATIVE_AUTO_WARMUP_STARTED_EVENT = "auto-warmup-started";
const NATIVE_AUTO_WARMUP_FINISHED_EVENT = "auto-warmup-finished";
interface NativeAutoWarmupStartedPayload {
  accountId: string;
}
interface NativeAutoWarmupFinishedPayload {
  accountId: string;
  accountName: string;
  kind: AutoWarmupWindowKind;
  entry: AutoWarmupLedger[string] | null;
  error: string | null;
}
const isMacOs =
  typeof navigator !== "undefined" &&
  /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent);

function readStoredStringArray(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readStoredAutoWarmupLedger(): AutoWarmupLedger {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AUTO_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const entries: Array<[string, AutoWarmupLedger[string]]> = [];
    for (const [accountId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;

      const entry: AutoWarmupLedger[string] = {};
      if (
        "lastSuccessfulWarmupAt" in value &&
        typeof value.lastSuccessfulWarmupAt === "number"
      ) {
        entry.lastSuccessfulWarmupAt = value.lastSuccessfulWarmupAt;
      }
      if ("lastAutoWindowKey" in value && typeof value.lastAutoWindowKey === "string") {
        entry.lastAutoWindowKey = value.lastAutoWindowKey;
      }
      if (
        "lastAutoWindowKind" in value &&
        (value.lastAutoWindowKind === "session" || value.lastAutoWindowKind === "weekly")
      ) {
        entry.lastAutoWindowKind = value.lastAutoWindowKind;
      }

      if (Object.keys(entry).length > 0) entries.push([accountId, entry]);
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function readStoredTimedWarmupLedger(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TIMED_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string"
      )
    );
  } catch {
    return {};
  }
}

function isLimitFull(usedPercent: number | null | undefined): boolean {
  return usedPercent !== null && usedPercent !== undefined && usedPercent >= LIMIT_FULL_THRESHOLD;
}

function getPreferredUsedPercent(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_used_percent ?? usage?.secondary_used_percent;
}

function getPreferredResetsAt(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_resets_at ?? usage?.secondary_resets_at;
}

function getTimedWarmupTargets(accounts: AccountWithUsage[]): AccountWithUsage[] {
  return accounts.filter(
    (account) =>
      account.usage &&
      !account.usageLoading &&
      !account.usage.error &&
      !isLimitFull(account.usage.secondary_used_percent)
  );
}

function matchesAccountSearch(
  account: AccountWithUsage,
  normalizedQuery: string
): boolean {
  if (!normalizedQuery) return true;

  return (
    account.name.toLowerCase().includes(normalizedQuery) ||
    account.email?.toLowerCase().includes(normalizedQuery) === true
  );
}

function App() {
  const {
    accounts,
    loading,
    error,
    loadAccounts,
    refreshUsage,
    refreshSingleUsage,
    warmupAccount,
    warmupAllAccounts,
    switchAccount,
    deleteAccount,
    renameAccount,
    importFromFile,
    exportAccountsSlimText,
    importAccountsSlimText,
    startOAuthLogin,
    completeOAuthLogin,
    cancelOAuthLogin,
    loadMaskedAccountIds,
    saveMaskedAccountIds,
  } = useAccounts();

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [configModalMode, setConfigModalMode] = useState<"slim_export" | "slim_import">(
    "slim_export"
  );
  const [configPayload, setConfigPayload] = useState("");
  const [configModalError, setConfigModalError] = useState<string | null>(null);
  const [configCopied, setConfigCopied] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [processInfo, setProcessInfo] = useState<CodexProcessInfo | null>(null);
  const [pendingSwitchAccountId, setPendingSwitchAccountId] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isOpeningCodex, setIsOpeningCodex] = useState(false);
  const [isExportingSlim, setIsExportingSlim] = useState(false);
  const [isImportingSlim, setIsImportingSlim] = useState(false);
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [isImportingFull, setIsImportingFull] = useState(false);
  const [isWarmingAll, setIsWarmingAll] = useState(false);
  const [warmingUpId, setWarmingUpId] = useState<string | null>(null);
  const [refreshSuccess, setRefreshSuccess] = useState(false);
  const [warmupToast, setWarmupToast] = useState<{
    message: string;
    isError: boolean;
  } | null>(null);
  const [autoWarmupAllEnabled, setAutoWarmupAllEnabled] = useState(() => {
    return readAutoWarmupAllEnabled();
  });
  const [autoWarmupAccountIds, setAutoWarmupAccountIds] = useState<Set<string>>(
    () => new Set(readStoredStringArray(AUTO_WARMUP_ACCOUNTS_STORAGE_KEY))
  );
  const [autoWarmupLedger, setAutoWarmupLedger] =
    useState<AutoWarmupLedger>(() => readStoredAutoWarmupLedger());
  const [autoWarmupRunningIds, setAutoWarmupRunningIds] = useState<Set<string>>(
    new Set()
  );
  const [timedWarmupEnabled, setTimedWarmupEnabled] = useState(() =>
    readTimedWarmupEnabled()
  );
  const [timedWarmupTimes, setTimedWarmupTimes] = useState<string[]>(() =>
    readTimedWarmupTimes()
  );
  const [isTimedWarmupOpen, setIsTimedWarmupOpen] = useState(false);
  const [timedWarmupRunning, setTimedWarmupRunning] = useState(false);
  const [timedWarmupDraft, setTimedWarmupDraft] = useState("");
  const [maskedAccounts, setMaskedAccounts] = useState<Set<string>>(new Set());
  const [accountSearchQuery, setAccountSearchQuery] = useState("");
  const [isAccountSearchOpen, setIsAccountSearchOpen] = useState(false);
  const isAccountSearchEnabled = accounts.length >= ACCOUNT_SEARCH_THRESHOLD;
  const [otherAccountsSort, setOtherAccountsSort] = useState<
    | "deadline_asc"
    | "deadline_desc"
    | "remaining_desc"
    | "remaining_asc"
    | "subscription_asc"
    | "subscription_desc"
  >("deadline_asc");
  const [isActionsMenuOpen, setIsActionsMenuOpen] = useState(false);
  const [isNavMenuOpen, setIsNavMenuOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [autoResumeSessions, setAutoResumeSessions] = useState(() => readAutoResumeSessions());
  const [recoveryState, setRecoveryState] = useState<RecoveryState | null>(null);
  const [isCompletingForceClose, setIsCompletingForceClose] = useState(false);
  const [statsByAccountId, setStatsByAccountId] = useState<Record<string, AccountUsageStats>>({});
  const [statsCacheLoading, setStatsCacheLoading] = useState(true);
  const [statsRefreshing, setStatsRefreshing] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [statsStatusNote, setStatsStatusNote] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const forceCloseInFlightRef = useRef(false);

  const loadCachedStats = useCallback(async () => {
    try {
      setStatsCacheLoading(true);
      const cachedList = await invokeBackend<AccountUsageStats[]>(
        "get_cached_accounts_usage_stats"
      );
      setStatsByAccountId(
        Object.fromEntries(cachedList.map((entry) => [entry.account_id, entry]))
      );
      setStatsError(null);
    } catch (err) {
      console.error("Failed to read cached token stats:", err);
      setStatsError(err instanceof Error ? err.message : String(err));
    } finally {
      setStatsCacheLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCachedStats();
  }, [loadCachedStats]);

  // Prune removed accounts from in-memory stats map without hitting the backend.
  useEffect(() => {
    const validIds = new Set(accounts.map((account) => account.id));
    setStatsByAccountId((prev) => {
      const entries = Object.entries(prev);
      if (entries.every(([id]) => validIds.has(id))) return prev;
      return Object.fromEntries(entries.filter(([id]) => validIds.has(id)));
    });
  }, [accounts]);

  const handleAccountStatsLoaded = useCallback((stats: AccountUsageStats) => {
    if (!stats.available || stats.error) return;
    setStatsByAccountId((prev) => ({
      ...prev,
      [stats.account_id]: stats,
    }));
  }, []);

  const runStatsRefresh = useCallback(async (forceRefresh: boolean) => {
    setStatsRefreshing(true);
    setStatsError(null);
    setStatsStatusNote(null);
    try {
      const result = await invokeBackend<RefreshAllStatsResult>(
        "refresh_all_accounts_usage_stats",
        { forceRefresh }
      );
      setStatsByAccountId(
        Object.fromEntries(result.stats.map((entry) => [entry.account_id, entry]))
      );
      if (result.failed_count > 0) {
        setStatsStatusNote(
          `${result.failed_count} ${
            result.failed_count === 1 ? "account" : "accounts"
          } could not be updated. Previous cached data was kept.`
        );
      }
    } catch (err) {
      setStatsError(err instanceof Error ? err.message : String(err));
    } finally {
      setStatsRefreshing(false);
    }
  }, []);

  const handleSyncMissingStats = useCallback(
    () => runStatsRefresh(false),
    [runStatsRefresh]
  );

  const handleRefreshAllStats = useCallback(
    () => runStatsRefresh(true),
    [runStatsRefresh]
  );

  const handleFetchSingleAccountStats = useCallback(
    async (accountId: string) => {
      setStatsError(null);
      setStatsStatusNote(null);
      try {
        const next = await invokeBackend<AccountUsageStats>("get_account_usage_stats", {
          accountId,
          forceRefresh: false,
        });
        if (next.available && !next.error) {
          handleAccountStatsLoaded(next);
        } else if (next.error) {
          setStatsError(next.error);
        }
      } catch (err) {
        setStatsError(err instanceof Error ? err.message : String(err));
      }
    },
    [handleAccountStatsLoaded]
  );

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const stop = await listen("desktop-reopen-settings-requested", () => {
        setIsSettingsOpen(true);
      });
      if (disposed) stop();
      else unlisten = stop;
    }).catch((err) => console.error("Failed to listen for settings requests:", err));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const navMenuRef = useRef<HTMLDivElement | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readStoredTheme);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  const [closeBehaviorPromptOpen, setCloseBehaviorPromptOpen] = useState(false);
  const [closeBehaviorDontAskAgain, setCloseBehaviorDontAskAgain] = useState(false);
  const [isCompletingCloseBehavior, setIsCompletingCloseBehavior] = useState(false);
  const accountsRef = useRef(accounts);
  const autoWarmupAccountIdsRef = useRef(autoWarmupAccountIds);
  const autoWarmupLedgerRef = useRef(autoWarmupLedger);
  const autoWarmupRunningIdsRef = useRef(autoWarmupRunningIds);
  const autoWarmupRetryAfterRef = useRef<Record<string, number>>({});
  const timedWarmupRunningRef = useRef(timedWarmupRunning);
  // Tracks the last calendar date (YYYY-MM-DD) each scheduled time fired on,
  // so each time triggers at most once per day.
  const timedWarmupLastFireRef = useRef<Record<string, string>>(readStoredTimedWarmupLedger());

  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);

  useEffect(() => {
    if (!isAccountSearchEnabled && accountSearchQuery) {
      setAccountSearchQuery("");
    }
  }, [accountSearchQuery, isAccountSearchEnabled]);

  useEffect(() => {
    autoWarmupAccountIdsRef.current = autoWarmupAccountIds;
  }, [autoWarmupAccountIds]);

  useEffect(() => {
    autoWarmupRunningIdsRef.current = autoWarmupRunningIds;
  }, [autoWarmupRunningIds]);

  useEffect(() => {
    timedWarmupRunningRef.current = timedWarmupRunning;
  }, [timedWarmupRunning]);

  useEffect(() => {
    try {
      writeTimedWarmupEnabled(timedWarmupEnabled);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupEnabled]);

  useEffect(() => {
    try {
      writeTimedWarmupTimes(timedWarmupTimes);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupTimes]);

  useEffect(() => {
    if (loading || error) return;

    const validAccountIds = new Set(accounts.map((account) => account.id));

    setAutoWarmupAccountIds((prev) => {
      const next = new Set(Array.from(prev).filter((id) => validAccountIds.has(id)));
      return next.size === prev.size ? prev : next;
    });

    setAutoWarmupLedger((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([accountId]) => validAccountIds.has(accountId))
      );
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });

    for (const accountId of Object.keys(autoWarmupRetryAfterRef.current)) {
      if (!validAccountIds.has(accountId)) {
        delete autoWarmupRetryAfterRef.current[accountId];
      }
    }
  }, [accounts, error, loading]);

  useEffect(() => {
    autoWarmupLedgerRef.current = autoWarmupLedger;
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_LEDGER_STORAGE_KEY,
        JSON.stringify(autoWarmupLedger)
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }
  }, [autoWarmupLedger]);

  useEffect(() => {
    try {
      writeAutoWarmupAllEnabled(autoWarmupAllEnabled);
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(AUTO_WARMUP_ALL_CHANGED_EVENT, autoWarmupAllEnabled))
        .catch((err) => console.error("Failed to sync tray auto warm-up:", err));
      // The ledger rides along so history from older builds migrates in the
      // same write that enables the native scheduler (newer entries win).
      void invokeBackend("set_auto_warmup_config", {
        enabledAll: autoWarmupAllEnabled,
        ledger: autoWarmupLedgerRef.current,
      }).catch((err) => console.error("Failed to sync native auto warm-up:", err));
    }
  }, [autoWarmupAllEnabled]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
        JSON.stringify(Array.from(autoWarmupAccountIds))
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }

    if (isTauriRuntime()) {
      void invokeBackend("set_auto_warmup_config", {
        accountIds: Array.from(autoWarmupAccountIds),
        ledger: autoWarmupLedgerRef.current,
      }).catch((err) => console.error("Failed to sync native auto warm-up:", err));
    }
  }, [autoWarmupAccountIds]);

  const handleTitlebarDrag = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!isTauriRuntime() || event.button !== 0) return;
      void getTauriWindow()?.startDragging();
    },
    []
  );

  const handleTitlebarDoubleClick = useCallback(() => {
    if (!isTauriRuntime()) return;
    void getTauriWindow()?.toggleMaximize();
  }, []);

  const toggleMask = (accountId: string) => {
    setMaskedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const allMasked =
    accounts.length > 0 && accounts.every((account) => maskedAccounts.has(account.id));

  const toggleMaskAll = () => {
    setMaskedAccounts((prev) => {
      const shouldMaskAll = !accounts.every((account) => prev.has(account.id));
      const next = shouldMaskAll ? new Set(accounts.map((account) => account.id)) : new Set<string>();
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const checkProcesses = useCallback(async () => {
    try {
      const info = await invokeBackend<CodexProcessInfo>("check_codex_processes");
      setProcessInfo((prev) => {
        if (
          prev &&
          prev.can_switch === info.can_switch &&
          prev.count === info.count &&
          prev.background_count === info.background_count &&
          prev.desktop_count === info.desktop_count &&
          prev.can_auto_restart_desktop === info.can_auto_restart_desktop &&
          prev.pids.length === info.pids.length &&
          prev.pids.every((pid, index) => pid === info.pids[index])
        ) {
          return prev;
        }
        return info;
      });
      return info;
    } catch (err) {
      console.error("Failed to check processes:", err);
      return null;
    }
  }, []);

  // Check processes on mount and periodically
  useEffect(() => {
    checkProcesses();
    const interval = setInterval(checkProcesses, 5000);
    return () => clearInterval(interval);
  }, [checkProcesses]);

  // Load masked accounts from storage on mount
  useEffect(() => {
    loadMaskedAccountIds().then((ids) => {
      if (ids.length > 0) {
        setMaskedAccounts(new Set(ids));
      }
    });
  }, [loadMaskedAccountIds]);

  useEffect(() => {
    if (!isActionsMenuOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!actionsMenuRef.current) return;
      if (!actionsMenuRef.current.contains(event.target as Node)) {
        setIsActionsMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isActionsMenuOpen]);

  useEffect(() => {
    if (!isNavMenuOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!navMenuRef.current) return;
      if (!navMenuRef.current.contains(event.target as Node)) {
        setIsNavMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isNavMenuOpen]);

  useEffect(() => {
    if (!isTimedWarmupOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!navMenuRef.current) return;
      if (!navMenuRef.current.contains(event.target as Node)) {
        setIsTimedWarmupOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isTimedWarmupOpen]);

  useEffect(() => {
    applyTheme(themeMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // Ignore storage errors; theme still works for current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(THEME_CHANGED_EVENT, themeMode))
        .catch((err) => console.error("Failed to sync tray theme:", err));
    }
  }, [themeMode]);

  useEffect(() => {
    if (!isTauriRuntime() || isMacOs) return;

    const appWindow = getTauriWindow();
    if (!appWindow) return;

    let unlisten: (() => void) | undefined;

    const syncMaximizedState = async () => {
      try {
        setIsWindowMaximized(await appWindow.isMaximized());
      } catch (err) {
        console.error("Failed to read window state:", err);
      }
    };

    void syncMaximizedState();

    appWindow
      .onResized(() => {
        void syncMaximizedState();
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch((err) => {
        console.error("Failed to watch window resize:", err);
      });

    return () => {
      unlisten?.();
    };
  }, []);

  const handleSwitch = async (accountId: string) => {
    let preparedRecoveryCount = 0;
    try {
      setSwitchingId(accountId);
      const latestProcessInfo = await checkProcesses();
      if (!latestProcessInfo) {
        showWarmupToast("Could not check running Codex processes. Try again.", true);
        return;
      }
      const willAutoRestartDesktop =
        !latestProcessInfo.can_switch && latestProcessInfo.can_auto_restart_desktop === true;
      if (!latestProcessInfo.can_switch && !willAutoRestartDesktop) {
        setPendingSwitchAccountId(accountId);
        setForceCloseConfirmOpen(true);
        return;
      }

      if (willAutoRestartDesktop && autoResumeSessions && isTauriRuntime()) {
        preparedRecoveryCount = await invokeBackend<number>("prepare_codex_session_recovery");
      }

      const switchResult = await switchAccount(accountId);
      const ideRestarted = switchResult?.ide_extensions_restarted ?? 0;
      const ideLabel =
        ideRestarted > 1 ? `${ideRestarted} IDE Codex extensions` : "IDE Codex extension";
      if (switchResult?.desktop_reopen_error) {
        if (preparedRecoveryCount > 0) {
          await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
        }
        showWarmupToast(
          `Account switched, but reopening Codex desktop failed: ${switchResult.desktop_reopen_error}`,
          true
        );
      } else if (switchResult?.desktop_restarted) {
        showWarmupToast(
          ideRestarted > 0
            ? `Account switched. Codex desktop and ${ideLabel} restarted.`
            : "Account switched. Codex desktop restarted."
        );
        if (preparedRecoveryCount > 0) {
          setRecoveryState({
            status: "running",
            progress: { completed: 0, total: preparedRecoveryCount, current_session_id: null },
          });
          let acceptingProgress = true;
          try {
            const { Channel } = await import("@tauri-apps/api/core");
            const onProgress = new Channel<RecoveryProgress>((progress) => {
              if (acceptingProgress) setRecoveryState({ status: "running", progress });
            });
            const report = await invokeBackend<RecoveryReport>("resume_codex_session_recovery", {
              onProgress,
            });
            acceptingProgress = false;
            setRecoveryState({ status: "complete", report });
          } catch (err) {
            acceptingProgress = false;
            setRecoveryState({
              status: "error",
              message: `Account switched, but auto-resume failed: ${formatWarmupError(err)}`,
            });
          }
        }
      } else {
        if (preparedRecoveryCount > 0) {
          await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
        }
        if (ideRestarted > 0) {
          showWarmupToast(`Account switched. ${ideLabel} restarted.`);
        }
      }
    } catch (err) {
      if (preparedRecoveryCount > 0) {
        await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
      }
      console.error("Failed to switch account:", err);
      const errorMessage = formatWarmupError(err);
      const latestProcessInfo = await checkProcesses();
      if (
        errorMessage.startsWith("Cannot switch accounts while") &&
        latestProcessInfo &&
        !latestProcessInfo.can_switch
      ) {
        setPendingSwitchAccountId(accountId);
        setForceCloseConfirmOpen(true);
      } else {
        showWarmupToast(`Switch failed: ${errorMessage}`, true);
      }
    } finally {
      setSwitchingId(null);
      void checkProcesses();
    }
  };

  const handleDelete = async (accountId: string) => {
    if (deleteConfirmId !== accountId) {
      setDeleteConfirmId(accountId);
      setTimeout(() => setDeleteConfirmId(null), 3000);
      return;
    }

    try {
      await deleteAccount(accountId);
      setDeleteConfirmId(null);
    } catch (err) {
      console.error("Failed to delete account:", err);
    }
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    setRefreshSuccess(false);
    try {
      await refreshUsage(undefined, { refreshMetadata: true });
      setRefreshSuccess(true);
      setTimeout(() => setRefreshSuccess(false), 2000);
    } finally {
      setIsRefreshing(false);
    }
  };

  const showWarmupToast = useCallback((message: string, isError = false) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setWarmupToast({ message, isError });
    toastTimerRef.current = setTimeout(() => setWarmupToast(null), isError ? 10000 : 2500);
  }, []);

  const formatWarmupError = useCallback((err: unknown) => {
    if (!err) return "Unknown error";
    if (err instanceof Error && err.message) return err.message;
    if (typeof err === "string") return err;
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown error";
    }
  }, []);

  const markSuccessfulWarmup = useCallback(
    (accountId: string, timestamp = Date.now(), window?: AutoWarmupWindow) => {
      delete autoWarmupRetryAfterRef.current[accountId];
      setAutoWarmupLedger((prev) => ({
        ...prev,
        [accountId]: {
          lastSuccessfulWarmupAt: timestamp,
          ...(window
            ? {
                lastAutoWindowKey: getAutoWarmupWindowKey(window),
                lastAutoWindowKind: window.kind,
              }
            : {}),
        },
      }));
    },
    []
  );

  const {
    forceCloseConfirmOpen,
    setForceCloseConfirmOpen,
    isForceClosingCodex: isKillingCodex,
    closeCodexProcesses,
  } = useForceCloseCodexProcesses({
    processCount: processInfo?.count ?? 0,
    checkProcesses,
    showToast: showWarmupToast,
    formatError: formatWarmupError,
  });
  const isForceClosingCodex = isKillingCodex || isCompletingForceClose;
  const desktopReopen = useDesktopReopen(forceCloseConfirmOpen);
  const codexClose = useCodexClosePreference(forceCloseConfirmOpen);
  const saveDesktopReopenPreference = (value: DesktopReopenPreference) => {
    try {
      desktopReopen.savePreference(value);
    } catch (err) {
      showWarmupToast(`Could not save preference: ${formatWarmupError(err)}`, true);
    }
  };
  const saveCodexClosePreference = (value: CodexClosePreference) => {
    try {
      codexClose.savePreference(value);
    } catch (err) {
      showWarmupToast(`Could not save close preference: ${formatWarmupError(err)}`, true);
    }
  };


  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let unlistenAutoWarmup: (() => void) | undefined;
    let unlistenCloseBehavior: (() => void) | undefined;
    let unlistenAutoSwitchStatus: (() => void) | undefined;
    let unlistenRecoveryStarted: (() => void) | undefined;
    let unlistenRecoveryProgress: (() => void) | undefined;
    let unlistenRecoveryComplete: (() => void) | undefined;
    let unlistenRecoveryError: (() => void) | undefined;
    let disposed = false;

    void invokeBackend<{ auto_resume_sessions?: boolean }>("get_display_settings")
      .then((settings) => {
        if (!disposed && typeof settings.auto_resume_sessions === "boolean") {
          setAutoResumeSessions(settings.auto_resume_sessions);
          try {
            writeAutoResumeSessions(settings.auto_resume_sessions);
          } catch {
            // Ignore localStorage failures; backend settings remain authoritative.
          }
        }
      })
      .catch(() => {});

    void (async () => {
      if (!isTauriRuntime()) return;
      const { listen } = await import("@tauri-apps/api/event");
      unlisten = await listen<SwitchAccountBlockedPayload>(
        SWITCH_ACCOUNT_BLOCKED_EVENT,
        async (event) => {
          if (forceCloseInFlightRef.current) return;
          const latestProcessInfo = await checkProcesses();
          const accountId = event.payload?.accountId;

          if (accountId && latestProcessInfo && !latestProcessInfo.can_switch) {
            setPendingSwitchAccountId(accountId);
            setForceCloseConfirmOpen(true);
            return;
          }

          if (accountId && latestProcessInfo?.can_switch) {
            try {
              setSwitchingId(accountId);
              await switchAccount(accountId);
              setPendingSwitchAccountId(null);
              showWarmupToast("Switched account from tray.");
            } catch (err) {
              console.error("Failed to retry tray account switch:", err);
              showWarmupToast(`Switch failed: ${formatWarmupError(err)}`, true);
            } finally {
              setSwitchingId(null);
            }
            return;
          }

          showWarmupToast(
            event.payload?.error || "Account switch was blocked.",
            true
          );
        }
      );
      unlistenAutoWarmup = await listen<boolean>(
        AUTO_WARMUP_ALL_CHANGED_EVENT,
        ({ payload }) => {
          if (typeof payload === "boolean") {
            setAutoWarmupAllEnabled(payload);
          }
        }
      );
      unlistenCloseBehavior = await listen<CloseBehaviorRequestedPayload>(
        CLOSE_BEHAVIOR_REQUESTED_EVENT,
        ({ payload }) => {
          const requestId = payload?.requestId;
          if (typeof requestId === "number") {
            void invokeBackend("ack_close_behavior_prompt", { requestId });
          }
          setCloseBehaviorDontAskAgain(false);
          setCloseBehaviorPromptOpen(true);
        }
      );
      unlistenAutoSwitchStatus = await listen<AutoSwitchStatusPayload>(
        AUTO_SWITCH_STATUS_EVENT,
        ({ payload }) => {
          if (!payload?.message) return;
          showWarmupToast(
            payload.message,
            payload.kind === "error" || payload.kind === "no_quota"
          );
          if (payload.kind === "switched" || payload.kind === "error") {
            void checkProcesses();
          }
        }
      );
      unlistenRecoveryStarted = await listen<RecoveryStartedPayload>(
        AUTO_SWITCH_RECOVERY_STARTED_EVENT,
        ({ payload }) => {
          setRecoveryState({
            status: "running",
            progress: { completed: 0, total: payload?.total ?? 0, current_session_id: null },
          });
        }
      );
      unlistenRecoveryProgress = await listen<RecoveryProgress>(
        AUTO_SWITCH_RECOVERY_PROGRESS_EVENT,
        ({ payload }) => {
          if (payload) {
            setRecoveryState({ status: "running", progress: payload });
          }
        }
      );
      unlistenRecoveryComplete = await listen<RecoveryReport>(
        AUTO_SWITCH_RECOVERY_COMPLETE_EVENT,
        ({ payload }) => {
          if (payload) {
            setRecoveryState({ status: "complete", report: payload });
          }
        }
      );
      unlistenRecoveryError = await listen<RecoveryErrorPayload>(
        AUTO_SWITCH_RECOVERY_ERROR_EVENT,
        ({ payload }) => {
          if (payload?.message) {
            setRecoveryState({ status: "error", message: payload.message });
          }
        }
      );
    })();

    return () => {
      disposed = true;
      unlisten?.();
      unlistenAutoWarmup?.();
      unlistenCloseBehavior?.();
      unlistenAutoSwitchStatus?.();
      unlistenRecoveryStarted?.();
      unlistenRecoveryProgress?.();
      unlistenRecoveryComplete?.();
      unlistenRecoveryError?.();
    };
  }, [checkProcesses, formatWarmupError, setForceCloseConfirmOpen, showWarmupToast, switchAccount]);

  const handleCloseBehaviorChoice = useCallback(
    async (mode: DockDisplayMode) => {
      try {
        setIsCompletingCloseBehavior(true);
        await invokeBackend("complete_close_behavior", {
          mode,
          dontAskAgain: closeBehaviorDontAskAgain,
        });
        setCloseBehaviorPromptOpen(false);
      } catch (err) {
        console.error("Failed to complete close behavior:", err);
        showWarmupToast(`Close failed: ${formatWarmupError(err)}`, true);
      } finally {
        setIsCompletingCloseBehavior(false);
      }
    },
    [closeBehaviorDontAskAgain, formatWarmupError, showWarmupToast]
  );

  const saveAutoResumeSessions = (enabled: boolean) => {
    try {
      writeAutoResumeSessions(enabled);
      setAutoResumeSessions(enabled);
      void invokeBackend("set_auto_resume_sessions", { enabled }).catch((err) => {
        showWarmupToast(`Could not save auto-resume preference: ${formatWarmupError(err)}`, true);
      });
    } catch (err) {
      showWarmupToast(`Could not save auto-resume preference: ${formatWarmupError(err)}`, true);
    }
  };

  const handleForceCloseConfirm = async () => {
    if (forceCloseInFlightRef.current || desktopReopen.checking) return;
    forceCloseInFlightRef.current = true;
    const accountId = pendingSwitchAccountId;
    const shouldReopen = desktopReopen.available && desktopReopen.reopen;
    let preparedRecoveryCount = 0;
    let reopened = false;
    setIsCompletingForceClose(true);
    try {
      if (accountId && autoResumeSessions && shouldReopen) {
        preparedRecoveryCount = await invokeBackend<number>("prepare_codex_session_recovery");
      }
      try {
        desktopReopen.rememberSelection();
      } catch (err) {
        showWarmupToast(`Could not save preference: ${formatWarmupError(err)}`, true);
      }
      try {
        codexClose.rememberSelection();
      } catch (err) {
        showWarmupToast(`Could not save close preference: ${formatWarmupError(err)}`, true);
      }
      const result = await closeCodexProcesses(shouldReopen, codexClose.forceClose);
      if (!result?.processInfo?.can_switch) {
        if (preparedRecoveryCount > 0) {
          await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
        }
        return;
      }

      await finishForceClose(
        { canSwitch: true, reopenToken: result.reopenToken },
        accountId ? async () => {
          setSwitchingId(accountId);
          await switchAccount(accountId);
          showWarmupToast(`Switched account after ${codexClose.forceClose ? "force closing" : "closing"} Codex.`);
        } : null,
        async (token) => {
          try {
            await invokeBackend("reopen_closed_codex_desktop", { token });
            reopened = true;
            showWarmupToast(accountId ? "Account switched. Codex desktop reopened." : "Codex desktop reopened.");
          } catch (err) {
            showWarmupToast(`Codex closed${accountId ? " and account switched" : ""}, but reopening failed: ${formatWarmupError(err)}`, true);
          }
        },
      );
      if (preparedRecoveryCount > 0 && reopened) {
        setRecoveryState({ status: "running", progress: { completed: 0, total: preparedRecoveryCount, current_session_id: null } });
        let acceptingProgress = true;
        try {
          const { Channel } = await import("@tauri-apps/api/core");
          const onProgress = new Channel<RecoveryProgress>((progress) => {
            if (acceptingProgress) setRecoveryState({ status: "running", progress });
          });
          const report = await invokeBackend<RecoveryReport>("resume_codex_session_recovery", { onProgress });
          acceptingProgress = false;
          setRecoveryState({ status: "complete", report });
        } catch (err) {
          acceptingProgress = false;
          setRecoveryState({ status: "error", message: `Account switched, but auto-resume failed: ${formatWarmupError(err)}` });
        }
      } else if (preparedRecoveryCount > 0) {
        await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
      } else if (accountId && autoResumeSessions && reopened) {
        setRecoveryState({ status: "complete", report: { resumed: [], skipped: [], failed: [], timed_out: false } });
      }
      if (shouldReopen && !result.reopenToken) {
        showWarmupToast("No closed desktop app could be identified for reopening. Open Codex manually.", true);
      }
    } catch (err) {
      if (preparedRecoveryCount > 0) {
        await invokeBackend("cancel_codex_session_recovery").catch(() => undefined);
      }
      console.error("Failed to switch account after closing Codex:", err);
      showWarmupToast(`Switch failed after closing Codex: ${formatWarmupError(err)}`, true);
    } finally {
      setPendingSwitchAccountId(null);
      setSwitchingId(null);
      setIsCompletingForceClose(false);
      forceCloseInFlightRef.current = false;
      void checkProcesses();
    }
  };

  const handleWarmupAccount = async (accountId: string, accountName: string) => {
    try {
      setWarmingUpId(accountId);
      await warmupAccount(accountId);
      markSuccessfulWarmup(accountId);
      showWarmupToast(`Warm-up sent for ${accountName}`);
    } catch (err) {
      console.error("Failed to warm up account:", err);
      showWarmupToast(
        `Warm-up failed for ${accountName}: ${formatWarmupError(err)}`,
        true
      );
    } finally {
      setWarmingUpId(null);
    }
  };

  const handleWarmupAll = async () => {
    try {
      setIsWarmingAll(true);
      const summary = await warmupAllAccounts();
      if (summary.total_accounts === 0) {
        showWarmupToast("No accounts available for warm-up", true);
        return;
      }

      const warmedAt = Date.now();
      const failedAccountIds = new Set(summary.failed_account_ids);
      accounts.forEach((account) => {
        if (!failedAccountIds.has(account.id)) {
          markSuccessfulWarmup(account.id, warmedAt);
        }
      });

      if (summary.failed_account_ids.length === 0) {
        showWarmupToast(
          `Warm-up sent for all ${summary.warmed_accounts} account${
            summary.warmed_accounts === 1 ? "" : "s"
          }`
        );
      } else {
        showWarmupToast(
          `Warmed ${summary.warmed_accounts}/${summary.total_accounts}. Failed: ${summary.failed_account_ids.length}`,
          true
        );
      }
    } catch (err) {
      console.error("Failed to warm up all accounts:", err);
      showWarmupToast(`Warm-up all failed: ${formatWarmupError(err)}`, true);
    } finally {
      setIsWarmingAll(false);
    }
  };

  const toggleAutoWarmupAccount = (accountId: string) => {
    setAutoWarmupAccountIds((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      return next;
    });
  };

  const getDueAutoWarmupForAccount = useCallback(
    (accountId: string, usage: UsageInfo | undefined) => {
      return getDueAutoWarmupWindow(usage, autoWarmupLedgerRef.current[accountId]);
    },
    []
  );

  const formatWindowDuration = (minutes: number | null | undefined): string => {
    if (!minutes || minutes <= 0) return "";
    if (minutes < 24 * 60) {
      return `${Math.ceil(minutes / 60)}h`;
    }
    return `${Math.ceil(minutes / (24 * 60))}d`;
  };

  const getAutoWarmupLabel = useCallback(
    (
      usage: UsageInfo | undefined,
      isEnabled: boolean,
      isRunning: boolean
    ) => {
      if (isRunning) return "Warming...";
      if (!isEnabled) return "off";
      if (!usage || usage.error) return "on";

      const windowKind = getAutoWarmupWindowKind(usage);
      if (windowKind === "session" && isLimitFull(usage.secondary_used_percent)) {
        const weeklyDuration = formatWindowDuration(usage.secondary_window_minutes);
        return weeklyDuration ? `Waiting ${weeklyDuration}` : "Waiting reset";
      }
      if (windowKind === "session") {
        return formatWindowDuration(usage.primary_window_minutes) || "5h";
      }
      if (windowKind === "weekly") {
        return formatWindowDuration(usage.secondary_window_minutes) || "7d";
      }

      return "on";
    },
    []
  );

  const headerAutoWarmupLabel = useMemo(() => {
    if (autoWarmupRunningIds.size > 0) return "Auto warming...";
    return autoWarmupAllEnabled || autoWarmupAccountIds.size > 0
      ? "Auto: on"
      : "Auto: off";
  }, [autoWarmupAccountIds.size, autoWarmupAllEnabled, autoWarmupRunningIds]);

  const timedWarmupTargetsReady = useMemo(
    () =>
      accounts.length > 0 &&
      accounts.every((account) => account.usage && !account.usageLoading),
    [accounts]
  );

  const timedWarmupTargetCount = useMemo(
    () => getTimedWarmupTargets(accounts).length,
    [accounts]
  );

  const backOffAutoWarmupRetry = useCallback((accountId: string) => {
    autoWarmupRetryAfterRef.current[accountId] =
      Date.now() + AUTO_WARMUP_RETRY_BACKOFF_MS;
  }, []);

  const runAutoWarmupForAccount = useCallback(
    async (accountId: string, accountName: string) => {
      setAutoWarmupRunningIds((prev) => new Set(prev).add(accountId));

      try {
        let freshUsage: UsageInfo;
        try {
          freshUsage = await refreshSingleUsage(accountId);
        } catch (err) {
          console.error("Auto warm-up usage refresh failed:", err);
          backOffAutoWarmupRetry(accountId);
          return;
        }

        const window = getDueAutoWarmupForAccount(accountId, freshUsage);
        if (!window) return;

        await warmupAccount(accountId);
        markSuccessfulWarmup(accountId, Date.now(), window);
        const modeLabel = window.kind === "session" ? "5h" : "weekly";
        showWarmupToast(`Auto ${modeLabel} warm-up sent for ${accountName}`);
      } catch (err) {
        console.error("Auto warm-up failed:", err);
        backOffAutoWarmupRetry(accountId);
        showWarmupToast(
          `Auto warm-up failed for ${accountName}: ${formatWarmupError(err)}`,
          true
        );
      } finally {
        setAutoWarmupRunningIds((prev) => {
          const next = new Set(prev);
          next.delete(accountId);
          return next;
        });
      }
    },
    [
      backOffAutoWarmupRetry,
      formatWarmupError,
      getDueAutoWarmupForAccount,
      markSuccessfulWarmup,
      refreshSingleUsage,
      showWarmupToast,
      warmupAccount,
    ]
  );

  // Mirror the native scheduler's progress (it keeps running while this
  // webview is suspended, so these events may arrive late, after a wake-up).
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const unlistenStarted = await listen<NativeAutoWarmupStartedPayload>(
        NATIVE_AUTO_WARMUP_STARTED_EVENT,
        ({ payload }) => {
          setAutoWarmupRunningIds((prev) => new Set(prev).add(payload.accountId));
        }
      );
      const unlistenFinished = await listen<NativeAutoWarmupFinishedPayload>(
        NATIVE_AUTO_WARMUP_FINISHED_EVENT,
        ({ payload }) => {
          setAutoWarmupRunningIds((prev) => {
            const next = new Set(prev);
            next.delete(payload.accountId);
            return next;
          });

          if (payload.error) {
            showWarmupToast(
              `Auto warm-up failed for ${payload.accountName}: ${payload.error}`,
              true
            );
            return;
          }

          const entry = payload.entry;
          if (entry) {
            setAutoWarmupLedger((prev) => ({ ...prev, [payload.accountId]: entry }));
          }
          const modeLabel = payload.kind === "session" ? "5h" : "weekly";
          showWarmupToast(`Auto ${modeLabel} warm-up sent for ${payload.accountName}`);
          void refreshSingleUsage(payload.accountId).catch(() => {});
        }
      );

      if (disposed) {
        unlistenStarted();
        unlistenFinished();
      } else {
        unlisteners.push(unlistenStarted, unlistenFinished);
      }
    })();

    return () => {
      disposed = true;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [refreshSingleUsage, showWarmupToast]);

  useEffect(() => {
    // The desktop app hands auto warm-up to the native scheduler.
    if (isTauriRuntime()) return;
    if (!autoWarmupAllEnabled && autoWarmupAccountIds.size === 0) return;

    const checkAutoWarmup = () => {
      for (const account of accountsRef.current) {
        const autoEnabled =
          autoWarmupAllEnabled || autoWarmupAccountIdsRef.current.has(account.id);
        if (!autoEnabled || autoWarmupRunningIdsRef.current.has(account.id)) continue;

        const retryAfter = autoWarmupRetryAfterRef.current[account.id];
        if (retryAfter && Date.now() < retryAfter) continue;

        if (!getDueAutoWarmupForAccount(account.id, account.usage)) continue;

        void runAutoWarmupForAccount(account.id, account.name);
      }
    };

    checkAutoWarmup();
    const interval = window.setInterval(
      checkAutoWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    autoWarmupAccountIds.size,
    autoWarmupAllEnabled,
    getDueAutoWarmupForAccount,
    runAutoWarmupForAccount,
  ]);

  const runTimedWarmup = useCallback(async () => {
    const targets = getTimedWarmupTargets(accountsRef.current);
    if (targets.length === 0) return;

    setTimedWarmupRunning(true);
    try {
      const warmedAt = Date.now();
      let warmed = 0;
      let failed = 0;
      for (const account of targets) {
        try {
          await warmupAccount(account.id);
          markSuccessfulWarmup(account.id, warmedAt);
          warmed += 1;
        } catch (err) {
          console.error("Timed warm-up failed:", err);
          failed += 1;
        }
      }

      if (failed === 0) {
        showWarmupToast(
          `Timed warm-up sent for ${warmed} account${warmed === 1 ? "" : "s"}`
        );
      } else {
        showWarmupToast(`Timed warm-up: ${warmed} ok, ${failed} failed`, true);
      }
    } finally {
      setTimedWarmupRunning(false);
    }
  }, [markSuccessfulWarmup, showWarmupToast, warmupAccount]);

  useEffect(() => {
    if (!timedWarmupEnabled || timedWarmupTimes.length === 0) return;

    const checkTimedWarmup = () => {
      if (timedWarmupRunningRef.current) return;

      const now = new Date();
      const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(
        now.getMinutes()
      ).padStart(2, "0")}`;

      // Only fire during the scheduled minute itself; a missed time (e.g. while
      // asleep) is skipped rather than warmed late at the wrong moment.
      if (!timedWarmupTimes.includes(currentTime)) return;
      if (timedWarmupLastFireRef.current[currentTime] === todayKey) return;
      if (!timedWarmupTargetsReady || timedWarmupTargetCount === 0) return;

      // Mark before running so a slow warm-up can't double-fire on the next tick.
      timedWarmupLastFireRef.current[currentTime] = todayKey;
      try {
        window.localStorage.setItem(
          TIMED_WARMUP_LEDGER_STORAGE_KEY,
          JSON.stringify(timedWarmupLastFireRef.current)
        );
      } catch {
        // Ignore storage errors; timed warm-up still works for the current session.
      }
      void runTimedWarmup();
    };

    checkTimedWarmup();
    const interval = window.setInterval(
      checkTimedWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    timedWarmupEnabled,
    timedWarmupTimes,
    timedWarmupTargetsReady,
    timedWarmupTargetCount,
    runTimedWarmup,
  ]);

  const handleAddTimedWarmupTime = useCallback(() => {
    const normalized = normalizeTimedWarmupTimes([timedWarmupDraft]);
    if (normalized.length === 0) return;
    setTimedWarmupTimes((prev) =>
      normalizeTimedWarmupTimes([...prev, normalized[0]])
    );
    setTimedWarmupDraft("");
  }, [timedWarmupDraft]);

  const handleRemoveTimedWarmupTime = useCallback((time: string) => {
    setTimedWarmupTimes((prev) => prev.filter((entry) => entry !== time));
  }, []);

  const timedWarmupLabel = useMemo(() => {
    if (timedWarmupRunning) return "Timed warming...";
    if (!timedWarmupEnabled || timedWarmupTimes.length === 0) return "Timed: off";

    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const upcoming = timedWarmupTimes.find((time) => {
      const [hours, minutes] = time.split(":").map(Number);
      return hours * 60 + minutes > nowMinutes;
    });
    return `Timed: ${upcoming ?? timedWarmupTimes[0]}`;
  }, [timedWarmupEnabled, timedWarmupRunning, timedWarmupTimes]);

  const handleExportSlimText = async () => {
    setConfigModalMode("slim_export");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);

    try {
      setIsExportingSlim(true);
      const payload = await exportAccountsSlimText();
      setConfigPayload(payload);
      showWarmupToast(`Slim text exported (${accounts.length} accounts).`);
    } catch (err) {
      console.error("Failed to export slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast("Slim export failed", true);
    } finally {
      setIsExportingSlim(false);
    }
  };

  const openImportSlimTextModal = () => {
    setConfigModalMode("slim_import");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);
  };

  const handleImportSlimText = async () => {
    if (!configPayload.trim()) {
      setConfigModalError("Please paste the slim text string first.");
      return;
    }

    try {
      setIsImportingSlim(true);
      setConfigModalError(null);
      const summary = await importAccountsSlimText(configPayload);
      setMaskedAccounts(new Set());
      setIsConfigModalOpen(false);
      showWarmupToast(
        `Imported ${summary.imported_count}, skipped ${summary.skipped_count} (total ${summary.total_in_payload})`
      );
    } catch (err) {
      console.error("Failed to import slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast("Slim import failed", true);
    } finally {
      setIsImportingSlim(false);
    }
  };

  const handleExportFullFile = async () => {
    try {
      setIsExportingFull(true);
      const exported = await exportFullBackupFile();
      if (!exported) return;
      showWarmupToast("Full encrypted file exported.");
    } catch (err) {
      console.error("Failed to export full encrypted file:", err);
      showWarmupToast("Full export failed", true);
    } finally {
      setIsExportingFull(false);
    }
  };

  const handleImportFullFile = async () => {
    try {
      setIsImportingFull(true);
      const summary = await importFullBackupFile();
      if (!summary) return;
      const accountList = await loadAccounts();
      await refreshUsage(accountList);
      const maskedIds = await loadMaskedAccountIds();
      setMaskedAccounts(new Set(maskedIds));
      showWarmupToast(
        `Imported ${summary.imported_count}, skipped ${summary.skipped_count} (total ${summary.total_in_payload})`
      );
    } catch (err) {
      console.error("Failed to import full encrypted file:", err);
      showWarmupToast("Full import failed", true);
    } finally {
      setIsImportingFull(false);
    }
  };

  const handleOpenCodexApp = async () => {
    try {
      setIsOpeningCodex(true);
      await invokeBackend("open_codex_app");
      showWarmupToast("Codex app opened.");
      setTimeout(() => {
        void checkProcesses();
      }, 1500);
    } catch (err) {
      console.error("Failed to open Codex app:", err);
      showWarmupToast(`Open Codex failed: ${formatWarmupError(err)}`, true);
    } finally {
      setIsOpeningCodex(false);
    }
  };

  const activeAccount = accounts.find((a) => a.is_active);
  const otherAccounts = accounts.filter((a) => !a.is_active);
  const hasRunningProcesses = processInfo && processInfo.count > 0;
  const pendingSwitchAccount = useMemo(
    () => accounts.find((account) => account.id === pendingSwitchAccountId),
    [accounts, pendingSwitchAccountId]
  );
  const closeConfirmLabel = pendingSwitchAccount
    ? "Close and switch account"
    : "Close Codex";

  const sortedOtherAccounts = useMemo(() => {
    const getResetDeadline = (resetAt: number | null | undefined) =>
      resetAt ?? Number.POSITIVE_INFINITY;

    const getSubscriptionDeadline = (expiresAt: string | null | undefined) => {
      if (!expiresAt) return null;
      const timestamp = new Date(expiresAt).getTime();
      return Number.isNaN(timestamp) ? null : timestamp;
    };

    const compareOptionalNumber = (
      aValue: number | null,
      bValue: number | null,
      direction: "asc" | "desc"
    ) => {
      if (aValue === null && bValue === null) return 0;
      if (aValue === null) return 1;
      if (bValue === null) return -1;
      return direction === "asc" ? aValue - bValue : bValue - aValue;
    };

    const getRemainingPercent = (usedPercent: number | null | undefined) => {
      if (usedPercent === null || usedPercent === undefined) {
        return Number.NEGATIVE_INFINITY;
      }
      return Math.max(0, 100 - usedPercent);
    };

    return [...otherAccounts].sort((a, b) => {
      if (
        otherAccountsSort === "subscription_asc" ||
        otherAccountsSort === "subscription_desc"
      ) {
        const subscriptionDiff = compareOptionalNumber(
          getSubscriptionDeadline(a.subscription_expires_at),
          getSubscriptionDeadline(b.subscription_expires_at),
          otherAccountsSort === "subscription_asc" ? "asc" : "desc"
        );
        if (subscriptionDiff !== 0) return subscriptionDiff;

        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) return deadlineDiff;

        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;

        return a.name.localeCompare(b.name);
      }

      if (otherAccountsSort === "deadline_asc" || otherAccountsSort === "deadline_desc") {
        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) {
          return otherAccountsSort === "deadline_asc" ? deadlineDiff : -deadlineDiff;
        }
        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;
        return a.name.localeCompare(b.name);
      }

      const remainingDiff =
        getRemainingPercent(getPreferredUsedPercent(b.usage)) -
        getRemainingPercent(getPreferredUsedPercent(a.usage));
      if (otherAccountsSort === "remaining_desc" && remainingDiff !== 0) {
        return remainingDiff;
      }
      if (otherAccountsSort === "remaining_asc" && remainingDiff !== 0) {
        return -remainingDiff;
      }
      const deadlineDiff =
        getResetDeadline(getPreferredResetsAt(a.usage)) -
        getResetDeadline(getPreferredResetsAt(b.usage));
      if (deadlineDiff !== 0) return deadlineDiff;
      return a.name.localeCompare(b.name);
    });
  }, [otherAccounts, otherAccountsSort]);

  const normalizedAccountSearchQuery = isAccountSearchEnabled
    ? accountSearchQuery.trim().toLowerCase()
    : "";
  const hasMatchingActiveAccount =
    activeAccount !== undefined &&
    matchesAccountSearch(activeAccount, normalizedAccountSearchQuery);
  const visibleOtherAccounts = useMemo(
    () =>
      sortedOtherAccounts.filter((account) =>
        matchesAccountSearch(account, normalizedAccountSearchQuery)
      ),
    [normalizedAccountSearchQuery, sortedOtherAccounts]
  );
  const hasNoMatchingAccounts =
    normalizedAccountSearchQuery.length > 0 &&
    !hasMatchingActiveAccount &&
    visibleOtherAccounts.length === 0;

  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <WindowResizeBorders isMaximized={isWindowMaximized} />
      <header className="sticky top-0 z-40 border-b border-zinc-200 bg-white/95 backdrop-blur-xs dark:border-zinc-800 dark:bg-zinc-900/95">
        <div className="flex h-9 items-center px-3">
          <div
            onMouseDown={handleTitlebarDrag}
            onDoubleClick={handleTitlebarDoubleClick}
            className={`h-full flex-1 select-none cursor-default ${isMacOs ? "ml-18 mr-2" : "mr-3"}`}
          />
          {isTauriRuntime() && !isMacOs && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  void getTauriWindow()?.minimize();
                }}
                aria-label="Minimize window"
                className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                title="Minimize"
              >
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <path d="M5 12h14" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => {
                  void getTauriWindow()?.toggleMaximize();
                }}
                aria-label={isWindowMaximized ? "Restore window" : "Maximize window"}
                className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                title={isWindowMaximized ? "Restore" : "Maximize"}
              >
                {isWindowMaximized ? (
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <path d="M9 9h10v10H9z" strokeWidth="2" />
                    <path d="M5 15V5h10" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <rect x="5" y="5" width="14" height="14" strokeWidth="2" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  void getTauriWindow()?.close();
                }}
                aria-label="Close window"
                className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition-colors duration-150 hover:bg-red-500 hover:text-white dark:text-zinc-400 dark:hover:bg-red-500 dark:hover:text-white"
                title="Close"
              >
                <CloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        <div className="mx-auto max-w-5xl px-6 pb-3.5 pt-1">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_max-content] md:items-center md:gap-4">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                    Codex Switcher
                  </h1>
                  {processInfo && (
                    <div className="inline-flex items-center gap-1.5">
                      <span
                        className={`inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-xs font-medium tabular-nums ${
                          hasRunningProcesses
                            ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-300"
                            : "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/80 dark:bg-emerald-950/50 dark:text-emerald-300"
                        }`}
                      >
                        <span
                          className={`inline-block h-1.5 w-1.5 rounded-full ${
                            hasRunningProcesses ? "bg-amber-500" : "bg-emerald-500"
                          }`}
                          aria-hidden="true"
                        />
                        <span>
                          {hasRunningProcesses
                            ? `${processInfo.count} running`
                            : "Idle"}
                        </span>
                      </span>
                      {hasRunningProcesses && (
                        <button
                          type="button"
                          onClick={() => {
                            setPendingSwitchAccountId(null);
                            setForceCloseConfirmOpen(true);
                          }}
                          disabled={isForceClosingCodex}
                          className="inline-flex h-6 items-center rounded-md border border-red-200 bg-red-50 px-2 text-xs font-medium text-red-700 transition-colors duration-150 hover:bg-red-100 disabled:opacity-50 dark:border-red-800/80 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70"
                          title="Close running Codex processes"
                        >
                          Close
                        </button>
                      )}
                    </div>
                  )}
                  {isTauriRuntime() && processInfo && !hasRunningProcesses && (
                    <button
                      type="button"
                      onClick={handleOpenCodexApp}
                      disabled={isOpeningCodex || isCompletingForceClose || switchingId !== null}
                      className="inline-flex h-6 items-center rounded-md border border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 transition-colors duration-150 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                      title="Open Codex desktop"
                    >
                      {isOpeningCodex ? "Opening..." : "Open Codex"}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2 md:ml-4 md:w-max md:flex-nowrap md:justify-end">
              <button
                type="button"
                onClick={toggleMaskAll}
                aria-label={allMasked ? "Show all account details" : "Hide all account details"}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-600 transition-colors duration-150 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                title={allMasked ? "Show all account details" : "Hide all account details"}
              >
                {allMasked ? <EyeOffIcon className="h-4 w-4" /> : <EyeIcon className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={handleRefresh}
                disabled={isRefreshing}
                aria-label={isRefreshing ? "Refreshing rate limits" : "Refresh all rate limits"}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-600 transition-colors duration-150 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                title={isRefreshing ? "Refreshing rate limits" : "Refresh all rate limits"}
              >
                <RefreshIcon className={`h-4 w-4 ${isRefreshing ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                onClick={() => void handleWarmupAll()}
                disabled={isWarmingAll || accounts.length === 0}
                aria-label={isWarmingAll ? "Warming up all accounts" : "Warm up all accounts"}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150 disabled:opacity-50 ${
                  isWarmingAll
                    ? "border-amber-200 bg-amber-100 text-amber-600 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                    : "border-amber-200/80 bg-amber-50 text-amber-700 hover:bg-amber-100 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300 dark:hover:bg-amber-950/60"
                }`}
                title={isWarmingAll ? "Warming up all accounts" : "Warm up all accounts"}
              >
                <BoltIcon className="h-4 w-4" />
              </button>
              {isAccountSearchEnabled && (
                <button
                  type="button"
                  onClick={() => {
                    if (isAccountSearchOpen) {
                      setAccountSearchQuery("");
                    }
                    setIsAccountSearchOpen((prev) => !prev);
                  }}
                  aria-label={isAccountSearchOpen ? "Hide account search" : "Search accounts"}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150 ${
                    isAccountSearchOpen
                      ? "border-zinc-900 bg-zinc-900 text-white hover:bg-zinc-800 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                      : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                  }`}
                  title={isAccountSearchOpen ? "Hide account search" : "Search accounts"}
                >
                  <SearchIcon className="h-4 w-4" />
                </button>
              )}

              <div className="relative" ref={navMenuRef}>
                <button
                  type="button"
                  onClick={() => {
                    setIsTimedWarmupOpen(false);
                    setIsNavMenuOpen((prev) => !prev);
                  }}
                  aria-label="Open menu"
                  aria-expanded={isNavMenuOpen}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150 ${
                    isNavMenuOpen
                      ? "border-zinc-900 bg-zinc-900 text-white hover:bg-zinc-800 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                      : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                  }`}
                  title="Menu"
                >
                  <MoreVerticalIcon className="h-4 w-4" />
                </button>
                {isNavMenuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-60 rounded-xl border border-zinc-200 bg-white p-1.5 text-zinc-700 shadow-lg dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200">
                    <button
                      type="button"
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setIsSettingsOpen(true);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      Settings
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setAutoWarmupAllEnabled((prev) => !prev);
                      }}
                      disabled={accounts.length === 0}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 disabled:opacity-50 dark:hover:bg-zinc-800"
                    >
                      <span>Auto warm-up</span>
                      <span
                        className={`rounded-md px-1.5 py-0.5 text-xs font-medium tabular-nums ${
                          autoWarmupAllEnabled
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                            : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                        }`}
                      >
                        {headerAutoWarmupLabel}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setIsTimedWarmupOpen((prev) => !prev);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <span>Schedule</span>
                      <span
                        className={`rounded-md px-1.5 py-0.5 text-xs font-medium tabular-nums ${
                          timedWarmupEnabled
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                            : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                        }`}
                      >
                        {timedWarmupLabel}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsNavMenuOpen(false);
                        setThemeMode((prev) => (prev === "dark" ? "light" : "dark"));
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <span>Appearance</span>
                      <span className="inline-flex items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400">
                        {themeMode === "dark" ? (
                          <>
                            <MoonIcon className="h-3.5 w-3.5" />
                            <span>Dark</span>
                          </>
                        ) : (
                          <>
                            <SunIcon className="h-3.5 w-3.5" />
                            <span>Light</span>
                          </>
                        )}
                      </span>
                    </button>
                  </div>
                )}
                {isTimedWarmupOpen && (
                  <div className="absolute right-0 z-20 mt-2 w-64 rounded-xl border border-zinc-200 bg-white p-3.5 shadow-lg dark:border-zinc-800 dark:bg-zinc-900">
                    <label className="flex items-center justify-between text-sm font-medium text-zinc-900 dark:text-zinc-100">
                      <span>Scheduled warm-up</span>
                      <input
                        type="checkbox"
                        checked={timedWarmupEnabled}
                        onChange={(e) => setTimedWarmupEnabled(e.target.checked)}
                        className="h-4 w-4 accent-emerald-600"
                      />
                    </label>
                    <div className="mt-3 space-y-1.5">
                      {timedWarmupTimes.length === 0 ? (
                        <p className="text-xs text-zinc-400 dark:text-zinc-500">
                          No times scheduled.
                        </p>
                      ) : (
                        timedWarmupTimes.map((time) => (
                          <div
                            key={time}
                            className="flex items-center justify-between rounded-lg bg-zinc-50 px-2.5 py-1.5 text-sm dark:bg-zinc-800"
                          >
                            <span className="font-mono text-xs text-zinc-800 tabular-nums dark:text-zinc-100">
                              {time}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRemoveTimedWarmupTime(time)}
                              aria-label={`Remove ${time}`}
                              className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition-colors duration-150 hover:bg-zinc-200 hover:text-red-600 dark:hover:bg-zinc-700 dark:hover:text-red-400"
                              title={`Remove ${time}`}
                            >
                              <CloseIcon className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))
                      )}
                    </div>

                    <div className="mt-3 flex items-center gap-2">
                      <input
                        type="time"
                        aria-label="Warm-up time"
                        value={timedWarmupDraft}
                        onChange={(e) => setTimedWarmupDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleAddTimedWarmupTime();
                        }}
                        className="h-8 flex-1 rounded-lg border border-zinc-200 bg-white px-2 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
                      />
                      <button
                        type="button"
                        onClick={handleAddTimedWarmupTime}
                        disabled={!timedWarmupDraft}
                        className="h-8 rounded-lg bg-zinc-900 px-3 text-xs font-medium text-white transition-colors duration-150 hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                      >
                        Add
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <div className="relative" ref={actionsMenuRef}>
                <button
                  type="button"
                  onClick={() => setIsActionsMenuOpen((prev) => !prev)}
                  aria-expanded={isActionsMenuOpen}
                  className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-zinc-900 px-3.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                >
                  <span>Account</span>
                  <ChevronDownIcon className="h-3.5 w-3.5" />
                </button>
                {isActionsMenuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-56 rounded-xl border border-zinc-200 bg-white p-1.5 text-zinc-700 shadow-lg dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200">
                    <button
                      type="button"
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        setIsAddModalOpen(true);
                      }}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors duration-150 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      Add account
                    </button>
                    <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
                    <button
                      type="button"
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleExportSlimText();
                      }}
                      disabled={isExportingSlim}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 disabled:opacity-50 dark:hover:bg-zinc-800"
                    >
                      {isExportingSlim ? "Exporting..." : "Export slim text"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        openImportSlimTextModal();
                      }}
                      disabled={isImportingSlim}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 disabled:opacity-50 dark:hover:bg-zinc-800"
                    >
                      {isImportingSlim ? "Importing..." : "Import slim text"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleExportFullFile();
                      }}
                      disabled={isExportingFull}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 disabled:opacity-50 dark:hover:bg-zinc-800"
                    >
                      {isExportingFull ? "Exporting..." : "Export encrypted backup"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleImportFullFile();
                      }}
                      disabled={isImportingFull}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-zinc-100 disabled:opacity-50 dark:hover:bg-zinc-800"
                    >
                      {isImportingFull ? "Importing..." : "Import encrypted backup"}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-5xl px-6 pb-10 pt-5">
        {recoveryState && (
          <SessionRecoveryPanel state={recoveryState} onDismiss={() => setRecoveryState(null)} />
        )}
        {loading && accounts.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20">
            <div className="mb-3 h-8 w-8 animate-spin rounded-full border-2 border-zinc-900 border-t-transparent dark:border-zinc-100" />
            <p className="text-sm text-zinc-500 dark:text-zinc-400">Loading accounts...</p>
          </div>
        ) : error ? (
          <div className="py-20 text-center">
            <div className="mb-1 text-sm font-medium text-red-600 dark:text-red-400">
              Could not load accounts
            </div>
            <p className="text-sm text-zinc-500 dark:text-zinc-400">{error}</p>
          </div>
        ) : accounts.length === 0 ? (
          <div className="py-20 text-center">
            <h2 className="mb-2 text-lg font-semibold text-zinc-900 dark:text-zinc-100">
              No accounts yet
            </h2>
            <p className="mb-6 text-sm text-zinc-500 dark:text-zinc-400">
              Sign in with ChatGPT or import an auth.json file.
            </p>
            <button
              type="button"
              onClick={() => setIsAddModalOpen(true)}
              className="h-10 rounded-lg bg-zinc-900 px-5 text-sm font-medium text-white transition-colors duration-150 hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            >
              Add account
            </button>
          </div>
        ) : (
          <div className="space-y-6">
            <TotalUsageStats
              accounts={accounts}
              statsByAccountId={statsByAccountId}
              maskedAccounts={maskedAccounts}
              loading={statsCacheLoading}
              refreshing={statsRefreshing}
              error={statsError}
              statusNote={statsStatusNote}
              onSyncMissing={handleSyncMissingStats}
              onRefreshAll={handleRefreshAllStats}
              onFetchAccount={handleFetchSingleAccountStats}
            />

            {hasNoMatchingAccounts && (
              <div className="rounded-xl border border-dashed border-zinc-300 px-6 py-10 text-center dark:border-zinc-700">
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  No matching accounts
                </h2>
                <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                  Try another account name or email.
                </p>
              </div>
            )}

            {isAccountSearchEnabled && isAccountSearchOpen && (
              <div className="relative w-full">
                <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-zinc-400 dark:text-zinc-500">
                  <SearchIcon className="h-4 w-4" />
                </span>
                <input
                  type="search"
                  value={accountSearchQuery}
                  onChange={(event) => setAccountSearchQuery(event.target.value)}
                  placeholder="Search by name or email"
                  aria-label="Search accounts"
                  autoFocus
                  className="h-10 w-full rounded-xl border border-zinc-200 bg-white pl-10 pr-10 text-sm text-zinc-900 transition-colors duration-150 placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-zinc-600"
                />
                {accountSearchQuery.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setAccountSearchQuery("")}
                    aria-label="Clear account search"
                    className="absolute inset-y-0 right-2 flex items-center px-2 text-zinc-400 transition-colors duration-150 hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
                  >
                    <CloseIcon className="h-4 w-4" />
                  </button>
                )}
              </div>
            )}

            {/* Active account */}
            {activeAccount &&
              matchesAccountSearch(activeAccount, normalizedAccountSearchQuery) && (
                <section>
                  <h2 className="mb-3 text-sm font-medium text-zinc-600 dark:text-zinc-400">
                    Active account
                  </h2>
                  <AccountCard
                    account={activeAccount}
                    cachedStats={statsByAccountId[activeAccount.id]}
                    onStatsLoaded={handleAccountStatsLoaded}
                    onSwitch={() => {}}
                    onWarmup={() =>
                      handleWarmupAccount(activeAccount.id, activeAccount.name)
                    }
                    onDelete={() => handleDelete(activeAccount.id)}
                    onRefresh={() =>
                      refreshSingleUsage(activeAccount.id, { refreshMetadata: true })
                    }
                    onRename={(newName) => renameAccount(activeAccount.id, newName)}
                    switching={switchingId === activeAccount.id}
                    switchDisabled={switchingId !== null || isForceClosingCodex}
                    codexRunning={hasRunningProcesses ?? false}
                    canAutoRestartDesktop={processInfo?.can_auto_restart_desktop ?? false}
                    warmingUp={
                      isWarmingAll ||
                      warmingUpId === activeAccount.id ||
                      autoWarmupRunningIds.has(activeAccount.id)
                    }
                    masked={maskedAccounts.has(activeAccount.id)}
                    onToggleMask={() => toggleMask(activeAccount.id)}
                    autoWarmupEnabled={
                      autoWarmupAllEnabled || autoWarmupAccountIds.has(activeAccount.id)
                    }
                    autoWarmupManagedByAll={autoWarmupAllEnabled}
                    autoWarmupLabel={getAutoWarmupLabel(
                      activeAccount.usage,
                      autoWarmupAllEnabled || autoWarmupAccountIds.has(activeAccount.id),
                      autoWarmupRunningIds.has(activeAccount.id)
                    )}
                    onToggleAutoWarmup={() => toggleAutoWarmupAccount(activeAccount.id)}
                  />
                </section>
              )}

            {/* Other accounts */}
            {visibleOtherAccounts.length > 0 && (
              <section>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h2 className="text-sm font-medium text-zinc-600 dark:text-zinc-400 tabular-nums">
                    Other accounts (
                    {normalizedAccountSearchQuery
                      ? `${visibleOtherAccounts.length} of ${otherAccounts.length}`
                      : otherAccounts.length}
                    )
                  </h2>
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="other-accounts-sort"
                      className="text-xs text-zinc-500 dark:text-zinc-400"
                    >
                      Sort
                    </label>
                    <div className="relative">
                      <select
                        id="other-accounts-sort"
                        value={otherAccountsSort}
                        onChange={(e) =>
                          setOtherAccountsSort(
                            e.target.value as
                              | "deadline_asc"
                              | "deadline_desc"
                              | "remaining_desc"
                              | "remaining_asc"
                              | "subscription_asc"
                              | "subscription_desc"
                          )
                        }
                        className="h-8 appearance-none rounded-lg border border-zinc-200 bg-white pl-3 pr-8 text-xs font-medium text-zinc-700 transition-colors duration-150 hover:border-zinc-300 focus:border-zinc-400 focus:outline-none dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-zinc-700 dark:focus:border-zinc-600"
                      >
                        <option value="deadline_asc">Reset: earliest first</option>
                        <option value="deadline_desc">Reset: latest first</option>
                        <option value="remaining_desc">Remaining: highest first</option>
                        <option value="remaining_asc">Remaining: lowest first</option>
                        <option value="subscription_asc">Expiry: earliest first</option>
                        <option value="subscription_desc">Expiry: latest first</option>
                      </select>
                      <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-zinc-400 dark:text-zinc-500">
                        <ChevronDownIcon className="h-3.5 w-3.5" />
                      </span>
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {visibleOtherAccounts.map((account) => (
                    <AccountCard
                      key={account.id}
                      account={account}
                      cachedStats={statsByAccountId[account.id]}
                      onStatsLoaded={handleAccountStatsLoaded}
                      onSwitch={() => handleSwitch(account.id)}
                      onWarmup={() => handleWarmupAccount(account.id, account.name)}
                      onDelete={() => handleDelete(account.id)}
                      onRefresh={() =>
                        refreshSingleUsage(account.id, { refreshMetadata: true })
                      }
                      onRename={(newName) => renameAccount(account.id, newName)}
                      switching={switchingId === account.id}
                      switchDisabled={switchingId !== null || isForceClosingCodex}
                      codexRunning={hasRunningProcesses ?? false}
                      canAutoRestartDesktop={processInfo?.can_auto_restart_desktop ?? false}
                      warmingUp={
                        isWarmingAll ||
                        warmingUpId === account.id ||
                        autoWarmupRunningIds.has(account.id)
                      }
                      masked={maskedAccounts.has(account.id)}
                      onToggleMask={() => toggleMask(account.id)}
                      autoWarmupEnabled={
                        autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id)
                      }
                      autoWarmupManagedByAll={autoWarmupAllEnabled}
                      autoWarmupLabel={getAutoWarmupLabel(
                        account.usage,
                        autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id),
                        autoWarmupRunningIds.has(account.id)
                      )}
                      onToggleAutoWarmup={() => toggleAutoWarmupAccount(account.id)}
                    />
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      {/* Refresh Success Toast */}
      {refreshSuccess && (
        <div className="fixed bottom-6 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-lg bg-zinc-900 px-4 py-2.5 text-sm font-medium text-white shadow-lg dark:bg-zinc-100 dark:text-zinc-900">
          <CheckIcon className="h-4 w-4 text-emerald-400 dark:text-emerald-600" />
          <span>Usage refreshed</span>
        </div>
      )}

      {/* Warm-up Toast */}
      {warmupToast && (
        <div
          className={`fixed bottom-20 left-1/2 -translate-x-1/2 rounded-lg px-4 py-2.5 text-sm font-medium shadow-lg ${
            warmupToast.isError
              ? "bg-red-600 text-white"
              : "border border-zinc-200 bg-white text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          }`}
        >
          {warmupToast.message}
        </div>
      )}

      {/* Delete Confirmation Toast */}
      {deleteConfirmId && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white shadow-lg">
          Click delete again to remove this account
        </div>
      )}

      {isSettingsOpen && (
        <SettingsModal
          reopenPreference={desktopReopen.preference}
          onReopenPreferenceChange={saveDesktopReopenPreference}
          closePreference={codexClose.preference}
          onClosePreferenceChange={saveCodexClosePreference}
          autoResumeSessions={autoResumeSessions}
          onAutoResumeSessionsChange={saveAutoResumeSessions}
          onAutoRestartDesktopChanged={() => {
            void checkProcesses();
          }}
          onClose={() => setIsSettingsOpen(false)}
        />
      )}

      {forceCloseConfirmOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md max-h-[calc(100dvh-2rem)] flex flex-col mx-4 shadow-xl">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                Close running Codex processes?
              </h2>
            </div>
            <div className="p-5 space-y-3 overflow-y-auto">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                This will {codexClose.forceClose ? "force close" : "gracefully close"} {processInfo?.count ?? 0} Codex process
                {(processInfo?.count ?? 0) === 1 ? "" : "es"} that currently{" "}
                {(processInfo?.count ?? 0) === 1 ? "blocks" : "block"} account switching.
              </p>
              <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-800">
                {codexClose.preference !== "ask" ? (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    Codex will {codexClose.forceClose ? "be force closed" : "close gracefully"}. You can change this in Settings.
                  </p>
                ) : (
                  <>
                    <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                      <input type="checkbox" checked={codexClose.forceClose} onChange={(event) => codexClose.setForceClose(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-red-600" />
                      Force close Codex
                    </label>
                    <label className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                      <input type="checkbox" checked={codexClose.remember} onChange={(event) => codexClose.setRemember(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-orange-600" />
                      Remember this selection
                    </label>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {codexClose.forceClose
                        ? "Stops Codex immediately. Unsaved work may be lost."
                        : "Asks Codex to quit normally so it can finish cleanup."}
                    </p>
                  </>
                )}
              </div>
              {pendingSwitchAccount && (
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  After closing Codex, Codex Switcher will switch to{" "}
                  <span className="font-medium text-gray-900 dark:text-gray-100">
                    {pendingSwitchAccount.name}
                  </span>
                  .
                </p>
              )}
              <div className="space-y-2 rounded-lg bg-gray-50 dark:bg-gray-800 p-3">
                {desktopReopen.checking ? (
                  <p className="text-sm text-gray-500 dark:text-gray-400">Checking for a desktop app to reopen...</p>
                ) : desktopReopen.available && desktopReopen.preference !== "ask" ? (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    {desktopReopen.preference === "always"
                      ? "Codex desktop will reopen automatically."
                      : "Codex desktop will stay closed."}{" "}
                    You can change this in Settings.
                  </p>
                ) : desktopReopen.available ? (
                  <>
                    <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                      <input type="checkbox" checked={desktopReopen.reopen} onChange={(event) => desktopReopen.setReopen(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-orange-600" />
                      Reopen Codex desktop after close
                    </label>
                    <label className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                      <input type="checkbox" checked={desktopReopen.remember} onChange={(event) => desktopReopen.setRemember(event.target.checked)} disabled={isForceClosingCodex} className="h-4 w-4 accent-orange-600" />
                      Remember this selection
                    </label>
                    <p className="text-xs text-gray-500 dark:text-gray-400">You can change this later in Settings. Terminal and IDE sessions will not reopen.</p>
                  </>
                ) : (
                  <p className="text-sm text-gray-500 dark:text-gray-400">No supported desktop app could be identified for reopening. Codex will only be closed.</p>
                )}
              </div>
              {pendingSwitchAccount && (
                <div className="space-y-2 rounded-lg bg-gray-50 dark:bg-gray-800 p-3">
                  <label className="flex items-start gap-2 text-sm font-medium text-gray-900 dark:text-gray-100">
                    <input
                      type="checkbox"
                      checked={autoResumeSessions}
                      onChange={(event) => saveAutoResumeSessions(event.target.checked)}
                      disabled={isCompletingForceClose || desktopReopen.checking || !desktopReopen.available || !desktopReopen.reopen}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-orange-600 disabled:opacity-50"
                    />
                    Auto-resume interrupted conversations after switching
                  </label>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {desktopReopen.checking
                      ? "Checking whether Codex desktop can reopen…"
                      : !desktopReopen.available
                        ? "Requires a supported Codex desktop app to reopen."
                        : !desktopReopen.reopen
                          ? "Enable desktop reopening to auto-resume conversations. You can change this in Settings."
                          : "Continue quota-stopped chats and, on macOS and Linux, running chats interrupted by the restart. This preference is saved in Settings."}
                  </p>
                </div>
              )}
              {codexClose.forceClose && (
                <p className="text-sm text-red-600 dark:text-red-300">Unsaved Codex work may be lost.</p>
              )}
            </div>
            <div className="flex shrink-0 justify-end gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={() => {
                  setPendingSwitchAccountId(null);
                  setForceCloseConfirmOpen(false);
                }}
                disabled={isForceClosingCodex}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  void handleForceCloseConfirm();
                }}
                disabled={isForceClosingCodex || desktopReopen.checking}
                className={`px-4 py-2.5 text-sm font-medium rounded-lg text-white transition-colors disabled:opacity-50 ${codexClose.forceClose ? "bg-red-600 hover:bg-red-700" : "bg-orange-600 hover:bg-orange-700"}`}
              >
                {isForceClosingCodex
                  ? (codexClose.forceClose ? "Force closing..." : "Closing...")
                  : closeConfirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {closeBehaviorPromptOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md mx-4 shadow-xl">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                Keep Codex Switcher in the Dock?
              </h2>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                When the window is closed, Codex Switcher can stay in the Dock or live only in the menu bar.
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                You can always change this later from the tray popup.
              </p>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                <input
                  type="checkbox"
                  checked={closeBehaviorDontAskAgain}
                  onChange={(event) => setCloseBehaviorDontAskAgain(event.target.checked)}
                  className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                />
                <span>Don't ask again</span>
              </label>
            </div>
            <div className="flex flex-col gap-2 p-5 border-t border-gray-100 dark:border-gray-800 sm:flex-row sm:justify-end">
              <button
                onClick={() => setCloseBehaviorPromptOpen(false)}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("show_in_dock")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                Keep in Dock
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("menu_bar_only")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
              >
                Menu Bar Only
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Account Modal */}
      <AddAccountModal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        onImportFile={importFromFile}
        onStartOAuth={startOAuthLogin}
        onCompleteOAuth={completeOAuthLogin}
        onCancelOAuth={cancelOAuthLogin}
      />

      {/* Import/Export Config Modal */}
      {isConfigModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-zinc-200 bg-white shadow-lg dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between border-b border-zinc-100 px-5 py-4 dark:border-zinc-800">
              <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                {configModalMode === "slim_export" ? "Export slim text" : "Import slim text"}
              </h2>
              <button
                type="button"
                onClick={() => setIsConfigModalOpen(false)}
                aria-label="Close modal"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 p-5">
              {configModalMode === "slim_import" ? (
                <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-200">
                  Existing accounts stay intact. Only missing accounts are added.
                </p>
              ) : (
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  This string contains account secrets. Keep it private.
                </p>
              )}
              <textarea
                aria-label={configModalMode === "slim_export" ? "Exported slim config" : "Slim config to import"}
                value={configPayload}
                onChange={(e) => setConfigPayload(e.target.value)}
                readOnly={configModalMode === "slim_export"}
                placeholder={
                  configModalMode === "slim_export"
                    ? isExportingSlim
                      ? "Generating..."
                      : "Export string appears here"
                    : "Paste slim text"
                }
                className="h-48 w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-3 font-mono text-sm text-zinc-800 placeholder-zinc-400 transition-colors duration-150 focus:border-zinc-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:placeholder-zinc-500 dark:focus:border-zinc-500"
              />
              {configModalError && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-600 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300"
                >
                  {configModalError}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-4 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setIsConfigModalOpen(false)}
                className="h-9 rounded-lg bg-zinc-100 px-4 text-sm font-medium text-zinc-700 transition-colors duration-150 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
              >
                Close
              </button>
              {configModalMode === "slim_export" ? (
                <button
                  type="button"
                  onClick={async () => {
                    if (!configPayload) return;
                    try {
                      await navigator.clipboard.writeText(configPayload);
                      setConfigCopied(true);
                      setTimeout(() => setConfigCopied(false), 1500);
                    } catch {
                      setConfigModalError("Clipboard unavailable. Copy manually.");
                    }
                  }}
                  disabled={!configPayload || isExportingSlim}
                  className="h-9 rounded-lg bg-zinc-900 px-4 text-sm font-medium text-white transition-colors duration-150 hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                >
                  {configCopied ? "Copied" : "Copy string"}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleImportSlimText}
                  disabled={isImportingSlim}
                  className="h-9 rounded-lg bg-zinc-900 px-4 text-sm font-medium text-white transition-colors duration-150 hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                >
                  {isImportingSlim ? "Importing..." : "Import missing accounts"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      <UpdateChecker />

    </div>
  );
}

export default App;
