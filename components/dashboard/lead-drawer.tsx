"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Check, CheckCircle2, Copy, ExternalLink, Globe, Loader2, Lock, Mail, Pencil, RotateCw, Webhook, X, XCircle,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "@/lib/client/api";
import { clockTime, fmtConfidence, fullDate, safeHttpUrl, shortId } from "@/lib/client/format";
import { useLead } from "@/lib/client/hooks";
import type { LeadDetail, LeadEvent } from "@/lib/client/types";
import { cn } from "@/lib/utils";
import { EditForm } from "./edit-form";
import { STATUS_META, StatusBadge, Tag } from "./status";
import { Timeline } from "./timeline";

export function LeadDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { data: lead, isLoading, isError, error } = useLead(id);
  return (
    <Sheet open={!!id} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[640px]" aria-describedby={undefined}>
        {isLoading && <DrawerSkeleton />}
        {isError && (
          <div className="p-6">
            <SheetTitle>Lead unavailable</SheetTitle>
            <p className="mt-2 text-sm text-muted-foreground">
              {(error as ApiError)?.status === 404 ? "This lead does not exist (it may have been deleted)." : "Could not load this lead."}
            </p>
          </div>
        )}
        {lead && <DrawerBody lead={lead} />}
      </SheetContent>
    </Sheet>
  );
}

function DrawerSkeleton() {
  return (
    <div className="flex flex-col gap-4 p-5">
      <SheetTitle className="sr-only">Loading lead</SheetTitle>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="border-b px-5 py-4 last:border-b-0">
      <div className="mb-2.5 flex items-center justify-between">
        <h3 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function ExternalLinkText({ url, children }: { url: string | null | undefined; children: React.ReactNode }) {
  const safe = safeHttpUrl(url);
  if (!safe) return <span>{children}</span>;
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-teal-700 hover:underline">
      {children} <ExternalLink className="size-3" />
    </a>
  );
}

const lastEvent = (events: LeadEvent[], stage: string) =>
  [...events].reverse().find((e) => e.stage === stage && e.status !== "skipped");

function DrawerBody({ lead }: { lead: LeadDetail }) {
  const [editing, setEditing] = useState(false);
  const x = lead.extracted;
  const edited = new Set(lead.edited_fields);
  const orig = lead.extracted_original;

  const field = (key: keyof NonNullable<typeof x>, label: string, render?: (v: unknown) => React.ReactNode) => {
    const v = x?.[key] as unknown;
    const isEdited = edited.has(key as string);
    return (
      <div className="min-w-0">
        <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {label}
          {isEdited && (
            <span className="rounded bg-teal-50 px-1 text-[10px] font-medium text-teal-700" title={`Original: ${String(orig?.[key] ?? "—")}`}>
              edited
            </span>
          )}
        </dt>
        <dd className="mt-0.5 truncate text-[13px]" title={v == null ? undefined : String(v)}>
          {v == null || v === "" ? <span className="text-zinc-400">—</span> : render ? render(v) : String(v)}
        </dd>
        {isEdited && orig && <dd className="truncate text-[11px] text-zinc-400 line-through">{String(orig[key] ?? "—")}</dd>}
      </div>
    );
  };

  const dnsEv = lastEvent(lead.events, "enrichment_dns");
  const webEv = lastEvent(lead.events, "enrichment_http");
  const mx = (dnsEv?.detail?.mx as string[] | undefined) ?? [];
  const hops = (webEv?.detail?.hops as { url: string; status?: number; error?: string }[] | undefined) ?? [];
  const en = lead.enrichment;
  const ed = lead.enrichment_detail;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SheetHeader className="gap-2 border-b px-5 pt-5 pb-4">
        <div className="flex items-center gap-2 pr-8">
          <StatusBadge status={lead.status} />
          <SheetTitle className="truncate text-base">
            {x?.contact_name ?? x?.company_name ?? "Unknown sender"}
            {x?.company_name && x?.contact_name && <span className="font-normal text-muted-foreground"> · {x.company_name}</span>}
          </SheetTitle>
        </div>
        <SheetDescription asChild>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <button
              className="inline-flex items-center gap-1 font-mono hover:text-foreground"
              onClick={() => navigator.clipboard?.writeText(lead.lead_id).then(() => toast.success("Lead ID copied"))}
              title={lead.lead_id}
            >
              {shortId(lead.lead_id)} <Copy className="size-3" />
            </button>
            <span>·</span>
            <span>{lead.source} via {lead.channel}</span>
            <span>·</span>
            <span>{fullDate(lead.created_at)}</span>
            <span>·</span>
            <span>stage: {lead.stage}{lead.failed_stage ? ` (${lead.failed_stage})` : ""}</span>
          </div>
        </SheetDescription>
        {lead.routing_reason && (
          <div className="rounded-md border bg-zinc-50 px-3 py-2 text-[13px]">
            <span className="mr-1.5 text-xs font-medium text-muted-foreground">Why</span>
            {lead.routing_reason}
          </div>
        )}
        {lead.recommendation && lead.status === "NEEDS_REVIEW" && (
          <div className="rounded-md border border-teal-200 bg-teal-50/60 px-3 py-2 text-[13px]">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-teal-800">After your edits the router recommends</span>
              <StatusBadge status={lead.recommendation.status} />
            </div>
            <p className="mt-1 text-xs text-teal-900/80">{lead.recommendation.reasons.join("; ")}</p>
            <p className="mt-1 text-[11px] text-teal-900/60">Advice only: the status stays Needs review until you approve or reject.</p>
          </div>
        )}
      </SheetHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <Section title="Raw input">
          {/* Untrusted text: rendered as text, never HTML. */}
          <p className="max-h-48 overflow-auto rounded-md border bg-zinc-50/60 p-3 text-[13px] leading-relaxed whitespace-pre-wrap break-words">
            {lead.raw_text}
          </p>
        </Section>

        <Section
          title="Extracted"
          action={
            lead.actions.edit && !editing && x ? (
              <Button variant="outline" size="xs" onClick={() => setEditing(true)}><Pencil /> Edit</Button>
            ) : null
          }
        >
          {lead.extraction_ok === false && (
            <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
              LLM extraction failed; fields below are the empty safe fallback. Retry, or fill them in by editing.
            </p>
          )}
          {editing && x ? (
            <EditForm lead={lead} onDone={() => setEditing(false)} />
          ) : x ? (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
              {field("contact_name", "Contact")}
              {field("email", "Email")}
              {field("budget", "Budget")}
              {field("company_name", "Company")}
              {field("company_domain", "Domain")}
              {field("intent", "Intent", (v) => <Tag tone={String(v)}>{String(v).toLowerCase()}</Tag>)}
              {field("urgency", "Urgency", (v) => <Tag>{String(v).toLowerCase()}</Tag>)}
              <div>
                <dt className="text-xs text-muted-foreground">Confidence</dt>
                <dd className="mt-0.5 text-[13px] tabular-nums">{fmtConfidence(x.confidence_score)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Missing</dt>
                <dd className="mt-0.5 text-[13px] text-muted-foreground">{x.missing_fields.length ? x.missing_fields.join(", ") : "none"}</dd>
              </div>
              <div className="col-span-full">
                <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  Summary {edited.has("summary") && <span className="rounded bg-teal-50 px-1 text-[10px] font-medium text-teal-700">edited</span>}
                </dt>
                <dd className="mt-0.5 text-[13px]">{x.summary}</dd>
              </div>
            </dl>
          ) : (
            <p className="text-[13px] text-muted-foreground">Not extracted yet.</p>
          )}
        </Section>

        <Section title="Evidence">
          {en ? (
            <div className="flex flex-col gap-3 text-[13px]">
              <div className="flex items-start gap-2.5">
                <Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">Email domain</span>
                    <span className="text-muted-foreground">{ed?.email_domain ?? "none"}</span>
                    {ed && ed.email_dns !== "NOT_CHECKED" && (
                      <Tag className={cn(ed.email_dns === "VALID" ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : ed.email_dns === "INVALID" ? "bg-rose-50 text-rose-700 ring-rose-200" : "bg-amber-50 text-amber-800 ring-amber-200")}>
                        DNS {ed.email_dns.toLowerCase()}{ed.dns_result && ed.dns_result !== "ok" ? `: ${ed.dns_result.replace("_", " ")}` : ""}
                      </Tag>
                    )}
                    {en.is_free_email && <Tag className="bg-amber-50 text-amber-800 ring-amber-200">free email</Tag>}
                  </div>
                  {mx.length > 0 && <p className="mt-0.5 truncate text-xs text-muted-foreground">MX: {mx.join(", ")}</p>}
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <Globe className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">Website</span>
                    <span className="text-muted-foreground">{ed?.website_domain ?? "none"}</span>
                    {ed?.website_outcome && (
                      <Tag className={en.website_live ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : "bg-rose-50 text-rose-700 ring-rose-200"}>
                        {en.website_live ? "live" : ed.website_outcome.replaceAll("_", " ")}
                        {en.website_status_code ? ` · ${en.website_status_code}` : ""}
                      </Tag>
                    )}
                  </div>
                  {en.website_title && <p className="mt-0.5 truncate text-xs text-muted-foreground">Title: {en.website_title}</p>}
                  {ed?.website_final_url && (
                    <p className="mt-0.5 truncate text-xs">
                      Final URL: <ExternalLinkText url={ed.website_final_url}>{ed.website_final_url}</ExternalLinkText>
                    </p>
                  )}
                  {hops.length > 1 && (
                    <ol className="mt-1 flex flex-col gap-0.5 font-mono text-[11px] text-zinc-500">
                      {hops.map((h, i) => (
                        <li key={i} className="truncate">{h.status ?? "ERR"} {h.url}{h.error ? ` (${h.error})` : ""}</li>
                      ))}
                    </ol>
                  )}
                </div>
              </div>
              {en.enrichment_errors.length > 0 && (
                <ul className="flex flex-col gap-0.5 rounded-md bg-zinc-50 px-3 py-2 text-xs text-muted-foreground">
                  {en.enrichment_errors.map((e, i) => <li key={i}>{e}</li>)}
                </ul>
              )}
            </div>
          ) : (
            <p className="text-[13px] text-muted-foreground">
              {lead.status === "PROCESSING" ? "Running…" : "Enrichment was skipped for this lead."}
            </p>
          )}
        </Section>

        {lead.routing_checks && (
          <Section title="Routing checks">
            <ul className="grid grid-cols-1 gap-1.5 text-[13px] sm:grid-cols-2">
              {[
                ["Extraction succeeded", lead.routing_checks.extraction_ok],
                ["Intent is sales / partnership", lead.routing_checks.intent_eligible],
                [`Confidence ≥ 0.75 (${fmtConfidence(lead.routing_checks.confidence)})`, lead.routing_checks.confidence_ok],
                ["Email present", lead.routing_checks.email_present],
                ["Business (non-free) email", lead.routing_checks.email_present && !lead.routing_checks.free_email],
                [
                  lead.routing_checks.identity_path === "website_fallback" ? "Identity: live site on email domain" : "Identity: MX on email domain",
                  lead.routing_checks.identity_ok,
                ],
              ].map(([label, ok]) => (
                <li key={label as string} className="flex items-center gap-2">
                  {ok ? <CheckCircle2 className="size-4 text-emerald-600" /> : <XCircle className="size-4 text-zinc-300" />}
                  <span className={ok ? "" : "text-muted-foreground"}>{label as string}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {lead.reviewed_at && (
          <Section title="Review">
            <p className="text-[13px]">
              {STATUS_META[lead.status].label} by <span className="text-muted-foreground">anonymous reviewer</span> on {fullDate(lead.reviewed_at)}
            </p>
            {lead.review_note && <p className="mt-1 rounded-md bg-zinc-50 px-3 py-2 text-[13px]">“{lead.review_note}”</p>}
          </Section>
        )}

        <Section title={`Audit trail · ${lead.events.length} events`}>
          <Timeline events={lead.events} />
        </Section>

        <Section title="Outbound webhook">
          <WebhookSection lead={lead} />
        </Section>
      </div>

      <Actions lead={lead} />
    </div>
  );
}

function Actions({ lead }: { lead: LeadDetail }) {
  const qc = useQueryClient();
  const [rejectOpen, setRejectOpen] = useState(false);
  const [note, setNote] = useState("");
  const a = lead.actions;

  const act = useMutation({
    mutationFn: ({ action, note }: { action: "approve" | "reject" | "retry"; note?: string }) =>
      api<{ status?: string; action?: string }>(`/api/leads/${lead.lead_id}/${action}`, {
        method: "POST",
        ...(action === "retry" ? {} : { json: note ? { note } : {} }),
      }),
    onSuccess: (_r, { action }) => {
      qc.invalidateQueries({ queryKey: ["lead", lead.lead_id] });
      qc.invalidateQueries({ queryKey: ["leads"] });
      setRejectOpen(false);
      setNote("");
      toast.success(action === "approve" ? "Lead approved" : action === "reject" ? "Lead rejected" : "Lead re-processed");
    },
    onError: (err) => {
      qc.invalidateQueries({ queryKey: ["lead", lead.lead_id] });
      qc.invalidateQueries({ queryKey: ["leads"] });
      if (err instanceof ApiError && err.status === 409) {
        setRejectOpen(false);
        return toast.warning(`Already handled: this lead is now ${err.body.current_status}.`);
      }
      if (err instanceof ApiError && err.status === 429) return toast.warning("Too many requests, try again in a minute.");
      toast.error(err instanceof ApiError ? (err.body.error ?? "Action failed") : "Network error");
    },
  });

  const busy = act.isPending ? act.variables?.action : null;
  const any = a.approve || a.reject || a.retry;

  return (
    <div className="flex items-center gap-2 border-t bg-background px-5 py-3">
      {any ? (
        <>
          {a.retry && (
            <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate({ action: "retry" })}>
              {busy === "retry" ? <Loader2 className="animate-spin" /> : <RotateCw />} Retry processing
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            {a.reject && (
              <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => setRejectOpen(true)} className="text-rose-700 hover:text-rose-800">
                <X /> Reject…
              </Button>
            )}
            {a.approve && (
              <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ action: "approve" })}>
                {busy === "approve" ? <Loader2 className="animate-spin" /> : <Check />} Approve
              </Button>
            )}
          </div>
        </>
      ) : (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Lock className="size-3.5" />
          {lead.status === "PROCESSING"
            ? "Processing… actions unlock when it finishes."
            : `${STATUS_META[lead.status].label} is final; no further actions.`}
        </p>
      )}

      <Dialog open={rejectOpen} onOpenChange={setRejectOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Reject this lead?</DialogTitle>
            <DialogDescription>Rejected leads are final. A reason is optional but helps the audit trail.</DialogDescription>
          </DialogHeader>
          <Textarea value={note} onChange={(e) => setNote(e.target.value.slice(0, 500))} placeholder="e.g. Not a fit: consumer request" className="min-h-20 text-[13px]" />
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setRejectOpen(false)}>Cancel</Button>
            <Button size="sm" variant="destructive" disabled={act.isPending} onClick={() => act.mutate({ action: "reject", note: note.trim() || undefined })}>
              {busy === "reject" && <Loader2 className="animate-spin" />} Reject lead
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const DELIVERY_STYLE: Record<string, { label: string; className: string }> = {
  succeeded: { label: "Delivered", className: "bg-emerald-50 text-emerald-800 ring-emerald-200" },
  pending: { label: "Sending…", className: "bg-violet-50 text-violet-700 ring-violet-200" },
  failed: { label: "Failed", className: "bg-white text-orange-700 ring-orange-300" },
  stalled: { label: "Stalled", className: "bg-white text-orange-700 ring-orange-300" },
  skipped: { label: "Skipped", className: "bg-zinc-50 text-zinc-600 ring-zinc-200" },
};

function WebhookSection({ lead }: { lead: LeadDetail }) {
  const qc = useQueryClient();
  const retry = useMutation({
    mutationFn: () => api<{ deliveries: { status: string; last_error: string | null }[] }>(`/api/leads/${lead.lead_id}/retry-webhook`, { method: "POST" }),
    onSuccess: ({ data }) => {
      const d = data.deliveries[0];
      if (d?.status === "succeeded") toast.success("Webhook delivered");
      else toast.error(`Webhook ${d?.status ?? "not sent"}`, { description: d?.last_error ?? undefined });
    },
    onError: (e) => toast.error(e instanceof ApiError ? (e.body.error ?? "Retry failed") : "Network error"),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["lead", lead.lead_id] });
      qc.invalidateQueries({ queryKey: ["leads"] });
    },
  });

  if (lead.webhook_deliveries.length === 0) {
    return (
      <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <Webhook className="size-4" /> Only auto-qualified or approved leads are sent.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {lead.webhook_deliveries.map((d) => {
        const st = DELIVERY_STYLE[d.status];
        return (
          <div key={d.delivery_id} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <code className="font-mono text-xs">{d.event}</code>
              <span className={cn("rounded-md px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset", st.className)}>{st.label}</span>
              <span className="text-xs text-muted-foreground">
                {d.attempts} attempt{d.attempts === 1 ? "" : "s"}
                {d.delivered_at ? ` · delivered ${fullDate(d.delivered_at)}` : ""}
              </span>
            </div>
            {d.status === "skipped" && d.last_error && <p className="text-xs text-muted-foreground">{d.last_error}. Configure a webhook, then retry.</p>}
            {d.status === "stalled" && <p className="text-xs text-orange-700">No progress for 2+ minutes (the background sender stopped). Retry to send now.</p>}
            {d.attempt_log.length > 0 && (
              <ol className="flex flex-col gap-1 rounded-md border bg-zinc-50/60 p-2 font-mono text-[11px] text-zinc-600">
                {d.attempt_log.map((a) => (
                  <li key={a.n} className="flex flex-col">
                    <span className={a.ok ? "text-emerald-700" : "text-orange-700"}>
                      #{a.n} {clockTime(a.at)} · {a.status_code ? `HTTP ${a.status_code}` : "no response"} · {a.duration_ms}ms{a.error && !a.ok ? ` · ${a.error}` : ""}
                    </span>
                    <span className="truncate text-zinc-400" title={a.url}>→ {a.url}</span>
                    {/* Response body from a third party: rendered as plain text. */}
                    {a.response_snippet && <span className="truncate text-zinc-500" title={a.response_snippet}>{a.response_snippet}</span>}
                  </li>
                ))}
              </ol>
            )}
          </div>
        );
      })}
      {lead.actions.retry_webhook && (
        <div>
          <Button variant="outline" size="xs" disabled={retry.isPending} onClick={() => retry.mutate()}>
            {retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCw />} Retry webhook
          </Button>
        </div>
      )}
    </div>
  );
}
