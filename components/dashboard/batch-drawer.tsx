"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CircleSlash, Clock3, Copy, Download, Hourglass, Loader2, PauseCircle, RotateCw, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError } from "@/lib/client/api";
import { fullDate } from "@/lib/client/format";
import { useBatch, useBatchTicker } from "@/lib/client/hooks";
import type { BatchRowView, BatchView, RowState } from "@/lib/client/types";
import { cn } from "@/lib/utils";
import { StatusBadge } from "./status";

const OPEN: RowState[] = ["pending", "processing", "retry_wait"];

const ROW_STATE: Record<RowState, { label: string; className: string }> = {
  pending: { label: "Queued", className: "text-zinc-500" },
  processing: { label: "Processing", className: "text-violet-700" },
  retry_wait: { label: "Retrying", className: "text-amber-700" },
  done: { label: "Done", className: "text-emerald-700" },
  duplicate: { label: "Duplicate", className: "text-sky-700" },
  duplicate_in_file: { label: "Duplicate in file", className: "text-sky-700" },
  invalid: { label: "Invalid", className: "text-rose-700" },
  failed: { label: "Failed", className: "text-red-700" },
};

const BATCH_STATUS = {
  processing: { label: "Processing", className: "bg-violet-50 text-violet-700 ring-violet-200" },
  completed: { label: "Completed", className: "bg-emerald-50 text-emerald-800 ring-emerald-200" },
  completed_with_errors: { label: "Completed with errors", className: "bg-amber-50 text-amber-800 ring-amber-200" },
} as const;

export function BatchStatusBadge({ status }: { status: BatchView["status"] }) {
  const m = BATCH_STATUS[status];
  return <span className={cn("rounded-md px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset", m.className)}>{m.label}</span>;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

export function BatchDrawer({ id, onClose, onOpenLead }: { id: string | null; onClose: () => void; onOpenLead: (leadId: string) => void }) {
  const { data: batch, isLoading, isError } = useBatch(id);
  useBatchTicker(id, batch?.status === "processing");
  return (
    <Sheet open={!!id} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[720px]" aria-describedby={undefined}>
        {isLoading && (
          <div className="flex flex-col gap-3 p-5">
            <SheetTitle className="sr-only">Loading batch</SheetTitle>
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        )}
        {isError && (
          <div className="p-6">
            <SheetTitle>Batch unavailable</SheetTitle>
            <p className="mt-2 text-sm text-muted-foreground">This batch does not exist or could not be loaded.</p>
          </div>
        )}
        {batch && <BatchBody batch={batch} onOpenLead={onOpenLead} />}
      </SheetContent>
    </Sheet>
  );
}

function BatchBody({ batch, onOpenLead }: { batch: BatchView; onOpenLead: (id: string) => void }) {
  const qc = useQueryClient();
  const s = batch.counts.states;
  const processing = batch.status === "processing";
  const now = useNow(processing);
  const total = batch.total_rows;
  const work = total - (s.invalid ?? 0) - (s.duplicate_in_file ?? 0);
  const open = OPEN.reduce((n, k) => n + (s[k] ?? 0), 0);
  const settled = work - open;
  const pct = work > 0 ? Math.round((settled / work) * 100) : 100;

  // ETA from observed throughput (persisted state only, no client counters).
  const elapsed = (now - new Date(batch.created_at).getTime()) / 1000;
  const eta = processing && settled >= 2 && open > 0 ? Math.round((open * elapsed) / settled) : null;
  const pausedFor = batch.paused_until ? Math.max(0, Math.round((new Date(batch.paused_until).getTime() - now) / 1000)) : 0;

  const retry = useMutation({
    mutationFn: () => api<{ requeued: number }>(`/api/batches/${batch.batch_id}/retry-failed`, { method: "POST" }),
    onSuccess: ({ data }) => {
      toast.success(`Re-queued ${data.requeued} failed row(s)`);
      qc.invalidateQueries({ queryKey: ["batch", batch.batch_id] });
      qc.invalidateQueries({ queryKey: ["batches"] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? (e.body.error ?? "Retry failed") : "Network error"),
  });

  const chip = (label: string, n: number | undefined, className: string) =>
    n ? (
      <span className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset", className)}>
        {label} <span className="tabular-nums">{n}</span>
      </span>
    ) : null;
  const r = batch.counts.results;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SheetHeader className="gap-3 border-b px-5 pt-5 pb-4">
        <div className="flex items-center gap-2 pr-8">
          <BatchStatusBadge status={batch.status} />
          <SheetTitle className="truncate text-base">{batch.filename}</SheetTitle>
        </div>
        <SheetDescription asChild>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <button className="inline-flex items-center gap-1 font-mono hover:text-foreground" onClick={() => navigator.clipboard?.writeText(batch.batch_id).then(() => toast.success("Batch ID copied"))}>
              {batch.batch_id.slice(0, 8)} <Copy className="size-3" />
            </button>
            <span>·</span>
            <span>{total} rows</span>
            <span>·</span>
            <span>uploaded {fullDate(batch.created_at)}</span>
            {batch.finished_at && (<><span>·</span><span>finished {fullDate(batch.finished_at)}</span></>)}
            <a
              href={`/api/batches/${batch.batch_id}/export`}
              download
              className="ml-auto inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium text-foreground hover:bg-accent"
            >
              <Download className="size-3" /> Download results
            </a>
          </div>
        </SheetDescription>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium tabular-nums">{settled} / {work} processed</span>
            <span className="text-muted-foreground tabular-nums">
              {processing ? (eta !== null ? `~${eta < 90 ? `${eta}s` : `${Math.round(eta / 60)} min`} left` : "estimating…") : `${pct}%`}
            </span>
          </div>
          <Progress value={pct} className="h-1.5" />
        </div>

        <div className="flex flex-wrap gap-1.5">
          {chip("Auto-qualified", r.AUTO_QUALIFIED, "bg-emerald-50 text-emerald-800 ring-emerald-200")}
          {chip("Needs review", r.NEEDS_REVIEW, "bg-amber-50 text-amber-800 ring-amber-200")}
          {chip("Approved", r.APPROVED, "bg-sky-50 text-sky-800 ring-sky-200")}
          {chip("Rejected", r.REJECTED, "bg-rose-50 text-rose-700 ring-rose-200")}
          {chip("Duplicate", (s.duplicate ?? 0) + (s.duplicate_in_file ?? 0), "bg-sky-50 text-sky-700 ring-sky-200")}
          {chip("Queued", s.pending, "bg-zinc-50 text-zinc-600 ring-zinc-200")}
          {chip("Processing", s.processing, "bg-violet-50 text-violet-700 ring-violet-200")}
          {chip("Retrying", s.retry_wait, "bg-amber-50 text-amber-800 ring-amber-200")}
          {chip("Invalid", s.invalid, "bg-white text-rose-700 ring-rose-300")}
          {chip("Failed", s.failed, "bg-white text-red-700 ring-red-300")}
        </div>

        {processing && pausedFor > 0 && (
          <p className="flex items-center gap-1.5 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <PauseCircle className="size-3.5" /> Pacing: the shared LLM budget is used up for this minute. Resumes in ~{pausedFor}s.
          </p>
        )}
        {processing && !batch.driver_active && open > 0 && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" /> Resuming processing from this tab…
          </p>
        )}
        {(s.failed ?? 0) > 0 && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50/60 px-3 py-2 text-xs text-red-800">
            <span>{s.failed} row(s) failed after 3 attempts. Their leads were kept in Needs review.</span>
            <Button size="xs" variant="outline" disabled={retry.isPending || processing} onClick={() => retry.mutate()}>
              {retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCw />} Retry failed rows
            </Button>
          </div>
        )}
      </SheetHeader>

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full min-w-[620px] border-separate border-spacing-0 text-[13px]">
          <thead className="sticky top-0 z-10 bg-background text-left text-xs text-muted-foreground">
            <tr>
              {["Row", "Ext. ID", "Message", "State", "Result"].map((h, i) => (
                <th key={h} className={cn("border-b border-r px-3 py-2 font-medium last:border-r-0", i === 0 && "w-12", i === 1 && "w-24", i === 3 && "w-44", i === 4 && "w-36")}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {batch.rows.map((row) => <BatchRowLine key={row.row_number} row={row} onOpenLead={onOpenLead} now={now} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function BatchRowLine({ row, onOpenLead, now }: { row: BatchRowView; onOpenLead: (id: string) => void; now: number }) {
  const meta = ROW_STATE[row.state];
  const cell = "border-b border-r px-3 py-2 align-top last:border-r-0";
  const retryIn = row.state === "retry_wait" && row.next_attempt_at ? Math.max(0, Math.round((new Date(row.next_attempt_at).getTime() - now) / 1000)) : null;
  const detail =
    row.state === "duplicate_in_file"
      ? `same text as row ${row.duplicate_of_row}`
      : row.state === "retry_wait"
        ? `attempt ${row.attempts}/3 failed${retryIn !== null ? `, retry in ${retryIn}s` : ""}: ${row.error ?? ""}`
        : row.state === "failed" || row.state === "invalid"
          ? row.error
          : row.state === "duplicate"
            ? "already in the system; no LLM call"
            : null;
  const Icon = row.state === "invalid" ? CircleSlash : row.state === "failed" ? XCircle : row.state === "retry_wait" ? Hourglass : row.state === "processing" ? Loader2 : row.state === "pending" ? Clock3 : null;

  return (
    <tr className="hover:bg-zinc-50/70">
      <td className={cn(cell, "tabular-nums text-muted-foreground")}>{row.row_number}</td>
      <td className={cn(cell, "max-w-0 truncate font-mono text-xs text-muted-foreground")} title={row.external_id ?? undefined}>{row.external_id ?? "—"}</td>
      <td className={cn(cell, "max-w-0")}>
        {/* Untrusted CSV content: plain text only. */}
        <div className="truncate" title={row.raw_text ?? undefined}>{row.raw_text ?? <span className="text-zinc-400">(empty)</span>}</div>
        {detail && <div className={cn("mt-0.5 text-xs", row.state === "failed" || row.state === "invalid" ? "text-red-700" : "text-muted-foreground")}>{detail}</div>}
      </td>
      <td className={cell}>
        <span className={cn("inline-flex items-center gap-1 text-xs font-medium", meta.className)}>
          {Icon && <Icon className={cn("size-3.5", row.state === "processing" && "animate-spin")} />} {meta.label}
        </span>
        {row.attempts > 1 && row.state !== "retry_wait" && <div className="text-[11px] text-zinc-400">{row.attempts} attempts</div>}
      </td>
      <td className={cell}>
        {row.lead_id ? (
          <button onClick={() => onOpenLead(row.lead_id!)} className="group inline-flex items-center gap-1" title="Open lead">
            {row.result_status ? <StatusBadge status={row.result_status} /> : <span className="text-xs text-teal-700">lead</span>}
            <ArrowUpRight className="size-3.5 text-zinc-400 group-hover:text-teal-700" />
          </button>
        ) : (
          <span className="text-zinc-400">—</span>
        )}
      </td>
    </tr>
  );
}
