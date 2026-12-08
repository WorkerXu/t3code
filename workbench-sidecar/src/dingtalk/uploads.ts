import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";

import { SidecarError } from "../errors.ts";

export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 3;
export const MAX_FILES_PER_SEND = 10;
export const DEFAULT_UPLOAD_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_PENDING_UPLOADS = 50;
const SWEEP_INTERVAL_MS = 60_000;
const MIME_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu;

export type DingTalkUploadKind = "image" | "file";

export interface StagedDingTalkUpload {
  readonly uploadId: string;
  readonly environmentId: string;
  readonly conversationId: string;
  readonly kind: DingTalkUploadKind;
  readonly filePath: string;
  readonly dirPath: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
}

export interface StagedDingTalkUploadPublic {
  readonly uploadId: string;
  readonly kind: DingTalkUploadKind;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

interface InternalUploadEntry {
  readonly record: StagedDingTalkUpload;
  inUse: boolean;
}

export function detectImageMagic(
  header: Buffer,
): { readonly mimeType: string; readonly ext: string } | null {
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: "png" };
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (header.length >= 6) {
    const sig = header.subarray(0, 6).toString("ascii");
    if (sig === "GIF87a" || sig === "GIF89a") {
      return { mimeType: "image/gif", ext: "gif" };
    }
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", ext: "webp" };
  }
  return null;
}

export function sanitizeUploadFileName(
  raw: string | null | undefined,
  fallback = "attachment.bin",
): string {
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const normalized = decoded.replace(/\\/gu, "/");
  const segments = normalized.split("/").filter((part) => part.length > 0);
  let base = segments.at(-1) ?? "";
  base = base.replace(/[\u0000-\u001f\u007f/\\]/gu, "").trim();
  base = base.replace(/\.{2,}/gu, ".");
  base = base.replace(/^\.+/u, "").trim();
  if (!base || base === "." || base === "..") {
    return fallback;
  }
  if (Buffer.byteLength(base, "utf8") > 220) {
    const ext = path.posix.extname(base);
    const safeExt = ext.length > 0 && ext.length <= 24 ? ext : "";
    const stem = safeExt ? base.slice(0, -safeExt.length) : base;
    const budget = Math.max(16, 220 - Buffer.byteLength(safeExt, "utf8"));
    let truncated = "";
    for (const ch of stem) {
      if (Buffer.byteLength(truncated + ch, "utf8") > budget) break;
      truncated += ch;
    }
    base = `${truncated.trim() || "attachment"}${safeExt}`;
  }
  return base || fallback;
}

function sanitizeDeclaredMime(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed.length > 128 || !MIME_TYPE_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function sniffFallbackFileMime(header: Buffer, fileName: string): string {
  const image = detectImageMagic(header);
  if (image) return image.mimeType;
  if (header.length >= 4 && header.subarray(0, 4).toString("ascii") === "%PDF") {
    return "application/pdf";
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".txt") || lower.endsWith(".log") || lower.endsWith(".md")) {
    return "text/plain";
  }
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".zip")) return "application/zip";
  return "application/octet-stream";
}

function toPublic(record: StagedDingTalkUpload): StagedDingTalkUploadPublic {
  return {
    uploadId: record.uploadId,
    kind: record.kind,
    name: record.name,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
  };
}

export class DingTalkUploadStore {
  readonly #entries = new Map<string, InternalUploadEntry>();
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maxPending: number;
  readonly #baseTempDir: string;
  readonly #sweepTimer: ReturnType<typeof setInterval>;
  #inflight = 0;
  #disposed = false;

  constructor(options?: {
    readonly now?: () => number;
    readonly ttlMs?: number;
    readonly maxPending?: number;
    readonly baseTempDir?: string;
    readonly sweepIntervalMs?: number;
  }) {
    this.#now = options?.now ?? Date.now;
    this.#ttlMs = options?.ttlMs ?? DEFAULT_UPLOAD_TTL_MS;
    this.#maxPending = options?.maxPending ?? DEFAULT_MAX_PENDING_UPLOADS;
    this.#baseTempDir = options?.baseTempDir ?? os.tmpdir();
    this.#sweepTimer = setInterval(() => {
      void this.sweepExpired();
    }, options?.sweepIntervalMs ?? SWEEP_INTERVAL_MS);
    this.#sweepTimer.unref?.();
  }

  size(): number {
    return this.#entries.size;
  }

  get(uploadId: string): StagedDingTalkUpload | null {
    const entry = this.#entries.get(uploadId);
    if (!entry) return null;
    if (this.#isExpired(entry.record)) return null;
    return entry.record;
  }

  async stageStream(input: {
    readonly request: IncomingMessage;
    readonly environmentId: string;
    readonly conversationId: string;
    readonly kind: DingTalkUploadKind;
    readonly rawFileName?: string | null;
    readonly declaredMime?: string | null;
  }): Promise<StagedDingTalkUploadPublic> {
    if (this.#disposed) {
      throw new SidecarError("service_unavailable", "钉钉服务正在关闭，请稍后重试。", 503);
    }
    const maxBytes = input.kind === "image" ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;
    const rawContentLength = input.request.headers["content-length"];
    if (typeof rawContentLength === "string" && /^\d+$/u.test(rawContentLength.trim())) {
      const declaredLength = Number(rawContentLength.trim());
      if (declaredLength === 0) {
        throw new SidecarError("empty_upload", "不能上传空文件。", 400);
      }
      if (declaredLength > maxBytes) {
        throw new SidecarError(
          "payload_too_large",
          input.kind === "image" ? "图片大小不能超过 10 MiB。" : "文件大小不能超过 50 MiB。",
          413,
        );
      }
    }

    await this.sweepExpired();
    if (this.#entries.size + this.#inflight >= this.#maxPending) {
      throw new SidecarError(
        "too_many_uploads",
        "待发送附件数量已达上限，请先发送或移除部分附件。",
        429,
      );
    }

    this.#inflight += 1;
    let dirPath: string | null = null;
    try {
      dirPath = await fs.mkdtemp(path.join(this.#baseTempDir, "t3-dt-upload-"));
      await fs.chmod(dirPath, 0o700);
      const partPath = path.join(dirPath, ".upload.part");
      const writeStream = createWriteStream(partPath, { flags: "wx", mode: 0o600 });

      let sizeBytes = 0;
      const headerChunks: Buffer[] = [];
      let headerBytes = 0;
      let streamError: Error | null = null;
      writeStream.once("error", (err) => {
        streamError = err;
      });

      try {
        for await (const rawChunk of input.request) {
          if (streamError) throw streamError;
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as string);
          if (chunk.byteLength === 0) continue;
          sizeBytes += chunk.byteLength;
          if (sizeBytes > maxBytes) {
            throw new SidecarError(
              "payload_too_large",
              input.kind === "image" ? "图片大小不能超过 10 MiB。" : "文件大小不能超过 50 MiB。",
              413,
            );
          }
          if (headerBytes < 16) {
            const take = chunk.subarray(0, Math.min(chunk.byteLength, 16 - headerBytes));
            headerChunks.push(Buffer.from(take));
            headerBytes += take.byteLength;
          }
          if (!writeStream.write(chunk)) {
            await new Promise<void>((resolve, reject) => {
              const cleanup = () => {
                writeStream.off("drain", onDrain);
                writeStream.off("error", onErr);
                writeStream.off("close", onClose);
              };
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onErr = (err: Error) => {
                cleanup();
                reject(err);
              };
              const onClose = () => {
                cleanup();
                reject(new Error("Upload write stream closed prematurely."));
              };
              writeStream.once("drain", onDrain);
              writeStream.once("error", onErr);
              writeStream.once("close", onClose);
            });
          }
        }
        if (streamError) throw streamError;
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            writeStream.off("error", onErr);
            writeStream.off("finish", onFinish);
          };
          const onErr = (err: Error) => {
            cleanup();
            reject(err);
          };
          const onFinish = () => {
            cleanup();
            resolve();
          };
          writeStream.once("error", onErr);
          writeStream.once("finish", onFinish);
          writeStream.end();
        });
      } catch (error) {
        writeStream.destroy();
        throw error;
      }

      if (this.#disposed) {
        throw new SidecarError("service_unavailable", "钉钉服务正在关闭，请稍后重试。", 503);
      }
      if (sizeBytes === 0) {
        throw new SidecarError("empty_upload", "不能上传空文件。", 400);
      }

      const header = Buffer.concat(headerChunks);
      const uploadId = randomUUID();
      let diskName: string;
      let displayName: string;
      let mimeType: string;

      if (input.kind === "image") {
        const detected = detectImageMagic(header);
        if (!detected) {
          throw new SidecarError("invalid_image", "仅支持 PNG、JPEG、GIF、WebP 格式图片。", 400);
        }
        diskName = `image-${uploadId}.${detected.ext}`;
        displayName = sanitizeUploadFileName(input.rawFileName, diskName);
        mimeType = detected.mimeType;
      } else {
        diskName = sanitizeUploadFileName(input.rawFileName, "attachment.bin");
        displayName = diskName;
        mimeType =
          sanitizeDeclaredMime(input.declaredMime) ?? sniffFallbackFileMime(header, diskName);
      }

      const filePath = path.join(dirPath, diskName);
      await fs.rename(partPath, filePath);

      const record: StagedDingTalkUpload = {
        uploadId,
        environmentId: input.environmentId,
        conversationId: input.conversationId,
        kind: input.kind,
        filePath,
        dirPath,
        name: displayName,
        mimeType,
        sizeBytes,
        createdAt: this.#now(),
      };
      this.#entries.set(uploadId, { record, inUse: false });
      dirPath = null;
      return toPublic(record);
    } finally {
      this.#inflight -= 1;
      if (dirPath !== null) {
        await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async claim(input: {
    readonly uploadIds: readonly string[];
    readonly environmentId: string;
    readonly conversationId: string;
    readonly kind: DingTalkUploadKind;
  }): Promise<StagedDingTalkUpload[]> {
    await this.sweepExpired();
    const claimed: InternalUploadEntry[] = [];
    const seen = new Set<string>();
    for (const uploadId of input.uploadIds) {
      if (!uploadId || seen.has(uploadId)) {
        throw new SidecarError("invalid_upload", "附件标识重复或无效。", 400);
      }
      seen.add(uploadId);
      const entry = this.#entries.get(uploadId);
      if (!entry || this.#isExpired(entry.record)) {
        throw new SidecarError("invalid_upload", "待发送附件不存在或已过期，请重新选择。", 400);
      }
      if (
        entry.record.environmentId !== input.environmentId ||
        entry.record.conversationId !== input.conversationId ||
        entry.record.kind !== input.kind
      ) {
        throw new SidecarError("invalid_upload", "附件与当前会话或类型不匹配。", 400);
      }
      if (entry.inUse) {
        throw new SidecarError("upload_in_use", "附件正在发送中，请勿重复提交。", 409);
      }
      claimed.push(entry);
    }
    for (const entry of claimed) {
      entry.inUse = true;
    }
    return claimed.map((entry) => entry.record);
  }

  release(uploadIds: readonly string[]): void {
    for (const uploadId of uploadIds) {
      const entry = this.#entries.get(uploadId);
      if (entry) entry.inUse = false;
    }
  }

  async consume(uploadIds: readonly string[]): Promise<void> {
    const dirs: string[] = [];
    for (const uploadId of uploadIds) {
      const entry = this.#entries.get(uploadId);
      if (!entry) continue;
      this.#entries.delete(uploadId);
      dirs.push(entry.record.dirPath);
    }
    await Promise.all(
      dirs.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
  }

  async remove(input: {
    readonly uploadId: string;
    readonly environmentId: string;
    readonly conversationId: string;
  }): Promise<boolean> {
    const entry = this.#entries.get(input.uploadId);
    if (!entry) return false;
    if (
      entry.record.environmentId !== input.environmentId ||
      entry.record.conversationId !== input.conversationId
    ) {
      return false;
    }
    if (entry.inUse) {
      throw new SidecarError("upload_in_use", "附件正在发送中，无法移除。", 409);
    }
    this.#entries.delete(input.uploadId);
    await fs.rm(entry.record.dirPath, { recursive: true, force: true }).catch(() => undefined);
    return true;
  }

  async sweepExpired(): Promise<number> {
    const expiredDirs: string[] = [];
    for (const [uploadId, entry] of this.#entries) {
      if (entry.inUse) continue;
      if (this.#isExpired(entry.record)) {
        this.#entries.delete(uploadId);
        expiredDirs.push(entry.record.dirPath);
      }
    }
    if (expiredDirs.length > 0) {
      await Promise.all(
        expiredDirs.map((dir) =>
          fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
        ),
      );
    }
    return expiredDirs.length;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    clearInterval(this.#sweepTimer);
    const dirs = [...this.#entries.values()].map((entry) => entry.record.dirPath);
    this.#entries.clear();
    await Promise.all(
      dirs.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
  }

  #isExpired(record: StagedDingTalkUpload): boolean {
    return this.#now() - record.createdAt >= this.#ttlMs;
  }
}
