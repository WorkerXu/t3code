import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { MagpieClient } from "../magpie.ts";
import type { Logger } from "../shared/logger.ts";
import { isRecord } from "../util.ts";
import type { DingTalkAgent, DingTalkReplyScope, DingTalkSettingsView } from "./types.ts";

const SETTINGS_FILE = "dingtalk-agents.json";
const MAX_SETTINGS_BYTES = 256 * 1024;
const MAX_AGENT_FILE_BYTES = 512 * 1024;
const MAX_AGENTS = 512;
const MAGPIE_WAIT_MS = 4_000;

export interface DingTalkAgentSetting {
  enabled: boolean;
  replyScope: DingTalkReplyScope;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
}

const DEFAULT_SETTING: DingTalkAgentSetting = {
  enabled: false,
  replyScope: "group",
  projectId: null,
  projectName: null,
  projectPath: null,
};

function validId(value: unknown, maxLength = 200): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function parseSetting(value: unknown): DingTalkAgentSetting | null {
  if (!isRecord(value)) return null;
  const replyScope = value.replyScope === "direct" ? "direct" : "group";
  return {
    enabled: value.enabled === true,
    replyScope,
    projectId: validId(value.projectId, 4096) ? value.projectId : null,
    projectName: validId(value.projectName, 512) ? value.projectName : null,
    projectPath:
      typeof value.projectPath === "string" &&
      path.isAbsolute(value.projectPath) &&
      !value.projectPath.includes("\0")
        ? value.projectPath
        : null,
  };
}

/**
 * Zero-dependency flat TOML string-key parser for Codex `$CODEX_HOME/agents/*.toml`.
 * Supports basic strings ("..."), multiline basic strings ("""..."""),
 * literal strings ('...'), and multiline literal strings ('''...''').
 */
export function parseFlatTomlStrings(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  let index = 0;
  const len = source.length;

  const skipWhitespaceAndComments = () => {
    while (index < len) {
      const ch = source[index];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        index += 1;
        continue;
      }
      if (ch === "#") {
        while (index < len && source[index] !== "\n") index += 1;
        continue;
      }
      break;
    }
  };

  while (index < len) {
    skipWhitespaceAndComments();
    if (index >= len) break;
    // Skip table headers like [foo]
    if (source[index] === "[") {
      while (index < len && source[index] !== "\n") index += 1;
      continue;
    }
    const keyStart = index;
    while (index < len && /[A-Za-z0-9_-]/u.test(source[index] ?? "")) index += 1;
    const key = source.slice(keyStart, index);
    while (index < len && (source[index] === " " || source[index] === "\t")) index += 1;
    if (!key || source[index] !== "=") {
      while (index < len && source[index] !== "\n") index += 1;
      continue;
    }
    index += 1;
    while (index < len && (source[index] === " " || source[index] === "\t")) index += 1;

    if (source.startsWith('"""', index)) {
      index += 3;
      if (source[index] === "\r" && source[index + 1] === "\n") index += 2;
      else if (source[index] === "\n") index += 1;
      let buf = "";
      while (index < len && !source.startsWith('"""', index)) {
        if (source[index] === "\\" && index + 1 < len) {
          const next = source[index + 1];
          if (next === "n") {
            buf += "\n";
            index += 2;
          } else if (next === "t") {
            buf += "\t";
            index += 2;
          } else if (next === "r") {
            buf += "\r";
            index += 2;
          } else if (next === '"' || next === "\\") {
            buf += next;
            index += 2;
          } else {
            buf += source[index];
            index += 1;
          }
        } else {
          buf += source[index];
          index += 1;
        }
      }
      if (source.startsWith('"""', index)) index += 3;
      result[key] = buf;
    } else if (source.startsWith("'''", index)) {
      index += 3;
      if (source[index] === "\r" && source[index + 1] === "\n") index += 2;
      else if (source[index] === "\n") index += 1;
      const end = source.indexOf("'''", index);
      if (end >= 0) {
        result[key] = source.slice(index, end);
        index = end + 3;
      } else {
        result[key] = source.slice(index);
        index = len;
      }
    } else if (source[index] === '"') {
      index += 1;
      let buf = "";
      while (index < len && source[index] !== '"' && source[index] !== "\n") {
        if (source[index] === "\\" && index + 1 < len) {
          const next = source[index + 1];
          if (next === "n") buf += "\n";
          else if (next === "t") buf += "\t";
          else if (next === "r") buf += "\r";
          else buf += next;
          index += 2;
        } else {
          buf += source[index];
          index += 1;
        }
      }
      if (source[index] === '"') index += 1;
      result[key] = buf;
    } else if (source[index] === "'") {
      index += 1;
      const start = index;
      while (index < len && source[index] !== "'" && source[index] !== "\n") index += 1;
      result[key] = source.slice(start, index);
      if (source[index] === "'") index += 1;
    } else {
      while (index < len && source[index] !== "\n") index += 1;
    }
  }
  return result;
}

export class DingTalkAgentSettingsStore {
  readonly #file: string;
  #cache: Record<string, DingTalkAgentSetting> | null = null;
  #writing = Promise.resolve();

  constructor(dataDir: string) {
    this.#file = path.join(dataDir, SETTINGS_FILE);
  }

  async read(): Promise<Record<string, DingTalkAgentSetting>> {
    if (this.#cache) return structuredClone(this.#cache);
    try {
      const text = await readFile(this.#file, "utf8");
      if (text.length > MAX_SETTINGS_BYTES) return {};
      const value: unknown = JSON.parse(text);
      if (!isRecord(value) || !isRecord(value.agents)) return {};
      const agents: Record<string, DingTalkAgentSetting> = {};
      for (const [id, entry] of Object.entries(value.agents).slice(0, MAX_AGENTS)) {
        if (!validId(id)) continue;
        const parsed = parseSetting(entry);
        if (parsed) agents[id] = parsed;
      }
      this.#cache = agents;
      return structuredClone(agents);
    } catch {
      return {};
    }
  }

  async save(id: string, value: DingTalkAgentSetting): Promise<DingTalkAgentSetting> {
    if (!validId(id)) {
      throw new SidecarError("invalid_params", "The agent id is invalid.", 400);
    }
    if (value.replyScope !== "group" && value.replyScope !== "direct") {
      throw new SidecarError("invalid_params", "The reply scope is invalid.", 400);
    }
    const parsed = parseSetting(value);
    if (!parsed) throw new SidecarError("invalid_params", "The agent settings are invalid.", 400);
    const saved = this.#writing.then(() => this.#save(id, parsed));
    this.#writing = saved.then(
      () => undefined,
      () => undefined,
    );
    return await saved;
  }

  async #save(id: string, parsed: DingTalkAgentSetting): Promise<DingTalkAgentSetting> {
    const agents = await this.read();
    agents[id] = parsed;
    const bounded = Object.fromEntries(
      Object.entries(agents)
        .sort((left, right) => Number(right[1].enabled) - Number(left[1].enabled))
        .slice(0, MAX_AGENTS),
    );
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = path.join(
      path.dirname(this.#file),
      `.${SETTINGS_FILE}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`,
    );
    try {
      await writeFile(temporary, `${JSON.stringify({ agents: bounded }, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      await chmod(temporary, 0o600).catch(() => undefined);
      await rename(temporary, this.#file);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    this.#cache = bounded;
    return parsed;
  }
}

interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  instructions: string;
  model: string | null;
  reasoningEffort: string | null;
  source: "magpie" | "codex" | "both";
}

function optional(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function fromMagpie(value: unknown): AgentDefinition | null {
  if (!isRecord(value)) return null;
  const name = optional(value.name);
  const description = optional(value.description);
  const prompt = optional(value.prompt);
  const agents = Array.isArray(value.agents)
    ? value.agents.filter((agent): agent is string => typeof agent === "string")
    : [];
  if (!name || !description || !prompt || !agents.includes("codex")) return null;
  return {
    id: name,
    name,
    description,
    instructions: prompt,
    model: optional(value.model),
    reasoningEffort: optional(value.effort),
    source: "magpie",
  };
}

async function fromCodexFile(file: string): Promise<AgentDefinition | null> {
  try {
    const info = await readFile(file, "utf8");
    if (info.length > MAX_AGENT_FILE_BYTES) return null;
    const doc = parseFlatTomlStrings(info);
    const name = optional(doc.name);
    const description = optional(doc.description);
    const instructions = optional(doc.developer_instructions);
    if (!name || !description || !instructions) return null;
    return {
      id: name,
      name,
      description,
      instructions,
      model: optional(doc.model),
      reasoningEffort: optional(doc.model_reasoning_effort),
      source: "codex",
    };
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(
        () => reject(new SidecarError("magpie_timeout", "Magpie did not answer in time.", 504)),
        milliseconds,
      );
      timer.unref?.();
    }),
  ]);
}

export class DingTalkAgentCatalog {
  readonly #getSettings: () => Promise<DingTalkSettingsView>;
  readonly #magpie: Pick<MagpieClient, "get"> | null;
  readonly #logger: Logger;
  #cache: { at: number; agents: AgentDefinition[]; magpieError: string | null } | null = null;

  constructor(options: {
    readonly getSettings: () => Promise<DingTalkSettingsView>;
    readonly magpie: Pick<MagpieClient, "get"> | null;
    readonly logger: Logger;
  }) {
    this.#getSettings = options.getSettings;
    this.#magpie = options.magpie;
    this.#logger = options.logger;
  }

  invalidate(): void {
    this.#cache = null;
  }

  async list(): Promise<{ agents: AgentDefinition[]; magpieError: string | null }> {
    if (this.#cache && Date.now() - this.#cache.at < 30_000) {
      return { agents: this.#cache.agents, magpieError: this.#cache.magpieError };
    }
    const settings = await this.#getSettings();
    let magpieAgents: AgentDefinition[] = [];
    let magpieError: string | null = null;
    if (this.#magpie) {
      try {
        const library = await withTimeout(this.#magpie.get("/api/library"), MAGPIE_WAIT_MS);
        const subagents =
          isRecord(library) && Array.isArray(library.subagents) ? library.subagents : [];
        magpieAgents = subagents
          .map(fromMagpie)
          .filter((agent): agent is AgentDefinition => agent !== null);
      } catch (error) {
        magpieError =
          error instanceof SidecarError
            ? error.code
            : typeof error === "object" && error !== null && "code" in error
              ? String(error.code)
              : "magpie_unavailable";
        await this.#logger.warn("dingtalk_magpie_subagents_failed", { errorCode: magpieError });
      }
    }
    const native: AgentDefinition[] = [];
    try {
      const entries = await readdir(path.join(settings.codexHome, "agents"), {
        withFileTypes: true,
      });
      const files = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".toml"))
        .slice(0, MAX_AGENTS);
      for (const file of files) {
        const agent = await fromCodexFile(path.join(settings.codexHome, "agents", file.name));
        if (agent) native.push(agent);
      }
    } catch {
      /* Missing Codex agents dir is an empty catalog. */
    }
    const merged = new Map<string, AgentDefinition>();
    for (const agent of magpieAgents) merged.set(agent.id, { ...agent, source: "magpie" });
    for (const agent of native) {
      const existing = merged.get(agent.id);
      if (existing) {
        merged.set(agent.id, {
          ...existing,
          ...(agent.model ? { model: agent.model } : {}),
          ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
          source: "both",
        });
      } else {
        merged.set(agent.id, agent);
      }
    }
    const agents = [...merged.values()]
      .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"))
      .slice(0, MAX_AGENTS);
    this.#cache = { at: Date.now(), agents, magpieError };
    return { agents, magpieError };
  }

  async listWithSettings(
    settingsStore: DingTalkAgentSettingsStore,
  ): Promise<{ agents: DingTalkAgent[]; magpieError: string | null }> {
    const [{ agents, magpieError }, settings] = await Promise.all([
      this.list(),
      settingsStore.read(),
    ]);
    return {
      magpieError,
      agents: agents.map((agent) => {
        const stored = settings[agent.id] ?? DEFAULT_SETTING;
        const ready =
          stored.enabled &&
          typeof stored.projectId === "string" &&
          stored.projectId.length > 0 &&
          typeof stored.projectPath === "string" &&
          stored.projectPath.length > 0;
        return {
          ...agent,
          ...stored,
          ready,
          error: null,
        };
      }),
    };
  }
}
