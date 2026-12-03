"use client";

import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { usePathname, useSearchParams } from "next/navigation";
import { useCallback, useEffect } from "react";
import { api } from "./api";
import type { BatchSummary, BatchView, LeadDetail, LeadList, ListFilter } from "./types";

const FILTERS: ListFilter[] = ["all", "AUTO_QUALIFIED", "NEEDS_REVIEW", "APPROVED", "REJECTED", "FAILED"];

/** Dashboard state lives in the URL: /?status=&q=&page=&lead= (shareable, back-button friendly). */
export function useDashboardParams() {
  const sp = useSearchParams();
  const pathname = usePathname();
  const raw = sp.get("status") ?? "all";
  const filter = (FILTERS as string[]).includes(raw) ? (raw as ListFilter) : "all";
  const q = sp.get("q") ?? "";
  const page = Math.max(1, Number.parseInt(sp.get("page") ?? "1", 10) || 1);
  const lead = sp.get("lead");
  const batch = sp.get("batch");
  const webhook = sp.get("webhook") === "failed" ? ("failed" as const) : null;

  // Native history API instead of router.replace: Next keeps useSearchParams in
  // sync, but no server round trip (router.replace fetched the page's RSC payload
  // on every drawer open/close and filter change, which felt like 1-5 s).
  // Reads window.location so rapid successive updates never use a stale copy.
  const update = useCallback(
    (patch: Record<string, string | number | null>) => {
      const next = new URLSearchParams(window.location.search);
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === "" || (k === "status" && v === "all") || (k === "page" && v === 1)) next.delete(k);
        else next.set(k, String(v));
      }
      const qs = next.toString();
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname],
  );

  return { filter, q, page, lead, batch, webhook, update };
}

export const leadsKey = (filter: ListFilter, q: string, page: number, webhook: string | null) =>
  ["leads", { filter, q, page, webhook }] as const;

/** Query string for the current view; the table and the CSV export use the same one. */
export function viewParams(filter: ListFilter, q: string, webhook: string | null, page?: number) {
  const params = new URLSearchParams();
  if (page) params.set("page", String(page));
  if (filter !== "all") params.set("status", filter);
  if (q) params.set("q", q);
  if (webhook) params.set("webhook", webhook);
  return params;
}

/** Table data: refreshes every 10s, but only while the tab is visible (TanStack default). */
export function useLeads(filter: ListFilter, q: string, page: number, webhook: string | null) {
  return useQuery({
    queryKey: leadsKey(filter, q, page, webhook),
    queryFn: async () => (await api<LeadList>(`/api/leads?${viewParams(filter, q, webhook, page)}`)).data,
    placeholderData: keepPreviousData,
    refetchInterval: 10_000,
  });
}

/** One lead for the drawer. While it is PROCESSING, poll every 2s until it settles. */
export function useLead(id: string | null) {
  return useQuery({
    queryKey: ["lead", id],
    enabled: !!id,
    queryFn: async () => (await api<LeadDetail>(`/api/leads/${encodeURIComponent(id!)}`)).data,
    refetchInterval: (query) => (query.state.data?.status === "PROCESSING" ? 2_000 : false),
    retry: (count, err) => (err as { status?: number }).status !== 404 && count < 2,
  });
}

/** Batch progress for the drawer: polls every 1.5s while the batch is processing. */
export function useBatch(id: string | null) {
  return useQuery({
    queryKey: ["batch", id],
    enabled: !!id,
    queryFn: async () => (await api<BatchView>(`/api/batches/${encodeURIComponent(id!)}`)).data,
    refetchInterval: (q) => (q.state.data?.status === "processing" ? 1_500 : false),
    retry: (count, err) => (err as { status?: number }).status !== 404 && count < 2,
  });
}

/**
 * Second processing driver (P1): while a batch drawer is open and the batch is
 * processing, keep calling the tick endpoint (one request in flight at a time).
 * If the server's after() driver is alive this returns immediately; if it died,
 * this call takes over. Closing the tab simply stops this driver.
 */
export function useBatchTicker(id: string | null, processing: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!id || !processing) return;
    let stopped = false;
    (async () => {
      while (!stopped) {
        try {
          await api(`/api/batches/${encodeURIComponent(id)}/tick`, { method: "POST" });
          qc.invalidateQueries({ queryKey: ["batch", id] });
          qc.invalidateQueries({ queryKey: ["leads"] });
        } catch {
          /* transient network error: try again on the next loop */
        }
        await new Promise((r) => setTimeout(r, 3_000));
      }
    })();
    return () => {
      stopped = true;
    };
  }, [id, processing, qc]);
}

export function useBatches(enabled: boolean) {
  return useQuery({
    queryKey: ["batches"],
    enabled,
    queryFn: async () => (await api<{ batches: BatchSummary[] }>("/api/batches")).data.batches,
    refetchInterval: enabled ? 5_000 : false,
  });
}
