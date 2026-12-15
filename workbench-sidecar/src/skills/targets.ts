import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

export const SUPPORTED_SKILL_DRIVERS = ["antigravity", "codex", "claudeAgent"] as const;
export type SkillDriver = (typeof SUPPORTED_SKILL_DRIVERS)[number];

export const MAGPIE_AGENT_ID_BY_DRIVER: Readonly<Record<SkillDriver, string>> = {
  antigravity: "agy",
  codex: "codex",
  claudeAgent: "claude",
};

const SUPPORTED_MAGPIE_AGENT_IDS: ReadonlySet<string> = new Set(
  Object.values(MAGPIE_AGENT_ID_BY_DRIVER),
);

export interface MagpieStatus {
  readonly available: boolean;
  readonly disabledReason?: string;
  readonly libraryDir?: string;
  readonly agentId?: string;
  readonly enabledAgents?: readonly string[];
  readonly routerEnabled?: boolean;
  readonly sharedMode?: boolean;
}

export interface TargetDescription {
  readonly isLocal: true;
  readonly driver: SkillDriver;
  readonly agentSkillsDir: string;
  readonly magpie: MagpieStatus;
}

export function isSkillDriver(value: unknown): value is SkillDriver {
  return (
    typeof value === "string" && (SUPPORTED_SKILL_DRIVERS as readonly string[]).includes(value)
  );
}

export async function readSettingsFile(
  stateDir: string,
): Promise<Readonly<Record<string, unknown>>> {
  const file = path.join(stateDir, "settings.json");
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    throw new SidecarError(
      "settings_unavailable",
      "Could not read the local T3 Code settings file.",
      500,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SidecarError("settings_invalid", "The local T3 Code settings file is not JSON.", 500);
  }
  if (!isRecord(parsed)) {
    throw new SidecarError(
      "settings_invalid",
      "The local T3 Code settings file is not an object.",
      500,
    );
  }
  return parsed;
}

export function readProviderInstance(
  settings: Readonly<Record<string, unknown>>,
  instanceId: string,
): Readonly<Record<string, unknown>> {
  const instances = settings.providerInstances;
  const instance = isRecord(instances) ? instances[instanceId] : undefined;
  if (!isRecord(instance)) {
    // T3 hydrates these three defaults when `settings.json` omits them, so the
    // sidecar has to do the same or every default install looks missing.
    if (isSkillDriver(instanceId)) {
      return { driver: instanceId, enabled: true };
    }
    throw new SidecarError(
      "instance_not_found",
      "The selected provider instance does not exist on this machine.",
      404,
    );
  }
  return instance;
}

export function readDriver(instance: Readonly<Record<string, unknown>>): SkillDriver {
  const driver = instance.driver;
  if (!isSkillDriver(driver)) {
    throw new SidecarError(
      "unsupported_driver",
      "Only Antigravity, Codex, and Claude Code skills are supported.",
      400,
    );
  }
  return driver;
}

export function expandHome(input: string, homeDir: string): string {
  const value = input.trim();
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return path.join(homeDir, value.slice(2));
  return value;
}

export function instanceEnvironmentValue(
  instance: Readonly<Record<string, unknown>>,
  name: string,
): string | null {
  const environment = instance.environment;
  if (!Array.isArray(environment)) return null;
  for (const variable of environment) {
    if (!isRecord(variable)) continue;
    if (variable.name !== name) continue;
    if (
      Object.hasOwn(variable, "value") &&
      variable.value !== undefined &&
      typeof variable.value !== "string"
    ) {
      throw new SidecarError(
        "settings_invalid",
        `The ${name} environment value must be a string.`,
        400,
      );
    }
    return typeof variable.value === "string" && variable.value.length > 0 ? variable.value : null;
  }
  return null;
}

function configHomePath(instance: Readonly<Record<string, unknown>>): string | null {
  const config = instance.config;
  if (!isRecord(config)) return null;
  if (
    Object.hasOwn(config, "homePath") &&
    config.homePath !== undefined &&
    typeof config.homePath !== "string"
  ) {
    throw new SidecarError("settings_invalid", "The provider homePath must be a string.", 400);
  }
  const homePath = config.homePath;
  return typeof homePath === "string" && homePath.trim().length > 0 ? homePath.trim() : null;
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function requireAbsoluteTarget(raw: string, homeDir: string, label: string): string {
  const value = raw.trim();
  if (value.length === 0 || value.includes("\0")) {
    throw new SidecarError("target_invalid", `${label} is not a usable folder.`, 500);
  }
  const expanded = path.normalize(expandHome(value, homeDir));
  if (!path.isAbsolute(expanded)) {
    throw new SidecarError(
      "target_invalid",
      `${label} must be an absolute path; refusing to guess a relative one.`,
      500,
    );
  }
  return expanded;
}

export function resolveAgentSkillsDir(input: {
  readonly instance: Readonly<Record<string, unknown>>;
  readonly driver: SkillDriver;
  readonly homeDir: string;
  readonly processEnv?: NodeJS.ProcessEnv;
}): string {
  const processEnv = input.processEnv ?? process.env;
  const homeDir = input.homeDir;
  switch (input.driver) {
    case "antigravity":
      return path.join(
        requireAbsoluteTarget(homeDir, homeDir, "The home folder"),
        ".gemini",
        "config",
        "skills",
      );
    case "codex": {
      const base =
        configHomePath(input.instance) ??
        instanceEnvironmentValue(input.instance, "CODEX_HOME") ??
        nonEmpty(processEnv.CODEX_HOME) ??
        path.join(homeDir, ".codex");
      return path.join(requireAbsoluteTarget(base, homeDir, "CODEX_HOME"), "skills");
    }
    case "claudeAgent": {
      const base =
        configHomePath(input.instance) ??
        instanceEnvironmentValue(input.instance, "CLAUDE_CONFIG_DIR") ??
        nonEmpty(processEnv.CLAUDE_CONFIG_DIR) ??
        path.join(homeDir, ".claude");
      return path.join(requireAbsoluteTarget(base, homeDir, "CLAUDE_CONFIG_DIR"), "skills");
    }
  }
}

export type MagpieLibrarySnapshot =
  | { readonly kind: "ok"; readonly library: Readonly<Record<string, unknown>> }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly message: string };

function isMissingFile(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Magpie keeps `library.json` next to the `library/` folder, not inside it.
 * The legacy nested location is still accepted so older fixtures and
 * installations keep working, but the sibling file wins.
 */
export async function readMagpieLibrarySnapshot(input: {
  readonly configDir: string;
  readonly libraryDir: string;
}): Promise<MagpieLibrarySnapshot> {
  const candidates = [
    path.join(input.configDir, "library.json"),
    ...(path.resolve(input.libraryDir) === path.resolve(input.configDir)
      ? []
      : [path.join(input.libraryDir, "library.json")]),
  ];
  for (const file of candidates) {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if (isMissingFile(error)) continue;
      return {
        kind: "invalid",
        message: `Could not read Magpie's library.json at ${file}.`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: "invalid", message: `Magpie's library.json at ${file} is not JSON.` };
    }
    if (!isRecord(parsed)) {
      return { kind: "invalid", message: `Magpie's library.json at ${file} is not an object.` };
    }
    return { kind: "ok", library: parsed };
  }
  return { kind: "missing" };
}

/**
 * Extracts the supported Magpie agent ids enabled in `library.instructions.agents`.
 * Supports both on-disk `library.json` string arrays (`["agy", "claude", "codex"]`)
 * and live `GET /api/library` instruction-agent objects (`{ agent: "agy", on: true }`).
 */
export function readMagpieEnabledAgents(
  library: Readonly<Record<string, unknown>>,
): readonly string[] {
  const instructions = library.instructions;
  if (!isRecord(instructions) || !Array.isArray(instructions.agents)) return [];
  const enabled = new Set<string>();
  for (const entry of instructions.agents) {
    const id =
      typeof entry === "string"
        ? entry
        : isRecord(entry) && typeof entry.agent === "string" && entry.on === true
          ? entry.agent
          : null;
    if (id !== null && SUPPORTED_MAGPIE_AGENT_IDS.has(id)) {
      enabled.add(id);
    }
  }
  return [...enabled].sort();
}

export async function detectMagpie(input: {
  readonly configDir: string;
  readonly libraryDir: string;
  readonly driver: SkillDriver;
  readonly processEnv?: NodeJS.ProcessEnv;
  /** Live `GET /api/library`, preferred over the on-disk copy when reachable. */
  readonly readLiveLibrary?: (() => Promise<Readonly<Record<string, unknown>> | null>) | undefined;
  readonly readLibrary?: (() => Promise<MagpieLibrarySnapshot>) | undefined;
}): Promise<MagpieStatus> {
  const processEnv = input.processEnv ?? process.env;
  if (processEnv.MAGPIE_DISABLED === "1") {
    return { available: false, disabledReason: "Magpie is disabled on this machine." };
  }
  const readLibrary =
    input.readLibrary ??
    (() => readMagpieLibrarySnapshot({ configDir: input.configDir, libraryDir: input.libraryDir }));
  const snapshot = await readLibrary();
  if (snapshot.kind === "invalid") {
    return {
      available: false,
      disabledReason: snapshot.message,
    };
  }
  if (snapshot.kind === "missing") {
    return {
      available: false,
      disabledReason: "Magpie's skill library is not configured on this machine.",
    };
  }
  let library = snapshot.library;
  let libraryDir = input.libraryDir;
  if (typeof library.dir === "string" && library.dir.trim().length > 0) {
    libraryDir = library.dir.trim().replace(/\/+$/u, "");
  }
  const live = await input.readLiveLibrary?.().catch(() => null);
  if (live !== null && live !== undefined) {
    if (typeof live.dir === "string" && live.dir.trim().length > 0) {
      libraryDir = live.dir.trim().replace(/\/+$/u, "");
    }
    // The live endpoint is authoritative while Magpie is running.
    library = { ...library, ...live };
  }
  const enabledAgents = readMagpieEnabledAgents(library);
  const status: MagpieStatus = {
    available: true,
    libraryDir,
    agentId: MAGPIE_AGENT_ID_BY_DRIVER[input.driver],
    ...(enabledAgents.length > 0 ? { enabledAgents } : {}),
    routerEnabled: library.skillRouter === true,
    sharedMode: library.sharedSkills === true,
  };
  return status;
}

export async function describeTargets(input: {
  readonly environmentId: string;
  readonly instanceId: string;
  readonly localEnvironmentId: string;
  readonly stateDir: string;
  readonly homeDir: string;
  readonly magpieConfigDir: string;
  readonly magpieLibraryDir: string;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly allowMagpie: boolean;
  readonly readLiveLibrary?: (() => Promise<Readonly<Record<string, unknown>> | null>) | undefined;
  readonly readLibrary?: (() => Promise<MagpieLibrarySnapshot>) | undefined;
}): Promise<TargetDescription> {
  if (input.environmentId !== input.localEnvironmentId) {
    throw new SidecarError(
      "not_local_environment",
      "This action only runs against the machine hosting the sidecar.",
      400,
    );
  }
  const settings = await readSettingsFile(input.stateDir);
  const instance = readProviderInstance(settings, input.instanceId);
  const driver = readDriver(instance);
  const agentSkillsDir = resolveAgentSkillsDir({
    instance,
    driver,
    homeDir: input.homeDir,
    ...(input.processEnv === undefined ? {} : { processEnv: input.processEnv }),
  });
  const magpie = input.allowMagpie
    ? await detectMagpie({
        configDir: input.magpieConfigDir,
        libraryDir: input.magpieLibraryDir,
        driver,
        ...(input.processEnv === undefined ? {} : { processEnv: input.processEnv }),
        ...(input.readLiveLibrary === undefined ? {} : { readLiveLibrary: input.readLiveLibrary }),
        ...(input.readLibrary === undefined ? {} : { readLibrary: input.readLibrary }),
      })
    : { available: false, disabledReason: "Magpie is unavailable." };
  return { isLocal: true, driver, agentSkillsDir, magpie };
}

export async function lastModified(file: string): Promise<number | null> {
  try {
    const stat = await fs.lstat(file);
    return stat.mtimeMs;
  } catch {
    return null;
  }
}

export function defaultHomeDir(): string {
  return os.homedir();
}
