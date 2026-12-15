import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import { SidecarError } from "../errors.ts";
import type { LibraryStorage } from "../library/storage.ts";
import { readJsonBody, readString, sendJson } from "../util.ts";
import { injectArchifyBridge, validateBridgeToken } from "./bridge.ts";
import {
  MAX_ARCHIFY_HTML_BYTES,
  detectArchifyHtmlContent,
  inspectArchifyHtmlFile,
  pairWorkspaceBlueprint,
} from "./detect.ts";
import { collectArchifyDiffContext } from "./diffContext.ts";
import { inspectWorkspaceGitRepo, type ArchifyGitExecutor } from "./gitInfo.ts";
import type {
  ArchifyDiffKind,
  ArchifyProbeItem,
  ArchifyViewResponse,
} from "./types.ts";
import {
  ArchifyWorkspaceRootsResolver,
  resolveWorkspacePath,
} from "./workspaceRoots.ts";

const MAX_PROBE_PATHS = 20;
const VALID_DIFF_KINDS: ReadonlySet<ArchifyDiffKind> = new Set([
  "branch",
  "unstaged",
  "commit",
  "turn",
]);

export interface ArchifyRouteDeps {
  readonly workspaceRoots: ArchifyWorkspaceRootsResolver;
  readonly libraryStorage?: LibraryStorage;
  readonly execGit?: ArchifyGitExecutor;
  readonly viewGitTimeoutMs?: number;
  readonly diffGitTimeoutMs?: number;
}

export interface ArchifyRouteHelpers {
  readonly requireSessionScope: (
    scope: "orchestration:read" | "orchestration:operate",
  ) => Promise<string | null>;
  readonly requireLocalEnv: (environmentId: string) => Promise<void>;
  readonly requireJsonContentType: (request: IncomingMessage) => void;
}

function requireBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 2_048,
): string {
  const value = readString(source, key);
  if (value === null || value.trim().length === 0 || value.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" is required.`, 400);
  }
  return value.trim();
}

function optionalBodyString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  maxLength = 2_048,
): string | undefined {
  const raw = source[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.length > maxLength) {
    throw new SidecarError("invalid_request", `"${key}" must be a valid string.`, 400);
  }
  return raw;
}

export async function handleArchifyRoute(
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  deps: ArchifyRouteDeps,
  helpers: ArchifyRouteHelpers,
): Promise<void> {
  if (action === "probe") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for archify probe.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    const threadId = requireBodyString(body, "threadId", 256);

    if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > MAX_PROBE_PATHS) {
      throw new SidecarError(
        "invalid_request",
        `"paths" must be an array of 1 to ${String(MAX_PROBE_PATHS)} file paths.`,
        400,
      );
    }
    const rawPaths: string[] = [];
    for (const entry of body.paths) {
      if (typeof entry !== "string" || entry.trim().length === 0 || entry.length > 4_096) {
        throw new SidecarError("invalid_request", '"paths" items must be non-empty strings.', 400);
      }
      rawPaths.push(entry);
    }

    const workspace = await deps.workspaceRoots.resolveForThread(threadId);
    const items: ArchifyProbeItem[] = [];

    for (const reqPath of rawPaths) {
      let target;
      try {
        target = await resolveWorkspacePath(workspace, reqPath, { expect: "file" });
      } catch {
        // Fail closed without leaking existence of files outside allowed roots or behind symlinks.
        items.push({ path: reqPath, isArchify: false });
        continue;
      }

      let inspected;
      try {
        inspected = await inspectArchifyHtmlFile(target.realPath, {
          sizeBytes: target.stat.size,
          mtimeMs: target.stat.mtimeMs,
        });
      } catch {
        items.push({ path: reqPath, isArchify: false });
        continue;
      }

      if (!inspected.detection.isArchify || !inspected.detection.kind) {
        items.push({ path: reqPath, isArchify: false });
        continue;
      }

      const paired = await pairWorkspaceBlueprint({
        htmlRealPath: target.realPath,
        kind: inspected.detection.kind,
        workspace,
      });

      const diagramType =
        inspected.detection.diagramType && inspected.detection.diagramType !== "unknown"
          ? inspected.detection.diagramType
          : (paired.diagramType ?? "unknown");

      items.push({
        path: reqPath,
        resolvedPath: target.realPath,
        isArchify: true,
        kind: inspected.detection.kind,
        title: inspected.detection.title ?? "",
        diagramType,
        hasBlueprint: paired.hasBlueprint,
        ...(paired.blueprintPath ? { blueprintPath: paired.blueprintPath } : {}),
        ...(paired.blueprintPairing ? { blueprintPairing: paired.blueprintPairing } : {}),
        hasSourceEvidence: inspected.detection.hasSourceEvidence === true,
        sizeBytes: inspected.sizeBytes,
        mtimeMs: inspected.mtimeMs,
      });
    }

    sendJson(response, 200, { items });
    return;
  }

  if (action === "view") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for archify view.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));

    const source = requireBodyString(body, "source", 32);
    if (source !== "workspace" && source !== "library") {
      throw new SidecarError("invalid_request", '"source" must be "workspace" or "library".', 400);
    }
    const rawPath = requireBodyString(body, "path", 4_096);
    const bridgeToken = validateBridgeToken(requireBodyString(body, "bridgeToken", 64));
    if (body.embed !== undefined && typeof body.embed !== "boolean") {
      throw new SidecarError("invalid_request", '"embed" must be a boolean.', 400);
    }
    const embed = body.embed === true;

    if (source === "workspace") {
      const threadId = requireBodyString(body, "threadId", 256);
      const workspace = await deps.workspaceRoots.resolveForThread(threadId);
      const target = await resolveWorkspacePath(workspace, rawPath, { expect: "file" });

      if (target.stat.size > MAX_ARCHIFY_HTML_BYTES) {
        throw new SidecarError("payload_too_large", "Archify HTML 文件超过 15 MB 上限。", 413);
      }
      const htmlBuffer = await fs.readFile(target.realPath);
      const rawHtml = htmlBuffer.toString("utf8");
      const detection = detectArchifyHtmlContent(rawHtml);
      if (!detection.isArchify || !detection.kind) {
        throw new SidecarError("not_archify_html", "目标文件不是有效的 Archify HTML 产物。", 400);
      }

      const [paired, gitInfo] = await Promise.all([
        pairWorkspaceBlueprint({
          htmlRealPath: target.realPath,
          htmlBuffer,
          kind: detection.kind,
          workspace,
        }),
        inspectWorkspaceGitRepo(path.dirname(target.realPath), detection.evidenceRepository, {
            ...(deps.execGit ? { execGit: deps.execGit } : {}),
            ...(deps.viewGitTimeoutMs !== undefined ? { timeoutMs: deps.viewGitTimeoutMs } : {}),
          },
        ),
      ]);

      const title = detection.title ?? "Archify";
      const diagramType =
        detection.diagramType && detection.diagramType !== "unknown"
          ? detection.diagramType
          : (paired.diagramType ?? "unknown");
      const bridgedHtml = injectArchifyBridge({
        html: rawHtml,
        bridgeToken,
        kind: detection.kind,
        title,
        hasSourceEvidence: detection.hasSourceEvidence === true,
        repositoryLabel:
          detection.evidenceRepository?.label ?? detection.evidenceRepository?.url ?? null,
        embed,
      });

      const payload: ArchifyViewResponse = {
        html: bridgedHtml,
        kind: detection.kind,
        title,
        diagramType,
        hasSourceEvidence: detection.hasSourceEvidence === true,
        hasBlueprint: paired.hasBlueprint,
        blueprintPath: paired.blueprintPath,
        blueprintPairing: paired.blueprintPairing,
        repoRoot: gitInfo.repoRoot,
        repoMatched: gitInfo.repoMatched,
        revisionDrift: gitInfo.revisionDrift,
        headSha: gitInfo.headSha,
        evidenceRevision: gitInfo.evidenceRevision,
        sizeBytes: target.stat.size,
        mtimeMs: target.stat.mtimeMs,
      };
      sendJson(response, 200, payload);
      return;
    }

    // source === "library"
    if (!deps.libraryStorage) {
      throw new SidecarError("service_unavailable", "Library module is not configured.", 503);
    }
    const info = await deps.libraryStorage.resolveExistingFile(rawPath);
    if (info.sizeBytes > MAX_ARCHIFY_HTML_BYTES) {
      throw new SidecarError("payload_too_large", "Archify HTML 文件超过 15 MB 上限。", 413);
    }
    const rawHtml = await fs.readFile(info.absPath, "utf8");
    const detection = detectArchifyHtmlContent(rawHtml);
    if (!detection.isArchify || !detection.kind) {
      throw new SidecarError("not_archify_html", "目标资料文件不是有效的 Archify HTML 产物。", 400);
    }

    const bpStat = await deps.libraryStorage.getArchifyBlueprintStat(info.relPath);
    const hasBlueprint = bpStat.status !== "missing";
    let diagramType = detection.diagramType ?? "unknown";
    if (diagramType === "unknown" && bpStat.status === "fresh" && bpStat.format === "json") {
      const bp = await deps.libraryStorage.readArchifyBlueprint(info.relPath).catch(() => null);
      if (bp?.content) {
        try {
          const parsed = JSON.parse(bp.content) as { diagram_type?: unknown };
          if (typeof parsed.diagram_type === "string" && parsed.diagram_type.trim()) {
            diagramType = parsed.diagram_type.trim().toLowerCase();
          }
        } catch {
          // Ignore malformed blueprint metadata.
        }
      }
    }

    const title = detection.title ?? info.name;
    const bridgedHtml = injectArchifyBridge({
      html: rawHtml,
      bridgeToken,
      kind: detection.kind,
      title,
      hasSourceEvidence: detection.hasSourceEvidence === true,
      repositoryLabel:
        detection.evidenceRepository?.label ?? detection.evidenceRepository?.url ?? null,
      embed,
    });

    const payload: ArchifyViewResponse = {
      html: bridgedHtml,
      kind: detection.kind,
      title,
      diagramType,
      hasSourceEvidence: detection.hasSourceEvidence === true,
      hasBlueprint,
      blueprintPath: bpStat.absPath,
      blueprintPairing: bpStat.pairing,
      repoRoot: null,
      repoMatched: false,
      revisionDrift: false,
      headSha: null,
      evidenceRevision: detection.evidenceRepository?.revision ?? null,
      sizeBytes: info.sizeBytes,
      mtimeMs: info.mtimeMs,
    };
    sendJson(response, 200, payload);
    return;
  }

  if (action === "diff-context") {
    if (request.method !== "POST") {
      throw new SidecarError("method_not_allowed", "Use POST for archify diff-context.", 405);
    }
    await helpers.requireSessionScope("orchestration:read");
    helpers.requireJsonContentType(request);
    const body = await readJsonBody(request);
    await helpers.requireLocalEnv(requireBodyString(body, "environmentId", 512));
    const threadId = requireBodyString(body, "threadId", 256);
    const repoPath = requireBodyString(body, "repoPath", 4_096);
    const rawKind = requireBodyString(body, "kind", 32);
    if (!VALID_DIFF_KINDS.has(rawKind as ArchifyDiffKind)) {
      throw new SidecarError(
        "invalid_request",
        '"kind" must be one of branch, unstaged, commit, turn.',
        400,
      );
    }
    const kind = rawKind as ArchifyDiffKind;
    const baseRef = optionalBodyString(body, "baseRef", 256);
    const commitSha = optionalBodyString(body, "commitSha", 64);

    const workspace = await deps.workspaceRoots.resolveForThread(threadId);
    const targetRepo = await resolveWorkspacePath(workspace, repoPath, { expect: "directory" });

    const diffContext = await collectArchifyDiffContext({
      repoPath: targetRepo.realPath,
      kind,
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(commitSha !== undefined ? { commitSha } : {}),
      ...(deps.execGit ? { execGit: deps.execGit } : {}),
      ...(deps.diffGitTimeoutMs !== undefined ? { timeoutMs: deps.diffGitTimeoutMs } : {}),
    });

    sendJson(response, 200, diffContext);
    return;
  }

  throw new SidecarError("not_found", "Unknown archify route.", 404);
}
