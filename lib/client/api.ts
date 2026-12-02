"use client";

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: { error?: string; code?: string; field?: string; current_status?: string; retry_after?: number } & Record<string, unknown>,
  ) {
    super(body?.error ?? `Request failed (${status})`);
  }
}

/** fetch + JSON with typed errors. Non-2xx throws ApiError carrying the server's JSON body. */
export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<{ status: number; data: T }> {
  const { json, ...rest } = init ?? {};
  const res = await fetch(path, {
    ...rest,
    headers: { ...(json !== undefined ? { "content-type": "application/json" } : {}), ...rest.headers },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 202) throw new ApiError(res.status, data);
  return { status: res.status, data: data as T };
}
