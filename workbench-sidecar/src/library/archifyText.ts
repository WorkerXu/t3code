import {
  detectArchifyHtmlContent,
  extractArchifySemanticDigest,
} from "../archify/detect.ts";
import type {
  ArchifyBlueprintFormat,
  ArchifyBlueprintStatus,
  ArchifyKind,
} from "../archify/types.ts";
import type { LibraryStorage } from "./storage.ts";

export interface LoadedIndexableLibraryText {
  readonly relPath: string;
  readonly absPath: string;
  readonly name: string;
  readonly ext: string;
  readonly mediaType: "text";
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly text: string;
  readonly isArchify: boolean;
  readonly archifyKind?: ArchifyKind;
  readonly blueprintStatus?: ArchifyBlueprintStatus;
  readonly blueprintFormat?: ArchifyBlueprintFormat | null;
  readonly blueprintAbsPath?: string | null;
  readonly blueprintContent?: string | null;
}

/**
 * Unified text reader shared across Hindsight KB indexing, search line-number lookup,
 * and `@library` mention expansion.
 *
 * - Normal text files: identical to `storage.readFileText(relPath)`.
 * - Archify HTML files: returns a concise Markdown semantic digest (preferring a fresh paired
 *   blueprint when available, or HTML semantic extraction otherwise) instead of raw ~920 KB HTML.
 */
export async function readLibraryIndexableText(
  storage: LibraryStorage,
  relPath: string,
): Promise<LoadedIndexableLibraryText> {
  const loaded = await storage.readFileText(relPath);
  if (loaded.ext !== ".html" && loaded.ext !== ".htm") {
    return {
      ...loaded,
      isArchify: false,
    };
  }

  const detection = detectArchifyHtmlContent(loaded.text);
  if (!detection.isArchify || !detection.kind) {
    return {
      ...loaded,
      isArchify: false,
    };
  }

  const blueprint = await storage.readArchifyBlueprint(loaded.relPath);
  let blueprintJson: unknown;
  let blueprintMarkdown: string | null = null;

  if (blueprint.status === "fresh" && blueprint.content !== null) {
    if (blueprint.format === "json") {
      try {
        blueprintJson = JSON.parse(blueprint.content);
      } catch {
        blueprintJson = undefined;
      }
    } else if (blueprint.format === "markdown") {
      blueprintMarkdown = blueprint.content;
    }
  }

  const digest = extractArchifySemanticDigest({
    html: loaded.text,
    ...(blueprintJson !== undefined ? { blueprintJson } : {}),
    ...(blueprintMarkdown !== null ? { blueprintMarkdown } : {}),
    fallbackTitle: detection.title ?? loaded.name,
  });

  return {
    ...loaded,
    text: digest,
    isArchify: true,
    archifyKind: detection.kind,
    blueprintStatus: blueprint.status,
    blueprintFormat: blueprint.format,
    blueprintAbsPath: blueprint.absPath,
    blueprintContent: blueprint.content,
  };
}
