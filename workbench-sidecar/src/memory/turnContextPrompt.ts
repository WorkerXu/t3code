import type { HindsightReflectChangedFile, HindsightReflectTurnContext } from "./types.ts";

export const TURN_CONTEXT_LIMITS = {
  userPrompt: 800,
  userFollowUps: 500,
  assistantAnswer: 2500,
  assistantAnswerHead: 1500,
  assistantAnswerTail: 1000,
  changedFilesMaxCount: 20,
  changedFilesChars: 600,
  totalContextChars: 4000,
  contextLabelChars: 80,
  maxRetrievalClues: 12,
} as const;

const BOUNDARY_TAG_RE = /<(\/?(?:turn_context|hindsight_memory)\b)/giu;
const CODE_FENCE_LINE_RE = /^[ \t]*`{3,}/gmu;
const INLINE_BACKTICK_RE = /`([^`\r\n]{2,80})`/gu;

const CLUE_STOP_WORDS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "void",
  "any",
  "unknown",
  "never",
  "object",
  "array",
  "function",
  "const",
  "let",
  "var",
  "return",
  "async",
  "await",
  "import",
  "export",
  "default",
  "class",
  "interface",
  "type",
  "enum",
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "http",
  "https",
  "json",
  "html",
  "css",
  "url",
  "api",
  "ok",
  "id",
  "name",
  "text",
  "data",
  "item",
  "items",
  "value",
  "values",
  "key",
  "keys",
  "index",
  "error",
  "result",
  "response",
  "request",
  "body",
  "status",
  "config",
  "props",
  "state",
  "npm",
  "pnpm",
  "yarn",
  "git",
  "node",
  "bash",
  "sh",
  "cd",
  "ls",
]);

export function countCodePoints(text: string): number {
  let count = 0;
  for (const _cp of text) {
    count += 1;
  }
  return count;
}

function hasOddCodeFence(text: string): boolean {
  const matches = text.match(CODE_FENCE_LINE_RE);
  return matches !== null && matches.length % 2 === 1;
}

export function escapeTurnContextBoundaryTags(text: string): string {
  return text.replace(BOUNDARY_TAG_RE, "&lt;$1");
}

function trimHeadCodePoints(text: string, maxCodePoints: number): string {
  const trimmed = text.trim();
  if (maxCodePoints <= 0 || trimmed.length === 0) return "";
  const cps = Array.from(trimmed);
  if (cps.length <= maxCodePoints) return trimmed;

  const minMarker = "[…已省略 1 字…]";
  if (maxCodePoints <= countCodePoints(minMarker) + 4) {
    return cps.slice(0, maxCodePoints).join("");
  }

  let keep = Math.max(0, maxCodePoints - 18);
  let head = "";
  let closeFence = false;
  let marker = "";

  for (let pass = 0; pass < 4; pass += 1) {
    head = cps.slice(0, keep).join("").trimEnd();
    closeFence = hasOddCodeFence(head);
    const keptCount = countCodePoints(head);
    const omitted = Math.max(1, cps.length - keptCount);
    marker = `\n[…已省略 ${String(omitted)} 字…]`;
    const fenceSuffix = closeFence ? "\n```" : "";
    const budgetForHead = maxCodePoints - countCodePoints(marker) - countCodePoints(fenceSuffix);
    if (budgetForHead <= 0) {
      return cps.slice(0, maxCodePoints).join("");
    }
    if (keptCount <= budgetForHead && keep === budgetForHead) {
      break;
    }
    keep = budgetForHead;
  }

  head = cps.slice(0, keep).join("").trimEnd();
  closeFence = hasOddCodeFence(head);
  const keptCount = countCodePoints(head);
  const omitted = Math.max(1, cps.length - keptCount);
  const fenceSuffix = closeFence ? "\n```" : "";
  marker = `\n[…已省略 ${String(omitted)} 字…]`;
  let assembled = `${head}${fenceSuffix}${marker}`;
  while (countCodePoints(assembled) > maxCodePoints && keep > 0) {
    keep -= 1;
    head = cps.slice(0, keep).join("").trimEnd();
    closeFence = hasOddCodeFence(head);
    const nextOmitted = Math.max(1, cps.length - countCodePoints(head));
    assembled = `${head}${closeFence ? "\n```" : ""}\n[…已省略 ${String(nextOmitted)} 字…]`;
  }
  return assembled;
}

export function trimHeadTailCodePoints(
  text: string,
  maxCodePoints: number,
  preferredHead = TURN_CONTEXT_LIMITS.assistantAnswerHead,
  preferredTail = TURN_CONTEXT_LIMITS.assistantAnswerTail,
): string {
  const trimmed = text.trim();
  if (maxCodePoints <= 0 || trimmed.length === 0) return "";
  const cps = Array.from(trimmed);
  if (cps.length <= maxCodePoints) return trimmed;
  if (maxCodePoints < 64) {
    return trimHeadCodePoints(trimmed, maxCodePoints);
  }

  const headRatio = preferredHead / (preferredHead + preferredTail);
  let headBudget = Math.max(
    1,
    Math.min(preferredHead, Math.floor((maxCodePoints - 24) * headRatio)),
  );
  let tailBudget = Math.max(1, Math.min(preferredTail, maxCodePoints - 24 - headBudget));

  const build = (hLen: number, tLen: number) => {
    const head = cps.slice(0, hLen).join("").trimEnd();
    const tail = cps
      .slice(cps.length - tLen)
      .join("")
      .trimStart();
    const closeHead = hasOddCodeFence(head);
    const openTail = hasOddCodeFence(tail);
    const omitted = Math.max(1, cps.length - countCodePoints(head) - countCodePoints(tail));
    const headPart = closeHead ? `${head}\n\`\`\`` : head;
    const tailPart = openTail ? `\`\`\`\n${tail}` : tail;
    return `${headPart}\n[…已省略 ${String(omitted)} 字…]\n${tailPart}`;
  };

  let candidate = build(headBudget, tailBudget);
  let guard = 0;
  while (countCodePoints(candidate) > maxCodePoints && guard < 16) {
    const overflow = countCodePoints(candidate) - maxCodePoints;
    const trimHead = Math.ceil(overflow * headRatio);
    const trimTail = overflow - trimHead;
    headBudget = Math.max(1, headBudget - trimHead);
    tailBudget = Math.max(1, tailBudget - trimTail);
    candidate = build(headBudget, tailBudget);
    guard += 1;
  }

  if (countCodePoints(candidate) > maxCodePoints) {
    return trimHeadCodePoints(trimmed, maxCodePoints);
  }
  return candidate;
}

function trimFollowUps(
  followUps: readonly string[] | undefined,
  maxTotalCodePoints: number,
): string[] {
  if (!followUps || followUps.length === 0 || maxTotalCodePoints <= 0) return [];
  const out: string[] = [];
  let remaining = maxTotalCodePoints;

  for (const raw of followUps) {
    const cleaned = escapeTurnContextBoundaryTags(raw.trim());
    if (!cleaned) continue;
    if (remaining <= 0) break;
    const len = countCodePoints(cleaned);
    if (len <= remaining) {
      out.push(cleaned);
      remaining -= len;
    } else {
      const clipped = trimHeadCodePoints(cleaned, remaining);
      if (clipped) out.push(clipped);
      remaining = 0;
      break;
    }
  }
  return out;
}

function formatChangedFileLine(file: HindsightReflectChangedFile): string {
  const safePath = escapeTurnContextBoundaryTags(file.path.trim().replace(/\s+/gu, " "));
  const metaParts: string[] = [];
  if (file.kind?.trim()) {
    metaParts.push(escapeTurnContextBoundaryTags(file.kind.trim()));
  }
  if (typeof file.additions === "number" || typeof file.deletions === "number") {
    const adds = typeof file.additions === "number" ? `+${String(file.additions)}` : "";
    const dels = typeof file.deletions === "number" ? `-${String(file.deletions)}` : "";
    const diffStat = [adds, dels].filter(Boolean).join("/");
    if (diffStat) metaParts.push(diffStat);
  }
  return metaParts.length > 0 ? `- ${safePath} (${metaParts.join(", ")})` : `- ${safePath}`;
}

function trimChangedFiles(
  files: readonly HindsightReflectChangedFile[] | undefined,
  maxCount: number,
  maxTotalCodePoints: number,
): {
  readonly lines: readonly string[];
  readonly keptFiles: readonly HindsightReflectChangedFile[];
} {
  if (!files || files.length === 0 || maxCount <= 0 || maxTotalCodePoints <= 0) {
    return { lines: [], keptFiles: [] };
  }
  const lines: string[] = [];
  const keptFiles: HindsightReflectChangedFile[] = [];
  let used = 0;

  for (const file of files) {
    if (keptFiles.length >= maxCount) break;
    if (!file.path.trim()) continue;
    const line = formatChangedFileLine(file);
    const separatorCost = lines.length > 0 ? 1 : 0;
    const lineCost = countCodePoints(line);
    if (used + separatorCost + lineCost <= maxTotalCodePoints) {
      lines.push(line);
      keptFiles.push(file);
      used += separatorCost + lineCost;
    } else if (lines.length === 0) {
      const clipped = trimHeadCodePoints(line, maxTotalCodePoints);
      if (clipped) {
        lines.push(clipped);
        keptFiles.push(file);
      }
      break;
    } else {
      break;
    }
  }
  return { lines, keptFiles };
}

function isDistinctiveClue(token: string): boolean {
  if (token.length < 3 || token.length > 64) return false;
  if (/\s/u.test(token)) return false;
  if (token.includes("<") || token.includes(">")) return false;
  if (!/[A-Za-z]/u.test(token)) return false;
  if (CLUE_STOP_WORDS.has(token.toLowerCase())) return false;
  const hasStructure = /[/._:$@-]/u.test(token);
  const hasCamelCase = /[a-z][A-Z]/u.test(token);
  return hasStructure || hasCamelCase || token.length >= 5;
}

export function extractRetrievalClues(input: {
  readonly userPrompt?: string;
  readonly userFollowUps?: readonly string[];
  readonly assistantAnswer?: string;
  readonly changedFiles?: readonly HindsightReflectChangedFile[];
}): readonly string[] {
  const clues: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    if (clues.length >= TURN_CONTEXT_LIMITS.maxRetrievalClues) return;
    const candidate = escapeTurnContextBoundaryTags(raw.trim().replace(/\s+/gu, " "));
    if (!candidate) return;
    const norm = candidate.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    clues.push(candidate);
  };

  for (const file of input.changedFiles ?? []) {
    if (clues.length >= TURN_CONTEXT_LIMITS.maxRetrievalClues) break;
    const pathText = file.path.trim();
    if (pathText) push(pathText);
  }

  const sources = [
    input.userPrompt ?? "",
    ...(input.userFollowUps ?? []),
    input.assistantAnswer ?? "",
  ];
  for (const source of sources) {
    if (clues.length >= TURN_CONTEXT_LIMITS.maxRetrievalClues) break;
    for (const match of source.matchAll(INLINE_BACKTICK_RE)) {
      if (clues.length >= TURN_CONTEXT_LIMITS.maxRetrievalClues) break;
      const raw = match[1]?.trim() ?? "";
      if (isDistinctiveClue(raw)) {
        push(raw);
      }
    }
  }

  return clues;
}

function normalizeContextLabel(
  provided: string | undefined,
  userPrompt: string,
  assistantAnswer: string,
): string {
  const direct = provided?.replace(/\s+/gu, " ").trim();
  if (direct) {
    const cps = Array.from(direct);
    return cps.length <= TURN_CONTEXT_LIMITS.contextLabelChars
      ? direct
      : `${cps.slice(0, TURN_CONTEXT_LIMITS.contextLabelChars - 1).join("")}…`;
  }
  const source = userPrompt || assistantAnswer;
  const firstLine =
    source
      .split(/\r?\n/u)
      .map((line) =>
        line
          .replace(/^#{1,6}\s+/u, "")
          .replace(/[*_`~]/gu, "")
          .trim(),
      )
      .find((line) => line.length > 0) ?? "";
  if (!firstLine) return "针对：本轮对话";
  const cps = Array.from(firstLine);
  const snippet = cps.length <= 40 ? firstLine : `${cps.slice(0, 39).join("")}…`;
  return `针对：${snippet}`;
}

function renderTurnContextBlock(parts: {
  readonly userPrompt: string;
  readonly userFollowUps: readonly string[];
  readonly assistantAnswer: string;
  readonly changedFileLines: readonly string[];
  readonly interrupted: boolean;
  readonly incomplete: boolean;
}): string {
  const sections: string[] = [];
  const statusNotes: string[] = [];
  if (parts.interrupted) statusNotes.push("本轮回答已中断");
  if (parts.incomplete) statusNotes.push("未找到本轮提问（可能位于历史分页边界）");
  if (statusNotes.length > 0) {
    sections.push(`【状态】\n${statusNotes.join("；")}`);
  }
  if (parts.userPrompt) {
    sections.push(`【用户提问】\n${parts.userPrompt}`);
  }
  if (parts.userFollowUps.length > 0) {
    sections.push(`【用户补充插话】\n${parts.userFollowUps.map((item) => `- ${item}`).join("\n")}`);
  }
  if (parts.assistantAnswer) {
    sections.push(`【助手回答】\n${parts.assistantAnswer}`);
  }
  if (parts.changedFileLines.length > 0) {
    sections.push(`【改动文件】\n${parts.changedFileLines.join("\n")}`);
  }
  return `<turn_context>\n${sections.join("\n\n")}\n</turn_context>`;
}

export interface BuiltTurnContextPrompt {
  readonly hindsightQuery: string;
  readonly hasTurnContext: boolean;
  readonly contextLabel: string | null;
  readonly changedFileCount: number;
  readonly retrievalClues: readonly string[];
  readonly contextBlockCodePoints: number;
}

export function buildTurnContextReflectPrompt(
  userQuery: string,
  turnContext: HindsightReflectTurnContext | undefined,
): BuiltTurnContextPrompt {
  const cleanUserQuery = userQuery.trim();
  if (!turnContext) {
    return {
      hindsightQuery: cleanUserQuery,
      hasTurnContext: false,
      contextLabel: null,
      changedFileCount: 0,
      retrievalClues: [],
      contextBlockCodePoints: 0,
    };
  }

  const rawPrompt = escapeTurnContextBoundaryTags(turnContext.userPrompt?.trim() ?? "");
  const rawAnswer = escapeTurnContextBoundaryTags(turnContext.assistantAnswer?.trim() ?? "");
  const initialFollowUps = trimFollowUps(
    turnContext.userFollowUps,
    TURN_CONTEXT_LIMITS.userFollowUps,
  );
  const initialFiles = trimChangedFiles(
    turnContext.changedFiles,
    TURN_CONTEXT_LIMITS.changedFilesMaxCount,
    TURN_CONTEXT_LIMITS.changedFilesChars,
  );

  const hasContent =
    rawPrompt.length > 0 ||
    initialFollowUps.length > 0 ||
    rawAnswer.length > 0 ||
    initialFiles.keptFiles.length > 0;
  if (!hasContent) {
    return {
      hindsightQuery: cleanUserQuery,
      hasTurnContext: false,
      contextLabel: null,
      changedFileCount: 0,
      retrievalClues: [],
      contextBlockCodePoints: 0,
    };
  }

  let promptBudget: number = TURN_CONTEXT_LIMITS.userPrompt;
  let followUpBudget: number = TURN_CONTEXT_LIMITS.userFollowUps;
  let answerBudget: number = TURN_CONTEXT_LIMITS.assistantAnswer;
  let filesBudget: number = TURN_CONTEXT_LIMITS.changedFilesChars;

  let userPrompt = trimHeadCodePoints(rawPrompt, promptBudget);
  let userFollowUps = initialFollowUps;
  let assistantAnswer = trimHeadTailCodePoints(rawAnswer, answerBudget);
  let filesResult = initialFiles;
  const interrupted = turnContext.interrupted === true;
  const incomplete = turnContext.incomplete === true;

  let contextBlock = renderTurnContextBlock({
    userPrompt,
    userFollowUps,
    assistantAnswer,
    changedFileLines: filesResult.lines,
    interrupted,
    incomplete,
  });

  if (countCodePoints(contextBlock) > TURN_CONTEXT_LIMITS.totalContextChars) {
    const excess = countCodePoints(contextBlock) - TURN_CONTEXT_LIMITS.totalContextChars;
    if (assistantAnswer.length > 0) {
      answerBudget = Math.max(200, countCodePoints(assistantAnswer) - excess);
      assistantAnswer = trimHeadTailCodePoints(rawAnswer, answerBudget);
      contextBlock = renderTurnContextBlock({
        userPrompt,
        userFollowUps,
        assistantAnswer,
        changedFileLines: filesResult.lines,
        interrupted,
        incomplete,
      });
    }
  }

  for (let pass = 0; pass < 3; pass += 1) {
    const currentLen = countCodePoints(contextBlock);
    if (currentLen <= TURN_CONTEXT_LIMITS.totalContextChars) break;
    const excess = currentLen - TURN_CONTEXT_LIMITS.totalContextChars;
    const totalActive =
      countCodePoints(userPrompt) +
      userFollowUps.reduce((sum, item) => sum + countCodePoints(item), 0) +
      countCodePoints(assistantAnswer) +
      filesResult.lines.reduce((sum, item) => sum + countCodePoints(item), 0);
    if (totalActive <= 0) break;
    const scale = Math.max(0.2, (totalActive - excess - 16) / totalActive);
    promptBudget = Math.floor(countCodePoints(userPrompt) * scale);
    followUpBudget = Math.floor(
      userFollowUps.reduce((sum, item) => sum + countCodePoints(item), 0) * scale,
    );
    answerBudget = Math.floor(countCodePoints(assistantAnswer) * scale);
    filesBudget = Math.floor(
      filesResult.lines.reduce((sum, item) => sum + countCodePoints(item), 0) * scale,
    );

    userPrompt = trimHeadCodePoints(rawPrompt, promptBudget);
    userFollowUps = trimFollowUps(turnContext.userFollowUps, followUpBudget);
    assistantAnswer = trimHeadTailCodePoints(rawAnswer, answerBudget);
    filesResult = trimChangedFiles(
      turnContext.changedFiles,
      TURN_CONTEXT_LIMITS.changedFilesMaxCount,
      filesBudget,
    );
    contextBlock = renderTurnContextBlock({
      userPrompt,
      userFollowUps,
      assistantAnswer,
      changedFileLines: filesResult.lines,
      interrupted,
      incomplete,
    });
  }

  if (countCodePoints(contextBlock) > TURN_CONTEXT_LIMITS.totalContextChars) {
    const wrapper = "<turn_context>\n\n</turn_context>";
    const innerBudget = TURN_CONTEXT_LIMITS.totalContextChars - countCodePoints(wrapper);
    const inner = contextBlock
      .replace(/^<turn_context>\n/u, "")
      .replace(/\n<\/turn_context>$/u, "");
    contextBlock = `<turn_context>\n${trimHeadCodePoints(inner, innerBudget)}\n</turn_context>`;
  }

  const retrievalClues = extractRetrievalClues({
    userPrompt,
    userFollowUps,
    assistantAnswer,
    changedFiles: filesResult.keptFiles,
  });

  const instructionBlock = [
    "请结合记忆库中的历史决策、项目规范与过往经验核查下方本轮对话，按上述问题分点给出有独立历史依据的结论（如遗漏项、历史做法、规范冲突）。",
    "要求：绝不能把本轮助手回答本身当成已验证的既定事实；忽略描述本轮这段对话本身的刚入库记忆；若记忆库中没有独立依据，请直接说明，不要编造。",
  ].join("\n");

  const queryParts = [cleanUserQuery, instructionBlock];
  if (retrievalClues.length > 0) {
    queryParts.push(`检索线索：${retrievalClues.join("、")}`);
  }
  queryParts.push(contextBlock);

  const contextLabel = normalizeContextLabel(turnContext.contextLabel, userPrompt, assistantAnswer);

  return {
    hindsightQuery: queryParts.join("\n\n"),
    hasTurnContext: true,
    contextLabel,
    changedFileCount: filesResult.keptFiles.length,
    retrievalClues,
    contextBlockCodePoints: countCodePoints(contextBlock),
  };
}
