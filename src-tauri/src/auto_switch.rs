//! Automatic account switching when a live Codex chat hits its usage limit.
//!
//! Watches active rollout JSONL logs for newly appended `usage_limit_exceeded`
//! events, picks the next ChatGPT account with available quota (earliest reset
//! first), gracefully restarts Codex/ChatGPT desktop on that account, and
//! resumes the interrupted conversation(s).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::commands::session_recovery::{
    active_usage_limit_failure_offset, is_root_user_session,
};
use crate::types::{AuthData, StoredAccount, UsageInfo};

const LIMIT_FULL_THRESHOLD: f64 = 99.5;
const COMFORTABLE_USAGE_THRESHOLD: f64 = 95.0;
const SEED_WINDOW_SECS: u64 = 24 * 60 * 60;
const RECENT_SCAN_WINDOW_SECS: u64 = 10 * 60;

#[derive(Debug, Default)]
pub struct LimitMonitorState {
    seen_limit_offsets: HashMap<PathBuf, u64>,
    last_inspected_lengths: HashMap<PathBuf, u64>,
}

impl LimitMonitorState {
    /// Record any existing usage-limit errors so historical sessions never trigger
    /// an auto-switch on startup or immediately after a switch.
    pub fn seed(&mut self, sessions_root: &Path, now: SystemTime) {
        let mut files = Vec::new();
        collect_recent_jsonl(sessions_root, now, SEED_WINDOW_SECS, &mut files);
        for path in files {
            let Ok(len) = fs::metadata(&path).map(|meta| meta.len()) else {
                continue;
            };
            self.last_inspected_lengths.insert(path.clone(), len);
            if is_root_user_session(&path) {
                if let Some(offset) = active_usage_limit_failure_offset(&path) {
                    self.mark_seen(&path, offset);
                }
            }
        }
    }

    pub fn mark_seen(&mut self, path: &Path, offset: u64) {
        self.seen_limit_offsets
            .entry(path.to_path_buf())
            .and_modify(|existing| *existing = (*existing).max(offset))
            .or_insert(offset);
    }

    /// Return newly detected `(path, byte_offset)` pairs for root user chats that
    /// have just stopped on `usage_limit_exceeded`.
    pub fn poll_new_limit_hits(
        &mut self,
        sessions_root: &Path,
        open_rollouts: &HashSet<PathBuf>,
        now: SystemTime,
    ) -> Vec<(PathBuf, u64)> {
        let mut candidates: HashSet<PathBuf> = open_rollouts.clone();
        let mut recent = Vec::new();
        collect_recent_jsonl(sessions_root, now, RECENT_SCAN_WINDOW_SECS, &mut recent);
        candidates.extend(recent);

        let mut hits = Vec::new();
        for path in candidates {
            let Ok(len) = fs::metadata(&path).map(|meta| meta.len()) else {
                continue;
            };
            if self.last_inspected_lengths.get(&path) == Some(&len) {
                continue;
            }
            self.last_inspected_lengths.insert(path.clone(), len);

            if !is_root_user_session(&path) {
                continue;
            }
            if let Some(offset) = active_usage_limit_failure_offset(&path) {
                let previously_seen = self.seen_limit_offsets.get(&path).copied().unwrap_or(0);
                if offset > previously_seen {
                    hits.push((path, offset));
                }
            }
        }

        hits.sort_by(|a, b| a.0.cmp(&b.0));
        hits
    }
}

fn collect_recent_jsonl(root: &Path, now: SystemTime, max_age_secs: u64, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_recent_jsonl(&path, now, max_age_secs, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl")
            && is_modified_within(&path, now, max_age_secs)
        {
            out.push(path);
        }
    }
}

fn is_modified_within(path: &Path, now: SystemTime, max_age_secs: u64) -> bool {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| now.duration_since(modified).ok())
        .is_some_and(|age| age.as_secs() <= max_age_secs)
}

fn is_limit_exhausted(used_percent: Option<f64>) -> bool {
    used_percent.is_some_and(|used| used.is_finite() && used >= LIMIT_FULL_THRESHOLD)
}

fn is_comfortable_usage(used_percent: Option<f64>) -> bool {
    !used_percent.is_some_and(|used| used.is_finite() && used >= COMFORTABLE_USAGE_THRESHOLD)
}

fn has_available_quota(usage: &UsageInfo) -> bool {
    if usage.error.is_some() {
        return false;
    }
    if usage.primary_used_percent.is_none() && usage.secondary_used_percent.is_none() {
        return false;
    }
    !is_limit_exhausted(usage.primary_used_percent)
        && !is_limit_exhausted(usage.secondary_used_percent)
}

fn preferred_resets_at(usage: &UsageInfo) -> i64 {
    usage
        .primary_resets_at
        .or(usage.secondary_resets_at)
        .filter(|ts| *ts > 0)
        .unwrap_or(i64::MAX)
}

fn preferred_used_percent(usage: &UsageInfo) -> f64 {
    usage
        .primary_used_percent
        .or(usage.secondary_used_percent)
        .filter(|value| value.is_finite())
        .unwrap_or(100.0)
}

/// Choose the next ChatGPT account with available quota, preferring accounts
/// whose limit resets earliest (matching the UI's default "Reset: earliest to
/// latest" ordering). Accounts with at least 5% remaining are preferred over
/// nearly-depleted (95–99.5%) accounts.
pub fn select_next_account_by_earliest_reset<'a>(
    accounts: &'a [StoredAccount],
    usages: &HashMap<String, UsageInfo>,
    active_account_id: Option<&str>,
) -> Option<&'a StoredAccount> {
    let mut eligible: Vec<(&StoredAccount, &UsageInfo)> = accounts
        .iter()
        .filter(|account| active_account_id != Some(account.id.as_str()))
        .filter(|account| matches!(account.auth_data, AuthData::ChatGPT { .. }))
        .filter_map(|account| {
            let usage = usages.get(&account.id)?;
            has_available_quota(usage).then_some((account, usage))
        })
        .collect();

    eligible.sort_by(|(acc_a, usage_a), (acc_b, usage_b)| {
        let comfortable_a = is_comfortable_usage(usage_a.primary_used_percent)
            && is_comfortable_usage(usage_a.secondary_used_percent);
        let comfortable_b = is_comfortable_usage(usage_b.primary_used_percent)
            && is_comfortable_usage(usage_b.secondary_used_percent);

        comfortable_b
            .cmp(&comfortable_a)
            .then_with(|| preferred_resets_at(usage_a).cmp(&preferred_resets_at(usage_b)))
            .then_with(|| {
                preferred_used_percent(usage_a)
                    .total_cmp(&preferred_used_percent(usage_b))
            })
            .then_with(|| acc_a.name.cmp(&acc_b.name))
    });

    eligible.into_iter().next().map(|(account, _)| account)
}

#[cfg(desktop)]
pub use monitor::spawn_monitor;

#[cfg(desktop)]
mod monitor {
    use std::collections::HashMap;
    use std::fs::{self, File, OpenOptions};
    use std::time::{Duration, Instant, SystemTime};

    use futures::{stream, StreamExt};
    use tauri::{AppHandle, Emitter, Runtime};

    use super::{select_next_account_by_earliest_reset, LimitMonitorState};
    use crate::api::usage::get_account_usage;
    use crate::auth::{get_codex_home, get_config_dir, load_accounts, load_app_settings};
    use crate::commands::{
        cancel_codex_session_recovery, check_desktop_auto_restart_before_switch,
        has_running_ide_codex_extensions, prepare_codex_session_recovery,
        resume_pending_sessions_with_callback, running_recovery, switch_account_by_id,
        RecoveryProgress, SessionRecoveryReport,
    };
    use crate::types::{AuthData, UsageInfo};

    const POLL_INTERVAL: Duration = Duration::from_secs(3);
    const LOCK_RETRY_INTERVAL: Duration = Duration::from_secs(10);
    const POST_SWITCH_COOLDOWN: Duration = Duration::from_secs(15);
    const NO_CANDIDATE_BACKOFF: Duration = Duration::from_secs(60);
    const USAGE_CHECK_CONCURRENCY: usize = 6;

    const AUTO_SWITCH_STATUS_EVENT: &str = "auto-switch-status";
    const AUTO_SWITCH_RECOVERY_STARTED_EVENT: &str = "auto-switch-recovery-started";
    const AUTO_SWITCH_RECOVERY_PROGRESS_EVENT: &str = "auto-switch-recovery-progress";
    const AUTO_SWITCH_RECOVERY_COMPLETE_EVENT: &str = "auto-switch-recovery-complete";
    const AUTO_SWITCH_RECOVERY_ERROR_EVENT: &str = "auto-switch-recovery-error";
    const ACCOUNTS_CHANGED_EVENT: &str = "accounts-changed";

    #[derive(Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AutoSwitchStatusPayload {
        kind: &'static str,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        account_name: Option<String>,
    }

    #[derive(Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct RecoveryStartedPayload {
        total: usize,
    }

    #[derive(Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct RecoveryErrorPayload {
        message: String,
    }

    fn try_acquire_monitor_lock() -> Option<File> {
        let dir = get_config_dir().ok()?;
        let _ = fs::create_dir_all(&dir);
        let lock_path = dir.join("auto-switch.lock");
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(lock_path)
            .ok()?;
        file.try_lock().ok()?;
        Some(file)
    }

    fn emit_status<R: Runtime>(
        app: &AppHandle<R>,
        kind: &'static str,
        message: impl Into<String>,
        account_name: Option<String>,
    ) {
        let _ = app.emit(
            AUTO_SWITCH_STATUS_EVENT,
            AutoSwitchStatusPayload {
                kind,
                message: message.into(),
                account_name,
            },
        );
    }

    pub fn spawn_monitor<R: Runtime>(app: AppHandle<R>) {
        std::thread::spawn(move || {
            let _lock_file = loop {
                if let Some(lock) = try_acquire_monitor_lock() {
                    break lock;
                }
                std::thread::sleep(LOCK_RETRY_INTERVAL);
            };

            let sessions_root = match get_codex_home() {
                Ok(home) => home.join("sessions"),
                Err(error) => {
                    eprintln!("[AutoSwitch] Could not resolve CODEX_HOME: {error}");
                    return;
                }
            };

            let mut state = LimitMonitorState::default();
            state.seed(&sessions_root, SystemTime::now());
            let mut cooldown_until: Option<Instant> = None;

            loop {
                std::thread::sleep(POLL_INTERVAL);

                if cooldown_until.is_some_and(|until| Instant::now() < until) {
                    continue;
                }

                let settings = load_app_settings().unwrap_or_default();
                if !settings.auto_switch_on_limit {
                    continue;
                }

                let open_rollouts = running_recovery::open_rollouts_sync().unwrap_or_default();
                let hits = state.poll_new_limit_hits(&sessions_root, &open_rollouts, SystemTime::now());
                if hits.is_empty() {
                    continue;
                }

                // Mark newly observed hits immediately so we never re-trigger on them.
                for (path, offset) in &hits {
                    state.mark_seen(path, *offset);
                }

                // Auto-switch when either Codex/ChatGPT desktop OR a VS Code / Cursor Codex
                // extension is active (never interrupt an interactive terminal Codex CLI session).
                match check_desktop_auto_restart_before_switch() {
                    Ok(true) => {}
                    Ok(false) => {
                        if !settings.auto_restart_desktop_on_switch
                            || !has_running_ide_codex_extensions()
                        {
                            continue;
                        }
                    }
                    Err(reason) => {
                        eprintln!("[AutoSwitch] Skipping automatic switch: {reason}");
                        continue;
                    }
                }

                let next_cooldown = tauri::async_runtime::block_on(handle_limit_hit(
                    &app,
                    settings.auto_resume_sessions,
                ));

                // Refresh seen offsets after switching/resuming so any changes written
                // during the switch itself don't re-trigger immediately.
                state.seed(&sessions_root, SystemTime::now());
                cooldown_until = Some(Instant::now() + next_cooldown);
            }
        });
    }

    async fn handle_limit_hit<R: Runtime>(
        app: &AppHandle<R>,
        auto_resume_sessions: bool,
    ) -> Duration {
        let store = match load_accounts() {
            Ok(store) => store,
            Err(error) => {
                eprintln!("[AutoSwitch] Failed to load accounts: {error}");
                return POST_SWITCH_COOLDOWN;
            }
        };
        let initial_active_id = store.active_account_id.clone();

        let candidates: Vec<_> = store
            .accounts
            .iter()
            .filter(|account| initial_active_id.as_deref() != Some(account.id.as_str()))
            .filter(|account| matches!(account.auth_data, AuthData::ChatGPT { .. }))
            .cloned()
            .collect();

        if candidates.is_empty() {
            let msg = "Usage limit reached, but no other ChatGPT accounts are configured.";
            eprintln!("[AutoSwitch] {msg}");
            emit_status(app, "no_quota", msg, None);
            return NO_CANDIDATE_BACKOFF;
        }

        let fetched: Vec<UsageInfo> = stream::iter(candidates.into_iter().map(|account| async move {
            match get_account_usage(&account).await {
                Ok(usage) => usage,
                Err(error) => UsageInfo::error(account.id, error.to_string()),
            }
        }))
        .buffer_unordered(USAGE_CHECK_CONCURRENCY)
        .collect()
        .await;

        crate::tray::ingest_usage(app, fetched.clone());

        let usage_map: HashMap<String, UsageInfo> = fetched
            .into_iter()
            .map(|usage| (usage.account_id.clone(), usage))
            .collect();

        let Some(target) = select_next_account_by_earliest_reset(
            &store.accounts,
            &usage_map,
            initial_active_id.as_deref(),
        ) else {
            let msg = "Usage limit reached, but no other accounts have available quota.";
            eprintln!("[AutoSwitch] {msg}");
            emit_status(app, "no_quota", msg, None);
            return NO_CANDIDATE_BACKOFF;
        };

        let target_id = target.id.clone();
        let target_name = target.name.clone();

        // Guard against a manual switch that happened while we were fetching quotas.
        if let Ok(latest_store) = load_accounts() {
            if latest_store.active_account_id != initial_active_id {
                println!("[AutoSwitch] Active account changed manually; aborting auto-switch.");
                return POST_SWITCH_COOLDOWN;
            }
        }

        let mut prepared_recovery_count = 0usize;
        if auto_resume_sessions {
            match prepare_codex_session_recovery().await {
                Ok(count) => prepared_recovery_count = count,
                Err(error) => {
                    eprintln!("[AutoSwitch] Could not prepare session recovery: {error}");
                }
            }
        }

        println!("[AutoSwitch] Usage limit detected; switching to {target_name}");
        emit_status(
            app,
            "switching",
            format!("Usage limit reached. Switching to {target_name} and restarting Codex..."),
            Some(target_name.clone()),
        );

        match switch_account_by_id(&target_id).await {
            Err(error) => {
                if prepared_recovery_count > 0 {
                    let _ = cancel_codex_session_recovery();
                }
                eprintln!("[AutoSwitch] Failed to switch to {target_name}: {error}");
                emit_status(
                    app,
                    "error",
                    format!("Auto-switch to {target_name} failed: {error}"),
                    Some(target_name),
                );
                POST_SWITCH_COOLDOWN
            }
            Ok(outcome) => {
                crate::tray::refresh(app);
                let _ = app.emit(ACCOUNTS_CHANGED_EVENT, ());

                if let Some(reopen_error) = outcome.desktop_reopen_error {
                    if prepared_recovery_count > 0 {
                        let _ = cancel_codex_session_recovery();
                    }
                    eprintln!("[AutoSwitch] Switched to {target_name}, reopen failed: {reopen_error}");
                    emit_status(
                        app,
                        "error",
                        format!(
                            "Auto-switched to {target_name}, but reopening Codex desktop failed: {reopen_error}"
                        ),
                        Some(target_name),
                    );
                    return POST_SWITCH_COOLDOWN;
                }

                if outcome.desktop_restarted && auto_resume_sessions && prepared_recovery_count > 0 {
                    let _ = app.emit(
                        AUTO_SWITCH_RECOVERY_STARTED_EVENT,
                        RecoveryStartedPayload {
                            total: prepared_recovery_count,
                        },
                    );
                    let app_for_progress = app.clone();
                    match resume_pending_sessions_with_callback(move |progress: RecoveryProgress| {
                        let _ = app_for_progress.emit(AUTO_SWITCH_RECOVERY_PROGRESS_EVENT, progress);
                    })
                    .await
                    {
                        Ok(report) => {
                            let resumed_count = report.resumed.len();
                            let failed_count = report.failed.len();
                            let _ = app.emit::<SessionRecoveryReport>(
                                AUTO_SWITCH_RECOVERY_COMPLETE_EVENT,
                                report,
                            );
                            let summary = if failed_count > 0 {
                                format!(
                                    "Auto-switched to {target_name}. Resumed {resumed_count} chat(s), {failed_count} failed."
                                )
                            } else if resumed_count > 0 {
                                format!(
                                    "Auto-switched to {target_name} and resumed {resumed_count} chat(s)."
                                )
                            } else {
                                format!("Auto-switched to {target_name} and restarted Codex.")
                            };
                            println!("[AutoSwitch] {summary}");
                            emit_status(
                                app,
                                if failed_count > 0 { "error" } else { "switched" },
                                summary,
                                Some(target_name),
                            );
                        }
                        Err(error) => {
                            let msg = format!(
                                "Auto-switched to {target_name}, but auto-resume failed: {error}"
                            );
                            eprintln!("[AutoSwitch] {msg}");
                            let _ = app.emit(
                                AUTO_SWITCH_RECOVERY_ERROR_EVENT,
                                RecoveryErrorPayload {
                                    message: msg.clone(),
                                },
                            );
                            emit_status(app, "error", msg, Some(target_name));
                        }
                    }
                } else {
                    if prepared_recovery_count > 0 {
                        let _ = cancel_codex_session_recovery();
                    }
                    let msg = if outcome.desktop_restarted && outcome.ide_extensions_restarted > 0 {
                        format!(
                            "Auto-switched to {target_name}. Restarted Codex desktop and IDE extension."
                        )
                    } else if outcome.ide_extensions_restarted > 0 {
                        format!("Auto-switched to {target_name} and restarted IDE Codex extension.")
                    } else {
                        format!("Auto-switched to {target_name} and restarted Codex.")
                    };
                    println!("[AutoSwitch] {msg}");
                    emit_status(app, "switched", msg, Some(target_name));
                }

                POST_SWITCH_COOLDOWN
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chatgpt_account(id: &str, name: &str) -> StoredAccount {
        let mut account = StoredAccount::new_chatgpt(
            name.into(),
            Some(format!("{name}@example.com")),
            Some("plus".into()),
            None,
            "id".into(),
            "access".into(),
            "refresh".into(),
            Some(format!("acct-{id}")),
        );
        account.id = id.into();
        account
    }

    fn usage(
        id: &str,
        primary_used: Option<f64>,
        primary_resets_at: Option<i64>,
        secondary_used: Option<f64>,
        secondary_resets_at: Option<i64>,
    ) -> UsageInfo {
        UsageInfo {
            account_id: id.into(),
            plan_type: Some("plus".into()),
            primary_used_percent: primary_used,
            primary_window_minutes: primary_used.map(|_| 300),
            primary_resets_at,
            secondary_used_percent: secondary_used,
            secondary_window_minutes: secondary_used.map(|_| 10_080),
            secondary_resets_at,
            has_credits: None,
            unlimited_credits: None,
            credits_balance: None,
            error: None,
        }
    }

    #[test]
    fn picks_earliest_reset_among_available_accounts() {
        let active = chatgpt_account("active", "Active");
        let later = chatgpt_account("later", "Later");
        let earlier = chatgpt_account("earlier", "Earlier");
        let exhausted_5h = chatgpt_account("empty5h", "Empty5h");
        let exhausted_week = chatgpt_account("empty7d", "Empty7d");
        let api_key = StoredAccount::new_api_key("ApiKey".into(), "sk-test".into());

        let accounts = vec![active, later, earlier, exhausted_5h, exhausted_week, api_key];
        let usages = HashMap::from([
            ("active".into(), usage("active", Some(100.0), Some(1000), Some(20.0), Some(9000))),
            ("later".into(), usage("later", Some(10.0), Some(5000), Some(10.0), Some(9000))),
            ("earlier".into(), usage("earlier", Some(40.0), Some(2000), Some(50.0), Some(9000))),
            ("empty5h".into(), usage("empty5h", Some(100.0), Some(1200), Some(10.0), Some(9000))),
            ("empty7d".into(), usage("empty7d", Some(0.0), Some(1100), Some(99.5), Some(9000))),
        ]);

        let selected = select_next_account_by_earliest_reset(&accounts, &usages, Some("active"))
            .expect("should find an eligible account");
        assert_eq!(selected.id, "earlier");
    }

    #[test]
    fn prefers_comfortable_quota_over_nearly_empty_account() {
        let nearly_empty = chatgpt_account("nearly", "Nearly");
        let fresh = chatgpt_account("fresh", "Fresh");
        let accounts = vec![nearly_empty, fresh];
        let usages = HashMap::from([
            ("nearly".into(), usage("nearly", Some(97.0), Some(1500), Some(10.0), Some(9000))),
            ("fresh".into(), usage("fresh", Some(20.0), Some(4000), Some(10.0), Some(9000))),
        ]);

        let selected = select_next_account_by_earliest_reset(&accounts, &usages, None)
            .expect("should pick comfortable account");
        assert_eq!(selected.id, "fresh");
    }

    #[test]
    fn falls_back_to_nearly_empty_when_it_is_the_only_non_exhausted_account() {
        let nearly_empty = chatgpt_account("nearly", "Nearly");
        let accounts = vec![nearly_empty];
        let usages = HashMap::from([(
            "nearly".into(),
            usage("nearly", Some(97.0), Some(1500), Some(10.0), Some(9000)),
        )]);

        let selected = select_next_account_by_earliest_reset(&accounts, &usages, None)
            .expect("should still use remaining quota if no better account exists");
        assert_eq!(selected.id, "nearly");
    }

    #[test]
    fn returns_none_when_all_other_accounts_are_exhausted_or_errored() {
        let active = chatgpt_account("active", "Active");
        let empty = chatgpt_account("empty", "Empty");
        let errored = chatgpt_account("errored", "Errored");
        let accounts = vec![active, empty, errored];
        let usages = HashMap::from([
            ("empty".into(), usage("empty", Some(100.0), Some(2000), Some(10.0), Some(9000))),
            ("errored".into(), UsageInfo::error("errored".into(), "403 Forbidden".into())),
        ]);

        assert!(select_next_account_by_earliest_reset(&accounts, &usages, Some("active")).is_none());
    }

    #[test]
    fn monitor_ignores_seeded_limit_errors_and_triggers_on_new_ones() {
        let _home = crate::auth::test_support::TestHome::new();
        let sessions = crate::auth::get_codex_home().unwrap().join("sessions");
        fs::create_dir_all(&sessions).unwrap();

        let id = uuid::Uuid::new_v4().to_string();
        let path = sessions.join("rollout-test.jsonl");
        let meta = json!({"type":"session_meta","payload":{"id":id,"agent_path":"/root"}});
        let limit_err = json!({
            "type":"event_msg",
            "payload":{
                "type":"task_complete",
                "error":{
                    "message":"You’ve hit your usage limit.",
                    "codex_error_info":"usage_limit_exceeded"
                }
            }
        });
        fs::write(&path, format!("{meta}\n{limit_err}\n")).unwrap();

        let now = SystemTime::now();
        let mut monitor = LimitMonitorState::default();
        monitor.seed(&sessions, now);

        // Existing limit error must NOT trigger.
        let open = HashSet::from([path.clone()]);
        assert!(monitor.poll_new_limit_hits(&sessions, &open, now).is_empty());

        // Appending a new turn + a second limit error MUST trigger once.
        let started = json!({"type":"event_msg","payload":{"type":"task_started"}});
        fs::write(
            &path,
            format!("{meta}\n{limit_err}\n{started}\n{limit_err}\n"),
        )
        .unwrap();

        let hits = monitor.poll_new_limit_hits(&sessions, &open, now);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, path);

        // Marking seen suppresses duplicate triggers.
        monitor.mark_seen(&hits[0].0, hits[0].1);
        assert!(monitor.poll_new_limit_hits(&sessions, &open, now).is_empty());
    }
}
