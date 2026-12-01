import { db } from "./client";
import { leadEvents, type EventStage, type EventStatus } from "./schema";

/**
 * Append one step to a lead's audit trace.
 *
 * Never throws: a failed audit write must not fail the pipeline itself.
 * The error is logged to the server console instead.
 */
export async function logEvent(
  leadId: string,
  stage: EventStage,
  status: EventStatus,
  detail?: Record<string, unknown>,
  durationMs?: number,
): Promise<void> {
  try {
    await db.insert(leadEvents).values({
      leadId,
      stage,
      status,
      detail: detail ?? null,
      durationMs: durationMs != null ? Math.round(durationMs) : null,
    });
  } catch (err) {
    console.error("[logEvent] failed", { leadId, stage, status, err });
  }
}
