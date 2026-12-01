import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import * as schema from "./schema";

// Neon HTTP driver: one stateless HTTPS request per query, no connection to
// keep alive, which fits serverless functions. Server-only: never import from
// client components (DATABASE_URL must not reach the browser bundle).
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

export const db = drizzle(neon(url), { schema });
