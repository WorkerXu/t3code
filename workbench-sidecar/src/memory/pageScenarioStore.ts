import { randomBytes } from "node:crypto";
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
const MAX_ID_LENGTH = 256;
const MAX_SCENARIO_LENGTH = 300;

export interface BankScenariosData {
  readonly pageScenarios: Readonly<Record<string, string>>;
  readonly folderScenarios: Readonly<Record<string, string>>;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function normalizeScenario(raw: string): string {
  return raw.trim().replace(/\r?\n/gu, " ").slice(0, MAX_SCENARIO_LENGTH);
}

function parseScenarioRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const id = key.trim();
    if (!id || id.length > MAX_ID_LENGTH || hasControlChars(id)) continue;
    if (typeof value !== "string") continue;
    const scenario = normalizeScenario(value);
    if (!scenario) continue;
    out[id] = scenario;
  }
  return out;
}

function readRawStoreObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return { version: 1, banks: {} };
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("page_scenario_store_error", `无法读取知识页场景配置：${message}`, 500);
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    return isRecord(parsed) ? { ...parsed } : { version: 1, banks: {} };
  } catch {
    return { version: 1, banks: {} };
  }
}

function writeRawStoreAtomic(filePath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${String(process.pid)}.${String(Date.now())}.${randomBytes(4).toString("hex")}`;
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
      // Ignore cleanup failure.
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new SidecarError("page_scenario_store_error", `写入知识页场景配置失败：${message}`, 500);
  }
}

export class PageScenarioStore {
  readonly #filePath: string;
  #lock: Promise<unknown> = Promise.resolve();

  constructor(options: { readonly dataDir: string }) {
    this.#filePath = path.join(options.dataDir, STORE_FILENAME);
  }

  #withLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#lock.then(operation, operation);
    this.#lock = next.catch(() => {});
    return next;
  }

  getBankScenarios(bankId: string): BankScenariosData {
    const root = readRawStoreObject(this.#filePath);
    const bankEntry =
      isRecord(root.banks) && isRecord(root.banks[bankId]) ? root.banks[bankId] : null;
    return {
      pageScenarios: parseScenarioRecord(bankEntry?.pageScenarios),
      folderScenarios: parseScenarioRecord(bankEntry?.folderScenarios),
    };
  }

  getPageScenario(bankId: string, pageId: string): string {
    return this.getBankScenarios(bankId).pageScenarios[pageId] ?? "";
  }

  getFolderScenario(bankId: string, folderId: string): string {
    return this.getBankScenarios(bankId).folderScenarios[folderId] ?? "";
  }

  async #updateBank(
    bankId: string,
    mutate: (bankEntry: Record<string, unknown>) => boolean,
  ): Promise<void> {
    await this.#withLock(() => {
      const root = readRawStoreObject(this.#filePath);
      const banks: Record<string, unknown> = isRecord(root.banks) ? { ...root.banks } : {};
      const bankEntry: Record<string, unknown> = isRecord(banks[bankId])
        ? { ...banks[bankId] }
        : {};
      if (!mutate(bankEntry)) return;
      if (Object.keys(bankEntry).length > 0) {
        banks[bankId] = bankEntry;
      } else {
        delete banks[bankId];
      }
      root.version = root.version ?? 1;
      root.banks = banks;
      writeRawStoreAtomic(this.#filePath, root);
    });
  }

  async setPageScenario(bankId: string, pageId: string, scenario: string): Promise<void> {
    const trimmedId = pageId.trim();
    if (!trimmedId || trimmedId.length > MAX_ID_LENGTH || hasControlChars(trimmedId)) return;
    const next = normalizeScenario(scenario);
    await this.#updateBank(bankId, (bankEntry) => {
      const scenarios = parseScenarioRecord(bankEntry.pageScenarios);
      if ((scenarios[trimmedId] ?? "") === next) return false;
      if (next.length > 0) {
        scenarios[trimmedId] = next;
      } else {
        delete scenarios[trimmedId];
      }
      if (Object.keys(scenarios).length > 0) {
        bankEntry.pageScenarios = scenarios;
      } else {
        delete bankEntry.pageScenarios;
      }
      return true;
    });
  }

  async setFolderScenario(bankId: string, folderId: string, scenario: string): Promise<void> {
    const trimmedId = folderId.trim();
    if (!trimmedId || trimmedId.length > MAX_ID_LENGTH || hasControlChars(trimmedId)) return;
    const next = normalizeScenario(scenario);
    await this.#updateBank(bankId, (bankEntry) => {
      const scenarios = parseScenarioRecord(bankEntry.folderScenarios);
      if ((scenarios[trimmedId] ?? "") === next) return false;
      if (next.length > 0) {
        scenarios[trimmedId] = next;
      } else {
        delete scenarios[trimmedId];
      }
      if (Object.keys(scenarios).length > 0) {
        bankEntry.folderScenarios = scenarios;
      } else {
        delete bankEntry.folderScenarios;
      }
      return true;
    });
  }

  async removeDeletedNodes(
    bankId: string,
    ids: { readonly pageIds?: readonly string[]; readonly folderIds?: readonly string[] },
  ): Promise<void> {
    const pageIds = new Set((ids.pageIds ?? []).map((id) => id.trim()).filter(Boolean));
    const folderIds = new Set((ids.folderIds ?? []).map((id) => id.trim()).filter(Boolean));
    if (pageIds.size === 0 && folderIds.size === 0) return;
    await this.#updateBank(bankId, (bankEntry) => {
      let dirty = false;
      if (pageIds.size > 0 && isRecord(bankEntry.pageScenarios)) {
        const nextPages = parseScenarioRecord(bankEntry.pageScenarios);
        for (const id of pageIds) {
          if (id in nextPages) {
            delete nextPages[id];
            dirty = true;
          }
        }
        if (dirty) {
          if (Object.keys(nextPages).length > 0) bankEntry.pageScenarios = nextPages;
          else delete bankEntry.pageScenarios;
        }
      }
      if (folderIds.size > 0 && isRecord(bankEntry.folderScenarios)) {
        const nextFolders = parseScenarioRecord(bankEntry.folderScenarios);
        let folderDirty = false;
        for (const id of folderIds) {
          if (id in nextFolders) {
            delete nextFolders[id];
            folderDirty = true;
          }
        }
        if (folderDirty) {
          dirty = true;
          if (Object.keys(nextFolders).length > 0) bankEntry.folderScenarios = nextFolders;
          else delete bankEntry.folderScenarios;
        }
      }
      return dirty;
    });
  }
}
