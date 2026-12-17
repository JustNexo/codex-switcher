import { useState } from "react";
import { invokeBackend } from "../lib/platform";
import type { RecoveryState } from "../lib/sessionRecovery";

export function SessionRecoveryPanel({
  state,
  onDismiss,
}: {
  state: RecoveryState;
  onDismiss: () => void;
}) {
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const report = state.status === "complete" ? state.report : null;

  const openConversation = async (sessionId: string) => {
    setOpeningId(sessionId);
    setOpenError(null);
    try {
      await invokeBackend("open_codex_recovery_conversation", { sessionId });
    } catch (error) {
      setOpenError(`Could not open conversation ${sessionId}: ${String(error)}`);
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <section
      aria-label="Conversation recovery"
      className="mb-4 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900"
    >
      <div className="flex items-start justify-between gap-4">
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Conversation recovery
        </h2>
        {state.status !== "running" && (
          <button
            type="button"
            onClick={onDismiss}
            className="text-xs font-medium text-zinc-500 underline underline-offset-2 transition-colors duration-150 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
          >
            Dismiss
          </button>
        )}
      </div>
      <div role="status" aria-live="polite" className="mt-2 text-sm text-zinc-700 dark:text-zinc-200">
        {state.status === "running" && (
          <>
            <p className="tabular-nums">
              {state.progress.current_session_id
                ? `Checking ${state.progress.completed + 1} of ${state.progress.total} conversations...`
                : `${state.progress.completed} of ${state.progress.total} conversations checked...`}
            </p>
            <progress
              aria-label="Recovery progress"
              value={state.progress.completed}
              max={Math.max(1, state.progress.total)}
              className="mt-2 h-1.5 w-full accent-zinc-900 dark:accent-zinc-100"
            />
            <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
              Checks time out after two minutes. Queued messages may still start afterward.
            </p>
          </>
        )}
        {state.status === "error" && (
          <p className="text-red-600 dark:text-red-400">{state.message}</p>
        )}
        {report && (
          <>
            <p className="tabular-nums">
              {report.resumed.length + report.skipped.length + report.failed.length === 0
                ? "No conversations needed recovery."
                : `Resumed ${report.resumed.length} conversation${report.resumed.length === 1 ? "" : "s"}. ${report.skipped.length} skipped. ${report.failed.length} need attention.`}
            </p>
            {report.timed_out && (
              <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                Two-minute recovery limit reached. Open a conversation below to trigger its queued continuation.
              </p>
            )}
          </>
        )}
      </div>
      {!!report?.failed.length && (
        <ul className="mt-3 max-h-72 space-y-2 overflow-y-auto">
          {report.failed.map((failure) => (
            <li
              key={failure.session_id}
              className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-sm dark:border-zinc-800 dark:bg-zinc-950/50"
            >
              <p className="break-all font-mono text-xs text-zinc-700 dark:text-zinc-300">
                {failure.session_id}
              </p>
              <p className="mt-1 whitespace-pre-wrap break-words text-xs text-zinc-600 dark:text-zinc-400">
                {failure.reason}
              </p>
              <button
                type="button"
                onClick={() => void openConversation(failure.session_id)}
                disabled={openingId !== null}
                className="mt-2 h-8 rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-800 transition-colors duration-150 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                {openingId === failure.session_id ? "Opening..." : "Open conversation"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {openError && (
        <p role="alert" className="mt-3 break-words text-sm text-red-600 dark:text-red-400">
          {openError}
        </p>
      )}
    </section>
  );
}
