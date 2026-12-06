import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

const STORE_FILENAME = "hindsight-thread-pinned-pages.json";
const MAX_PINNED_ITEMS = 200;
const MAX_ID_LENGTH = 256;
const MAX_NAME_LENGTH = 256;
const MAX_FOLDER_PATH_LENGTH = 512;
const MAX_SCENARIO_LENGTH = 300;
const MAX_GUIDE_BLOCK_CHARS = 48_000;
const THREAD_GUIDE_FILENAME = "thread-knowledge-guide.txt";
const AUTO_MATCHED_PAGES_FILENAME = "auto-matched-pages.txt";
const THREAD_GUIDE_HEADER =
  "本对话常驻知识页（命中以下场景时调 hindsight_read_page / hindsight_search_pages 查阅）：";
const AUTO_MATCHED_PAGES_HEADER =
  "本轮按提问自动匹配的知识页（如与当前问题相关，请调 hindsight_read_page 按 page_id 读取全文）：";
const THREAD_GUIDE_CLEARED_TEXT = "本对话常驻知识页已清空，后续按常规检索处理即可。";
const CLOSING_HINDSIGHT_TAG_RE = /<\/(hindsight_knowledge|hindsight_memory)\b/giu;

export type ThreadPinnedKnowledgeItemKind = "page" | "folder";

export interface ThreadPinnedKnowledgeItemRef {
  readonly kind: ThreadPinnedKnowledgeItemKind;
  readonly id: string;
  readonly lastKnownName?: string;
  readonly lastKnownFolderPath?: string;
}

export interface BankPinnedKnowledgeData {
  readonly pageScenarios?: Readonly<Record<string, string>>;
  readonly folderScenarios?: Readonly<Record<string, string>>;
  readonly defaultPinnedItems?: readonly ThreadPinnedKnowledgeItemRef[];
}

export interface ThreadPinnedKnowledgeState {
  readonly bankId: string;
  readonly items: readonly ThreadPinnedKnowledgeItemRef[];
  readonly lastInjectedSignature: string | null;
  readonly lastInjectedCompactionId: string | null;
  readonly lastInjectedProviderInstanceId: string | null;
  readonly lastInjectedMessageId: string | null;
  readonly lastInjectedReason: ThreadPinnedPagesPrepareReason | null;
  readonly lastInjectedAt: string | null;
  readonly updatedAt: string;
}

interface ThreadPinnedPagesFileData {
  readonly version: 1;
  readonly banks: Readonly<Record<string, BankPinnedKnowledgeData>>;
  readonly threads: Readonly<Record<string, ThreadPinnedKnowledgeState>>;
}

export interface HydratedThreadPinnedKnowledgeItem {
  readonly kind: ThreadPinnedKnowledgeItemKind;
  readonly id: string;
  readonly name: string;
  readonly folderPath: string;
  readonly consultScenario: string;
  readonly globalConsult: boolean;
  readonly exists: boolean;
}

export interface ThreadPinnedPagesResponse {
  readonly bound: boolean;
  readonly bankId: string | null;
  readonly items: readonly HydratedThreadPinnedKnowledgeItem[];
  readonly usingProjectDefaults: boolean;
  readonly pendingInjection: boolean;
  readonly lastInjectedAt: string | null;
  readonly lastInjectedReason?: ThreadPinnedPagesPrepareReason | null;
}

export type ThreadPinnedPagesPrepareReason =
  | "first_turn"
  | "fresh_session"
  | "compaction"
  | "provider_changed"
  | "changed"
  | "cleared"
  | "auto_search";

export interface ThreadPinnedPagesPrepareResponse {
  readonly shouldInject: boolean;
  readonly reason?: ThreadPinnedPagesPrepareReason;
  readonly pinnedCount?: number;
  readonly autoMatchedCount?: number;
  readonly autoSearchSkippedReason?: "first_turn_hook_active";
  readonly block?: {
    readonly filename: string;
    readonly text: string;
  };
  readonly commitState?: {
    readonly bankId: string;
    readonly signature: string;
    readonly compactionId: string | null;
    readonly providerInstanceId?: string | null;
    readonly reason?: ThreadPinnedPagesPrepareReason;
  };
}

export interface ThreadPinnedPagesStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

export function validateThreadId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH || hasControlChars(trimmed)) {
    throw new SidecarError("invalid_request", '"threadId" is required.', 400);
  }
  return trimmed;
}

function sanitizeOptionalLabel(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/\r?\n/gu, " ");
  if (!trimmed || hasControlChars(trimmed)) return undefined;
  return trimmed.slice(0, maxLen);
}

function parseSingleItemRef(entry: unknown, strict: boolean): ThreadPinnedKnowledgeItemRef | null {
  if (!isRecord(entry)) {
    if (strict) {
      throw new SidecarError("invalid_request", "Each pinned item must be an object.", 400);
    }
    return null;
  }
  const kind = entry.kind;
  if (kind !== "page" && kind !== "folder") {
    if (strict) {
      throw new SidecarError(
        "invalid_request",
        'Each item "kind" must be "page" or "folder".',
        400,
      );
    }
    return null;
  }
  const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!rawId || rawId.length > MAX_ID_LENGTH || hasControlChars(rawId)) {
    if (strict) {
      throw new SidecarError("invalid_request", 'Each item "id" must be a non-empty string.', 400);
    }
    return null;
  }
  const lastKnownName = sanitizeOptionalLabel(entry.lastKnownName, MAX_NAME_LENGTH);
  const lastKnownFolderPath = sanitizeOptionalLabel(
    entry.lastKnownFolderPath,
    MAX_FOLDER_PATH_LENGTH,
  );
  return {
    kind,
    id: rawId,
    ...(lastKnownName !== undefined ? { lastKnownName } : {}),
    ...(lastKnownFolderPath !== undefined ? { lastKnownFolderPath } : {}),
  };
}

export function normalizePinnedItemRefs(
  raw: unknown,
  options: { readonly strict?: boolean } = {},
): ThreadPinnedKnowledgeItemRef[] {
  const strict = options.strict === true;
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new SidecarError("invalid_request", '"items" must be an array.', 400);
    }
    return [];
  }
  if (strict && raw.length > MAX_PINNED_ITEMS) {
    throw new SidecarError(
      "invalid_request",
      `单次最多保存 ${String(MAX_PINNED_ITEMS)} 项常驻知识页。`,
      400,
    );
  }
  const seen = new Set<string>();
  const out: ThreadPinnedKnowledgeItemRef[] = [];
  for (const entry of raw) {
    const parsed = parseSingleItemRef(entry, strict);
    if (!parsed) continue;
    const key = `${parsed.kind}\u0000${parsed.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= MAX_PINNED_ITEMS) break;
  }
  return out;
}

function parseScenarioRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const id = key.trim();
    if (!id || id.length > MAX_ID_LENGTH || hasControlChars(id)) continue;
    if (typeof value !== "string") continue;
    const scenario = value.trim().replace(/\r?\n/gu, " ").slice(0, MAX_SCENARIO_LENGTH);
    if (!scenario) continue;
    out[id] = scenario;
  }
  return out;
}

function parseBankData(raw: unknown): BankPinnedKnowledgeData | null {
  if (!isRecord(raw)) return null;
  const pageScenarios = parseScenarioRecord(raw.pageScenarios);
  const folderScenarios = parseScenarioRecord(raw.folderScenarios);
  const defaultPinnedItems = normalizePinnedItemRefs(raw.defaultPinnedItems, { strict: false });
  const hasPageScenarios = Object.keys(pageScenarios).length > 0;
  const hasFolderScenarios = Object.keys(folderScenarios).length > 0;
  const hasDefaults = defaultPinnedItems.length > 0;
  if (!hasPageScenarios && !hasFolderScenarios && !hasDefaults) {
    return null;
  }
  return {
    ...(hasPageScenarios ? { pageScenarios } : {}),
    ...(hasFolderScenarios ? { folderScenarios } : {}),
    ...(hasDefaults ? { defaultPinnedItems } : {}),
  };
}

const PREPARE_REASONS: ReadonlySet<string> = new Set<ThreadPinnedPagesPrepareReason>([
  "first_turn",
  "fresh_session",
  "compaction",
  "provider_changed",
  "changed",
  "cleared",
  "auto_search",
]);

function parseOptionalNullableString(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function parseOptionalReason(raw: unknown): ThreadPinnedPagesPrepareReason | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return PREPARE_REASONS.has(trimmed) ? (trimmed as ThreadPinnedPagesPrepareReason) : null;
}

function parseThreadState(raw: unknown): ThreadPinnedKnowledgeState | null {
  if (!isRecord(raw)) return null;
  const bankId = typeof raw.bankId === "string" ? raw.bankId.trim() : "";
  if (!bankId) return null;
  const items = normalizePinnedItemRefs(raw.items, { strict: false });
  const lastInjectedSignature =
    typeof raw.lastInjectedSignature === "string" ? raw.lastInjectedSignature : null;
  const lastInjectedCompactionId = parseOptionalNullableString(raw.lastInjectedCompactionId);
  const lastInjectedProviderInstanceId = parseOptionalNullableString(
    raw.lastInjectedProviderInstanceId,
  );
  const lastInjectedMessageId = parseOptionalNullableString(raw.lastInjectedMessageId);
  const lastInjectedReason = parseOptionalReason(raw.lastInjectedReason);
  const lastInjectedAt = parseOptionalNullableString(raw.lastInjectedAt);
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.trim()
      ? raw.updatedAt.trim()
      : new Date(0).toISOString();
  return {
    bankId,
    items,
    lastInjectedSignature,
    lastInjectedCompactionId,
    lastInjectedProviderInstanceId,
    lastInjectedMessageId,
    lastInjectedReason,
    lastInjectedAt,
    updatedAt,
  };
}

function readStoreFile(filePath: string): ThreadPinnedPagesFileData {
  if (!existsSync(filePath)) {
    return { version: 1, banks: {}, threads: {} };
  }
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("pinned_pages_store_error", `无法读取常驻知识页存储：${message}`, 500);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { version: 1, banks: {}, threads: {} };
  }
  if (!isRecord(parsed)) {
    return { version: 1, banks: {}, threads: {} };
  }
  const banks: Record<string, BankPinnedKnowledgeData> = {};
  if (isRecord(parsed.banks)) {
    for (const [bankId, entry] of Object.entries(parsed.banks)) {
      const trimmedBankId = bankId.trim();
      if (!trimmedBankId) continue;
      const parsedBank = parseBankData(entry);
      if (parsedBank) banks[trimmedBankId] = parsedBank;
    }
  }
  const threads: Record<string, ThreadPinnedKnowledgeState> = {};
  if (isRecord(parsed.threads)) {
    for (const [threadId, entry] of Object.entries(parsed.threads)) {
      const trimmedThreadId = threadId.trim();
      if (!trimmedThreadId) continue;
      const parsedThread = parseThreadState(entry);
      if (parsedThread) threads[trimmedThreadId] = parsedThread;
    }
  }
  return { version: 1, banks, threads };
}

function writeStoreFileAtomic(filePath: string, data: ThreadPinnedPagesFileData): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Ignore when parent directory ownership cannot be chmodded.
  }
  const nonce = randomBytes(4).toString("hex");
  const tempPath = `${filePath}.tmp.${String(process.pid)}.${String(Date.now())}.${nonce}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("pinned_pages_store_error", `写入常驻知识页存储失败：${message}`, 500);
  }
}

export function computePinnedPagesSignature(
  items: readonly HydratedThreadPinnedKnowledgeItem[],
): string {
  const valid = items.filter((item) => item.exists);
  if (valid.length === 0) return "";
  const canonical = valid.map((item) => ({
    kind: item.kind,
    id: item.id,
    name: item.name,
    folderPath: item.folderPath,
    consultScenario: item.consultScenario,
  }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function sanitizeGuideSegment(value: string): string {
  return value.replace(CLOSING_HINDSIGHT_TAG_RE, "<\\/$1");
}

function truncateGuideText(text: string, maxChars = MAX_GUIDE_BLOCK_CHARS): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n…（指引清单已按单轮上限截断）";
  const keep = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, keep).trimEnd()}${suffix}`;
}

export function formatPinnedPagesGuideBlock(items: readonly HydratedThreadPinnedKnowledgeItem[]): {
  readonly filename: string;
  readonly text: string;
} {
  const lines: string[] = [THREAD_GUIDE_HEADER];
  for (const item of items) {
    if (!item.exists) continue;
    const scenario = sanitizeGuideSegment(item.consultScenario.trim());
    const safeName = sanitizeGuideSegment(item.name);
    const safeFolderPath = sanitizeGuideSegment(item.folderPath);
    if (item.kind === "page") {
      const folderSuffix = safeFolderPath ? `（目录：${safeFolderPath}）` : "";
      if (scenario) {
        lines.push(`- ${scenario} → 先读「${safeName}」(page_id: ${item.id})${folderSuffix}`);
      } else {
        lines.push(`- 「${safeName}」(page_id: ${item.id})${folderSuffix}`);
      }
      continue;
    }
    const folderLabel = safeFolderPath || safeName;
    if (scenario) {
      lines.push(`- ${scenario} → 先查「${folderLabel}」目录下的知识页`);
    } else {
      lines.push(`- 目录「${folderLabel}」下的知识页`);
    }
  }
  return {
    filename: THREAD_GUIDE_FILENAME,
    text: truncateGuideText(lines.join("\n")),
  };
}

export function buildClearedPinnedPagesGuideBlock(): {
  readonly filename: string;
  readonly text: string;
} {
  return {
    filename: THREAD_GUIDE_FILENAME,
    text: THREAD_GUIDE_CLEARED_TEXT,
  };
}

export function formatAutoMatchedPagesBlock(
  hits: readonly {
    readonly id: string;
    readonly name: string;
    readonly snippet: string;
  }[],
): {
  readonly filename: string;
  readonly text: string;
} {
  const lines: string[] = [AUTO_MATCHED_PAGES_HEADER];
  for (const hit of hits) {
    const safeName = sanitizeGuideSegment(hit.name);
    const cleanSnippet = sanitizeGuideSegment(hit.snippet.replace(/\s+/gu, " ").trim());
    lines.push(`- ${safeName} (${hit.id})${cleanSnippet ? `: ${cleanSnippet}` : ""}`);
  }
  return {
    filename: AUTO_MATCHED_PAGES_FILENAME,
    text: truncateGuideText(lines.join("\n")),
  };
}

export class ThreadPinnedPagesStore {
  readonly #filePath: string;
  readonly #now: () => number;
  #lock: Promise<unknown> = Promise.resolve();

  constructor(options: ThreadPinnedPagesStoreOptions) {
    this.#filePath = path.join(options.dataDir, STORE_FILENAME);
    this.#now = options.now ?? Date.now;
  }

  get filePath(): string {
    return this.#filePath;
  }

  #withLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#lock.then(operation, operation);
    this.#lock = next.catch(() => {});
    return next;
  }

  #cleanBankEntry(entry: {
    pageScenarios?: Record<string, string>;
    folderScenarios?: Record<string, string>;
    defaultPinnedItems?: readonly ThreadPinnedKnowledgeItemRef[];
  }): BankPinnedKnowledgeData | null {
    const hasPage = entry.pageScenarios && Object.keys(entry.pageScenarios).length > 0;
    const hasFolder = entry.folderScenarios && Object.keys(entry.folderScenarios).length > 0;
    const hasDefaults = entry.defaultPinnedItems && entry.defaultPinnedItems.length > 0;
    if (!hasPage && !hasFolder && !hasDefaults) return null;
    return {
      ...(hasPage ? { pageScenarios: entry.pageScenarios } : {}),
      ...(hasFolder ? { folderScenarios: entry.folderScenarios } : {}),
      ...(hasDefaults ? { defaultPinnedItems: entry.defaultPinnedItems } : {}),
    };
  }

  getBankData(bankId: string): BankPinnedKnowledgeData {
    const data = readStoreFile(this.#filePath);
    return data.banks[bankId] ?? {};
  }

  getPageScenario(bankId: string, pageId: string): string {
    return this.getBankData(bankId).pageScenarios?.[pageId] ?? "";
  }

  getFolderScenario(bankId: string, folderId: string): string {
    return this.getBankData(bankId).folderScenarios?.[folderId] ?? "";
  }

  getDefaultPinnedItems(bankId: string): readonly ThreadPinnedKnowledgeItemRef[] {
    return this.getBankData(bankId).defaultPinnedItems ?? [];
  }

  getThreadState(threadId: string): ThreadPinnedKnowledgeState | null {
    const data = readStoreFile(this.#filePath);
    return data.threads[threadId] ?? null;
  }

  async setPageScenario(bankId: string, pageId: string, scenario: string): Promise<void> {
    const trimmedId = pageId.trim();
    if (!trimmedId) return;
    const normalizedScenario = scenario
      .trim()
      .replace(/\r?\n/gu, " ")
      .slice(0, MAX_SCENARIO_LENGTH);
    await this.#withLock(() => {
      const data = readStoreFile(this.#filePath);
      const banks: Record<string, BankPinnedKnowledgeData> = { ...data.banks };
      const existing = banks[bankId] ?? {};
      const pageScenarios: Record<string, string> = { ...existing.pageScenarios };
      const prev = pageScenarios[trimmedId] ?? "";
      if (prev === normalizedScenario) return;
      if (normalizedScenario.length > 0) {
        pageScenarios[trimmedId] = normalizedScenario;
      } else {
        delete pageScenarios[trimmedId];
      }
      const nextBank = this.#cleanBankEntry({
        ...existing,
        pageScenarios,
      });
      if (nextBank) {
        banks[bankId] = nextBank;
      } else {
        delete banks[bankId];
      }
      writeStoreFileAtomic(this.#filePath, {
        version: 1,
        banks,
        threads: data.threads,
      });
    });
  }

  async setFolderScenario(bankId: string, folderId: string, scenario: string): Promise<void> {
    const trimmedId = folderId.trim();
    if (!trimmedId) return;
    const normalizedScenario = scenario
      .trim()
      .replace(/\r?\n/gu, " ")
      .slice(0, MAX_SCENARIO_LENGTH);
    await this.#withLock(() => {
      const data = readStoreFile(this.#filePath);
      const banks: Record<string, BankPinnedKnowledgeData> = { ...data.banks };
      const existing = banks[bankId] ?? {};
      const folderScenarios: Record<string, string> = { ...existing.folderScenarios };
      const prev = folderScenarios[trimmedId] ?? "";
      if (prev === normalizedScenario) return;
      if (normalizedScenario.length > 0) {
        folderScenarios[trimmedId] = normalizedScenario;
      } else {
        delete folderScenarios[trimmedId];
      }
      const nextBank = this.#cleanBankEntry({
        ...existing,
        folderScenarios,
      });
      if (nextBank) {
        banks[bankId] = nextBank;
      } else {
        delete banks[bankId];
      }
      writeStoreFileAtomic(this.#filePath, {
        version: 1,
        banks,
        threads: data.threads,
      });
    });
  }

  async setDefaultPinnedItems(
    bankId: string,
    items: readonly ThreadPinnedKnowledgeItemRef[],
  ): Promise<readonly ThreadPinnedKnowledgeItemRef[]> {
    const normalized = normalizePinnedItemRefs(items, { strict: true });
    return this.#withLock(() => {
      const data = readStoreFile(this.#filePath);
      const banks: Record<string, BankPinnedKnowledgeData> = { ...data.banks };
      const existing = banks[bankId] ?? {};
      const nextBank = this.#cleanBankEntry({
        ...existing,
        defaultPinnedItems: normalized,
      });
      if (nextBank) {
        banks[bankId] = nextBank;
      } else {
        delete banks[bankId];
      }
      writeStoreFileAtomic(this.#filePath, {
        version: 1,
        banks,
        threads: data.threads,
      });
      return normalized;
    });
  }

  async removeDeletedNodes(
    bankId: string,
    input: { readonly pageIds?: readonly string[]; readonly folderIds?: readonly string[] },
  ): Promise<void> {
    const pageIdSet = new Set((input.pageIds ?? []).map((id) => id.trim()).filter(Boolean));
    const folderIdSet = new Set((input.folderIds ?? []).map((id) => id.trim()).filter(Boolean));
    if (pageIdSet.size === 0 && folderIdSet.size === 0) return;

    await this.#withLock(() => {
      const data = readStoreFile(this.#filePath);
      const existing = data.banks[bankId];
      if (!existing) return;

      let dirty = false;
      const pageScenarios: Record<string, string> = { ...existing.pageScenarios };
      for (const pageId of pageIdSet) {
        if (pageId in pageScenarios) {
          delete pageScenarios[pageId];
          dirty = true;
        }
      }
      const folderScenarios: Record<string, string> = { ...existing.folderScenarios };
      for (const folderId of folderIdSet) {
        if (folderId in folderScenarios) {
          delete folderScenarios[folderId];
          dirty = true;
        }
      }
      const prevDefaults = existing.defaultPinnedItems ?? [];
      const nextDefaults = prevDefaults.filter((item) =>
        item.kind === "page" ? !pageIdSet.has(item.id) : !folderIdSet.has(item.id),
      );
      if (nextDefaults.length !== prevDefaults.length) {
        dirty = true;
      }
      if (!dirty) return;

      const banks: Record<string, BankPinnedKnowledgeData> = { ...data.banks };
      const nextBank = this.#cleanBankEntry({
        pageScenarios,
        folderScenarios,
        defaultPinnedItems: nextDefaults,
      });
      if (nextBank) {
        banks[bankId] = nextBank;
      } else {
        delete banks[bankId];
      }
      writeStoreFileAtomic(this.#filePath, {
        version: 1,
        banks,
        threads: data.threads,
      });
    });
  }

  async setThreadPinnedItems(input: {
    readonly threadId: string;
    readonly bankId: string;
    readonly items: readonly ThreadPinnedKnowledgeItemRef[];
  }): Promise<ThreadPinnedKnowledgeState> {
    const threadId = validateThreadId(input.threadId);
    const normalized = normalizePinnedItemRefs(input.items, { strict: true });
    return this.#withLock(() => {
      const data = readStoreFile(this.#filePath);
      const existing = data.threads[threadId];
      const sameBank = existing !== undefined && existing.bankId === input.bankId;
      const nextState: ThreadPinnedKnowledgeState = {
        bankId: input.bankId,
        items: normalized,
        lastInjectedSignature: sameBank ? existing.lastInjectedSignature : null,
        lastInjectedCompactionId: sameBank ? existing.lastInjectedCompactionId : null,
        lastInjectedProviderInstanceId: sameBank ? existing.lastInjectedProviderInstanceId : null,
        lastInjectedMessageId: sameBank ? existing.lastInjectedMessageId : null,
        lastInjectedReason: sameBank ? existing.lastInjectedReason : null,
        lastInjectedAt: sameBank ? existing.lastInjectedAt : null,
        updatedAt: new Date(this.#now()).toISOString(),
      };
      const threads: Record<string, ThreadPinnedKnowledgeState> = {
        ...data.threads,
        [threadId]: nextState,
      };
      writeStoreFileAtomic(this.#filePath, {
        version: 1,
        banks: data.banks,
        threads,
      });
      return nextState;
    });
  }

  async markThreadInjected(input: {
    readonly threadId: string;
    readonly bankId: string;
    readonly signature: string;
    readonly compactionId: string | null;
    readonly providerInstanceId?: string | null;
    readonly messageId?: string | null;
    readonly reason?: ThreadPinnedPagesPrepareReason | null;
  }): Promise<ThreadPinnedKnowledgeState> {
    const threadId = validateThreadId(input.threadId);
    const compactionId = parseOptionalNullableString(input.compactionId);
    const providerInstanceId = parseOptionalNullableString(input.providerInstanceId);
    const messageId = parseOptionalNullableString(input.messageId);
    const reason = parseOptionalReason(input.reason);
    return this.#withLock(() => {
      const data = readStoreFile(this.#filePath);
      const existing = data.threads[threadId];
      const nowIso = new Date(this.#now()).toISOString();
      const sameBank = existing !== undefined && existing.bankId === input.bankId;
      const items = sameBank
        ? existing.items
        : [...(data.banks[input.bankId]?.defaultPinnedItems ?? [])];
      const nextState: ThreadPinnedKnowledgeState = {
        bankId: input.bankId,
        items,
        lastInjectedSignature: input.signature,
        lastInjectedCompactionId: compactionId,
        lastInjectedProviderInstanceId:
          input.providerInstanceId !== undefined
            ? providerInstanceId
            : sameBank
              ? existing.lastInjectedProviderInstanceId
              : null,
        lastInjectedMessageId:
          input.messageId !== undefined
            ? messageId
            : sameBank
              ? existing.lastInjectedMessageId
              : null,
        lastInjectedReason:
          input.reason !== undefined ? reason : sameBank ? existing.lastInjectedReason : null,
        lastInjectedAt: nowIso,
        updatedAt: nowIso,
      };
      const threads: Record<string, ThreadPinnedKnowledgeState> = {
        ...data.threads,
        [threadId]: nextState,
      };
      writeStoreFileAtomic(this.#filePath, {
        version: 1,
        banks: data.banks,
        threads,
      });
      return nextState;
    });
  }
}
