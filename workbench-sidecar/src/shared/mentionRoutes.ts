import type { IncomingMessage, ServerResponse } from "node:http";

import type { DingTalkMentionService } from "../dingtalk/mentions.ts";
import { SidecarError } from "../errors.ts";
import {
  WEBPAGE_MENTION_EXPAND_TIMEOUT_MS,
  WEBPAGE_MENTION_MAX_ITEM_ID_LENGTH,
  type FirecrawlService,
} from "../firecrawl/service.ts";
import type { JarvisMentionService } from "../jarvis/mentions.ts";
import {
  LIBRARY_MENTION_MAX_ITEM_ID_LENGTH,
  LIBRARY_MENTION_MAX_ITEMS,
  type LibraryMentionService,
} from "../library/mentions.ts";
import type { MemoryService } from "../memory/service.ts";
import { SLACK_MENTION_MAX_ITEM_ID_LENGTH, type SlackMentionService } from "../slack/mentions.ts";
import { isRecord, readJsonBody, readString, sendJson } from "../util.ts";
import {
  MENTION_EXPAND_TIMEOUT_MS,
  MENTION_MAX_ITEM_CHARS,
  MENTION_MAX_ITEM_ID_LENGTH,
  MENTION_MAX_ITEMS,
  MENTION_MAX_TURN_CHARS,
  truncateMentionText,
  type MentionInput,
} from "./mentions.ts";

export type MentionSourceId = "dingtalk" | "jarvis" | "memory" | "webpage" | "library" | "slack";

export interface MentionRouteDeps {
  readonly dingtalk?: DingTalkMentionService;
  readonly jarvis?: JarvisMentionService;
  readonly memory?: MemoryService;
  readonly firecrawl?: FirecrawlService;
  readonly library?: LibraryMentionService;
  readonly slack?: SlackMentionService;
}

export interface MentionRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

export interface ExpandedMentionBlock {
  readonly sourceId: MentionSourceId;
  readonly delivery?: "inline" | "attachment";
  readonly filename: string;
  readonly text: string;
  readonly title?: string;
  readonly url?: string;
  readonly host?: string;
}

function allocateFairBudgets(lengths: readonly number[], budget: number): number[] {
  const allocated = new Array<number>(lengths.length).fill(0);
  if (budget <= 0 || lengths.length === 0) return allocated;

  let remaining = budget;
  let pending = lengths.map((_, index) => index);

  while (pending.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / pending.length);
    if (share === 0) {
      for (let i = 0; i < remaining && i < pending.length; i += 1) {
        allocated[pending[i]!] = 1;
      }
      return allocated;
    }
    const nextPending: number[] = [];
    let settledAny = false;
    for (const index of pending) {
      const len = lengths[index]!;
      if (len <= share) {
        allocated[index] = len;
        remaining -= len;
        settledAny = true;
      } else {
        nextPending.push(index);
      }
    }
    if (!settledAny) {
      const base = Math.floor(remaining / nextPending.length);
      let extra = remaining % nextPending.length;
      for (const index of nextPending) {
        allocated[index] = base + (extra > 0 ? 1 : 0);
        if (extra > 0) extra -= 1;
      }
      break;
    }
    pending = nextPending;
  }

  return allocated;
}

function boundExpandedMentionBlocks(
  blocks: readonly ExpandedMentionBlock[],
  maxTurnChars: number,
): ExpandedMentionBlock[] {
  let totalChars = 0;
  for (const block of blocks) totalChars += block.text.length;
  if (totalChars <= maxTurnChars) {
    return [...blocks];
  }

  const inlineIndices: number[] = [];
  const otherIndices: number[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    if (blocks[index]!.delivery === "inline") {
      inlineIndices.push(index);
    } else {
      otherIndices.push(index);
    }
  }

  const budgets = new Array<number>(blocks.length).fill(0);
  const inlineBudgets = allocateFairBudgets(
    inlineIndices.map((index) => blocks[index]!.text.length),
    maxTurnChars,
  );
  let usedInline = 0;
  for (let i = 0; i < inlineIndices.length; i += 1) {
    const limit = inlineBudgets[i] ?? 0;
    budgets[inlineIndices[i]!] = limit;
    usedInline += limit;
  }

  const remainingForOthers = Math.max(0, maxTurnChars - usedInline);
  const otherBudgets = allocateFairBudgets(
    otherIndices.map((index) => blocks[index]!.text.length),
    remainingForOthers,
  );
  for (let i = 0; i < otherIndices.length; i += 1) {
    budgets[otherIndices[i]!] = otherBudgets[i] ?? 0;
  }

  const bounded: ExpandedMentionBlock[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const limit = budgets[index] ?? 0;
    if (limit <= 0) continue;
    const block = blocks[index]!;
    const text = truncateMentionText(block.text, limit, "\n…（已达单轮上下文上限）");
    bounded.push({ ...block, text });
  }
  return bounded;
}

export class MentionExpandController {
  readonly #inflight = new Map<string, AbortController>();

  register(requestId: string): AbortController {
    this.cancel(requestId);
    const controller = new AbortController();
    this.#inflight.set(requestId, controller);
    return controller;
  }

  done(requestId: string, controller: AbortController): void {
    if (this.#inflight.get(requestId) === controller) {
      this.#inflight.delete(requestId);
    }
  }

  cancel(requestId: string): void {
    const existing = this.#inflight.get(requestId);
    if (!existing) return;
    this.#inflight.delete(requestId);
    existing.abort(new SidecarError("cancelled", "引用展开已取消。", 400));
  }

  dispose(): void {
    for (const controller of this.#inflight.values()) controller.abort();
    this.#inflight.clear();
  }
}

function parseMentions(value: unknown): MentionInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new SidecarError("invalid_request", '"mentions" must be a non-empty array.', 400);
  }
  const unique = new Map<string, MentionInput>();
  for (const entry of value) {
    if (!isRecord(entry)) {
      throw new SidecarError("invalid_request", "Each mention must be an object.", 400);
    }
    const sourceId = readString(entry, "sourceId");
    const itemId = readString(entry, "itemId");
    const label = readString(entry, "label") ?? undefined;
    if (
      sourceId !== "dingtalk" &&
      sourceId !== "jarvis" &&
      sourceId !== "memory" &&
      sourceId !== "webpage" &&
      sourceId !== "library" &&
      sourceId !== "slack"
    ) {
      throw new SidecarError(
        "invalid_request",
        `Unsupported mention source "${sourceId ?? ""}".`,
        400,
      );
    }
    const maxItemIdLength =
      sourceId === "webpage"
        ? WEBPAGE_MENTION_MAX_ITEM_ID_LENGTH
        : sourceId === "library"
          ? LIBRARY_MENTION_MAX_ITEM_ID_LENGTH
          : sourceId === "slack"
            ? SLACK_MENTION_MAX_ITEM_ID_LENGTH
            : MENTION_MAX_ITEM_ID_LENGTH;
    if (!itemId || itemId.length > maxItemIdLength) {
      throw new SidecarError("invalid_request", "Invalid mention itemId.", 400);
    }
    const key = `${sourceId}\u0000${itemId}`;
    if (!unique.has(key)) {
      unique.set(key, { sourceId, itemId, ...(label ? { label: label.slice(0, 256) } : {}) });
    }
  }
  const externalCount = [...unique.values()].filter(
    (m) => m.sourceId !== "memory" && m.sourceId !== "library",
  ).length;
  const libraryCount = [...unique.values()].filter((m) => m.sourceId === "library").length;
  const memoryCount = [...unique.values()].filter((m) => m.sourceId === "memory").length;
  if (externalCount > MENTION_MAX_ITEMS) {
    throw new SidecarError(
      "mention_limit_exceeded",
      `单轮最多引用 ${MENTION_MAX_ITEMS} 条钉钉/Slack/Jarvis/网页上下文，请减少引用后重试。`,
      400,
    );
  }
  if (libraryCount > LIBRARY_MENTION_MAX_ITEMS) {
    throw new SidecarError(
      "mention_limit_exceeded",
      `单轮最多引用 ${LIBRARY_MENTION_MAX_ITEMS} 条本地资料，请减少引用后重试。`,
      400,
    );
  }
  if (memoryCount > 200) {
    throw new SidecarError(
      "mention_limit_exceeded",
      "单轮引用的记忆条数过多（上限 200 条），请精简后重试。",
      400,
    );
  }
  return [...unique.values()];
}

export async function handleMentionRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  deps: MentionRouteDeps,
  controller: MentionExpandController,
  helpers: MentionRouteHelpers,
): Promise<void> {
  if (request.method !== "POST") {
    throw new SidecarError("method_not_allowed", "Use POST for mentions route.", 405);
  }
  await helpers.requireSessionScope("orchestration:read");
  helpers.requireJsonContentType(request);
  const body = await readJsonBody(request);
  const environmentId = readString(body, "environmentId");
  if (!environmentId) {
    throw new SidecarError("invalid_request", '"environmentId" is required.', 400);
  }
  await helpers.requireLocalEnv(environmentId);

  if (action === "cancel") {
    const requestId = readString(body, "requestId");
    if (!requestId) {
      throw new SidecarError("invalid_request", '"requestId" is required.', 400);
    }
    controller.cancel(requestId);
    deps.dingtalk?.cancel(requestId);
    deps.jarvis?.cancel(requestId);
    sendJson(response, 200, { cancelled: true });
    return;
  }

  if (action === "expand") {
    const mentions = parseMentions(body.mentions);
    const requestId = readString(body, "requestId");
    const abortController = requestId ? controller.register(requestId) : new AbortController();
    const deadline = AbortSignal.timeout(MENTION_EXPAND_TIMEOUT_MS);
    const signal = AbortSignal.any([abortController.signal, deadline]);
    const webpageDeadline = AbortSignal.timeout(WEBPAGE_MENTION_EXPAND_TIMEOUT_MS);
    const webpageSignal = AbortSignal.any([abortController.signal, webpageDeadline]);

    try {
      const dingtalkMentions = mentions.filter((m) => m.sourceId === "dingtalk");
      const jarvisMentions = mentions.filter((m) => m.sourceId === "jarvis");
      const memoryMentions = mentions.filter((m) => m.sourceId === "memory");
      const webpageMentions = mentions.filter((m) => m.sourceId === "webpage");
      const libraryMentions = mentions.filter((m) => m.sourceId === "library");
      const slackMentions = mentions.filter((m) => m.sourceId === "slack");

      const tasks: Promise<readonly ExpandedMentionBlock[]>[] = [];
      if (memoryMentions.length > 0) {
        if (!deps.memory) {
          throw new SidecarError("service_unavailable", "Hindsight 记忆服务未启用。", 503);
        }
        tasks.push(deps.memory.expandMentionBlocks(memoryMentions, { failClosed: true, signal }));
      }
      if (dingtalkMentions.length > 0) {
        if (!deps.dingtalk) {
          throw new SidecarError("service_unavailable", "钉钉服务未启用。", 503);
        }
        tasks.push(
          deps.dingtalk
            .expand(dingtalkMentions, {
              signal,
              timeoutMs: MENTION_EXPAND_TIMEOUT_MS,
              failClosed: true,
            })
            .then((map) => {
              const raw = [...map.values()][0] ?? "";
              return [
                {
                  sourceId: "dingtalk" as const,
                  filename: "dingtalk-context.txt",
                  text: truncateMentionText(raw, MENTION_MAX_ITEM_CHARS, "\n…（上下文已截断）"),
                },
              ];
            }),
        );
      }
      if (jarvisMentions.length > 0) {
        if (!deps.jarvis) {
          throw new SidecarError("service_unavailable", "Jarvis 服务未启用。", 503);
        }
        tasks.push(
          deps.jarvis
            .expand(jarvisMentions, {
              signal,
              timeoutMs: MENTION_EXPAND_TIMEOUT_MS,
              failClosed: true,
            })
            .then((map) => {
              const raw = [...map.values()][0] ?? "";
              return [
                {
                  sourceId: "jarvis" as const,
                  filename: "jarvis-context.txt",
                  text: truncateMentionText(raw, MENTION_MAX_ITEM_CHARS, "\n…（上下文已截断）"),
                },
              ];
            }),
        );
      }
      if (webpageMentions.length > 0) {
        if (!deps.firecrawl) {
          throw new SidecarError("service_unavailable", "网页抓取服务未启用。", 503);
        }
        tasks.push(
          deps.firecrawl.expandMentions(webpageMentions, {
            signal: webpageSignal,
          }),
        );
      }
      if (libraryMentions.length > 0) {
        if (!deps.library) {
          throw new SidecarError("service_unavailable", "本地资料库服务未启用。", 503);
        }
        tasks.push(
          deps.library.expandMentions(libraryMentions, {
            signal,
          }),
        );
      }
      if (slackMentions.length > 0) {
        if (!deps.slack) {
          throw new SidecarError("service_unavailable", "Slack 服务未启用。", 503);
        }
        tasks.push(
          deps.slack.expandMentions(slackMentions, {
            signal,
          }),
        );
      }

      const blocks = (await Promise.all(tasks)).flat();
      const bounded = boundExpandedMentionBlocks(blocks, MENTION_MAX_TURN_CHARS);
      sendJson(response, 200, { blocks: bounded });
    } finally {
      if (requestId) controller.done(requestId, abortController);
    }
    return;
  }

  throw new SidecarError("not_found", "Unknown mentions route.", 404);
}
