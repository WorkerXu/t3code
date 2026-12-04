const DRAFT_SCHEME = "t3-hindsight-draft://";
const PAGE_SCHEME = "t3-hindsight-page://";
const DRAFT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,79}$/u;
const INVALID_SEGMENT_RE = /[\u0000-\u001f\u007f\s/\\?#%]/u;
const MAX_SEGMENT_LEN = 128;
const INLINE_LINK_DEST_RE = /\]\(\s*<?([^\s>)]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)$/u;

export type HindsightPageDraftLink =
  | {
      readonly kind: "draft";
      readonly draftId: string;
    }
  | {
      readonly kind: "page";
      readonly bankId: string;
      readonly pageId: string;
    };

interface MarkdownAnchorPosition {
  readonly start?: { readonly offset?: number | undefined } | undefined;
  readonly end?: { readonly offset?: number | undefined } | undefined;
}

function decodeSafeSegment(raw: string): string | null {
  if (!raw || raw.includes("?") || raw.includes("#")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const trimmed = decoded.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_SEGMENT_LEN ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    INVALID_SEGMENT_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function parseHrefDestination(href: string): HindsightPageDraftLink | null {
  const trimmed = href.trim();
  if (trimmed.length === 0) return null;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith(DRAFT_SCHEME)) {
    const draftId = trimmed.slice(DRAFT_SCHEME.length);
    if (!DRAFT_ID_RE.test(draftId)) return null;
    return { kind: "draft", draftId };
  }

  if (lower.startsWith(PAGE_SCHEME)) {
    const rest = trimmed.slice(PAGE_SCHEME.length);
    if (rest.includes("?") || rest.includes("#")) return null;
    const parts = rest.split("/");
    if (parts.length !== 2) return null;
    const bankId = decodeSafeSegment(parts[0] ?? "");
    const pageId = decodeSafeSegment(parts[1] ?? "");
    if (!bankId || !pageId) return null;
    return { kind: "page", bankId, pageId };
  }

  return null;
}

export function parseHindsightPageDraftLink(
  href: string | undefined,
  position?: MarkdownAnchorPosition,
  markdownSource?: string,
): HindsightPageDraftLink | null {
  if (href) {
    const direct = parseHrefDestination(href);
    if (direct) return direct;
  }
  if (!markdownSource) return null;
  const start = position?.start?.offset;
  const end = position?.end?.offset;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    start < 0 ||
    end <= start ||
    end > markdownSource.length
  ) {
    return null;
  }
  const slice = markdownSource.slice(start, end).trim();
  if (slice.startsWith("<") && slice.endsWith(">")) {
    return parseHrefDestination(slice.slice(1, -1));
  }
  const inlineMatch = INLINE_LINK_DEST_RE.exec(slice);
  if (inlineMatch?.[1]) {
    return parseHrefDestination(inlineMatch[1]);
  }
  return parseHrefDestination(slice);
}
