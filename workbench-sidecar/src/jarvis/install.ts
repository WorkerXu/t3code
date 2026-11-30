import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import { jarvisBinaryPath } from "./cli.ts";

const APP_CODE = "jarvis-cli";
const PLATFORM_CODE = "linux-arm64";
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(["jarvis.eshetang.com"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface JarvisReleaseArtifact {
  readonly version: string;
  readonly platform: string;
  readonly downloadUrl: string;
  readonly sha256: string;
  readonly size: number;
}

export function isJarvisDownloadUrl(url: URL): boolean {
  if (url.username || url.password || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(host)) return true;
  if (url.protocol !== "https:") return false;
  return ALLOWED_HOSTS.has(host) || host.endsWith(".eshetang.com");
}

export async function fetchJarvisRelease(options: {
  readonly version: string;
  readonly releaseApiUrl: string;
  readonly downloadBaseUrl: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<JarvisReleaseArtifact> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiUrl = new URL(options.releaseApiUrl);
  if (!isJarvisDownloadUrl(apiUrl)) {
    throw new SidecarError("invalid_setting", "Jarvis 发布接口地址不被允许。", 400);
  }
  const response = await fetchImpl(apiUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appCode: APP_CODE }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new SidecarError(
      "release_fetch_failed",
      `查询 Jarvis 发布列表失败（HTTP ${response.status}）。`,
      502,
    );
  }
  const body: unknown = await response.json().catch(() => null);
  const releases = isRecord(body) && Array.isArray(body.releases) ? body.releases : [];
  const matched = releases.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) &&
      entry.version === options.version &&
      (entry.platform === PLATFORM_CODE ||
        entry.platformCode === PLATFORM_CODE ||
        entry.arch === PLATFORM_CODE),
  );
  if (!matched) {
    throw new SidecarError(
      "release_not_found",
      `未找到 Jarvis ${options.version}（${PLATFORM_CODE}）的发布包。`,
      404,
    );
  }
  const sha256 =
    typeof matched.sha256 === "string"
      ? matched.sha256.trim().toLowerCase()
      : typeof matched.checksum === "string"
        ? matched.checksum.trim().toLowerCase()
        : "";
  if (!/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new SidecarError("release_invalid", "Jarvis 发布包缺少合法的 SHA-256 校验值。", 502);
  }
  const size = numeric(matched.size ?? matched.fileSize);
  if (size === null || size <= 0 || size > MAX_DOWNLOAD_BYTES) {
    throw new SidecarError("release_invalid", "Jarvis 发布包大小超出允许范围。", 502);
  }
  const directUrl =
    typeof matched.downloadUrl === "string" && matched.downloadUrl.trim()
      ? matched.downloadUrl.trim()
      : `${options.downloadBaseUrl.replace(/\/+$/u, "")}/${encodeURIComponent(options.version)}/${encodeURIComponent(PLATFORM_CODE)}`;
  const parsedUrl = new URL(directUrl, options.downloadBaseUrl);
  if (!isJarvisDownloadUrl(parsedUrl)) {
    throw new SidecarError("redirect_rejected", "Jarvis 下载地址不在允许域内。", 400);
  }
  return {
    version: options.version,
    platform: PLATFORM_CODE,
    downloadUrl: parsedUrl.toString(),
    sha256,
    size,
  };
}

export async function installJarvisRelease(options: {
  readonly dataDir: string;
  readonly release: JarvisReleaseArtifact;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly onProgress?: (received: number) => void;
}): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const binDir = path.join(options.dataDir, "bin");
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  await chmod(binDir, 0o700).catch(() => undefined);
  await pruneTemporaryArtifacts(binDir);

  const destination = jarvisBinaryPath(options.dataDir);
  const existing = await lstat(destination).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new SidecarError("install_failed", "目标路径是符号链接，拒绝写入。", 500);
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) controller.abort();

  const tempPath = path.join(binDir, `.jarvis-${randomUUID()}.download`);
  try {
    const response = await fetchArtifact(options.release.downloadUrl, fetchImpl, controller.signal);
    if (!response.ok || !response.body) {
      throw new SidecarError(
        "download_failed",
        `下载 Jarvis CLI 失败（HTTP ${response.status}）。`,
        502,
      );
    }
    const handle = await open(tempPath, "wx", 0o700);
    const hash = createHash("sha256");
    let received = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const bytes = chunk.value;
        received += bytes.byteLength;
        if (received > options.release.size || received > MAX_DOWNLOAD_BYTES) {
          throw new SidecarError("size_mismatch", "Jarvis 下载体积超过声明大小。", 502);
        }
        hash.update(bytes);
        await handle.write(bytes);
        options.onProgress?.(received);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    if (received !== options.release.size) {
      throw new SidecarError("size_mismatch", "Jarvis 下载体积与发布清单不一致。", 502);
    }
    const digest = hash.digest("hex");
    if (digest !== options.release.sha256) {
      throw new SidecarError("checksum_mismatch", "Jarvis 二进制 SHA-256 校验失败。", 502);
    }
    await chmod(tempPath, 0o700);
    await rename(tempPath, destination);
    await syncDirectory(binDir);
    return destination;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r").catch(() => undefined);
  try {
    await handle?.sync();
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function pruneTemporaryArtifacts(directory: string): Promise<void> {
  for (const name of await readdir(directory).catch(() => [])) {
    if (name.startsWith(".jarvis-") && name.endsWith(".download")) {
      await rm(path.join(directory, name), { force: true }).catch(() => undefined);
    }
  }
}

function numeric(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^[0-9]+$/u.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

async function fetchArtifact(value: string, fetchImpl: typeof fetch, signal: AbortSignal) {
  let url = new URL(value);
  const allowHttp = url.protocol === "http:";
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (!isJarvisDownloadUrl(url) || (!allowHttp && url.protocol !== "https:")) break;
    const response = await fetchImpl(url, { redirect: "manual", signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || !URL.canParse(location, url.toString())) break;
    url = new URL(location, url);
  }
  throw new SidecarError("redirect_rejected", "Jarvis 下载地址返回了不安全的重定向。", 502);
}
