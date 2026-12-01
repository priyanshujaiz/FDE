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

export type EventInput = {
  stage: EventStage;
  status: EventStatus;
  detail?: Record<string, unknown>;
  durationMs?: number;
};

/** Several events in one INSERT (one DB round trip). Never throws. */
export async function logEvents(leadId: string, events: EventInput[]): Promise<void> {
  if (events.length === 0) return;
  try {
    await db.insert(leadEvents).values(
      events.map((e) => ({
        leadId,
        stage: e.stage,
        status: e.status,
        detail: e.detail ?? null,
        durationMs: e.durationMs != null ? Math.round(e.durationMs) : null,
      })),
    );
  } catch (err) {
    console.error("[logEvents] failed", { leadId, stages: events.map((e) => e.stage), err });
  }
}
