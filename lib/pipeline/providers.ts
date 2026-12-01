import { config } from "../config";
import { GEMINI_RESPONSE_SCHEMA, LLM_JSON_SCHEMA } from "./schema";
import type { ChatMessage } from "./prompt";

export type ProviderName = "groq" | "gemini";

export type ProviderErrorKind =
  | "timeout"
  | "network"
  | "rate_limited" // 429
  | "server_error" // 5xx
  | "auth" // 401/403: bad or missing key
  | "bad_request" // other 4xx: our request is wrong (app bug)
  | "output_invalid" // provider rejected the model's own output against our schema
  | "empty"; // 200 but no content

export class ProviderError extends Error {
  constructor(
    public kind: ProviderErrorKind,
    message: string,
    public status?: number,
    /** Raw model output if the provider returned it with the error. */
    public output?: string,
  ) {
    super(message);
  }
  /** Provider-side failure: worth trying the other provider (D3). */
  get switchable(): boolean {
    return ["timeout", "network", "rate_limited", "server_error", "auth"].includes(this.kind);
  }
}

export type ProviderResult = { text: string; model: string };
export type ProviderFn = (messages: ChatMessage[], timeoutMs: number) => Promise<ProviderResult>;

function kindForStatus(status: number): ProviderErrorKind {
  if (status === 429) return "rate_limited";
  if (status === 408 || status >= 500) return status === 408 ? "timeout" : "server_error";
  if (status === 401 || status === 403) return "auth";
  return "bad_request";
}

async function post(url: string, headers: Record<string, string>, body: unknown, timeoutMs: number) {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    if (e.name === "TimeoutError" || e.name === "AbortError") {
      throw new ProviderError("timeout", `no response within ${timeoutMs}ms`);
    }
    throw new ProviderError("network", e.message);
  }
}

type ErrorBody = { error?: { message?: string; code?: string; failed_generation?: string }; _raw?: string };
type GroqBody = ErrorBody & { choices?: { message?: { content?: unknown } }[] };
type GeminiBody = ErrorBody & {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
};

// Non-JSON bodies (e.g. an HTML gateway error page) are kept as a short snippet.
async function readJson<T extends ErrorBody>(res: Response): Promise<T> {
  const text = await res.text().catch(() => "");
  try {
    return JSON.parse(text) as T;
  } catch {
    return { _raw: text.slice(0, 300) } as T;
  }
}

export const groq: ProviderFn = async (messages, timeoutMs) => {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new ProviderError("auth", "GROQ_API_KEY not set");
  const model = config.llm.groqModel;

  const res = await post(
    "https://api.groq.com/openai/v1/chat/completions",
    { authorization: `Bearer ${key}` },
    {
      model,
      messages,
      temperature: 0,
      reasoning_effort: "low",
      max_completion_tokens: 2048,
      response_format: {
        type: "json_schema",
        json_schema: { name: "lead_extraction", strict: true, schema: LLM_JSON_SCHEMA },
      },
    },
    timeoutMs,
  );
  const body = await readJson<GroqBody>(res);

  if (!res.ok) {
    const msg = body?.error?.message ?? body?._raw ?? res.statusText;
    // Strict mode: Groq returns 400 when the model's output breaks the schema.
    if (body?.error?.code === "json_validate_failed") {
      throw new ProviderError("output_invalid", msg, res.status, body?.error?.failed_generation);
    }
    throw new ProviderError(kindForStatus(res.status), msg, res.status);
  }
  const text = body?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new ProviderError("empty", "no content", res.status);
  return { text, model };
};

export const gemini: ProviderFn = async (messages, timeoutMs) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new ProviderError("auth", "GEMINI_API_KEY not set");
  const model = config.llm.geminiModel;

  const system = messages.find((m) => m.role === "system")?.content ?? "";
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));

  const res = await post(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    { "x-goog-api-key": key },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: GEMINI_RESPONSE_SCHEMA,
        thinkingConfig: { thinkingBudget: 0 },
      },
    },
    timeoutMs,
  );
  const body = await readJson<GeminiBody>(res);

  if (!res.ok) {
    const msg = body?.error?.message ?? body?._raw ?? res.statusText;
    // Gemini reports a bad key as 400 INVALID_ARGUMENT, not 401.
    const kind = /api key/i.test(msg) ? "auth" : kindForStatus(res.status);
    throw new ProviderError(kind, msg, res.status);
  }
  const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("");
  if (typeof text !== "string" || !text.trim()) {
    const reason = body?.candidates?.[0]?.finishReason ?? body?.promptFeedback?.blockReason ?? "no content";
    throw new ProviderError("empty", String(reason), res.status);
  }
  return { text, model };
};

export const defaultProviders: Record<ProviderName, ProviderFn> = { groq, gemini };
