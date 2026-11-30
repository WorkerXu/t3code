import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { SidecarError } from "../../errors.ts";
import type { Logger } from "../../shared/logger.ts";
import type { DingTalkDwsStatus, DingTalkSettingsView } from "../types.ts";

const execFileAsync = promisify(execFile);
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MIN_BINARY_BYTES = 1 * 1024 * 1024;
const TAR = "/bin/tar";

interface InstallJob {
  running: boolean;
  error: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
}

async function executable(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    await access(file, 0o1);
    return true;
  } catch {
    return false;
  }
}

async function versionOf(file: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(file, ["--version"], {
      timeout: 4_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    const match = /v(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/u.exec(stdout);
    return match?.[1] ? `v${match[1]}` : null;
  } catch {
    return null;
  }
}

function expand(template: string, version: string): string {
  return template.replaceAll("{version}", version);
}

function checksumFor(text: string, asset: string): string | null {
  for (const line of text.split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/iu.exec(line.trim());
    if (match?.[1] && match[2]?.trim() === asset) return match[1].toLowerCase();
  }
  return null;
}

export class DingTalkDwsInstaller {
  readonly #dataDir: string;
  readonly #logger: Logger;
  readonly #getSettings: () => Promise<DingTalkSettingsView>;
  readonly #fetch: typeof fetch;
  #job: InstallJob = {
    running: false,
    error: null,
    downloadedBytes: 0,
    totalBytes: null,
  };
  #versionCache = new Map<string, string | null>();

  constructor(options: {
    readonly dataDir: string;
    readonly logger: Logger;
    readonly getSettings: () => Promise<DingTalkSettingsView>;
    readonly fetchImpl?: typeof fetch;
  }) {
    this.#dataDir = options.dataDir;
    this.#logger = options.logger;
    this.#getSettings = options.getSettings;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  managedBinary(version: string): string {
    return path.join(this.#dataDir, "dws", version, "dws");
  }

  async status(): Promise<DingTalkDwsStatus> {
    const settings = await this.#getSettings();
    if (settings.dwsExecutable) {
      const usable = await executable(settings.dwsExecutable);
      let version: string | null = null;
      if (usable) {
        if (this.#versionCache.has(settings.dwsExecutable)) {
          version = this.#versionCache.get(settings.dwsExecutable) ?? null;
        } else {
          version = await versionOf(settings.dwsExecutable);
          this.#versionCache.set(settings.dwsExecutable, version);
        }
      }
      return {
        installed: usable,
        managed: false,
        version,
        expectedVersion: settings.dwsVersion,
        executable: settings.dwsExecutable,
        installing: this.#job.running,
        installError: this.#job.error,
        downloadedBytes: this.#job.downloadedBytes,
        totalBytes: this.#job.totalBytes,
      };
    }
    const binary = this.managedBinary(settings.dwsVersion);
    const usable = await executable(binary);
    return {
      installed: usable,
      managed: true,
      version: usable ? settings.dwsVersion : null,
      expectedVersion: settings.dwsVersion,
      executable: usable ? binary : null,
      installing: this.#job.running,
      installError: this.#job.error,
      downloadedBytes: this.#job.downloadedBytes,
      totalBytes: this.#job.totalBytes,
    };
  }

  async resolveExecutable(): Promise<string | null> {
    const settings = await this.#getSettings();
    if (settings.dwsExecutable) {
      return (await executable(settings.dwsExecutable)) ? settings.dwsExecutable : null;
    }
    const binary = this.managedBinary(settings.dwsVersion);
    return (await executable(binary)) ? binary : null;
  }

  async start(version?: string): Promise<{ started: boolean; version: string }> {
    const settings = await this.#getSettings();
    if (settings.dwsExecutable) {
      throw new SidecarError(
        "dws_external_selected",
        "An external dws executable is selected in settings.",
        400,
      );
    }
    if (this.#job.running) return { started: false, version: settings.dwsVersion };
    const target = version?.trim() || settings.dwsVersion;
    if (!/^v?\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][A-Za-z0-9.-]{1,40})?$/u.test(target)) {
      throw new SidecarError("invalid_params", "The dws version is invalid.", 400);
    }
    this.#job = { running: true, error: null, downloadedBytes: 0, totalBytes: null };
    void this.#run(target, settings).catch((error: unknown) => {
      this.#job.running = false;
      this.#job.error =
        error instanceof SidecarError
          ? error.code
          : typeof error === "object" && error !== null && "code" in error
            ? String(error.code)
            : "install_failed";
      void this.#logger.error("dingtalk_dws_install_failed", {
        version: target,
        error: this.#job.error,
      });
    });
    return { started: true, version: target };
  }

  async #run(version: string, settings: DingTalkSettingsView): Promise<void> {
    const asset = "dws-linux-arm64.tar.gz";
    const sourceUrl = expand(settings.dwsDownloadUrl, version);
    const sha =
      version === settings.dwsVersion && settings.dwsSha256
        ? settings.dwsSha256
        : await this.#fetchChecksum(settings, version, asset);
    await mkdir(path.join(this.#dataDir, "dws"), { recursive: true, mode: 0o700 });
    const work = await mkdtemp(path.join(this.#dataDir, "dws", ".install-"));
    try {
      await chmod(work, 0o700);
      const archive = path.join(work, asset);
      await this.#download(sourceUrl, archive);
      const digest = createHash("sha256")
        .update(await readFile(archive))
        .digest("hex");
      if (digest !== sha) {
        throw new SidecarError("dws_hash_mismatch", "The dws download hash does not match.", 502);
      }
      const extracted = path.join(work, "extract");
      await mkdir(extracted, { mode: 0o700 });
      try {
        await execFileAsync(TAR, ["-xzf", archive, "-C", extracted, "./dws"], {
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        });
      } catch {
        throw new SidecarError(
          "dws_extract_failed",
          "The dws archive could not be extracted.",
          502,
        );
      }
      const binary = path.join(extracted, "dws");
      const info = await stat(binary);
      if (!info.isFile() || info.size < MIN_BINARY_BYTES) {
        throw new SidecarError("dws_extract_failed", "The dws archive did not contain dws.", 502);
      }
      await chmod(binary, 0o755);
      const directory = path.join(this.#dataDir, "dws", version);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const target = path.join(directory, "dws");
      await rename(binary, target);
      await chmod(target, 0o755);
      await writeFile(
        path.join(directory, "install.json"),
        `${JSON.stringify({
          version,
          sha256: sha,
          sourceUrl,
          installedAt: new Date().toISOString(),
        })}\n`,
        { mode: 0o600 },
      );
      this.#versionCache.set(target, version.startsWith("v") ? version : `v${version}`);
      this.#job.running = false;
      this.#job.error = null;
      await this.#logger.info("dingtalk_dws_installed", {
        version,
        bytes: info.size,
        sha256: sha.slice(0, 12),
      });
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async #fetchChecksum(
    settings: DingTalkSettingsView,
    version: string,
    asset: string,
  ): Promise<string> {
    const url = new URL(expand(settings.dwsChecksumsUrl, version));
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) {
      throw new SidecarError("dws_checksum_failed", "The checksums URL is not HTTPS.", 400);
    }
    let response: Response;
    try {
      response = await this.#fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new SidecarError("dws_checksum_failed", "The checksums could not be downloaded.", 502);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError("dws_checksum_failed", "The checksums were not available.", 502);
    }
    const body = (await response.text()).slice(0, 256 * 1024);
    const sha = checksumFor(body, asset);
    if (!sha) {
      throw new SidecarError(
        "dws_checksum_failed",
        "The official checksums do not cover this asset.",
        502,
      );
    }
    return sha;
  }

  async #download(urlText: string, target: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(urlText);
    } catch {
      throw new SidecarError("dws_download_failed", "The dws download URL is invalid.", 400);
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) {
      throw new SidecarError("dws_download_failed", "The dws download URL is not HTTPS.", 400);
    }
    let response: Response;
    try {
      response = await this.#fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new SidecarError("dws_download_failed", "The dws download failed.", 502);
    }
    const finalUrl = new URL(response.url || urlText);
    if (
      finalUrl.protocol !== "https:" &&
      !(finalUrl.protocol === "http:" && finalUrl.hostname === "127.0.0.1")
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError("dws_download_failed", "The dws download redirected unsafely.", 502);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError(
        "dws_download_failed",
        `The dws download returned HTTP ${response.status}.`,
        502,
      );
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new SidecarError("dws_download_too_large", "The dws download is too large.", 502);
    }
    this.#job.totalBytes = Number.isFinite(declared) && declared > 0 ? declared : null;
    if (!response.body) {
      throw new SidecarError("dws_download_failed", "The dws download was empty.", 502);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_DOWNLOAD_BYTES) {
          throw new SidecarError("dws_download_too_large", "The dws download is too large.", 502);
        }
        chunks.push(value);
        this.#job.downloadedBytes = total;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    await writeFile(target, Buffer.concat(chunks), { mode: 0o600 });
  }
}
