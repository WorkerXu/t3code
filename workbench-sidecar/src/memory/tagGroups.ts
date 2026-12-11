import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";
import {
  HINDSIGHT_TAG_GROUP_RESOLVES,
  HINDSIGHT_TAGS_MATCHES,
  type HindsightTagGroup,
  type HindsightTagGroupResolve,
  type HindsightTagsMatch,
} from "./types.ts";

const MAX_TAG_GROUP_DEPTH = 16;

function isValidTagsMatch(value: unknown): value is HindsightTagsMatch {
  return typeof value === "string" && (HINDSIGHT_TAGS_MATCHES as readonly string[]).includes(value);
}

function isValidResolve(value: unknown): value is HindsightTagGroupResolve {
  return (
    typeof value === "string" && (HINDSIGHT_TAG_GROUP_RESOLVES as readonly string[]).includes(value)
  );
}

function validateTagGroupNode(value: unknown, path: string, depth: number): HindsightTagGroup {
  if (depth > MAX_TAG_GROUP_DEPTH) {
    throw new SidecarError(
      "invalid_request",
      `${path} 嵌套层数不能超过 ${String(MAX_TAG_GROUP_DEPTH)} 层。`,
      400,
    );
  }
  if (!isRecord(value)) {
    throw new SidecarError("invalid_request", `${path} 必须是对象。`, 400);
  }
  const keys = Object.keys(value);
  if (keys.length === 0) {
    throw new SidecarError("invalid_request", `${path} 不能为空对象。`, 400);
  }

  if ("and" in value) {
    if (keys.length !== 1) {
      throw new SidecarError("invalid_request", `${path} 使用 and 时不能混用其他字段。`, 400);
    }
    if (!Array.isArray(value.and) || value.and.length === 0) {
      throw new SidecarError("invalid_request", `${path}.and 必须是非空数组。`, 400);
    }
    return {
      and: value.and.map((child, idx) =>
        validateTagGroupNode(child, `${path}.and[${String(idx)}]`, depth + 1),
      ),
    };
  }

  if ("or" in value) {
    if (keys.length !== 1) {
      throw new SidecarError("invalid_request", `${path} 使用 or 时不能混用其他字段。`, 400);
    }
    if (!Array.isArray(value.or) || value.or.length === 0) {
      throw new SidecarError("invalid_request", `${path}.or 必须是非空数组。`, 400);
    }
    return {
      or: value.or.map((child, idx) =>
        validateTagGroupNode(child, `${path}.or[${String(idx)}]`, depth + 1),
      ),
    };
  }

  if ("not" in value) {
    if (keys.length !== 1) {
      throw new SidecarError("invalid_request", `${path} 使用 not 时不能混用其他字段。`, 400);
    }
    return {
      not: validateTagGroupNode(value.not, `${path}.not`, depth + 1),
    };
  }

  if ("tags" in value) {
    for (const key of keys) {
      if (key !== "tags" && key !== "match" && key !== "resolve") {
        throw new SidecarError("invalid_request", `${path} 包含不支持的字段：${key}`, 400);
      }
    }
    if (!Array.isArray(value.tags)) {
      throw new SidecarError("invalid_request", `${path}.tags 必须是字符串数组。`, 400);
    }
    const tags: string[] = [];
    const seen = new Set<string>();
    for (const item of value.tags) {
      if (typeof item !== "string") {
        throw new SidecarError("invalid_request", `${path}.tags 只能包含字符串。`, 400);
      }
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      tags.push(trimmed);
    }
    if (tags.length === 0) {
      throw new SidecarError("invalid_request", `${path}.tags 至少需要包含一个非空标签。`, 400);
    }
    let match: HindsightTagsMatch | undefined;
    if (value.match !== undefined) {
      if (!isValidTagsMatch(value.match)) {
        throw new SidecarError(
          "invalid_request",
          `${path}.match 不支持：${String(value.match)}`,
          400,
        );
      }
      match = value.match;
    }
    let resolve: HindsightTagGroupResolve | undefined;
    if (value.resolve !== undefined) {
      if (!isValidResolve(value.resolve)) {
        throw new SidecarError(
          "invalid_request",
          `${path}.resolve 必须是 "exact" 或 "fuzzy"。`,
          400,
        );
      }
      resolve = value.resolve;
    }
    return {
      tags,
      ...(match !== undefined ? { match } : {}),
      ...(resolve !== undefined ? { resolve } : {}),
    };
  }

  throw new SidecarError(
    "invalid_request",
    `${path} 必须是 { tags, match?, resolve? } 或 { and } / { or } / { not }。`,
    400,
  );
}

export function validateTagGroups(
  raw: unknown,
  fieldName = "tagGroups",
): readonly HindsightTagGroup[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new SidecarError("invalid_request", `${fieldName} 必须是标签组数组或 null。`, 400);
  }
  if (raw.length === 0) return null;
  return raw.map((item, idx) => validateTagGroupNode(item, `${fieldName}[${String(idx)}]`, 0));
}

export function parseTagGroupsLenient(raw: unknown): readonly HindsightTagGroup[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  try {
    return validateTagGroups(raw);
  } catch {
    return null;
  }
}

export function validateResponseSchema(
  raw: unknown,
  fieldName = "responseSchema",
): Readonly<Record<string, unknown>> | null {
  if (raw === null) return null;
  if (!isRecord(raw)) {
    throw new SidecarError("invalid_request", `${fieldName} 必须是 JSON Schema 对象或 null。`, 400);
  }
  return raw;
}
