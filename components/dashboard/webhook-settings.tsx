"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2, Send, Settings, XCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/client/api";
import { fullDate, timeAgo } from "@/lib/client/format";
import type { WebhookSettingsView } from "@/lib/client/types";
import { cn } from "@/lib/utils";

const EVENTS = [
  { key: "lead.auto_qualified", label: "Lead auto-qualified" },
  { key: "lead.approved", label: "Lead approved by a reviewer" },
] as const;

const KIND_LABEL = { slack: "Slack message", discord: "Discord message", generic: "Generic JSON" } as const;

function guessKind(url: string): keyof typeof KIND_LABEL | null {
  try {
    const u = new URL(url);
    if (u.hostname === "hooks.slack.com") return "slack";
    if (/(discord|discordapp)\.com$/.test(u.hostname) && u.pathname.startsWith("/api/webhooks/")) return "discord";
    return "generic";
  } catch {
    return null;
  }
}

type TestResult = { ok: boolean; status_code: number | null; duration_ms: number; error?: string; response_snippet?: string; kind: string };

export function WebhookSettingsDialog() {
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: ["webhook-settings"],
    enabled: open,
    queryFn: async () => (await api<WebhookSettingsView>("/api/settings/webhook")).data,
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm">
          <Settings /> <span className="hidden sm:inline">Webhook</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Outbound webhook</DialogTitle>
          <DialogDescription>POST each auto-qualified or approved lead to a URL: webhook.site, Slack, Discord, or your own endpoint.</DialogDescription>
        </DialogHeader>
        {isLoading || !data ? (
          <div className="flex justify-center py-6"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
        ) : (
          // Keyed on the saved settings: the form re-initialises from them after each save.
          <SettingsForm key={`${data.url}|${data.events.join()}|${data.updated_at}`} data={data} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SettingsForm({ data }: { data: WebhookSettingsView }) {
  const qc = useQueryClient();
  const [url, setUrl] = useState(data.url ?? "");
  const [events, setEvents] = useState<string[]>(data.events);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);

  const save = useMutation({
    mutationFn: (body: { url: string | null; events: string[] }) => api<WebhookSettingsView>("/api/settings/webhook", { method: "PUT", json: body }),
    onSuccess: ({ data: d }) => {
      qc.setQueryData(["webhook-settings"], d);
      toast.success(d.url ? "Webhook saved" : "Webhook disabled", { description: d.url ? "Applies to leads qualified or approved from now on." : undefined });
      setError(null);
    },
    onError: (e) => setError(e instanceof ApiError ? (e.body.error ?? "Could not save") : "Network error"),
  });

  const sendTest = useMutation({
    mutationFn: () => api<TestResult>("/api/settings/webhook/test", { method: "POST", json: { url: url.trim() || undefined } }),
    onMutate: () => setTest(null),
    onSuccess: ({ data: r }) => setTest(r),
    onError: (e) => setError(e instanceof ApiError ? (e.body.error ?? "Test failed") : "Network error"),
  });

  const kind = url.trim() ? guessKind(url.trim()) : null;
  const dirty = (url.trim() || null) !== data.url || events.slice().sort().join() !== data.events.slice().sort().join();

  return (
    <>
          {/* min-w-0: DialogContent is a grid; without it long URLs/snippets widen the dialog. */}
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="wh-url" className="text-xs text-muted-foreground">Destination URL (https)</Label>
              <Input
                id="wh-url"
                value={url}
                onChange={(e) => (setUrl(e.target.value), setError(null), setTest(null))}
                placeholder="https://webhook.site/your-unique-id"
                className="h-8 font-mono text-[13px]"
                aria-invalid={!!error}
              />
              <p className="text-xs text-muted-foreground">
                {kind ? <>Format: <span className="font-medium text-foreground">{KIND_LABEL[kind]}</span>{kind !== "generic" && " with a readable lead summary"}</> : data.url ? null : "Webhooks are off until a URL is saved."}
              </p>
            </div>

            <fieldset className="flex flex-col gap-1.5">
              <legend className="mb-1 text-xs text-muted-foreground">Send when</legend>
              {EVENTS.map((e) => (
                <label key={e.key} className="flex items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="size-3.5 accent-teal-700"
                    checked={events.includes(e.key)}
                    onChange={(ev) => setEvents((cur) => (ev.target.checked ? [...cur, e.key] : cur.filter((k) => k !== e.key)))}
                  />
                  {e.label} <code className="font-mono text-[11px] text-muted-foreground">{e.key}</code>
                </label>
              ))}
            </fieldset>

            <div className="flex min-w-0 flex-col gap-2 rounded-md border bg-zinc-50/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">Send a sample <code className="font-mono">lead.test</code> payload (no lead is created)</span>
                <Button variant="outline" size="xs" disabled={!url.trim() || sendTest.isPending} onClick={() => sendTest.mutate()}>
                  {sendTest.isPending ? <Loader2 className="animate-spin" /> : <Send />} Send test event
                </Button>
              </div>
              {test && (
                <div className={cn("flex min-w-0 flex-col gap-1 text-xs", test.ok ? "text-emerald-800" : "text-red-700")}>
                  <span className="flex items-center gap-1.5 font-medium">
                    {test.ok ? <CheckCircle2 className="size-3.5" /> : <XCircle className="size-3.5" />}
                    {test.status_code ? `HTTP ${test.status_code}` : "No response"} in {test.duration_ms} ms{test.error ? `: ${test.error}` : ""}
                  </span>
                  {test.response_snippet && <code className="block truncate rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-zinc-600" title={test.response_snippet}>{test.response_snippet}</code>}
                </div>
              )}
            </div>

            {error && <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}

            <div className="flex min-w-0 gap-2 rounded-md border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                There is no login, so <strong>anyone with this dashboard can change where lead data is sent</strong>. Changes are logged and rate limited (5/hour), and only affect future deliveries, but that is not authorization.
                {data.updated_at && <> Last changed {timeAgo(data.updated_at)}.</>}
              </span>
            </div>

            {data.recent_changes.length > 0 && (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none">Change history ({data.recent_changes.length})</summary>
                <ul className="mt-1.5 flex flex-col gap-1">
                  {data.recent_changes.map((c, i) => (
                    <li key={i} className="truncate font-mono text-[11px]" title={`${c.from ?? "off"} → ${c.to ?? "off"}`}>
                      {fullDate(c.at)} · {c.to ? new URL(c.to).host : "disabled"} · ip#{c.ip_hash?.slice(0, 6)}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>

        <DialogFooter className="sm:justify-between">
          <Button variant="ghost" size="sm" disabled={!data.url || save.isPending} onClick={() => (setUrl(""), save.mutate({ url: null, events }))}>
            Disable
          </Button>
          <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate({ url: url.trim() || null, events })}>
            {save.isPending && <Loader2 className="animate-spin" />} Save
          </Button>
        </DialogFooter>
    </>
  );
}
