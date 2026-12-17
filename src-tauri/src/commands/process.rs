//! Process detection commands

use std::process::Command;
use std::time::{Duration, Instant};

#[path = "desktop_reopen.rs"]
mod desktop_reopen;
pub use desktop_reopen::*;

#[cfg(any(windows, test))]
use anyhow::Context;

#[cfg(unix)]
use std::collections::HashMap;

#[cfg(any(unix, windows, test))]
use std::collections::HashSet;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(any(windows, test))]
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct WindowsCodexProcess {
    name: String,
    process_id: u32,
    parent_process_id: u32,
    #[serde(default)]
    command_line: String,
    #[serde(default)]
    executable_path: String,
    #[serde(default)]
    main_window_title: String,
}

/// Information about running Codex processes
#[derive(Debug, Clone, serde::Serialize)]
pub struct CodexProcessInfo {
    /// Number of active Codex app instances
    pub count: usize,
    /// Number of ignored background/stale Codex-related processes
    pub background_count: usize,
    /// Whether switching is allowed without closing anything (no active Codex app instances)
    pub can_switch: bool,
    /// Process IDs of active Codex app instances
    pub pids: Vec<u32>,
    /// Number of detected Codex / ChatGPT desktop root processes among active instances
    pub desktop_count: usize,
    /// Whether account switching can automatically close and reopen desktop apps
    pub can_auto_restart_desktop: bool,
}

/// Summary of a close operation for active Codex processes.
#[derive(Debug, Clone, serde::Serialize)]
pub struct KillCodexProcessesResult {
    /// Number of active Codex sessions targeted before expanding child processes.
    pub targeted_count: usize,
    /// Process IDs that were successfully force-signalled or observed closed.
    pub killed_pids: Vec<u32>,
    /// Process IDs that could not be terminated.
    pub failed_pids: Vec<u32>,
    pub reopen_token: Option<String>,
}

#[cfg(unix)]
struct UnixProcessSnapshot {
    children_by_parent: HashMap<u32, Vec<u32>>,
    uid_by_pid: HashMap<u32, u32>,
}

const CODEX_RUNNING_SWITCH_BLOCKED_PREFIX: &str = "Cannot switch accounts while ";

/// Check for running Codex processes
#[tauri::command]
pub async fn check_codex_processes() -> Result<CodexProcessInfo, String> {
    tokio::task::spawn_blocking(|| {
        let (pids, bg_count) = find_codex_processes().map_err(|e| e.to_string())?;
        let count = pids.len();
        let desktops = desktop_reopen::capture_desktops(&pids).unwrap_or_default();
        let desktop_count = desktops.len();
        let auto_restart_enabled = crate::auth::load_app_settings()
            .map(|settings| settings.auto_restart_desktop_on_switch)
            .unwrap_or(true);
        let can_auto_restart_desktop =
            count > 0 && desktop_count == count && auto_restart_enabled;

        Ok(CodexProcessInfo {
            count,
            background_count: bg_count,
            can_switch: count == 0,
            pids,
            desktop_count,
            can_auto_restart_desktop,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn codex_running_block_error(count: usize) -> String {
    format!(
        "{CODEX_RUNNING_SWITCH_BLOCKED_PREFIX}{} Codex process{} running",
        count,
        if count == 1 { " is" } else { "es are" }
    )
}

pub(crate) fn ensure_codex_not_running() -> Result<(), String> {
    let (pids, _) = find_codex_processes().map_err(|e| e.to_string())?;

    if pids.is_empty() {
        return Ok(());
    }

    Err(codex_running_block_error(pids.len()))
}

/// Inspect active processes before account switching.
/// Returns `Ok(true)` when only Codex/ChatGPT desktop instances are running and
/// auto-restart is enabled, `Ok(false)` when no active Codex processes exist,
/// or `Err(...)` when switching is blocked (e.g., interactive CLI is running or
/// auto-restart is disabled).
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn check_desktop_auto_restart_before_switch() -> Result<bool, String> {
    let (pids, _) = find_codex_processes().map_err(|e| e.to_string())?;
    if pids.is_empty() {
        return Ok(false);
    }

    let auto_restart_enabled = crate::auth::load_app_settings()
        .map(|settings| settings.auto_restart_desktop_on_switch)
        .unwrap_or(true);
    if !auto_restart_enabled {
        return Err(codex_running_block_error(pids.len()));
    }

    let desktops = desktop_reopen::capture_desktops(&pids).unwrap_or_default();
    let desktop_pid_set: HashSet<u32> = desktop_reopen::desktop_pids(&desktops).into_iter().collect();
    let all_are_desktops =
        !desktops.is_empty() && pids.iter().all(|pid| desktop_pid_set.contains(pid));
    if !all_are_desktops {
        return Err(codex_running_block_error(pids.len()));
    }

    Ok(true)
}

/// Close running Codex/ChatGPT desktop apps automatically before switching accounts.
/// Never closes interactive CLI sessions; returns the standard switch-blocked error if
/// any non-desktop process is running or if auto-restart is disabled.
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn close_desktops_for_switch_blocking() -> Result<Vec<DesktopTarget>, String> {
    if !check_desktop_auto_restart_before_switch()? {
        return Ok(Vec::new());
    }

    let (_, closed_targets) = close_codex_processes_blocking_inner(true, false, false)?;
    ensure_codex_not_running()?;
    Ok(closed_targets)
}

pub(crate) fn is_codex_running_switch_block(error: &str) -> bool {
    error.starts_with(CODEX_RUNNING_SWITCH_BLOCKED_PREFIX)
}

/// Close active Codex processes that currently block account switching.
/// Graceful close is the default; force close must be explicitly requested.
#[tauri::command]
pub async fn kill_codex_processes(
    reopen_desktop: Option<bool>,
    force_close: Option<bool>,
) -> Result<KillCodexProcessesResult, String> {
    tokio::task::spawn_blocking(move || {
        close_codex_processes_blocking(
            reopen_desktop.unwrap_or(false),
            force_close.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn close_codex_processes_blocking(
    reopen_desktop: bool,
    force_close: bool,
) -> Result<KillCodexProcessesResult, String> {
    let (result, _) = close_codex_processes_blocking_inner(reopen_desktop, force_close, true)?;
    Ok(result)
}

fn close_codex_processes_blocking_inner(
    reopen_desktop: bool,
    force_close: bool,
    store_reopen_ticket: bool,
) -> Result<(KillCodexProcessesResult, Vec<DesktopTarget>), String> {
    let (pids, _) = find_codex_processes().map_err(|e| e.to_string())?;
    // Capture exact desktop identities before termination. Detection failure must
    // never prevent the existing close-only flow.
    let desktops = if reopen_desktop
        || (cfg!(any(target_os = "macos", target_os = "linux")) && !force_close)
    {
        desktop_reopen::capture_desktops(&pids).unwrap_or_default()
    } else {
        Vec::new()
    };
    let targeted_count = pids.len();
    let mut killed_pids = Vec::new();
    let mut failed_pids = Vec::new();

    #[cfg(target_os = "macos")]
    let mut admin_targets: Vec<u32> = Vec::new();

    #[cfg(unix)]
    let snapshot = read_unix_process_snapshot();

    #[cfg(unix)]
    let targets = expand_process_targets(&pids, snapshot.as_ref());

    #[cfg(windows)]
    let targets = expand_process_targets(&pids);

    #[cfg(target_os = "macos")]
    let current_uid = current_unix_uid();

    #[cfg(target_os = "macos")]
    let desktop_processes = if force_close {
        HashSet::new()
    } else {
        let desktop_roots = desktop_reopen::desktop_pids(&desktops);
        expand_process_targets(&desktop_roots, snapshot.as_ref())
            .into_iter()
            .collect::<HashSet<_>>()
    };

    #[cfg(target_os = "linux")]
    let (linux_desktop_roots, linux_desktop_descendants) = if force_close {
        (Vec::new(), HashSet::new())
    } else {
        let desktop_roots = desktop_reopen::desktop_pids(&desktops);
        let root_set: HashSet<u32> = desktop_roots.iter().copied().collect();
        let descendants: HashSet<u32> = expand_process_targets(&desktop_roots, snapshot.as_ref())
            .into_iter()
            .filter(|pid| !root_set.contains(pid))
            .collect();
        (desktop_roots, descendants)
    };

    #[cfg(target_os = "macos")]
    if !force_close && !desktop_processes.is_empty() {
        let _ = request_macos_codex_quit();
    }

    for pid in targets.iter().copied() {
        #[cfg(target_os = "macos")]
        if !force_close && desktop_processes.contains(&pid) {
            continue;
        }

        // On Linux, send SIGTERM to the Electron/Owl desktop root first so it can
        // shut down renderers, app-server, and databases cleanly instead of crashing.
        #[cfg(target_os = "linux")]
        if !force_close && linux_desktop_descendants.contains(&pid) {
            continue;
        }

        #[cfg(target_os = "macos")]
        if snapshot
            .as_ref()
            .and_then(|snapshot| snapshot.uid_by_pid.get(&pid).copied())
            .zip(current_uid)
            .is_some_and(|(owner_uid, current_uid)| owner_uid != current_uid)
        {
            admin_targets.push(pid);
            continue;
        }

        if close_process(pid, force_close) {
            killed_pids.push(pid);
        } else {
            failed_pids.push(pid);
        }
    }

    #[cfg(target_os = "macos")]
    {
        admin_targets.extend(failed_pids.iter().copied());
        admin_targets.sort_unstable();
        admin_targets.dedup();

        let mut still_failed = Vec::new();
        if close_processes_with_admin_privileges(&admin_targets, force_close) {
            for pid in admin_targets.iter().copied() {
                if process_exists(pid) {
                    still_failed.push(pid);
                } else if !killed_pids.contains(&pid) {
                    killed_pids.push(pid);
                }
            }
        } else {
            still_failed.extend(
                admin_targets
                    .iter()
                    .copied()
                    .filter(|pid| process_exists(*pid)),
            );
        }
        failed_pids = still_failed;
    }

    if !force_close {
        #[cfg(target_os = "linux")]
        {
            wait_for_linux_desktop_graceful_exit(
                &targets,
                &linux_desktop_roots,
                &linux_desktop_descendants,
            );
        }
        #[cfg(not(target_os = "linux"))]
        {
            wait_for_processes_to_exit(&targets, Duration::from_secs(8));
        }
        killed_pids = targets
            .iter()
            .copied()
            .filter(|pid| !process_exists(*pid))
            .collect();
        failed_pids = targets
            .iter()
            .copied()
            .filter(|pid| process_exists(*pid))
            .collect();
    }

    let (reopen_token, closed_targets) = if reopen_desktop {
        if store_reopen_ticket {
            let token = desktop_reopen::remember_closed_desktops(desktops, &killed_pids);
            (token, Vec::new())
        } else {
            let targets = desktop_reopen::closed_targets(desktops, &killed_pids);
            (None, targets)
        }
    } else {
        (None, Vec::new())
    };
    Ok((
        KillCodexProcessesResult {
            targeted_count,
            killed_pids,
            failed_pids,
            reopen_token,
        },
        closed_targets,
    ))
}

#[cfg(unix)]
fn expand_process_targets(root_pids: &[u32], snapshot: Option<&UnixProcessSnapshot>) -> Vec<u32> {
    let mut targets = Vec::new();
    let mut visited = HashSet::new();

    if let Some(snapshot) = snapshot {
        for root_pid in root_pids {
            let mut stack = snapshot
                .children_by_parent
                .get(root_pid)
                .cloned()
                .unwrap_or_default();
            while let Some(pid) = stack.pop() {
                if !visited.insert(pid) {
                    continue;
                }
                targets.push(pid);

                if let Some(children) = snapshot.children_by_parent.get(&pid) {
                    stack.extend(children.iter().copied());
                }
            }
        }
    }

    for root_pid in root_pids {
        if visited.insert(*root_pid) {
            targets.push(*root_pid);
        }
    }

    targets
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn recovery_process_targets() -> Result<Vec<u32>, String> {
    let (roots, _) = find_codex_processes().map_err(|error| error.to_string())?;
    let snapshot =
        read_unix_process_snapshot().ok_or("Could not inspect Codex processes before recovery")?;
    Ok(expand_process_targets(&roots, Some(&snapshot)))
}

/// Wait until the relaunched desktop app has spawned its internal renderer/app-server
/// so deep-link URLs (`codex://threads/<id>`) can be handled reliably.
pub(crate) fn wait_for_desktop_ready_blocking(timeout: Duration) {
    #[cfg(target_os = "linux")]
    {
        let started = Instant::now();
        while started.elapsed() < timeout {
            if let Ok((roots, _)) = find_codex_processes() {
                if !roots.is_empty() {
                    if let Some(snapshot) = read_unix_process_snapshot() {
                        let expanded = expand_process_targets(&roots, Some(&snapshot));
                        let root_set: HashSet<u32> = roots.iter().copied().collect();
                        let has_app_server = expanded.iter().copied().any(|pid| {
                            if root_set.contains(&pid) {
                                return false;
                            }
                            std::fs::read(format!("/proc/{pid}/cmdline"))
                                .map(|bytes| {
                                    let text = String::from_utf8_lossy(&bytes);
                                    text.contains("app-server")
                                })
                                .unwrap_or(false)
                        });
                        if has_app_server {
                            // Give Electron a short moment to register the IPC/URL handler.
                            std::thread::sleep(Duration::from_millis(1500));
                            return;
                        }
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = timeout;
        std::thread::sleep(Duration::from_millis(1500));
    }
}

#[cfg(windows)]
fn expand_process_targets(root_pids: &[u32]) -> Vec<u32> {
    root_pids.to_vec()
}

#[cfg(unix)]
fn read_unix_process_snapshot() -> Option<UnixProcessSnapshot> {
    let output = Command::new("ps")
        .args(["-axo", "pid=,ppid=,uid="])
        .output()
        .ok()?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut children_by_parent = HashMap::new();
    let mut uid_by_pid = HashMap::new();

    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let Some(pid_str) = parts.next() else {
            continue;
        };
        let Some(ppid_str) = parts.next() else {
            continue;
        };
        let Some(uid_str) = parts.next() else {
            continue;
        };
        let (Ok(pid), Ok(ppid), Ok(uid)) = (
            pid_str.parse::<u32>(),
            ppid_str.parse::<u32>(),
            uid_str.parse::<u32>(),
        ) else {
            continue;
        };

        children_by_parent
            .entry(ppid)
            .or_insert_with(Vec::new)
            .push(pid);
        uid_by_pid.insert(pid, uid);
    }

    Some(UnixProcessSnapshot {
        children_by_parent,
        uid_by_pid,
    })
}

fn close_process(pid: u32, force: bool) -> bool {
    #[cfg(unix)]
    {
        let killed = Command::new("/bin/kill")
            .arg(if force { "-9" } else { "-TERM" })
            .arg(pid.to_string())
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        return killed || !process_exists(pid);
    }

    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill");
        command.creation_flags(CREATE_NO_WINDOW);
        if force {
            command.arg("/F");
        }
        let killed = command
            .args(["/T", "/PID", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        return killed || !process_exists(pid);
    }

    #[allow(unreachable_code)]
    false
}

#[cfg(target_os = "macos")]
fn close_processes_with_admin_privileges(pids: &[u32], force: bool) -> bool {
    if pids.is_empty() {
        return true;
    }

    let pid_args = pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(" ");
    let signal = if force { "-9" } else { "-TERM" };
    let action = if force { "force close" } else { "close" };
    let script = format!(
        r#"do shell script "for pid in {pid_args}; do /bin/kill {signal} \"$pid\" 2>/dev/null || true; done" with administrator privileges with prompt "Codex Switcher needs permission to {action} sudo/root Codex processes.""#
    );

    Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn request_macos_codex_quit() -> bool {
    Command::new("/usr/bin/osascript")
        .args(["-e", r#"tell application id "com.openai.codex" to quit"#])
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn wait_for_processes_to_exit(pids: &[u32], timeout: Duration) {
    let started = Instant::now();
    while pids.iter().any(|pid| process_exists(*pid)) && started.elapsed() < timeout {
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(target_os = "linux")]
fn wait_for_linux_desktop_graceful_exit(
    targets: &[u32],
    desktop_roots: &[u32],
    desktop_descendants: &HashSet<u32>,
) {
    if desktop_roots.is_empty() || desktop_descendants.is_empty() {
        wait_for_processes_to_exit(targets, Duration::from_secs(8));
        return;
    }

    let started = Instant::now();
    let mut roots_exited_at: Option<Instant> = None;
    while targets.iter().any(|pid| process_exists(*pid)) && started.elapsed() < Duration::from_secs(6)
    {
        if roots_exited_at.is_none() && desktop_roots.iter().all(|pid| !process_exists(*pid)) {
            roots_exited_at = Some(Instant::now());
        }
        if let Some(exited_at) = roots_exited_at {
            if exited_at.elapsed() >= Duration::from_secs(1) {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    // If the desktop roots exited, clean up any lingering child helpers (e.g. MCP/exec servers).
    if desktop_roots.iter().all(|pid| !process_exists(*pid)) {
        let remaining_descendants: Vec<u32> = desktop_descendants
            .iter()
            .copied()
            .filter(|pid| process_exists(*pid))
            .collect();
        if !remaining_descendants.is_empty() {
            for &pid in &remaining_descendants {
                let _ = close_process(pid, false);
            }
            wait_for_processes_to_exit(&remaining_descendants, Duration::from_secs(2));
            let stubborn: Vec<u32> = remaining_descendants
                .into_iter()
                .filter(|pid| process_exists(*pid))
                .collect();
            for &pid in &stubborn {
                let _ = close_process(pid, true);
            }
            if !stubborn.is_empty() {
                wait_for_processes_to_exit(&stubborn, Duration::from_secs(1));
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn current_unix_uid() -> Option<u32> {
    Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|output| {
            if output.status.success() {
                String::from_utf8_lossy(&output.stdout)
                    .trim()
                    .parse::<u32>()
                    .ok()
            } else {
                None
            }
        })
}

fn process_exists(pid: u32) -> bool {
    #[cfg(unix)]
    {
        return Command::new("ps")
            .arg("-p")
            .arg(pid.to_string())
            .args(["-o", "pid="])
            .output()
            .map(|output| {
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout)
                        .split_whitespace()
                        .any(|value| value == pid.to_string())
            })
            .unwrap_or(false);
    }

    #[cfg(windows)]
    {
        return Command::new("tasklist")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .map(|output| String::from_utf8_lossy(&output.stdout).contains(&pid.to_string()))
            .unwrap_or(false);
    }

    #[allow(unreachable_code)]
    false
}

/// Find all running codex processes. Returns (active_pids, background_count)
fn find_codex_processes() -> anyhow::Result<(Vec<u32>, usize)> {
    #[cfg(unix)]
    {
        let mut pids = Vec::new();
        let mut bg_count = 0;
        let process_names = read_unix_process_names();

        // Include TTY so we can distinguish interactive CLI sessions from
        // background helper processes such as lingering app-server instances.
        let output = Command::new("ps")
            .args(["-axo", "pid=,tty=,command="])
            .output();

        if let Ok(output) = output {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }

                let mut parts = line.split_whitespace();
                let Some(pid_str) = parts.next() else {
                    continue;
                };
                let Some(tty) = parts.next() else {
                    continue;
                };
                let command = parts.collect::<Vec<_>>().join(" ");
                if command.is_empty() {
                    continue;
                }

                let Ok(pid) = pid_str.parse::<u32>() else {
                    continue;
                };

                let lowercase_command = command.to_ascii_lowercase();
                let is_switcher = lowercase_command.contains("codex-switcher");

                if is_switcher {
                    continue;
                }

                // macOS app bundle paths can contain spaces (`Codex Helper.app`), so
                // splitting on whitespace can turn helper processes into false
                // positives for the main `Codex` app. Detect by full command shape
                // instead of relying on the first token.
                let first_token = command.split_whitespace().next().unwrap_or("");
                let is_codex_cli = first_token == "codex" || first_token.ends_with("/codex");
                let process_name = process_names.get(&pid).map(String::as_str);
                #[cfg(target_os = "macos")]
                let bundle_identifier = read_macos_app_bundle_identifier(&command, process_name);
                #[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
                let bundle_identifier: Option<String> = None;
                #[cfg(target_os = "linux")]
                let is_codex_desktop = is_linux_codex_desktop_process(pid, &command, process_name);
                #[cfg(not(target_os = "linux"))]
                let is_codex_desktop = is_macos_codex_desktop_process(
                    &command,
                    process_name,
                    bundle_identifier.as_deref(),
                );

                if !is_codex_cli && !is_codex_desktop {
                    continue;
                }

                if pid == std::process::id() || pids.contains(&pid) {
                    continue;
                }

                let is_ide_plugin = is_ide_plugin_process(&lowercase_command);
                let is_app_server = !is_codex_desktop
                    && (lowercase_command.contains("codex app-server")
                        || (is_codex_cli
                            && command
                                .split_whitespace()
                                .any(|arg| matches!(arg, "app-server" | "exec-server"))));
                let has_tty = tty != "??" && tty != "?";

                if is_ide_plugin || is_app_server {
                    bg_count += 1;
                    continue;
                }

                if is_codex_desktop || has_tty {
                    pids.push(pid);
                } else {
                    // Headless or orphaned codex processes should not block switching.
                    bg_count += 1;
                }
            }
        }

        pids.sort_unstable();
        pids.dedup();

        return Ok((pids, bg_count));
    }

    #[cfg(windows)]
    {
        return find_windows_codex_processes();
    }

    #[allow(unreachable_code)]
    Ok((Vec::new(), 0))
}

#[cfg(unix)]
fn read_unix_process_names() -> HashMap<u32, String> {
    let Ok(output) = Command::new("ps").args(["-axo", "pid=,ucomm="]).output() else {
        return HashMap::new();
    };

    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.trim().splitn(2, char::is_whitespace);
            let pid = parts.next()?.parse::<u32>().ok()?;
            let name = parts.next()?.trim();
            (!name.is_empty()).then(|| (pid, name.to_string()))
        })
        .collect()
}

#[cfg(any(target_os = "macos", test))]
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn is_macos_codex_desktop_process(
    command: &str,
    process_name: Option<&str>,
    bundle_identifier: Option<&str>,
) -> bool {
    #[cfg(not(target_os = "macos"))]
    let _ = bundle_identifier;

    const LEGACY_EXECUTABLE_SUFFIX: &str = "/Codex.app/Contents/MacOS/Codex";
    #[cfg(target_os = "macos")]
    const CURRENT_EXECUTABLE_SUFFIX: &str = "/ChatGPT.app/Contents/MacOS/ChatGPT";
    #[cfg(target_os = "macos")]
    const CODEX_BUNDLE_IDENTIFIER: &str = "com.openai.codex";

    let executable_suffix = match process_name {
        Some("Codex") => LEGACY_EXECUTABLE_SUFFIX,
        #[cfg(target_os = "macos")]
        Some("ChatGPT") if bundle_identifier == Some(CODEX_BUNDLE_IDENTIFIER) => {
            CURRENT_EXECUTABLE_SUFFIX
        }
        _ => return false,
    };

    command.find(executable_suffix).is_some_and(|index| {
        command[index + executable_suffix.len()..]
            .chars()
            .next()
            .is_none_or(char::is_whitespace)
    })
}

#[cfg(target_os = "macos")]
fn read_macos_app_bundle_identifier(command: &str, process_name: Option<&str>) -> Option<String> {
    const APP_BUNDLE_SUFFIX: &str = "/ChatGPT.app";
    const EXECUTABLE_SUFFIX: &str = "/ChatGPT.app/Contents/MacOS/ChatGPT";

    if process_name != Some("ChatGPT") {
        return None;
    }

    let executable_index = command.find(EXECUTABLE_SUFFIX)?;
    let executable_end = executable_index + EXECUTABLE_SUFFIX.len();
    if command[executable_end..]
        .chars()
        .next()
        .is_some_and(|character| !character.is_whitespace())
    {
        return None;
    }

    let bundle_end = executable_index + APP_BUNDLE_SUFFIX.len();
    let info_plist = std::path::Path::new(&command[..bundle_end]).join("Contents/Info.plist");
    let value = plist::Value::from_file(info_plist).ok()?;

    value
        .as_dictionary()?
        .get("CFBundleIdentifier")?
        .as_string()
        .map(str::to_owned)
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_command_has_helper_type_flag(command: &str) -> bool {
    command
        .split_whitespace()
        .any(|arg| arg.starts_with("--type="))
}

#[cfg(any(target_os = "linux", test))]
fn linux_command_executable_path(command: &str) -> Option<std::path::PathBuf> {
    let trimmed = command.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let token = if let Some(quoted) = trimmed.strip_prefix('"') {
        quoted.split_once('"').map(|(path, _)| path)?
    } else {
        trimmed.split_whitespace().next()?
    };
    if token.starts_with('/') {
        Some(std::path::PathBuf::from(token))
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
pub(super) fn linux_process_executable_path(
    pid: u32,
    command: &str,
) -> Option<std::path::PathBuf> {
    if let Ok(path) = std::fs::read_link(format!("/proc/{pid}/exe")) {
        let raw = path.to_string_lossy();
        let cleaned = raw.strip_suffix(" (deleted)").unwrap_or(&raw);
        if !cleaned.is_empty() && cleaned.starts_with('/') {
            return Some(std::path::PathBuf::from(cleaned));
        }
    }
    linux_command_executable_path(command)
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn is_linux_codex_desktop_executable(path: &std::path::Path) -> bool {
    if !path.is_absolute() {
        return false;
    }

    let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let lower_name = file_name.to_ascii_lowercase();
    if lower_name != "chatgpt" && lower_name != "codex" {
        return false;
    }

    let Some(parent) = path.parent() else {
        return false;
    };
    if parent
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("resources"))
    {
        return false;
    }

    let resources_dir = parent.join("resources");
    let has_desktop_resources =
        resources_dir.join("app.asar").is_file() || resources_dir.join("app").is_dir();
    if !has_desktop_resources {
        return false;
    }

    parent.join("codex-launcher").is_file()
        || resources_dir.join("codex").is_file()
        || std::fs::read_to_string(resources_dir.join("owl-app.ini"))
            .map(|content| {
                content
                    .to_ascii_lowercase()
                    .contains("userdatadirectoryname=codex")
            })
            .unwrap_or(false)
        || std::fs::read_to_string(resources_dir.join("linux-package-metadata.json"))
            .map(|content| content.to_ascii_lowercase().contains("codex"))
            .unwrap_or(false)
        || lower_name == "codex"
        || parent
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.to_ascii_lowercase().contains("codex"))
}

#[cfg(target_os = "linux")]
pub(super) fn linux_desktop_executable_for_pid(
    pid: u32,
    command: &str,
    process_name: Option<&str>,
) -> Option<std::path::PathBuf> {
    if command.to_ascii_lowercase().contains("codex-switcher")
        || linux_command_has_helper_type_flag(command)
    {
        return None;
    }
    if let Some(name) = process_name {
        let lower = name.to_ascii_lowercase();
        if lower != "chatgpt" && lower != "codex" {
            return None;
        }
    }
    let executable = linux_process_executable_path(pid, command)?;
    is_linux_codex_desktop_executable(&executable).then_some(executable)
}

#[cfg(target_os = "linux")]
fn is_linux_codex_desktop_process(
    pid: u32,
    command: &str,
    process_name: Option<&str>,
) -> bool {
    linux_desktop_executable_for_pid(pid, command, process_name).is_some()
}

#[cfg(target_os = "linux")]
pub(super) fn spawn_linux_codex_desktop(path: &std::path::Path) -> bool {
    if !path.is_file() || !is_linux_codex_desktop_executable(path) {
        return false;
    }

    let mut setsid = Command::new("setsid");
    setsid
        .arg("-f")
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .env_remove("XDG_ACTIVATION_TOKEN")
        .env_remove("DESKTOP_STARTUP_ID");
    if let Some(home) = dirs::home_dir() {
        setsid.current_dir(home);
    }
    if setsid.status().map(|s| s.success()).unwrap_or(false) {
        return true;
    }

    let mut command = Command::new(path);
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .env_remove("XDG_ACTIVATION_TOKEN")
        .env_remove("DESKTOP_STARTUP_ID");
    if let Some(home) = dirs::home_dir() {
        command.current_dir(home);
    }
    command.spawn().is_ok()
}

#[cfg(target_os = "linux")]
fn find_linux_codex_desktop_app() -> Option<std::path::PathBuf> {
    let mut candidates = vec![
        std::path::PathBuf::from("/usr/lib/chatgpt/ChatGPT"),
        std::path::PathBuf::from("/opt/ChatGPT/ChatGPT"),
        std::path::PathBuf::from("/usr/lib/codex/Codex"),
        std::path::PathBuf::from("/opt/Codex/Codex"),
        std::path::PathBuf::from("/usr/lib/openai-codex-desktop/codex"),
    ];

    if let Ok(resolved) = std::fs::canonicalize("/usr/bin/chatgpt") {
        if let Some(parent) = resolved.parent() {
            candidates.push(parent.join("ChatGPT"));
            candidates.push(parent.join("Codex"));
        }
    }

    candidates
        .into_iter()
        .find(|path| path.is_file() && is_linux_codex_desktop_executable(path))
}

#[cfg(windows)]
fn find_windows_codex_processes() -> anyhow::Result<(Vec<u32>, usize)> {
    Ok(classify_windows_codex_processes(
        &read_windows_codex_processes()?,
    ))
}

// The post-switch cleanup must never touch regular Codex CLI or desktop app PIDs.
#[cfg(windows)]
pub(super) fn find_windows_ide_codex_helper_pids() -> anyhow::Result<Vec<u32>> {
    Ok(select_windows_ide_codex_helper_pids(
        &read_windows_codex_processes()?,
    ))
}

#[cfg(any(windows, test))]
fn select_windows_ide_codex_helper_pids(processes: &[WindowsCodexProcess]) -> Vec<u32> {
    let mut pids: Vec<u32> = processes
        .iter()
        .filter(|process| process.name.eq_ignore_ascii_case("codex.exe"))
        .filter(|process| {
            let command = normalize_windows_path(&process.command_line);
            is_ide_plugin_process(&command)
                && command
                    .split_whitespace()
                    .any(|arg| arg.trim_matches('"').eq_ignore_ascii_case("app-server"))
        })
        .map(|process| process.process_id)
        .collect();
    pids.sort_unstable();
    pids.dedup();
    pids
}

#[cfg(windows)]
fn read_windows_codex_processes() -> anyhow::Result<Vec<WindowsCodexProcess>> {
    match read_windows_codex_processes_native() {
        Some(processes) => Ok(processes),
        None => read_windows_codex_processes_with_powershell(),
    }
}

// The badge polls this every few seconds, so avoid starting hidden PowerShell for it.
// `None` (an unreadable process or an incomplete walk) leaves the decision to WMI,
// so the native query never returns a partial list.
#[cfg(windows)]
fn read_windows_codex_processes_native() -> Option<Vec<WindowsCodexProcess>> {
    let processes = super::windows_native::processes_named(&["Codex.exe", "ChatGPT.exe"]).ok()?;
    Some(
        processes
            .into_iter()
            .map(|process| WindowsCodexProcess {
                name: process.name,
                process_id: process.process_id,
                parent_process_id: process.parent_process_id,
                command_line: process.command_line,
                executable_path: process.executable_path,
                main_window_title: process.main_window_title,
            })
            .collect(),
    )
}

// Fallback for read_windows_codex_processes_native.
#[cfg(windows)]
fn read_windows_codex_processes_with_powershell() -> anyhow::Result<Vec<WindowsCodexProcess>> {
    // tasklist counts every Electron helper (`--type=gpu-process`, crashpad, renderer, etc.),
    // which inflates the badge and incorrectly blocks switching. Both queries read the command
    // line so only live top-level app instances are counted.
    const POWERSHELL_SCRIPT: &str = r#"
$windowTitles = @{}
Get-Process -Name Codex,ChatGPT -ErrorAction SilentlyContinue | ForEach-Object {
  $windowTitles[[uint32]$_.Id] = $_.MainWindowTitle
}

# Restrict WMI query on the server instead of enumerating all processes.
Get-CimInstance -ClassName Win32_Process -Filter "Name='Codex.exe' OR Name='ChatGPT.exe'" |
  ForEach-Object {
    [PSCustomObject]@{
      Name = $_.Name
      ProcessId = [uint32]$_.ProcessId
      ParentProcessId = [uint32]$_.ParentProcessId
      CommandLine = if ($_.CommandLine) { $_.CommandLine } else { '' }
      ExecutablePath = if ($_.ExecutablePath) { $_.ExecutablePath } else { '' }
      MainWindowTitle = if ($windowTitles.ContainsKey([uint32]$_.ProcessId)) {
        [string]$windowTitles[[uint32]$_.ProcessId]
      } else {
        ''
      }
    }
  } |
  ConvertTo-Json -Compress
"#;

    let output = Command::new("powershell.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            POWERSHELL_SCRIPT,
        ])
        .output()
        .context("failed to query Windows process list")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("PowerShell process query failed: {}", stderr.trim());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_windows_codex_processes(&stdout)
}

#[cfg(windows)]
pub(super) fn running_windows_cli_paths() -> Vec<std::path::PathBuf> {
    read_windows_codex_processes()
        .unwrap_or_default()
        .into_iter()
        .filter(|process| {
            process.name.eq_ignore_ascii_case("codex.exe")
                && process
                    .command_line
                    .split_whitespace()
                    .any(|arg| matches!(arg, "app-server" | "exec-server"))
        })
        .map(|process| std::path::PathBuf::from(process.executable_path))
        .collect()
}

#[cfg(any(windows, test))]
fn classify_windows_codex_processes(processes: &[WindowsCodexProcess]) -> (Vec<u32>, usize) {
    let mut active_pids = Vec::new();
    let mut ignored_count = 0;

    for process in processes
        .iter()
        .filter(|process| is_windows_codex_root_process(process))
    {
        let command = process.command_line.to_ascii_lowercase();
        if is_ide_plugin_process(&command) {
            ignored_count += 1;
            continue;
        }

        let has_window = !process.main_window_title.trim().is_empty();
        let has_renderer =
            windows_has_descendant_matching(process.process_id, processes, |child| {
                child
                    .command_line
                    .to_ascii_lowercase()
                    .contains("--type=renderer")
            });
        let has_app_server =
            windows_has_descendant_matching(process.process_id, processes, |child| {
                let command = normalize_windows_path(&child.command_line);
                command.contains("resources\\codex.exe") && command.contains("app-server")
            });

        if has_window || has_renderer || has_app_server {
            active_pids.push(process.process_id);
        } else {
            // Ignore stale helper trees left behind after the window has already closed.
            ignored_count += 1;
        }
    }

    active_pids.sort_unstable();
    active_pids.dedup();

    (active_pids, ignored_count)
}

#[cfg(any(windows, test))]
fn parse_windows_codex_processes(stdout: &str) -> anyhow::Result<Vec<WindowsCodexProcess>> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let value: serde_json::Value =
        serde_json::from_str(trimmed).context("failed to parse Windows process JSON")?;

    match value {
        serde_json::Value::Array(values) => values
            .into_iter()
            .map(|value| {
                serde_json::from_value(value)
                    .context("failed to deserialize Windows Codex process entry")
            })
            .collect(),
        value => Ok(vec![serde_json::from_value(value)
            .context("failed to deserialize Windows Codex process entry")?]),
    }
}

#[cfg(any(windows, test))]
fn is_windows_codex_root_process(process: &WindowsCodexProcess) -> bool {
    let name = process.name.to_ascii_lowercase();
    let command = normalize_windows_path(&process.command_line);

    if command.contains("codex-switcher") || command.contains("--type=") {
        return false;
    }

    if name == "codex.exe" {
        let executable_path = normalize_windows_path(&process.executable_path);
        return !command.contains("resources\\codex.exe")
            && !executable_path.contains("resources\\codex.exe");
    }

    name == "chatgpt.exe" && is_windows_codex_package_chatgpt_process(process)
}

#[cfg(any(windows, test))]
fn is_windows_codex_package_chatgpt_process(process: &WindowsCodexProcess) -> bool {
    let executable_path = process.executable_path.trim();
    if !executable_path.is_empty() {
        return is_windows_codex_package_chatgpt_path(executable_path);
    }

    windows_command_executable_path(&process.command_line)
        .is_some_and(is_windows_codex_package_chatgpt_path)
}

#[cfg(any(windows, test))]
fn is_windows_codex_package_chatgpt_path(path: &str) -> bool {
    let normalized = normalize_windows_path(path.trim().trim_matches('"'));
    let Some(package_path) = normalized.strip_suffix("\\app\\chatgpt.exe") else {
        return false;
    };
    let mut components = package_path.rsplit('\\');
    let Some(package_name) = components.next() else {
        return false;
    };
    let Some(package_parent) = components.next() else {
        return false;
    };

    package_parent == "windowsapps"
        && package_name.starts_with("openai.codex_")
        && package_name.ends_with("__2p2nqsd0c76g0")
}

#[cfg(any(windows, test))]
fn windows_command_executable_path(command: &str) -> Option<&str> {
    let command = command.trim_start();
    if let Some(quoted) = command.strip_prefix('"') {
        return quoted
            .split_once('"')
            .map(|(path, _)| path)
            .filter(|path| !path.is_empty());
    }

    command.split_whitespace().next()
}

#[cfg(any(windows, test))]
fn normalize_windows_path(value: &str) -> String {
    value.replace('/', "\\").to_ascii_lowercase()
}

#[cfg(any(unix, windows, test))]
fn is_ide_plugin_process(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    lower.contains(".antigravity")
        || lower.contains("openai.chatgpt")
        || lower.contains(".vscode")
        || lower.contains(".cursor")
        || lower.contains(".windsurf")
}

#[cfg(any(unix, windows, test))]
fn is_codex_app_server_command(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    if lower.contains("codex-switcher") {
        return false;
    }

    let tokens: Vec<&str> = command
        .split_whitespace()
        .map(|token| token.trim_matches('"').trim_matches('\''))
        .collect();

    let Some(app_server_idx) = tokens
        .iter()
        .position(|token| token.eq_ignore_ascii_case("app-server"))
    else {
        return false;
    };

    if app_server_idx == 0 {
        return false;
    }

    tokens[..app_server_idx].iter().any(|token| {
        let lower_token = token.to_ascii_lowercase();
        lower_token == "codex"
            || lower_token == "codex.exe"
            || lower_token.ends_with("/codex")
            || lower_token.ends_with("\\codex.exe")
            || lower_token.ends_with("/codex.exe")
    })
}

#[cfg(any(unix, test))]
fn is_ide_codex_app_server_command(command: &str) -> bool {
    is_ide_plugin_process(command) && is_codex_app_server_command(command)
}

#[cfg(any(unix, test))]
fn is_ide_extension_host_process(cmdline: &str, environ: Option<&str>) -> bool {
    let lower_cmd = cmdline.to_ascii_lowercase();
    if lower_cmd.is_empty()
        || lower_cmd.contains("codex-switcher")
        || lower_cmd.contains("--type=renderer")
        || lower_cmd.contains("--type=gpu-process")
        || lower_cmd.contains("--type=zygote")
        || lower_cmd.contains("--type=crashpad-handler")
    {
        return false;
    }

    let is_node_utility =
        lower_cmd.contains("--type=utility") && lower_cmd.contains("node.mojom.nodeservice");
    let is_fork_or_exthost = lower_cmd.contains("--type=extensionhost")
        || lower_cmd.contains("extensionhostprocess")
        || lower_cmd.contains("bootstrap-fork")
        || lower_cmd.contains("extension-host");

    if !is_node_utility && !is_fork_or_exthost {
        return false;
    }

    if let Some(env_raw) = environ {
        return env_raw.split(['\0', '\n']).any(|entry| {
            entry == "VSCODE_ESM_ENTRYPOINT=vs/workbench/api/node/extensionHostProcess"
                || entry == "VSCODE_CRASH_REPORTER_PROCESS_TYPE=extensionHost"
                || entry.starts_with("VSCODE_PROCESS_TITLE=extension-host")
        });
    }

    // Fallback when `/proc/<pid>/environ` is unavailable (e.g., macOS): match only
    // extension-host workers or Electron NodeService workers belonging to known IDEs.
    if is_fork_or_exthost {
        return true;
    }

    is_node_utility
        && (lower_cmd.contains("visual studio code")
            || lower_cmd.contains("/code")
            || lower_cmd.contains("cursor")
            || lower_cmd.contains("codium")
            || lower_cmd.contains("windsurf")
            || lower_cmd.contains("antigravity"))
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
struct IdeCodexInstance {
    codex_pid: u32,
    extension_host_pid: Option<u32>,
}

#[cfg(target_os = "linux")]
fn read_linux_proc_environ(pid: u32) -> Option<String> {
    let bytes = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(all(unix, not(target_os = "linux")))]
fn read_linux_proc_environ(_pid: u32) -> Option<String> {
    None
}

#[cfg(unix)]
fn find_ide_codex_instances() -> anyhow::Result<Vec<IdeCodexInstance>> {
    let output = Command::new("ps")
        .args(["-axo", "pid=,ppid=,command="])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);

    let mut rows: Vec<(u32, u32, String)> = Vec::new();
    let mut command_by_pid: HashMap<u32, String> = HashMap::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(pid_str) = parts.next() else {
            continue;
        };
        let Some(ppid_str) = parts.next() else {
            continue;
        };
        let command = parts.collect::<Vec<_>>().join(" ");
        if command.is_empty() {
            continue;
        }
        let (Ok(pid), Ok(ppid)) = (pid_str.parse::<u32>(), ppid_str.parse::<u32>()) else {
            continue;
        };
        command_by_pid.insert(pid, command.clone());
        rows.push((pid, ppid, command));
    }

    let current_pid = std::process::id();
    let mut instances = Vec::new();

    for (pid, ppid, command) in rows {
        if pid == current_pid || !is_codex_app_server_command(&command) {
            continue;
        }

        let parent_is_ext_host = command_by_pid.get(&ppid).is_some_and(|parent_cmd| {
            let parent_env = read_linux_proc_environ(ppid);
            is_ide_extension_host_process(parent_cmd, parent_env.as_deref())
        });

        // Match either standard IDE-bundled openai.chatgpt codex binaries OR custom
        // `chatgpt.cliExecutable` binaries spawned directly by a VS Code / Cursor Extension Host.
        if is_ide_codex_app_server_command(&command) || parent_is_ext_host {
            instances.push(IdeCodexInstance {
                codex_pid: pid,
                extension_host_pid: parent_is_ext_host.then_some(ppid),
            });
        }
    }

    Ok(instances)
}

/// Returns `true` when at least one VS Code / Cursor / compatible IDE Codex extension
/// (`openai.chatgpt`) `codex app-server` instance is currently running.
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn has_running_ide_codex_extensions() -> bool {
    #[cfg(unix)]
    {
        !find_ide_codex_instances().unwrap_or_default().is_empty()
    }
    #[cfg(windows)]
    {
        !find_windows_ide_codex_helper_pids()
            .unwrap_or_default()
            .is_empty()
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

/// Restart running VS Code / Cursor / compatible IDE Codex extensions after `~/.codex/auth.json`
/// has been updated so they reload the new account without closing editor windows.
///
/// On Unix, terminates the verified Extension Host utility process (`SIGTERM`) first so VS Code /
/// Cursor automatically restarts the Extension Host and re-activates `openai.chatgpt` cleanly
/// (instead of leaving the Codex panel on a fatal app-server crash screen), then cleans up any
/// surviving old `codex app-server` child helpers.
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn restart_ide_codex_extensions_blocking() -> usize {
    let auto_restart_enabled = crate::auth::load_app_settings()
        .map(|settings| settings.auto_restart_desktop_on_switch)
        .unwrap_or(true);
    if !auto_restart_enabled {
        return 0;
    }

    #[cfg(unix)]
    {
        let Ok(instances) = find_ide_codex_instances() else {
            return 0;
        };
        if instances.is_empty() {
            return 0;
        }

        let snapshot = read_unix_process_snapshot();

        let mut ext_host_pids: Vec<u32> = instances
            .iter()
            .filter_map(|instance| instance.extension_host_pid)
            .collect();
        ext_host_pids.sort_unstable();
        ext_host_pids.dedup();

        let mut codex_pids: Vec<u32> = instances
            .iter()
            .map(|instance| instance.codex_pid)
            .collect();
        codex_pids.sort_unstable();
        codex_pids.dedup();

        // 1. Gracefully terminate verified Extension Host worker processes first so the IDE
        //    automatically respawns a fresh Extension Host (preserving windows/tabs/terminals).
        if !ext_host_pids.is_empty() {
            for &pid in &ext_host_pids {
                let _ = close_process(pid, false);
            }
            wait_for_processes_to_exit(&ext_host_pids, Duration::from_millis(2500));

            let stubborn_hosts: Vec<u32> = ext_host_pids
                .iter()
                .copied()
                .filter(|pid| process_exists(*pid))
                .collect();
            for &pid in &stubborn_hosts {
                let _ = close_process(pid, true);
            }
            if !stubborn_hosts.is_empty() {
                wait_for_processes_to_exit(&stubborn_hosts, Duration::from_secs(1));
            }
        }

        // 2. Ensure old `codex app-server` helpers (and their descendants) exit cleanly so no
        //    stale process continues running with previous account tokens.
        let codex_targets = expand_process_targets(&codex_pids, snapshot.as_ref());
        let remaining_codex: Vec<u32> = codex_targets
            .into_iter()
            .filter(|pid| process_exists(*pid))
            .collect();
        if !remaining_codex.is_empty() {
            for &pid in &remaining_codex {
                let _ = close_process(pid, false);
            }
            wait_for_processes_to_exit(&remaining_codex, Duration::from_millis(1500));

            let stubborn_codex: Vec<u32> = remaining_codex
                .into_iter()
                .filter(|pid| process_exists(*pid))
                .collect();
            for &pid in &stubborn_codex {
                let _ = close_process(pid, true);
            }
        }

        let restarted_hosts = ext_host_pids
            .iter()
            .filter(|pid| !process_exists(**pid))
            .count();
        if restarted_hosts > 0 {
            restarted_hosts
        } else {
            codex_pids
                .iter()
                .filter(|pid| !process_exists(**pid))
                .count()
        }
    }

    #[cfg(windows)]
    {
        let Ok(pids) = find_windows_ide_codex_helper_pids() else {
            return 0;
        };
        let mut restarted = 0usize;
        for pid in pids {
            if Command::new("taskkill")
                .creation_flags(CREATE_NO_WINDOW)
                .args(["/F", "/PID", &pid.to_string()])
                .status()
                .map(|status| status.success())
                .unwrap_or(false)
            {
                restarted += 1;
            }
        }
        restarted
    }

    #[cfg(not(any(unix, windows)))]
    {
        0
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::is_macos_codex_desktop_process;
    use super::{
        classify_windows_codex_processes, is_windows_codex_root_process,
        parse_windows_codex_processes, WindowsCodexProcess,
    };

    fn windows_process(
        name: &str,
        process_id: u32,
        parent_process_id: u32,
        executable_path: &str,
        command_line: &str,
        main_window_title: &str,
    ) -> WindowsCodexProcess {
        WindowsCodexProcess {
            name: name.to_string(),
            process_id,
            parent_process_id,
            command_line: command_line.to_string(),
            executable_path: executable_path.to_string(),
            main_window_title: main_window_title.to_string(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn detects_only_the_legacy_macos_codex_desktop_root_process() {
        assert!(is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/MacOS/Codex",
            Some("Codex"),
            None
        ));
        assert!(is_macos_codex_desktop_process(
            "/Users/test/Applications With Spaces/Codex.app/Contents/MacOS/Codex --flag",
            Some("Codex"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Service).app/Contents/MacOS/Codex (Service) --type=gpu-process",
            Some("Codex (Service)"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --type=renderer",
            Some("Codex (Renderer)"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Resources/codex app-server",
            Some("codex"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --app-executable /Applications/Codex.app/Contents/MacOS/Codex --type=renderer",
            Some("Codex (Renderer)"),
            None
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn detects_only_the_current_macos_codex_desktop_root_process() {
        assert!(is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("ChatGPT"),
            Some("com.openai.codex")
        ));
        assert!(is_macos_codex_desktop_process(
            "/Users/test/Applications With Spaces/ChatGPT.app/Contents/MacOS/ChatGPT --flag",
            Some("ChatGPT"),
            Some("com.openai.codex")
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("ChatGPT"),
            Some("com.openai.chat")
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("ChatGPT"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("Codex"),
            Some("com.openai.codex")
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --app-executable /Applications/ChatGPT.app/Contents/MacOS/ChatGPT --type=renderer",
            Some("Codex (Renderer)"),
            Some("com.openai.codex")
        ));
    }

    #[test]
    fn parses_legacy_and_current_windows_process_snapshots() {
        let processes = parse_windows_codex_processes(
            r#"[
                {"Name":"Codex.exe","ProcessId":10,"ParentProcessId":1,"CommandLine":"Codex.exe","MainWindowTitle":"Codex"},
                {"Name":"ChatGPT.exe","ProcessId":20,"ParentProcessId":1,"CommandLine":"ChatGPT.exe","ExecutablePath":"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe","MainWindowTitle":"Codex"}
            ]"#,
        )
        .expect("legacy and current process snapshots should parse");

        assert_eq!(processes.len(), 2);
        assert_eq!(processes[0].name, "Codex.exe");
        assert!(processes[0].executable_path.is_empty());
        assert_eq!(processes[1].name, "ChatGPT.exe");
        assert!(processes[1].executable_path.ends_with(r"\app\ChatGPT.exe"));
    }

    #[test]
    fn parses_single_windows_process_snapshot() {
        let processes = parse_windows_codex_processes(
            r#"{"Name":"Codex.exe","ProcessId":10,"ParentProcessId":1,"CommandLine":"Codex.exe","MainWindowTitle":"Codex"}"#,
        )
        .expect("single process snapshot should parse");

        assert_eq!(processes.len(), 1);
        assert_eq!(processes[0].process_id, 10);
    }

    #[test]
    fn windows_root_detection_supports_legacy_and_current_packages() {
        let legacy_root = windows_process(
            "Codex.exe",
            10,
            1,
            r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
            r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe""#,
            "Codex",
        );
        let current_root = windows_process(
            "ChatGPT.exe",
            20,
            1,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
            "Codex",
        );
        let current_root_from_command = windows_process(
            "ChatGPT.exe",
            21,
            1,
            "",
            r#""D:\WindowsApps\OpenAI.Codex_26.707.9999.0_arm64__2p2nqsd0c76g0\app\ChatGPT.exe" --flag"#,
            "Codex",
        );

        assert!(is_windows_codex_root_process(&legacy_root));
        assert!(is_windows_codex_root_process(&current_root));
        assert!(is_windows_codex_root_process(&current_root_from_command));
    }

    #[test]
    fn windows_root_detection_rejects_helpers_backends_and_unrelated_chatgpt() {
        let bundled_backend = windows_process(
            "Codex.exe",
            30,
            20,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\resources\codex.exe",
            "",
            "",
        );
        let packaged_renderer = windows_process(
            "ChatGPT.exe",
            31,
            20,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe" --type=renderer"#,
            "",
        );
        let unrelated_chatgpt = windows_process(
            "ChatGPT.exe",
            32,
            1,
            r"C:\Program Files\WindowsApps\OpenAI.ChatGPT_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            r#""C:\Program Files\WindowsApps\OpenAI.ChatGPT_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
            "ChatGPT",
        );
        let wrong_publisher = windows_process(
            "ChatGPT.exe",
            33,
            1,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__notcodex\app\ChatGPT.exe",
            "",
            "Codex",
        );
        let lookalike_outside_windows_apps = windows_process(
            "ChatGPT.exe",
            34,
            1,
            r"C:\Temp\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            "",
            "Codex",
        );
        let spoofed_argument = windows_process(
            "ChatGPT.exe",
            35,
            1,
            "",
            r#""C:\Program Files\ChatGPT\ChatGPT.exe" --inspect "C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
            "ChatGPT",
        );

        assert!(!is_windows_codex_root_process(&bundled_backend));
        assert!(!is_windows_codex_root_process(&packaged_renderer));
        assert!(!is_windows_codex_root_process(&unrelated_chatgpt));
        assert!(!is_windows_codex_root_process(&wrong_publisher));
        assert!(!is_windows_codex_root_process(
            &lookalike_outside_windows_apps
        ));
        assert!(!is_windows_codex_root_process(&spoofed_argument));
    }

    #[test]
    fn classifies_legacy_and_current_windows_trees_by_root_pid() {
        let processes = vec![
            windows_process(
                "Codex.exe",
                100,
                1,
                r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
                r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe""#,
                "",
            ),
            windows_process(
                "Codex.exe",
                101,
                100,
                r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
                r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe" --type=renderer"#,
                "",
            ),
            windows_process(
                "ChatGPT.exe",
                200,
                1,
                r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
                r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
                "",
            ),
            windows_process(
                "Codex.exe",
                201,
                200,
                r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\resources\codex.exe",
                r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\resources\codex.exe" app-server"#,
                "",
            ),
        ];

        assert_eq!(
            classify_windows_codex_processes(&processes),
            (vec![100, 200], 0)
        );
    }

    #[test]
    fn post_switch_only_restarts_identified_windows_ide_app_servers() {
        let processes = vec![
            windows_process(
                "Codex.exe",
                10,
                1,
                r"C:\Users\test\codex.exe",
                r#""C:\Users\test\codex.exe" continue"#,
                "",
            ),
            windows_process(
                "Codex.exe",
                11,
                1,
                r"C:\Users\test\.vscode\extensions\openai.chatgpt\bin\codex.exe",
                r#""C:\Users\test\.vscode\extensions\openai.chatgpt\bin\codex.exe" app-server"#,
                "",
            ),
            windows_process(
                "Codex.exe",
                12,
                1,
                r"C:\Users\test\.antigravity\extensions\openai.chatgpt\codex.exe",
                r#""C:\Users\test\.antigravity\extensions\openai.chatgpt\codex.exe" app-server --analytics-default-enabled"#,
                "",
            ),
            windows_process(
                "Codex.exe",
                13,
                1,
                r"C:\Users\test\codex.exe",
                r#""C:\Users\test\codex.exe" app-server"#,
                "",
            ),
        ];
        assert_eq!(
            super::select_windows_ide_codex_helper_pids(&processes),
            vec![11, 12]
        );
    }

    #[test]
    fn ignores_stale_legacy_and_current_windows_roots() {
        let processes = vec![
            windows_process(
                "Codex.exe",
                100,
                1,
                r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
                r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe""#,
                "",
            ),
            windows_process(
                "ChatGPT.exe",
                200,
                1,
                r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
                r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
                "",
            ),
        ];

        assert_eq!(classify_windows_codex_processes(&processes), (vec![], 2));
    }

    #[test]
    fn windows_codex_shortcut_filter_excludes_switcher() {
        assert!(super::is_windows_codex_shortcut_name("Codex.lnk"));
        assert!(super::is_windows_codex_shortcut_name("OpenAI Codex.lnk"));
        assert!(!super::is_windows_codex_shortcut_name("Codex Switcher.lnk"));
        assert!(!super::is_windows_codex_shortcut_name("codex-switcher.lnk"));
        assert!(!super::is_windows_codex_shortcut_name("Codex.txt"));
    }

    #[test]
    fn linux_desktop_detection_accepts_chatgpt_codex_and_rejects_helpers_and_cli() {
        let base = std::env::temp_dir().join(format!(
            "codex-switcher-linux-desktop-test-{}",
            uuid::Uuid::new_v4()
        ));
        let chatgpt_dir = base.join("chatgpt");
        let chatgpt_resources = chatgpt_dir.join("resources");
        std::fs::create_dir_all(&chatgpt_resources).unwrap();
        let chatgpt_exe = chatgpt_dir.join("ChatGPT");
        let bundled_codex = chatgpt_resources.join("codex");
        std::fs::write(&chatgpt_exe, "").unwrap();
        std::fs::write(chatgpt_dir.join("codex-launcher"), "").unwrap();
        std::fs::write(chatgpt_resources.join("app.asar"), "").unwrap();
        std::fs::write(&bundled_codex, "").unwrap();

        let aur_dir = base.join("openai-codex-desktop");
        std::fs::create_dir_all(aur_dir.join("resources")).unwrap();
        let aur_exe = aur_dir.join("codex");
        std::fs::write(&aur_exe, "").unwrap();
        std::fs::write(aur_dir.join("resources").join("app.asar"), "").unwrap();

        let cli_dir = base.join("bin");
        std::fs::create_dir_all(&cli_dir).unwrap();
        let cli_exe = cli_dir.join("codex");
        std::fs::write(&cli_exe, "").unwrap();

        let unrelated_dir = base.join("other-electron");
        std::fs::create_dir_all(unrelated_dir.join("resources")).unwrap();
        let unrelated_exe = unrelated_dir.join("ChatGPT");
        std::fs::write(&unrelated_exe, "").unwrap();
        std::fs::write(unrelated_dir.join("resources").join("app.asar"), "").unwrap();

        assert!(super::is_linux_codex_desktop_executable(&chatgpt_exe));
        assert!(super::is_linux_codex_desktop_executable(&aur_exe));
        assert!(!super::is_linux_codex_desktop_executable(&bundled_codex));
        assert!(!super::is_linux_codex_desktop_executable(&cli_exe));
        assert!(!super::is_linux_codex_desktop_executable(&unrelated_exe));
        assert!(!super::is_linux_codex_desktop_executable(
            std::path::Path::new("ChatGPT")
        ));

        assert!(!super::linux_command_has_helper_type_flag(
            "/usr/lib/chatgpt/ChatGPT"
        ));
        assert!(super::linux_command_has_helper_type_flag(
            "/usr/lib/chatgpt/ChatGPT --type=renderer --user-data-dir=/home/u/.config/Codex"
        ));
        assert!(super::linux_command_has_helper_type_flag(
            "/usr/lib/chatgpt/ChatGPT --type=zygote --no-zygote-sandbox"
        ));

        let _ = std::fs::remove_dir_all(&base);
    }
}

#[cfg(any(windows, test))]
fn windows_has_descendant_matching<F>(
    root_pid: u32,
    processes: &[WindowsCodexProcess],
    mut predicate: F,
) -> bool
where
    F: FnMut(&WindowsCodexProcess) -> bool,
{
    let mut queue = vec![root_pid];
    let mut visited = HashSet::new();

    while let Some(parent_pid) = queue.pop() {
        for process in processes
            .iter()
            .filter(|process| process.parent_process_id == parent_pid)
        {
            if !visited.insert(process.process_id) {
                continue;
            }

            if predicate(process) {
                return true;
            }

            queue.push(process.process_id);
        }
    }

    false
}

/// Open the Codex desktop app if it is installed.
#[tauri::command]
pub async fn open_codex_app() -> Result<(), String> {
    tokio::task::spawn_blocking(open_codex_app_blocking)
        .await
        .map_err(|e| e.to_string())?
}

fn open_codex_app_blocking() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if command_succeeds(Command::new("open").args(["-b", "com.openai.codex"])) {
            return Ok(());
        }

        if command_succeeds(Command::new("open").args(["-a", "Codex"])) {
            return Ok(());
        }

        return Err("Codex app is not installed or could not be opened".to_string());
    }

    #[cfg(windows)]
    {
        if open_windows_registered_app() {
            return Ok(());
        }

        if let Some(path) = find_windows_codex_app() {
            if spawn_windows_codex_exe(&path) {
                return Ok(());
            }
        }

        for shortcut in find_windows_codex_shortcuts() {
            if open_windows_shortcut(&shortcut) {
                return Ok(());
            }
        }

        return Err("Codex app is not installed or could not be opened".to_string());
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(path) = find_linux_codex_desktop_app() {
            if spawn_linux_codex_desktop(&path) {
                return Ok(());
            }
        }

        for desktop_id in ["chatgpt", "codex", "openai-codex-desktop"] {
            let mut command = Command::new("gtk-launch");
            command
                .arg(desktop_id)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .env_remove("XDG_ACTIVATION_TOKEN")
                .env_remove("DESKTOP_STARTUP_ID");
            if command_succeeds(&mut command) {
                return Ok(());
            }
        }

        return Err("Codex app is not installed or could not be opened".to_string());
    }

    #[allow(unreachable_code)]
    Err("Opening Codex app is only supported on macOS, Windows, and Linux".to_string())
}

fn command_succeeds(command: &mut Command) -> bool {
    command
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn find_windows_codex_app() -> Option<std::path::PathBuf> {
    let mut candidates = Vec::new();

    for key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(key) {
            let base = std::path::PathBuf::from(base);
            candidates.push(base.join("Programs").join("Codex").join("Codex.exe"));
            candidates.push(base.join("Programs").join("codex").join("Codex.exe"));
            candidates.push(base.join("Codex").join("Codex.exe"));
            candidates.push(base.join("OpenAI").join("Codex").join("Codex.exe"));
            candidates.push(
                base.join("OpenAI")
                    .join("Codex")
                    .join("bin")
                    .join("codex.exe"),
            );
            candidates.push(base.join("OpenAI Codex").join("Codex.exe"));
            candidates.push(base.join("Codex Desktop").join("Codex.exe"));
        }
    }

    candidates.extend(find_windows_codex_apps_in_programs());
    candidates.extend(find_windows_codex_apps_in_package_cache());

    candidates
        .into_iter()
        .find(|path| path.is_file() && looks_like_windows_desktop_app(path))
}

#[cfg(windows)]
fn looks_like_windows_desktop_app(path: &std::path::Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };

    if is_windows_openai_codex_bin(path) {
        return true;
    }

    parent.join("resources").join("app.asar").is_file()
        || parent.join("resources").join("app").is_dir()
        || parent.join("resources").is_dir()
}

#[cfg(windows)]
fn is_windows_openai_codex_bin(path: &std::path::Path) -> bool {
    let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };

    if !file_name.eq_ignore_ascii_case("codex.exe") {
        return false;
    }

    let normalized = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    normalized.contains("\\openai\\codex\\bin\\codex.exe")
}

#[cfg(windows)]
fn spawn_windows_codex_exe(path: &std::path::Path) -> bool {
    let mut command = Command::new(path);
    command.creation_flags(CREATE_NO_WINDOW);
    if let Some(parent) = path.parent() {
        command.current_dir(parent);
    }
    command.spawn().is_ok()
}

#[cfg(windows)]
fn open_windows_registered_app() -> bool {
    let script = r#"
$app = Get-StartApps |
  Where-Object {
    $name = [string]$_.Name
    $appId = [string]$_.AppID
    $text = ($name + ' ' + $appId).ToLowerInvariant()
    $isSwitcher = $text.Contains('codex switcher') -or $text.Contains('codex-switcher') -or $text.Contains('lampese')
    $isCodex = $name -eq 'Codex' -or $name -eq 'OpenAI Codex' -or $appId -like 'OpenAI.Codex*' -or ($text.Contains('openai') -and $text.Contains('codex'))
    $isCodex -and -not $isSwitcher
  } |
  Sort-Object @{ Expression = {
    if ($_.Name -eq 'Codex') { 0 }
    elseif ($_.Name -eq 'OpenAI Codex') { 1 }
    elseif ($_.AppID -like 'OpenAI.Codex*') { 2 }
    else { 3 }
  } }, Name |
  Select-Object -First 1
if ($null -eq $app) { exit 1 }
Start-Process ("shell:AppsFolder\" + $app.AppID)
"#;

    let mut command = Command::new("powershell.exe");
    command.creation_flags(CREATE_NO_WINDOW);
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    command_succeeds(&mut command)
}

#[cfg(windows)]
fn find_windows_codex_shortcuts() -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();

    for key in ["APPDATA", "ProgramData"] {
        if let Some(base) = std::env::var_os(key) {
            let programs = std::path::PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            candidates.push(programs.join("Codex.lnk"));
            candidates.push(programs.join("OpenAI").join("Codex.lnk"));
            collect_windows_codex_shortcuts(&programs, &mut candidates, 0);
        }
    }

    candidates
        .into_iter()
        .filter(|path| path.is_file())
        .collect()
}

#[cfg(windows)]
fn open_windows_shortcut(path: &std::path::Path) -> bool {
    let mut command = Command::new("cmd.exe");
    command.creation_flags(CREATE_NO_WINDOW);
    command.arg("/C").arg("start").arg("").arg(path);
    command_succeeds(&mut command)
}

#[cfg(windows)]
fn find_windows_codex_apps_in_programs() -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();

    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return candidates;
    };

    let programs = std::path::PathBuf::from(local_app_data).join("Programs");
    collect_windows_codex_apps(&programs, &mut candidates, 0);
    candidates
}

#[cfg(windows)]
fn find_windows_codex_apps_in_package_cache() -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();

    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return candidates;
    };

    let packages = std::path::PathBuf::from(local_app_data).join("Packages");
    let Ok(entries) = std::fs::read_dir(packages) else {
        return candidates;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(dir_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };

        if !dir_name.to_ascii_lowercase().starts_with("openai.codex_") {
            continue;
        }

        candidates.push(
            path.join("LocalCache")
                .join("Local")
                .join("OpenAI")
                .join("Codex")
                .join("bin")
                .join("codex.exe"),
        );
    }

    candidates
}

#[cfg(windows)]
fn collect_windows_codex_apps(
    dir: &std::path::Path,
    candidates: &mut Vec<std::path::PathBuf>,
    depth: usize,
) {
    if depth > 2 {
        return;
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_windows_codex_apps(&path, candidates, depth + 1);
            continue;
        }

        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };

        if file_name.eq_ignore_ascii_case("Codex.exe") {
            candidates.push(path);
        }
    }
}

#[cfg(windows)]
fn collect_windows_codex_shortcuts(
    dir: &std::path::Path,
    candidates: &mut Vec<std::path::PathBuf>,
    depth: usize,
) {
    if depth > 3 {
        return;
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_windows_codex_shortcuts(&path, candidates, depth + 1);
            continue;
        }

        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };

        if is_windows_codex_shortcut_name(file_name) {
            candidates.push(path);
        }
    }
}

#[cfg(any(windows, test))]
fn is_windows_codex_shortcut_name(file_name: &str) -> bool {
    if !file_name
        .rsplit_once('.')
        .is_some_and(|(_, extension)| extension.eq_ignore_ascii_case("lnk"))
    {
        return false;
    }

    let shortcut_name = file_name
        .rsplit_once('.')
        .map(|(name, _)| name)
        .unwrap_or(file_name)
        .to_ascii_lowercase();

    if shortcut_name.contains("codex switcher")
        || shortcut_name.contains("codex-switcher")
        || shortcut_name.contains("switcher")
    {
        return false;
    }

    shortcut_name == "codex"
        || shortcut_name.starts_with("codex ")
        || shortcut_name.contains("openai codex")
        || (shortcut_name.contains("openai") && shortcut_name.contains("codex"))
}

#[cfg(all(test, unix))]
mod ide_extension_restart_tests {
    use super::{
        is_codex_app_server_command, is_ide_codex_app_server_command, is_ide_extension_host_process,
    };

    #[test]
    fn recognizes_modern_cursor_and_vscode_codex_app_server_commands() {
        let cursor_cmd = "/home/user/.cursor/extensions/openai.chatgpt-26.1212.42035-linux-x64/bin/linux-x86_64/codex -c features.code_mode_host=true -c features.windows_sandbox_service=true app-server --analytics-default-enabled";
        let vscode_cmd = "/home/user/.vscode/extensions/openai.chatgpt-26.1123.92249-linux-x64/bin/linux-x86_64/codex -c features.code_mode_host=true -c features.windows_sandbox_service=true app-server --analytics-default-enabled";
        let insiders_cmd = "/home/user/.vscode-insiders/extensions/openai.chatgpt-26.1212.0/bin/codex app-server";
        let windsurf_cmd = "/home/user/.windsurf/extensions/openai.chatgpt-26.1212.0/bin/codex app-server --analytics-default-enabled";

        assert!(is_ide_codex_app_server_command(cursor_cmd));
        assert!(is_ide_codex_app_server_command(vscode_cmd));
        assert!(is_ide_codex_app_server_command(insiders_cmd));
        assert!(is_ide_codex_app_server_command(windsurf_cmd));
    }

    #[test]
    fn excludes_desktop_cli_and_switcher_from_ide_codex_detection() {
        assert!(!is_ide_codex_app_server_command(
            "/usr/lib/chatgpt/resources/codex app-server --analytics-default-enabled"
        ));
        assert!(!is_ide_codex_app_server_command("codex"));
        assert!(!is_ide_codex_app_server_command("/usr/bin/codex resume abc"));
        assert!(!is_ide_codex_app_server_command(
            "/home/user/.local/bin/codex-switcher"
        ));
        assert!(is_codex_app_server_command(
            "/usr/local/bin/codex -c foo=bar app-server"
        ));
    }

    #[test]
    fn identifies_only_extension_host_workers_and_never_main_editor_windows() {
        let vscode_ext_host_cmd =
            "/usr/share/code/code --type=utility --utility-sub-type=node.mojom.NodeService --lang=en";
        let cursor_ext_host_cmd =
            "/usr/share/cursor/cursor --type=utility --utility-sub-type=node.mojom.NodeService --lang=ru";
        let ext_host_env =
            "PATH=/usr/bin\0VSCODE_ESM_ENTRYPOINT=vs/workbench/api/node/extensionHostProcess\0VSCODE_CRASH_REPORTER_PROCESS_TYPE=extensionHost\0";
        let file_watcher_env =
            "PATH=/usr/bin\0VSCODE_ESM_ENTRYPOINT=vs/platform/files/node/watcher/watcherMain\0";

        assert!(is_ide_extension_host_process(
            vscode_ext_host_cmd,
            Some(ext_host_env)
        ));
        assert!(is_ide_extension_host_process(
            cursor_ext_host_cmd,
            Some(ext_host_env)
        ));

        // Must never match file watcher or other utility workers with wrong entrypoint.
        assert!(!is_ide_extension_host_process(
            vscode_ext_host_cmd,
            Some(file_watcher_env)
        ));
        // Must never match main editor window, renderer, GPU, or shell processes.
        assert!(!is_ide_extension_host_process(
            "/usr/share/code/code /home/user/project",
            Some(ext_host_env)
        ));
        assert!(!is_ide_extension_host_process(
            "/usr/share/cursor/cursor --type=renderer --user-data-dir=/home/user/.config/Cursor",
            Some(ext_host_env)
        ));
        assert!(!is_ide_extension_host_process(
            "/usr/share/code/code --type=gpu-process",
            Some(ext_host_env)
        ));
        assert!(!is_ide_extension_host_process(
            "/usr/lib/chatgpt/ChatGPT --type=utility --utility-sub-type=node.mojom.NodeService",
            Some("PATH=/usr/bin\0")
        ));
        assert!(!is_ide_extension_host_process("/bin/bash", None));
    }
}

#[cfg(all(test, windows))]
mod native_parity_tests {
    use super::{
        classify_windows_codex_processes, read_windows_codex_processes_native,
        read_windows_codex_processes_with_powershell, select_windows_ide_codex_helper_pids,
        WindowsCodexProcess,
    };

    fn fields(
        processes: &[WindowsCodexProcess],
    ) -> Vec<(u32, u32, String, String, String, String)> {
        let mut fields: Vec<_> = processes
            .iter()
            .map(|process| {
                (
                    process.process_id,
                    process.parent_process_id,
                    process.name.to_ascii_lowercase(),
                    process.command_line.clone(),
                    process.executable_path.to_ascii_lowercase(),
                    process.main_window_title.clone(),
                )
            })
            .collect();
        fields.sort();
        fields
    }

    // Run with the Codex desktop app open and idle:
    // cargo test native_process_query_matches_powershell -- --ignored
    #[test]
    #[ignore = "reads the live process list; run manually on Windows"]
    fn native_process_query_matches_powershell() {
        // Helpers and window titles can change between the two queries, so retry
        // a few times before calling a difference real.
        let mut last = None;
        for _ in 0..3 {
            let native = read_windows_codex_processes_native().expect("native query fell back");
            let powershell = read_windows_codex_processes_with_powershell().unwrap();
            let same = fields(&native) == fields(&powershell)
                && classify_windows_codex_processes(&native)
                    == classify_windows_codex_processes(&powershell)
                && select_windows_ide_codex_helper_pids(&native)
                    == select_windows_ide_codex_helper_pids(&powershell);
            if same {
                let (active, _) = classify_windows_codex_processes(&native);
                assert!(
                    !active.is_empty(),
                    "no active Codex window found; open the Codex desktop app first"
                );
                return;
            }
            last = Some((fields(&native), fields(&powershell)));
        }
        let (native, powershell) = last.unwrap();
        assert_eq!(native, powershell, "native and PowerShell queries differ");
    }
}
