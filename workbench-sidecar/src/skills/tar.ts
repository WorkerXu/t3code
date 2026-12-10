import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { SidecarError } from "../errors.ts";

export interface TarLimits {
  readonly maxArchiveBytes: number;
  readonly maxExpandedBytes: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxPathDepth: number;
}

export const DEFAULT_TAR_LIMITS: TarLimits = {
  maxArchiveBytes: 96 * 1024 * 1024,
  maxExpandedBytes: 256 * 1024 * 1024,
  maxEntries: 16384,
  maxFileBytes: 16 * 1024 * 1024,
  maxPathDepth: 32,
};

export type TarEntryType = "file" | "directory" | "symlink";

export interface TarEntry {
  readonly path: string;
  readonly type: TarEntryType;
  readonly mode: number;
  readonly data: Buffer;
  readonly linkPath: string | null;
}

const BLOCK_SIZE = 512;

function fail(code: string, message: string): never {
  throw new SidecarError(code, message, 400);
}

function readRawString(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  const bytes = end === -1 ? slice : slice.subarray(0, end);
  return bytes.toString("utf8");
}

function readNumeric(block: Buffer, offset: number, length: number, label: string): number {
  const first = block[offset];
  if (first === undefined) fail("archive_invalid", `Tar header is missing ${label}.`);
  if ((first & 0x80) !== 0) {
    let value = BigInt(first & 0x7f);
    for (let index = offset + 1; index < offset + length; index += 1) {
      value = (value << 8n) | BigInt(block[index] ?? 0);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      fail("archive_invalid", `Tar ${label} does not fit in a safe integer.`);
    }
    return Number(value);
  }
  const text = readRawString(block, offset, length).trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/u.test(text)) {
    fail("archive_invalid", `Tar ${label} is not octal.`);
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isFinite(value)) {
    fail("archive_invalid", `Tar ${label} does not fit in a safe integer.`);
  }
  return value;
}

function headerChecksum(block: Buffer): { readonly signed: number; readonly unsigned: number } {
  let signed = 0;
  let unsigned = 0;
  for (let index = 0; index < BLOCK_SIZE; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0);
    signed += byte > 127 ? byte - 256 : byte;
    unsigned += byte;
  }
  return { signed, unsigned };
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) {
    if (byte !== 0) return false;
  }
  return true;
}

export function normalizeEntryPath(raw: string, limits: TarLimits): string {
  if (raw.includes("\0")) fail("archive_path_invalid", "Tar entry name contains a NUL byte.");
  if (raw.includes("\\")) fail("archive_path_invalid", "Tar entry name contains a backslash.");
  if (raw.startsWith("/")) fail("archive_path_invalid", "Tar entry name is absolute.");
  if (/^[A-Za-z]:/u.test(raw)) fail("archive_path_invalid", "Tar entry name has a drive letter.");
  const segments: string[] = [];
  for (const rawSegment of raw.split("/")) {
    if (rawSegment.length === 0 || rawSegment === ".") continue;
    if (rawSegment === "..") {
      fail("archive_path_invalid", "Tar entry name escapes the extraction root.");
    }
    if (rawSegment.length > 255) {
      fail("archive_path_invalid", "Tar entry name has an oversized path segment.");
    }
    segments.push(rawSegment);
  }
  if (segments.length === 0) fail("archive_path_invalid", "Tar entry name is empty.");
  if (segments.length > limits.maxPathDepth) {
    fail("archive_path_invalid", "Tar entry name is nested too deeply.");
  }
  return segments.join("/");
}

export function normalizeSymlinkTarget(_entryPath: string, linkPath: string): string {
  if (linkPath.length === 0) fail("archive_link_invalid", "Tar symlink has an empty target.");
  if (linkPath.includes("\0")) fail("archive_link_invalid", "Tar symlink target has a NUL byte.");
  if (linkPath.includes("\\")) fail("archive_link_invalid", "Tar symlink target has a backslash.");
  if (linkPath.startsWith("/") || /^[A-Za-z]:/u.test(linkPath)) {
    fail("archive_link_invalid", "Tar symlink points outside the extraction root.");
  }
  // The target is resolved component by component together with the rest of
  // the archive in `validateSymlinkChains`; joining it here would collapse
  // `a/..` before knowing whether `a` is itself a symlink.
  return linkPath;
}

/**
 * Follows every archive-defined symlink, hop by hop, through the virtual tree
 * the archive describes. A chain may not leave the root and may not loop, even
 * when each individual target looked harmless on its own.
 */
export function validateSymlinkChains(entries: readonly TarEntry[]): void {
  const links = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type === "symlink" && entry.linkPath !== null) {
      links.set(entry.path, entry.linkPath);
    }
  }
  if (links.size === 0) return;
  for (const entry of entries) {
    if (entry.type !== "symlink" || entry.linkPath === null) continue;
    if (entry.linkPath.startsWith("/") || /^[A-Za-z]:/u.test(entry.linkPath)) {
      fail("archive_link_invalid", "Tar symlink points outside the extraction root.");
    }
    const parent = entry.path.split("/").slice(0, -1);
    resolveVirtualPath([...parent, ...entry.linkPath.split("/")], links);
  }
}

function resolveVirtualPath(
  rawComponents: readonly string[],
  links: ReadonlyMap<string, string>,
): void {
  const components = [...rawComponents];
  const stack: string[] = [];
  let hops = 0;
  const seen = new Set<string>();
  while (components.length > 0) {
    const head = components.shift() ?? "";
    if (head.length === 0 || head === ".") continue;
    if (head === "..") {
      // `..` always acts on the already-expanded stack, never on the raw
      // archive path, so it cannot hop over a symlink undetected.
      if (stack.length === 0) {
        fail("archive_link_invalid", "Tar symlink points outside the extraction root.");
      }
      stack.pop();
      continue;
    }
    if (head.includes("\0") || head.includes("\\")) {
      fail("archive_link_invalid", "Tar symlink target is not a usable path.");
    }
    stack.push(head);
    const linkTarget = links.get(stack.join("/"));
    if (linkTarget === undefined) continue;
    hops += 1;
    if (hops > 40) {
      fail("archive_link_invalid", "Tar symlink chain loops.");
    }
    const state = `${stack.join("/")}\0${components.join("/")}`;
    if (seen.has(state)) {
      fail("archive_link_invalid", "Tar symlink chain loops.");
    }
    seen.add(state);
    stack.pop();
    const target = linkTarget.split("/").filter((part) => part.length > 0);
    if (linkTarget.startsWith("/") || /^[A-Za-z]:/u.test(linkTarget) || target.length === 0) {
      fail("archive_link_invalid", "Tar symlink points outside the extraction root.");
    }
    components.unshift(...target);
  }
  if (stack.length === 0) {
    fail("archive_link_invalid", "Tar symlink points at the extraction root.");
  }
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    if (data[offset] === 0) break;
    let cursor = offset;
    while (cursor < data.length && data[cursor] !== 0x20) cursor += 1;
    if (cursor >= data.length) fail("archive_invalid", "PAX record has no length separator.");
    const lengthText = data.subarray(offset, cursor).toString("ascii");
    if (!/^\d{1,10}$/u.test(lengthText)) fail("archive_invalid", "PAX record length is invalid.");
    const recordLength = Number(lengthText);
    if (recordLength < 4) fail("archive_invalid", "PAX record length is too small.");
    const end = offset + recordLength;
    if (end > data.length) fail("archive_invalid", "PAX record runs past its payload.");
    if (data[end - 1] !== 0x0a) fail("archive_invalid", "PAX record does not end with a newline.");
    const body = data.subarray(cursor + 1, end - 1);
    const equals = body.indexOf(0x3d);
    if (equals <= 0) fail("archive_invalid", "PAX record has no key.");
    records[body.subarray(0, equals).toString("utf8")] = body.subarray(equals + 1).toString("utf8");
    offset = end;
  }
  return records;
}

export function parseTarGz(archive: Buffer, limits: TarLimits = DEFAULT_TAR_LIMITS): TarEntry[] {
  if (archive.byteLength > limits.maxArchiveBytes) {
    fail("archive_too_large", "Downloaded archive is larger than the allowed limit.");
  }
  let expanded: Buffer;
  try {
    expanded = gunzipSync(archive, {
      maxOutputLength: limits.maxExpandedBytes,
    });
  } catch (error) {
    if (error instanceof SidecarError) throw error;
    if (
      error instanceof RangeError ||
      (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE"
    ) {
      fail("archive_too_large", "Expanded archive is larger than the allowed limit.");
    }
    fail("archive_invalid", "Downloaded archive is not valid gzip.");
  }

  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Record<string, string> = {};
  const globalPax: Record<string, string> = {};
  let expandedBytes = 0;

  while (offset + BLOCK_SIZE <= expanded.byteLength) {
    const block = expanded.subarray(offset, offset + BLOCK_SIZE);
    if (isZeroBlock(block)) break;

    const expected = readNumeric(block, 148, 8, "checksum");
    const actual = headerChecksum(block);
    if (expected !== actual.unsigned && expected !== actual.signed) {
      fail("archive_invalid", "Tar header checksum does not match.");
    }

    const size = readNumeric(block, 124, 12, "size");
    if (!Number.isSafeInteger(size) || size < 0)
      fail("archive_invalid", "Tar entry size is invalid.");
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > expanded.byteLength)
      fail("archive_invalid", "Tar entry runs past the archive end.");
    const data = expanded.subarray(dataStart, dataEnd);
    const typeFlag = block[156] === 0 ? "0" : String.fromCharCode(block[156] ?? 0x30);
    offset = dataStart + paddedSize;

    if (typeFlag === "x" || typeFlag === "g") {
      const records = parsePaxRecords(data);
      if (typeFlag === "x") {
        pax = records;
      } else {
        Object.assign(globalPax, records);
      }
      continue;
    }
    if (typeFlag === "L") {
      longName = data.toString("utf8").replace(/\0+$/u, "");
      continue;
    }
    if (typeFlag === "K") {
      longLink = data.toString("utf8").replace(/\0+$/u, "");
      continue;
    }
    if (typeFlag === "1") {
      fail("archive_hardlink_refused", "Hard links are not allowed in skill archives.");
    }
    if (typeFlag === "3" || typeFlag === "4") {
      fail("archive_device_refused", "Device nodes are not allowed in skill archives.");
    }
    if (typeFlag === "6" || typeFlag === "S") {
      fail("archive_special_refused", "Special files are not allowed in skill archives.");
    }

    // Global PAX records apply to every entry; per-entry PAX overrides them.
    const effectivePax = { ...globalPax, ...pax };
    const effectiveLongName = longName;
    const effectiveLongLink = longLink;
    const headerName = readRawString(block, 0, 100);
    const prefix = readRawString(block, 345, 155);
    const baseName =
      effectivePax.path ??
      effectiveLongName ??
      (prefix.length > 0 ? `${prefix}/${headerName}` : headerName);
    longName = null;
    longLink = null;
    pax = {};
    if (baseName.length === 0) {
      // The GNU `././@LongLink` shim has no payload of its own.
      continue;
    }

    const entryPath = normalizeEntryPath(baseName, limits);
    if (seen.has(entryPath)) fail("archive_invalid", "Tar archive contains a duplicate entry.");
    seen.add(entryPath);
    if (entries.length >= limits.maxEntries) {
      fail("archive_too_many_entries", "Skill archive has too many files.");
    }

    const mode = readNumeric(block, 100, 8, "mode");
    if (typeFlag === "5") {
      entries.push({
        path: entryPath,
        type: "directory",
        mode,
        data: Buffer.alloc(0),
        linkPath: null,
      });
      continue;
    }
    if (typeFlag === "2") {
      const headerLink = readRawString(block, 157, 100);
      const linkPath = normalizeSymlinkTarget(
        entryPath,
        effectivePax.linkpath ?? effectiveLongLink ?? headerLink,
      );
      entries.push({ path: entryPath, type: "symlink", mode, data: Buffer.alloc(0), linkPath });
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "7") {
      fail("archive_invalid", `Unsupported tar entry type ${JSON.stringify(typeFlag)}.`);
    }
    if (size > limits.maxFileBytes) {
      fail("archive_file_too_large", "A skill file is larger than the allowed limit.");
    }
    expandedBytes += size;
    if (expandedBytes > limits.maxExpandedBytes) {
      fail("archive_too_large", "Expanded archive is larger than the allowed limit.");
    }
    entries.push({ path: entryPath, type: "file", mode, data: Buffer.from(data), linkPath: null });
  }

  if (entries.length === 0) fail("archive_invalid", "Skill archive is empty.");
  validateSymlinkChains(entries);
  return entries;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export async function writeTarEntries(
  entries: readonly TarEntry[],
  destination: string,
): Promise<void> {
  validateSymlinkChains(entries);
  const root = path.resolve(destination);
  await fs.mkdir(root, { recursive: true });
  const symlinks = new Set<string>();
  const files = new Set<string>();

  for (const entry of entries) {
    const target = path.resolve(root, entry.path);
    if (!isInsideRoot(root, target))
      fail("archive_path_invalid", "Tar entry escapes the staging root.");
    const segments = entry.path.split("/");
    let ancestor = "";
    for (const segment of segments.slice(0, -1)) {
      ancestor = ancestor.length === 0 ? segment : `${ancestor}/${segment}`;
      if (symlinks.has(ancestor) || files.has(ancestor)) {
        fail("archive_path_invalid", "Tar entry is nested under a symlink or file.");
      }
    }

    if (entry.type === "directory") {
      await fs.mkdir(target, { recursive: true, mode: 0o755 });
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    if (entry.type === "symlink") {
      if (entry.linkPath === null) fail("archive_link_invalid", "Tar symlink has no target.");
      await fs.symlink(entry.linkPath, target);
      symlinks.add(entry.path);
      continue;
    }
    const executable = (entry.mode & 0o111) !== 0;
    await fs.writeFile(target, entry.data, { mode: executable ? 0o755 : 0o644, flag: "wx" });
    files.add(entry.path);
  }
}

export async function extractTarGz(
  archive: Buffer,
  destination: string,
  limits: TarLimits = DEFAULT_TAR_LIMITS,
): Promise<TarEntry[]> {
  const entries = parseTarGz(archive, limits);
  await writeTarEntries(entries, destination);
  return entries;
}

/** Rewrites entries under `prefix/` to be relative to it. */
export function selectSubtree(entries: readonly TarEntry[], prefix: string): TarEntry[] {
  const trimmed = prefix.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
  if (trimmed.length === 0) {
    // The repository root is itself the skill (a single-skill repository).
    const selected = entries.map((entry) => ({ ...entry }));
    if (!selected.some((entry) => entry.path === "SKILL.md" && entry.type === "file")) {
      fail("archive_skill_missing", "The archive does not contain a root SKILL.md.");
    }
    validateSymlinkChains(selected);
    return selected;
  }
  const normalizedPrefix = normalizeEntryPath(prefix, {
    ...DEFAULT_TAR_LIMITS,
    maxPathDepth: 64,
  });
  const selected: TarEntry[] = [];
  for (const entry of entries) {
    if (entry.path === normalizedPrefix) continue;
    if (!entry.path.startsWith(`${normalizedPrefix}/`)) continue;
    const path = entry.path.slice(normalizedPrefix.length + 1);
    const linkPath = entry.linkPath === null ? null : normalizeSymlinkTarget(path, entry.linkPath);
    selected.push({ ...entry, path, linkPath });
  }
  if (selected.length === 0) {
    fail("archive_skill_missing", "The archive does not contain the requested skill folder.");
  }
  validateSymlinkChains(selected);
  return selected;
}

/**
 * GitHub's tarball wraps everything in `<repo>-<sha>/`. Stripping that one
 * segment lets callers address skills by their repository-relative path.
 */
export function stripCommonRoot(entries: readonly TarEntry[]): TarEntry[] {
  if (entries.length === 0) return [];
  const first = entries[0];
  if (first === undefined) return [];
  const root = first.path.split("/")[0] ?? "";
  if (root.length === 0) return [...entries];
  // A single-file archive has no wrapper directory to remove.
  if (!entries.some((entry) => entry.path.startsWith(`${root}/`))) return [...entries];
  for (const entry of entries) {
    if (entry.path !== root && !entry.path.startsWith(`${root}/`)) return [...entries];
  }
  const stripped = entries
    .filter((entry) => entry.path !== root)
    .map((entry) => ({ ...entry, path: entry.path.slice(root.length + 1) }));
  return stripped.length === 0 ? [...entries] : stripped;
}
