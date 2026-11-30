import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

export const MENTION_EXPAND_TIMEOUT_MS = 6_000;
export const MENTION_MAX_ITEMS = 4;
export const MENTION_MAX_ITEM_ID_LENGTH = 512;
export const MENTION_MAX_ITEM_CHARS = 32_768;
export const MENTION_MAX_TURN_CHARS = 131_072;

export interface MentionInput {
  readonly sourceId: string;
  readonly itemId: string;
  readonly label?: string;
}

export interface MentionSearchItem {
  readonly itemId: string;
  readonly label: string;
  readonly description?: string;
}

export interface MentionSearchParams {
  readonly sourceId: string;
  readonly query: string;
  readonly limit: number;
  readonly requestId: string;
}

export interface MentionSearchResult {
  readonly items: readonly MentionSearchItem[];
}

export function encodeMentionItem(
  prefix: string,
  payload: Readonly<Record<string, unknown>>,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${prefix}:${encoded}`;
}

export function decodeMentionItem<T>(
  itemId: string,
  expectedPrefix: string,
  parse: (value: unknown) => T | null,
): T {
  if (
    typeof itemId !== "string" ||
    itemId.length === 0 ||
    itemId.length > MENTION_MAX_ITEM_ID_LENGTH ||
    !itemId.startsWith(`${expectedPrefix}:`)
  ) {
    throw new SidecarError("invalid_mention_item", "Invalid mention item id.", 400);
  }
  const encoded = itemId.slice(expectedPrefix.length + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new SidecarError("invalid_mention_item", "Malformed mention item encoding.", 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new SidecarError("invalid_mention_item", "Malformed mention item JSON.", 400);
  }
  const value = parse(parsed);
  if (value === null) {
    throw new SidecarError("invalid_mention_item", "Mention item payload is invalid.", 400);
  }
  return value;
}

export function truncateMentionText(text: string, maxChars: number, suffix: string): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, keep)}${suffix}`;
}

export async function withMentionDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs = MENTION_EXPAND_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new SidecarError("mention_expand_timeout", "引用展开超时，请重试。", 504));
  }, timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}
