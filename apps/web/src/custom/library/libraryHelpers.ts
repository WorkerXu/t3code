import { type RefObject, useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";

const SUPPORTED_TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".rst",
  ".adoc",
  ".json",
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
  ".env",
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
  ".dockerfile",
  ".makefile",
]);

const SUPPORTED_EXTENSIONLESS_NAMES = new Set([
  "readme",
  "license",
  "changelog",
  "makefile",
  "dockerfile",
  "gemfile",
  "rakefile",
  "procfile",
]);

const BLOCKED_BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".heic",
  ".heif",
  ".avif",
  ".tif",
  ".tiff",
  ".pdf",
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
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".m4a",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".sqlite",
  ".db",
]);

export const LIBRARY_UPLOAD_ACCEPT =
  ".md,.markdown,.mdx,.txt,.json,.jsonl,.yaml,.yml,.toml,.xml,.csv,.tsv,.html,.htm,.css,.js,.jsx,.ts,.tsx,.py,.go,.rs,.java,.kt,.c,.h,.cpp,.hpp,.sh,.sql,.proto,.graphql,.log,.ini,.conf,.vue,.svelte";

export function isSupportedLibraryFileDescriptor(file: {
  readonly name: string;
  readonly mimeType?: string | null | undefined;
}): boolean {
  const name = file.name.trim();
  const lowerName = name.toLowerCase();
  const dotIndex = lowerName.lastIndexOf(".");
  const ext = dotIndex > 0 ? lowerName.slice(dotIndex) : "";
  const mime = (file.mimeType ?? "").trim().toLowerCase();

  if (ext && BLOCKED_BINARY_EXTENSIONS.has(ext)) {
    return false;
  }
  if (
    mime.startsWith("image/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/") ||
    mime === "application/pdf" ||
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    mime === "application/gzip"
  ) {
    return false;
  }
  if (ext && SUPPORTED_TEXT_EXTENSIONS.has(ext)) {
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
    mime === "application/x-yaml"
  ) {
    return true;
  }
  return false;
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
