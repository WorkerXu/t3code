const ARCHIFY_BRIDGE_MAX_PATH_CHARS = 512;
const ARCHIFY_BRIDGE_MAX_TITLE_CHARS = 240;
const ARCHIFY_BRIDGE_MAX_ID_CHARS = 160;
export const ARCHIFY_BRIDGE_MAX_EXPLANATION_CHARS = 4_000;
const ARCHIFY_BRIDGE_MAX_HREF_CHARS = 2_048;
export const ARCHIFY_BRIDGE_MAX_SOURCES = 20;
const ARCHIFY_BRIDGE_MAX_EDGES = 24;
const ARCHIFY_BRIDGE_MAX_EDGE_CHARS = 200;
const ARCHIFY_BRIDGE_MAX_FORMAT_CHARS = 32;
const ARCHIFY_BRIDGE_MAX_REASON_CHARS = 240;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:\//u;

export interface ArchifyBridgeSourceRef {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly label?: string;
}

export interface ArchifyReadyMessage {
  readonly type: "t3-archify:ready";
  readonly token: string;
  readonly kind: "diagram" | "explainer";
  readonly title: string;
  readonly nodeCount: number;
  readonly hasSourceEvidence: boolean;
  readonly repositoryLabel?: string;
}

export interface ArchifyOpenSourceMessage {
  readonly type: "t3-archify:open-source";
  readonly token: string;
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly nodeId?: string;
  readonly nodeLabel?: string;
  readonly href?: string;
}

export interface ArchifyAskNodeMessage {
  readonly type: "t3-archify:ask-node";
  readonly token: string;
  readonly nodeId: string;
  readonly nodeLabel: string;
  readonly explanation?: string;
  readonly sources: readonly ArchifyBridgeSourceRef[];
  readonly incoming: readonly string[];
  readonly outgoing: readonly string[];
  readonly diagramTitle: string;
}

export interface ArchifyOpenExternalMessage {
  readonly type: "t3-archify:open-external";
  readonly token: string;
  readonly href: string;
}

export interface ArchifyExportFallbackMessage {
  readonly type: "t3-archify:export-fallback";
  readonly token: string;
  readonly format: string;
  readonly reason: string;
}

export type ArchifyBridgeIncomingMessage =
  | ArchifyReadyMessage
  | ArchifyOpenSourceMessage
  | ArchifyAskNodeMessage
  | ArchifyOpenExternalMessage
  | ArchifyExportFallbackMessage;

export interface ArchifySetThemeMessage {
  readonly type: "t3-archify:set-theme";
  readonly token: string;
  readonly theme: "light" | "dark";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampString(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/\u0000/gu, "").trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, maxChars);
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function clampSingleLine(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/\u0000/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, maxChars);
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const intVal = Math.floor(value);
  return intVal >= 1 ? intVal : undefined;
}

function parseNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function isSafeArchifySourcePath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > ARCHIFY_BRIDGE_MAX_PATH_CHARS) return false;
  if (CONTROL_CHARS_RE.test(trimmed)) return false;
  const segments = trimmed.split(/[/\\]/u);
  for (const segment of segments) {
    if (segment === "..") return false;
  }
  return true;
}

export function parseSafeArchifyExternalUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > ARCHIFY_BRIDGE_MAX_HREF_CHARS) return null;
  if (CONTROL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseSourceRefList(raw: unknown): readonly ArchifyBridgeSourceRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ArchifyBridgeSourceRef[] = [];
  for (const item of raw) {
    if (out.length >= ARCHIFY_BRIDGE_MAX_SOURCES) break;
    if (!isPlainObject(item) || !isSafeArchifySourcePath(item.path)) continue;
    const path = item.path.trim();
    const line = parsePositiveInt(item.line);
    const rawEndLine = parsePositiveInt(item.endLine);
    const endLine =
      line !== undefined && rawEndLine !== undefined && rawEndLine >= line ? rawEndLine : undefined;
    const label = clampSingleLine(item.label, 120);
    out.push({
      path,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(label ? { label } : {}),
    });
  }
  return out;
}

function parseEdgeList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= ARCHIFY_BRIDGE_MAX_EDGES) break;
    const label = clampSingleLine(item, ARCHIFY_BRIDGE_MAX_EDGE_CHARS);
    if (label) out.push(label);
  }
  return out;
}

export function parseArchifyBridgeMessage(
  raw: unknown,
  expectedToken: string,
): ArchifyBridgeIncomingMessage | null {
  if (!expectedToken || !isPlainObject(raw)) return null;
  if (typeof raw.token !== "string" || raw.token !== expectedToken) return null;
  if (typeof raw.type !== "string") return null;

  switch (raw.type) {
    case "t3-archify:ready": {
      const kind = raw.kind === "diagram" || raw.kind === "explainer" ? raw.kind : null;
      if (!kind) return null;
      const title = clampSingleLine(raw.title, ARCHIFY_BRIDGE_MAX_TITLE_CHARS);
      const repositoryLabel = clampSingleLine(raw.repositoryLabel, ARCHIFY_BRIDGE_MAX_TITLE_CHARS);
      return {
        type: "t3-archify:ready",
        token: expectedToken,
        kind,
        title,
        nodeCount: parseNonNegativeInt(raw.nodeCount),
        hasSourceEvidence: raw.hasSourceEvidence === true,
        ...(repositoryLabel ? { repositoryLabel } : {}),
      };
    }

    case "t3-archify:open-source": {
      if (!isSafeArchifySourcePath(raw.path)) return null;
      const path = raw.path.trim();
      const line = parsePositiveInt(raw.line);
      const rawEndLine = parsePositiveInt(raw.endLine);
      const endLine =
        line !== undefined && rawEndLine !== undefined && rawEndLine >= line
          ? rawEndLine
          : undefined;
      const nodeId = clampSingleLine(raw.nodeId, ARCHIFY_BRIDGE_MAX_ID_CHARS);
      const nodeLabel = clampSingleLine(raw.nodeLabel, ARCHIFY_BRIDGE_MAX_TITLE_CHARS);
      const href = parseSafeArchifyExternalUrl(raw.href) ?? undefined;
      return {
        type: "t3-archify:open-source",
        token: expectedToken,
        path,
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(nodeLabel ? { nodeLabel } : {}),
        ...(href ? { href } : {}),
      };
    }

    case "t3-archify:ask-node": {
      const nodeId = clampSingleLine(raw.nodeId, ARCHIFY_BRIDGE_MAX_ID_CHARS);
      if (!nodeId) return null;
      const nodeLabel = clampSingleLine(raw.nodeLabel, ARCHIFY_BRIDGE_MAX_TITLE_CHARS) || nodeId;
      const explanation = clampString(raw.explanation, ARCHIFY_BRIDGE_MAX_EXPLANATION_CHARS);
      const diagramTitle = clampSingleLine(raw.diagramTitle, ARCHIFY_BRIDGE_MAX_TITLE_CHARS);
      return {
        type: "t3-archify:ask-node",
        token: expectedToken,
        nodeId,
        nodeLabel,
        ...(explanation ? { explanation } : {}),
        sources: parseSourceRefList(raw.sources),
        incoming: parseEdgeList(raw.incoming),
        outgoing: parseEdgeList(raw.outgoing),
        diagramTitle,
      };
    }

    case "t3-archify:open-external": {
      const href = parseSafeArchifyExternalUrl(raw.href);
      if (!href) return null;
      return {
        type: "t3-archify:open-external",
        token: expectedToken,
        href,
      };
    }

    case "t3-archify:export-fallback": {
      const format = clampSingleLine(raw.format, ARCHIFY_BRIDGE_MAX_FORMAT_CHARS);
      if (!format) return null;
      const reason = clampSingleLine(raw.reason, ARCHIFY_BRIDGE_MAX_REASON_CHARS);
      return {
        type: "t3-archify:export-fallback",
        token: expectedToken,
        format,
        reason,
      };
    }

    default:
      return null;
  }
}

export interface ArchifyBridgeRateLimiter {
  readonly allow: () => boolean;
  readonly reset: () => void;
}

export function createArchifyBridgeRateLimiter(options?: {
  readonly windowMs?: number;
  readonly maxEvents?: number;
  readonly now?: () => number;
}): ArchifyBridgeRateLimiter {
  const windowMs = Math.max(100, options?.windowMs ?? 2_000);
  const maxEvents = Math.max(1, options?.maxEvents ?? 20);
  const now = options?.now ?? (() => Date.now());
  const timestamps: number[] = [];

  return {
    allow() {
      const current = now();
      while (timestamps.length > 0 && current - timestamps[0]! >= windowMs) {
        timestamps.shift();
      }
      if (timestamps.length >= maxEvents) {
        return false;
      }
      timestamps.push(current);
      return true;
    },
    reset() {
      timestamps.length = 0;
    },
  };
}

function normalizeAbsolutePath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  const slashPath = trimmed.replace(/\\/gu, "/");
  const isPosixAbs = slashPath.startsWith("/");
  const isWinAbs = WINDOWS_DRIVE_ABS_RE.test(slashPath);
  if (!isPosixAbs && !isWinAbs) return null;

  const prefix = isWinAbs ? slashPath.slice(0, 2) : "";
  const rest = isWinAbs ? slashPath.slice(2) : slashPath;
  const rawSegments = rest.split("/");
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") return null;
    cleanSegments.push(segment);
  }
  if (isWinAbs) {
    return cleanSegments.length === 0 ? `${prefix}/` : `${prefix}/${cleanSegments.join("/")}`;
  }
  return cleanSegments.length === 0 ? "/" : `/${cleanSegments.join("/")}`;
}

function isWithinRoot(root: string, candidate: string): boolean {
  if (root === "/") {
    return candidate.startsWith("/");
  }
  if (WINDOWS_DRIVE_ABS_RE.test(root) && root.length === 3) {
    return candidate.toLowerCase().startsWith(root.toLowerCase());
  }
  return candidate === root || candidate.startsWith(`${root}/`);
}

function relativeFromRoot(root: string, candidate: string): string | null {
  if (!isWithinRoot(root, candidate) || candidate === root) {
    return null;
  }
  if (root === "/") {
    return candidate.slice(1) || null;
  }
  if (WINDOWS_DRIVE_ABS_RE.test(root) && root.length === 3) {
    return candidate.slice(3) || null;
  }
  return candidate.slice(root.length + 1) || null;
}

export function resolveArchifySourceOpenPath(input: {
  readonly sourcePath: string;
  readonly repoRoot?: string | null | undefined;
  readonly threadCwd?: string | null | undefined;
}): string | null {
  if (!isSafeArchifySourcePath(input.sourcePath)) {
    return null;
  }
  const normThreadCwd = normalizeAbsolutePath(input.threadCwd);
  if (!normThreadCwd) {
    return null;
  }
  const hasRepoRoot = typeof input.repoRoot === "string" && input.repoRoot.trim().length > 0;
  const normRepoRoot = hasRepoRoot ? normalizeAbsolutePath(input.repoRoot) : null;
  if (hasRepoRoot && !normRepoRoot) {
    return null;
  }

  const slashSource = input.sourcePath.trim().replace(/\\/gu, "/");
  const isAbsoluteSource = slashSource.startsWith("/") || WINDOWS_DRIVE_ABS_RE.test(slashSource);

  let targetAbs: string | null;
  if (isAbsoluteSource) {
    targetAbs = normalizeAbsolutePath(slashSource);
    if (!targetAbs) return null;
  } else {
    const cleanRelSegments = slashSource
      .split("/")
      .filter((segment) => segment.length > 0 && segment !== ".");
    if (cleanRelSegments.length === 0) return null;
    const baseRoot = normRepoRoot ?? normThreadCwd;
    const cleanRel = cleanRelSegments.join("/");
    targetAbs =
      baseRoot === "/" || (WINDOWS_DRIVE_ABS_RE.test(baseRoot) && baseRoot.length === 3)
        ? `${baseRoot}${cleanRel}`
        : `${baseRoot}/${cleanRel}`;
  }

  if (normRepoRoot && !isWithinRoot(normRepoRoot, targetAbs)) {
    return null;
  }

  return relativeFromRoot(normThreadCwd, targetAbs);
}
