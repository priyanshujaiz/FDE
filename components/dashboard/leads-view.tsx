"use client";

import {
  AlertTriangle, Building2, ChevronLeft, ChevronRight, CircleDot, Clock, Download, Gauge, Inbox,
  MessageSquareText, RefreshCw, Search, Target, User, Webhook as WebhookIcon, X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { fmtConfidence, fullDate, timeAgo } from "@/lib/client/format";
import { useDashboardParams, useLeads, viewParams } from "@/lib/client/hooks";
import type { LeadRow, ListFilter } from "@/lib/client/types";
import { cn } from "@/lib/utils";
import { BatchesMenu } from "./batches-menu";
import { StatusBadge, Tag } from "./status";
import { UploadDialog } from "./upload-dialog";

const TABS: { key: ListFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "AUTO_QUALIFIED", label: "Auto-qualified" },
  { key: "NEEDS_REVIEW", label: "Needs review" },
  { key: "APPROVED", label: "Approved" },
  { key: "REJECTED", label: "Rejected" },
];

export function LeadsView() {
  const { filter, q, page, lead, webhook, update } = useDashboardParams();
  const { data, isLoading, isError, isFetching, refetch } = useLeads(filter, q, page, webhook);
  const [search, setSearch] = useState(q);

  // Debounce search into the URL (server-side search); new search -> page 1.
  useEffect(() => {
    if (search.trim() === q) return;
    const t = setTimeout(() => update({ q: search.trim(), page: 1 }), 300);
    return () => clearTimeout(t);
  }, [search, q, update]);

  const counts = data?.counts;

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
        <div role="tablist" aria-label="Filter leads" className="flex flex-wrap items-center gap-1">
          {TABS.map((t) => {
            const active = filter === t.key;
            const n = counts ? (t.key === "all" ? counts.all : counts[t.key]) : undefined;
            return (
              <button
                key={t.key}
                role="tab"
                aria-selected={active}
                onClick={() => update({ status: t.key, page: 1 })}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
                  active ? "bg-zinc-900 text-white" : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {t.label}
                {n !== undefined && (
                  <span className={cn("tabular-nums text-xs", active ? "text-zinc-300" : "text-zinc-400")}>{n}</span>
                )}
              </button>
            );
          })}
          {counts && counts.FAILED > 0 && (
            <button
              onClick={() => update({ status: filter === "FAILED" ? "all" : "FAILED", page: 1 })}
              aria-pressed={filter === "FAILED"}
              className={cn(
                "ml-1 inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium ring-1 ring-inset transition-colors",
                filter === "FAILED" ? "bg-red-600 text-white ring-red-600" : "bg-white text-red-700 ring-red-300 hover:bg-red-50",
              )}
            >
              <AlertTriangle className="size-3" /> Failed {counts.FAILED}
            </button>
          )}
          {counts && (counts.webhook_failed > 0 || webhook) && (
            <button
              onClick={() => update({ webhook: webhook ? null : "failed", page: 1 })}
              aria-pressed={!!webhook}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium ring-1 ring-inset transition-colors",
                webhook ? "bg-orange-600 text-white ring-orange-600" : "bg-white text-orange-700 ring-orange-300 hover:bg-orange-50",
              )}
            >
              <WebhookIcon className="size-3" /> Webhook failed {counts.webhook_failed}
            </button>
          )}
        </div>

        <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
          <div className="relative min-w-0 flex-1 sm:flex-none">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search leads…"
              aria-label="Search leads"
              className="h-7 w-full pr-7 pl-7 text-[13px] sm:w-56 md:w-64"
            />
            {search && (
              <button aria-label="Clear search" onClick={() => setSearch("")} className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground">
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <UploadDialog onUploaded={(id) => update({ batch: id, lead: null })} />
          <BatchesMenu onOpen={(id) => update({ batch: id, lead: null })} />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="outline" size="sm" asChild>
                {/* Same query string as the table: exports exactly this view (all pages). */}
                <a href={`/api/leads/export?${viewParams(filter, q, webhook)}`} download>
                  <Download /> <span className="hidden sm:inline">Export</span>
                </a>
              </Button>
            </TooltipTrigger>
            <TooltipContent>Download this view as CSV (all pages, up to 5,000 rows)</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Table */}
      <div className="relative min-h-0 flex-1 overflow-auto">
        <table className="w-full min-w-[920px] border-separate border-spacing-0 text-[13px]">
          <thead className="sticky top-0 z-10 bg-background">
            <tr className="text-left text-xs text-muted-foreground">
              {[
                [CircleDot, "Status", "w-36"],
                [User, "Contact", ""],
                [Building2, "Company", ""],
                [Target, "Intent", "w-28"],
                [Gauge, "Conf.", "w-16"],
                [Inbox, "Source", "w-28"],
                [MessageSquareText, "Routing reason", "w-[22%]"],
                [Clock, "Received", "w-28"],
              ].map(([Icon, label, w]) => {
                const I = Icon as typeof User;
                return (
                  <th key={label as string} className={cn("border-b border-r px-3 py-2 font-medium last:border-r-0", w as string)}>
                    <span className="inline-flex items-center gap-1.5"><I className="size-3.5" />{label as string}</span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {isLoading &&
              Array.from({ length: 8 }).map((_, i) => (
                <tr key={i}>
                  {Array.from({ length: 8 }).map((__, j) => (
                    <td key={j} className="border-b border-r px-3 py-2.5 last:border-r-0"><Skeleton className="h-4 w-full max-w-32" /></td>
                  ))}
                </tr>
              ))}
            {data?.rows.map((r) => (
              <Row key={r.id} r={r} selected={lead === r.id} onOpen={() => update({ lead: r.id })} />
            ))}
          </tbody>
        </table>

        {isError && (
          <div className="flex flex-col items-center gap-2 py-16 text-sm text-muted-foreground">
            Could not load leads.
            <Button variant="outline" size="sm" onClick={() => refetch()}><RefreshCw /> Retry</Button>
          </div>
        )}
        {data && data.rows.length === 0 && (
          <div className="flex flex-col items-center gap-1 py-16 text-center">
            <Inbox className="size-6 text-zinc-300" />
            <p className="text-sm font-medium">{q ? "No leads match your search" : "No leads here yet"}</p>
            <p className="text-xs text-muted-foreground">
              {q ? "Try a different term or clear the search." : "Submit one on the left, or POST to /api/ingest."}
            </p>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {data ? `${data.total.toLocaleString()} ${data.total === 1 ? "lead" : "leads"}` : " "}
          {isFetching && !isLoading && <span className="ml-2 text-zinc-400">refreshing…</span>}
        </span>
        {data && data.pages > 1 && (
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="icon-sm" aria-label="Previous page" disabled={page <= 1} onClick={() => update({ page: page - 1 })}>
              <ChevronLeft />
            </Button>
            <span className="tabular-nums">Page {page} of {data.pages}</span>
            <Button variant="ghost" size="icon-sm" aria-label="Next page" disabled={page >= data.pages} onClick={() => update({ page: page + 1 })}>
              <ChevronRight />
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({ r, selected, onOpen }: { r: LeadRow; selected: boolean; onOpen: () => void }) {
  const cell = "border-b border-r px-3 py-2 align-middle last:border-r-0";
  return (
    <tr
      tabIndex={0}
      aria-selected={selected}
      onClick={onOpen}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen())}
      className={cn(
        "cursor-pointer transition-colors outline-none hover:bg-zinc-50 focus-visible:bg-teal-50/60",
        selected && "bg-teal-50/70 hover:bg-teal-50/70",
      )}
    >
      <td className={cell}>
        <span className="inline-flex items-center gap-1.5">
          <StatusBadge status={r.status} />
          <WebhookDot status={r.webhook_status} />
        </span>
      </td>
      <td className={cn(cell, "max-w-0")}>
        <div className="truncate font-medium">{r.contact_name ?? <span className="font-normal text-zinc-400">Unknown</span>}</div>
        <div className="truncate text-xs text-muted-foreground">{r.email ?? "no email"}</div>
      </td>
      <td className={cn(cell, "max-w-0")}>
        <div className="truncate">{r.company_name ?? <span className="text-zinc-400">—</span>}</div>
        {r.company_domain && <div className="truncate text-xs text-teal-700">{r.company_domain}</div>}
      </td>
      <td className={cell}>{r.intent ? <Tag tone={r.intent}>{r.intent.toLowerCase()}</Tag> : "—"}</td>
      <td className={cn(cell, "tabular-nums text-muted-foreground")}>{fmtConfidence(r.confidence)}</td>
      <td className={cell}>
        <span className="text-muted-foreground">{r.source}</span>
        <span className="ml-1 text-xs text-zinc-400">· {r.channel}</span>
      </td>
      <td className={cn(cell, "max-w-0")}>
        <div className="truncate text-muted-foreground" title={r.routing_reason ?? undefined}>
          {r.edited && <span className="mr-1 rounded bg-teal-50 px-1 text-[11px] text-teal-700">edited</span>}
          {r.routing_reason ?? (r.status === "PROCESSING" ? "Processing…" : "—")}
        </div>
      </td>
      <td className={cn(cell, "whitespace-nowrap text-muted-foreground")} title={fullDate(r.created_at)}>
        {timeAgo(r.created_at)}
      </td>
    </tr>
  );
}

const WEBHOOK_DOT: Record<string, { className: string; label: string }> = {
  succeeded: { className: "text-emerald-600", label: "Webhook delivered" },
  pending: { className: "text-violet-500 animate-pulse", label: "Webhook sending" },
  failed: { className: "text-orange-600", label: "Webhook failed" },
  stalled: { className: "text-orange-600", label: "Webhook stalled" },
  skipped: { className: "text-zinc-300", label: "Webhook skipped (not configured)" },
};

function WebhookDot({ status }: { status: LeadRow["webhook_status"] }) {
  if (!status) return null;
  const m = WEBHOOK_DOT[status];
  return (
    <span title={m.label} aria-label={m.label} className={cn("inline-flex", m.className)}>
      <WebhookIcon className="size-3.5" />
    </span>
  );
}
