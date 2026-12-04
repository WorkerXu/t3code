import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import type { HindsightClient } from "./hindsightClient.ts";
import type { HindsightMentalModelDetail, HindsightPageNode } from "./types.ts";

const PROJECT_RETAIN_TAG = "project:{gitProject}";
const BANK_ID_MAX_LEN = 128;
const PAGE_NAME_MAX_LEN = 120;
const PAGE_QUERY_MAX_LEN = 4000;
const PAGE_SCENARIO_MAX_LEN = 300;
const PAGE_MIN_TOKENS = 256;
const PAGE_MAX_TOKENS = 8192;
const DEFAULT_PAGE_MAX_TOKENS = 4096;
const DEFAULT_TOOL_GUIDE_HEADER =
  "命中以下场景时在动手前先调 hindsight_search_pages / hindsight_read_page 查阅对应页面：";

const DEFAULT_PAGE_NAMES_LOWER: ReadonlySet<string> = new Set([
  "component map",
  "core concepts",
  "conventions and patterns",
  "key decisions and rationale",
  "initiatives and enhancements",
]);
const INITIATIVES_FOLDER_NAME_LOWER = "initiatives";
const ROUTE_LINE_RE = /^\s*-\s+(.+?)\s*(?:→|->)\s*先读「([^」]+)」\s*$/u;

export interface ProjectMemoryStatusResponse {
  readonly workspaceRoot: string;
  readonly isScratch: boolean;
  readonly bound: boolean;
  readonly bankId: string | null;
  readonly defaultBankId: string;
  readonly worktreePath: string;
  readonly worktreeMapped: boolean;
  readonly retainTags: readonly string[];
  readonly hasExternalFolders: boolean;
  readonly externalFolderPaths: readonly string[];
}

export interface ProjectMemoryBindInput {
  readonly workspaceRoot: string;
  readonly bankId?: string | null;
  readonly ensureMode?: boolean;
  readonly repoPaths?: readonly string[];
}

export interface ProjectMemoryBindResponse {
  readonly changed: boolean;
  readonly skippedReason: "scratch" | "already_mapped" | null;
  readonly status: ProjectMemoryStatusResponse;
}

export interface ProjectMemoryUnbindResponse {
  readonly changed: boolean;
  readonly removedBankId: string | null;
  readonly status: ProjectMemoryStatusResponse;
}

export type ProjectCustomPageCapacityLevel = "normal" | "warning" | "critical";

export interface ProjectCustomPageSummary {
  readonly id: string;
  readonly mentalModelId: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly sourceQuery: string;
  readonly consultScenario: string;
  readonly tags: readonly string[];
  readonly isStale: boolean;
  readonly lastRefreshedAt: string | null;
  readonly lastRefreshFailedAt: string | null;
  readonly refreshCron: string | null;
  readonly documentTokens: number | null;
  readonly maxTokens: number | null;
  readonly capacityRatio: number | null;
  readonly capacityLevel: ProjectCustomPageCapacityLevel;
  readonly deltaOperationsSkippedCount: number;
}

export interface ProjectCustomFolderNode {
  readonly kind: "folder";
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly folderPath: string;
  readonly timestamp: string | null;
  readonly children: readonly ProjectCustomTreeNode[];
}

export interface ProjectCustomPageTreeNode extends ProjectCustomPageSummary {
  readonly kind: "page";
}

export type ProjectCustomTreeNode = ProjectCustomFolderNode | ProjectCustomPageTreeNode;

export interface ProjectCustomPagesResponse {
  readonly bankId: string | null;
  readonly tree: readonly ProjectCustomTreeNode[];
  readonly pages: readonly ProjectCustomPageSummary[];
}

export interface ProjectCustomPageDetail extends ProjectCustomPageSummary {
  readonly bankId: string;
  readonly body: string;
  readonly markdown: string;
  readonly createdAt: string | null;
  readonly lastFullRefreshedAt: string | null;
}

export interface ProjectCustomPageCreateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly name: string;
  readonly sourceQuery: string;
  readonly parentId?: string | null;
  readonly consultScenario?: string;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
}

export interface ProjectCustomPageUpdateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly previousName?: string;
  readonly name?: string;
  readonly parentId?: string | null;
  readonly sourceQuery?: string;
  readonly consultScenario?: string;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
}

export interface ProjectCustomPageDeleteInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId: string;
  readonly name?: string;
}

export interface ProjectCustomPageRefreshInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string;
  readonly mentalModelId?: string;
  readonly mode?: "full" | null;
}

export interface ProjectCustomFolderCreateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly name: string;
  readonly parentId?: string | null;
}

export interface ProjectCustomFolderUpdateInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly folderId: string;
  readonly name?: string;
  readonly parentId?: string | null;
}

export interface ProjectCustomFolderDeleteInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly folderId: string;
}

export interface ProjectCustomPageSearchHit {
  readonly pageId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly score: number;
  readonly rank: number;
}

export interface ProjectCustomPageSearchResponse {
  readonly bankId: string | null;
  readonly query: string;
  readonly hits: readonly ProjectCustomPageSearchHit[];
}

export interface ProjectCustomPagePreviewInput {
  readonly bankId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly pageId?: string | null;
  readonly mentalModelId?: string | null;
  readonly name: string;
  readonly sourceQuery: string;
  readonly tags?: readonly string[];
  readonly maxTokens?: number;
}

export interface ProjectCustomPagePreviewOverlap {
  readonly pageId: string;
  readonly name: string;
  readonly folderPath: string;
  readonly score: number;
}

export type ProjectCustomPagePreviewResponse =
  | {
      readonly mode: "edit-diff";
      readonly bankId: string;
      readonly currentContent: string;
      readonly candidateContent: string;
      readonly diff: string;
      readonly basedOnCount: number | null;
      readonly documentTokens: number | null;
      readonly maxTokens: number;
      readonly capacityRatio: number | null;
      readonly capacityLevel: ProjectCustomPageCapacityLevel;
      readonly warnings: readonly string[];
    }
  | {
      readonly mode: "create-preview";
      readonly bankId: string;
      readonly candidateContent: string;
      readonly basedOnCount: number;
      readonly documentTokens: number | null;
      readonly maxTokens: number;
      readonly capacityRatio: number | null;
      readonly capacityLevel: ProjectCustomPageCapacityLevel;
      readonly overlappingPages: readonly ProjectCustomPagePreviewOverlap[];
      readonly warnings: readonly string[];
    };

export interface ProjectMemoryServiceOptions {
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly t3StateDir?: string;
  readonly hindsight?: HindsightClient;
}

function expandHomeDir(inputPath: string, homeDir: string): string {
  const expanded =
    inputPath === "~" || inputPath.startsWith("~/")
      ? path.join(homeDir, inputPath.slice(1))
      : inputPath;
  const resolved = path.resolve(expanded);
  return resolved === path.sep ? resolved : resolved.replace(/\/+$/u, "");
}

function isWithinDir(target: string, base: string): boolean {
  return target === base || target.startsWith(base + path.sep);
}

function normalizeAbsoluteWorkspaceRoot(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be a valid path.', 400);
  }
  const expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? path.join(homeDir, trimmed.slice(1)) : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError("invalid_request", '"workspaceRoot" must be an absolute path.', 400);
  }
  const normalized = path.resolve(expanded).replace(/\/+$/u, "") || path.sep;
  if (normalized === path.sep || normalized === homeDir) {
    throw new SidecarError(
      "invalid_request",
      '"workspaceRoot" cannot be the filesystem root or home directory.',
      400,
    );
  }
  return normalized;
}

export function defaultBankIdForWorkspace(workspaceRoot: string): string {
  const rawName = path.basename(workspaceRoot).trim();
  const sanitized = rawName
    .replace(/[\s/\\?#%]+/gu, "-")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .replace(/^-+|-+$/gu, "");
  const suffix = (sanitized || "project").slice(0, 96);
  return `coding-agent::${suffix}`;
}

export function validateBankId(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > BANK_ID_MAX_LEN ||
    /[\u0000-\u001f\u007f\s/\\?#%]/u.test(trimmed)
  ) {
    throw new SidecarError(
      "invalid_request",
      "记忆库名称无效：不能为空、不能包含空白字符或 / \\ ? # %，长度不超过 128。",
      400,
    );
  }
  return trimmed;
}

export function isReservedCustomPageName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return DEFAULT_PAGE_NAMES_LOWER.has(lower) || lower === INITIATIVES_FOLDER_NAME_LOWER;
}

function validateCustomPageName(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > PAGE_NAME_MAX_LEN ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new SidecarError("invalid_request", "页面名称不能为空且长度不能超过 120 个字符。", 400);
  }
  if (isReservedCustomPageName(trimmed)) {
    throw new SidecarError(
      "invalid_request",
      `页面名称不能与默认知识页或 Initiatives 重名：${trimmed}`,
      400,
    );
  }
  return trimmed;
}

function validateCustomFolderName(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > PAGE_NAME_MAX_LEN ||
    /[\u0000-\u001f\u007f/\\]/u.test(trimmed)
  ) {
    throw new SidecarError(
      "invalid_request",
      "文件夹名称不能为空、不能包含斜杠，且长度不能超过 120 个字符。",
      400,
    );
  }
  if (trimmed.toLowerCase() === INITIATIVES_FOLDER_NAME_LOWER) {
    throw new SidecarError("invalid_request", "文件夹名称不能使用保留名 Initiatives。", 400);
  }
  return trimmed;
}

function validateSourceQuery(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > PAGE_QUERY_MAX_LEN) {
    throw new SidecarError("invalid_request", "源查询不能为空且长度不能超过 4000 个字符。", 400);
  }
  return trimmed;
}

function validateConsultScenario(raw: string | undefined): string {
  if (raw === undefined) return "";
  const trimmed = raw.trim().replace(/\r?\n/gu, " ");
  if (trimmed.length > PAGE_SCENARIO_MAX_LEN) {
    throw new SidecarError("invalid_request", "自动查阅场景长度不能超过 300 个字符。", 400);
  }
  return trimmed;
}

function validatePageMaxTokens(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_PAGE_MAX_TOKENS;
  if (!Number.isInteger(raw) || raw < PAGE_MIN_TOKENS || raw > PAGE_MAX_TOKENS) {
    throw new SidecarError(
      "invalid_request",
      `maxTokens 必须是 ${PAGE_MIN_TOKENS} 到 ${PAGE_MAX_TOKENS} 之间的整数。`,
      400,
    );
  }
  return raw;
}

function normalizePageTags(tags: readonly string[] | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function resolveHourlyHashedCron(bankId: string, pageName: string): string {
  const digest = createHash("sha256").update(`${bankId}\u0000${pageName}\u00000`).digest();
  const minute = digest.readUInt32BE(0) % 60;
  return `${String(minute)} * * * *`;
}

function isInitiativesFolder(node: HindsightPageNode): boolean {
  return node.kind === "folder" && node.name.trim().toLowerCase() === INITIATIVES_FOLDER_NAME_LOWER;
}

interface FilteredCustomNodeEntry {
  readonly node: HindsightPageNode;
  readonly folderPath: string;
}

function filterCustomRawTree(
  nodes: readonly HindsightPageNode[],
  depth = 0,
): readonly HindsightPageNode[] {
  const result: HindsightPageNode[] = [];
  for (const node of nodes) {
    if (isInitiativesFolder(node)) continue;
    if (node.kind === "page") {
      if (depth === 0 && isReservedCustomPageName(node.name)) continue;
      if (node.name.trim().toLowerCase() === INITIATIVES_FOLDER_NAME_LOWER) continue;
      result.push(node);
      continue;
    }
    result.push({
      ...node,
      children: filterCustomRawTree(node.children, depth + 1),
    });
  }
  return result;
}

function findCustomNodeById(
  nodes: readonly HindsightPageNode[],
  targetId: string,
  expectedKind?: "folder" | "page",
  parentFolderPath = "",
): FilteredCustomNodeEntry | null {
  for (const node of nodes) {
    const currentFolderPath =
      node.kind === "folder"
        ? parentFolderPath
          ? `${parentFolderPath}/${node.name}`
          : node.name
        : parentFolderPath;
    if (node.id === targetId && (!expectedKind || node.kind === expectedKind)) {
      return { node, folderPath: currentFolderPath };
    }
    if (node.kind === "folder" && node.children.length > 0) {
      const found = findCustomNodeById(node.children, targetId, expectedKind, currentFolderPath);
      if (found) return found;
    }
  }
  return null;
}

function collectSubtreePageNames(node: HindsightPageNode, out: Set<string>): void {
  if (node.kind === "page") {
    out.add(node.name);
    return;
  }
  for (const child of node.children) {
    collectSubtreePageNames(child, out);
  }
}

function collectSurvivingPageNames(
  nodes: readonly HindsightPageNode[],
  excludedNodeId: string,
  out: Set<string>,
): void {
  for (const node of nodes) {
    if (node.id === excludedNodeId) continue;
    if (node.kind === "page") {
      out.add(node.name.trim().toLowerCase());
      continue;
    }
    collectSurvivingPageNames(node.children, excludedNodeId, out);
  }
}

function subtreeContainsNodeId(node: HindsightPageNode, targetId: string): boolean {
  if (node.id === targetId) return true;
  for (const child of node.children) {
    if (subtreeContainsNodeId(child, targetId)) return true;
  }
  return false;
}

function resolveConfiguredPageScope(rawConfig: Record<string, unknown>, bankId: string): string {
  const bankEntry =
    isRecord(rawConfig.banks) && isRecord(rawConfig.banks[bankId]) ? rawConfig.banks[bankId] : null;
  if (bankEntry && typeof bankEntry.pageScope === "string") {
    const trimmed = bankEntry.pageScope.trim();
    return trimmed ? ` ${trimmed}` : "";
  }
  if (typeof rawConfig.pageScope === "string") {
    const trimmed = rawConfig.pageScope.trim();
    return trimmed ? ` ${trimmed}` : "";
  }
  return "";
}

function stripPageScopeSuffix(description: string | null, scopeSuffix: string): string {
  if (!description) return "";
  const trimmed = description.trim();
  const trimmedScope = scopeSuffix.trim();
  if (!trimmedScope) return trimmed;
  if (trimmed.endsWith(trimmedScope)) {
    return trimmed.slice(0, trimmed.length - trimmedScope.length).trim();
  }
  return trimmed;
}

function readBankEntry(
  rawConfig: Record<string, unknown>,
  bankId: string,
): Record<string, unknown> | null {
  if (!isRecord(rawConfig.banks)) return null;
  const entry = rawConfig.banks[bankId];
  return isRecord(entry) ? entry : null;
}

function findCustomPageConfigEntry(
  bankEntry: Record<string, unknown> | null,
  pageName: string,
): { readonly key: string; readonly value: Record<string, unknown> } | null {
  if (!bankEntry || !isRecord(bankEntry.customPages)) return null;
  const exact = bankEntry.customPages[pageName];
  if (isRecord(exact)) return { key: pageName, value: exact };
  const targetLower = pageName.trim().toLowerCase();
  for (const [k, v] of Object.entries(bankEntry.customPages)) {
    if (k.trim().toLowerCase() === targetLower && isRecord(v)) {
      return { key: k, value: v };
    }
  }
  return null;
}

export function extractConsultScenarioFromToolGuide(
  toolGuideExtra: string | null | undefined,
  pageName: string,
): string {
  if (!toolGuideExtra) return "";
  const targetLower = pageName.trim().toLowerCase();
  for (const line of toolGuideExtra.split(/\r?\n/u)) {
    const match = ROUTE_LINE_RE.exec(line);
    if (match?.[1] && match[2] && match[2].trim().toLowerCase() === targetLower) {
      return match[1].trim();
    }
  }
  return "";
}

export function updateToolGuideExtraRouting(
  existing: string | null | undefined,
  options: {
    readonly oldName?: string | null;
    readonly newName?: string | null;
    readonly scenario: string;
  },
): string | undefined {
  const oldLower = options.oldName?.trim().toLowerCase() || null;
  const newName = options.newName?.trim() || "";
  const newLower = newName.toLowerCase() || null;
  const scenario = options.scenario.trim();

  const matchesTarget = (pageName: string): boolean => {
    const lower = pageName.trim().toLowerCase();
    return (oldLower !== null && lower === oldLower) || (newLower !== null && lower === newLower);
  };

  const lines = existing ? existing.replace(/\r\n?/gu, "\n").split("\n") : [];
  const formattedLine = scenario && newName ? `- ${scenario} → 先读「${newName}」` : null;

  let replaced = false;
  let lastRouteLineIndex = -1;
  const nextLines: string[] = [];

  for (const line of lines) {
    const match = ROUTE_LINE_RE.exec(line);
    if (match?.[2] && matchesTarget(match[2])) {
      if (formattedLine && !replaced) {
        nextLines.push(formattedLine);
        lastRouteLineIndex = nextLines.length - 1;
        replaced = true;
      }
      continue;
    }
    nextLines.push(line);
    if (match) {
      lastRouteLineIndex = nextLines.length - 1;
    }
  }

  if (formattedLine && !replaced) {
    const hasMeaningfulContent = nextLines.some((line) => line.trim().length > 0);
    if (!hasMeaningfulContent) {
      nextLines.length = 0;
      nextLines.push(DEFAULT_TOOL_GUIDE_HEADER, formattedLine);
    } else if (lastRouteLineIndex >= 0) {
      nextLines.splice(lastRouteLineIndex + 1, 0, formattedLine);
    } else {
      nextLines.push(formattedLine);
    }
  }

  while (nextLines.length > 0 && nextLines[nextLines.length - 1]?.trim() === "") {
    nextLines.pop();
  }
  const nonEmpty = nextLines.filter((line) => line.trim().length > 0);
  if (
    nonEmpty.length === 0 ||
    (nonEmpty.length === 1 && nonEmpty[0]?.trim() === DEFAULT_TOOL_GUIDE_HEADER)
  ) {
    return undefined;
  }
  return nextLines.join("\n");
}

function isScratchWorkspace(workspaceRoot: string, homeDir: string, t3StateDir: string): boolean {
  const scratchRoots = [
    path.resolve(homeDir, ".t3", "scratch"),
    path.resolve(t3StateDir, "scratch"),
  ];
  return scratchRoots.some((root) => isWithinDir(workspaceRoot, root));
}

function resolveT3WorktreesRoot(homeDir: string, t3StateDir: string): string {
  const defaultRoot = path.resolve(homeDir, ".t3", "worktrees");
  try {
    const rawText = readFileSync(path.join(t3StateDir, "settings.json"), "utf8");
    const parsed: unknown = JSON.parse(rawText);
    if (isRecord(parsed) && typeof parsed.worktreesDirectory === "string") {
      const configured = parsed.worktreesDirectory.trim();
      if (configured.length > 0) {
        const expanded =
          configured === "~" || configured.startsWith("~/")
            ? path.join(homeDir, configured.slice(1))
            : configured;
        if (path.isAbsolute(expanded)) {
          const resolved = path.resolve(expanded);
          if (path.dirname(resolved) !== resolved) {
            return resolved;
          }
        }
      }
    }
  } catch {
    // Fall back to default T3 worktrees directory when settings.json is absent or unreadable.
  }
  return defaultRoot;
}

function findExternalFolderPaths(
  workspaceRoot: string,
  repoPaths: readonly string[],
  homeDir: string,
): readonly string[] {
  const externalSet = new Set<string>();
  for (const rawPath of repoPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) continue;
    const expanded = expandHomeDir(trimmed, homeDir);
    if (!path.isAbsolute(expanded)) continue;
    if (!isWithinDir(expanded, workspaceRoot)) {
      externalSet.add(expanded);
    }
  }
  return [...externalSet].toSorted();
}

function readConfigObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("hindsight_config_error", `无法读取 Hindsight 配置：${message}`, 500);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 不是合法的 JSON，请先修复该文件。",
      500,
    );
  }
  if (!isRecord(parsed)) {
    throw new SidecarError(
      "hindsight_config_error",
      "~/.hindsight/coding-agent.json 顶层必须是 JSON 对象。",
      500,
    );
  }
  return { ...parsed };
}

function writeConfigObjectAtomic(configPath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${configPath}.tmp.${String(process.pid)}.${String(Date.now())}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, configPath);
    chmodSync(configPath, 0o600);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("hindsight_config_error", `写入 Hindsight 配置失败：${message}`, 500);
  }
}

function findMappedEntry(
  mapPathToBank: Record<string, string>,
  targetPath: string,
  homeDir: string,
): { readonly key: string; readonly bankId: string } | null {
  for (const [key, value] of Object.entries(mapPathToBank)) {
    if (expandHomeDir(key, homeDir) === targetPath) {
      return { key, bankId: value };
    }
  }
  return null;
}

function findLongestPrefixMappedBank(
  mapPathToBank: Record<string, string>,
  targetPath: string,
  homeDir: string,
): string | null {
  let best: { readonly len: number; readonly bankId: string } | null = null;
  for (const [key, value] of Object.entries(mapPathToBank)) {
    const base = expandHomeDir(key, homeDir);
    if (isWithinDir(targetPath, base) && (!best || base.length > best.len)) {
      best = { len: base.length, bankId: value };
    }
  }
  return best?.bankId ?? null;
}

function readStringMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(raw)) return result;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim().length > 0) {
      result[k] = v.trim();
    }
  }
  return result;
}

function readBankRetainTags(rawConfig: Record<string, unknown>, bankId: string): string[] {
  if (!isRecord(rawConfig.banks)) return [];
  const entry = rawConfig.banks[bankId];
  if (!isRecord(entry) || !Array.isArray(entry.retainTags)) return [];
  return entry.retainTags.filter(
    (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
  );
}

function ensureBankRetainTag(rawConfig: Record<string, unknown>, bankId: string): void {
  const banks: Record<string, unknown> = isRecord(rawConfig.banks) ? { ...rawConfig.banks } : {};
  const existing = isRecord(banks[bankId]) ? { ...banks[bankId] } : {};
  const currentTags = Array.isArray(existing.retainTags)
    ? existing.retainTags.filter(
        (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
      )
    : [];
  if (!currentTags.includes(PROJECT_RETAIN_TAG)) {
    currentTags.push(PROJECT_RETAIN_TAG);
  }
  existing.retainTags = currentTags;
  banks[bankId] = existing;
  rawConfig.banks = banks;
}

function cleanupDefaultBankEntryIfUnused(
  rawConfig: Record<string, unknown>,
  mapPathToBank: Record<string, string>,
  bankId: string,
): void {
  const stillReferenced = Object.values(mapPathToBank).some((value) => value === bankId);
  if (stillReferenced) return;
  if (!isRecord(rawConfig.banks)) return;
  const entry = rawConfig.banks[bankId];
  if (!isRecord(entry)) return;
  const keys = Object.keys(entry);
  if (
    keys.length === 1 &&
    keys[0] === "retainTags" &&
    Array.isArray(entry.retainTags) &&
    entry.retainTags.length === 1 &&
    entry.retainTags[0] === PROJECT_RETAIN_TAG
  ) {
    const banks: Record<string, unknown> = { ...rawConfig.banks };
    delete banks[bankId];
    if (Object.keys(banks).length === 0) {
      delete rawConfig.banks;
    } else {
      rawConfig.banks = banks;
    }
  }
}

const MENTAL_MODEL_FETCH_CONCURRENCY = 6;
const PAGE_SEARCH_QUERY_MAX_LEN = 500;
const OVERLAP_SCORE_THRESHOLD = 0.7;

function splitDiffLines(text: string): string[] {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (normalized.length === 0) return [];
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeUnifiedDiff(oldText: string, newText: string, contextLines = 3): string {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
  if (
    oldLines.length === newLines.length &&
    oldLines.every((line, idx) => line === newLines[idx])
  ) {
    return "";
  }

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  type DiffOp = { readonly kind: "equal" | "del" | "add"; readonly text: string };
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: "equal", text: oldLines[i] ?? "" });
  }

  const m = oldMid.length;
  const n = newMid.length;
  if (m * n <= 400_000) {
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) {
          dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
        } else {
          const down = dp[(i + 1) * stride + j] ?? 0;
          const right = dp[i * stride + (j + 1)] ?? 0;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        ops.push({ kind: "equal", text: oldMid[i] ?? "" });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
        ops.push({ kind: "del", text: oldMid[i] ?? "" });
        i += 1;
      } else {
        ops.push({ kind: "add", text: newMid[j] ?? "" });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", text: oldMid[i] ?? "" });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "add", text: newMid[j] ?? "" });
      j += 1;
    }
  } else {
    for (const line of oldMid) ops.push({ kind: "del", text: line });
    for (const line of newMid) ops.push({ kind: "add", text: line });
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    ops.push({ kind: "equal", text: oldLines[i] ?? "" });
  }

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]?.kind !== "equal") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return "";

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out: string[] = [];
  for (const hunk of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let i = 0; i < hunk.start; i += 1) {
      const kind = ops[i]?.kind;
      if (kind !== "add") oldStart += 1;
      if (kind !== "del") newStart += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const bodyLines: string[] = [];
    for (let i = hunk.start; i <= hunk.end; i += 1) {
      const op = ops[i];
      if (!op) continue;
      if (op.kind === "equal") {
        oldCount += 1;
        newCount += 1;
        bodyLines.push(` ${op.text}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        bodyLines.push(`-${op.text}`);
      } else {
        newCount += 1;
        bodyLines.push(`+${op.text}`);
      }
    }
    out.push(
      `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`,
    );
    out.push(...bodyLines);
  }
  return out.join("\n");
}

function collectAllowedCustomPagesMap(
  filteredNodes: readonly HindsightPageNode[],
  parentFolderPath = "",
  out = new Map<
    string,
    { readonly id: string; readonly name: string; readonly folderPath: string }
  >(),
): Map<string, { readonly id: string; readonly name: string; readonly folderPath: string }> {
  for (const node of filteredNodes) {
    if (node.kind === "folder") {
      const folderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
      collectAllowedCustomPagesMap(node.children, folderPath, out);
      continue;
    }
    out.set(node.id, {
      id: node.id,
      name: node.name,
      folderPath: parentFolderPath,
    });
  }
  return out;
}

function capacityLevelFromRatio(ratio: number | null): ProjectCustomPageCapacityLevel {
  if (ratio === null || ratio < 0.8) return "normal";
  if (ratio < 0.95) return "warning";
  return "critical";
}

function estimateTokensFromText(body: string): number {
  let nonAscii = 0;
  let ascii = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body.charCodeAt(i) > 0x7f) {
      nonAscii += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.max(1, Math.ceil(nonAscii * 0.95 + ascii * 0.28));
}

function computePageCapacity(input: {
  readonly mentalModel?: HindsightMentalModelDetail | null;
  readonly fallbackBody?: string | null;
  readonly fallbackMaxTokens?: number | null;
}): {
  readonly documentTokens: number | null;
  readonly maxTokens: number | null;
  readonly capacityRatio: number | null;
  readonly capacityLevel: ProjectCustomPageCapacityLevel;
  readonly deltaOperationsSkippedCount: number;
} {
  const mentalModel = input.mentalModel ?? null;
  const maxTokens =
    mentalModel?.documentBudget ?? mentalModel?.maxTokens ?? input.fallbackMaxTokens ?? null;
  const bodyText =
    typeof input.fallbackBody === "string" && input.fallbackBody.trim().length > 0
      ? input.fallbackBody
      : (mentalModel?.content ?? "");
  const documentTokens =
    mentalModel?.documentTokens !== null && mentalModel?.documentTokens !== undefined
      ? mentalModel.documentTokens
      : bodyText.trim().length > 0
        ? estimateTokensFromText(bodyText)
        : null;
  const capacityRatio =
    documentTokens !== null && maxTokens !== null && maxTokens > 0
      ? documentTokens / maxTokens
      : null;
  const capacityLevel: ProjectCustomPageCapacityLevel =
    capacityRatio === null || capacityRatio < 0.8
      ? "normal"
      : capacityRatio < 0.95
        ? "warning"
        : "critical";
  return {
    documentTokens,
    maxTokens,
    capacityRatio,
    capacityLevel,
    deltaOperationsSkippedCount: mentalModel?.deltaOperationsSkippedCount ?? 0,
  };
}

function collectMentalModelIds(nodes: readonly HindsightPageNode[], out: Set<string>): void {
  for (const node of nodes) {
    if (node.kind === "folder") {
      collectMentalModelIds(node.children, out);
      continue;
    }
    if (node.mentalModelId) {
      out.add(node.mentalModelId);
    }
  }
}

async function fetchMentalModelsMap(
  hindsight: HindsightClient,
  bankId: string,
  nodes: readonly HindsightPageNode[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, HindsightMentalModelDetail>> {
  const idSet = new Set<string>();
  collectMentalModelIds(nodes, idSet);
  const ids = [...idSet];
  const map = new Map<string, HindsightMentalModelDetail>();
  if (ids.length === 0) return map;

  let cursor = 0;
  const workerCount = Math.min(MENTAL_MODEL_FETCH_CONCURRENCY, ids.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < ids.length) {
      if (signal?.aborted) return;
      const id = ids[cursor];
      cursor += 1;
      if (!id) continue;
      try {
        const model = await hindsight.getMentalModel(bankId, id, signal);
        if (model) map.set(id, model);
      } catch {
        // Degrade gracefully when individual mental-model metadata cannot be loaded.
      }
    }
  });
  await Promise.all(workers);
  return map;
}

function summarizeCustomPageNode(
  node: HindsightPageNode,
  rawConfig: Record<string, unknown>,
  bankId: string,
  folderPath: string,
  mentalModel?: HindsightMentalModelDetail | null,
  fallbackMaxTokens?: number | null,
): ProjectCustomPageSummary {
  const bankEntry = readBankEntry(rawConfig, bankId);
  // Only root-level pages are stored in coding-agent.json customPages.
  const cfgPage = node.parentId === null ? findCustomPageConfigEntry(bankEntry, node.name) : null;
  const scopeSuffix = resolveConfiguredPageScope(rawConfig, bankId);
  const configuredSourceQuery =
    cfgPage && typeof cfgPage.value.source_query === "string"
      ? cfgPage.value.source_query.trim()
      : "";
  const sourceQuery = configuredSourceQuery || stripPageScopeSuffix(node.description, scopeSuffix);
  const toolGuideExtra =
    bankEntry && typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
  const consultScenario = extractConsultScenarioFromToolGuide(toolGuideExtra, node.name);
  const capacity = computePageCapacity({
    mentalModel: mentalModel ?? null,
    fallbackMaxTokens: fallbackMaxTokens ?? null,
  });

  return {
    id: node.id,
    mentalModelId: node.mentalModelId,
    name: node.name,
    parentId: node.parentId,
    folderPath,
    sourceQuery,
    consultScenario,
    tags: node.tags,
    isStale: node.isStale,
    lastRefreshedAt: node.timestamp,
    lastRefreshFailedAt: node.lastRefreshFailedAt,
    refreshCron: node.trigger?.refreshCron ?? null,
    ...capacity,
  };
}

function buildCustomTreeAndFlatPages(
  filteredNodes: readonly HindsightPageNode[],
  rawConfig: Record<string, unknown>,
  bankId: string,
  mentalModelsById: ReadonlyMap<string, HindsightMentalModelDetail>,
  parentFolderPath = "",
  flatOut: ProjectCustomPageSummary[] = [],
): {
  readonly tree: readonly ProjectCustomTreeNode[];
  readonly pages: readonly ProjectCustomPageSummary[];
} {
  const tree: ProjectCustomTreeNode[] = [];
  for (const node of filteredNodes) {
    if (node.kind === "folder") {
      const folderPath = parentFolderPath ? `${parentFolderPath}/${node.name}` : node.name;
      const nested = buildCustomTreeAndFlatPages(
        node.children,
        rawConfig,
        bankId,
        mentalModelsById,
        folderPath,
        flatOut,
      );
      tree.push({
        kind: "folder",
        id: node.id,
        name: node.name,
        parentId: node.parentId,
        folderPath,
        timestamp: node.timestamp,
        children: nested.tree,
      });
      continue;
    }
    const mentalModel = node.mentalModelId
      ? (mentalModelsById.get(node.mentalModelId) ?? null)
      : null;
    const summary = summarizeCustomPageNode(node, rawConfig, bankId, parentFolderPath, mentalModel);
    flatOut.push(summary);
    tree.push({
      kind: "page",
      ...summary,
    });
  }
  return { tree, pages: flatOut };
}

export class ProjectMemoryService {
  readonly #configPath: string;
  readonly #homeDir: string;
  readonly #t3StateDir: string;
  readonly #hindsight: HindsightClient | null;
  #configLock: Promise<unknown> = Promise.resolve();

  constructor(options: ProjectMemoryServiceOptions = {}) {
    this.#homeDir = (options.homeDir ?? os.homedir()).replace(/\/+$/u, "");
    this.#configPath =
      options.configPath ?? path.join(this.#homeDir, ".hindsight", "coding-agent.json");
    this.#t3StateDir = options.t3StateDir ?? path.join(this.#homeDir, ".t3", "userdata");
    this.#hindsight = options.hindsight ?? null;
  }

  #requireHindsight(): HindsightClient {
    if (!this.#hindsight) {
      throw new SidecarError("service_unavailable", "Hindsight 客户端未配置。", 503);
    }
    return this.#hindsight;
  }

  #withConfigLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#configLock.then(operation, operation);
    this.#configLock = next.catch(() => {});
    return next;
  }

  #resolveBankId(
    input: { readonly bankId?: string | null; readonly workspaceRoot?: string | null },
    rawConfig: Record<string, unknown>,
    options: { readonly allowUnbound?: boolean } = {},
  ): string | null {
    if (input.bankId && input.bankId.trim().length > 0) {
      return validateBankId(input.bankId);
    }
    if (input.workspaceRoot && input.workspaceRoot.trim().length > 0) {
      const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      const mapped = findLongestPrefixMappedBank(mapPathToBank, normalizedRoot, this.#homeDir);
      if (mapped) return mapped;
      const resolved = this.#hindsight?.resolveBankForCwd(normalizedRoot) ?? null;
      if (resolved) return resolved;
      if (options.allowUnbound) return null;
      throw new SidecarError(
        "invalid_request",
        "该项目尚未绑定记忆库，请先启用统一项目记忆库。",
        400,
      );
    }
    if (options.allowUnbound) return null;
    throw new SidecarError("invalid_request", '"bankId" or "workspaceRoot" is required.', 400);
  }

  async getProjectStatus(input: {
    readonly workspaceRoot: string;
    readonly repoPaths?: readonly string[];
  }): Promise<ProjectMemoryStatusResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const isScratch = isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir);
    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));
    const defaultBankId = defaultBankIdForWorkspace(normalizedRoot);

    const rawConfig = readConfigObject(this.#configPath);
    const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
    const rootEntry = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
    const worktreeEntry = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);

    const bound = !isScratch && rootEntry !== null;
    const bankId = bound ? rootEntry.bankId : null;
    const worktreeMapped =
      bankId !== null && worktreeEntry !== null && worktreeEntry.bankId === bankId;
    const retainTags = bankId !== null ? readBankRetainTags(rawConfig, bankId) : [];
    const externalFolderPaths = findExternalFolderPaths(
      normalizedRoot,
      input.repoPaths ?? [],
      this.#homeDir,
    );

    return {
      workspaceRoot: normalizedRoot,
      isScratch,
      bound,
      bankId,
      defaultBankId,
      worktreePath,
      worktreeMapped,
      retainTags,
      hasExternalFolders: externalFolderPaths.length > 0,
      externalFolderPaths,
    };
  }

  async bindProject(input: ProjectMemoryBindInput): Promise<ProjectMemoryBindResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const isScratch = isScratchWorkspace(normalizedRoot, this.#homeDir, this.#t3StateDir);
    if (isScratch) {
      const status = await this.getProjectStatus({
        workspaceRoot: normalizedRoot,
        ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
      });
      return { changed: false, skippedReason: "scratch", status };
    }

    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));
    const requestedBankId =
      input.bankId && input.bankId.trim().length > 0
        ? validateBankId(input.bankId)
        : defaultBankIdForWorkspace(normalizedRoot);

    const writeOutcome = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      const existingRoot = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
      const existingWorktree = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);

      if (input.ensureMode === true && existingRoot !== null) {
        return { changed: false, skippedReason: "already_mapped" as const };
      }

      const previousBankId = existingRoot?.bankId ?? null;
      if (existingRoot && existingRoot.key !== normalizedRoot) {
        delete mapPathToBank[existingRoot.key];
      }
      mapPathToBank[normalizedRoot] = requestedBankId;

      const worktreeBelongsToAnotherBank =
        existingWorktree !== null &&
        existingWorktree.bankId !== requestedBankId &&
        existingWorktree.bankId !== previousBankId;

      if (!(input.ensureMode === true && worktreeBelongsToAnotherBank)) {
        if (existingWorktree && existingWorktree.key !== worktreePath) {
          delete mapPathToBank[existingWorktree.key];
        }
        mapPathToBank[worktreePath] = requestedBankId;
      }

      rawConfig.mapPathToBank = mapPathToBank;
      ensureBankRetainTag(rawConfig, requestedBankId);

      if (previousBankId && previousBankId !== requestedBankId) {
        cleanupDefaultBankEntryIfUnused(rawConfig, mapPathToBank, previousBankId);
      }

      writeConfigObjectAtomic(this.#configPath, rawConfig);
      return { changed: true, skippedReason: null };
    });

    const status = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
    });
    return {
      changed: writeOutcome.changed,
      skippedReason: writeOutcome.skippedReason,
      status,
    };
  }

  async unbindProject(input: {
    readonly workspaceRoot: string;
    readonly repoPaths?: readonly string[];
  }): Promise<ProjectMemoryUnbindResponse> {
    const normalizedRoot = normalizeAbsoluteWorkspaceRoot(input.workspaceRoot, this.#homeDir);
    const worktreesRoot = resolveT3WorktreesRoot(this.#homeDir, this.#t3StateDir);
    const worktreePath = path.join(worktreesRoot, path.basename(normalizedRoot));

    const writeOutcome = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const mapPathToBank = readStringMap(rawConfig.mapPathToBank);
      const existingRoot = findMappedEntry(mapPathToBank, normalizedRoot, this.#homeDir);
      if (existingRoot === null) {
        return { changed: false, removedBankId: null };
      }
      const removedBankId = existingRoot.bankId;
      delete mapPathToBank[existingRoot.key];

      const existingWorktree = findMappedEntry(mapPathToBank, worktreePath, this.#homeDir);
      if (existingWorktree && existingWorktree.bankId === removedBankId) {
        delete mapPathToBank[existingWorktree.key];
      }

      if (Object.keys(mapPathToBank).length === 0) {
        delete rawConfig.mapPathToBank;
      } else {
        rawConfig.mapPathToBank = mapPathToBank;
      }
      cleanupDefaultBankEntryIfUnused(rawConfig, mapPathToBank, removedBankId);
      writeConfigObjectAtomic(this.#configPath, rawConfig);
      return { changed: true, removedBankId };
    });

    const status = await this.getProjectStatus({
      workspaceRoot: normalizedRoot,
      ...(input.repoPaths ? { repoPaths: input.repoPaths } : {}),
    });
    return {
      changed: writeOutcome.changed,
      removedBankId: writeOutcome.removedBankId,
      status,
    };
  }

  async listCustomPages(input: {
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<ProjectCustomPagesResponse> {
    const hindsight = this.#requireHindsight();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, { allowUnbound: true });
    if (!bankId) {
      return { bankId: null, tree: [], pages: [] };
    }
    const roots = await hindsight.getPageTree(bankId, input.signal);
    const filtered = filterCustomRawTree(roots);
    const mentalModelsById = await fetchMentalModelsMap(hindsight, bankId, filtered, input.signal);
    const { tree, pages } = buildCustomTreeAndFlatPages(
      filtered,
      rawConfig,
      bankId,
      mentalModelsById,
    );
    return { bankId, tree, pages };
  }

  async getCustomPage(input: {
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly pageId: string;
    readonly signal?: AbortSignal;
  }): Promise<ProjectCustomPageDetail> {
    const hindsight = this.#requireHindsight();
    const pageId = input.pageId.trim();
    if (!pageId) {
      throw new SidecarError("invalid_request", '"pageId" is required.', 400);
    }
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const [page, roots] = await Promise.all([
      hindsight.getPage(bankId, pageId, input.signal),
      hindsight.getPageTree(bankId, input.signal),
    ]);
    if (!page) {
      throw new SidecarError("hindsight_not_found", "自定义知识页不存在。", 404);
    }
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, page.id, "page");
    const treeNode = found?.node ?? null;
    const folderPath = found?.folderPath ?? "";
    const parentId = treeNode?.parentId ?? null;
    const mentalModel = treeNode?.mentalModelId
      ? await hindsight.getMentalModel(bankId, treeNode.mentalModelId, input.signal)
      : null;

    const bankEntry = readBankEntry(rawConfig, bankId);
    const cfgPage = parentId === null ? findCustomPageConfigEntry(bankEntry, page.name) : null;
    const scopeSuffix = resolveConfiguredPageScope(rawConfig, bankId);
    const configuredSourceQuery =
      cfgPage && typeof cfgPage.value.source_query === "string"
        ? cfgPage.value.source_query.trim()
        : "";
    const sourceQuery =
      configuredSourceQuery ||
      stripPageScopeSuffix(mentalModel?.sourceQuery ?? page.description, scopeSuffix);
    const toolGuideExtra =
      bankEntry && typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
    const consultScenario = extractConsultScenarioFromToolGuide(toolGuideExtra, page.name);

    const capacity = computePageCapacity({
      mentalModel,
      fallbackBody: page.body,
    });

    return {
      bankId,
      id: page.id,
      mentalModelId: treeNode?.mentalModelId ?? mentalModel?.id ?? null,
      name: page.name,
      parentId,
      folderPath,
      sourceQuery,
      consultScenario,
      tags: mentalModel?.tags ?? treeNode?.tags ?? page.tags,
      isStale: mentalModel?.isStale ?? treeNode?.isStale ?? false,
      lastRefreshedAt: mentalModel?.lastRefreshedAt ?? treeNode?.timestamp ?? page.timestamp,
      lastRefreshFailedAt:
        mentalModel?.lastRefreshFailedAt ?? treeNode?.lastRefreshFailedAt ?? null,
      refreshCron: mentalModel?.trigger?.refreshCron ?? treeNode?.trigger?.refreshCron ?? null,
      ...capacity,
      body: page.body,
      markdown: page.markdown,
      createdAt: mentalModel?.createdAt ?? null,
      lastFullRefreshedAt: mentalModel?.lastFullRefreshedAt ?? null,
    };
  }

  async createCustomPage(
    input: ProjectCustomPageCreateInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly page: ProjectCustomPageSummary;
    readonly operationId: string | null;
  }> {
    const hindsight = this.#requireHindsight();
    const name = validateCustomPageName(input.name);
    const sourceQuery = validateSourceQuery(input.sourceQuery);
    const consultScenario = validateConsultScenario(input.consultScenario);
    const tags = normalizePageTags(input.tags);
    const maxTokens = validatePageMaxTokens(input.maxTokens);
    const parentId =
      typeof input.parentId === "string" && input.parentId.trim().length > 0
        ? input.parentId.trim()
        : null;

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    let folderPath = "";
    if (parentId !== null) {
      const roots = await hindsight.getPageTree(bankId, signal);
      const filtered = filterCustomRawTree(roots);
      const targetFolder = findCustomNodeById(filtered, parentId, "folder");
      if (!targetFolder) {
        throw new SidecarError("invalid_request", "目标文件夹不存在或不可用。", 400);
      }
      folderPath = targetFolder.folderPath;
    }

    const scopeSuffix = resolveConfiguredPageScope(previewConfig, bankId);
    const scopedSourceQuery = `${sourceQuery}${scopeSuffix}`;
    const refreshCron = resolveHourlyHashedCron(bankId, name);

    const created = await hindsight.createPage(
      bankId,
      {
        name,
        source_query: scopedSourceQuery,
        ...(parentId !== null ? { parent_id: parentId } : {}),
        tags,
        max_tokens: maxTokens,
        trigger: {
          fact_types: ["world", "experience", "observation"],
          tags_match: "all",
          refresh_cron: refreshCron,
        },
      },
      signal,
    );

    const writeCustomPages = parentId === null;
    if (writeCustomPages || consultScenario.length > 0) {
      await this.#withConfigLock(() => {
        const rawConfig = readConfigObject(this.#configPath);
        const banks: Record<string, unknown> = isRecord(rawConfig.banks)
          ? { ...rawConfig.banks }
          : {};
        const bankEntry: Record<string, unknown> = isRecord(banks[bankId])
          ? { ...banks[bankId] }
          : {};

        // Only root-level custom pages belong in coding-agent.json customPages;
        // deepen.js seedPages only inspects root nodes and would duplicate folder-nested pages.
        if (writeCustomPages) {
          const customPages: Record<string, unknown> = isRecord(bankEntry.customPages)
            ? { ...bankEntry.customPages }
            : {};
          const existingCfg = findCustomPageConfigEntry(bankEntry, name);
          if (existingCfg && existingCfg.key !== name) {
            delete customPages[existingCfg.key];
          }
          customPages[name] = {
            source_query: sourceQuery,
            ...(tags.length > 0 ? { tags } : {}),
          };
          bankEntry.customPages = customPages;
        }

        if (consultScenario.length > 0) {
          const existingGuide =
            typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
          const nextGuide = updateToolGuideExtraRouting(existingGuide, {
            newName: name,
            scenario: consultScenario,
          });
          if (nextGuide !== undefined) {
            bankEntry.toolGuideExtra = nextGuide;
          }
        }

        banks[bankId] = bankEntry;
        rawConfig.banks = banks;
        writeConfigObjectAtomic(this.#configPath, rawConfig);
      });
    }

    return {
      page: {
        id: created.pageId,
        mentalModelId: created.mentalModelId,
        name,
        parentId,
        folderPath,
        sourceQuery,
        consultScenario,
        tags,
        isStale: false,
        lastRefreshedAt: null,
        lastRefreshFailedAt: null,
        refreshCron,
        documentTokens: null,
        maxTokens,
        capacityRatio: null,
        capacityLevel: "normal",
        deltaOperationsSkippedCount: 0,
      },
      operationId: created.operationId,
    };
  }

  async updateCustomPage(
    input: ProjectCustomPageUpdateInput,
    signal?: AbortSignal,
  ): Promise<{ readonly page: ProjectCustomPageSummary }> {
    const hindsight = this.#requireHindsight();
    const pageId = input.pageId.trim();
    if (!pageId) {
      throw new SidecarError("invalid_request", '"pageId" is required.', 400);
    }

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const foundCurrent = findCustomNodeById(filtered, pageId, "page");
    if (!foundCurrent) {
      throw new SidecarError("hindsight_not_found", "自定义知识页不存在或不可编辑。", 404);
    }
    const currentNode = foundCurrent.node;

    const oldName = currentNode.name;
    const wasAtRoot = currentNode.parentId === null;
    const requestedParentId =
      input.parentId === undefined
        ? currentNode.parentId
        : typeof input.parentId === "string" && input.parentId.trim().length > 0
          ? input.parentId.trim()
          : null;

    let nextFolderPath = foundCurrent.folderPath;
    if (input.parentId !== undefined) {
      if (requestedParentId === null) {
        nextFolderPath = "";
      } else {
        const targetFolder = findCustomNodeById(filtered, requestedParentId, "folder");
        if (!targetFolder) {
          throw new SidecarError("invalid_request", "目标文件夹不存在或不可用。", 400);
        }
        nextFolderPath = targetFolder.folderPath;
      }
    }

    const bankEntryPreview = readBankEntry(previewConfig, bankId);
    const existingCfgPreview = wasAtRoot
      ? findCustomPageConfigEntry(bankEntryPreview, oldName)
      : null;
    const scopeSuffix = resolveConfiguredPageScope(previewConfig, bankId);
    const existingCleanQuery =
      (existingCfgPreview && typeof existingCfgPreview.value.source_query === "string"
        ? existingCfgPreview.value.source_query.trim()
        : "") || stripPageScopeSuffix(currentNode.description, scopeSuffix);
    const existingGuidePreview =
      bankEntryPreview && typeof bankEntryPreview.toolGuideExtra === "string"
        ? bankEntryPreview.toolGuideExtra
        : null;
    const existingScenario = extractConsultScenarioFromToolGuide(existingGuidePreview, oldName);

    const nextName = input.name !== undefined ? validateCustomPageName(input.name) : oldName;
    const nextSourceQuery =
      input.sourceQuery !== undefined
        ? validateSourceQuery(input.sourceQuery)
        : validateSourceQuery(existingCleanQuery);
    const nextScenario =
      input.consultScenario !== undefined
        ? validateConsultScenario(input.consultScenario)
        : existingScenario;
    const nextTags =
      input.tags !== undefined ? normalizePageTags(input.tags) : [...currentNode.tags];
    const nextMaxTokens =
      input.maxTokens !== undefined ? validatePageMaxTokens(input.maxTokens) : undefined;

    const scopedSourceQuery = `${nextSourceQuery}${scopeSuffix}`;
    const renamed = nextName !== oldName;
    const nextRefreshCron = renamed ? resolveHourlyHashedCron(bankId, nextName) : undefined;
    const isNowAtRoot = requestedParentId === null;

    const updatedNode = await hindsight.updatePageNode(
      bankId,
      pageId,
      {
        name: nextName,
        source_query: scopedSourceQuery,
        tags: nextTags,
        ...(input.parentId !== undefined ? { parent_id: requestedParentId } : {}),
        ...(nextMaxTokens !== undefined ? { max_tokens: nextMaxTokens } : {}),
        ...(nextRefreshCron !== undefined ? { trigger: { refresh_cron: nextRefreshCron } } : {}),
      },
      signal,
    );

    const finalConfig = await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      const banks: Record<string, unknown> = isRecord(rawConfig.banks)
        ? { ...rawConfig.banks }
        : {};
      const bankEntry: Record<string, unknown> = isRecord(banks[bankId])
        ? { ...banks[bankId] }
        : {};

      // Maintain coding-agent.json customPages strictly for root-level pages.
      if (isNowAtRoot) {
        const customPages: Record<string, unknown> = isRecord(bankEntry.customPages)
          ? { ...bankEntry.customPages }
          : {};
        const existingOldCfg = wasAtRoot ? findCustomPageConfigEntry(bankEntry, oldName) : null;
        const existingPrevCfg =
          wasAtRoot && input.previousName
            ? findCustomPageConfigEntry(bankEntry, input.previousName)
            : null;
        const existingNewCfg = findCustomPageConfigEntry(bankEntry, nextName);
        const baseEntry: Record<string, unknown> = {
          ...(existingOldCfg?.value ?? existingPrevCfg?.value ?? existingNewCfg?.value),
        };
        if (existingOldCfg) delete customPages[existingOldCfg.key];
        if (existingPrevCfg) delete customPages[existingPrevCfg.key];
        if (existingNewCfg && existingNewCfg.key !== nextName) {
          delete customPages[existingNewCfg.key];
        }
        baseEntry.source_query = nextSourceQuery;
        if (nextTags.length > 0) {
          baseEntry.tags = nextTags;
        } else {
          delete baseEntry.tags;
        }
        customPages[nextName] = baseEntry;
        bankEntry.customPages = customPages;
      } else if (wasAtRoot && isRecord(bankEntry.customPages)) {
        // Moved from root into a folder: remove from customPages so plugin won't recreate at root.
        const customPages: Record<string, unknown> = { ...bankEntry.customPages };
        const existingOldCfg = findCustomPageConfigEntry(bankEntry, oldName);
        if (existingOldCfg) delete customPages[existingOldCfg.key];
        if (input.previousName) {
          const existingPrevCfg = findCustomPageConfigEntry(bankEntry, input.previousName);
          if (existingPrevCfg) delete customPages[existingPrevCfg.key];
        }
        if (Object.keys(customPages).length === 0) {
          delete bankEntry.customPages;
        } else {
          bankEntry.customPages = customPages;
        }
      }

      const existingGuide =
        typeof bankEntry.toolGuideExtra === "string" ? bankEntry.toolGuideExtra : null;
      const nextGuide = updateToolGuideExtraRouting(existingGuide, {
        oldName,
        newName: nextName,
        scenario: nextScenario,
      });
      if (nextGuide !== undefined) {
        bankEntry.toolGuideExtra = nextGuide;
      } else {
        delete bankEntry.toolGuideExtra;
      }

      banks[bankId] = bankEntry;
      rawConfig.banks = banks;
      writeConfigObjectAtomic(this.#configPath, rawConfig);
      return rawConfig;
    });

    let updatedMentalModel: HindsightMentalModelDetail | null = null;
    if (updatedNode.mentalModelId) {
      try {
        updatedMentalModel = await hindsight.getMentalModel(
          bankId,
          updatedNode.mentalModelId,
          signal,
        );
      } catch {
        // Ignore non-critical metadata refresh errors.
      }
    }

    return {
      page: summarizeCustomPageNode(
        {
          ...updatedNode,
          parentId: requestedParentId,
        },
        finalConfig,
        bankId,
        nextFolderPath,
        updatedMentalModel,
        nextMaxTokens ?? null,
      ),
    };
  }

  async deleteCustomPage(
    input: ProjectCustomPageDeleteInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly deleted: true;
    readonly pageId: string;
    readonly name: string | null;
  }> {
    const hindsight = this.#requireHindsight();
    const pageId = input.pageId.trim();
    if (!pageId) {
      throw new SidecarError("invalid_request", '"pageId" is required.', 400);
    }

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, pageId, "page");
    if (!found) {
      throw new SidecarError("hindsight_not_found", "自定义知识页不存在或不可删除。", 404);
    }
    const currentNode = found.node;
    const targetName = currentNode.name;
    const wasAtRoot = currentNode.parentId === null;
    const survivingNames = new Set<string>();
    collectSurvivingPageNames(filtered, pageId, survivingNames);

    await hindsight.deletePageNode(bankId, pageId, signal);

    await this.#withConfigLock(() => {
      const rawConfig = readConfigObject(this.#configPath);
      if (!isRecord(rawConfig.banks) || !isRecord(rawConfig.banks[bankId])) {
        return;
      }
      const banks: Record<string, unknown> = { ...rawConfig.banks };
      const existingBankEntry = banks[bankId];
      if (!isRecord(existingBankEntry)) return;
      const bankEntry: Record<string, unknown> = { ...existingBankEntry };

      if (wasAtRoot && isRecord(bankEntry.customPages)) {
        const customPages: Record<string, unknown> = { ...bankEntry.customPages };
        const matched = findCustomPageConfigEntry(bankEntry, targetName);
        if (matched) delete customPages[matched.key];
        if (input.name) {
          const matchedArg = findCustomPageConfigEntry(bankEntry, input.name);
          if (matchedArg) delete customPages[matchedArg.key];
        }
        if (Object.keys(customPages).length === 0) {
          delete bankEntry.customPages;
        } else {
          bankEntry.customPages = customPages;
        }
      }

      if (
        typeof bankEntry.toolGuideExtra === "string" &&
        !survivingNames.has(targetName.trim().toLowerCase())
      ) {
        const nextGuide = updateToolGuideExtraRouting(bankEntry.toolGuideExtra, {
          oldName: targetName,
          newName: input.name ?? targetName,
          scenario: "",
        });
        if (nextGuide !== undefined) {
          bankEntry.toolGuideExtra = nextGuide;
        } else {
          delete bankEntry.toolGuideExtra;
        }
      }

      banks[bankId] = bankEntry;
      rawConfig.banks = banks;
      writeConfigObjectAtomic(this.#configPath, rawConfig);
    });

    return { deleted: true, pageId, name: targetName };
  }

  async refreshCustomPage(
    input: ProjectCustomPageRefreshInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly operationId: string;
    readonly status: string;
    readonly mentalModelId: string;
  }> {
    const hindsight = this.#requireHindsight();
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    let mentalModelId = input.mentalModelId?.trim() || "";
    if (!mentalModelId) {
      const pageId = input.pageId?.trim() || "";
      if (!pageId) {
        throw new SidecarError("invalid_request", '"pageId" or "mentalModelId" is required.', 400);
      }
      const roots = await hindsight.getPageTree(bankId, signal);
      const filtered = filterCustomRawTree(roots);
      const found = findCustomNodeById(filtered, pageId, "page");
      if (!found?.node.mentalModelId) {
        throw new SidecarError(
          "hindsight_not_found",
          "自定义知识页不存在或缺少底层心智模型。",
          404,
        );
      }
      mentalModelId = found.node.mentalModelId;
    }

    const mode = input.mode === undefined ? "full" : input.mode;
    const result = await hindsight.refreshMentalModel(bankId, mentalModelId, mode, signal);
    return {
      operationId: result.operationId,
      status: result.status,
      mentalModelId,
    };
  }

  async createCustomFolder(
    input: ProjectCustomFolderCreateInput,
    signal?: AbortSignal,
  ): Promise<{ readonly folder: ProjectCustomFolderNode }> {
    const hindsight = this.#requireHindsight();
    const name = validateCustomFolderName(input.name);
    const parentId =
      typeof input.parentId === "string" && input.parentId.trim().length > 0
        ? input.parentId.trim()
        : null;

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    let parentPath = "";
    if (parentId !== null) {
      const roots = await hindsight.getPageTree(bankId, signal);
      const filtered = filterCustomRawTree(roots);
      const parentFolder = findCustomNodeById(filtered, parentId, "folder");
      if (!parentFolder) {
        throw new SidecarError("invalid_request", "目标父文件夹不存在或不可用。", 400);
      }
      parentPath = parentFolder.folderPath;
    }

    const created = await hindsight.createFolder(
      bankId,
      {
        name,
        ...(parentId !== null ? { parentId } : {}),
      },
      signal,
    );

    const folderPath = parentPath ? `${parentPath}/${created.name}` : created.name;
    return {
      folder: {
        kind: "folder",
        id: created.id,
        name: created.name,
        parentId: created.parentId ?? parentId,
        folderPath,
        timestamp: created.timestamp,
        children: [],
      },
    };
  }

  async updateCustomFolder(
    input: ProjectCustomFolderUpdateInput,
    signal?: AbortSignal,
  ): Promise<{ readonly folder: ProjectCustomFolderNode }> {
    const hindsight = this.#requireHindsight();
    const folderId = input.folderId.trim();
    if (!folderId) {
      throw new SidecarError("invalid_request", '"folderId" is required.', 400);
    }

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, folderId, "folder");
    if (!found) {
      throw new SidecarError("hindsight_not_found", "文件夹不存在或不可编辑。", 404);
    }

    const nextName =
      input.name !== undefined ? validateCustomFolderName(input.name) : found.node.name;
    const requestedParentId =
      input.parentId === undefined
        ? found.node.parentId
        : typeof input.parentId === "string" && input.parentId.trim().length > 0
          ? input.parentId.trim()
          : null;

    let parentPath = "";
    if (requestedParentId !== null) {
      if (subtreeContainsNodeId(found.node, requestedParentId)) {
        throw new SidecarError("invalid_request", "不能将文件夹移动到自身或其子文件夹下。", 400);
      }
      const targetParent = findCustomNodeById(filtered, requestedParentId, "folder");
      if (!targetParent) {
        throw new SidecarError("invalid_request", "目标父文件夹不存在或不可用。", 400);
      }
      parentPath = targetParent.folderPath;
    }

    const updated = await hindsight.updatePageNode(
      bankId,
      folderId,
      {
        name: nextName,
        ...(input.parentId !== undefined ? { parent_id: requestedParentId } : {}),
      },
      signal,
    );

    const folderPath = parentPath ? `${parentPath}/${updated.name}` : updated.name;
    return {
      folder: {
        kind: "folder",
        id: updated.id,
        name: updated.name,
        parentId: requestedParentId,
        folderPath,
        timestamp: updated.timestamp,
        children: [],
      },
    };
  }

  async deleteCustomFolder(
    input: ProjectCustomFolderDeleteInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly deleted: true;
    readonly folderId: string;
    readonly name: string;
    readonly deletedPageCount: number;
  }> {
    const hindsight = this.#requireHindsight();
    const folderId = input.folderId.trim();
    if (!folderId) {
      throw new SidecarError("invalid_request", '"folderId" is required.', 400);
    }

    const previewConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, previewConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }

    const roots = await hindsight.getPageTree(bankId, signal);
    const filtered = filterCustomRawTree(roots);
    const found = findCustomNodeById(filtered, folderId, "folder");
    if (!found) {
      throw new SidecarError("hindsight_not_found", "文件夹不存在或不可删除。", 404);
    }

    const deletedPageNames = new Set<string>();
    collectSubtreePageNames(found.node, deletedPageNames);
    const survivingNames = new Set<string>();
    collectSurvivingPageNames(filtered, folderId, survivingNames);

    await hindsight.deletePageNode(bankId, folderId, signal);

    if (deletedPageNames.size > 0) {
      await this.#withConfigLock(() => {
        const rawConfig = readConfigObject(this.#configPath);
        if (!isRecord(rawConfig.banks) || !isRecord(rawConfig.banks[bankId])) {
          return;
        }
        const banks: Record<string, unknown> = { ...rawConfig.banks };
        const existingBankEntry = banks[bankId];
        if (!isRecord(existingBankEntry)) return;
        const bankEntry: Record<string, unknown> = { ...existingBankEntry };
        if (typeof bankEntry.toolGuideExtra !== "string") {
          return;
        }
        let nextGuide: string | undefined = bankEntry.toolGuideExtra;
        for (const pageName of deletedPageNames) {
          if (survivingNames.has(pageName.trim().toLowerCase())) continue;
          nextGuide = updateToolGuideExtraRouting(nextGuide, {
            oldName: pageName,
            newName: pageName,
            scenario: "",
          });
        }
        if (nextGuide !== undefined) {
          bankEntry.toolGuideExtra = nextGuide;
        } else {
          delete bankEntry.toolGuideExtra;
        }
        banks[bankId] = bankEntry;
        rawConfig.banks = banks;
        writeConfigObjectAtomic(this.#configPath, rawConfig);
      });
    }

    return {
      deleted: true,
      folderId,
      name: found.node.name,
      deletedPageCount: deletedPageNames.size,
    };
  }

  async searchCustomPages(input: {
    readonly bankId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly q: string;
    readonly signal?: AbortSignal;
  }): Promise<ProjectCustomPageSearchResponse> {
    const hindsight = this.#requireHindsight();
    const query = input.q.trim();
    if (!query) {
      throw new SidecarError("invalid_request", '"q" is required.', 400);
    }
    if (query.length > PAGE_SEARCH_QUERY_MAX_LEN) {
      throw new SidecarError(
        "invalid_request",
        `测试查询长度不能超过 ${String(PAGE_SEARCH_QUERY_MAX_LEN)} 个字符。`,
        400,
      );
    }
    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig, { allowUnbound: true });
    if (!bankId) {
      return { bankId: null, query, hits: [] };
    }
    const [rawHits, roots] = await Promise.all([
      hindsight.searchPages(bankId, query, 10, input.signal),
      hindsight.getPageTree(bankId, input.signal),
    ]);
    const filtered = filterCustomRawTree(roots);
    const allowedMap = collectAllowedCustomPagesMap(filtered);

    const hits: ProjectCustomPageSearchHit[] = [];
    for (const hit of rawHits) {
      const meta = allowedMap.get(hit.id);
      if (!meta) continue;
      hits.push({
        pageId: meta.id,
        name: meta.name,
        folderPath: meta.folderPath,
        score: hit.score,
        rank: hits.length + 1,
      });
    }
    return { bankId, query, hits };
  }

  async previewCustomPage(
    input: ProjectCustomPagePreviewInput,
    signal?: AbortSignal,
  ): Promise<ProjectCustomPagePreviewResponse> {
    const hindsight = this.#requireHindsight();
    const sourceQuery = validateSourceQuery(input.sourceQuery);
    const name = input.name.trim();
    const tags = normalizePageTags(input.tags);
    const maxTokens = validatePageMaxTokens(input.maxTokens);

    const rawConfig = readConfigObject(this.#configPath);
    const bankId = this.#resolveBankId(input, rawConfig);
    if (!bankId) {
      throw new SidecarError("invalid_request", '"bankId" is required.', 400);
    }
    const scopeSuffix = resolveConfiguredPageScope(rawConfig, bankId);
    const pageId = input.pageId?.trim() || null;

    if (pageId) {
      const [page, roots] = await Promise.all([
        hindsight.getPage(bankId, pageId, signal),
        hindsight.getPageTree(bankId, signal),
      ]);
      const filtered = filterCustomRawTree(roots);
      const foundNode = findCustomNodeById(filtered, pageId, "page");
      const resolvedMentalModelId =
        input.mentalModelId?.trim() || foundNode?.node.mentalModelId || null;

      const bankEntry = readBankEntry(rawConfig, bankId);
      const cfgPage =
        foundNode && foundNode.node.parentId === null
          ? findCustomPageConfigEntry(bankEntry, foundNode.node.name)
          : null;
      let existingCleanQuery =
        (cfgPage && typeof cfgPage.value.source_query === "string"
          ? cfgPage.value.source_query.trim()
          : "") ||
        stripPageScopeSuffix(foundNode?.node.description ?? page?.description ?? null, scopeSuffix);

      if (!existingCleanQuery && resolvedMentalModelId) {
        const existingModel = await hindsight
          .getMentalModel(bankId, resolvedMentalModelId, signal)
          .catch(() => null);
        existingCleanQuery = stripPageScopeSuffix(existingModel?.sourceQuery ?? null, scopeSuffix);
      }

      const sourceQueryUnchanged =
        existingCleanQuery.length > 0 && sourceQuery.trim() === existingCleanQuery.trim();

      if (sourceQueryUnchanged && resolvedMentalModelId) {
        const dryRun = await hindsight.dryRunRefreshMentalModel(
          bankId,
          resolvedMentalModelId,
          signal,
        );
        const currentContent = dryRun.currentContent || (page?.body ?? "");
        const candidateContent = dryRun.previewContent || dryRun.candidateContent;
        const diff = dryRun.diff || computeUnifiedDiff(currentContent, candidateContent);
        const documentTokens =
          dryRun.documentTokens ??
          (candidateContent.trim().length > 0 ? estimateTokensFromText(candidateContent) : 0);
        const capacityRatio = maxTokens > 0 ? documentTokens / maxTokens : null;
        return {
          mode: "edit-diff",
          bankId,
          currentContent,
          candidateContent,
          diff,
          basedOnCount: dryRun.basedOnCount,
          documentTokens,
          maxTokens,
          capacityRatio,
          capacityLevel: capacityLevelFromRatio(capacityRatio),
          warnings: dryRun.warnings,
        };
      }

      const currentContent = page?.body ?? "";
      const reflected = await hindsight.reflect(
        {
          bankId,
          query: `${sourceQuery}${scopeSuffix}`,
          budget: "mid",
          factTypes: ["world", "experience", "observation"],
          maxTokens,
          ...(tags.length > 0 ? { tags, tagsMatch: "all" as const } : {}),
          excludeMentalModels: true,
          includeToolCalls: false,
        },
        signal,
      );
      const candidateContent = reflected.text;
      const diff = computeUnifiedDiff(currentContent, candidateContent);
      const basedOnCount = reflected.basedOn.memories.length;
      const documentTokens =
        candidateContent.trim().length > 0 ? estimateTokensFromText(candidateContent) : 0;
      const capacityRatio = maxTokens > 0 ? documentTokens / maxTokens : null;
      const capacityLevel = capacityLevelFromRatio(capacityRatio);
      const warnings: string[] = [];
      if (basedOnCount <= 2) {
        warnings.push(`支撑记忆仅 ${String(basedOnCount)} 条，生成内容可能偏薄`);
      }
      if (capacityLevel !== "normal") {
        warnings.push("候选正文接近容量上限");
      }
      return {
        mode: "edit-diff",
        bankId,
        currentContent,
        candidateContent,
        diff,
        basedOnCount,
        documentTokens,
        maxTokens,
        capacityRatio,
        capacityLevel,
        warnings,
      };
    }

    // Create mode: run read-only reflect & overlap search concurrently.
    const overlapQuery = [name, sourceQuery]
      .filter((part) => part.length > 0)
      .join(" ")
      .slice(0, 300);

    const [reflected, overlapBundle] = await Promise.all([
      hindsight.reflect(
        {
          bankId,
          query: `${sourceQuery}${scopeSuffix}`,
          budget: "mid",
          factTypes: ["world", "experience", "observation"],
          maxTokens,
          ...(tags.length > 0 ? { tags, tagsMatch: "all" as const } : {}),
          excludeMentalModels: true,
          includeToolCalls: false,
        },
        signal,
      ),
      Promise.all([
        hindsight.searchPages(bankId, overlapQuery, 6, signal),
        hindsight.getPageTree(bankId, signal),
      ]).catch(() => [[], []] as const),
    ]);

    const [rawHits, roots] = overlapBundle;
    const allowedMap = collectAllowedCustomPagesMap(filterCustomRawTree(roots));
    const overlappingPages: ProjectCustomPagePreviewOverlap[] = [];
    for (const hit of rawHits) {
      if (hit.score < OVERLAP_SCORE_THRESHOLD) continue;
      const meta = allowedMap.get(hit.id);
      if (!meta) continue;
      overlappingPages.push({
        pageId: meta.id,
        name: meta.name,
        folderPath: meta.folderPath,
        score: hit.score,
      });
      if (overlappingPages.length >= 3) break;
    }

    const candidateContent = reflected.text;
    const basedOnCount = reflected.basedOn.memories.length;
    const documentTokens =
      candidateContent.trim().length > 0 ? estimateTokensFromText(candidateContent) : 0;
    const capacityRatio = maxTokens > 0 ? documentTokens / maxTokens : null;
    const capacityLevel = capacityLevelFromRatio(capacityRatio);
    const warnings: string[] = [];
    if (basedOnCount <= 2) {
      warnings.push(`支撑记忆仅 ${String(basedOnCount)} 条，首版正文可能偏薄`);
    }
    if (overlappingPages.length > 0) {
      warnings.push(
        `与现有页「${overlappingPages.map((entry) => entry.name).join("」「")}」存在重叠`,
      );
    }
    if (capacityLevel !== "normal") {
      warnings.push("首版正文接近容量上限");
    }

    return {
      mode: "create-preview",
      bankId,
      candidateContent,
      basedOnCount,
      documentTokens,
      maxTokens,
      capacityRatio,
      capacityLevel,
      overlappingPages,
      warnings,
    };
  }
}
