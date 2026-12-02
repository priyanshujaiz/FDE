"use client";

import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { clockTime, fullDate } from "@/lib/client/format";
import type { LeadEvent } from "@/lib/client/types";
import { cn } from "@/lib/utils";

const LABEL: Record<string, string> = {
  received: "Received",
  dedup_hit: "Duplicate submission",
  llm_attempt: "LLM extraction",
  validation: "Schema validation",
  enrichment_dns: "DNS / MX check",
  enrichment_http: "Website check",
  routing: "Routing",
  pipeline: "Pipeline error",
  review: "Review",
  webhook: "Webhook",
};

const DOT: Record<LeadEvent["status"], string> = {
  ok: "bg-emerald-500",
  error: "bg-red-500",
  skipped: "bg-zinc-300",
};

/** One-line summary of an event's detail (all values rendered as plain text). */
function summary(e: LeadEvent): string {
  const d = (e.detail ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (v == null ? "" : String(v));
  switch (e.stage) {
    case "llm_attempt":
      return d.reason ? s(d.reason) : [s(d.provider), s(d.model), s(d.kind), s(d.outcome), d.http_status ? `HTTP ${s(d.http_status)}` : ""].filter(Boolean).join(" · ");
    case "validation":
      return d.failure_reason ? `fallback: ${s(d.failure_reason)}` : Array.isArray(d.corrections) && d.corrections.length ? `${d.corrections.length} correction(s)` : "valid";
    case "enrichment_dns":
    case "enrichment_http":
      return d.reason
        ? s(d.reason)
        : [s(d.domain), s(d.result), d.status_code ? `HTTP ${s(d.status_code)}` : "", d.cached ? "cached" : "", d.trigger ? "after edit" : ""].filter(Boolean).join(" · ");
    case "routing":
      return `${s(d.status)} (${s(d.rule)})`;
    case "dedup_hit":
      return [s(d.action), s(d.channel), d.reason ? s(d.reason) : ""].filter(Boolean).join(" · ");
    case "review":
      return [s(d.action), d.after ? `→ ${s(d.after)}` : "", Array.isArray(d.changed_fields) ? d.changed_fields.join(", ") : "", d.note ? `"${s(d.note)}"` : "", `by ${s(d.reviewer)}`].filter(Boolean).join(" · ");
    case "pipeline":
      return [s(d.step), s(d.error)].filter(Boolean).join(": ");
    case "received":
      return [s(d.source), s(d.channel)].filter(Boolean).join(" via ");
    default:
      return "";
  }
}

export function Timeline({ events }: { events: LeadEvent[] }) {
  return (
    <ol className="relative flex flex-col">
      {events.map((e, i) => (
        <TimelineItem key={e.id} e={e} last={i === events.length - 1} />
      ))}
    </ol>
  );
}

function TimelineItem({ e, last }: { e: LeadEvent; last: boolean }) {
  const [open, setOpen] = useState(false);
  const hasDetail = e.detail && Object.keys(e.detail).length > 0;
  return (
    <li className="relative pl-5">
      {!last && <span className="absolute top-3 left-[5px] h-full w-px bg-border" />}
      <span className={cn("absolute top-[7px] left-0.5 size-[7px] rounded-full ring-2 ring-background", DOT[e.status])} />
      <button
        type="button"
        disabled={!hasDetail}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="group flex w-full items-start gap-2 rounded px-1 py-1 text-left text-[13px] enabled:hover:bg-zinc-50"
      >
        <span className="w-16 shrink-0 font-mono text-[11px] leading-5 text-zinc-400 tabular-nums" title={fullDate(e.created_at)}>
          {clockTime(e.created_at)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="font-medium">{LABEL[e.stage] ?? e.stage}</span>
          {e.status !== "ok" && (
            <span className={cn("ml-1.5 text-xs", e.status === "error" ? "text-red-600" : "text-zinc-400")}>{e.status}</span>
          )}
          <span className="block truncate text-xs text-muted-foreground">{summary(e)}</span>
        </span>
        {e.duration_ms != null && <span className="shrink-0 text-xs text-zinc-400 tabular-nums">{e.duration_ms}ms</span>}
        {hasDetail && <ChevronRight className={cn("mt-0.5 size-3.5 shrink-0 text-zinc-400 transition-transform", open && "rotate-90")} />}
      </button>
      {open && hasDetail && (
        // React escapes text content: untrusted strings inside the JSON stay inert.
        <pre className="mt-1 mb-2 ml-1 max-h-72 overflow-auto rounded-md border bg-zinc-50 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-zinc-700">
          {JSON.stringify(e.detail, null, 2)}
        </pre>
      )}
    </li>
  );
}
