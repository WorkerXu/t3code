import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../util.ts";
import { SidecarError } from "../errors.ts";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export function writeFileAtomicSync(filePath: string, content: string, mode = 0o644): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = randomBytes(4).toString("hex");
  const tempPath = `${filePath}.${String(process.pid)}.${nonce}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

export function validateRulebookSlug(raw: string, label = "id"): string {
  const trimmed = raw.trim();
  if (!SLUG_RE.test(trimmed)) {
    throw new SidecarError(
      "invalid_pack_id",
      `"${label}" 必须是 1-64 位小写字母、数字或连字符（不能以连字符开头）。`,
      400,
    );
  }
  return trimmed;
}

export async function commitRulebookFiles(
  runGit: (args: readonly string[]) => Promise<string>,
  message: string,
  paths: string[],
): Promise<string | null> {
  const status = await runGit(["status", "--porcelain", "--", ...paths]);
  if (!status.trim()) return null;
  // Intent-to-add lets --only commit new files without consuming the user's staged edits.
  const untracked = await runGit([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ...paths,
  ]);
  const added = untracked.split("\0").filter(Boolean);
  if (added.length) await runGit(["add", "-N", "--", ...added]);
  try {
    await runGit(["commit", "--only", "-m", message, "--", ...paths]);
  } catch (error) {
    if (added.length) await runGit(["rm", "--cached", "--ignore-unmatch", "--", ...added]);
    throw error;
  }
  return (await runGit(["rev-parse", "HEAD"])).trim();
}

export function ensureMaintenanceConfig(
  repoDir: string,
  ignorePath: string,
  defaultIgnore: string,
) {
  const files: string[] = [];
  const ignore = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, "utf8") : defaultIgnore;
  if (!ignore.split(/\r?\n/u).includes("inbox/_handoffs/")) {
    writeFileAtomicSync(ignorePath, `${ignore.trimEnd()}\ninbox/_handoffs/\n`);
    files.push(ignorePath);
  }
  const configPath = path.join(repoDir, "t3.json");
  const exists = fs.existsSync(configPath);
  const config: unknown = exists ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
  if (!isRecord(config))
    throw new SidecarError("invalid_project_config", "规范仓 t3.json 必须是 JSON 对象。", 422);
  if (config.defaultThreadEnvMode !== "local") {
    writeFileAtomicSync(
      configPath,
      `${JSON.stringify({ ...config, defaultThreadEnvMode: "local" }, null, exists ? 2 : 0)}\n`,
    );
    files.push(configPath);
  }
  return files;
}
