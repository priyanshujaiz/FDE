"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Loader2, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "@/lib/client/api";
import type { IngestResponse, Source } from "@/lib/client/types";
import { STATUS_META } from "./status";

const MAX = 5_000;

// Real PS-style inputs. Outcomes are NOT hardcoded; they go through the live pipeline.
const PRESETS: { label: string; hint: string; source: Source; text: string }[] = [
  {
    label: "Northstar",
    hint: "Business email, live site",
    source: "email",
    text: "Hi, I'm Aarav from Northstar Robotics (northstar.ai). Need a custom workflow integration by next month, budget $12k. Reach me at aarav@northstar.ai",
  },
  {
    label: "FreightPulse",
    hint: "Parked domain, no MX",
    source: "email",
    text: "fwd: hi!! got your contact from a friend. we run a 40-person logistics startup called FreightPulse (freightpulse.com) and our ops team is drowning in manual whatsapp orders. can we hop on a call this week? need to fix this before Q1. - Neha, neha@freightpulse.com",
  },
  { label: "Spam", hint: "Promotional junk", source: "form", text: "BUY CHEAP FOLLOWERS NOW CLICK HERE!!!" },
];

const STEPS = ["Extracting fields with the LLM…", "Checking DNS and website…", "Routing…"];

export function IntakePanel({ onOpenLead }: { onOpenLead: (id: string) => void }) {
  const qc = useQueryClient();
  const [source, setSource] = useState<Source>("email");
  const [text, setText] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const submitRef = useRef<HTMLButtonElement>(null);

  const submit = useMutation({
    mutationFn: () => api<IngestResponse>("/api/leads", { method: "POST", json: { source, raw_text: text } }),
    onMutate: () => {
      setFieldError(null);
      setStep(0);
    },
    onSuccess: ({ status, data }) => {
      qc.invalidateQueries({ queryKey: ["leads"] });
      const label = STATUS_META[data.status]?.label ?? data.status;
      if (status === 202) {
        toast.info("This lead is already being processed", { description: "The drawer updates as soon as it finishes." });
      } else if (data.retried) {
        toast.success(`Previously failed lead re-processed → ${label}`);
      } else if (data.duplicate) {
        toast.info("Already submitted: showing the existing lead", { description: `Status: ${label}. No new LLM call was made.` });
      } else {
        toast.success(`Lead processed → ${label}`, { description: data.routing_reason });
        setText("");
      }
      onOpenLead(data.lead_id);
    },
    onError: (err) => {
      if (!(err instanceof ApiError)) return toast.error("Network error, please try again.");
      const b = err.body;
      if (err.status === 400 || err.status === 413 || err.status === 415) return setFieldError(b.error ?? "Invalid input");
      if (err.status === 429) return toast.warning("Too many submissions", { description: `Try again in ${b.retry_after ?? 60}s (10 per minute).` });
      if (err.status === 503 && typeof b.lead_id === "string") {
        toast.error("Processing failed; the lead was saved and can be retried.");
        qc.invalidateQueries({ queryKey: ["leads"] });
        return onOpenLead(b.lead_id);
      }
      toast.error(b.error ?? "Something went wrong");
    },
  });

  // Cycle the progress hint while the (synchronous, ~1-5s) pipeline runs.
  useEffect(() => {
    if (!submit.isPending) return;
    const t = setInterval(() => setStep((s) => Math.min(s + 1, STEPS.length - 1)), 1_300);
    return () => clearInterval(t);
  }, [submit.isPending]);

  const trimmed = text.trim();
  const tooLong = text.length > MAX;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (trimmed && !tooLong && !submit.isPending) submit.mutate();
      }}
    >
      <div>
        <h2 className="text-sm font-semibold">New lead</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">Paste an email, form entry, DM or call transcript.</p>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="source" className="text-xs text-muted-foreground">Source</Label>
        <Select value={source} onValueChange={(v) => setSource(v as Source)}>
          <SelectTrigger id="source" className="h-8 w-full bg-background">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="email">Email</SelectItem>
            <SelectItem value="form">Contact form</SelectItem>
            <SelectItem value="dm">Direct message</SelectItem>
            <SelectItem value="transcript">Call transcript</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="raw_text" className="text-xs text-muted-foreground">Message</Label>
        <Textarea
          id="raw_text"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setFieldError(null);
          }}
          placeholder="hey, we're a 20-person logistics team looking for help automating invoices… reach me at priya@acme.io"
          className="min-h-44 resize-y bg-background text-sm leading-relaxed"
          aria-invalid={!!fieldError || tooLong}
          aria-describedby="raw_text_help"
        />
        <div id="raw_text_help" className="flex justify-between gap-2 text-xs">
          <span className="text-destructive">{fieldError ?? (tooLong ? "Message is longer than 5,000 characters." : "")}</span>
          <span className={tooLong ? "text-destructive" : "text-muted-foreground tabular-nums"}>
            {text.length.toLocaleString()}/{MAX.toLocaleString()}
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Sparkles className="size-3" /> Try a sample
        </span>
        <div className="grid grid-cols-3 gap-1.5 lg:grid-cols-1 xl:grid-cols-3">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                setText(p.text);
                setSource(p.source);
                setFieldError(null);
                submitRef.current?.focus();
              }}
              className="flex flex-col items-start rounded-md border bg-background px-2 py-1.5 text-left transition-colors hover:border-zinc-300 hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <span className="text-xs font-medium">{p.label}</span>
              <span className="text-[11px] leading-tight text-muted-foreground">{p.hint}</span>
            </button>
          ))}
        </div>
      </div>

      <Button ref={submitRef} type="submit" disabled={!trimmed || tooLong || submit.isPending} className="h-9">
        {submit.isPending ? (
          <>
            <Loader2 className="animate-spin" /> {STEPS[step]}
          </>
        ) : (
          <>
            Process lead <ArrowRight />
          </>
        )}
      </Button>
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        Runs the real pipeline: LLM extraction, live DNS/MX and website checks, deterministic routing. Same text twice is detected as a duplicate.
      </p>
    </form>
  );
}
