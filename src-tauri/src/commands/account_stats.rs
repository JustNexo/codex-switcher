//! Account-scoped usage statistics from the Codex profile endpoint, with local disk caching.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::Context;
use chrono::{DateTime, Utc};
use futures::stream::{self, StreamExt};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, USER_AGENT},
    StatusCode,
};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;

use crate::auth::{
    ensure_chatgpt_tokens_fresh, get_config_dir, load_accounts, refresh_chatgpt_tokens,
};
use crate::types::{AuthData, AuthMode, StoredAccount};

const CHATGPT_PROFILE_USAGE_URL: &str = "https://chatgpt.com/backend-api/wham/profiles/me";
const CHATGPT_RESET_CREDITS_URL: &str =
    "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CODEX_USER_AGENT: &str = "codex-cli/1.0.0";
const STATS_CACHE_FILE_NAME: &str = "stats-cache.json";
const STATS_CACHE_VERSION: u32 = 1;
const MAX_CONCURRENT_STATS_FETCHES: usize = 3;

static STATS_CACHE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn stats_cache_lock() -> &'static Mutex<()> {
    STATS_CACHE_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountUsageStats {
    pub account_id: String,
    pub available: bool,
    pub source: String,
    #[serde(default)]
    pub generated_at: Option<String>,
    #[serde(default)]
    pub stats_as_of: Option<String>,
    #[serde(default)]
    pub cached_at: Option<String>,
    #[serde(default)]
    pub summary: AccountUsageSummary,
    #[serde(default)]
    pub activity: AccountUsageActivity,
    #[serde(default)]
    pub daily: Vec<AccountDailyUsage>,
    #[serde(default)]
    pub top_invocations: Vec<AccountTopInvocation>,
    #[serde(default)]
    pub reset_credits: Option<AccountResetCredits>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountUsageSummary {
    #[serde(default)]
    pub lifetime_tokens: Option<i64>,
    #[serde(default)]
    pub peak_daily_tokens: Option<i64>,
    #[serde(default)]
    pub longest_task_seconds: Option<i64>,
    #[serde(default)]
    pub current_streak_days: Option<i64>,
    #[serde(default)]
    pub longest_streak_days: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountUsageActivity {
    #[serde(default)]
    pub fast_mode_percent: Option<f64>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub reasoning_effort_percent: Option<f64>,
    #[serde(default)]
    pub skills_explored: Option<i64>,
    #[serde(default)]
    pub total_skills_used: Option<i64>,
    #[serde(default)]
    pub total_threads: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountDailyUsage {
    pub date: String,
    pub tokens: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountTopInvocation {
    pub kind: String,
    pub display_name: String,
    pub usage_count: i64,
    #[serde(default)]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub plugin_name: Option<String>,
    #[serde(default)]
    pub skill_id: Option<String>,
    #[serde(default)]
    pub skill_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountResetCredits {
    pub available_count: i64,
    #[serde(default)]
    pub next_expires_at: Option<String>,
    #[serde(default)]
    pub credits: Vec<AccountResetCredit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountResetCredit {
    pub id: String,
    pub reset_type: String,
    pub status: String,
    #[serde(default)]
    pub granted_at: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub redeem_started_at: Option<String>,
    #[serde(default)]
    pub redeemed_at: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RefreshAllStatsResult {
    pub stats: Vec<AccountUsageStats>,
    pub fetched_count: usize,
    pub failed_count: usize,
    pub failed_account_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StatsCacheFile {
    #[serde(default = "default_cache_version")]
    version: u32,
    #[serde(default)]
    entries: HashMap<String, AccountUsageStats>,
}

fn default_cache_version() -> u32 {
    STATS_CACHE_VERSION
}

impl Default for StatsCacheFile {
    fn default() -> Self {
        Self {
            version: STATS_CACHE_VERSION,
            entries: HashMap::new(),
        }
    }
}

fn get_stats_cache_file() -> anyhow::Result<PathBuf> {
    Ok(get_config_dir()?.join(STATS_CACHE_FILE_NAME))
}

fn load_stats_cache_unlocked() -> StatsCacheFile {
    let Ok(path) = get_stats_cache_file() else {
        return StatsCacheFile::default();
    };

    if !path.exists() {
        return StatsCacheFile::default();
    }

    let Ok(content) = fs::read_to_string(&path) else {
        return StatsCacheFile::default();
    };

    serde_json::from_str::<StatsCacheFile>(&content).unwrap_or_default()
}

fn save_stats_cache_unlocked(cache: &StatsCacheFile) -> anyhow::Result<()> {
    let path = get_stats_cache_file()?;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create config directory: {}", parent.display()))?;
    }

    let content =
        serde_json::to_string_pretty(cache).context("Failed to serialize stats cache")?;
    let temp_path = path.with_extension(format!("json.tmp.{}", uuid::Uuid::new_v4()));

    fs::write(&temp_path, content)
        .with_context(|| format!("Failed to write temp stats cache: {}", temp_path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(&temp_path, perms)?;
    }

    fs::rename(&temp_path, &path).with_context(|| {
        let _ = fs::remove_file(&temp_path);
        format!("Failed to persist stats cache: {}", path.display())
    })?;

    Ok(())
}

fn read_cached_stats_entry(account_id: &str) -> Option<AccountUsageStats> {
    let _guard = stats_cache_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let cache = load_stats_cache_unlocked();
    cache
        .entries
        .get(account_id)
        .filter(|entry| entry.available && entry.error.is_none())
        .cloned()
}

fn write_cached_stats_entries(
    updates: impl IntoIterator<Item = AccountUsageStats>,
    valid_account_ids: Option<&HashSet<String>>,
) -> anyhow::Result<HashMap<String, AccountUsageStats>> {
    let _guard = stats_cache_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut cache = load_stats_cache_unlocked();

    if let Some(valid_ids) = valid_account_ids {
        cache.entries.retain(|id, _| valid_ids.contains(id));
    }

    for stats in updates {
        if stats.available && stats.error.is_none() {
            cache.entries.insert(stats.account_id.clone(), stats);
        }
    }

    save_stats_cache_unlocked(&cache)?;
    Ok(cache.entries)
}

fn read_cached_stats_for_accounts(accounts: &[StoredAccount]) -> Vec<AccountUsageStats> {
    let _guard = stats_cache_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let cache = load_stats_cache_unlocked();
    accounts
        .iter()
        .filter_map(|account| {
            cache
                .entries
                .get(&account.id)
                .filter(|entry| entry.available && entry.error.is_none())
                .cloned()
        })
        .collect()
}

#[derive(Debug, Deserialize)]
struct ProfileUsageResponse {
    #[serde(default)]
    stats: ProfileUsageStats,
    #[serde(default)]
    metadata: ProfileUsageMetadata,
}

#[derive(Debug, Default, Deserialize)]
struct ProfileUsageStats {
    #[serde(default)]
    lifetime_tokens: Option<i64>,
    #[serde(default)]
    peak_daily_tokens: Option<i64>,
    #[serde(default)]
    longest_running_turn_sec: Option<i64>,
    #[serde(default)]
    current_streak_days: Option<i64>,
    #[serde(default)]
    longest_streak_days: Option<i64>,
    #[serde(default)]
    daily_usage_buckets: Option<Vec<ProfileDailyUsageBucket>>,
    #[serde(default)]
    top_invocations: Option<Vec<ProfileTopInvocation>>,
    #[serde(default)]
    fast_mode_usage_percentage: Option<f64>,
    #[serde(default)]
    most_used_reasoning_effort: Option<String>,
    #[serde(default)]
    most_used_reasoning_effort_percentage: Option<f64>,
    #[serde(default)]
    unique_skills_used: Option<i64>,
    #[serde(default)]
    total_skills_used: Option<i64>,
    #[serde(default)]
    total_threads: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct ProfileDailyUsageBucket {
    start_date: String,
    tokens: i64,
}

#[derive(Debug, Deserialize)]
struct ProfileTopInvocation {
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    plugin_id: Option<String>,
    #[serde(default)]
    plugin_name: Option<String>,
    #[serde(default)]
    skill_id: Option<String>,
    #[serde(default)]
    skill_name: Option<String>,
    #[serde(default)]
    usage_count: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
struct ProfileUsageMetadata {
    #[serde(default)]
    stats_as_of: Option<String>,
    #[serde(default)]
    generated_at: Option<String>,
    #[serde(default)]
    stats_error: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ResetCreditsResponse {
    #[serde(default)]
    credits: Vec<ResetCredit>,
    #[serde(default)]
    available_count: i64,
}

#[derive(Debug, Deserialize)]
struct ResetCredit {
    id: String,
    reset_type: String,
    status: String,
    #[serde(default)]
    granted_at: Option<String>,
    #[serde(default)]
    expires_at: Option<String>,
    #[serde(default)]
    redeem_started_at: Option<String>,
    #[serde(default)]
    redeemed_at: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

/// Reset credits can be available even when profile statistics are not.
#[tauri::command]
pub async fn get_account_reset_credits(account_id: String) -> Result<AccountResetCredits, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    let account = store
        .accounts
        .iter()
        .find(|account| account.id == account_id)
        .ok_or_else(|| format!("Account not found: {account_id}"))?;

    if account.auth_mode != AuthMode::ChatGPT {
        return Err("Reset credits are available for ChatGPT accounts only.".into());
    }

    let fresh = ensure_chatgpt_tokens_fresh(account)
        .await
        .map_err(|e| e.to_string())?;
    fetch_reset_credits(&fresh).await.map_err(|e| e.to_string())
}

/// Return cached usage stats from disk for currently configured accounts without making network calls.
#[tauri::command]
pub async fn get_cached_accounts_usage_stats() -> Result<Vec<AccountUsageStats>, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    Ok(read_cached_stats_for_accounts(&store.accounts))
}

#[tauri::command]
pub async fn get_account_usage_stats(
    account_id: String,
    force_refresh: Option<bool>,
) -> Result<AccountUsageStats, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    let account = store
        .accounts
        .iter()
        .find(|account| account.id == account_id)
        .ok_or_else(|| format!("Account not found: {account_id}"))?;

    if account.auth_mode != AuthMode::ChatGPT {
        return Ok(unavailable_stats(
            account_id,
            "Usage stats are available for ChatGPT accounts only.",
        ));
    }

    if !force_refresh.unwrap_or(false) {
        if let Some(cached) = read_cached_stats_entry(&account_id) {
            return Ok(cached);
        }
    }

    let mut stats = fetch_profile_usage(account)
        .await
        .map_err(|e| e.to_string())?;

    if stats.available && stats.error.is_none() {
        stats.cached_at = Some(Utc::now().to_rfc3339());
        if let Err(err) = write_cached_stats_entries(std::iter::once(stats.clone()), None) {
            eprintln!("[StatsCache] Failed to save stats cache: {err}");
        }
    }

    Ok(stats)
}

/// Fetch missing (or all, when `force_refresh` is true) ChatGPT account stats with bounded
/// concurrency, update `~/.codex-switcher/stats-cache.json`, and return all cached entries.
#[tauri::command]
pub async fn refresh_all_accounts_usage_stats(
    force_refresh: Option<bool>,
) -> Result<RefreshAllStatsResult, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    let force = force_refresh.unwrap_or(false);
    let valid_ids: HashSet<String> = store.accounts.iter().map(|a| a.id.clone()).collect();

    let cached_ids: HashSet<String> = read_cached_stats_for_accounts(&store.accounts)
        .into_iter()
        .map(|entry| entry.account_id)
        .collect();

    let targets: Vec<StoredAccount> = store
        .accounts
        .iter()
        .filter(|account| account.auth_mode == AuthMode::ChatGPT)
        .filter(|account| force || !cached_ids.contains(&account.id))
        .cloned()
        .collect();

    let semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_STATS_FETCHES));
    let results: Vec<(String, Result<AccountUsageStats, String>)> = stream::iter(targets)
        .map(|account| {
            let semaphore = Arc::clone(&semaphore);
            async move {
                let _permit = semaphore.acquire_owned().await.ok();
                let id = account.id.clone();
                let fetched = fetch_profile_usage(&account)
                    .await
                    .map_err(|err| err.to_string());
                (id, fetched)
            }
        })
        .buffer_unordered(MAX_CONCURRENT_STATS_FETCHES)
        .collect()
        .await;

    let mut updates = Vec::new();
    let mut failed_account_ids = Vec::new();
    let now_rfc3339 = Utc::now().to_rfc3339();

    for (account_id, outcome) in results {
        match outcome {
            Ok(mut stats) if stats.available && stats.error.is_none() => {
                stats.cached_at = Some(now_rfc3339.clone());
                updates.push(stats);
            }
            _ => {
                failed_account_ids.push(account_id);
            }
        }
    }

    let fetched_count = updates.len();
    let failed_count = failed_account_ids.len();

    if let Err(err) = write_cached_stats_entries(updates, Some(&valid_ids)) {
        eprintln!("[StatsCache] Failed to persist refreshed stats cache: {err}");
    }

    let stats = read_cached_stats_for_accounts(&store.accounts);

    Ok(RefreshAllStatsResult {
        stats,
        fetched_count,
        failed_count,
        failed_account_ids,
    })
}

async fn fetch_profile_usage(account: &StoredAccount) -> anyhow::Result<AccountUsageStats> {
    let fresh_account = ensure_chatgpt_tokens_fresh(account).await?;
    let mut response = send_profile_usage_request(&fresh_account).await?;

    if response.status() == StatusCode::UNAUTHORIZED {
        let refreshed_account = refresh_chatgpt_tokens(&fresh_account).await?;
        response = send_profile_usage_request(&refreshed_account).await?;
        return parse_profile_usage_response(&refreshed_account.id, response).await;
    }

    parse_profile_usage_response(&fresh_account.id, response).await
}

async fn send_profile_usage_request(account: &StoredAccount) -> anyhow::Result<reqwest::Response> {
    let (access_token, chatgpt_account_id) = extract_chatgpt_auth(account)?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()?;

    Ok(client
        .get(CHATGPT_PROFILE_USAGE_URL)
        .headers(build_chatgpt_headers(access_token, chatgpt_account_id)?)
        .send()
        .await?)
}

async fn parse_profile_usage_response(
    account_id: &str,
    response: reqwest::Response,
) -> anyhow::Result<AccountUsageStats> {
    let status = response.status();
    if !status.is_success() {
        return Ok(unavailable_stats(
            account_id.to_string(),
            &format!("Usage stats request failed: {status}"),
        ));
    }

    let payload: ProfileUsageResponse = response.json().await?;
    Ok(map_profile_usage(account_id, payload))
}

async fn fetch_reset_credits(account: &StoredAccount) -> anyhow::Result<AccountResetCredits> {
    let (access_token, chatgpt_account_id) = extract_chatgpt_auth(account)?;
    // Bound the queued card requests: one stalled endpoint must not block others.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()?;
    let response = client
        .get(CHATGPT_RESET_CREDITS_URL)
        .headers(build_reset_credits_headers(
            access_token,
            chatgpt_account_id,
        )?)
        .send()
        .await?;

    let status = response.status();
    if !status.is_success() {
        anyhow::bail!("Reset credits request failed: {status}");
    }

    let payload: ResetCreditsResponse = response.json().await?;
    Ok(map_reset_credits(payload, Utc::now()))
}

fn map_profile_usage(account_id: &str, payload: ProfileUsageResponse) -> AccountUsageStats {
    let stats_error = payload
        .metadata
        .stats_error
        .filter(|value| !value.is_empty());
    let available = stats_error.is_none();
    let stats = payload.stats;

    AccountUsageStats {
        account_id: account_id.to_string(),
        available,
        source: "Codex usage stats via ChatGPT backend".to_string(),
        generated_at: payload.metadata.generated_at,
        stats_as_of: payload.metadata.stats_as_of,
        cached_at: None,
        summary: AccountUsageSummary {
            lifetime_tokens: stats.lifetime_tokens,
            peak_daily_tokens: stats.peak_daily_tokens,
            longest_task_seconds: stats.longest_running_turn_sec,
            current_streak_days: stats.current_streak_days,
            longest_streak_days: stats.longest_streak_days,
        },
        activity: AccountUsageActivity {
            fast_mode_percent: stats.fast_mode_usage_percentage,
            reasoning_effort: stats.most_used_reasoning_effort,
            reasoning_effort_percent: stats.most_used_reasoning_effort_percentage,
            skills_explored: stats.unique_skills_used,
            total_skills_used: stats.total_skills_used,
            total_threads: stats.total_threads,
        },
        daily: stats
            .daily_usage_buckets
            .unwrap_or_default()
            .into_iter()
            .map(|bucket| AccountDailyUsage {
                date: bucket.start_date,
                tokens: bucket.tokens,
            })
            .collect(),
        top_invocations: stats
            .top_invocations
            .unwrap_or_default()
            .into_iter()
            .map(map_top_invocation)
            .collect(),
        reset_credits: None,
        error: stats_error,
    }
}

fn map_reset_credits(payload: ResetCreditsResponse, now: DateTime<Utc>) -> AccountResetCredits {
    let next_expires_at = payload
        .credits
        .iter()
        .filter(|credit| credit.status == "available")
        .filter_map(|credit| {
            credit
                .expires_at
                .as_ref()
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .map(|value| value.with_timezone(&Utc))
                .filter(|value| *value > now)
                .map(|value| value.to_rfc3339())
        })
        .min();

    AccountResetCredits {
        available_count: payload.available_count.max(0),
        next_expires_at,
        credits: payload.credits.into_iter().map(map_reset_credit).collect(),
    }
}

fn map_reset_credit(credit: ResetCredit) -> AccountResetCredit {
    AccountResetCredit {
        id: credit.id,
        reset_type: credit.reset_type,
        status: credit.status,
        granted_at: credit.granted_at,
        expires_at: credit.expires_at,
        redeem_started_at: credit.redeem_started_at,
        redeemed_at: credit.redeemed_at,
        title: credit.title,
        description: credit.description,
    }
}

fn map_top_invocation(invocation: ProfileTopInvocation) -> AccountTopInvocation {
    let kind = invocation.kind.unwrap_or_else(|| "unknown".to_string());
    let display_name = invocation
        .skill_name
        .as_ref()
        .or(invocation.plugin_name.as_ref())
        .cloned()
        .unwrap_or_else(|| "Unknown".to_string());

    AccountTopInvocation {
        kind,
        display_name,
        usage_count: invocation.usage_count.unwrap_or(0),
        plugin_id: invocation.plugin_id,
        plugin_name: invocation.plugin_name,
        skill_id: invocation.skill_id,
        skill_name: invocation.skill_name,
    }
}

fn unavailable_stats(account_id: String, message: &str) -> AccountUsageStats {
    AccountUsageStats {
        account_id,
        available: false,
        source: "Codex usage stats via ChatGPT backend".to_string(),
        generated_at: None,
        stats_as_of: None,
        cached_at: None,
        summary: AccountUsageSummary::default(),
        activity: AccountUsageActivity::default(),
        daily: Vec::new(),
        top_invocations: Vec::new(),
        reset_credits: None,
        error: Some(message.to_string()),
    }
}

fn build_chatgpt_headers(
    access_token: &str,
    chatgpt_account_id: Option<&str>,
) -> anyhow::Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(CODEX_USER_AGENT));
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {access_token}"))?,
    );

    if let Some(account_id) = chatgpt_account_id {
        headers.insert(
            HeaderName::from_static("chatgpt-account-id"),
            HeaderValue::from_str(account_id)?,
        );
    }

    Ok(headers)
}

fn build_reset_credits_headers(
    access_token: &str,
    chatgpt_account_id: Option<&str>,
) -> anyhow::Result<HeaderMap> {
    let mut headers = build_chatgpt_headers(access_token, chatgpt_account_id)?;
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert(
        HeaderName::from_static("openai-beta"),
        HeaderValue::from_static("codex-1"),
    );
    headers.insert(
        HeaderName::from_static("originator"),
        HeaderValue::from_static("Codex Desktop"),
    );
    Ok(headers)
}

fn extract_chatgpt_auth(account: &StoredAccount) -> anyhow::Result<(&str, Option<&str>)> {
    match &account.auth_data {
        AuthData::ChatGPT {
            access_token,
            account_id,
            ..
        } => Ok((access_token.as_str(), account_id.as_deref())),
        AuthData::ApiKey { .. } => anyhow::bail!("Account is not using ChatGPT OAuth"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_usage_response_maps_profile_stats() {
        let payload: ProfileUsageResponse = serde_json::from_value(serde_json::json!({
            "stats": {
                "lifetime_tokens": 1549926883,
                "peak_daily_tokens": 135100741,
                "longest_running_turn_sec": 10797,
                "current_streak_days": 3,
                "longest_streak_days": 10,
                "daily_usage_buckets": [
                    { "start_date": "2026-06-25", "tokens": 44880283 },
                    { "start_date": "2026-06-26", "tokens": 29 }
                ],
                "top_invocations": [
                    {
                        "type": "skill",
                        "skill_name": "dilekcebot-template-builder",
                        "usage_count": 95
                    },
                    {
                        "type": "plugin",
                        "plugin_name": "github",
                        "usage_count": 7
                    }
                ],
                "fast_mode_usage_percentage": 1.09,
                "most_used_reasoning_effort": "medium",
                "most_used_reasoning_effort_percentage": 51.12,
                "unique_skills_used": 12,
                "total_skills_used": 191,
                "total_threads": 500
            },
            "metadata": {
                "stats_as_of": "2026-06-26",
                "generated_at": "2026-06-26T14:56:19.430889Z",
                "stats_error": null
            }
        }))
        .unwrap();

        let stats = map_profile_usage("account-1", payload);

        assert!(stats.available);
        assert_eq!(stats.account_id, "account-1");
        assert_eq!(stats.summary.lifetime_tokens, Some(1_549_926_883));
        assert_eq!(stats.summary.peak_daily_tokens, Some(135_100_741));
        assert_eq!(stats.summary.longest_task_seconds, Some(10_797));
        assert_eq!(stats.summary.current_streak_days, Some(3));
        assert_eq!(stats.daily.len(), 2);
        assert_eq!(stats.daily[1].tokens, 29);
        assert_eq!(
            stats.top_invocations[0].display_name,
            "dilekcebot-template-builder"
        );
        assert_eq!(stats.top_invocations[1].display_name, "github");
        assert_eq!(stats.activity.total_threads, Some(500));
    }

    #[test]
    fn reset_credits_response_maps_available_count_and_next_expiry() {
        let payload: ResetCreditsResponse = serde_json::from_value(serde_json::json!({
            "credits": [
                {
                    "id": "expired-available",
                    "reset_type": "codex_rate_limits",
                    "status": "available",
                    "granted_at": "2026-05-18T00:39:53Z",
                    "expires_at": "2026-06-17T00:39:53Z"
                },
                {
                    "id": "later",
                    "reset_type": "codex_rate_limits",
                    "status": "available",
                    "granted_at": "2026-06-18T00:39:53.731630Z",
                    "expires_at": "2026-07-18T00:39:53.731630Z"
                },
                {
                    "id": "earlier",
                    "reset_type": "codex_rate_limits",
                    "status": "available",
                    "granted_at": "2026-06-12T04:03:43.263391Z",
                    "expires_at": "2026-07-12T04:03:43.263391Z",
                    "title": "One free rate limit reset"
                },
                {
                    "id": "redeemed",
                    "reset_type": "codex_rate_limits",
                    "status": "redeemed",
                    "granted_at": "2026-06-12T04:03:43Z",
                    "expires_at": "2026-07-10T04:03:43Z"
                }
            ],
            "available_count": 2
        }))
        .unwrap();

        let now = DateTime::parse_from_rfc3339("2026-06-26T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let stats = map_reset_credits(payload, now);

        assert_eq!(stats.available_count, 2);
        assert_eq!(stats.credits.len(), 4);
        assert_eq!(
            stats.next_expires_at.as_deref(),
            Some("2026-07-12T04:03:43.263391+00:00")
        );
        assert_eq!(
            stats.credits[2].title.as_deref(),
            Some("One free rate limit reset")
        );
    }

    fn sample_cached_stats(account_id: &str, lifetime_tokens: i64) -> AccountUsageStats {
        AccountUsageStats {
            account_id: account_id.to_string(),
            available: true,
            source: "Codex usage stats via ChatGPT backend".to_string(),
            generated_at: Some("2026-06-26T14:56:19Z".to_string()),
            stats_as_of: Some("2026-06-26".to_string()),
            cached_at: Some("2026-06-26T15:00:00Z".to_string()),
            summary: AccountUsageSummary {
                lifetime_tokens: Some(lifetime_tokens),
                peak_daily_tokens: Some(lifetime_tokens / 10),
                longest_task_seconds: Some(3600),
                current_streak_days: Some(4),
                longest_streak_days: Some(9),
            },
            activity: AccountUsageActivity {
                total_threads: Some(42),
                ..AccountUsageActivity::default()
            },
            daily: vec![AccountDailyUsage {
                date: "2026-06-26".to_string(),
                tokens: 120_000,
            }],
            top_invocations: Vec::new(),
            reset_credits: None,
            error: None,
        }
    }

    fn sample_stored_account(id: &str, name: &str) -> StoredAccount {
        StoredAccount {
            id: id.to_string(),
            name: name.to_string(),
            email: Some(format!("{name}@example.com")),
            plan_type: Some("plus".to_string()),
            subscription_expires_at: None,
            auth_mode: AuthMode::ChatGPT,
            auth_data: AuthData::ChatGPT {
                id_token: "invalid-token".to_string(),
                access_token: "invalid-token".to_string(),
                refresh_token: "invalid-refresh".to_string(),
                account_id: Some(format!("acct-{id}")),
            },
            created_at: Utc::now(),
            last_used_at: None,
        }
    }

    #[test]
    fn stats_cache_persists_retains_valid_and_prunes_deleted_accounts() {
        let _home = crate::auth::test_support::TestHome::new();
        let acc1 = sample_cached_stats("acc-1", 1_000_000);
        let acc2 = sample_cached_stats("acc-2", 2_500_000);

        write_cached_stats_entries([acc1.clone(), acc2.clone()], None).unwrap();

        let loaded = read_cached_stats_entry("acc-1").unwrap();
        assert_eq!(loaded.summary.lifetime_tokens, Some(1_000_000));
        assert_eq!(loaded.cached_at.as_deref(), Some("2026-06-26T15:00:00Z"));

        // Unavailable stats must never overwrite a good cached snapshot.
        let failed = unavailable_stats("acc-1".to_string(), "temporary network failure");
        write_cached_stats_entries([failed], None).unwrap();
        let still_good = read_cached_stats_entry("acc-1").unwrap();
        assert_eq!(still_good.summary.lifetime_tokens, Some(1_000_000));

        // Pruning drops accounts removed from the store.
        let valid_ids: HashSet<String> = ["acc-1".to_string()].into_iter().collect();
        write_cached_stats_entries([], Some(&valid_ids)).unwrap();
        assert!(read_cached_stats_entry("acc-1").is_some());
        assert!(read_cached_stats_entry("acc-2").is_none());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cached_commands_serve_disk_cache_without_network_calls() {
        let _home = crate::auth::test_support::TestHome::new();
        let store = crate::types::AccountsStore {
            version: 1,
            accounts: vec![
                sample_stored_account("acc-1", "alpha"),
                sample_stored_account("acc-2", "beta"),
            ],
            active_account_id: Some("acc-1".to_string()),
            masked_account_ids: Vec::new(),
        };
        crate::auth::save_accounts(&store).unwrap();

        // Seed cache including a deleted account that should be filtered out.
        write_cached_stats_entries(
            [
                sample_cached_stats("acc-1", 5_000_000),
                sample_cached_stats("deleted-acc", 9_000_000),
            ],
            None,
        )
        .unwrap();

        // Reading all cached stats returns only current accounts and never hits network.
        let cached = get_cached_accounts_usage_stats().await.unwrap();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].account_id, "acc-1");
        assert_eq!(cached[0].summary.lifetime_tokens, Some(5_000_000));

        // Single account fetch with force_refresh = None returns cached entry with zero network calls.
        let single = get_account_usage_stats("acc-1".to_string(), None)
            .await
            .unwrap();
        assert!(single.available);
        assert_eq!(single.summary.lifetime_tokens, Some(5_000_000));
    }
}
