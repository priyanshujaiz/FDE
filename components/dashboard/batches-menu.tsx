"use client";

import { ChevronDown, Layers } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { timeAgo } from "@/lib/client/format";
import { useBatches } from "@/lib/client/hooks";
import { BatchStatusBadge } from "./batch-drawer";

/** Recent batches (P8): latest 10, visible to everyone (no accounts). */
export function BatchesMenu({ onOpen }: { onOpen: (batchId: string) => void }) {
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useBatches(open);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" aria-label="Recent batches">
          <Layers /> <span className="hidden sm:inline">Batches</span> <ChevronDown className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-1">
        <p className="px-2 pt-1.5 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">Recent batches</p>
        {isLoading && <p className="px-2 py-3 text-xs text-muted-foreground">Loading…</p>}
        {data?.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">No CSV uploads yet.</p>}
        <ul className="flex flex-col">
          {data?.map((b) => {
            const pct = b.total_rows ? Math.round((b.settled / b.total_rows) * 100) : 100;
            return (
              <li key={b.batch_id}>
                <button
                  onClick={() => (setOpen(false), onOpen(b.batch_id))}
                  className="flex w-full flex-col gap-1 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-medium">{b.filename}</span>
                    <BatchStatusBadge status={b.status} />
                  </span>
                  <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <Progress value={pct} className="h-1 flex-1" />
                    <span className="tabular-nums">{b.settled}/{b.total_rows}</span>
                    <span>· {timeAgo(b.created_at)}</span>
                  </span>
                  {(b.failed > 0 || b.invalid > 0) && (
                    <span className="text-[11px] text-red-700">
                      {[b.failed && `${b.failed} failed`, b.invalid && `${b.invalid} invalid`].filter(Boolean).join(" · ")}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
