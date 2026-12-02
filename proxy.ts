import { NextResponse, type NextRequest } from "next/server";

/**
 * G4: reject cross-site browser requests to state-changing dashboard APIs.
 *
 * No permissive CORS is ever sent, so other origins can't READ our responses,
 * but CORS alone doesn't stop a hostile page from SENDING a request (e.g. a
 * plain HTML form posting a multipart CSV, or a no-cors fetch). Browsers attach
 * Sec-Fetch-Site / Origin to those, so anything not same-origin is refused.
 *
 * Requests without these headers (curl, servers) are not browsers acting on a
 * visitor's behalf, and are allowed. POST /api/ingest is the server-to-server
 * webhook: it's exempt here and protected by its strict application/json
 * requirement (a cross-site form or no-cors fetch can't send that type).
 */
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

export function proxy(req: NextRequest) {
  if (SAFE.has(req.method) || req.nextUrl.pathname === "/api/ingest") return NextResponse.next();

  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  let crossOrigin = false;
  if (site && site !== "same-origin" && site !== "none") crossOrigin = true;
  if (origin && origin !== "null") {
    try {
      crossOrigin ||= new URL(origin).host !== host;
    } catch {
      crossOrigin = true;
    }
  } else if (origin === "null") {
    crossOrigin = true; // sandboxed / opaque origins
  }

  if (crossOrigin) {
    return NextResponse.json(
      { error: "Cross-site requests to this endpoint are not allowed", code: "cross_site_forbidden" },
      { status: 403 },
    );
  }
  return NextResponse.next();
}

export const config = { matcher: ["/api/:path*"] };
