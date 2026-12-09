import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { Logger } from "./logger.ts";
import type { SecretStore } from "./secrets.ts";

const LOCAL_API_TOKEN_SECRET_NAME = "local-api.token";
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{32,512}$/u;

export async function ensureLocalApiToken(
  secrets: SecretStore,
  logger?: Pick<Logger, "registerSecret">,
): Promise<string> {
  const existing = await secrets.read(LOCAL_API_TOKEN_SECRET_NAME);
  if (existing !== null && TOKEN_PATTERN.test(existing)) {
    logger?.registerSecret(existing);
    return existing;
  }
  const token = randomBytes(32).toString("hex");
  await secrets.set(LOCAL_API_TOKEN_SECRET_NAME, token);
  logger?.registerSecret(token);
  return token;
}

export function matchesBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!authorizationHeader || !expectedToken) return false;
  const match = /^Bearer[ \t]+([^\s]+)$/iu.exec(authorizationHeader.trim());
  const provided = match?.[1];
  if (!provided) return false;
  const actualDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}
