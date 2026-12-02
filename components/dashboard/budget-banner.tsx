"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Info } from "lucide-react";
import { api } from "@/lib/client/api";

type ProviderState = { available: boolean; daily_exhausted: boolean; resets_in_s: number } | null;
type Health = { llm?: { groq: ProviderState; gemini: ProviderState } };

const hours = (s: number) => (s >= 3600 ? `${Math.round(s / 3600)}h` : `${Math.max(1, Math.round(s / 60))} min`);

/**
 * G5: say plainly when the shared LLM daily budget is used up, instead of
 * leads silently landing in review. Per-minute pacing is transient and not shown.
 */
export function BudgetBanner() {
  const { data } = useQuery({
    queryKey: ["health"],
    queryFn: async () => (await api<Health>("/api/health")).data,
    refetchInterval: 60_000,
    retry: false,
  });
  const groq = data?.llm?.groq;
  const gemini = data?.llm?.gemini;
  if (!groq?.daily_exhausted) return null;

  if (gemini?.daily_exhausted) {
    return (
      <div role="status" className="flex items-start gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
        <span>
          <strong>LLM daily budget used up.</strong> New leads are saved and go to <strong>Needs review</strong> (&ldquo;LLM unavailable&rdquo;); CSV batches pause and resume when the budget resets (in ~{hours(Math.min(groq.resets_in_s, gemini.resets_in_s))}, 00:00 UTC). Failed leads can be retried afterwards.
        </span>
      </div>
    );
  }
  return (
    <div role="status" className="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
      <Info className="mt-0.5 size-3.5 shrink-0" />
      <span>
        Groq&apos;s daily quota is used up; extraction is running on the <strong>Gemini fallback</strong> until it resets (in ~{hours(groq.resets_in_s)}, 00:00 UTC).
      </span>
    </div>
  );
}
