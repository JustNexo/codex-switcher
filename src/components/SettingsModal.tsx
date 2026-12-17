import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopReopenPreference } from "../lib/desktopReopen";
import type { CodexClosePreference } from "../lib/codexClosePreference";
import { CHECK_FOR_UPDATES_EVENT } from "./UpdateChecker";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import type { DockDisplayMode } from "../types";
import { CloseIcon } from "./Icons";

type TrayDisplayMode = "icon_and_session" | "active_usage_text" | "hidden";
interface DisplaySettings {
  tray_display_mode: TrayDisplayMode;
  dock_display_mode: DockDisplayMode | null;
  auto_restart_desktop_on_switch: boolean;
  auto_switch_on_limit: boolean;
  auto_resume_sessions: boolean;
}

interface SettingsModalProps {
  reopenPreference: DesktopReopenPreference;
  onReopenPreferenceChange: (value: DesktopReopenPreference) => void;
  closePreference: CodexClosePreference;
  onClosePreferenceChange: (value: CodexClosePreference) => void;
  autoResumeSessions: boolean;
  onAutoResumeSessionsChange: (value: boolean) => void;
  onAutoRestartDesktopChanged?: () => void;
  onClose: () => void;
}

export function SettingsModal({
  reopenPreference,
  onReopenPreferenceChange,
  closePreference,
  onClosePreferenceChange,
  autoResumeSessions,
  onAutoResumeSessionsChange,
  onAutoRestartDesktopChanged,
  onClose,
}: SettingsModalProps) {
  const [displaySettings, setDisplaySettings] = useState<DisplaySettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const desktop = isTauriRuntime();

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then((version) => {
        if (active) setAppVersion(version);
      })
      .catch((err) => console.error("Failed to read app version:", err));
    return () => {
      active = false;
    };
  }, [desktop]);

  const handleCheckForUpdates = () => {
    window.dispatchEvent(new Event(CHECK_FOR_UPDATES_EVENT));
    onClose();
  };

  const loadDisplaySettings = useCallback(async () => {
    const currentRequest = ++requestId.current;
    try {
      const settings = await invokeBackend<DisplaySettings>("get_display_settings");
      if (currentRequest === requestId.current) {
        setDisplaySettings(settings);
        setError(null);
      }
    } catch (err) {
      if (currentRequest === requestId.current) setError(String(err));
    }
  }, []);

  useEffect(() => {
    if (!desktop) {
      void loadDisplaySettings();
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const stop = await listen("app-settings-changed", () => {
          void loadDisplaySettings();
        });
        if (disposed) stop();
        else {
          unlisten = stop;
          void loadDisplaySettings();
        }
      })
      .catch((err) => {
        if (!disposed) setError(String(err));
      });
    return () => {
      disposed = true;
      requestId.current += 1;
      unlisten?.();
    };
  }, [desktop, loadDisplaySettings]);

  const changeDisplaySetting = async (command: string, mode: string) => {
    setSaving(true);
    setError(null);
    try {
      await invokeBackend(command, { mode });
      await loadDisplaySettings();
    } catch (err) {
      requestId.current += 1;
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const changeAutoRestartDesktop = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await invokeBackend("set_auto_restart_desktop_on_switch", { enabled });
      await loadDisplaySettings();
      onAutoRestartDesktopChanged?.();
    } catch (err) {
      requestId.current += 1;
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const changeAutoSwitchOnLimit = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await invokeBackend("set_auto_switch_on_limit", { enabled });
      await loadDisplaySettings();
    } catch (err) {
      requestId.current += 1;
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const selectClassName =
    "h-9 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm text-zinc-900 transition-colors duration-150 focus:border-zinc-400 focus:outline-none disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:focus:border-zinc-500";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white shadow-lg dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between border-b border-zinc-100 px-5 py-4 dark:border-zinc-800">
          <h2 id="settings-title" className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
            Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[65vh] space-y-4 overflow-y-auto p-5">
          {desktop && (
            <>
              {displaySettings ? (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="tray-display-mode"
                      className="block text-sm font-medium text-zinc-900 dark:text-zinc-100"
                    >
                      Tray display
                    </label>
                    <select
                      id="tray-display-mode"
                      value={displaySettings.tray_display_mode}
                      disabled={saving}
                      onChange={(event) =>
                        void changeDisplaySetting("set_tray_display_mode", event.target.value)
                      }
                      className={selectClassName}
                    >
                      <option value="icon_and_session">Icon and session</option>
                      <option value="active_usage_text">Hourly and weekly</option>
                      <option value="hidden">Hidden</option>
                    </select>
                  </div>

                  {displaySettings.dock_display_mode !== null && (
                    <div className="space-y-1.5">
                      <label
                        htmlFor="dock-display-mode"
                        className="block text-sm font-medium text-zinc-900 dark:text-zinc-100"
                      >
                        Dock icon
                      </label>
                      <select
                        id="dock-display-mode"
                        value={displaySettings.dock_display_mode}
                        disabled={saving}
                        onChange={(event) =>
                          void changeDisplaySetting("set_dock_display_mode", event.target.value)
                        }
                        className={selectClassName}
                      >
                        <option value="show_in_dock">Show in Dock</option>
                        <option value="menu_bar_only">Menu bar only</option>
                      </select>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">
                        Either the Dock icon or tray icon stays visible.
                      </p>
                    </div>
                  )}
                </div>
              ) : (
                !error && <p className="text-sm text-zinc-500 dark:text-zinc-400">Loading settings...</p>
              )}
              {error && (
                <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                  Could not update settings: {error}
                </p>
              )}
              <div className="border-t border-zinc-100 dark:border-zinc-800" />
            </>
          )}

          {desktop && (
            <>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">Updates</p>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                    {appVersion ? `v${appVersion}, checks every 6h` : "Checks every 6h"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCheckForUpdates}
                  className="h-8 shrink-0 rounded-lg border border-zinc-200 px-3 text-xs font-medium text-zinc-800 transition-colors duration-150 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Check for updates
                </button>
              </div>
              <div className="border-t border-zinc-100 dark:border-zinc-800" />
            </>
          )}

          <div className="space-y-3">
            <div className="space-y-1">
              <label className="flex items-center gap-2.5 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                <input
                  type="checkbox"
                  checked={displaySettings?.auto_restart_desktop_on_switch ?? true}
                  disabled={saving || !displaySettings}
                  onChange={(event) => void changeAutoRestartDesktop(event.target.checked)}
                  className="h-4 w-4 rounded accent-zinc-900 disabled:opacity-50 dark:accent-zinc-100"
                />
                <span>Restart Codex desktop and IDE extensions on switch</span>
              </label>
              <p className="pl-6.5 text-xs text-zinc-500 dark:text-zinc-400">
                Restarts Codex desktop and the Codex extension host in VS Code and Cursor. Editor windows and terminals stay open.
              </p>
            </div>

            <div className="space-y-1">
              <label className="flex items-center gap-2.5 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                <input
                  type="checkbox"
                  checked={displaySettings?.auto_switch_on_limit ?? true}
                  disabled={saving || !displaySettings}
                  onChange={(event) => void changeAutoSwitchOnLimit(event.target.checked)}
                  className="h-4 w-4 rounded accent-zinc-900 disabled:opacity-50 dark:accent-zinc-100"
                />
                <span>Auto-switch on usage limit</span>
              </label>
              <p className="pl-6.5 text-xs text-zinc-500 dark:text-zinc-400">
                Picks the next account with quota (earliest reset first) and restarts Codex desktop.
              </p>
            </div>

            <div className="space-y-1">
              <label className="flex items-center gap-2.5 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                <input
                  type="checkbox"
                  checked={autoResumeSessions}
                  onChange={(event) => onAutoResumeSessionsChange(event.target.checked)}
                  className="h-4 w-4 rounded accent-zinc-900 dark:accent-zinc-100"
                />
                <span>Auto-resume interrupted chats</span>
              </label>
              <p className="pl-6.5 text-xs text-zinc-500 dark:text-zinc-400">
                Continues quota-stopped and interrupted active chats after a switch.
              </p>
            </div>
          </div>

          <div className="border-t border-zinc-100 dark:border-zinc-800" />

          <div className="space-y-3">
            <div className="space-y-1.5">
              <label
                htmlFor="codex-close-preference"
                className="block text-sm font-medium text-zinc-900 dark:text-zinc-100"
              >
                Close method
              </label>
              <select
                id="codex-close-preference"
                value={closePreference}
                onChange={(event) =>
                  onClosePreferenceChange(event.target.value as CodexClosePreference)
                }
                className={selectClassName}
              >
                <option value="ask">Ask every time</option>
                <option value="graceful">Graceful close</option>
                <option value="force">Force close</option>
              </select>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Force close stops immediately and may lose unsaved work.
              </p>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="desktop-reopen-preference"
                className="block text-sm font-medium text-zinc-900 dark:text-zinc-100"
              >
                After manual close
              </label>
              <select
                id="desktop-reopen-preference"
                value={reopenPreference}
                onChange={(event) =>
                  onReopenPreferenceChange(event.target.value as DesktopReopenPreference)
                }
                className={selectClassName}
              >
                <option value="ask">Ask every time</option>
                <option value="always">Reopen desktop app</option>
                <option value="never">Keep closed</option>
              </select>
            </div>
          </div>
        </div>

        <div className="flex justify-end border-t border-zinc-100 px-5 py-4 dark:border-zinc-800">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 rounded-lg bg-zinc-900 px-4 text-sm font-medium text-white transition-colors duration-150 hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
