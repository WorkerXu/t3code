import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { isRecord } from "../util.ts";
import type { JarvisProject } from "./types.ts";

const MAX_FILE_BYTES = 64 * 1024;
const MAX_USERS = 100;

export class JarvisPickerStore {
  readonly #dir: string;
  readonly #file: string;
  #queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.#dir = dataDir;
    this.#file = path.join(dataDir, "jarvis-picker.json");
  }

  async get(userId: number): Promise<JarvisProject | null> {
    const data = await this.#readAll();
    const entry = data[String(userId)];
    return parseProject(entry);
  }

  async set(userId: number, project: JarvisProject): Promise<void> {
    const next = this.#queue.then(async () => {
      const data = await this.#readAll();
      const entries = Object.entries(data).filter(([key]) => key !== String(userId));
      entries.push([String(userId), { id: project.id, name: project.name.trim().slice(0, 256) }]);
      const trimmed = Object.fromEntries(entries.slice(-MAX_USERS));
      await this.#writeAll(trimmed);
    });
    this.#queue = next.catch(() => undefined);
    await next;
  }

  async #readAll(): Promise<Record<string, unknown>> {
    let info;
    try {
      info = await lstat(this.#file);
    } catch {
      return {};
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#file, "utf8"));
      return isRecord(parsed) ? { ...parsed } : {};
    } catch {
      return {};
    }
  }

  async #writeAll(data: Record<string, unknown>): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await chmod(this.#dir, 0o700).catch(() => undefined);
    const temporary = path.join(this.#dir, `.jarvis-picker.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.#file);
      await chmod(this.#file, 0o600);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

function parseProject(value: unknown): JarvisProject | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "number" ||
    !Number.isSafeInteger(value.id) ||
    value.id <= 0 ||
    typeof value.name !== "string" ||
    !value.name.trim()
  ) {
    return null;
  }
  return { id: value.id, name: value.name.trim().slice(0, 256) };
}
