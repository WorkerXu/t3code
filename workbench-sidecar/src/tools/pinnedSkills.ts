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
import type {
  PinnedSkillItem,
  ThreadPinnedSkillsPrepareReason,
  ThreadPinnedSkillsPrepareResponse,
  ThreadPinnedSkillsResponse,
} from "./types.ts";

const STORE_FILENAME = "thread-pinned-skills.json";
const MAX_PINNED_SKILLS = 64;
const MAX_ID_LENGTH = 256;
const MAX_NAME_LENGTH = 160;
const MAX_DESC_LENGTH = 300;
const CLOSING_SKILL_TAG_RE = /<\/t3_thread_skills\b/giu;
const CLEARED_NOTICE_TEXT =
  "本对话优先启用的 Skill 清单已清空，后续按正常任务需求自行判断是否调用 Skill 即可。";

interface StoredThreadPinnedSkillsState {
  readonly environmentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly revision: number;
  readonly items: readonly PinnedSkillItem[];
  readonly lastInjectedSignature: string | null;
  readonly lastInjectedCompactionId: string | null;
  readonly lastInjectedProviderInstanceId: string | null;
  readonly lastInjectedMessageId: string | null;
  readonly lastInjectedReason: ThreadPinnedSkillsPrepareReason | null;
  readonly lastInjectedAt: string | null;
  readonly hadPriorInjection: boolean;
  readonly updatedAt: string;
}

interface StoreFileData {
  readonly version: 1;
  readonly entries: Readonly<Record<string, StoredThreadPinnedSkillsState>>;
}

export interface ThreadPinnedSkillsStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

const VALID_REASONS: ReadonlySet<string> = new Set<ThreadPinnedSkillsPrepareReason>([
  "first_turn",
  "fresh_session",
  "compaction",
  "provider_changed",
  "changed",
  "cleared",
]);

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function validateId(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH || hasControlChars(trimmed)) {
    throw new SidecarError("invalid_request", `"${label}" is required.`, 400);
  }
  return trimmed;
}

function sanitizeLabel(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

function normalizeSkillItems(
  raw: unknown,
  options: { readonly strict?: boolean } = {},
): PinnedSkillItem[] {
  const strict = options.strict === true;
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new SidecarError("invalid_request", '"items" must be an array.', 400);
    }
    return [];
  }
  if (strict && raw.length > MAX_PINNED_SKILLS) {
    throw new SidecarError(
      "invalid_request",
      `单次最多保存 ${String(MAX_PINNED_SKILLS)} 项优先 Skill。`,
      400,
    );
  }
  const seen = new Set<string>();
  const out: PinnedSkillItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      if (strict) {
        throw new SidecarError("invalid_request", "Each pinned skill must be an object.", 400);
      }
      continue;
    }
    const name = sanitizeLabel(entry.name, MAX_NAME_LENGTH);
    if (!name) {
      if (strict) {
        throw new SidecarError("invalid_request", 'Each skill "name" is required.', 400);
      }
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const displayName = sanitizeLabel(entry.displayName, MAX_NAME_LENGTH);
    const description = sanitizeLabel(entry.description, MAX_DESC_LENGTH);
    out.push({
      name,
      ...(displayName && displayName !== name ? { displayName } : {}),
      ...(description ? { description } : {}),
    });
    if (out.length >= MAX_PINNED_SKILLS) break;
  }
  return out;
}

function entryKey(environmentId: string, threadId: string, providerInstanceId: string): string {
  return `${environmentId}\u0000${threadId}\u0000${providerInstanceId}`;
}

function computeSignature(items: readonly PinnedSkillItem[]): string {
  if (items.length === 0) return "";
  const canonical = items
    .map((item) => ({
      name: item.name.toLowerCase(),
      description: item.description ?? "",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 24);
}

function buildSkillsGuideText(items: readonly PinnedSkillItem[]): string {
  const lines = [
    "本对话用户显式勾选了以下优先启用的 Skill（当任务相关时，请优先阅读对应 SKILL.md 并按其流程执行）：",
  ];
  for (const item of items) {
    const title =
      item.displayName && item.displayName !== item.name
        ? `${item.name}（${item.displayName}）`
        : item.name;
    const safeDesc = item.description
      ? ` — ${item.description.replace(CLOSING_SKILL_TAG_RE, "<\\/t3_thread_skills")}`
      : "";
    lines.push(`- ${title}${safeDesc}`);
  }
  return lines.join("\n");
}

function writePrivateJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems.
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup.
    }
    throw error;
  }
}

export class ThreadPinnedSkillsStore {
  readonly #filePath: string;
  readonly #now: () => number;
  #entries: Record<string, StoredThreadPinnedSkillsState> = {};
  #loaded = false;

  constructor(options: ThreadPinnedSkillsStoreOptions) {
    this.#filePath = path.join(options.dataDir, STORE_FILENAME);
    this.#now = options.now ?? Date.now;
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!existsSync(this.#filePath)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#filePath, "utf8"));
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) return;
      const loaded: Record<string, StoredThreadPinnedSkillsState> = {};
      for (const [key, raw] of Object.entries(parsed.entries)) {
        if (!isRecord(raw)) continue;
        const environmentId = typeof raw.environmentId === "string" ? raw.environmentId.trim() : "";
        const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
        const providerInstanceId =
          typeof raw.providerInstanceId === "string" ? raw.providerInstanceId.trim() : "";
        if (!environmentId || !threadId || !providerInstanceId) continue;
        const revision =
          typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0
            ? raw.revision
            : 0;
        loaded[key] = {
          environmentId,
          threadId,
          providerInstanceId,
          revision,
          items: normalizeSkillItems(raw.items, { strict: false }),
          lastInjectedSignature:
            typeof raw.lastInjectedSignature === "string" ? raw.lastInjectedSignature : null,
          lastInjectedCompactionId:
            typeof raw.lastInjectedCompactionId === "string" && raw.lastInjectedCompactionId.trim()
              ? raw.lastInjectedCompactionId.trim()
              : null,
          lastInjectedProviderInstanceId:
            typeof raw.lastInjectedProviderInstanceId === "string" &&
            raw.lastInjectedProviderInstanceId.trim()
              ? raw.lastInjectedProviderInstanceId.trim()
              : null,
          lastInjectedMessageId:
            typeof raw.lastInjectedMessageId === "string" && raw.lastInjectedMessageId.trim()
              ? raw.lastInjectedMessageId.trim()
              : null,
          lastInjectedReason:
            typeof raw.lastInjectedReason === "string" && VALID_REASONS.has(raw.lastInjectedReason)
              ? (raw.lastInjectedReason as ThreadPinnedSkillsPrepareReason)
              : null,
          lastInjectedAt:
            typeof raw.lastInjectedAt === "string" && raw.lastInjectedAt.trim()
              ? raw.lastInjectedAt.trim()
              : null,
          hadPriorInjection: raw.hadPriorInjection === true,
          updatedAt:
            typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(this.#now()).toISOString(),
        };
      }
      this.#entries = loaded;
    } catch {
      this.#entries = {};
    }
  }

  #save(): void {
    const payload: StoreFileData = {
      version: 1,
      entries: this.#entries,
    };
    writePrivateJsonAtomic(this.#filePath, payload);
  }

  #isPendingInjection(
    state: StoredThreadPinnedSkillsState | undefined,
    latestCompactionId: string | null,
  ): boolean {
    if (!state) return false;
    const signature = computeSignature(state.items);
    if (state.items.length === 0) {
      return state.hadPriorInjection && state.lastInjectedSignature !== "";
    }
    if (state.lastInjectedSignature !== signature) return true;
    if ((state.lastInjectedCompactionId ?? null) !== (latestCompactionId ?? null)) return true;
    return false;
  }

  get(input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly providerInstanceId: string;
    readonly latestCompactionId?: string | null;
  }): ThreadPinnedSkillsResponse {
    this.#ensureLoaded();
    const environmentId = validateId(input.environmentId, "environmentId");
    const threadId = validateId(input.threadId, "threadId");
    const providerInstanceId = validateId(input.providerInstanceId, "providerInstanceId");
    const key = entryKey(environmentId, threadId, providerInstanceId);
    const state = this.#entries[key];
    return {
      environmentId,
      threadId,
      providerInstanceId,
      revision: state?.revision ?? 0,
      items: state?.items ?? [],
      pendingInjection: this.#isPendingInjection(state, input.latestCompactionId ?? null),
      lastInjectedAt: state?.lastInjectedAt ?? null,
      lastInjectedReason: state?.lastInjectedReason ?? null,
    };
  }

  update(input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly providerInstanceId: string;
    readonly items: unknown;
    readonly expectedRevision?: number;
    readonly latestCompactionId?: string | null;
  }): ThreadPinnedSkillsResponse {
    this.#ensureLoaded();
    const environmentId = validateId(input.environmentId, "environmentId");
    const threadId = validateId(input.threadId, "threadId");
    const providerInstanceId = validateId(input.providerInstanceId, "providerInstanceId");
    const items = normalizeSkillItems(input.items, { strict: true });

    const key = entryKey(environmentId, threadId, providerInstanceId);
    const existing = this.#entries[key];
    const currentRevision = existing?.revision ?? 0;

    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      throw new SidecarError(
        "revision_conflict",
        "优先 Skill 列表已被其他窗口更新，请刷新后重试。",
        409,
      );
    }

    const nextRevision = currentRevision + 1;
    const nowIso = new Date(this.#now()).toISOString();
    const nextState: StoredThreadPinnedSkillsState = {
      environmentId,
      threadId,
      providerInstanceId,
      revision: nextRevision,
      items,
      lastInjectedSignature: existing?.lastInjectedSignature ?? null,
      lastInjectedCompactionId: existing?.lastInjectedCompactionId ?? null,
      lastInjectedProviderInstanceId: existing?.lastInjectedProviderInstanceId ?? null,
      lastInjectedMessageId: existing?.lastInjectedMessageId ?? null,
      lastInjectedReason: existing?.lastInjectedReason ?? null,
      lastInjectedAt: existing?.lastInjectedAt ?? null,
      hadPriorInjection: existing?.hadPriorInjection ?? false,
      updatedAt: nowIso,
    };

    if (items.length === 0 && !nextState.hadPriorInjection) {
      delete this.#entries[key];
    } else {
      this.#entries[key] = nextState;
    }
    this.#save();

    return {
      environmentId,
      threadId,
      providerInstanceId,
      revision: nextRevision,
      items,
      pendingInjection: this.#isPendingInjection(nextState, input.latestCompactionId ?? null),
      lastInjectedAt: nextState.lastInjectedAt,
      lastInjectedReason: nextState.lastInjectedReason,
    };
  }

  prepareForSend(input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly providerInstanceId: string;
    readonly latestCompactionId?: string | null;
    readonly freshSession?: boolean;
    readonly forceCompaction?: boolean;
    readonly isFirstTurn?: boolean;
  }): ThreadPinnedSkillsPrepareResponse {
    this.#ensureLoaded();
    const environmentId = validateId(input.environmentId, "environmentId");
    const threadId = validateId(input.threadId, "threadId");
    const providerInstanceId = validateId(input.providerInstanceId, "providerInstanceId");
    const compactionId = input.latestCompactionId?.trim() || null;

    const key = entryKey(environmentId, threadId, providerInstanceId);
    const state = this.#entries[key];
    if (!state) {
      return { shouldInject: false };
    }

    const signature = computeSignature(state.items);

    if (state.items.length === 0) {
      if (state.hadPriorInjection && state.lastInjectedSignature !== "") {
        return {
          shouldInject: true,
          reason: "cleared",
          skillCount: 0,
          block: { text: CLEARED_NOTICE_TEXT },
          commitState: {
            signature: "",
            compactionId,
            providerInstanceId,
            reason: "cleared",
            cleared: true,
          },
        };
      }
      return { shouldInject: false };
    }

    let reason: ThreadPinnedSkillsPrepareReason | null = null;
    if (input.isFirstTurn && state.lastInjectedSignature === null) {
      reason = "first_turn";
    } else if (input.freshSession) {
      reason = "fresh_session";
    } else if (
      input.forceCompaction ||
      (state.lastInjectedSignature !== null &&
        (state.lastInjectedCompactionId ?? null) !== compactionId)
    ) {
      reason = "compaction";
    } else if (
      state.lastInjectedProviderInstanceId !== null &&
      state.lastInjectedProviderInstanceId !== providerInstanceId
    ) {
      reason = "provider_changed";
    } else if (state.lastInjectedSignature !== signature) {
      reason = "changed";
    }

    if (reason === null) {
      return { shouldInject: false };
    }

    return {
      shouldInject: true,
      reason,
      skillCount: state.items.length,
      block: { text: buildSkillsGuideText(state.items) },
      commitState: {
        signature,
        compactionId,
        providerInstanceId,
        reason,
        cleared: false,
      },
    };
  }

  markInjected(input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly providerInstanceId: string;
    readonly signature: string;
    readonly compactionId?: string | null;
    readonly messageId?: string | null;
    readonly reason?: ThreadPinnedSkillsPrepareReason;
    readonly cleared?: boolean;
  }): { readonly lastInjectedAt: string } {
    this.#ensureLoaded();
    const environmentId = validateId(input.environmentId, "environmentId");
    const threadId = validateId(input.threadId, "threadId");
    const providerInstanceId = validateId(input.providerInstanceId, "providerInstanceId");
    const key = entryKey(environmentId, threadId, providerInstanceId);
    const existing = this.#entries[key];
    const nowIso = new Date(this.#now()).toISOString();

    if (!existing) {
      return { lastInjectedAt: nowIso };
    }

    if (input.cleared && existing.items.length === 0) {
      delete this.#entries[key];
      this.#save();
      return { lastInjectedAt: nowIso };
    }

    const nextState: StoredThreadPinnedSkillsState = {
      ...existing,
      lastInjectedSignature: input.signature,
      lastInjectedCompactionId: input.compactionId?.trim() || null,
      lastInjectedProviderInstanceId: providerInstanceId,
      lastInjectedMessageId: input.messageId?.trim() || null,
      lastInjectedReason:
        input.reason && VALID_REASONS.has(input.reason)
          ? input.reason
          : existing.lastInjectedReason,
      lastInjectedAt: nowIso,
      hadPriorInjection: !input.cleared,
      updatedAt: nowIso,
    };

    this.#entries[key] = nextState;
    this.#save();
    return { lastInjectedAt: nowIso };
  }
}
