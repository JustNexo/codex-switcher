import { useEffect, useId, useRef, useState } from "react";
import type { AccountResetCredits } from "../types";
import { formatResetCreditDateTime, getAvailableResetCredits, getResetCreditsDisplayCount } from "../lib/resetCredits";

function getResetCreditsTone(resetCredits: AccountResetCredits | null): {
  container: string;
  badge: string;
  text: string;
} {
  const fallback = {
    container: "border-sky-200 bg-sky-50/70 dark:border-sky-800 dark:bg-sky-950/30",
    badge: "border-sky-200 bg-sky-100 text-sky-700 dark:border-sky-700 dark:bg-sky-900/50 dark:text-sky-300",
    text: "text-sky-700/80 dark:text-sky-300/80",
  };

  if (!resetCredits?.next_expires_at) return fallback;

  const expiry = new Date(resetCredits.next_expires_at);
  if (Number.isNaN(expiry.getTime())) return fallback;

  const remainingMs = expiry.getTime() - Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  if (remainingMs <= 3 * dayMs) {
    return {
      container: "border-red-200 bg-red-50/70 dark:border-red-800 dark:bg-red-950/30",
      badge: "border-red-200 bg-red-100 text-red-700 dark:border-red-700 dark:bg-red-900/50 dark:text-red-300",
      text: "text-red-700/80 dark:text-red-300/80",
    };
  }

  if (remainingMs <= 10 * dayMs) {
    return {
      container: "border-amber-200 bg-amber-50/70 dark:border-amber-800 dark:bg-amber-950/30",
      badge: "border-amber-200 bg-amber-100 text-amber-700 dark:border-amber-700 dark:bg-amber-900/50 dark:text-amber-300",
      text: "text-amber-700/80 dark:text-amber-300/80",
    };
  }

  return fallback;
}

function formatExpiryDetail(expiresAt: string | null): string {
  const expiry = formatResetCreditDateTime(expiresAt);
  if (expiry === "No expiry" || expiry === "Expiry unavailable") return expiry;
  return `Expires ${expiry}`;
}

export function ResetCreditsMenu({
  compact,
  resetCredits,
}: {
  compact: boolean;
  resetCredits: AccountResetCredits | null;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupId = useId();
  const availableCredits = getAvailableResetCredits(resetCredits);
  const count = getResetCreditsDisplayCount(resetCredits);
  const unknownDetails = Math.max(0, count - availableCredits.length);
  const countLabel = count === 1 ? "1 reset" : `${count} resets`;
  const nextExpiry = formatResetCreditDateTime(
    availableCredits[0]?.expires_at ?? resetCredits?.next_expires_at ?? null,
    { compact },
  );
  const nextExpiryLabel =
    nextExpiry === "No expiry"
      ? "expiry unknown"
      : nextExpiry === "Expiry unavailable"
        ? "expiry unavailable"
        : `closest ${nextExpiry}`;
  const tone = getResetCreditsTone(resetCredits);

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setIsOpen(false);
      buttonRef.current?.focus();
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  useEffect(() => {
    setIsOpen(false);
  }, [resetCredits]);

  if (count === 0) return null;

  return (
    <div ref={wrapperRef} className="relative min-w-0 max-w-full">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={isOpen}
        aria-controls={popupId}
        aria-haspopup="dialog"
        onClick={() => setIsOpen((open) => !open)}
        className={
          compact
            ? `flex min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs leading-none transition-colors duration-150 hover:brightness-95 focus:outline-none ${tone.container} ${tone.text}`
            : `flex max-w-full items-center gap-2 rounded-lg border px-2.5 py-1 text-xs transition-colors duration-150 hover:brightness-95 focus:outline-none ${tone.container}`
        }
        title={`${countLabel}, ${nextExpiryLabel}`}
      >
        <span
          className={
            compact
              ? "shrink-0 whitespace-nowrap font-semibold tabular-nums"
              : `whitespace-nowrap rounded-md border px-2 py-0.5 font-medium tabular-nums ${tone.badge}`
          }
        >
          {countLabel}
        </span>
        <span className={`truncate tabular-nums ${compact ? "" : tone.text}`}>
          {nextExpiryLabel}
        </span>
        <svg
          className={`h-3 w-3 shrink-0 transition-transform duration-150 ${isOpen ? "rotate-180" : ""}`}
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="m3 4.5 3 3 3-3"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.5"
          />
        </svg>
      </button>

      {isOpen && (
        <div
          id={popupId}
          role="dialog"
          aria-label="Reset credit expiry details"
          className="absolute right-0 top-full z-30 mt-2 w-80 max-w-[calc(100vw-3rem)] overflow-hidden rounded-xl border border-zinc-200 bg-white text-left shadow-lg dark:border-zinc-800 dark:bg-zinc-900"
        >
          <div className="flex items-center justify-between border-b border-zinc-100 px-3 py-2.5 dark:border-zinc-800">
            <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
              Available resets
            </span>
            <span className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
              {count}
            </span>
          </div>
          <div className="max-h-64 overflow-y-auto py-1">
            {availableCredits.map((credit, index) => (
              <div
                key={credit.id}
                className="flex items-start gap-2.5 px-3 py-2 text-xs"
              >
                <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-semibold tabular-nums ${tone.badge}`}>
                  {index + 1}
                </span>
                <div className="min-w-0">
                  <div className="truncate font-medium text-zinc-800 dark:text-zinc-200">
                    {credit.title?.trim() || `Reset ${index + 1}`}
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                    {formatExpiryDetail(credit.expires_at)}
                  </div>
                </div>
              </div>
            ))}
          </div>
          {unknownDetails > 0 && (
            <div className="px-3 py-2 text-xs text-zinc-500 dark:text-zinc-400">
              {unknownDetails} {unknownDetails === 1 ? "reset has" : "resets have"} no expiry details from OpenAI.
            </div>
          )}
          <div className="border-t border-zinc-100 px-3 py-2 text-xs text-zinc-400 dark:border-zinc-800 dark:text-zinc-500">
            Local time
          </div>
        </div>
      )}
    </div>
  );
}
