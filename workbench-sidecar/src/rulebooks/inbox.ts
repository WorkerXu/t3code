import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SidecarError } from "../errors.ts";
import { validateRulebookSlug, writeFileAtomicSync } from "./files.ts";

export type Fields = Readonly<Record<string, unknown>>;
type Status = "open" | "processed" | "archived";
interface InboxItem {
  id: string;
  status: Status;
  createdAt: string;
  updatedAt: string;
  quote: string;
  note: string;
  sourceRole: "user" | "assistant" | "manual";
  sourceThreadId: string | null;
  sourceThreadTitle: string | null;
  sourceMessageId: string | null;
  repoNames: string[];
  targetPackId: string | null;
  filePath: string;
}

export function inputText(value: unknown, field: string, limit = 4096): string {
  if (typeof value !== "string") throw new SidecarError("invalid_request", `${field} 必须是文本。`);
  if (Buffer.byteLength(value) > limit)
    throw new SidecarError("content_too_large", `${field} 超过 ${limit} 字节。`, 413);
  return value;
}

export function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 256)
    throw new SidecarError("invalid_request", `${field} 必须是最多 256 项的列表。`);
  return [...new Set(value.map((item) => inputText(item, field, 512).trim()).filter(Boolean))];
}

function statusOf(value: unknown): Status {
  if (value === "open" || value === "processed" || value === "archived") return value;
  throw new SidecarError("invalid_request", "收件箱状态无效。");
}

function content(input: Fields) {
  const quote = inputText(input.quote, "引用正文", 32 * 1024);
  if (!quote.trim()) throw new SidecarError("invalid_request", "请填写引用正文。");
  return {
    quote,
    note: inputText(input.note ?? "", "备注"),
    repoNames: stringList(input.repoNames, "repoNames"),
    targetPackId:
      input.targetPackId == null
        ? null
        : validateRulebookSlug(inputText(input.targetPackId, "targetPackId")),
  };
}

function source(
  input: Fields,
): Pick<InboxItem, "sourceRole" | "sourceThreadId" | "sourceThreadTitle" | "sourceMessageId"> {
  const role = input.sourceRole ?? "manual";
  if (role !== "user" && role !== "assistant" && role !== "manual")
    throw new SidecarError("invalid_request", "消息角色无效。");
  const optional = (key: string) => (input[key] == null ? null : inputText(input[key], key));
  return {
    sourceRole: role,
    sourceThreadId: optional("sourceThreadId"),
    sourceThreadTitle: optional("sourceThreadTitle"),
    sourceMessageId: optional("sourceMessageId"),
  };
}

export function inboxDirectory(repoDir: string, handoffs = false): string {
  let dir = repoDir;
  for (const part of handoffs ? ["inbox", "_handoffs"] : ["inbox"]) {
    dir = path.join(dir, part);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir);
    if (!fs.lstatSync(dir).isDirectory())
      throw new SidecarError("invalid_inbox", "收件箱目录必须为实体目录。", 409);
  }
  return dir;
}

function readItem(repoDir: string, rawId: unknown): InboxItem {
  const id = validateRulebookSlug(inputText(rawId, "id"));
  const filePath = path.join(inboxDirectory(repoDir), `${id}.md`);
  if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile())
    throw new SidecarError("not_found", `未找到收件箱条目 ${id}。`, 404);
  const raw = fs.readFileSync(filePath, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n(?:\r?\n)?([\s\S]*)$/u.exec(raw);
  if (!match) throw new SidecarError("invalid_inbox", `条目 ${id} 缺少 frontmatter。`, 422);
  const fields: Record<string, unknown> = Object.create(null);
  for (const line of match[1]!.split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const value = line.slice(colon + 1).trim();
    const key = line.slice(0, colon).trim();
    try {
      fields[key] = JSON.parse(value);
    } catch {
      fields[key] = value;
    }
  }
  return {
    id,
    filePath,
    status: statusOf(fields.status),
    createdAt: inputText(fields.createdAt, "createdAt"),
    updatedAt: inputText(fields.updatedAt, "updatedAt"),
    ...source(fields),
    ...content({ ...fields, quote: match[2]!.replace(/\n$/u, "") }),
  };
}

function serialize({ quote, filePath: _path, ...metadata }: InboxItem): string {
  const header = Object.entries(metadata)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join("\n");
  return `---\n${header}\n---\n\n${quote}\n`;
}

type Locked = <T>(operation: () => T | Promise<T>) => Promise<T>;
type CommitFiles = (message: string, paths: string[]) => Promise<string | null>;
export class RulebookInbox {
  readonly dir: string;
  readonly #locked: Locked;
  readonly #commit: CommitFiles;
  constructor(dir: string, locked: Locked, commit: CommitFiles, now: () => number) {
    this.dir = dir;
    this.#locked = locked;
    this.#commit = commit;
    this.#now = now;
  }
  readonly #now: () => number;

  list(filter: unknown = "open") {
    const status = filter === "all" ? filter : statusOf(filter);
    return this.#locked(() => {
      const all = fs
        .readdirSync(inboxDirectory(this.dir), { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => readItem(this.dir, entry.name.slice(0, -3)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      return {
        items: status === "all" ? all : all.filter((item) => item.status === status),
        openCount: all.filter((item) => item.status === "open").length,
        processedCount: all.filter((item) => item.status === "processed").length,
        archivedCount: all.filter((item) => item.status === "archived").length,
      };
    });
  }

  selected(ids: string[]) {
    return this.#locked(() => ids.map((id) => readItem(this.dir, id)));
  }

  save(input: Fields, update: boolean) {
    return this.#locked(async () => {
      const previous = update ? readItem(this.dir, input.id) : null;
      const timestamp = this.#now();
      const now = new Date(timestamp).toISOString();
      const id = previous?.id ?? `${timestamp}-${randomUUID()}`;
      const item: InboxItem = {
        ...(previous ?? source(input)),
        ...content({ ...previous, ...input }),
        id,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        status: previous ? statusOf(input.status ?? previous.status) : "open",
        filePath: path.join(inboxDirectory(this.dir), `${id}.md`),
      };
      const original = previous ? fs.readFileSync(previous.filePath, "utf8") : null;
      writeFileAtomicSync(item.filePath, serialize(item), 0o600);
      try {
        await this.#commit(`收件箱：${update ? "更新" : "记录"} ${id}`, [item.filePath]);
      } catch (error) {
        if (original !== null) writeFileAtomicSync(item.filePath, original, 0o600);
        else fs.unlinkSync(item.filePath);
        throw error;
      }
      return item;
    });
  }

  delete(id: unknown) {
    return this.#locked(async () => {
      const item = readItem(this.dir, id);
      const original = fs.readFileSync(item.filePath, "utf8");
      fs.unlinkSync(item.filePath);
      try {
        await this.#commit(`收件箱：删除 ${item.id}`, [item.filePath]);
      } catch (error) {
        writeFileAtomicSync(item.filePath, original, 0o600);
        throw error;
      }
      return { deleted: true, id: item.id };
    });
  }
}
