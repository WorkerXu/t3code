import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { SidecarError } from "../errors.ts";

const MAX_SKILL_MD_BYTES = 256 * 1024;
const MAX_OPENAI_YAML_BYTES = 64 * 1024;

export interface SkillManualPolicy {
  readonly disableModelInvocation: boolean;
  readonly codexManualOnly: boolean;
}

export interface EnsureSkillManualOnlyResult {
  readonly skillMdUpdated: boolean;
  readonly codexYamlUpdated: boolean;
  readonly realSkillDir: string;
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const normalizedTarget = path.resolve(targetPath);
  const normalizedRoot = path.resolve(rootDir);
  return (
    normalizedTarget === normalizedRoot ||
    normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

function splitYamlValueAndComment(raw: string): {
  readonly value: string;
  readonly trailingComment: string;
} {
  const leadingTrimmed = raw.replace(/^[ \t]+/u, "");
  if (leadingTrimmed.length === 0) {
    return { value: "", trailingComment: "" };
  }
  if (leadingTrimmed.startsWith("#")) {
    const leadingSpaces = raw.slice(0, raw.length - leadingTrimmed.length);
    return { value: "", trailingComment: `${leadingSpaces || " "}${leadingTrimmed}` };
  }

  const quote = leadingTrimmed[0];
  if (quote === '"' || quote === "'") {
    let closeIdx = -1;
    for (let i = 1; i < leadingTrimmed.length; i += 1) {
      const ch = leadingTrimmed[i];
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (quote === "'" && ch === "'" && leadingTrimmed[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx !== -1) {
      const inner = leadingTrimmed.slice(1, closeIdx);
      const after = leadingTrimmed.slice(closeIdx + 1);
      const commentMatch = /^([ \t]*#.*)$/u.exec(after);
      return {
        value: inner,
        trailingComment: commentMatch ? commentMatch[1]! : "",
      };
    }
  }

  const commentMatch = /([ \t]+#.*)$/u.exec(leadingTrimmed);
  if (commentMatch !== null && commentMatch.index !== undefined) {
    return {
      value: leadingTrimmed.slice(0, commentMatch.index).trim(),
      trailingComment: commentMatch[1]!,
    };
  }
  return { value: leadingTrimmed.trim(), trailingComment: "" };
}

/**
 * Parses YAML 1.1 boolean scalars (`true`/`yes`/`on`/`1` vs `false`/`no`/`off`/`0`).
 */
export function parseYamlBoolean(rawValue: string): boolean | null {
  const { value } = splitYamlValueAndComment(rawValue);
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "yes" || normalized === "on" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "no" || normalized === "off" || normalized === "0") {
    return false;
  }
  return null;
}

/**
 * Reads top-level `disable-model-invocation` from `SKILL.md` YAML frontmatter.
 */
export function parseSkillMdDisableModelInvocation(content: string): boolean {
  const body = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = body.split(/\r?\n/u);
  if (lines.length < 2 || !/^---[ \t]*$/u.test(lines[0] ?? "")) {
    return false;
  }
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/u.test(lines[i] ?? "")) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return false;

  let result = false;
  for (let i = 1; i < closeIdx; i += 1) {
    const line = lines[i] ?? "";
    const match = /^disable-model-invocation[ \t]*:(.*)$/iu.exec(line);
    if (match === null) continue;
    const parsed = parseYamlBoolean(match[1] ?? "");
    if (parsed !== null) {
      result = parsed;
    }
  }
  return result;
}

function parseFlowPolicyAllowImplicit(flowText: string): boolean | null {
  const inner = flowText.slice(1, -1).trim();
  if (inner.length === 0) return null;
  for (const part of inner.split(",")) {
    const match = /^[ \t]*allow_implicit_invocation[ \t]*:(.*)$/u.exec(part);
    if (match === null) continue;
    const parsed = parseYamlBoolean(match[1] ?? "");
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Reads top-level `policy.allow_implicit_invocation` from Codex `agents/openai.yaml`.
 * Ignores comments and nested keys inside other top-level blocks.
 */
export function parseCodexAllowImplicitInvocation(content: string): boolean | null {
  const body = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = body.split(/\r?\n/u);
  let inPolicy = false;
  let policyChildIndent: number | null = null;
  let result: boolean | null = null;

  for (const line of lines) {
    if (/^[ \t]*(?:#.*)?$/u.test(line)) {
      continue;
    }
    const indentMatch = /^([ \t]*)(.*)$/u.exec(line);
    if (indentMatch === null) continue;
    const indent = indentMatch[1]!.length;
    const trimmed = indentMatch[2]!;

    if (indent === 0) {
      const policyMatch = /^policy[ \t]*:(.*)$/u.exec(trimmed);
      if (policyMatch !== null) {
        const { value } = splitYamlValueAndComment(policyMatch[1] ?? "");
        if (value.startsWith("{") && value.endsWith("}")) {
          const parsed = parseFlowPolicyAllowImplicit(value);
          if (parsed !== null) result = parsed;
          inPolicy = false;
          policyChildIndent = null;
        } else if (value === "") {
          inPolicy = true;
          policyChildIndent = null;
        } else {
          inPolicy = false;
          policyChildIndent = null;
        }
      } else {
        inPolicy = false;
        policyChildIndent = null;
      }
      continue;
    }

    if (!inPolicy) continue;
    if (policyChildIndent === null) {
      if (trimmed.startsWith("-")) {
        inPolicy = false;
        continue;
      }
      policyChildIndent = indent;
    }
    if (indent < policyChildIndent) {
      inPolicy = false;
      continue;
    }
    if (indent === policyChildIndent) {
      const keyMatch = /^allow_implicit_invocation[ \t]*:(.*)$/u.exec(trimmed);
      if (keyMatch !== null) {
        const parsed = parseYamlBoolean(keyMatch[1] ?? "");
        if (parsed !== null) {
          result = parsed;
        }
      }
    }
  }

  return result;
}

/**
 * Ensures `SKILL.md` frontmatter contains `disable-model-invocation: true`,
 * preserving line endings, comments, other frontmatter keys, and Markdown body.
 */
export function updateSkillMdDisableModelInvocation(content: string): {
  readonly content: string;
  readonly changed: boolean;
} {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? content.slice(1) : content;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/u);

  if (lines.length >= 2 && /^---[ \t]*$/u.test(lines[0] ?? "")) {
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(?:---|\.\.\.)[ \t]*$/u.test(lines[i] ?? "")) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx !== -1) {
      let matchedIdx = -1;
      let matchedRest = "";
      for (let i = 1; i < closeIdx; i += 1) {
        const match = /^disable-model-invocation[ \t]*:(.*)$/iu.exec(lines[i] ?? "");
        if (match !== null) {
          matchedIdx = i;
          matchedRest = match[1] ?? "";
        }
      }
      if (matchedIdx !== -1) {
        const { value, trailingComment } = splitYamlValueAndComment(matchedRest);
        if (parseYamlBoolean(value) === true) {
          return { content, changed: false };
        }
        lines[matchedIdx] = `disable-model-invocation: true${trailingComment}`;
        return { content: `${bom}${lines.join(eol)}`, changed: true };
      }
      lines.splice(closeIdx, 0, "disable-model-invocation: true");
      return { content: `${bom}${lines.join(eol)}`, changed: true };
    }
  }

  if (body.length === 0) {
    return {
      content: `${bom}---${eol}disable-model-invocation: true${eol}---${eol}`,
      changed: true,
    };
  }
  return {
    content: `${bom}---${eol}disable-model-invocation: true${eol}---${eol}${eol}${body}`,
    changed: true,
  };
}

/**
 * Ensures Codex `agents/openai.yaml` defines top-level `policy.allow_implicit_invocation: false`,
 * preserving existing `interface:`, `dependencies:`, comments, and line endings.
 */
export function updateCodexOpenaiYaml(content: string | null): {
  readonly content: string;
  readonly changed: boolean;
} {
  if (content === null || content.trim().length === 0) {
    return {
      content: "policy:\n  allow_implicit_invocation: false\n",
      changed: true,
    };
  }

  if (parseCodexAllowImplicitInvocation(content) === false) {
    return { content, changed: false };
  }

  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? content.slice(1) : content;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = body.endsWith("\n");
  const lines = body.split(/\r?\n/u);
  if (hadTrailingNewline) {
    lines.pop();
  }

  let policyIdx = -1;
  let policyRest = "";
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^policy[ \t]*:(.*)$/u.exec(lines[i] ?? "");
    if (match !== null) {
      policyIdx = i;
      policyRest = match[1] ?? "";
    }
  }

  if (policyIdx !== -1) {
    const { value, trailingComment } = splitYamlValueAndComment(policyRest);
    if (value.startsWith("{") && value.endsWith("}")) {
      const inner = value.slice(1, -1).trim();
      let nextFlow: string;
      if (inner.length === 0) {
        nextFlow = "{ allow_implicit_invocation: false }";
      } else if (/(?:^|,)[ \t]*allow_implicit_invocation[ \t]*:/u.test(inner)) {
        nextFlow = `{ ${inner
          .replace(
            /(^|,)[ \t]*allow_implicit_invocation[ \t]*:[^,]*/u,
            "$1 allow_implicit_invocation: false",
          )
          .trim()} }`;
      } else {
        nextFlow = `{ ${inner}, allow_implicit_invocation: false }`;
      }
      lines[policyIdx] = `policy: ${nextFlow}${trailingComment}`;
      return { content: `${bom}${lines.join(eol)}${eol}`, changed: true };
    }

    if (value !== "") {
      lines[policyIdx] = `policy:${trailingComment}`;
      lines.splice(policyIdx + 1, 0, "  allow_implicit_invocation: false");
      return { content: `${bom}${lines.join(eol)}${eol}`, changed: true };
    }

    let childIndentStr: string | null = null;
    let lastPolicyContentIdx = policyIdx;
    let targetKeyIdx = -1;
    let targetTrailingComment = "";

    for (let j = policyIdx + 1; j < lines.length; j += 1) {
      const line = lines[j] ?? "";
      if (/^[ \t]*$/u.test(line)) {
        continue;
      }
      const indentMatch = /^([ \t]*)(.*)$/u.exec(line);
      if (indentMatch === null) continue;
      const indentStr = indentMatch[1]!;
      const trimmed = indentMatch[2]!;
      if (indentStr.length === 0) {
        break;
      }
      if (trimmed.startsWith("#")) {
        lastPolicyContentIdx = j;
        continue;
      }
      if (childIndentStr === null) {
        childIndentStr = indentStr;
      }
      if (indentStr.length < childIndentStr.length) {
        break;
      }
      lastPolicyContentIdx = j;
      if (indentStr.length === childIndentStr.length) {
        const keyMatch = /^allow_implicit_invocation[ \t]*:(.*)$/u.exec(trimmed);
        if (keyMatch !== null) {
          targetKeyIdx = j;
          targetTrailingComment = splitYamlValueAndComment(keyMatch[1] ?? "").trailingComment;
        }
      }
    }

    const indent = childIndentStr ?? "  ";
    if (targetKeyIdx !== -1) {
      lines[targetKeyIdx] = `${indent}allow_implicit_invocation: false${targetTrailingComment}`;
    } else {
      lines.splice(lastPolicyContentIdx + 1, 0, `${indent}allow_implicit_invocation: false`);
    }
    return { content: `${bom}${lines.join(eol)}${eol}`, changed: true };
  }

  let insertAt = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0) continue;
    if (trimmed === "...") {
      insertAt = i;
    }
    break;
  }

  const head = lines.slice(0, insertAt);
  const tail = lines.slice(insertAt);
  while (head.length > 0 && (head[head.length - 1] ?? "").trim().length === 0) {
    head.pop();
  }
  const assembled = [
    ...head,
    ...(head.length > 0 ? [""] : []),
    "policy:",
    "  allow_implicit_invocation: false",
    ...tail,
  ];
  return { content: `${bom}${assembled.join(eol)}${eol}`, changed: true };
}

function writeFileAtomicSync(filePath: string, content: string, mode?: number): void {
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, {
      encoding: "utf8",
      ...(mode !== undefined ? { mode } : {}),
    });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best effort cleanup
    }
    throw error;
  }
}

function lstatSyncOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Reads manual-only invocation policy for a local skill from `SKILL.md` and
 * sibling `<realSkillDir>/agents/openai.yaml`.
 */
export function readSkillManualPolicy(skillMdPath: string): SkillManualPolicy {
  const realSkillMdPath = fs.realpathSync(skillMdPath);
  const skillStat = fs.statSync(realSkillMdPath);
  if (!skillStat.isFile() || skillStat.size > MAX_SKILL_MD_BYTES) {
    throw new SidecarError("invalid_request", "SKILL.md is not a readable regular file.", 400);
  }
  const rawSkillMd = fs.readFileSync(realSkillMdPath, "utf8");
  const disableModelInvocation = parseSkillMdDisableModelInvocation(rawSkillMd);

  const realSkillDir = path.dirname(realSkillMdPath);
  let codexManualOnly = false;
  const agentsDir = path.join(realSkillDir, "agents");
  const agentsStat = lstatSyncOrNull(agentsDir);
  if (agentsStat !== null && agentsStat.isDirectory() && !agentsStat.isSymbolicLink()) {
    const yamlPath = path.join(agentsDir, "openai.yaml");
    const yamlStat = lstatSyncOrNull(yamlPath);
    if (
      yamlStat !== null &&
      yamlStat.isFile() &&
      !yamlStat.isSymbolicLink() &&
      yamlStat.size <= MAX_OPENAI_YAML_BYTES
    ) {
      const rawYaml = fs.readFileSync(yamlPath, "utf8");
      codexManualOnly = parseCodexAllowImplicitInvocation(rawYaml) === false;
    }
  }

  return { disableModelInvocation, codexManualOnly };
}

/**
 * Atomically ensures both `SKILL.md` (`disable-model-invocation: true`) and
 * `agents/openai.yaml` (`policy.allow_implicit_invocation: false`) inside the
 * realpath skill directory without replacing symlinks.
 */
export function ensureSkillManualOnlyConfig(skillDir: string): EnsureSkillManualOnlyResult {
  let realSkillDir: string;
  try {
    realSkillDir = fs.realpathSync(skillDir);
  } catch {
    throw new SidecarError("not_found", "Skill directory does not exist.", 404);
  }
  const dirStat = fs.statSync(realSkillDir);
  if (!dirStat.isDirectory()) {
    throw new SidecarError("invalid_request", "Skill path is not a directory.", 400);
  }

  // 1. Update SKILL.md atomically (resolving any in-dir symlink rather than replacing it).
  const skillMdCandidate = path.join(realSkillDir, "SKILL.md");
  const skillMdLstat = lstatSyncOrNull(skillMdCandidate);
  if (skillMdLstat === null) {
    throw new SidecarError("skill_manifest_invalid", "Skill directory has no SKILL.md file.", 400);
  }
  let targetSkillMdPath = skillMdCandidate;
  let skillMdStat = skillMdLstat;
  if (skillMdLstat.isSymbolicLink()) {
    try {
      targetSkillMdPath = fs.realpathSync(skillMdCandidate);
    } catch {
      throw new SidecarError("skill_manifest_invalid", "SKILL.md symlink target is missing.", 400);
    }
    if (!isInsideDir(targetSkillMdPath, realSkillDir)) {
      throw new SidecarError(
        "forbidden_path",
        "SKILL.md symlink points outside the skill directory.",
        403,
      );
    }
    skillMdStat = fs.statSync(targetSkillMdPath);
  }
  if (!skillMdStat.isFile()) {
    throw new SidecarError("skill_manifest_invalid", "SKILL.md is not a regular file.", 400);
  }
  if (skillMdStat.size > MAX_SKILL_MD_BYTES) {
    throw new SidecarError("file_too_large", "SKILL.md exceeds maximum supported size.", 413);
  }

  const existingSkillMd = fs.readFileSync(targetSkillMdPath, "utf8");
  const nextSkillMd = updateSkillMdDisableModelInvocation(existingSkillMd);
  if (nextSkillMd.changed) {
    writeFileAtomicSync(targetSkillMdPath, nextSkillMd.content, skillMdStat.mode & 0o777);
  }

  // 2. Ensure agents/openai.yaml atomically inside realSkillDir.
  const agentsCandidate = path.join(realSkillDir, "agents");
  const agentsLstat = lstatSyncOrNull(agentsCandidate);
  let targetAgentsDir = agentsCandidate;
  if (agentsLstat === null) {
    fs.mkdirSync(agentsCandidate, { recursive: true });
  } else if (agentsLstat.isSymbolicLink()) {
    try {
      targetAgentsDir = fs.realpathSync(agentsCandidate);
    } catch {
      throw new SidecarError("invalid_request", "agents symlink target is missing.", 400);
    }
    if (!isInsideDir(targetAgentsDir, realSkillDir)) {
      throw new SidecarError(
        "forbidden_path",
        "agents symlink points outside the skill directory.",
        403,
      );
    }
    if (!fs.statSync(targetAgentsDir).isDirectory()) {
      throw new SidecarError("invalid_request", "agents path is not a directory.", 400);
    }
  } else if (!agentsLstat.isDirectory()) {
    throw new SidecarError("invalid_request", "agents path exists and is not a directory.", 400);
  }

  const yamlCandidate = path.join(targetAgentsDir, "openai.yaml");
  const yamlLstat = lstatSyncOrNull(yamlCandidate);
  let targetYamlPath = yamlCandidate;
  let existingYaml: string | null = null;
  let yamlMode: number | undefined;

  if (yamlLstat !== null) {
    let yamlStat = yamlLstat;
    if (yamlLstat.isSymbolicLink()) {
      try {
        targetYamlPath = fs.realpathSync(yamlCandidate);
      } catch {
        throw new SidecarError("invalid_request", "openai.yaml symlink target is missing.", 400);
      }
      if (!isInsideDir(targetYamlPath, realSkillDir)) {
        throw new SidecarError(
          "forbidden_path",
          "openai.yaml symlink points outside the skill directory.",
          403,
        );
      }
      yamlStat = fs.statSync(targetYamlPath);
    }
    if (!yamlStat.isFile()) {
      throw new SidecarError("invalid_request", "openai.yaml is not a regular file.", 400);
    }
    if (yamlStat.size > MAX_OPENAI_YAML_BYTES) {
      throw new SidecarError("file_too_large", "openai.yaml exceeds 64 KiB limit.", 413);
    }
    existingYaml = fs.readFileSync(targetYamlPath, "utf8");
    yamlMode = yamlStat.mode & 0o777;
  }

  const nextYaml = updateCodexOpenaiYaml(existingYaml);
  if (nextYaml.changed) {
    writeFileAtomicSync(targetYamlPath, nextYaml.content, yamlMode);
  }

  return {
    skillMdUpdated: nextSkillMd.changed,
    codexYamlUpdated: nextYaml.changed,
    realSkillDir,
  };
}
