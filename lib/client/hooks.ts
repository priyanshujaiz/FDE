"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";
import { api } from "./api";
import type { LeadDetail, LeadList, ListFilter } from "./types";

const FILTERS: ListFilter[] = ["all", "AUTO_QUALIFIED", "NEEDS_REVIEW", "APPROVED", "REJECTED", "FAILED"];

/** Dashboard state lives in the URL: /?status=&q=&page=&lead= (shareable, back-button friendly). */
export function useDashboardParams() {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const raw = sp.get("status") ?? "all";
  const filter = (FILTERS as string[]).includes(raw) ? (raw as ListFilter) : "all";
  const q = sp.get("q") ?? "";
  const page = Math.max(1, Number.parseInt(sp.get("page") ?? "1", 10) || 1);
  const lead = sp.get("lead");

  const update = useCallback(
    (patch: Record<string, string | number | null>) => {
      const next = new URLSearchParams(sp.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === "" || (k === "status" && v === "all") || (k === "page" && v === 1)) next.delete(k);
        else next.set(k, String(v));
      }
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [sp, router, pathname],
  );

  return { filter, q, page, lead, update };
}

export const leadsKey = (filter: ListFilter, q: string, page: number) => ["leads", { filter, q, page }] as const;

/** Table data: refreshes every 10s, but only while the tab is visible (TanStack default). */
export function useLeads(filter: ListFilter, q: string, page: number) {
  return useQuery({
    queryKey: leadsKey(filter, q, page),
    queryFn: async () => {
      const params = new URLSearchParams({ page: String(page) });
      if (filter !== "all") params.set("status", filter);
      if (q) params.set("q", q);
      return (await api<LeadList>(`/api/leads?${params}`)).data;
    },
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
