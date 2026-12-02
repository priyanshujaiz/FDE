"use client";

import { Inbox, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDashboardParams } from "@/lib/client/hooks";
import { BatchDrawer } from "./batch-drawer";
import { IntakePanel } from "./intake-panel";
import { LeadDrawer } from "./lead-drawer";
import { LeadsView } from "./leads-view";

export function Dashboard() {
  const { lead, batch, update } = useDashboardParams();
  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
        <div className="flex size-7 items-center justify-center rounded-md bg-teal-700 text-white">
          <Inbox className="size-4" />
        </div>
        <div className="flex items-baseline gap-2">
          <h1 className="text-sm font-semibold">Lead Triage</h1>
          <span className="hidden text-xs text-muted-foreground sm:inline">Intake · enrichment · review</span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <code className="hidden rounded-md border bg-zinc-50 px-2 py-0.5 font-mono text-[11px] text-muted-foreground md:inline">
            POST /api/ingest
          </code>
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} className="rounded-lg">
                <Button variant="ghost" size="sm" disabled className="pointer-events-none">
                  <Settings /> Webhook settings
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>Coming in Phase 8</TooltipContent>
          </Tooltip>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <aside className="shrink-0 border-b bg-sidebar p-4 lg:w-[340px] lg:overflow-y-auto lg:border-r lg:border-b-0">
          <IntakePanel onOpenLead={(id) => update({ lead: id })} />
        </aside>
        <main className="flex min-h-[60dvh] min-w-0 flex-1 flex-col lg:min-h-0">
          <LeadsView />
        </main>
      </div>

      {/* One drawer at a time: a lead opened from a batch returns to the batch on close. */}
      <BatchDrawer id={lead ? null : batch} onClose={() => update({ batch: null })} onOpenLead={(id) => update({ lead: id })} />
      <LeadDrawer id={lead} onClose={() => update({ lead: null })} />
    </div>
  );
}
