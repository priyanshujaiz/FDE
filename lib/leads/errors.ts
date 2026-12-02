/** Domain error for review actions; mapped to HTTP in lib/api/review-http.ts. No DB imports. */
export class ReviewError extends Error {
  constructor(
    public status: 400 | 404 | 409,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
