import { randomBytes } from "node:crypto";

import { matchesBearerToken } from "../shared/localApiToken.ts";
import type { Logger } from "../shared/logger.ts";
import { maskSecret } from "../shared/sanitize.ts";
import type { SecretStatus, SecretStore } from "../shared/secrets.ts";

const CLIP_TOKEN_SECRET_NAME = "library-clip-token";
const CLIP_TOKEN_PREFIX = "t3clip_";
const CLIP_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{16,512}$/u;

export interface LibraryClipTokenStoreOptions {
  readonly secrets: SecretStore;
  readonly logger?: Pick<Logger, "registerSecret">;
}

export class LibraryClipTokenStore {
  readonly #secrets: SecretStore;
  readonly #logger: Pick<Logger, "registerSecret"> | undefined;
  #loaded = false;
  #cachedToken: string | null = null;

  constructor(options: LibraryClipTokenStoreOptions) {
    this.#secrets = options.secrets;
    this.#logger = options.logger;
  }

  async readToken(): Promise<string | null> {
    if (!this.#loaded) {
      const stored = await this.#secrets.read(CLIP_TOKEN_SECRET_NAME).catch(() => null);
      this.#cachedToken = stored !== null && CLIP_TOKEN_PATTERN.test(stored) ? stored : null;
      this.#loaded = true;
    }
    if (this.#cachedToken !== null) {
      this.#logger?.registerSecret(this.#cachedToken);
    }
    return this.#cachedToken;
  }

  async getStatus(): Promise<SecretStatus> {
    const token = await this.readToken();
    return {
      configured: token !== null,
      masked: maskSecret(token),
    };
  }

  async rotate(): Promise<SecretStatus> {
    const token = `${CLIP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const status = await this.#secrets.set(CLIP_TOKEN_SECRET_NAME, token);
    this.#cachedToken = token;
    this.#loaded = true;
    this.#logger?.registerSecret(token);
    return status;
  }

  async clear(): Promise<SecretStatus> {
    const status = await this.#secrets.clear(CLIP_TOKEN_SECRET_NAME);
    this.#cachedToken = null;
    this.#loaded = true;
    return status;
  }

  async verifyBearerHeader(header: string | undefined): Promise<boolean> {
    if (!header) return false;
    const token = await this.readToken();
    if (!token) return false;
    return matchesBearerToken(header, token);
  }
}
