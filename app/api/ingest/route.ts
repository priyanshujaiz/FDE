import { handleIngest } from "@/lib/api/ingest-handler";

// Worst case ~35s (24s LLM budget + enrichment + DB); headroom, well under the 300s cap.
export const maxDuration = 120; // pipeline (~35s worst) + background webhook with retries (~50s)

/** Public webhook ingest (no auth, PS 3). Contract: see lib/api/ingest-handler.ts. */
export function POST(req: Request) {
  return handleIngest(req, "api", "ingest");
}
