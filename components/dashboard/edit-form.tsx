"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "@/lib/client/api";
import type { Extracted, LeadDetail } from "@/lib/client/types";
import { STATUS_META } from "./status";

type FormState = Record<"contact_name" | "email" | "company_name" | "company_domain" | "budget" | "summary" | "intent" | "urgency", string>;

const toForm = (e: Extracted): FormState => ({
  contact_name: e.contact_name ?? "",
  email: e.email ?? "",
  company_name: e.company_name ?? "",
  company_domain: e.company_domain ?? "",
  budget: e.budget ?? "",
  summary: e.summary ?? "",
  intent: e.intent,
  urgency: e.urgency,
});

export function EditForm({ lead, onDone }: { lead: LeadDetail; onDone: () => void }) {
  const qc = useQueryClient();
  const initial = toForm(lead.extracted!);
  const [form, setForm] = useState<FormState>(initial);
  const [error, setError] = useState<{ field?: string; message: string } | null>(null);
  const set = (k: keyof FormState) => (v: string) => {
    setForm((f) => ({ ...f, [k]: v }));
    setError(null);
  };

  const save = useMutation({
    mutationFn: () => {
      // Send only changed fields; empty text means "clear" (null) for optional fields.
      const patch: Record<string, string | null> = {};
      for (const k of Object.keys(form) as (keyof FormState)[]) {
        if (form[k] !== initial[k]) patch[k] = k === "summary" || k === "intent" || k === "urgency" ? form[k] : form[k].trim() || null;
      }
      return api<{ changed: string[]; re_enriched: boolean; recommendation?: { status: keyof typeof STATUS_META } }>(
        `/api/leads/${lead.lead_id}`,
        { method: "PATCH", json: patch },
      );
    },
    onSuccess: ({ data }) => {
      qc.invalidateQueries({ queryKey: ["lead", lead.lead_id] });
      qc.invalidateQueries({ queryKey: ["leads"] });
      if (data.changed.length === 0) toast.info("No changes to save");
      else
        toast.success(`Saved ${data.changed.length} field(s)${data.re_enriched ? ", evidence re-checked" : ""}`, {
          description: data.recommendation ? `Router now recommends: ${STATUS_META[data.recommendation.status].label}. Status stays Needs review until you decide.` : undefined,
        });
      onDone();
    },
    onError: (err) => {
      if (err instanceof ApiError) {
        if (err.status === 409) {
          qc.invalidateQueries({ queryKey: ["lead", lead.lead_id] });
          toast.warning(`Lead is now ${err.body.current_status}; edits were not saved.`);
          return onDone();
        }
        return setError({ field: err.body.field, message: err.body.error ?? "Invalid edit" });
      }
      toast.error("Network error, please try again.");
    },
  });

  const dirty = (Object.keys(form) as (keyof FormState)[]).some((k) => form[k] !== initial[k]);
  const text = (k: keyof FormState, label: string, placeholder = "") => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`edit-${k}`} className="text-xs text-muted-foreground">{label}</Label>
      <Input id={`edit-${k}`} value={form[k]} placeholder={placeholder} onChange={(e) => set(k)(e.target.value)} aria-invalid={error?.field === k} className="h-8 text-[13px]" />
    </div>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) save.mutate();
      }}
      className="flex flex-col gap-3 rounded-lg border bg-zinc-50/60 p-3"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {text("contact_name", "Contact name")}
        {text("email", "Email", "name@company.com")}
        {text("company_name", "Company")}
        {text("company_domain", "Company domain", "company.com")}
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-muted-foreground">Intent</Label>
          <Select value={form.intent} onValueChange={set("intent")}>
            <SelectTrigger className="h-8 w-full bg-background text-[13px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              {["SALES", "PARTNERSHIP", "SUPPORT", "SPAM", "UNKNOWN"].map((v) => <SelectItem key={v} value={v}>{v}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-muted-foreground">Urgency</Label>
          <Select value={form.urgency} onValueChange={set("urgency")}>
            <SelectTrigger className="h-8 w-full bg-background text-[13px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              {["HIGH", "MEDIUM", "LOW"].map((v) => <SelectItem key={v} value={v}>{v}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {text("budget", "Budget", "$10k")}
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="edit-summary" className="text-xs text-muted-foreground">Summary</Label>
        <Textarea id="edit-summary" value={form.summary} onChange={(e) => set("summary")(e.target.value)} aria-invalid={error?.field === "summary"} className="min-h-16 bg-background text-[13px]" />
      </div>
      {error && <p className="text-xs text-destructive">{error.message}</p>}
      <p className="text-[11px] text-muted-foreground">
        Changing the email or domain re-runs the live DNS and website checks. The router&apos;s new result is shown as a recommendation only.
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>Cancel</Button>
        <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
          {save.isPending && <Loader2 className="animate-spin" />} Save changes
        </Button>
      </div>
    </form>
  );
}
