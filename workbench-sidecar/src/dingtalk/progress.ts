const CJK = /[\u3400-\u9fff]/u;

function redactSecrets(value: string): string {
  return value
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "$1 ***")
    .replace(
      /(--?[A-Za-z0-9_-]*(?:token|key|secret|password)[A-Za-z0-9_-]*\s*(?:[=:]\s*)?)(?:"[^"]*"|'[^']*'|\S+)/giu,
      "$1***",
    )
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*)(?:"[^"]*"|'[^']*'|\S+)/gu,
      "$1***",
    )
    .replace(
      /\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{8,}\b/gu,
      "***",
    )
    .replace(
      /(?:\/(?:home|Users|root|opt|srv|tmp|var|run)\/[^\s"'`<>]+|[A-Za-z]:\\Users\\[^\s"'`<>]+)/gu,
      "[路径]",
    );
}

export function sanitizeProgressText(value: string, limit = 140): string {
  const compact = redactSecrets(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

export function dingtalkStatusText(value: string): string | null {
  const text = sanitizeProgressText(value, 60);
  return text && CJK.test(text) ? text : null;
}
