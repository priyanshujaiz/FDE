import { cn } from "@/lib/utils";
import type { LeadStatus } from "@/lib/client/types";

// Colour = meaning only. Pastel fill, darker text, hairline ring.
export const STATUS_META: Record<LeadStatus, { label: string; badge: string; dot: string }> = {
  AUTO_QUALIFIED: { label: "Auto-qualified", badge: "bg-emerald-50 text-emerald-800 ring-emerald-200", dot: "bg-emerald-500" },
  NEEDS_REVIEW: { label: "Needs review", badge: "bg-amber-50 text-amber-800 ring-amber-200", dot: "bg-amber-500" },
  APPROVED: { label: "Approved", badge: "bg-sky-50 text-sky-800 ring-sky-200", dot: "bg-sky-500" },
  REJECTED: { label: "Rejected", badge: "bg-rose-50 text-rose-700 ring-rose-200", dot: "bg-rose-400" },
  FAILED: { label: "Failed", badge: "bg-white text-red-700 ring-red-300", dot: "bg-red-600" },
  PROCESSING: { label: "Processing", badge: "bg-violet-50 text-violet-700 ring-violet-200", dot: "bg-violet-500 animate-pulse" },
};

export function StatusBadge({ status, className }: { status: LeadStatus; className?: string }) {
  const m = STATUS_META[status];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset",
        m.badge,
        className,
      )}
    >
      <span className={cn("size-1.5 rounded-full", m.dot)} />
      {m.label}
    </span>
  );
}

const INTENT_STYLE: Record<string, string> = {
  SALES: "bg-teal-50 text-teal-800 ring-teal-200",
  PARTNERSHIP: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  SUPPORT: "bg-zinc-100 text-zinc-700 ring-zinc-200",
  SPAM: "bg-rose-50 text-rose-700 ring-rose-200",
  UNKNOWN: "bg-zinc-50 text-zinc-500 ring-zinc-200",
};

/** Small neutral-ish tag for intent / urgency / source. */
export function Tag({ children, tone, className }: { children: React.ReactNode; tone?: string; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset",
        (tone && INTENT_STYLE[tone]) ?? "bg-zinc-50 text-zinc-600 ring-zinc-200",
        className,
      )}
    >
      {children}
    </span>
  );
}
