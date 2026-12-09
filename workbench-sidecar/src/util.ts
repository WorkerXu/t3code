import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { SidecarError } from "./errors.ts";

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(source: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = source[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

const MAX_BODY_BYTES = 64 * 1024;

export async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Readonly<Record<string, unknown>>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new SidecarError("body_too_large", "Request body is too large.", 413);
    }
    chunks.push(buffer);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SidecarError("invalid_json", "Request body must be JSON.", 400);
  }
  if (!isRecord(parsed)) {
    throw new SidecarError("invalid_json", "Request body must be a JSON object.", 400);
  }
  return parsed;
}

export function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("content-length", String(body.byteLength));
  response.setHeader("cache-control", "no-store");
  response.setHeader("x-content-type-options", "nosniff");
  response.end(body);
}

export function sendNoContent(response: ServerResponse, status = 204): void {
  response.statusCode = status;
  response.setHeader("cache-control", "no-store");
  response.end();
}

export function readCookieHeader(request: IncomingMessage): string | null {
  const value = request.headers.cookie;
  if (typeof value !== "string" || value.length === 0) return null;
  return value;
}

export interface BufferedResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Buffer;
}

/** Reads at most `limit` bytes; anything larger is refused instead of buffered. */
export async function readBoundedResponse(
  response: Response,
  limit: number,
  code = "response_too_large",
): Promise<Buffer> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new SidecarError(code, "Response is larger than the allowed limit.", 502);
  }
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new SidecarError(code, "Response is larger than the allowed limit.", 502);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export function jsonRequestHeaders(extra: Readonly<Record<string, string>> = {}) {
  return {
    accept: "application/json",
    "content-type": "application/json",
    ...extra,
  };
}

export function remoteAddressOf(socket: Socket): string | null {
  return socket.remoteAddress ?? null;
}
