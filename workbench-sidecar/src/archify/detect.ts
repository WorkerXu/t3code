import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type {
  ArchifyBlueprintFormat,
  ArchifyBlueprintPairing,
  ArchifyHtmlDetection,
  ArchifyKind,
  ArchifySourceEvidenceRepository,
} from "./types.ts";
import { resolveWorkspacePath, type ThreadWorkspaceRoots } from "./workspaceRoots.ts";

export const MAX_ARCHIFY_HTML_BYTES = 15 * 1024 * 1024;
export const MAX_ARCHIFY_BLUEPRINT_BYTES = 2 * 1024 * 1024;
const MAX_DETECTION_CACHE_ENTRIES = 256;
const MAX_DIGEST_CHARS = 44_000;

const KNOWN_DIAGRAM_TYPES: ReadonlySet<string> = new Set([
  "architecture",
  "workflow",
  "sequence",
  "dataflow",
  "lifecycle",
  "erd",
  "tree",
  "class",
  "timeline",
  "waterfall",
  "explainer",
]);

class LruCache<K, V> {
  readonly #maxEntries: number;
  readonly #map = new Map<K, V>();

  constructor(maxEntries: number) {
    this.#maxEntries = Math.max(1, maxEntries);
  }

  get(key: K): V | undefined {
    const value = this.#map.get(key);
    if (value === undefined) return undefined;
    this.#map.delete(key);
    this.#map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.#map.has(key)) {
      this.#map.delete(key);
    }
    this.#map.set(key, value);
    if (this.#map.size > this.#maxEntries) {
      const oldest = this.#map.keys().next().value;
      if (oldest !== undefined) {
        this.#map.delete(oldest);
      }
    }
  }

  clear(): void {
    this.#map.clear();
  }

  get size(): number {
    return this.#map.size;
  }
}

const detectionCache = new LruCache<string, ArchifyHtmlDetection>(MAX_DETECTION_CACHE_ENTRIES);

export function clearArchifyDetectionCache(): void {
  detectionCache.clear();
}

export function getArchifyDetectionCacheSize(): number {
  return detectionCache.size;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&mdash;/gu, "—")
    .replace(/&ndash;/gu, "–")
    .replace(/&nbsp;/gu, " ")
    .replace(/&#(\d+);/gu, (_, digits: string) => {
      const code = Number(digits);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

function extractAttr(tag: string, attrName: string): string | null {
  const lowerTag = tag.toLowerCase();
  const target = `${attrName.toLowerCase()}=`;
  let pos = 0;
  while (pos < lowerTag.length) {
    const idx = lowerTag.indexOf(target, pos);
    if (idx === -1) return null;
    if (idx > 0 && !/[\s<]/u.test(lowerTag[idx - 1]!)) {
      pos = idx + target.length;
      continue;
    }
    const valStart = idx + target.length;
    const quote = tag[valStart];
    if (quote === '"' || quote === "'") {
      const valEnd = tag.indexOf(quote, valStart + 1);
      if (valEnd === -1) return null;
      return decodeHtmlEntities(tag.slice(valStart + 1, valEnd));
    }
    let valEnd = valStart;
    while (valEnd < tag.length && !/[\s>/]/u.test(tag[valEnd]!)) {
      valEnd += 1;
    }
    return decodeHtmlEntities(tag.slice(valStart, valEnd));
  }
  return null;
}

function hasMetaName(html: string, lower: string, metaName: string): boolean {
  const target = metaName.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf("<meta", pos);
    if (idx === -1) return false;
    const end = lower.indexOf(">", idx);
    if (end === -1) return false;
    const tag = html.slice(idx, end + 1);
    const nameAttr = extractAttr(tag, "name");
    if (nameAttr !== null && nameAttr.trim().toLowerCase() === target) {
      return true;
    }
    pos = end + 1;
  }
  return false;
}

function extractMetaContent(html: string, lower: string, metaName: string): string | null {
  const target = metaName.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf("<meta", pos);
    if (idx === -1) return null;
    const end = lower.indexOf(">", idx);
    if (end === -1) return null;
    const tag = html.slice(idx, end + 1);
    const nameAttr = extractAttr(tag, "name");
    if (nameAttr !== null && nameAttr.trim().toLowerCase() === target) {
      return extractAttr(tag, "content")?.trim() || null;
    }
    pos = end + 1;
  }
  return null;
}

export function extractScriptTextById(html: string, id: string): string | null {
  const lower = html.toLowerCase();
  const target = id.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf("<script", pos);
    if (idx === -1) return null;
    const openEnd = lower.indexOf(">", idx);
    if (openEnd === -1) return null;
    const closeIdx = lower.indexOf("</script>", openEnd + 1);
    if (closeIdx === -1) return null;
    const openTag = html.slice(idx, openEnd + 1);
    const idAttr = extractAttr(openTag, "id");
    if (idAttr !== null && idAttr.trim().toLowerCase() === target) {
      return html.slice(openEnd + 1, closeIdx);
    }
    pos = closeIdx + 9;
  }
  return null;
}

function extractFirstTagText(html: string, lower: string, tagName: string): string | null {
  const openToken = `<${tagName.toLowerCase()}`;
  const closeToken = `</${tagName.toLowerCase()}>`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(openToken, pos);
    if (idx === -1) return null;
    const nextChar = lower[idx + openToken.length];
    if (nextChar !== ">" && nextChar !== " " && nextChar !== "\t" && nextChar !== "\n" && nextChar !== "\r") {
      pos = idx + openToken.length;
      continue;
    }
    const openEnd = lower.indexOf(">", idx);
    if (openEnd === -1) return null;
    const closeIdx = lower.indexOf(closeToken, openEnd + 1);
    if (closeIdx === -1) return null;
    const text = stripHtmlTags(html.slice(openEnd + 1, closeIdx));
    if (text.length > 0) return text;
    pos = closeIdx + closeToken.length;
  }
  return null;
}

function extractTagTextById(
  html: string,
  lower: string,
  tagName: string,
  id: string,
): string | null {
  const openToken = `<${tagName.toLowerCase()}`;
  const closeToken = `</${tagName.toLowerCase()}>`;
  const targetId = id.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(openToken, pos);
    if (idx === -1) return null;
    const openEnd = lower.indexOf(">", idx);
    if (openEnd === -1) return null;
    const closeIdx = lower.indexOf(closeToken, openEnd + 1);
    if (closeIdx === -1) return null;
    const tag = html.slice(idx, openEnd + 1);
    if (extractAttr(tag, "id")?.trim().toLowerCase() === targetId) {
      const text = stripHtmlTags(html.slice(openEnd + 1, closeIdx));
      return text || null;
    }
    pos = closeIdx + closeToken.length;
  }
  return null;
}

function extractSubtitleText(html: string, lower: string): string | null {
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf("subtitle", pos);
    if (idx === -1) return null;
    const tagStart = lower.lastIndexOf("<", idx);
    const tagEnd = lower.indexOf(">", idx);
    if (tagStart === -1 || tagEnd === -1) {
      pos = idx + 8;
      continue;
    }
    const openTag = html.slice(tagStart, tagEnd + 1);
    if (openTag.startsWith("</") || openTag.startsWith("<style") || openTag.startsWith("<script")) {
      pos = tagEnd + 1;
      continue;
    }
    const cls = extractAttr(openTag, "class");
    if (cls && /\bsubtitle\b/iu.test(cls)) {
      const tagNameMatch = /^<([a-z0-9-]+)/iu.exec(openTag);
      const tagName = tagNameMatch?.[1]?.toLowerCase();
      if (tagName && tagName !== "meta" && tagName !== "link") {
        const closeIdx = lower.indexOf(`</${tagName}>`, tagEnd + 1);
        if (closeIdx !== -1 && closeIdx - tagEnd < 4_000) {
          const text = stripHtmlTags(html.slice(tagEnd + 1, closeIdx));
          if (text) return text;
        }
      }
    }
    pos = tagEnd + 1;
  }
  return null;
}

function extractOpeningTagByName(html: string, lower: string, tagName: string): string {
  const token = `<${tagName.toLowerCase()}`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(token, pos);
    if (idx === -1) return "";
    const nextChar = lower[idx + token.length];
    if (nextChar === ">" || nextChar === " " || nextChar === "\t" || nextChar === "\n" || nextChar === "\r") {
      const end = lower.indexOf(">", idx);
      return end === -1 ? "" : html.slice(idx, end + 1);
    }
    pos = idx + token.length;
  }
  return "";
}

function extractDiagramSvgSection(html: string, lower: string): string | null {
  const containerIdx = lower.indexOf("diagram-container");
  const searchStart = containerIdx !== -1 ? containerIdx : 0;
  const svgStart = lower.indexOf("<svg", searchStart);
  const actualStart = svgStart !== -1 ? svgStart : lower.indexOf("<svg");
  if (actualStart === -1) return null;
  const svgEnd = lower.indexOf("</svg>", actualStart);
  if (svgEnd === -1) return null;
  const rawSvg = html.slice(actualStart, svgEnd + 6);
  // Strip <style> blocks inside SVG so CSS rules referencing [data-node-id] are ignored.
  return rawSvg.replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "");
}

function parseSourceEvidence(html: string): {
  readonly verified: boolean;
  readonly repository: ArchifySourceEvidenceRepository | null;
  readonly nodes: Readonly<Record<string, readonly SourceEvidenceRef[]>>;
} {
  const raw = extractScriptTextById(html, "archify-source-evidence-data");
  if (!raw) return { verified: false, repository: null, nodes: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { verified: false, repository: null, nodes: {} };
  }
  if (!isRecord(parsed) || parsed.verified !== true) {
    return { verified: false, repository: null, nodes: {} };
  }

  let repository: ArchifySourceEvidenceRepository | null = null;
  if (isRecord(parsed.repository)) {
    const url = typeof parsed.repository.url === "string" ? parsed.repository.url.trim() : "";
    const revision =
      typeof parsed.repository.revision === "string" ? parsed.repository.revision.trim() : "";
    if (url || revision) {
      repository = {
        url,
        revision,
        ...(typeof parsed.repository.shortRevision === "string" &&
        parsed.repository.shortRevision.trim()
          ? { shortRevision: parsed.repository.shortRevision.trim() }
          : {}),
        ...(typeof parsed.repository.label === "string" && parsed.repository.label.trim()
          ? { label: parsed.repository.label.trim() }
          : {}),
        ...(typeof parsed.repository.href === "string" && parsed.repository.href.trim()
          ? { href: parsed.repository.href.trim() }
          : {}),
      };
    }
  }

  const nodes: Record<string, SourceEvidenceRef[]> = {};
  if (isRecord(parsed.nodes)) {
    for (const [nodeId, rawList] of Object.entries(parsed.nodes)) {
      if (!Array.isArray(rawList)) continue;
      const refs: SourceEvidenceRef[] = [];
      for (const item of rawList) {
        if (!isRecord(item) || typeof item.path !== "string" || !item.path.trim()) continue;
        refs.push({
          path: item.path.trim(),
          ...(typeof item.line === "number" && Number.isFinite(item.line)
            ? { line: Math.trunc(item.line) }
            : {}),
          ...(typeof item.endLine === "number" && Number.isFinite(item.endLine)
            ? { endLine: Math.trunc(item.endLine) }
            : {}),
          ...(typeof item.label === "string" && item.label.trim()
            ? { label: item.label.trim() }
            : {}),
        });
      }
      if (refs.length > 0) {
        nodes[nodeId] = refs;
      }
    }
  }

  return { verified: true, repository, nodes };
}

interface SourceEvidenceRef {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly label?: string;
}

function normalizeDiagramType(raw: string | null | undefined): string {
  if (!raw) return "unknown";
  const normalized = raw.trim().toLowerCase();
  if (KNOWN_DIAGRAM_TYPES.has(normalized)) return normalized;
  return normalized || "unknown";
}

function inferDiagramTypeFromHtml(html: string, lower: string, kind: ArchifyKind): string {
  if (kind === "explainer") return "explainer";
  const metaType = extractMetaContent(html, lower, "archify-diagram-type");
  if (metaType) return normalizeDiagramType(metaType);

  const htmlTag = extractOpeningTagByName(html, lower, "html");
  const htmlDiagramType = extractAttr(htmlTag, "data-diagram-type");
  if (htmlDiagramType) return normalizeDiagramType(htmlDiagramType);

  const svgSection = extractDiagramSvgSection(html, lower);
  if (svgSection) {
    const svgOpenEnd = svgSection.indexOf(">");
    const svgOpenTag = svgOpenEnd !== -1 ? svgSection.slice(0, svgOpenEnd + 1) : "";
    const svgDiagramType = extractAttr(svgOpenTag, "data-diagram-type");
    if (svgDiagramType) return normalizeDiagramType(svgDiagramType);
    if (svgOpenTag.toLowerCase().includes("data-tree-ui")) return "tree";
    const lowerSvg = svgSection.toLowerCase();
    if (lowerSvg.includes('data-node-context="architecture component"')) return "architecture";
    if (lowerSvg.includes('data-node-context="workflow step"')) return "workflow";
    if (lowerSvg.includes('data-node-context="sequence participant"')) return "sequence";
    if (lowerSvg.includes('data-node-context="lifecycle state"')) return "lifecycle";
    if (lowerSvg.includes('data-node-context="erd entity"')) return "erd";
  }

  return "unknown";
}

export function detectArchifyHtmlContent(html: string): ArchifyHtmlDetection {
  if (typeof html !== "string" || html.length === 0) {
    return { isArchify: false };
  }
  const lower = html.toLowerCase();
  const htmlTag = extractOpeningTagByName(html, lower, "html");
  const artifactAttr = extractAttr(htmlTag, "data-archify-artifact")?.trim().toLowerCase();

  const explainerPreparedRaw = extractScriptTextById(html, "archify-explainer-prepared");
  const isExplainer =
    (artifactAttr === "explainer" ||
      lower.includes('data-archify-artifact="explainer"') ||
      lower.includes("data-archify-artifact='explainer'")) &&
    explainerPreparedRaw !== null;

  const evidence = parseSourceEvidence(html);
  const hasReaderContract = hasMetaName(html, lower, "archify-reader-contract");
  const hasEvidenceScript = extractScriptTextById(html, "archify-source-evidence-data") !== null;

  if (isExplainer) {
    let title = "";
    let diagramType = "explainer";
    try {
      const prepared: unknown = JSON.parse(explainerPreparedRaw);
      if (isRecord(prepared) && isRecord(prepared.document)) {
        const doc = prepared.document;
        if (typeof doc.diagram_type === "string" && doc.diagram_type.trim()) {
          diagramType = normalizeDiagramType(doc.diagram_type);
        }
        if (isRecord(doc.meta) && typeof doc.meta.title === "string" && doc.meta.title.trim()) {
          title = doc.meta.title.trim();
        }
      }
    } catch {
      // Fall back to DOM title extraction below.
    }
    if (!title) {
      title =
        extractFirstTagText(html, lower, "h1") ??
        extractFirstTagText(html, lower, "title")?.replace(/\s*·\s*Archify$/iu, "").trim() ??
        "Archify Explainer";
    }
    return {
      isArchify: true,
      kind: "explainer",
      title,
      diagramType,
      hasSourceEvidence: evidence.verified,
      evidenceRepository: evidence.repository,
    };
  }

  if (hasReaderContract || hasEvidenceScript) {
    const title =
      extractFirstTagText(html, lower, "h1") ??
      extractTagTextById(html, lower, "title", "archify-diagram-title") ??
      extractFirstTagText(html, lower, "title")?.replace(/\s+Diagram$/iu, "").trim() ??
      "Archify Diagram";
    const diagramType = inferDiagramTypeFromHtml(html, lower, "diagram");
    return {
      isArchify: true,
      kind: "diagram",
      title,
      diagramType,
      hasSourceEvidence: evidence.verified,
      evidenceRepository: evidence.repository,
    };
  }

  return { isArchify: false };
}

export async function inspectArchifyHtmlFile(
  realPath: string,
  options: {
    readonly sizeBytes?: number;
    readonly mtimeMs?: number;
    readonly maxBytes?: number;
  } = {},
): Promise<{
  readonly detection: ArchifyHtmlDetection;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}> {
  const maxBytes = options.maxBytes ?? MAX_ARCHIFY_HTML_BYTES;
  let sizeBytes = options.sizeBytes;
  let mtimeMs = options.mtimeMs;
  if (sizeBytes === undefined || mtimeMs === undefined) {
    const stat = await fs.stat(realPath);
    sizeBytes = stat.size;
    mtimeMs = stat.mtimeMs;
  }
  if (sizeBytes > maxBytes) {
    throw new SidecarError(
      "payload_too_large",
      `Archify HTML 文件超过 ${String(Math.round(maxBytes / (1024 * 1024)))} MB 上限。`,
      413,
    );
  }

  const cacheKey = `${realPath}\0${String(sizeBytes)}\0${String(mtimeMs)}`;
  const cached = detectionCache.get(cacheKey);
  if (cached !== undefined) {
    return { detection: cached, sizeBytes, mtimeMs };
  }

  const html = await fs.readFile(realPath, "utf8");
  const detection = detectArchifyHtmlContent(html);
  detectionCache.set(cacheKey, detection);
  return { detection, sizeBytes, mtimeMs };
}

export function isValidArchifyBlueprintJson(parsed: unknown): parsed is Record<string, unknown> {
  if (!isRecord(parsed)) return false;
  const hasSchemaVersion =
    (typeof parsed.schema_version === "number" && Number.isFinite(parsed.schema_version)) ||
    (typeof parsed.schema_version === "string" && parsed.schema_version.trim().length > 0);
  const hasDiagramType =
    typeof parsed.diagram_type === "string" && parsed.diagram_type.trim().length > 0;
  const hasMeta = isRecord(parsed.meta);
  return hasSchemaVersion && hasDiagramType && hasMeta;
}

export interface PairedBlueprintResult {
  readonly hasBlueprint: boolean;
  readonly blueprintPath: string | null;
  readonly blueprintPairing: ArchifyBlueprintPairing | null;
  readonly format: ArchifyBlueprintFormat | null;
  readonly content: string | null;
  readonly parsedJson: Record<string, unknown> | null;
  readonly diagramType: string | null;
}

const NO_BLUEPRINT: PairedBlueprintResult = {
  hasBlueprint: false,
  blueprintPath: null,
  blueprintPairing: null,
  format: null,
  content: null,
  parsedJson: null,
  diagramType: null,
};

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex").toLowerCase();
}

function extractDeliveryExpectedHashes(delivery: Readonly<Record<string, unknown>>): {
  readonly inputSha256: string | null;
  readonly artifactSha256: string | null;
} {
  let inputSha256: string | null = null;
  if (isRecord(delivery.specification) && typeof delivery.specification.sha256 === "string") {
    inputSha256 = delivery.specification.sha256.trim().toLowerCase() || null;
  } else if (typeof delivery.inputSha256 === "string" && delivery.inputSha256.trim()) {
    inputSha256 = delivery.inputSha256.trim().toLowerCase();
  } else if (isRecord(delivery.input) && typeof delivery.input.sha256 === "string") {
    inputSha256 = delivery.input.sha256.trim().toLowerCase() || null;
  } else if (typeof delivery.sha256 === "string" && delivery.sha256.trim()) {
    inputSha256 = delivery.sha256.trim().toLowerCase();
  }

  let artifactSha256: string | null = null;
  if (isRecord(delivery.artifact) && typeof delivery.artifact.sha256 === "string") {
    artifactSha256 = delivery.artifact.sha256.trim().toLowerCase() || null;
  }

  return { inputSha256, artifactSha256 };
}

function validateAndDecodeBlueprint(
  filePath: string,
  buffer: Buffer,
  kind: ArchifyKind,
): {
  readonly format: ArchifyBlueprintFormat;
  readonly content: string;
  readonly parsedJson: Record<string, unknown> | null;
  readonly diagramType: string | null;
} | null {
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_ARCHIFY_BLUEPRINT_BYTES) return null;
  for (let i = 0; i < Math.min(buffer.byteLength, 4096); i += 1) {
    if (buffer[i] === 0) return null;
  }
  const content = buffer.toString("utf8");
  const lowerPath = filePath.toLowerCase();
  if (lowerPath.endsWith(".md")) {
    if (kind !== "explainer" && !lowerPath.endsWith(".archify.md")) return null;
    if (content.trim().length === 0) return null;
    return {
      format: "markdown",
      content,
      parsedJson: null,
      diagramType: kind === "explainer" ? "explainer" : null,
    };
  }

  try {
    const parsed: unknown = JSON.parse(content);
    if (!isValidArchifyBlueprintJson(parsed)) return null;
    const diagramType =
      typeof parsed.diagram_type === "string" ? normalizeDiagramType(parsed.diagram_type) : null;
    return {
      format: "json",
      content,
      parsedJson: parsed,
      diagramType,
    };
  } catch {
    return null;
  }
}

async function readSafeBlueprintFile(
  workspace: ThreadWorkspaceRoots,
  candidatePath: string,
): Promise<{ readonly realPath: string; readonly buffer: Buffer } | null> {
  try {
    const resolved = await resolveWorkspacePath(workspace, candidatePath, { expect: "file" });
    if (resolved.stat.size > MAX_ARCHIFY_BLUEPRINT_BYTES) return null;
    const buffer = await fs.readFile(resolved.realPath);
    return { realPath: resolved.realPath, buffer };
  } catch {
    return null;
  }
}

export async function pairWorkspaceBlueprint(input: {
  readonly htmlRealPath: string;
  readonly htmlBuffer?: Buffer;
  readonly kind: ArchifyKind;
  readonly workspace: ThreadWorkspaceRoots;
}): Promise<PairedBlueprintResult> {
  const dir = path.dirname(input.htmlRealPath);
  const baseName = path.basename(input.htmlRealPath);
  const stem = baseName.replace(/\.html?$/iu, "");
  const deliveryCandidatePath = path.join(dir, `${stem}.delivery.json`);

  // Step 1: Strong pairing via <stem>.delivery.json
  let deliveryExists = false;
  try {
    await fs.lstat(deliveryCandidatePath);
    deliveryExists = true;
  } catch {
    deliveryExists = false;
  }

  if (deliveryExists) {
    const deliveryFile = await readSafeBlueprintFile(input.workspace, deliveryCandidatePath);
    if (!deliveryFile) {
      // Delivery sidecar exists but failed safety/symlink/size check — do NOT downgrade to weak pairing.
      return NO_BLUEPRINT;
    }

    let parsedDelivery: unknown;
    try {
      parsedDelivery = JSON.parse(deliveryFile.buffer.toString("utf8"));
    } catch {
      return NO_BLUEPRINT;
    }
    if (!isRecord(parsedDelivery)) return NO_BLUEPRINT;

    const { inputSha256, artifactSha256 } = extractDeliveryExpectedHashes(parsedDelivery);
    if (artifactSha256) {
      const htmlBuf = input.htmlBuffer ?? (await fs.readFile(input.htmlRealPath));
      if (sha256Hex(htmlBuf) !== artifactSha256) {
        return NO_BLUEPRINT;
      }
    }

    const rawInputPath =
      typeof parsedDelivery.input === "string"
        ? parsedDelivery.input.trim()
        : isRecord(parsedDelivery.input) && typeof parsedDelivery.input.path === "string"
          ? parsedDelivery.input.path.trim()
          : "";
    if (!rawInputPath) return NO_BLUEPRINT;

    const resolvedInputCandidate = path.isAbsolute(rawInputPath)
      ? rawInputPath
      : path.resolve(dir, rawInputPath);
    const inputFile = await readSafeBlueprintFile(input.workspace, resolvedInputCandidate);
    if (!inputFile) return NO_BLUEPRINT;

    if (inputSha256 && sha256Hex(inputFile.buffer) !== inputSha256) {
      return NO_BLUEPRINT;
    }

    const decoded = validateAndDecodeBlueprint(inputFile.realPath, inputFile.buffer, input.kind);
    if (!decoded) return NO_BLUEPRINT;

    return {
      hasBlueprint: true,
      blueprintPath: inputFile.realPath,
      blueprintPairing: "verified",
      format: decoded.format,
      content: decoded.content,
      parsedJson: decoded.parsedJson,
      diagramType: decoded.diagramType,
    };
  }

  // Step 2: Weak pairing fallback ONLY when no <stem>.delivery.json exists.
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return NO_BLUEPRINT;
  }

  if (input.kind === "explainer") {
    const mdCandidates = dirents.filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        entry.isFile() &&
        entry.name.toLowerCase().endsWith(".archify.md"),
    );
    if (
      mdCandidates.length === 1 &&
      mdCandidates[0]!.name.toLowerCase() === "candidate.archify.md"
    ) {
      const candidatePath = path.join(dir, mdCandidates[0]!.name);
      const loaded = await readSafeBlueprintFile(input.workspace, candidatePath);
      if (loaded) {
        const decoded = validateAndDecodeBlueprint(loaded.realPath, loaded.buffer, input.kind);
        if (decoded) {
          return {
            hasBlueprint: true,
            blueprintPath: loaded.realPath,
            blueprintPairing: "weak",
            format: decoded.format,
            content: decoded.content,
            parsedJson: decoded.parsedJson,
            diagramType: decoded.diagramType,
          };
        }
      }
    }
  }

  const candidateJsonEntry = dirents.find(
    (entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name === "candidate.json",
  );
  if (!candidateJsonEntry) return NO_BLUEPRINT;

  // Ensure candidate.json is the ONLY valid Archify IR JSON in this directory.
  const otherJsonEntries = dirents.filter((entry) => {
    if (entry.isSymbolicLink() || !entry.isFile()) return false;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".json")) return false;
    if (entry.name === "candidate.json") return false;
    if (
      lower.endsWith(".delivery.json") ||
      lower.endsWith(".delivery-pending.json") ||
      lower.endsWith(".delivery-lock.json") ||
      lower.endsWith(".browser-check.json") ||
      lower.endsWith(".receipt.json")
    ) {
      return false;
    }
    return true;
  });

  for (const other of otherJsonEntries) {
    const otherLoaded = await readSafeBlueprintFile(input.workspace, path.join(dir, other.name));
    if (!otherLoaded) continue;
    const decodedOther = validateAndDecodeBlueprint(
      otherLoaded.realPath,
      otherLoaded.buffer,
      input.kind,
    );
    if (decodedOther) {
      // More than one valid Archify IR JSON in the same directory -> ambiguous.
      return NO_BLUEPRINT;
    }
  }

  const loadedCandidate = await readSafeBlueprintFile(
    input.workspace,
    path.join(dir, candidateJsonEntry.name),
  );
  if (!loadedCandidate) return NO_BLUEPRINT;

  const decoded = validateAndDecodeBlueprint(
    loadedCandidate.realPath,
    loadedCandidate.buffer,
    input.kind,
  );
  if (!decoded) return NO_BLUEPRINT;

  return {
    hasBlueprint: true,
    blueprintPath: loadedCandidate.realPath,
    blueprintPairing: "weak",
    format: decoded.format,
    content: decoded.content,
    parsedJson: decoded.parsedJson,
    diagramType: decoded.diagramType,
  };
}

function readStringField(obj: Readonly<Record<string, unknown>>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return "";
}

function formatSourceRefList(raw: unknown): string[] {
  const out: string[] = [];
  const pushOne = (entry: unknown) => {
    if (typeof entry === "string" && entry.trim()) {
      out.push(entry.trim());
      return;
    }
    if (!isRecord(entry)) return;
    const filePath = readStringField(entry, ["path", "file", "filePath"]);
    if (!filePath) return;
    const line = typeof entry.line === "number" && Number.isFinite(entry.line) ? entry.line : null;
    const endLine =
      typeof entry.endLine === "number" && Number.isFinite(entry.endLine) ? entry.endLine : null;
    const loc =
      line !== null
        ? endLine !== null && endLine !== line
          ? `${filePath}:L${String(line)}-L${String(endLine)}`
          : `${filePath}:L${String(line)}`
        : filePath;
    out.push(loc);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) pushOne(item);
  } else {
    pushOne(raw);
  }
  return out;
}

function parseExplanationsFromHtml(html: string): Readonly<Record<string, string>> {
  const raw = extractScriptTextById(html, "archify-explanations-data");
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.trim()) {
        out[key] = value.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function extractSvgNodesAndEdges(svgSection: string): {
  readonly nodes: readonly {
    readonly id: string;
    readonly label: string;
    readonly kind?: string;
    readonly sublabel?: string;
  }[];
  readonly edges: readonly {
    readonly from: string;
    readonly to: string;
    readonly label?: string;
  }[];
} {
  const nodes: Array<{
    readonly id: string;
    readonly label: string;
    readonly kind?: string;
    readonly sublabel?: string;
  }> = [];
  const seenNodeKeys = new Set<string>();
  const edges: Array<{ readonly from: string; readonly to: string; readonly label?: string }> = [];
  const seenEdgeKeys = new Set<string>();

  let pos = 0;
  while (pos < svgSection.length) {
    const tagStart = svgSection.indexOf("<", pos);
    if (tagStart === -1) break;
    const tagEnd = svgSection.indexOf(">", tagStart);
    if (tagEnd === -1) break;
    const tag = svgSection.slice(tagStart, tagEnd + 1);
    pos = tagEnd + 1;

    if (tag.startsWith("</") || tag.startsWith("<!")) continue;

    if (tag.includes("data-node-label=") || tag.includes("data-node-id=")) {
      const id = extractAttr(tag, "data-node-id")?.trim() ?? "";
      const label = extractAttr(tag, "data-node-label")?.trim() ?? "";
      const kind = extractAttr(tag, "data-node-kind")?.trim() ?? "";
      const sublabel = extractAttr(tag, "data-node-sublabel")?.trim() ?? "";
      if (id || label) {
        const key = `${id}\0${label}`;
        if (!seenNodeKeys.has(key)) {
          seenNodeKeys.add(key);
          nodes.push({
            id: id || label,
            label: label || id,
            ...(kind ? { kind } : {}),
            ...(sublabel ? { sublabel } : {}),
          });
        }
      }
    }

    if (tag.includes("data-edge-from=") && tag.includes("data-edge-to=")) {
      const from = extractAttr(tag, "data-edge-from")?.trim() ?? "";
      const to = extractAttr(tag, "data-edge-to")?.trim() ?? "";
      const label = extractAttr(tag, "data-edge-label")?.trim() ?? "";
      if (from && to) {
        const key = `${from}\0${to}\0${label}`;
        if (!seenEdgeKeys.has(key)) {
          seenEdgeKeys.add(key);
          edges.push({ from, to, ...(label ? { label } : {}) });
        }
      }
    }
  }

  return { nodes, edges };
}

function digestFromBlueprintJson(
  blueprint: Readonly<Record<string, unknown>>,
  htmlExplanations: Readonly<Record<string, string>>,
  htmlEvidence: ReturnType<typeof parseSourceEvidence>,
  fallbackTitle?: string,
): string {
  const meta = isRecord(blueprint.meta) ? blueprint.meta : {};
  const title =
    readStringField(meta, ["title", "name"]) ||
    readStringField(blueprint, ["title", "name"]) ||
    fallbackTitle ||
    "Archify Diagram";
  const subtitle = readStringField(meta, ["subtitle", "description", "summary"]);
  const diagramType = normalizeDiagramType(
    typeof blueprint.diagram_type === "string" ? blueprint.diagram_type : undefined,
  );

  const lines: string[] = [`# ${title}`];
  lines.push(`- 图表类型：${diagramType}`);
  if (subtitle) lines.push(`- 说明：${subtitle}`);
  if (htmlEvidence.repository) {
    const repoText = [htmlEvidence.repository.url, htmlEvidence.repository.revision]
      .filter(Boolean)
      .join(" @ ");
    if (repoText) lines.push(`- 源码仓库：${repoText}`);
  }

  // Explainer document structure
  if (diagramType === "explainer" || isRecord(blueprint.answer)) {
    if (isRecord(blueprint.answer)) {
      const summary = readStringField(blueprint.answer, ["summary", "conclusion", "text"]);
      const scope = readStringField(blueprint.answer, ["scope"]);
      lines.push("", "## 核心结论");
      if (summary) lines.push(summary);
      if (Array.isArray(blueprint.answer.reasons) && blueprint.answer.reasons.length > 0) {
        for (const reason of blueprint.answer.reasons) {
          if (typeof reason === "string" && reason.trim()) {
            lines.push(`- ${reason.trim()}`);
          }
        }
      }
      if (scope) lines.push(`- 适用范围：${scope}`);
    }
    if (Array.isArray(blueprint.panels) && blueprint.panels.length > 0) {
      lines.push("", "## 内容面板");
      for (const panel of blueprint.panels) {
        if (!isRecord(panel)) continue;
        const pTitle = readStringField(panel, ["title", "heading", "label", "id"]);
        const pBody = readStringField(panel, ["summary", "body", "text", "description", "caption"]);
        if (pTitle || pBody) {
          lines.push(`- **${pTitle || "面板"}**${pBody ? `：${pBody}` : ""}`);
        }
      }
    }
    if (isRecord(blueprint.sources)) {
      const sourceLines: string[] = [];
      for (const [id, src] of Object.entries(blueprint.sources)) {
        if (!isRecord(src)) continue;
        const label = readStringField(src, ["title", "label", "path", "url"]) || id;
        const ref = readStringField(src, ["path", "url"]);
        sourceLines.push(`- ${label}${ref && ref !== label ? ` (${ref})` : ""}`);
      }
      if (sourceLines.length > 0) {
        lines.push("", "## 参考来源", ...sourceLines);
      }
    }
    return lines.join("\n").slice(0, MAX_DIGEST_CHARS);
  }

  // Groups / boundaries / lanes / phases / stages / segments
  const groupKeys = ["groups", "boundaries", "lanes", "phases", "stages", "segments"] as const;
  const groupLines: string[] = [];
  for (const key of groupKeys) {
    const arr = blueprint[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!isRecord(item)) continue;
      const id = readStringField(item, ["id", "key"]);
      const label = readStringField(item, ["label", "title", "name"]) || id;
      const desc = readStringField(item, ["description", "sublabel", "summary"]);
      if (!label) continue;
      groupLines.push(
        `- **${label}**${id && id !== label ? ` (${id})` : ""}${desc ? `：${desc}` : ""}`,
      );
    }
  }
  if (groupLines.length > 0) {
    lines.push("", "## 分组与边界", ...groupLines);
  }

  // Nodes / components / entities / states / participants / types / events / spans
  const nodeKeys = [
    "nodes",
    "components",
    "entities",
    "states",
    "participants",
    "types",
    "events",
    "spans",
  ] as const;
  const nodeLines: string[] = [];
  const usedExplanationIds = new Set<string>();
  const nodeLabelById = new Map<string, string>();

  for (const key of nodeKeys) {
    const arr = blueprint[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!isRecord(item)) continue;
      const id = readStringField(item, ["id", "key"]);
      const label = readStringField(item, ["label", "name", "title"]) || id;
      if (!label) continue;
      if (id) nodeLabelById.set(id, label);
      const type = readStringField(item, ["type", "kind", "stereotype"]);
      const sublabel = readStringField(item, ["sublabel", "subtitle", "tag"]);
      const desc = readStringField(item, ["description", "summary", "detail", "note"]);
      const explanation =
        readStringField(item, ["explanation"]) || (id ? htmlExplanations[id] ?? "" : "");
      if (id && explanation) usedExplanationIds.add(id);

      const sources = [
        ...formatSourceRefList(item.sources),
        ...formatSourceRefList(item.source),
        ...(id && htmlEvidence.nodes[id] ? formatSourceRefList(htmlEvidence.nodes[id]) : []),
      ];
      const uniqueSources = [...new Set(sources)];

      let line = `- **${label}**`;
      if (id && id !== label) line += ` (${id})`;
      if (type) line += ` [${type}]`;
      if (sublabel) line += ` — ${sublabel}`;
      if (desc) line += `：${desc}`;
      nodeLines.push(line);
      if (explanation && explanation !== desc) {
        nodeLines.push(`  - 说明：${explanation}`);
      }
      if (uniqueSources.length > 0) {
        nodeLines.push(`  - 源码：${uniqueSources.join(", ")}`);
      }
    }
  }
  if (nodeLines.length > 0) {
    lines.push("", "## 节点与组件", ...nodeLines);
  }

  // Edges / connections / flows / transitions / relationships / messages
  const edgeKeys = [
    "edges",
    "connections",
    "flows",
    "transitions",
    "relationships",
    "messages",
  ] as const;
  const edgeLines: string[] = [];
  for (const key of edgeKeys) {
    const arr = blueprint[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!isRecord(item)) continue;
      const fromId = readStringField(item, ["from", "source", "src", "sender"]);
      const toId = readStringField(item, ["to", "target", "dst", "receiver"]);
      if (!fromId || !toId) continue;
      const fromLabel = nodeLabelById.get(fromId) ?? fromId;
      const toLabel = nodeLabelById.get(toId) ?? toId;
      const label = readStringField(item, ["label", "action", "event", "message", "type"]);
      const desc = readStringField(item, ["description", "note", "condition"]);
      edgeLines.push(
        `- ${fromLabel} -> ${toLabel}${label ? `：${label}` : ""}${desc ? ` (${desc})` : ""}`,
      );
    }
  }
  if (edgeLines.length > 0) {
    lines.push("", "## 关系与流转", ...edgeLines);
  }

  // Cards / remaining explanations
  const extraNotes: string[] = [];
  if (Array.isArray(blueprint.cards)) {
    for (const card of blueprint.cards) {
      if (!isRecord(card)) continue;
      const cTitle = readStringField(card, ["title", "label"]);
      const cBody = readStringField(card, ["body", "text", "description", "summary"]);
      if (cTitle || cBody) {
        extraNotes.push(`- ${cTitle ? `**${cTitle}**：` : ""}${cBody}`);
      }
    }
  }
  for (const [nodeId, prose] of Object.entries(htmlExplanations)) {
    if (usedExplanationIds.has(nodeId)) continue;
    const label = nodeLabelById.get(nodeId) ?? nodeId;
    extraNotes.push(`- **${label}**：${prose}`);
  }
  if (extraNotes.length > 0) {
    lines.push("", "## 补充说明", ...extraNotes);
  }

  return lines.join("\n").slice(0, MAX_DIGEST_CHARS);
}

export function extractArchifySemanticDigest(input: {
  readonly html: string;
  readonly blueprintJson?: unknown;
  readonly blueprintMarkdown?: string | null;
  readonly fallbackTitle?: string;
}): string {
  const html = input.html ?? "";
  const htmlExplanations = parseExplanationsFromHtml(html);
  const htmlEvidence = parseSourceEvidence(html);

  if (isRecord(input.blueprintJson)) {
    return digestFromBlueprintJson(
      input.blueprintJson,
      htmlExplanations,
      htmlEvidence,
      input.fallbackTitle,
    );
  }

  if (typeof input.blueprintMarkdown === "string" && input.blueprintMarkdown.trim().length > 0) {
    const trimmed = input.blueprintMarkdown.trim();
    return trimmed.slice(0, MAX_DIGEST_CHARS);
  }

  // No blueprint -> extract purely semantic Markdown from HTML (zero scripts / base64 fonts).
  const lower = html.toLowerCase();
  const detection = detectArchifyHtmlContent(html);

  // Explainer HTML embeds prepared structured JSON inside #archify-explainer-prepared.
  const preparedRaw = extractScriptTextById(html, "archify-explainer-prepared");
  if (preparedRaw) {
    try {
      const prepared: unknown = JSON.parse(preparedRaw);
      if (isRecord(prepared) && isRecord(prepared.document)) {
        return digestFromBlueprintJson(
          prepared.document,
          htmlExplanations,
          htmlEvidence,
          detection.title ?? input.fallbackTitle,
        );
      }
    } catch {
      // Fall through to generic DOM extraction.
    }
  }

  const title =
    detection.title ??
    extractFirstTagText(html, lower, "h1") ??
    extractFirstTagText(html, lower, "title") ??
    input.fallbackTitle ??
    "Archify Diagram";
  const subtitle =
    extractSubtitleText(html, lower) ??
    extractTagTextById(html, lower, "desc", "archify-diagram-description");

  const lines: string[] = [`# ${title}`];
  lines.push(`- 图表类型：${detection.diagramType ?? "unknown"}`);
  if (subtitle) lines.push(`- 说明：${subtitle}`);
  if (htmlEvidence.repository) {
    const repoText = [htmlEvidence.repository.url, htmlEvidence.repository.revision]
      .filter(Boolean)
      .join(" @ ");
    if (repoText) lines.push(`- 源码仓库：${repoText}`);
  }

  const svgSection = extractDiagramSvgSection(html, lower);
  const { nodes, edges } = svgSection
    ? extractSvgNodesAndEdges(svgSection)
    : { nodes: [], edges: [] };

  const nodeLabelById = new Map<string, string>();
  const usedExplanationIds = new Set<string>();
  const usedEvidenceIds = new Set<string>();

  if (nodes.length > 0) {
    lines.push("", "## 节点与组件");
    for (const node of nodes) {
      nodeLabelById.set(node.id, node.label);
      let line = `- **${node.label}**`;
      if (node.id && node.id !== node.label) line += ` (${node.id})`;
      if (node.kind) line += ` [${node.kind}]`;
      if (node.sublabel) line += ` — ${node.sublabel}`;
      lines.push(line);

      const explanation = htmlExplanations[node.id];
      if (explanation) {
        usedExplanationIds.add(node.id);
        lines.push(`  - 说明：${explanation}`);
      }
      const evidenceRefs = htmlEvidence.nodes[node.id];
      if (evidenceRefs && evidenceRefs.length > 0) {
        usedEvidenceIds.add(node.id);
        lines.push(`  - 源码：${formatSourceRefList(evidenceRefs).join(", ")}`);
      }
    }
  }

  if (edges.length > 0) {
    lines.push("", "## 关系与流转");
    for (const edge of edges) {
      const fromLabel = nodeLabelById.get(edge.from) ?? edge.from;
      const toLabel = nodeLabelById.get(edge.to) ?? edge.to;
      lines.push(`- ${fromLabel} -> ${toLabel}${edge.label ? `：${edge.label}` : ""}`);
    }
  }

  const remainingExplanations: string[] = [];
  for (const [nodeId, prose] of Object.entries(htmlExplanations)) {
    if (usedExplanationIds.has(nodeId)) continue;
    remainingExplanations.push(`- **${nodeLabelById.get(nodeId) ?? nodeId}**：${prose}`);
  }
  if (remainingExplanations.length > 0) {
    lines.push("", "## 节点解释", ...remainingExplanations);
  }

  const remainingEvidence: string[] = [];
  for (const [nodeId, refs] of Object.entries(htmlEvidence.nodes)) {
    if (usedEvidenceIds.has(nodeId)) continue;
    remainingEvidence.push(
      `- **${nodeLabelById.get(nodeId) ?? nodeId}**：${formatSourceRefList(refs).join(", ")}`,
    );
  }
  if (remainingEvidence.length > 0) {
    lines.push("", "## 源码证据", ...remainingEvidence);
  }

  return lines.join("\n").slice(0, MAX_DIGEST_CHARS);
}
