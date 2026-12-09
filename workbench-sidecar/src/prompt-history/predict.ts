import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";
import type { ThreadPinnedPagesStore } from "../memory/threadPinnedPages.ts";
import { extractGeminiRawText } from "../shared/geminiClient.ts";
import type { Logger } from "../shared/logger.ts";
import type { ModelService } from "../shared/modelService.ts";
import { redactSensitiveText } from "../shared/sanitize.ts";
import { isRecord } from "../util.ts";
import { cleanPromptText, extractHumanMessageText, visiblePromptLength } from "./cleaner.ts";
import type {
  PromptHistoryEntry,
  PromptHistoryServiceLike,
  PromptPredictDegradedCode,
  PromptPredictFeedbackInput,
  PromptPredictRequest,
  PromptPredictResult,
  PromptPredictServiceLike,
  PromptPredictStats,
} from "./types.ts";

const DEFAULT_TIMEOUT_MS = 4_500;
const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 128;
const MAX_CONTEXT_CACHE_ENTRIES = 32;
const MAX_PREFIX_CHARS = 700;
const LONG_DRAFT_HEAD_CHARS = 160;
const LONG_DRAFT_TAIL_CHARS = 540;
const MAX_SUFFIX_CHARS = 240;
const MAX_USER_QUERY_ROWS = 8;
const MAX_ASSISTANT_QUERY_ROWS = 40;
const MAX_CONVERSATION_TURNS = 6;
const MAX_CONVERSATION_TOTAL_CHARS = 1_800;
const MAX_USER_TURN_CHARS = 240;
const MAX_ASSISTANT_TURN_CHARS = 320;
const MAX_LATEST_ASSISTANT_TURN_CHARS = 680;
const MAX_VISIBLE_COMPLETION_CHARS = 84;
const MAX_RAW_COMPLETION_CHARS = 220;
const MAX_REPLACE_TAIL_CHARS = 24;
const MAX_PINNED_NAMES = 4;
const MAX_RELEVANT_HISTORY_EXAMPLES = 2;
const MAX_HISTORY_VISIBLE_CHARS = 140;
const MAX_HISTORY_RAW_CHARS = 300;
const MODEL_CHIP_VISIBLE_WEIGHT = 14;
const MIN_REMAINING_RETRY_MS = 300;
const MAX_LATENCY_SAMPLES = 100;

const CJK_RUN_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const HAN_CHAR_PATTERN = /\p{Script=Han}/u;
const PREFIX_ENDING_HAN_PATTERN = /\p{Script=Han}[ \t]*$/u;
const ASCII_WORD_PATTERN = /[a-z0-9][a-z0-9._/-]{1,31}/gi;
const ASCII_WORD_CHAR = /[a-zA-Z0-9_]/u;
const MEANINGFUL_CHAR_PATTERN = /[\p{L}\p{N}]/u;
const MODEL_MENTION_PATTERN = /(?<![^\s,(["'])model:([a-zA-Z][a-zA-Z0-9_-]*)\/([^\s,"']+)/gu;
const LEAKED_MODEL_PLACEHOLDER_PATTERN = /^(?:\[模型:[^\]\r\n]{1,64}\][ \t]*)+/u;
const MODEL_INTENT_PATTERN =
  /(?:派发?|排两|子任务|模型|model:|审查|独立|双模型|x?high|claude|gpt|codex|gemini|opus|astra|工作树)/iu;
const CHINESE_FILLER_BIGRAMS: ReadonlySet<string> = new Set([
  "帮我",
  "给我",
  "让我",
  "我看",
  "看看",
  "一下",
  "一个",
  "这个",
  "那个",
  "可以",
  "什么",
  "怎么",
  "现在",
  "已经",
  "还是",
  "应该",
  "没有",
  "不是",
  "就是",
  "然后",
  "如果",
  "因为",
  "所以",
  "但是",
  "或者",
  "以及",
  "需要",
  "直接",
  "先看",
  "上面",
  "下面",
]);

const ENGLISH_STOP_WORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "have",
  "will",
  "your",
  "can",
  "are",
  "was",
  "not",
  "but",
  "all",
  "one",
  "two",
  "fix",
  "add",
  "use",
  "get",
  "set",
  "run",
  "try",
  "see",
  "let",
  "how",
  "why",
  "what",
  "when",
  "check",
  "update",
  "make",
  "please",
]);
const CONTEXT_LINK_PATTERN =
  /!?\[([^[\]\n]{1,200})\]\(t3-context:\/\/v1\/[a-z][a-z0-9-]{0,39}\/[a-z0-9_-]{1,128}\)/gi;
const ABSTAIN_PREFIX_PATTERN = /^<?(?:NONE|EMPTY|NULL|无)>?(?:[\s，,。：:！!（(]|$)/iu;
const REPLACE_TAG_PATTERN = /^<REPLACE:([^>\r\n]{1,32})>([\s\S]+)$/u;
const ASSISTANT_VOICE_PREFIX =
  /^(?:好的[，,。！!]?\s*(?:我|已|来|下面|这里|接下来)|可以[，,。！!]?\s*(?:我|没问题)|没问题[，,。！!]?\s*我|当然可以|收到[，,。！!]?|明白[，,。！!]?|我来帮你|我已经|我已将|已按|已完成|sure[,\s]+i|of course[,\s]+i|here(?:'s| is)\b|i(?:'ll| can| will| have)\b|let me\b)/i;
const MARKDOWN_FILE_LINK_PATTERN = /\[([^[\]\n]{1,200})\]\(file:\/\/[^)\s]+\)/g;
const ENVELOPE_TAG_PATTERN =
  /<(?:t3_context\b[^>]*|assistant_citations|hindsight_knowledge|hindsight_memory|hindsight_page_refresh)>[\s\S]*?<\/(?:t3_context|assistant_citations|hindsight_knowledge|hindsight_memory|hindsight_page_refresh)>/gi;
const DUPLICATE_CLAUSE_PUNCT = /^[，。；！？、,;:：]/u;
const PREFIX_ENDING_CLAUSE_PUNCT = /[，。；！？、,;:：][ \t]*$/u;
const PREFIX_ENDING_ASCII_SENTENCE_PUNCT = /[.,!?;:]$/u;

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/iu,
  /\b(?:AIza[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/u,
  /-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----/u,
  /(?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret[-_]?key|password|passwd|authorization|cookie|magpie_web_key)\s*[:=]\s*\S{6,}/iu,
  /\bhttps?:\/\/[^/\s:@]+:[^/\s@]{4,}@/iu,
];

const MODEL_SENTENCE_PUNCTUATION = ".;:!?";
const MODEL_CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

// Lightweight Chinese IME homophone/near-homophone normalization for fuzzy history recall
// (e.g. "排两个" -> "派两个" matching "派发两个子任务...").
const HOMOPHONE_GROUPS: readonly string[] = [
  "派排牌拍",
  "在再载",
  "做作座坐",
  "的得地",
  "像象向项",
  "以已艺易意",
  "那哪拿",
  "他她它踏",
  "进近尽禁",
  "是事试市示室视",
  "发法罚",
  "查察插叉",
  "改该概盖",
  "建见健件键",
  "写些鞋",
  "测策侧册",
  "把吧爸霸",
  "提题体替",
  "复副付负服符",
  "部步布补不",
  "配赔佩",
  "删山闪",
  "清轻请青",
  "关观官管",
  "开凯",
  "选宣旋",
  "调条跳",
  "跑泡抛",
  "连联链炼",
  "和合何核盒",
  "分份粉纷",
  "模摸磨魔",
  "任认人仁",
  "页也业夜",
  "库苦酷裤",
  "图途突涂",
  "版板办半伴",
  "按安案暗",
  "两俩亮量",
  "个各哥隔",
  "审深身神",
  "方放房防",
  "完万玩晚",
  "理里李利力",
  "直只知值制志置",
  "接节结界解",
  "上尚伤商",
  "线现显限先",
  "署数属树书输",
  "优有又友由游",
  "化画话划滑",
  "全权圈泉",
  "延研演言验",
  "迟持池吃",
  "默没莫磨",
  "展战站占",
  "折这者着",
  "叠跌蝶",
  "记计技既寄机基",
  "卡看刊",
  "片偏篇便",
  "新心信辛",
  "切且",
  "换还环缓",
  "回会汇慧",
  "退推",
  "重中终种",
  "构够购",
  "编变便边",
  "报保包宝",
  "错措挫",
  "修休秀",
  "正整证政",
  "定顶订",
  "位为未维委",
  "问文闻稳",
  "答大打达",
  "搜收熟手",
  "索所锁缩",
  "添天田填",
  "加家佳假",
  "移一医依仪",
  "除出初触",
  "藏仓厂场",
  "点电典店",
  "动懂东冬",
  "光广逛",
  "标表",
  "盘判盼",
  "窗创床",
  "口扣",
  "栏蓝览懒",
  "并病冰兵",
  "冲充虫",
  "拉啦",
  "取去区趋",
  "送松颂",
  "远原元园源",
  "端段短断",
  "本笨奔",
  "务物误无五",
  "器起气弃",
  "日入",
];

const HOMOPHONE_CHAR_MAP = new Map<string, string>();
for (const group of HOMOPHONE_GROUPS) {
  const chars = [...group];
  const canonical = chars[0];
  if (!canonical) continue;
  for (const ch of chars) {
    if (!HOMOPHONE_CHAR_MAP.has(ch)) {
      HOMOPHONE_CHAR_MAP.set(ch, canonical);
    }
  }
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

const CJK_WORD_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

function buildPredictionSystemInstruction(options: {
  readonly allowReplace: boolean;
  readonly allowModelMention: boolean;
}): string {
  const lines: string[] = [
    "你是输入框实时提示词补全器。站在「用户本人」角度，紧接在 <prefix> 后输出最自然、简短的一行续写。",
    "规则：",
    "1. 只输出紧接在 <prefix> 末尾的文本，不重复 <prefix> 末尾字词，不加引号、标签或解释；通常续写 4～24 字或一个自然短句，宁短勿凑长。",
    "2. 优先顺延【最近对话】语境（尤其是助手最后提出的问题、选项或待确认动作）；绝不复读用户在【最近对话】里已经发过的上一条消息。",
    "3. 绝不以 AI 助手口吻回复（禁止「好的，我来…」「已帮你…」）。",
    "4. 英文续写若在完整单词后接新词，开头保留 1 个空格；若补全半个单词，紧接字母不加空格。",
    "5. 单行输出不换行；若 <suffix> 非空需自然衔接到 <suffix> 之前；没有把握时只输出 <NONE>。",
  ];

  let nextRule = 6;
  if (options.allowReplace) {
    lines.push(
      `${String(nextRule)}. 仅当 <prefix> 末尾明显是中文同音错字或口语简写且【相关历史表达】能明确对应完整指令时，才用 <REPLACE:原末尾片段>完整替换文本 输出（原末尾片段必须与 <prefix> 末尾逐字一致）；无错字时禁止使用 <REPLACE:>。`,
    );
    nextRule += 1;
  }
  if (options.allowModelMention) {
    lines.push(
      `${String(nextRule)}. 仅当用户输入明确呼应带 model:xxx/yyy 的【相关历史表达】时，原样保留其中的完整 model:xxx/yyy，切勿编造简写或在普通句子里强行插入模型标签。`,
    );
  }

  lines.push(
    "示例：",
    "- <prefix>项目设置里的文件夹多了</prefix> -> 也不好看，默认折叠吧",
    "- <prefix>把上面的改动</prefix> -> 跑一下测试确认没问题",
    "- <prefix>check the</prefix> ->  api boundary cases",
    "- <prefix>impl</prefix> -> ement the retry logic",
  );
  if (options.allowReplace && options.allowModelMention) {
    lines.push(
      "- <prefix>排两个</prefix>（相关历史含「派发两个子任务审查方案，模型用 model:p/a 和 model:p/b」） -> <REPLACE:排两个>派发两个子任务审查方案，模型用 model:p/a 和 model:p/b",
    );
  }

  return lines.join("\n");
}

export interface ConversationTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface ThreadContextSnapshot {
  readonly threadTitle: string | null;
  readonly projectId: string | null;
  readonly projectTitle: string | null;
  readonly workspaceRoot: string | null;
  readonly folderNames: readonly string[];
  readonly pinnedNames: readonly string[];
  readonly turns: readonly ConversationTurn[];
  readonly recentUserTexts: readonly string[];
  readonly contextVersion: string;
}

export interface CleanedPrefixForPrediction {
  readonly prosePrefix: string;
  readonly mentionedModels: readonly string[];
  readonly hasProse: boolean;
}

export interface SelectedHistoryForPrompt {
  readonly topHabits: readonly string[];
  readonly relevantExamples: readonly string[];
}

export interface SanitizedPrediction {
  readonly completion: string;
  readonly replaceChars: number;
}

export interface PromptPredictServiceOptions {
  readonly databasePath: string;
  readonly promptHistory: PromptHistoryServiceLike;
  readonly modelService: Pick<ModelService, "generateContent" | "status">;
  readonly threadPinnedPages?: Pick<ThreadPinnedPagesStore, "getThreadState"> &
    Partial<Pick<ThreadPinnedPagesStore, "getDefaultPinnedItems">>;
  readonly resolveBankForWorkspace?: (workspaceRoot: string) => string | null;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

interface CacheRecord {
  readonly scopeKey: string;
  readonly prefix: string;
  readonly completion: string;
  readonly replaceChars: number;
  readonly model: string | null;
  readonly expiresAt: number;
}

interface IndexedHistoryEntry {
  readonly entry: PromptHistoryEntry;
  readonly text: string;
  readonly lower: string;
  readonly exactCjk: string;
  readonly canonicalLower: string;
  readonly canonicalCjk: string;
  readonly visibleLen: number;
  readonly hasModelMention: boolean;
  readonly lastUsedMs: number;
  readonly exactCjkBigrams: ReadonlySet<string>;
  readonly fuzzyCjkBigrams: ReadonlySet<string>;
  readonly asciiTokens: ReadonlySet<string>;
}

interface InflightPredictionEntry {
  readonly controller: AbortController;
  subscribers: number;
  readonly promise: Promise<PromptPredictResult>;
}

interface ModelMentionSpan {
  readonly instanceId: string;
  readonly model: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

function countOf(text: string, char: string): number {
  return text.split(char).length - 1;
}

function trimModelSlug(slug: string): string {
  let end = slug.length;
  const unmatched = new Map<string, number>();
  while (end > 0) {
    const last = slug[end - 1]!;
    if (MODEL_SENTENCE_PUNCTUATION.includes(last)) {
      end -= 1;
      continue;
    }
    const opening = MODEL_CLOSING_BRACKETS[last];
    if (opening === undefined) break;
    const excess = unmatched.get(last) ?? countOf(slug, last) - countOf(slug, opening);
    if (excess <= 0) break;
    unmatched.set(last, excess - 1);
    end -= 1;
  }
  return slug.slice(0, end);
}

function collectModelMentions(text: string): readonly ModelMentionSpan[] {
  if (!text.includes("model:")) return [];
  const spans: ModelMentionSpan[] = [];
  for (const match of text.matchAll(MODEL_MENTION_PATTERN)) {
    const instanceId = match[1]!;
    const model = trimModelSlug(match[2]!);
    if (model.length === 0) continue;
    const start = match.index;
    const end = start + "model:".length + instanceId.length + 1 + model.length;
    spans.push({
      instanceId,
      model,
      source: text.slice(start, end),
      start,
      end,
    });
  }
  return spans;
}

export function containsSensitiveCredential(text: string): boolean {
  if (!text) return false;
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
}

export function cleanPrefixForPrediction(rawPrefix: string): CleanedPrefixForPrediction {
  const spans = collectModelMentions(rawPrefix);
  const models: string[] = [];
  let rebuilt = "";
  let cursor = 0;

  for (const span of spans) {
    rebuilt += rawPrefix.slice(cursor, span.start);
    const shortName = span.model.split("/").pop()?.trim() || span.model.trim();
    if (shortName.length > 0 && !models.includes(shortName)) {
      models.push(shortName);
    }
    rebuilt += `[模型:${shortName}]`;
    cursor = span.end;
  }
  rebuilt += rawPrefix.slice(cursor);

  const withReadableLinks = rebuilt.replace(CONTEXT_LINK_PATTERN, "[$1]");
  const prosePrefix = withReadableLinks.replace(/^[ \t]+/u, "").replace(/[ \t]{2,}/gu, " ");
  let plainWithoutChips = "";
  let plainCursor = 0;
  for (const span of spans) {
    plainWithoutChips += rawPrefix.slice(plainCursor, span.start);
    plainCursor = span.end;
  }
  plainWithoutChips += rawPrefix.slice(plainCursor);
  const hasProse = plainWithoutChips.replace(CONTEXT_LINK_PATTERN, " ").trim().length > 0;
  return {
    prosePrefix,
    mentionedModels: models,
    hasProse,
  };
}

function sliceHeadPreservingTokens(rawPrefix: string, maxChars: number): string {
  if (rawPrefix.length <= maxChars) return rawPrefix;
  let end = maxChars;
  for (const span of collectModelMentions(rawPrefix)) {
    if (span.start < end && span.end > end) {
      end = span.start;
      break;
    }
  }
  const linkRegex = new RegExp(CONTEXT_LINK_PATTERN.source, CONTEXT_LINK_PATTERN.flags);
  for (const match of rawPrefix.matchAll(linkRegex)) {
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    if (matchStart < end && matchEnd > end) {
      end = matchStart;
      break;
    }
  }
  if (end > 0) {
    const prevCode = rawPrefix.charCodeAt(end - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      end -= 1;
    }
  }
  return rawPrefix.slice(0, end).trimEnd();
}

function slicePrefixPreservingTokens(rawPrefix: string, maxChars: number): string {
  if (rawPrefix.length <= maxChars) return rawPrefix;
  let start = rawPrefix.length - maxChars;
  // Avoid cutting in the middle of a `model:...` or `t3-context://` token.
  for (const span of collectModelMentions(rawPrefix)) {
    if (span.start < start && span.end > start) {
      start = span.end;
      break;
    }
  }
  const linkRegex = new RegExp(CONTEXT_LINK_PATTERN.source, CONTEXT_LINK_PATTERN.flags);
  for (const match of rawPrefix.matchAll(linkRegex)) {
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    if (matchStart < start && matchEnd > start) {
      start = matchEnd;
      break;
    }
  }
  // Avoid splitting surrogate pairs.
  if (start > 0 && start < rawPrefix.length) {
    const code = rawPrefix.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    }
  }
  return rawPrefix.slice(start);
}

function openReadOnly(databasePath: string): DatabaseSync {
  const url = pathToFileURL(databasePath);
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, {
    readOnly: true,
    timeout: 300,
  });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 300");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function truncateMiddle(
  text: string,
  maxChars: number,
  headChars: number,
  tailChars: number,
): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, headChars).trimEnd()} … ${text.slice(-tailChars).trimStart()}`;
}

function cleanAssistantMessage(raw: string, isLatest: boolean): string {
  const stripped = redactSensitiveText(
    raw
      .replace(ENVELOPE_TAG_PATTERN, " ")
      .replace(MARKDOWN_FILE_LINK_PATTERN, "$1")
      .replace(/```[\s\S]*?```/g, " [code] ")
      .replace(/\r?\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  if (isLatest) {
    return truncateMiddle(stripped, MAX_LATEST_ASSISTANT_TURN_CHARS, 220, 440);
  }
  return truncateMiddle(stripped, MAX_ASSISTANT_TURN_CHARS, 120, 185);
}

function canonicalizeChineseHomophones(text: string): string {
  let out = "";
  for (const ch of text) {
    out += HOMOPHONE_CHAR_MAP.get(ch) ?? ch;
  }
  return out;
}

const CANONICAL_CHINESE_FILLER_BIGRAMS: ReadonlySet<string> = new Set(
  [...CHINESE_FILLER_BIGRAMS].map((bg) => canonicalizeChineseHomophones(bg)),
);

function extractCjkOnly(text: string): string {
  let out = "";
  for (const match of text.matchAll(CJK_RUN_PATTERN)) {
    out += match[0];
  }
  return out;
}

function extractCjkBigrams(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0];
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function extractMeaningfulAsciiTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(ASCII_WORD_PATTERN)) {
    const token = match[0];
    if (token.length < 3 || ENGLISH_STOP_WORDS.has(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

function hasContiguousCjkMatch(prefixCjk: string, candidateCjk: string, minLen = 3): boolean {
  if (prefixCjk.length < minLen || candidateCjk.length < minLen) return false;
  for (let i = 0; i <= prefixCjk.length - minLen; i += 1) {
    if (candidateCjk.includes(prefixCjk.slice(i, i + minLen))) {
      return true;
    }
  }
  return false;
}

function isShortHeadSubsequence(needle: string, haystack: string): boolean {
  if (needle.length < 2 || needle.length > 6 || haystack.length < needle.length) return false;
  if (needle[0] !== haystack[0]) return false;
  const maxWindow = Math.min(haystack.length, needle.length + 3);
  let pos = 1;
  for (let i = 1; i < needle.length; i += 1) {
    const found = haystack.indexOf(needle[i]!, pos);
    if (found < 0 || found >= maxWindow) return false;
    pos = found + 1;
  }
  return true;
}

function buildIndexedHistory(
  entries: readonly PromptHistoryEntry[],
): readonly IndexedHistoryEntry[] {
  const indexed: IndexedHistoryEntry[] = [];
  for (const entry of entries) {
    const text = entry.text.trim();
    if (text.length < 4 || text.length > MAX_HISTORY_RAW_CHARS) continue;
    const visibleLen = visiblePromptLength(text);
    if (visibleLen < 4 || visibleLen > MAX_HISTORY_VISIBLE_CHARS) continue;
    if (containsSensitiveCredential(text)) continue;

    const lower = text.toLowerCase();
    const canonicalLower = canonicalizeChineseHomophones(lower);
    indexed.push({
      entry,
      text,
      lower,
      exactCjk: extractCjkOnly(lower),
      canonicalLower,
      canonicalCjk: extractCjkOnly(canonicalLower),
      visibleLen,
      hasModelMention: text.includes("model:"),
      lastUsedMs: Date.parse(entry.lastUsedAt) || 0,
      exactCjkBigrams: extractCjkBigrams(lower),
      fuzzyCjkBigrams: extractCjkBigrams(canonicalLower),
      asciiTokens: extractMeaningfulAsciiTokens(lower),
    });
  }
  return indexed;
}

function isNearDuplicateHistory(
  candidate: IndexedHistoryEntry,
  chosen: readonly IndexedHistoryEntry[],
): boolean {
  for (const existing of chosen) {
    if (existing.lower.includes(candidate.lower) || candidate.lower.includes(existing.lower)) {
      return true;
    }
    const candSize = candidate.exactCjkBigrams.size + candidate.asciiTokens.size;
    if (candSize < 3) continue;
    let shared = 0;
    for (const token of candidate.exactCjkBigrams) {
      if (existing.exactCjkBigrams.has(token)) shared += 1;
    }
    for (const token of candidate.asciiTokens) {
      if (existing.asciiTokens.has(token)) shared += 1;
    }
    if (shared / candSize >= 0.65) {
      return true;
    }
  }
  return false;
}

function selectHistoryFromIndexed(
  indexed: readonly IndexedHistoryEntry[],
  prefix: string,
  projectId: string | null,
  nowMs: number,
  excludeTexts: readonly string[] = [],
): SelectedHistoryForPrompt {
  if (indexed.length === 0) {
    return { topHabits: [], relevantExamples: [] };
  }

  const trimmedPrefixLower = prefix.trim().toLowerCase();
  if (trimmedPrefixLower.length < 2) {
    return { topHabits: [], relevantExamples: [] };
  }

  const exactPrefixCjk = extractCjkOnly(trimmedPrefixLower);
  const canonicalPrefixLower = canonicalizeChineseHomophones(trimmedPrefixLower);
  const canonicalPrefixCjk = extractCjkOnly(canonicalPrefixLower);
  const exactPrefixCjkBigrams = extractCjkBigrams(trimmedPrefixLower);
  const fuzzyPrefixCjkBigrams = extractCjkBigrams(canonicalPrefixLower);
  const prefixAsciiTokens = extractMeaningfulAsciiTokens(trimmedPrefixLower);
  const prefixHasModelIntent = MODEL_INTENT_PATTERN.test(prefix);

  const normalizedExcludes = excludeTexts
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  const isExcludedRecentTurn = (itemLower: string): boolean => {
    for (const recent of normalizedExcludes) {
      if (recent === itemLower) return true;
      const minLen = Math.min(recent.length, itemLower.length);
      if (minLen >= 10 && (recent.includes(itemLower) || itemLower.includes(recent))) {
        return true;
      }
    }
    return false;
  };

  interface RelevantCandidate {
    readonly item: IndexedHistoryEntry;
    readonly score: number;
  }
  const relevantCandidates: RelevantCandidate[] = [];

  for (const item of indexed) {
    if (item.lower === trimmedPrefixLower) continue;
    if (isExcludedRecentTurn(item.lower)) continue;
    // Never inject model:xxx/yyy dispatch templates unless current input signals model/dispatch intent.
    if (item.hasModelMention && !prefixHasModelIntent) continue;

    const exactPrefixStart =
      (canonicalPrefixCjk.length >= 2 || trimmedPrefixLower.length >= 4) &&
      item.lower.startsWith(trimmedPrefixLower);
    const homophonePrefixStart =
      canonicalPrefixCjk.length >= 2 &&
      (item.canonicalLower.startsWith(canonicalPrefixLower) ||
        isShortHeadSubsequence(canonicalPrefixCjk, item.canonicalCjk));

    // Skip one-off long messages/complaints unless directly matched as a short prefix start.
    if (
      item.entry.count < 2 &&
      !(item.visibleLen <= 40 && (exactPrefixStart || homophonePrefixStart))
    ) {
      continue;
    }

    let exactCjkHits = 0;
    let substantiveCjkHits = 0;
    for (const token of exactPrefixCjkBigrams) {
      if (item.exactCjkBigrams.has(token)) {
        exactCjkHits += 1;
        if (!CHINESE_FILLER_BIGRAMS.has(token)) substantiveCjkHits += 1;
      }
    }

    let fuzzyCjkHits = 0;
    let substantiveFuzzyHits = 0;
    for (const token of fuzzyPrefixCjkBigrams) {
      if (item.fuzzyCjkBigrams.has(token)) {
        fuzzyCjkHits += 1;
        if (!CANONICAL_CHINESE_FILLER_BIGRAMS.has(token)) substantiveFuzzyHits += 1;
      }
    }

    let asciiHits = 0;
    for (const token of prefixAsciiTokens) {
      if (item.asciiTokens.has(token)) asciiHits += 1;
    }

    const exactCjkRatio =
      exactPrefixCjkBigrams.size > 0 ? exactCjkHits / exactPrefixCjkBigrams.size : 0;
    const fuzzyCjkRatio =
      fuzzyPrefixCjkBigrams.size > 0 ? fuzzyCjkHits / fuzzyPrefixCjkBigrams.size : 0;
    const asciiRatio = prefixAsciiTokens.size > 0 ? asciiHits / prefixAsciiTokens.size : 0;
    const contiguousPhraseHit = hasContiguousCjkMatch(exactPrefixCjk, item.exactCjk, 4);

    const matchedEnough =
      exactPrefixStart ||
      homophonePrefixStart ||
      (contiguousPhraseHit && substantiveCjkHits >= 2) ||
      (substantiveCjkHits >= 2 && exactCjkRatio >= 0.45) ||
      (substantiveCjkHits >= 1 && exactCjkRatio >= 0.5 && item.entry.count >= 2) ||
      (substantiveFuzzyHits >= 2 && fuzzyCjkRatio >= 0.5) ||
      (asciiHits >= 1 && asciiRatio >= 0.4);
    if (!matchedEnough) continue;

    const sameProject = projectId !== null && item.entry.projectIds.includes(projectId);
    const ageDays = Math.max(0, (nowMs - item.lastUsedMs) / (24 * 60 * 60 * 1000));
    const recencyBoost = 0.5 + 0.5 * Math.pow(0.5, ageDays / 14);
    const freqBoost = Math.log2(Math.max(1, item.entry.count) + 1) * 0.35;
    const fullBoost =
      item.entry.kind === "full" ? (exactPrefixStart || homophonePrefixStart ? 0.65 : 0.3) : 0;
    const score =
      ((exactPrefixStart ? 4.2 : 0) +
        (homophonePrefixStart ? 3.2 : 0) +
        exactCjkRatio * 3.8 +
        fuzzyCjkRatio * 2.4 +
        asciiRatio * 3.4 +
        (sameProject ? 0.8 : 0) +
        freqBoost +
        fullBoost) *
      recencyBoost;

    relevantCandidates.push({ item, score });
  }

  relevantCandidates.sort((a, b) => b.score - a.score || b.item.lastUsedMs - a.item.lastUsedMs);

  const chosenItems: IndexedHistoryEntry[] = [];
  const relevantExamples: string[] = [];
  for (const { item } of relevantCandidates) {
    if (relevantExamples.length >= MAX_RELEVANT_HISTORY_EXAMPLES) break;
    if (isNearDuplicateHistory(item, chosenItems)) continue;
    chosenItems.push(item);
    relevantExamples.push(item.text);
  }

  return { topHabits: [], relevantExamples };
}

export function selectRelevantHistoryExamples(
  entries: readonly PromptHistoryEntry[],
  prefix: string,
  projectId: string | null,
  limit: number = MAX_RELEVANT_HISTORY_EXAMPLES,
  excludeTexts: readonly string[] = [],
): readonly string[] {
  const indexed = buildIndexedHistory(entries);
  const selected = selectHistoryFromIndexed(indexed, prefix, projectId, Date.now(), excludeTexts);
  return selected.relevantExamples.slice(0, limit);
}

export function extractConversationContext(options: {
  readonly databasePath: string;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly freshSession?: boolean;
  readonly threadPinnedPages?: Pick<ThreadPinnedPagesStore, "getThreadState"> &
    Partial<Pick<ThreadPinnedPagesStore, "getDefaultPinnedItems">>;
  readonly resolveBankForWorkspace?: (workspaceRoot: string) => string | null;
}): ThreadContextSnapshot {
  let threadTitle: string | null = null;
  let resolvedProjectId = options.projectId;
  let projectTitle: string | null = null;
  let resolvedWorkspaceRoot: string | null = null;
  const turns: ConversationTurn[] = [];
  const recentUserTexts: string[] = [];
  let messageVersion = options.freshSession ? "fresh" : "none";

  let db: DatabaseSync | null = null;
  try {
    if (fs.existsSync(options.databasePath)) {
      db = openReadOnly(options.databasePath);
    }
  } catch {
    db = null;
  }

  if (db) {
    try {
      const tables = new Set<string>();
      try {
        const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
        for (const row of tableRows) {
          if (isRecord(row) && typeof row.name === "string") {
            tables.add(row.name);
          }
        }
      } catch {
        // Ignore schema read failure.
      }

      if (options.threadId && tables.has("orchestration_v2_projection_threads")) {
        try {
          const threadRow = db
            .prepare(
              "SELECT title, project_id FROM orchestration_v2_projection_threads WHERE thread_id = ?",
            )
            .get(options.threadId);
          if (isRecord(threadRow)) {
            if (typeof threadRow.title === "string" && threadRow.title.trim().length > 0) {
              threadTitle = redactSensitiveText(threadRow.title.trim());
            }
            // Authoritative project resolution from persisted thread row.
            if (
              typeof threadRow.project_id === "string" &&
              threadRow.project_id.trim().length > 0
            ) {
              resolvedProjectId = threadRow.project_id.trim();
            }
          }
        } catch {
          // Isolate thread row read failure.
        }
      }

      if (
        options.threadId &&
        !options.freshSession &&
        tables.has("orchestration_v2_projection_messages")
      ) {
        try {
          const versionRow = db
            .prepare(
              `SELECT COUNT(*) AS cnt, MAX(rowid) AS max_rowid, MAX(created_at) AS max_at, MAX(length(payload_json)) AS max_len
               FROM orchestration_v2_projection_messages
               WHERE thread_id = ? AND streaming = 0 AND role IN ('user', 'assistant')`,
            )
            .get(options.threadId);
          if (isRecord(versionRow)) {
            const cnt = typeof versionRow.cnt === "number" ? versionRow.cnt : 0;
            const maxRow = typeof versionRow.max_rowid === "number" ? versionRow.max_rowid : 0;
            const maxAt = typeof versionRow.max_at === "string" ? versionRow.max_at : "";
            const maxLen = typeof versionRow.max_len === "number" ? versionRow.max_len : 0;
            messageVersion = `${String(cnt)}:${String(maxRow)}:${maxAt}:${String(maxLen)}`;
          }

          interface TimedTurn {
            readonly role: "user" | "assistant";
            readonly text: string;
            readonly createdAt: string;
            readonly rowid: number;
          }

          const userRows = db
            .prepare(
              `SELECT rowid, message_id, created_at, payload_json
               FROM orchestration_v2_projection_messages
               WHERE thread_id = ?
                 AND streaming = 0
                 AND role = 'user'
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(options.threadId, MAX_USER_QUERY_ROWS);

          const assistantRows = db
            .prepare(
              `SELECT rowid, message_id, run_id, created_at, payload_json
               FROM orchestration_v2_projection_messages
               WHERE thread_id = ?
                 AND streaming = 0
                 AND role = 'assistant'
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(options.threadId, MAX_ASSISTANT_QUERY_ROWS);

          const parsedUsers: TimedTurn[] = [];
          for (const row of userRows) {
            if (!isRecord(row)) continue;
            const payloadJson = typeof row.payload_json === "string" ? row.payload_json : null;
            if (!payloadJson) continue;
            let payload: unknown;
            try {
              payload = JSON.parse(payloadJson);
            } catch {
              continue;
            }
            const rawText = extractHumanMessageText({
              role: "user",
              messageId: typeof row.message_id === "string" ? row.message_id : null,
              payload,
            });
            if (!rawText) continue;
            const cleaned = redactSensitiveText(cleanPromptText(rawText));
            if (!cleaned || cleaned.startsWith("/")) continue;
            recentUserTexts.push(cleaned);
            const bounded = truncateMiddle(cleaned, MAX_USER_TURN_CHARS, 140, 85);
            parsedUsers.push({
              role: "user",
              text: bounded,
              createdAt: typeof row.created_at === "string" ? row.created_at : "",
              rowid: typeof row.rowid === "number" ? row.rowid : 0,
            });
            if (parsedUsers.length >= 4) break;
          }

          const parsedAssistants: TimedTurn[] = [];
          const seenRuns = new Set<string>();
          for (const row of assistantRows) {
            if (!isRecord(row)) continue;
            const payloadJson = typeof row.payload_json === "string" ? row.payload_json : null;
            if (!payloadJson) continue;
            let payload: unknown;
            try {
              payload = JSON.parse(payloadJson);
            } catch {
              continue;
            }
            if (!isRecord(payload) || typeof payload.text !== "string") continue;
            const rowid = typeof row.rowid === "number" ? row.rowid : 0;
            const runKey =
              typeof row.run_id === "string" && row.run_id.length > 0
                ? row.run_id
                : typeof row.message_id === "string"
                  ? row.message_id
                  : String(rowid);
            if (seenRuns.has(runKey)) continue;
            const cleaned = cleanAssistantMessage(payload.text, parsedAssistants.length === 0);
            if (cleaned.length < 4) continue;
            seenRuns.add(runKey);
            parsedAssistants.push({
              role: "assistant",
              text: cleaned,
              createdAt: typeof row.created_at === "string" ? row.created_at : "",
              rowid,
            });
            if (parsedAssistants.length >= 4) break;
          }

          const combinedNewestFirst = [...parsedUsers, ...parsedAssistants].toSorted(
            (a, b) => b.createdAt.localeCompare(a.createdAt) || b.rowid - a.rowid,
          );

          const selectedNewestFirst: TimedTurn[] = [];
          let totalChars = 0;
          for (const turn of combinedNewestFirst) {
            if (selectedNewestFirst.length >= MAX_CONVERSATION_TURNS) break;
            if (
              totalChars + turn.text.length > MAX_CONVERSATION_TOTAL_CHARS &&
              selectedNewestFirst.length >= 2
            ) {
              break;
            }
            selectedNewestFirst.push(turn);
            totalChars += turn.text.length;
          }
          // Guarantee latest user message survives even if assistant replies are verbose.
          const latestUser = parsedUsers[0];
          if (latestUser && !selectedNewestFirst.includes(latestUser)) {
            if (selectedNewestFirst.length >= MAX_CONVERSATION_TURNS) {
              selectedNewestFirst.pop();
            }
            selectedNewestFirst.push(latestUser);
          }

          selectedNewestFirst.sort(
            (a, b) => a.createdAt.localeCompare(b.createdAt) || a.rowid - b.rowid,
          );
          for (const item of selectedNewestFirst) {
            turns.push({ role: item.role, text: item.text });
          }
        } catch {
          // Isolate conversation message query failure.
        }
      }

      if (resolvedProjectId && tables.has("projection_projects")) {
        try {
          const projectRow = db
            .prepare("SELECT title, workspace_root FROM projection_projects WHERE project_id = ?")
            .get(resolvedProjectId);
          if (isRecord(projectRow)) {
            if (typeof projectRow.title === "string" && projectRow.title.trim().length > 0) {
              projectTitle = projectRow.title.trim();
            }
            if (
              typeof projectRow.workspace_root === "string" &&
              projectRow.workspace_root.trim().length > 0
            ) {
              resolvedWorkspaceRoot = projectRow.workspace_root.trim();
            }
          }
        } catch {
          // Isolate project metadata query failure.
        }
      }
    } finally {
      try {
        db.close();
      } catch {
        // Best-effort close on read-only handle.
      }
    }
  }

  const pinnedNames: string[] = [];
  if (options.threadId && options.threadPinnedPages) {
    try {
      const currentBankId = options.resolveBankForWorkspace
        ? resolvedWorkspaceRoot
          ? options.resolveBankForWorkspace(resolvedWorkspaceRoot)
          : null
        : undefined;
      if (currentBankId !== null) {
        const pinnedState = options.threadPinnedPages.getThreadState(options.threadId);
        const matchesCurrentBank =
          pinnedState !== null &&
          (currentBankId === undefined || pinnedState.bankId === currentBankId);
        const effectiveItems = matchesCurrentBank
          ? pinnedState.items
          : currentBankId !== undefined
            ? (options.threadPinnedPages.getDefaultPinnedItems?.(currentBankId) ?? [])
            : [];
        for (const item of effectiveItems) {
          const label = (item.lastKnownName || item.lastKnownFolderPath || "").trim();
          if (label.length > 0 && !pinnedNames.includes(label)) {
            pinnedNames.push(label);
            if (pinnedNames.length >= MAX_PINNED_NAMES) break;
          }
        }
      }
    } catch {
      // Isolate pinned page read failures from prompt prediction.
    }
  }

  const pinnedVersion = pinnedNames.join(",");
  return {
    threadTitle,
    projectId: resolvedProjectId,
    projectTitle,
    workspaceRoot: resolvedWorkspaceRoot,
    folderNames: [],
    pinnedNames,
    turns,
    recentUserTexts,
    contextVersion: `${messageVersion}|${pinnedVersion}|${resolvedProjectId ?? ""}|${resolvedWorkspaceRoot ?? ""}`,
  };
}

function stripOuterQuotes(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === "“" && last === "”") ||
      (first === "「" && last === "」")
    ) {
      return trimmed.slice(1, -1);
    }
  }
  return text;
}

function isAsciiWordOverlapSafe(overlap: string, leftBefore: string, rightAfter: string): boolean {
  // Only enforce word boundaries when the overlap involves ASCII word characters.
  if (!/[a-zA-Z0-9_]/u.test(overlap)) return true;
  const startsAsciiWord = ASCII_WORD_CHAR.test(overlap[0] ?? "");
  const endsAsciiWord = ASCII_WORD_CHAR.test(overlap[overlap.length - 1] ?? "");
  if (startsAsciiWord && leftBefore.length > 0 && ASCII_WORD_CHAR.test(leftBefore)) {
    return false;
  }
  if (endsAsciiWord && rightAfter.length > 0 && ASCII_WORD_CHAR.test(rightAfter)) {
    return false;
  }
  return true;
}

function trimPrefixOverlap(completion: string, prefix: string): string {
  if (!completion || !prefix) return completion;

  const compLower = completion.toLowerCase();
  const prefLower = prefix.toLowerCase();
  const prefTrimmed = prefix.trimEnd();
  const prefTrimmedLower = prefTrimmed.toLowerCase();

  if (prefTrimmedLower.length >= 2 && compLower.startsWith(prefTrimmedLower)) {
    const after = completion[prefTrimmedLower.length] ?? "";
    if (isAsciiWordOverlapSafe(prefTrimmed, "", after)) {
      return completion.slice(prefTrimmedLower.length);
    }
  }

  const tryOverlap = (candidatePrefix: string, candidatePrefixLower: string): string | null => {
    const maxOverlap = Math.min(28, candidatePrefixLower.length, compLower.length);
    for (let len = maxOverlap; len >= 2; len -= 1) {
      const candidate = compLower.slice(0, len);
      if (!candidatePrefixLower.endsWith(candidate)) continue;
      // Ignore whitespace-only overlaps so meaningful leading spaces stay intact.
      if (candidate.trim().length === 0) continue;
      const before = candidatePrefix[candidatePrefix.length - len - 1] ?? "";
      const after = completion[len] ?? "";
      if (!isAsciiWordOverlapSafe(completion.slice(0, len), before, after)) {
        continue;
      }
      return completion.slice(len);
    }
    return null;
  };

  const direct = tryOverlap(prefix, prefLower);
  if (direct !== null) return direct;

  if (prefTrimmedLower.length !== prefLower.length) {
    const trimmed = tryOverlap(prefTrimmed, prefTrimmedLower);
    if (trimmed !== null) return trimmed;
  }

  return completion;
}

function trimSuffixOverlap(completion: string, suffix: string): string {
  if (!completion || !suffix) return completion;
  const trimmedSuffix = suffix.trimStart();
  if (!trimmedSuffix) return completion;
  const compLower = completion.toLowerCase();
  const sufLower = trimmedSuffix.toLowerCase();
  const maxOverlap = Math.min(24, compLower.length, sufLower.length);
  for (let len = maxOverlap; len >= 2; len -= 1) {
    const candidate = sufLower.slice(0, len);
    if (!compLower.endsWith(candidate)) continue;
    if (candidate.trim().length === 0) continue;
    const before = completion[completion.length - len - 1] ?? "";
    const after = trimmedSuffix[len] ?? "";
    if (!isAsciiWordOverlapSafe(completion.slice(completion.length - len), before, after)) {
      continue;
    }
    return completion.slice(0, completion.length - len);
  }
  return completion;
}

interface AtomicUnit {
  readonly text: string;
  readonly visibleLen: number;
  readonly isModelChip: boolean;
}

function splitIntoAtomicUnits(text: string): readonly AtomicUnit[] {
  const units: AtomicUnit[] = [];
  const mentions = collectModelMentions(text);
  let cursor = 0;

  const pushPlain = (segment: string) => {
    if (!segment) return;
    if (GRAPHEME_SEGMENTER) {
      for (const item of GRAPHEME_SEGMENTER.segment(segment)) {
        units.push({ text: item.segment, visibleLen: 1, isModelChip: false });
      }
    } else {
      for (const ch of segment) {
        units.push({ text: ch, visibleLen: 1, isModelChip: false });
      }
    }
  };

  for (const span of mentions) {
    pushPlain(text.slice(cursor, span.start));
    units.push({
      text: span.source,
      visibleLen: MODEL_CHIP_VISIBLE_WEIGHT,
      isModelChip: true,
    });
    cursor = span.end;
  }
  pushPlain(text.slice(cursor));
  return units;
}

function capCompletionLength(text: string): string {
  const units = splitIntoAtomicUnits(text);
  let totalVisible = 0;
  let totalRaw = 0;
  for (const unit of units) {
    totalVisible += unit.visibleLen;
    totalRaw += unit.text.length;
  }
  if (totalVisible <= MAX_VISIBLE_COMPLETION_CHARS && totalRaw <= MAX_RAW_COMPLETION_CHARS) {
    return text;
  }

  let accVisible = 0;
  let accRaw = 0;
  let cutIndex = units.length;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i]!;
    if (
      accVisible + unit.visibleLen > MAX_VISIBLE_COMPLETION_CHARS ||
      accRaw + unit.text.length > MAX_RAW_COMPLETION_CHARS
    ) {
      cutIndex = i;
      break;
    }
    accVisible += unit.visibleLen;
    accRaw += unit.text.length;
  }

  const kept = units.slice(0, cutIndex);
  // Prefer stopping at a natural sentence/clause boundary (never on `.` inside filenames/versions like `gpt-6.2` or `index.ts`).
  let bestBoundary = -1;
  let visibleSoFar = 0;
  for (let i = 0; i < kept.length; i += 1) {
    const unit = kept[i]!;
    visibleSoFar += unit.visibleLen;
    if (unit.isModelChip || visibleSoFar < 14) continue;
    const ch = unit.text;
    const next = kept[i + 1]?.text ?? units[cutIndex]?.text ?? "";
    if (/[，。；！？,;!？?]/u.test(ch)) {
      bestBoundary = i + 1;
    } else if (ch === "." && (next === "" || /\s/u.test(next))) {
      bestBoundary = i + 1;
    }
  }
  if (bestBoundary > 0) {
    return kept
      .slice(0, bestBoundary)
      .map((u) => u.text)
      .join("")
      .replace(/[，,;、：:]+$/u, "")
      .trimEnd();
  }

  // Avoid cutting in the middle of a Chinese word (e.g. slicing "数据库" into "数") using Intl.Segmenter.
  const joined = kept.map((u) => u.text).join("");
  const nextChar = units[cutIndex]?.text ?? "";
  if (
    CJK_WORD_SEGMENTER &&
    HAN_CHAR_PATTERN.test(joined.slice(-1)) &&
    HAN_CHAR_PATTERN.test(nextChar)
  ) {
    const fullText = units.map((u) => u.text).join("");
    const cutOffset = joined.length;
    let lastWordStart = -1;
    for (const seg of CJK_WORD_SEGMENTER.segment(fullText)) {
      const segEnd = seg.index + seg.segment.length;
      if (seg.index < cutOffset && segEnd > cutOffset) {
        lastWordStart = seg.index;
        break;
      }
    }
    if (lastWordStart >= 10) {
      return fullText
        .slice(0, lastWordStart)
        .replace(/[，,;、：:]+$/u, "")
        .trimEnd();
    }
  }

  // Avoid cutting in the middle of an ASCII word.
  if (/[a-zA-Z0-9._/-]$/u.test(joined) && /^[a-zA-Z0-9._/-]/u.test(nextChar)) {
    const lastSpace = joined.lastIndexOf(" ");
    if (lastSpace >= 10) {
      return joined.slice(0, lastSpace);
    }
  }
  return joined.replace(/[，,;、：:]+$/u, "").trimEnd();
}

type ParseOutcome = "ok" | "empty_abstain" | "filtered_empty";

function parseAndSanitizePredictionWithOutcome(
  rawCompletion: string,
  prefix: string,
  suffix: string = "",
  prosePrefix: string = "",
): SanitizedPrediction & { readonly outcome: ParseOutcome } {
  if (typeof rawCompletion !== "string" || rawCompletion.length === 0) {
    return { completion: "", replaceChars: 0, outcome: "empty_abstain" };
  }

  const unfenced = rawCompletion.replace(/^```[a-z]*\r?\n?/i, "").replace(/\r?\n?```$/i, "");
  const firstLine = unfenced.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? "";
  if (firstLine.length === 0) {
    return { completion: "", replaceChars: 0, outcome: "empty_abstain" };
  }

  const unquoted = stripOuterQuotes(firstLine).replace(/[ \t]+$/u, "");
  if (ABSTAIN_PREFIX_PATTERN.test(unquoted.trim())) {
    return { completion: "", replaceChars: 0, outcome: "empty_abstain" };
  }

  let replaceChars = 0;
  let effectivePrefix = prefix;
  let candidate = unquoted;

  const replaceMatch = REPLACE_TAG_PATTERN.exec(unquoted.trimStart());
  if (replaceMatch) {
    const origTail = replaceMatch[1] ?? "";
    const replacementText = replaceMatch[2] ?? "";
    if (
      origTail.length === 0 ||
      origTail.length > MAX_REPLACE_TAIL_CHARS ||
      origTail.includes("model:") ||
      origTail.includes("\n") ||
      !prefix.endsWith(origTail)
    ) {
      return { completion: "", replaceChars: 0, outcome: "filtered_empty" };
    }
    replaceChars = origTail.length;
    effectivePrefix = prefix.slice(0, prefix.length - replaceChars);
    candidate = replacementText.trimStart();
    if (candidate === origTail) {
      return { completion: "", replaceChars: 0, outcome: "filtered_empty" };
    }
    // Narrow replacement range if origTail and candidate share an identical leading prefix
    // (e.g. <REPLACE:方案不错，排两个>方案不错，派发两个... -> only replace "排两个").
    const origChars = [...origTail];
    const candChars = [...candidate];
    let commonUnits = 0;
    while (
      commonUnits < origChars.length &&
      commonUnits < candChars.length &&
      origChars[commonUnits] === candChars[commonUnits]
    ) {
      commonUnits += 1;
    }
    if (commonUnits > 0) {
      const commonPrefix = origChars.slice(0, commonUnits).join("");
      replaceChars -= commonPrefix.length;
      effectivePrefix = prefix.slice(0, prefix.length - replaceChars);
      candidate = candidate.slice(commonPrefix.length);
    }
  }

  if (replaceChars === 0 && prosePrefix.includes("[模型:")) {
    candidate = candidate.replace(LEAKED_MODEL_PLACEHOLDER_PATTERN, "");
  }

  const rawHadLeadingSpace = /^[ \t]+/u.test(candidate);
  let result = trimPrefixOverlap(candidate, effectivePrefix);
  if (replaceChars === 0 && prosePrefix.length > 0 && prosePrefix !== effectivePrefix) {
    result = trimPrefixOverlap(result, prosePrefix);
  }
  result = trimSuffixOverlap(result, suffix);

  if (replaceChars === 0 && PREFIX_ENDING_CLAUSE_PUNCT.test(effectivePrefix)) {
    result = result.replace(DUPLICATE_CLAUSE_PUNCT, "");
  }

  const prefixEndsWithWhitespace = /\s$/u.test(effectivePrefix);
  const trimmedLeading = result.replace(/^[ \t]+/u, "");
  if (trimmedLeading.length === 0) {
    return { completion: "", replaceChars: 0, outcome: "filtered_empty" };
  }

  if (replaceChars === 0) {
    if (prefixEndsWithWhitespace) {
      result = trimmedLeading;
    } else if (
      (rawHadLeadingSpace || /^[ \t]+/u.test(result)) &&
      (/[a-zA-Z0-9]$/u.test(effectivePrefix) ||
        PREFIX_ENDING_ASCII_SENTENCE_PUNCT.test(effectivePrefix)) &&
      /^[a-zA-Z0-9]/u.test(trimmedLeading)
    ) {
      result = ` ${trimmedLeading}`;
    } else if (
      PREFIX_ENDING_ASCII_SENTENCE_PUNCT.test(effectivePrefix) &&
      /^[a-zA-Z0-9]/u.test(trimmedLeading)
    ) {
      result = ` ${trimmedLeading}`;
    } else {
      result = trimmedLeading;
    }
  } else {
    result = trimmedLeading;
  }

  if (ASSISTANT_VOICE_PREFIX.test(result.trimStart())) {
    return { completion: "", replaceChars: 0, outcome: "filtered_empty" };
  }

  // Ensure every `model:instance/slug` token is preceded by whitespace or an allowed delimiter
  // so T3 Code's composer turns it into a real interactive model chip on accept.
  result = result.replace(/([^\s,(["'])model:([a-zA-Z][a-zA-Z0-9_-]*\/)/gu, "$1 model:$2");

  result = capCompletionLength(result);
  const meaningfulChars = [...result].filter((ch) => MEANINGFUL_CHAR_PATTERN.test(ch));
  const isValidSingleHanEnding =
    meaningfulChars.length === 1 &&
    replaceChars === 0 &&
    HAN_CHAR_PATTERN.test(meaningfulChars[0]!) &&
    PREFIX_ENDING_HAN_PATTERN.test(effectivePrefix);
  if (meaningfulChars.length < 2 && !isValidSingleHanEnding) {
    return { completion: "", replaceChars: 0, outcome: "filtered_empty" };
  }

  if (replaceChars > 0) {
    const replacedTail = prefix.slice(prefix.length - replaceChars);
    if (result === replacedTail) {
      return { completion: "", replaceChars: 0, outcome: "filtered_empty" };
    }
  }

  return { completion: result, replaceChars, outcome: "ok" };
}

export function parseAndSanitizePrediction(
  rawCompletion: string,
  prefix: string,
  suffix: string = "",
  prosePrefix: string = "",
): SanitizedPrediction {
  const parsed = parseAndSanitizePredictionWithOutcome(rawCompletion, prefix, suffix, prosePrefix);
  return { completion: parsed.completion, replaceChars: parsed.replaceChars };
}

export function sanitizePredictedCompletion(
  rawCompletion: string,
  prefix: string,
  suffix: string = "",
): string {
  return parseAndSanitizePrediction(rawCompletion, prefix, suffix).completion;
}

function buildPredictionPrompt(options: {
  readonly prosePrefix: string;
  readonly draftHead: string;
  readonly mentionedModels: readonly string[];
  readonly suffix: string;
  readonly context: ThreadContextSnapshot;
  readonly relevantExamples: readonly string[];
  readonly manual: boolean;
}): string {
  const sections: string[] = [];

  const metaParts: string[] = [];
  if (options.context.projectTitle && options.context.projectTitle !== "无项目") {
    metaParts.push(`项目:${options.context.projectTitle}`);
  }
  if (options.context.threadTitle) metaParts.push(`当前对话:${options.context.threadTitle}`);
  if (options.context.pinnedNames.length > 0) {
    metaParts.push(`常驻页:${options.context.pinnedNames.join("、")}`);
  }
  if (options.mentionedModels.length > 0) {
    metaParts.push(`本条已选模型:${options.mentionedModels.join(",")}`);
  }
  if (metaParts.length > 0) {
    sections.push(`【工作区】${metaParts.join("；")}`);
  }

  if (options.context.turns.length > 0) {
    const turnLines = options.context.turns.map(
      (turn) => `${turn.role === "user" ? "用户" : "助手"}：${turn.text}`,
    );
    sections.push(`【最近对话】\n${turnLines.join("\n")}`);
  }

  if (options.relevantExamples.length > 0) {
    const exampleLines = options.relevantExamples.map((line) => `- ${line}`);
    sections.push(`【相关历史表达】\n${exampleLines.join("\n")}`);
  }

  if (options.draftHead.length > 0) {
    sections.push(`【草稿开头】${options.draftHead} …`);
  }

  sections.push(
    [
      `<prefix>${options.prosePrefix}</prefix>`,
      ...(options.suffix.length > 0 ? [`<suffix>${options.suffix}</suffix>`] : []),
      options.manual
        ? "请给出最可能紧接在 <prefix> 后的 1 句简短单行续写（无需解释）："
        : "直接输出简短单行续写（无需解释）：",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

function mapDegradedCode(
  error: unknown,
  abortedByCaller: boolean,
): PromptPredictDegradedCode | null {
  if (abortedByCaller) return null;
  if (error instanceof SidecarError) {
    if (error.code === "missing_key") return "missing_key";
    if (error.code === "rate_limited" || error.code === "quota_exhausted") return "rate_limited";
    if (error.code === "timeout") return "timeout";
    return "provider_failed";
  }
  return "provider_failed";
}

function computePercentile(samples: readonly number[], percentile: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].toSorted((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[index]!);
}

function pushBoundedSample(list: number[], value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  list.push(value);
  if (list.length > MAX_LATENCY_SAMPLES) {
    list.shift();
  }
}

export class PromptPredictService implements PromptPredictServiceLike {
  readonly #databasePath: string;
  readonly #promptHistory: PromptHistoryServiceLike;
  readonly #modelService: Pick<ModelService, "generateContent" | "status">;
  readonly #threadPinnedPages:
    | (Pick<ThreadPinnedPagesStore, "getThreadState"> &
        Partial<Pick<ThreadPinnedPagesStore, "getDefaultPinnedItems">>)
    | undefined;
  readonly #resolveBankForWorkspace: ((workspaceRoot: string) => string | null) | undefined;
  readonly #logger: Logger | undefined;
  readonly #timeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #now: () => number;

  readonly #cache = new Map<string, CacheRecord>();
  readonly #inflight = new Map<string, InflightPredictionEntry>();
  readonly #thinkingUnsupportedModels = new Set<string>();
  #cachedHistoryRevision = -1;
  #cachedIndexedHistory: readonly IndexedHistoryEntry[] = [];
  readonly #contextCache = new Map<
    string,
    { readonly snapshot: ThreadContextSnapshot; readonly cachedAt: number }
  >();
  readonly #modelLatencies: number[] = [];
  readonly #e2eShownLatencies: number[] = [];
  #requests = 0;
  #cacheHits = 0;
  #modelCalls = 0;
  #nonEmpty = 0;
  #emptyAbstain = 0;
  #filteredEmpty = 0;
  #degraded = 0;
  #aborted = 0;
  #shown = 0;
  #acceptedFull = 0;
  #acceptedChunk = 0;
  #dismissed = 0;
  #clientTimeout = 0;

  constructor(options: PromptPredictServiceOptions) {
    this.#databasePath = options.databasePath;
    this.#promptHistory = options.promptHistory;
    this.#modelService = options.modelService;
    this.#threadPinnedPages = options.threadPinnedPages;
    this.#resolveBankForWorkspace = options.resolveBankForWorkspace;
    this.#logger = options.logger;
    this.#timeoutMs = Math.max(500, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.#cacheTtlMs = Math.max(1_000, Math.trunc(options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS));
    this.#now = options.now ?? Date.now;
  }

  recordFeedback(input: PromptPredictFeedbackInput): void {
    switch (input.event) {
      case "shown":
        this.#shown += 1;
        if (typeof input.latencyMs === "number") {
          pushBoundedSample(this.#e2eShownLatencies, input.latencyMs);
        }
        break;
      case "accepted_full":
        this.#acceptedFull += 1;
        break;
      case "accepted_chunk":
        this.#acceptedChunk += 1;
        break;
      case "dismissed":
        this.#dismissed += 1;
        break;
      case "client_timeout":
        this.#clientTimeout += 1;
        break;
    }
  }

  getStats(): PromptPredictStats {
    return {
      requests: this.#requests,
      cacheHits: this.#cacheHits,
      modelCalls: this.#modelCalls,
      nonEmpty: this.#nonEmpty,
      emptyAbstain: this.#emptyAbstain,
      filteredEmpty: this.#filteredEmpty,
      degraded: this.#degraded,
      aborted: this.#aborted,
      shown: this.#shown,
      acceptedFull: this.#acceptedFull,
      acceptedChunk: this.#acceptedChunk,
      dismissed: this.#dismissed,
      clientTimeout: this.#clientTimeout,
      modelLatencyP50Ms: computePercentile(this.#modelLatencies, 50),
      modelLatencyP95Ms: computePercentile(this.#modelLatencies, 95),
      e2eShownP50Ms: computePercentile(this.#e2eShownLatencies, 50),
      e2eShownP95Ms: computePercentile(this.#e2eShownLatencies, 95),
    };
  }

  async predict(request: PromptPredictRequest): Promise<PromptPredictResult> {
    if (request.signal?.aborted) {
      this.#aborted += 1;
      return { completion: "", replaceChars: 0, cached: false, model: null };
    }

    this.#requests += 1;
    const rawPrefix = typeof request.prefix === "string" ? request.prefix : "";
    const isLongDraft = rawPrefix.length > MAX_PREFIX_CHARS;
    const rawDraftHead = isLongDraft
      ? sliceHeadPreservingTokens(rawPrefix, LONG_DRAFT_HEAD_CHARS)
      : "";
    const boundedRawPrefix = isLongDraft
      ? slicePrefixPreservingTokens(rawPrefix, LONG_DRAFT_TAIL_CHARS)
      : rawPrefix;
    const boundedSuffix =
      typeof request.suffix === "string" ? request.suffix.slice(0, MAX_SUFFIX_CHARS) : "";

    if (
      boundedRawPrefix.trim().length === 0 ||
      boundedRawPrefix.trimStart().startsWith("/") ||
      containsSensitiveCredential(rawDraftHead) ||
      containsSensitiveCredential(boundedRawPrefix) ||
      containsSensitiveCredential(boundedSuffix)
    ) {
      return { completion: "", replaceChars: 0, cached: false, model: null };
    }

    const cleanedPrefix = cleanPrefixForPrediction(boundedRawPrefix);
    const draftHead =
      rawDraftHead.length > 0 ? cleanPrefixForPrediction(rawDraftHead).prosePrefix.trim() : "";
    if (!cleanedPrefix.hasProse || cleanedPrefix.prosePrefix.trim().length === 0) {
      return { completion: "", replaceChars: 0, cached: false, model: null };
    }

    const threadId =
      typeof request.threadId === "string" && request.threadId.trim().length > 0
        ? request.threadId.trim()
        : null;
    const requestedProjectId =
      typeof request.projectId === "string" && request.projectId.trim().length > 0
        ? request.projectId.trim()
        : null;
    const freshSession = request.freshSession === true;
    const manual = request.manual === true;

    const status = await this.#modelService.status().catch(() => null);
    const modelName = status?.modelName ?? null;
    const activeConfigured = status
      ? (status.configured ??
        (status.provider === "openai"
          ? (status.openai?.configured ?? false)
          : status.gemini.configured))
      : true;
    if (status && !activeConfigured) {
      this.#degraded += 1;
      return {
        completion: "",
        replaceChars: 0,
        cached: false,
        model: modelName,
        degraded: "missing_key",
      };
    }

    const context = this.#getContextSnapshot({
      threadId,
      projectId: requestedProjectId,
      freshSession,
    });
    const scopeKey = [
      threadId ?? "",
      context.contextVersion,
      status?.provider ?? "",
      modelName ?? "",
      boundedSuffix,
      draftHead,
    ].join("\u0000");

    const nowMs = this.#now();
    if (!manual) {
      const cached = this.#lookupCache(scopeKey, boundedRawPrefix, nowMs);
      if (cached !== null) {
        this.#cacheHits += 1;
        return {
          completion: cached.completion,
          replaceChars: cached.replaceChars,
          cached: true,
          model: cached.model,
        };
      }
    }

    const inflightKey = `${scopeKey}\u0000${manual ? "1" : "0"}\u0000${boundedRawPrefix}`;
    const existingInflight = this.#inflight.get(inflightKey);
    if (existingInflight) {
      return this.#joinInflight(existingInflight, request.signal);
    }

    const controller = new AbortController();
    const entry: InflightPredictionEntry = {
      controller,
      subscribers: 0,
      promise: this.#executePrediction({
        rawPrefix: boundedRawPrefix,
        cleanedPrefix,
        draftHead,
        boundedSuffix,
        context,
        scopeKey,
        modelName,
        manual,
        signal: controller.signal,
      }).finally(() => {
        if (this.#inflight.get(inflightKey) === entry) {
          this.#inflight.delete(inflightKey);
        }
      }),
    };
    this.#inflight.set(inflightKey, entry);
    return this.#joinInflight(entry, request.signal);
  }

  async #joinInflight(
    entry: InflightPredictionEntry,
    callerSignal?: AbortSignal,
  ): Promise<PromptPredictResult> {
    if (callerSignal?.aborted) {
      return { completion: "", replaceChars: 0, cached: false, model: null };
    }
    entry.subscribers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.subscribers -= 1;
      if (entry.subscribers <= 0) {
        entry.controller.abort();
      }
    };

    const onAbort = () => {
      release();
    };
    callerSignal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await entry.promise;
      if (callerSignal?.aborted) {
        return { completion: "", replaceChars: 0, cached: false, model: null };
      }
      return result;
    } finally {
      callerSignal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  #getContextSnapshot(options: {
    readonly threadId: string | null;
    readonly projectId: string | null;
    readonly freshSession: boolean;
  }): ThreadContextSnapshot {
    const cacheKey = `${options.threadId ?? ""}\u0000${options.projectId ?? ""}\u0000${options.freshSession ? "1" : "0"}`;
    const nowMs = this.#now();
    const cached = this.#contextCache.get(cacheKey);
    // Cheap freshness check: verify thread project assignment and message count/rowid haven't changed.
    if (cached && nowMs - cached.cachedAt < 5_000) {
      if (!options.threadId) {
        return cached.snapshot;
      }
      const quick = this.#readThreadQuickVersion(options.threadId, options.freshSession);
      if (
        quick !== null &&
        (quick.projectId ?? options.projectId) === cached.snapshot.projectId &&
        (options.freshSession ||
          (quick.messageVersion !== null &&
            cached.snapshot.contextVersion.startsWith(`${quick.messageVersion}|`)))
      ) {
        return cached.snapshot;
      }
    }

    const snapshot = extractConversationContext({
      databasePath: this.#databasePath,
      threadId: options.threadId,
      projectId: options.projectId,
      freshSession: options.freshSession,
      ...(this.#threadPinnedPages ? { threadPinnedPages: this.#threadPinnedPages } : {}),
      ...(this.#resolveBankForWorkspace
        ? { resolveBankForWorkspace: this.#resolveBankForWorkspace }
        : {}),
    });
    this.#contextCache.delete(cacheKey);
    this.#contextCache.set(cacheKey, { snapshot, cachedAt: nowMs });
    while (this.#contextCache.size > MAX_CONTEXT_CACHE_ENTRIES) {
      const oldest = this.#contextCache.keys().next().value;
      if (oldest === undefined) break;
      this.#contextCache.delete(oldest);
    }
    return snapshot;
  }

  #readThreadQuickVersion(
    threadId: string,
    freshSession: boolean,
  ): { readonly projectId: string | null; readonly messageVersion: string | null } | null {
    let db: DatabaseSync | null = null;
    try {
      if (!fs.existsSync(this.#databasePath)) return null;
      db = openReadOnly(this.#databasePath);
      let projectId: string | null = null;
      try {
        const threadRow = db
          .prepare("SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id = ?")
          .get(threadId);
        if (
          isRecord(threadRow) &&
          typeof threadRow.project_id === "string" &&
          threadRow.project_id.trim().length > 0
        ) {
          projectId = threadRow.project_id.trim();
        }
      } catch {
        // Ignore missing table / query failure.
      }
      if (freshSession) {
        return { projectId, messageVersion: "fresh" };
      }
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt, MAX(rowid) AS max_rowid, MAX(created_at) AS max_at, MAX(length(payload_json)) AS max_len
           FROM orchestration_v2_projection_messages
           WHERE thread_id = ? AND streaming = 0 AND role IN ('user', 'assistant')`,
        )
        .get(threadId);
      if (!isRecord(row)) return null;
      const cnt = typeof row.cnt === "number" ? row.cnt : 0;
      const maxRow = typeof row.max_rowid === "number" ? row.max_rowid : 0;
      const maxAt = typeof row.max_at === "string" ? row.max_at : "";
      const maxLen = typeof row.max_len === "number" ? row.max_len : 0;
      return {
        projectId,
        messageVersion: `${String(cnt)}:${String(maxRow)}:${maxAt}:${String(maxLen)}`,
      };
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  async #getIndexedHistory(): Promise<readonly IndexedHistoryEntry[]> {
    const historyIndex = await this.#promptHistory.getIndex().catch(() => null);
    if (!historyIndex) return [];
    if (historyIndex.revision !== this.#cachedHistoryRevision) {
      this.#cachedIndexedHistory = buildIndexedHistory(historyIndex.entries);
      this.#cachedHistoryRevision = historyIndex.revision;
    }
    return this.#cachedIndexedHistory;
  }

  async #executePrediction(options: {
    readonly rawPrefix: string;
    readonly cleanedPrefix: CleanedPrefixForPrediction;
    readonly draftHead: string;
    readonly boundedSuffix: string;
    readonly context: ThreadContextSnapshot;
    readonly scopeKey: string;
    readonly modelName: string | null;
    readonly manual: boolean;
    readonly signal: AbortSignal;
  }): Promise<PromptPredictResult> {
    const startedAt = this.#now();
    const deadlineAt = startedAt + this.#timeoutMs;

    const indexedHistory = await this.#getIndexedHistory();
    if (options.signal.aborted) {
      this.#aborted += 1;
      return { completion: "", replaceChars: 0, cached: false, model: options.modelName };
    }

    const { relevantExamples } = selectHistoryFromIndexed(
      indexedHistory,
      options.cleanedPrefix.prosePrefix,
      options.context.projectId,
      this.#now(),
      options.context.recentUserTexts,
    );

    const allowReplace = relevantExamples.length > 0;
    const allowModelMention =
      options.cleanedPrefix.mentionedModels.length === 0 &&
      relevantExamples.some((example) => example.includes("model:"));
    const systemInstruction = buildPredictionSystemInstruction({
      allowReplace,
      allowModelMention,
    });

    const prompt = buildPredictionPrompt({
      prosePrefix: options.cleanedPrefix.prosePrefix,
      draftHead: options.draftHead,
      mentionedModels: options.cleanedPrefix.mentionedModels,
      suffix: options.boundedSuffix,
      context: options.context,
      relevantExamples,
      manual: options.manual,
    });

    this.#modelCalls += 1;
    const invokeModel = async (
      includeThinkingLevel: boolean,
      timeoutMs: number,
    ): Promise<unknown> =>
      this.#modelService.generateContent({
        systemInstruction,
        prompt,
        temperature: 0.15,
        maxOutputTokens: 96,
        stopSequences: ["\n"],
        timeoutMs,
        ...(includeThinkingLevel ? { thinkingLevel: "minimal" as const } : {}),
        signal: options.signal,
      });

    const skipThinking =
      options.modelName !== null && this.#thinkingUnsupportedModels.has(options.modelName);

    let rawResponse: unknown;
    try {
      const remainingFirst = Math.max(MIN_REMAINING_RETRY_MS, deadlineAt - this.#now());
      try {
        rawResponse = await invokeModel(!skipThinking, remainingFirst);
      } catch (firstError) {
        if (
          !skipThinking &&
          firstError instanceof SidecarError &&
          firstError.code === "invalid_params" &&
          !options.signal.aborted
        ) {
          if (options.modelName !== null) {
            this.#thinkingUnsupportedModels.add(options.modelName);
          }
          const remainingRetry = deadlineAt - this.#now();
          if (remainingRetry < MIN_REMAINING_RETRY_MS) {
            throw new SidecarError("timeout", "The Gemini request timed out.", 502);
          }
          rawResponse = await invokeModel(false, remainingRetry);
        } else {
          throw firstError;
        }
      }
    } catch (error) {
      const degraded = mapDegradedCode(error, options.signal.aborted);
      if (degraded === null) {
        this.#aborted += 1;
        return { completion: "", replaceChars: 0, cached: false, model: options.modelName };
      }
      this.#degraded += 1;
      await this.#logger?.warn("prompt_predict_failed", {
        degraded,
        durationMs: this.#now() - startedAt,
      });
      return {
        completion: "",
        replaceChars: 0,
        cached: false,
        model: options.modelName,
        degraded,
      };
    }

    const durationMs = this.#now() - startedAt;
    pushBoundedSample(this.#modelLatencies, durationMs);
    const rawText = extractGeminiRawText(rawResponse) ?? "";
    const parsed = parseAndSanitizePredictionWithOutcome(
      rawText,
      options.rawPrefix,
      options.boundedSuffix,
      options.cleanedPrefix.prosePrefix,
    );

    if (parsed.outcome === "ok") {
      this.#nonEmpty += 1;
      // Only cache usable completions so transient empty results never lock out retries.
      this.#storeCache(
        options.scopeKey,
        options.rawPrefix,
        parsed.completion,
        parsed.replaceChars,
        options.modelName,
        this.#now(),
      );
    } else if (parsed.outcome === "empty_abstain") {
      this.#emptyAbstain += 1;
    } else {
      this.#filteredEmpty += 1;
    }

    await this.#logger?.info("prompt_predict_done", {
      outcome: parsed.outcome,
      durationMs,
      manual: options.manual,
      historyCount: relevantExamples.length,
      completionLen: parsed.completion.length,
      replaceChars: parsed.replaceChars,
    });

    return {
      completion: parsed.completion,
      replaceChars: parsed.replaceChars,
      cached: false,
      model: options.modelName,
    };
  }

  #lookupCache(
    scopeKey: string,
    prefix: string,
    nowMs: number,
  ): {
    readonly completion: string;
    readonly replaceChars: number;
    readonly model: string | null;
  } | null {
    const exactKey = `${scopeKey}\u0000${prefix}`;
    const exact = this.#cache.get(exactKey);
    if (exact) {
      if (exact.expiresAt > nowMs) {
        this.#cache.delete(exactKey);
        this.#cache.set(exactKey, exact);
        return {
          completion: exact.completion,
          replaceChars: exact.replaceChars,
          model: exact.model,
        };
      }
      this.#cache.delete(exactKey);
    }

    // Prefer the longest matching cached prefix (most specific), tie-broken by latest entry.
    let bestMatch: {
      readonly prefixLen: number;
      readonly completion: string;
      readonly model: string | null;
    } | null = null;
    for (const [key, record] of this.#cache.entries()) {
      if (record.expiresAt <= nowMs) {
        this.#cache.delete(key);
        continue;
      }
      if (
        record.scopeKey !== scopeKey ||
        record.completion.length === 0 ||
        record.replaceChars > 0
      ) {
        continue;
      }
      if (prefix.length <= record.prefix.length || !prefix.startsWith(record.prefix)) continue;
      const typedDelta = prefix.slice(record.prefix.length);
      if (
        record.completion.startsWith(typedDelta) &&
        record.completion.length > typedDelta.length
      ) {
        if (!bestMatch || record.prefix.length >= bestMatch.prefixLen) {
          bestMatch = {
            prefixLen: record.prefix.length,
            completion: record.completion.slice(typedDelta.length),
            model: record.model,
          };
        }
      }
    }

    return bestMatch
      ? { completion: bestMatch.completion, replaceChars: 0, model: bestMatch.model }
      : null;
  }

  #storeCache(
    scopeKey: string,
    prefix: string,
    completion: string,
    replaceChars: number,
    model: string | null,
    nowMs: number,
  ): void {
    const key = `${scopeKey}\u0000${prefix}`;
    this.#cache.delete(key);
    this.#cache.set(key, {
      scopeKey,
      prefix,
      completion,
      replaceChars,
      model,
      expiresAt: nowMs + this.#cacheTtlMs,
    });
    while (this.#cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }
}
