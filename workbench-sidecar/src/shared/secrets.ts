import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import { maskSecret } from "./sanitize.ts";

export interface SecretStatus {
  readonly configured: boolean;
  readonly masked: string | null;
}

const NAME_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/u;
const MAX_SECRET_BYTES = 8 * 1024;
const MAX_JSON_SECRET_BYTES = 64 * 1024;

export class SecretStore {
  readonly #directory: string;

  constructor(dataDir: string) {
    this.#directory = path.join(dataDir, "secrets");
  }

  async read(name: string): Promise<string | null> {
    const file = this.#path(name);
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if (isMissing(error)) return null;
      throw new SidecarError("secret_read_failed", "Could not read the saved secret.", 500);
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SECRET_BYTES) {
      throw new SidecarError("secret_read_failed", "The saved secret is not a regular file.", 500);
    }
    let handle;
    try {
      await chmod(file, 0o600);
      handle = await open(file, "r");
      const value = (await handle.readFile("utf8")).trim();
      if (!value || value.length > MAX_SECRET_BYTES || /\s/u.test(value)) return null;
      return value;
    } catch {
      throw new SidecarError("secret_read_failed", "Could not read the saved secret.", 500);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async status(name: string): Promise<SecretStatus> {
    const value = await this.read(name).catch(() => null);
    return { configured: value !== null, masked: maskSecret(value) };
  }

  async set(name: string, value: string): Promise<SecretStatus> {
    const file = this.#path(name);
    if (Buffer.byteLength(value) > MAX_SECRET_BYTES || /\s/u.test(value)) {
      throw new SidecarError("invalid_secret", "The secret has an invalid format.", 400);
    }
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await chmod(this.#directory, 0o700).catch(() => undefined);
    const temporary = path.join(this.#directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${value}\n`, { mode: 0o600, flag: "wx" });
      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
      await chmod(file, 0o600);
      await this.#syncDirectory();
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    return { configured: true, masked: maskSecret(value) };
  }

  async clear(name: string): Promise<SecretStatus> {
    const file = this.#path(name);
    try {
      await rm(file, { force: true });
      await this.#syncDirectory();
    } catch {
      throw new SidecarError("secret_write_failed", "Could not remove the saved secret.", 500);
    }
    return { configured: false, masked: null };
  }

  async readJson<T>(name: string): Promise<T | null> {
    const file = this.#path(name);
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if (isMissing(error)) return null;
      throw new SidecarError("secret_read_failed", "Could not read the saved secret.", 500);
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_JSON_SECRET_BYTES) {
      throw new SidecarError("secret_read_failed", "The saved secret is not a regular file.", 500);
    }
    let handle;
    try {
      await chmod(file, 0o600);
      handle = await open(file, "r");
      const raw = await handle.readFile("utf8");
      if (Buffer.byteLength(raw) > MAX_JSON_SECRET_BYTES) {
        throw new SidecarError(
          "secret_read_failed",
          "The saved secret exceeds the size limit.",
          500,
        );
      }
      return JSON.parse(raw) as T;
    } catch (error) {
      if (error instanceof SidecarError) throw error;
      throw new SidecarError("secret_read_failed", "Could not read the saved secret.", 500);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async writeJson(name: string, data: unknown): Promise<void> {
    const file = this.#path(name);
    const serialized = `${JSON.stringify(data)}\n`;
    if (Buffer.byteLength(serialized) > MAX_JSON_SECRET_BYTES) {
      throw new SidecarError("invalid_secret", "The secret payload exceeds the size limit.", 400);
    }
    try {
      const existing = await lstat(file);
      if (!existing.isFile() || existing.isSymbolicLink()) {
        throw new SidecarError(
          "secret_write_failed",
          "The target secret path is not a regular file.",
          500,
        );
      }
    } catch (error) {
      if (!isMissing(error)) {
        if (error instanceof SidecarError) throw error;
        throw new SidecarError("secret_write_failed", "Could not write the secret.", 500);
      }
    }
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await chmod(this.#directory, 0o700).catch(() => undefined);
    const temporary = path.join(this.#directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, serialized, { mode: 0o600, flag: "wx" });
      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
      await chmod(file, 0o600);
      await this.#syncDirectory();
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  #path(name: string): string {
    if (!NAME_PATTERN.test(name)) {
      throw new SidecarError("invalid_secret_name", "The secret name is invalid.", 400);
    }
    return path.join(this.#directory, `${name}.secret`);
  }

  async #syncDirectory(): Promise<void> {
    const handle = await open(this.#directory, "r").catch(() => undefined);
    try {
      await handle?.sync();
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
