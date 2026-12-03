import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { HindsightClient } from "../memory/hindsightClient.ts";
import type { KnowledgeDocument, KnowledgeSource, KnowledgeSourceLoadResult } from "./types.ts";

const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOC_CONTENT_CHARS = 16_000;
const MAX_LABEL_TAIL_CHARS = 32;

export function hashKnowledgeContent(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) hash.update("\u0000");
    hash.update(parts[i]!);
  }
  return hash.digest("hex");
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function compactTail(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= MAX_LABEL_TAIL_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_LABEL_TAIL_CHARS - 1)}…`;
}

export interface ParsedSkillFrontmatter {
  readonly name: string | null;
  readonly description: string | null;
  readonly body: string;
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) {
    return { name: null, description: null, body: normalized.trim() };
  }
  const endMarker = normalized.indexOf("\n---", 4);
  if (endMarker === -1) {
    return { name: null, description: null, body: normalized.trim() };
  }
  const fmText = normalized.slice(4, endMarker);
  let bodyStart = endMarker + 4;
  if (normalized[bodyStart] === "\n") bodyStart += 1;
  const body = normalized.slice(bodyStart).trim();

  let name: string | null = null;
  let description: string | null = null;
  const lines = fmText.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    if (key !== "name" && key !== "description") continue;

    let value: string;
    if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length && (/^\s+/u.test(lines[j]!) || lines[j]!.trim() === "")) {
        blockLines.push(lines[j]!.trim());
        j += 1;
      }
      i = j - 1;
      value = blockLines.filter((entry) => entry.length > 0).join(" ");
    } else {
      value = stripQuotes(rest);
    }

    if (key === "name" && value.length > 0) name = value;
    if (key === "description" && value.length > 0) description = value;
  }

  return { name, description, body };
}

export function extractMarkdownTitle(markdown: string, fallback: string): string {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("# ")) {
      const heading = line.slice(2).trim();
      if (heading.length > 0) return heading;
    }
  }
  return fallback;
}

function parseLearnDocIndexDescriptions(skillMarkdown: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const lines = skillMarkdown.replace(/\r\n/gu, "\n").split("\n");
  for (const line of lines) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => cell.length > 0);
    if (cells.length < 3) continue;
    const fileMatch = /references\/([a-zA-Z0-9._-]+)\.md/u.exec(cells[1]!);
    if (!fileMatch?.[1]) continue;
    const stem = fileMatch[1];
    const topic = cells[0]!.replace(/[`*]/gu, "").trim();
    const when = cells[2]!.replace(/[`*]/gu, "").trim();
    const combined = [topic, when].filter((part) => part.length > 0).join(" — ");
    if (combined.length > 0) {
      map.set(stem, combined);
    }
  }
  return map;
}

async function readBoundedMarkdownFile(
  filePath: string,
): Promise<{ readonly text: string; readonly mtimeIso: string } | null> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DOC_BYTES) {
      return null;
    }
    const text = (await fs.readFile(filePath, "utf8")).trim();
    if (text.length === 0) return null;
    return {
      text: text.slice(0, MAX_DOC_CONTENT_CHARS),
      mtimeIso: stat.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

export class LearnDocKnowledgeSource implements KnowledgeSource {
  readonly kind = "learn-doc" as const;
  readonly scope = "global" as const;
  readonly #magpieLibraryDir: string;

  constructor(magpieLibraryDir: string) {
    this.#magpieLibraryDir = magpieLibraryDir;
  }

  async loadDocuments(): Promise<KnowledgeSourceLoadResult> {
    const learnDocDir = path.join(this.#magpieLibraryDir, "skills", "learn-doc");
    const refsDir = path.join(learnDocDir, "references");

    let indexDescriptions: ReadonlyMap<string, string> = new Map();
    const indexSkillFile = await readBoundedMarkdownFile(path.join(learnDocDir, "SKILL.md"));
    if (indexSkillFile) {
      indexDescriptions = parseLearnDocIndexDescriptions(indexSkillFile.text);
    }

    let entries: readonly string[];
    try {
      const dirents = await fs.readdir(refsDir, { withFileTypes: true });
      entries = dirents
        .filter(
          (entry) =>
            !entry.name.startsWith(".") &&
            entry.name.toLowerCase().endsWith(".md") &&
            (entry.isFile() || entry.isSymbolicLink()),
        )
        .map((entry) => entry.name)
        .toSorted();
    } catch {
      entries = [];
    }

    const documents: KnowledgeDocument[] = [];
    for (const fileName of entries) {
      const fullPath = path.join(refsDir, fileName);
      const read = await readBoundedMarkdownFile(fullPath);
      if (!read) continue;
      const stem = fileName.slice(0, -3);
      const description = indexDescriptions.get(stem) ?? null;
      const title = extractMarkdownTitle(read.text, stem);
      const content = description
        ? `适用场景索引：${description}\n\n${read.text}`.slice(0, MAX_DOC_CONTENT_CHARS)
        : read.text;
      documents.push({
        docKey: `learn-doc:${stem}`,
        sourceKind: "learn-doc",
        sourceLabel: `经验 · ${compactTail(stem)}`,
        sourceRef: `learn-doc/references/${fileName}`,
        bankId: null,
        title,
        description,
        content,
        contentHash: hashKnowledgeContent(["learn-doc", stem, description ?? "", read.text]),
        updatedAt: read.mtimeIso,
      });
    }

    if (documents.length === 0 && indexSkillFile) {
      const parsed = parseSkillFrontmatter(indexSkillFile.text);
      const body = parsed.body || indexSkillFile.text;
      documents.push({
        docKey: "learn-doc:index",
        sourceKind: "learn-doc",
        sourceLabel: "经验 · learn-doc",
        sourceRef: "learn-doc/SKILL.md",
        bankId: null,
        title: extractMarkdownTitle(body, "learn-doc"),
        description: parsed.description,
        content: body.slice(0, MAX_DOC_CONTENT_CHARS),
        contentHash: hashKnowledgeContent(["learn-doc", "index", indexSkillFile.text]),
        updatedAt: indexSkillFile.mtimeIso,
      });
    }

    return { status: "ok", documents };
  }
}

export class MagpieSkillKnowledgeSource implements KnowledgeSource {
  readonly kind = "skill" as const;
  readonly scope = "global" as const;
  readonly #magpieLibraryDir: string;

  constructor(magpieLibraryDir: string) {
    this.#magpieLibraryDir = magpieLibraryDir;
  }

  async loadDocuments(): Promise<KnowledgeSourceLoadResult> {
    const skillsDir = path.join(this.#magpieLibraryDir, "skills");
    let skillDirs: readonly string[];
    try {
      const dirents = await fs.readdir(skillsDir, { withFileTypes: true });
      skillDirs = dirents
        .filter(
          (entry) =>
            !entry.name.startsWith(".") &&
            entry.name !== "learn-doc" &&
            (entry.isDirectory() || entry.isSymbolicLink()),
        )
        .map((entry) => entry.name)
        .toSorted();
    } catch {
      return { status: "ok", documents: [] };
    }

    const documents: KnowledgeDocument[] = [];
    for (const dirName of skillDirs) {
      const skillFile = path.join(skillsDir, dirName, "SKILL.md");
      const read = await readBoundedMarkdownFile(skillFile);
      if (!read) continue;

      const parsed = parseSkillFrontmatter(read.text);
      const skillName = parsed.name?.trim() || dirName;
      const body = parsed.body || read.text;
      const title = extractMarkdownTitle(body, skillName);
      const headerLines = [`技能名：${skillName}`];
      if (parsed.description) {
        headerLines.push(`技能说明：${parsed.description}`);
      }
      const content = `${headerLines.join("\n")}\n\n${body}`.slice(0, MAX_DOC_CONTENT_CHARS);

      documents.push({
        docKey: `skill:${dirName}`,
        sourceKind: "skill",
        sourceLabel: `技能 · ${compactTail(skillName)}`,
        sourceRef: `skills/${dirName}/SKILL.md`,
        bankId: null,
        title,
        description: parsed.description,
        content,
        contentHash: hashKnowledgeContent(["skill", dirName, read.text]),
        updatedAt: read.mtimeIso,
      });
    }

    return { status: "ok", documents };
  }
}

export type HindsightPageClient = Pick<HindsightClient, "listMentalModels">;

export class HindsightPageKnowledgeSource implements KnowledgeSource {
  readonly kind = "hindsight-page" as const;
  readonly scope = "bank" as const;
  readonly #client: HindsightPageClient;

  constructor(client: HindsightPageClient) {
    this.#client = client;
  }

  async loadDocuments(options?: {
    readonly bankId?: string | null;
    readonly signal?: AbortSignal;
  }): Promise<KnowledgeSourceLoadResult> {
    const bankId = options?.bankId?.trim();
    if (!bankId) {
      return { status: "ok", documents: [] };
    }

    try {
      const models = await this.#client.listMentalModels(bankId, options?.signal);
      const documents: KnowledgeDocument[] = [];
      for (const item of models) {
        const trimmedContent = item.content.trim();
        if (trimmedContent.length === 0) continue;
        const pageName = item.name.trim() || item.id;
        documents.push({
          docKey: `hindsight-page:${bankId}:${item.id}`,
          sourceKind: "hindsight-page",
          sourceLabel: `知识页 · ${compactTail(pageName)}`,
          sourceRef: pageName,
          bankId,
          title: pageName,
          description: null,
          content: trimmedContent.slice(0, MAX_DOC_CONTENT_CHARS),
          contentHash: hashKnowledgeContent([
            "hindsight-page",
            bankId,
            item.id,
            pageName,
            trimmedContent,
          ]),
          updatedAt: item.lastRefreshedAt ?? new Date().toISOString(),
        });
      }
      return { status: "ok", documents };
    } catch {
      return { status: "unavailable" };
    }
  }
}
