import { type RefObject, useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { LibraryMediaType } from "../workbench/api";

const SUPPORTED_TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".rst",
  ".adoc",
  ".json",
  ".jsonc",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".scala",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".sql",
  ".graphql",
  ".gql",
  ".proto",
  ".tf",
  ".hcl",
  ".ini",
  ".conf",
  ".cfg",
  ".log",
  ".tex",
  ".org",
  ".vue",
  ".svelte",
  ".astro",
  ".lua",
  ".r",
  ".dart",
  ".ex",
  ".exs",
  ".erl",
  ".hs",
  ".ml",
  ".clj",
  ".zig",
  ".nim",
]);

const SUPPORTED_DOCUMENT_EXTENSIONS = new Set([
  ".pdf",
  ".docx",
  ".pptx",
  ".xlsx",
  ".doc",
  ".ppt",
  ".xls",
  ".odt",
  ".epub",
]);

const SUPPORTED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

const SUPPORTED_AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"]);

const SUPPORTED_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv"]);

const SUPPORTED_EXTENSIONLESS_NAMES = new Set(["dockerfile", "makefile"]);

const BLOCKED_BINARY_EXTENSIONS = new Set([
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".dmg",
  ".pkg",
  ".deb",
  ".rpm",
  ".wasm",
  ".bin",
  ".sqlite",
  ".db",
]);

export const LIBRARY_UPLOAD_ACCEPT = [
  ".md,.markdown,.mdx,.txt,.rst,.json,.jsonc,.jsonl,.yaml,.yml,.toml,.xml,.csv,.tsv,.html,.htm,.css,.scss,.less,.js,.mjs,.cjs,.jsx,.ts,.tsx,.py,.go,.rs,.java,.kt,.c,.h,.cpp,.hpp,.cs,.rb,.php,.swift,.sh,.sql,.proto,.graphql,.log,.ini,.conf,.vue,.svelte",
  ".pdf,.docx,.pptx,.xlsx,.doc,.ppt,.xls,.odt,.epub",
  ".png,.jpg,.jpeg,.webp,.gif",
  ".mp3,.wav,.m4a,.ogg,.flac,.aac",
  ".mp4,.mov,.webm,.mkv",
].join(",");

export function isSupportedLibraryFileDescriptor(file: {
  readonly name: string;
  readonly mimeType?: string | null | undefined;
}): boolean {
  const name = file.name.trim();
  const lowerName = name.toLowerCase();
  if (!lowerName || lowerName.startsWith(".")) return false;
  const dotIndex = lowerName.lastIndexOf(".");
  const ext = dotIndex > 0 ? lowerName.slice(dotIndex) : "";
  const mime = (file.mimeType ?? "").trim().toLowerCase();

  if (ext && BLOCKED_BINARY_EXTENSIONS.has(ext)) {
    return false;
  }
  if (
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    mime === "application/gzip"
  ) {
    return false;
  }
  if (
    ext &&
    (SUPPORTED_TEXT_EXTENSIONS.has(ext) ||
      SUPPORTED_DOCUMENT_EXTENSIONS.has(ext) ||
      SUPPORTED_IMAGE_EXTENSIONS.has(ext) ||
      SUPPORTED_AUDIO_EXTENSIONS.has(ext) ||
      SUPPORTED_VIDEO_EXTENSIONS.has(ext))
  ) {
    return true;
  }
  if (!ext && SUPPORTED_EXTENSIONLESS_NAMES.has(lowerName)) {
    return true;
  }
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/x-yaml" ||
    mime === "application/pdf" ||
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/webp" ||
    mime === "image/gif" ||
    mime === "audio/mpeg" ||
    mime === "audio/wav" ||
    mime === "audio/mp4" ||
    mime === "audio/ogg" ||
    mime === "audio/flac" ||
    mime === "audio/aac" ||
    mime === "video/mp4" ||
    mime === "video/quicktime" ||
    mime === "video/webm" ||
    mime === "video/x-matroska"
  ) {
    return true;
  }
  return false;
}

export function inferLibraryMediaType(file: {
  readonly name?: string | null | undefined;
  readonly extension?: string | null | undefined;
  readonly mimeType?: string | null | undefined;
  readonly mediaType?: LibraryMediaType | null | undefined;
}): LibraryMediaType {
  if (
    file.mediaType === "text" ||
    file.mediaType === "document" ||
    file.mediaType === "image" ||
    file.mediaType === "audio" ||
    file.mediaType === "video"
  ) {
    return file.mediaType;
  }
  const candidate = (file.extension || file.name || "").trim().toLowerCase();
  const dot = candidate.lastIndexOf(".");
  const ext = dot >= 0 ? candidate.slice(dot) : candidate;
  if (SUPPORTED_DOCUMENT_EXTENSIONS.has(ext)) return "document";
  if (SUPPORTED_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (SUPPORTED_AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (SUPPORTED_VIDEO_EXTENSIONS.has(ext)) return "video";
  const mime = (file.mimeType ?? "").trim().toLowerCase();
  if (
    mime === "application/pdf" ||
    mime.includes("wordprocessingml") ||
    mime.includes("presentationml") ||
    mime.includes("spreadsheetml")
  ) {
    return "document";
  }
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "text";
}

export function libraryMediaTypeLabel(mediaType: LibraryMediaType): string {
  switch (mediaType) {
    case "document":
      return "文档";
    case "image":
      return "图片";
    case "audio":
      return "音频";
    case "video":
      return "视频";
    case "text":
      return "文本";
  }
}

export function isPdfLibraryFile(file: {
  readonly name?: string | null | undefined;
  readonly extension?: string | null | undefined;
  readonly mimeType?: string | null | undefined;
}): boolean {
  const mime = (file.mimeType ?? "").trim().toLowerCase();
  if (mime === "application/pdf") return true;
  const ext = (file.extension ?? "").trim().toLowerCase();
  if (ext === ".pdf") return true;
  return (file.name ?? "").trim().toLowerCase().endsWith(".pdf");
}

function formatLibraryTimeMs(ms: number): string {
  const safeSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatLibraryTimeRange(
  startMs: number | null | undefined,
  endMs: number | null | undefined,
): string | null {
  if (typeof startMs === "number" && Number.isFinite(startMs) && startMs >= 0) {
    if (typeof endMs === "number" && Number.isFinite(endMs) && endMs >= startMs) {
      return `${formatLibraryTimeMs(startMs)}–${formatLibraryTimeMs(endMs)}`;
    }
    return formatLibraryTimeMs(startMs);
  }
  if (typeof endMs === "number" && Number.isFinite(endMs) && endMs >= 0) {
    return `00:00–${formatLibraryTimeMs(endMs)}`;
  }
  return null;
}

export function isLibrarySelfAttachmentName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower.startsWith("library-") && lower.endsWith(".md");
}

export function isSupportedLibraryUploadFile(file: File): boolean {
  return isSupportedLibraryFileDescriptor({ name: file.name, mimeType: file.type });
}

export function formatLibraryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatLibraryTimestamp(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) return "-";
  const date = new Date(ts);
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function normalizeLibraryFolderPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^\/+|\/+$/gu, "");
}

export function useLibraryDialogEscape(open: boolean, onEscape: () => void) {
  const handleEscape = useStableCallback(onEscape);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape on window so portaled library dialogs close regardless of focus location
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      handleEscape();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleEscape, open]);
}

export function useFocusLibraryDialogInput(
  open: boolean,
  dialogRef: RefObject<HTMLDivElement | null>,
  inputRef: RefObject<HTMLElement | null>,
  triggerKey = "open",
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves keyboard focus cleanly into the portaled dialog primary input on open
  useEffect(() => {
    if (!open || !triggerKey) return;
    const focusTarget = (force: boolean) => {
      const target = inputRef.current ?? dialogRef.current;
      if (!target) return;
      if (!force && dialogRef.current?.contains(document.activeElement)) return;
      if (document.activeElement === target) return;
      target.focus({ preventScroll: true });
    };
    focusTarget(true);
    const rafId = window.requestAnimationFrame(() => {
      focusTarget(false);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [dialogRef, inputRef, open, triggerKey]);
}
