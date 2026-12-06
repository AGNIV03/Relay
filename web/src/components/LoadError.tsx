"use client";

/** Shown in place of a page's content when its data couldn't be fetched. */
export function LoadError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-8 text-center text-[var(--muted)]">
      Couldn&apos;t load {what}.{" "}
      <button onClick={onRetry} className="text-[var(--accent)] hover:underline">
        Try again
      </button>
    </div>
  );
}
