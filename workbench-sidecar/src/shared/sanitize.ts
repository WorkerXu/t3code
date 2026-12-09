import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

const SENSITIVE_FIELD =
  /(?:api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|passwd|authorization|cookie|private[-_]?key|magpie_web_key)/iu;
const PATH_PATTERN =
  /(?:\/(?:home|Users|root|opt|srv|tmp|var|run)\/[^\s"'`<>]+|[A-Za-z]:\\Users\\[^\s"'`<>]+)/gu;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const API_KEY_PATTERN = /\b(?:AIza|sk-|xox[baprs]-)[A-Za-z0-9._~+/=-]{8,}\b/gu;

export function maskSecret(value: string | null): string | null {
  if (!value) return null;
  return `••••${value.slice(-4)}`;
}

export function assertSecret(
  value: unknown,
  options: { readonly min?: number; readonly max?: number; readonly label?: string } = {},
): string {
  const min = options.min ?? 8;
  const max = options.max ?? 4_096;
  const label = options.label ?? "secret";
  if (typeof value !== "string") {
    throw new SidecarError("invalid_secret", `The ${label} is missing.`, 400);
  }
  const secret = value.trim();
  if (secret.length < min || secret.length > max || /\s/u.test(secret)) {
    throw new SidecarError(
      "invalid_secret",
      `The ${label} has an invalid length or contains whitespace.`,
      400,
    );
  }
  return secret;
}

export function assertModelName(value: unknown, fallback: string): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : fallback;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(raw)) {
    throw new SidecarError("invalid_model", "The Gemini model name is invalid.", 400);
  }
  return raw;
}

export function assertOpenAIModelName(value: unknown, fallback: string): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : fallback;
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/u.test(raw) ||
    raw.includes("..") ||
    raw.endsWith("/")
  ) {
    throw new SidecarError("invalid_model", "The OpenAI model name is invalid.", 400);
  }
  return raw;
}

export function redactSensitiveText(input: string, secrets: Iterable<string> = []): string {
  let output = input;
  for (const secret of [...secrets]
    .filter((value) => value.length >= 4)
    .sort((left, right) => right.length - left.length)) {
    output = output.split(secret).join("[redacted]");
  }
  return output
    .replace(
      /((?:api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|authorization|cookie|magpie_web_key)\s*[:=]\s*)[^\s,;"']+/giu,
      "$1[redacted]",
    )
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(API_KEY_PATTERN, "[redacted-key]")
    .replace(PATH_PATTERN, "[path]");
}

export function sanitizeForLog(
  value: unknown,
  options: {
    readonly secrets?: Iterable<string>;
    readonly depth?: number;
    readonly maxString?: number;
    readonly seen?: WeakSet<object>;
  } = {},
): unknown {
  const depth = options.depth ?? 0;
  const maxString = options.maxString ?? 4_000;
  const secrets = options.secrets ?? [];
  const seen = options.seen ?? new WeakSet<object>();
  if (depth > 10) return "[depth-limit]";
  if (typeof value === "string") {
    return redactSensitiveText(value.slice(0, maxString), secrets);
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      code:
        "code" in value && typeof value.code === "string"
          ? redactSensitiveText(value.code, secrets)
          : undefined,
      message: redactSensitiveText(value.message, secrets),
    };
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, 200)
      .map((item) => sanitizeForLog(item, { ...options, depth: depth + 1, seen }));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 200)) {
    if (SENSITIVE_FIELD.test(key)) {
      result[key] = "[redacted]";
      continue;
    }
    const sanitized = sanitizeForLog(item, { ...options, depth: depth + 1, seen });
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

export async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SidecarError("response_too_large", "The upstream response is too large.", 502);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new SidecarError("response_too_large", "The upstream response is too large.", 502);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new SidecarError("invalid_response", "The upstream response is not valid JSON.", 502);
  }
}

export function stableErrorCode(error: unknown, fallback = "network"): string {
  if (error instanceof SidecarError) return error.code;
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    return "timeout";
  }
  if (isRecord(error) && typeof error.code === "string") {
    if (["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH"].includes(error.code)) {
      return "network";
    }
  }
  return fallback;
}
