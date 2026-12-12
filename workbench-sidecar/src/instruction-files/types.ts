export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;

export type InstructionFileName = (typeof INSTRUCTION_FILE_NAMES)[number];

export type InstructionFilesScope = "directory" | "global";

export type InstructionFileKind = "missing" | "file" | "symlink" | "broken_symlink" | "other";

export interface InstructionFileEntry {
  readonly name: InstructionFileName;
  readonly path: string;
  readonly exists: boolean;
  readonly kind: InstructionFileKind;
  readonly symlinkTarget: string | null;
  readonly resolvedPath: string | null;
  readonly symlinksToAgents: boolean;
  readonly includesAgentsDirective: boolean;
  readonly content: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number | null;
  readonly targetMtimeMs: number | null;
  readonly tooLarge: boolean;
  readonly error: string | null;
}

export interface InstructionFilesInspectResponse {
  readonly scope: InstructionFilesScope;
  readonly dir: string | null;
  readonly resolvedDir: string | null;
  readonly files: readonly InstructionFileEntry[];
}

export interface InstructionFilesTarget {
  readonly scope: InstructionFilesScope;
  readonly dir?: string;
}

export interface InstructionFilesWriteInput extends InstructionFilesTarget {
  readonly file: InstructionFileName;
  readonly content: string;
  readonly expectedMtimeMs?: number | null;
  readonly force?: boolean;
}

export interface InstructionFilesSymlinkInput extends InstructionFilesTarget {
  readonly file: InstructionFileName;
  readonly overwrite?: boolean;
  readonly expectedMtimeMs?: number | null;
}

export interface InstructionFilesUnlinkInput extends InstructionFilesTarget {
  readonly file: InstructionFileName;
  readonly copyContent?: boolean;
}

export interface InstructionScannedFile {
  readonly relativeDir: string;
  readonly dir: string;
  readonly name: InstructionFileName;
  readonly path: string;
  readonly kind: "file" | "symlink";
  readonly symlinkTarget: string | null;
  readonly symlinksToAgents: boolean;
  readonly includesAgentsDirective: boolean;
  readonly content: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number | null;
}

export interface InstructionFilesScanResponse {
  readonly dir: string;
  readonly dirExists: boolean;
  readonly files: readonly InstructionScannedFile[];
}

export interface InstructionMarkdownCandidate {
  readonly insertText: string;
  readonly name: string;
  readonly relativeDir: string;
  readonly path: string;
  readonly isInstructionFile: boolean;
}

export interface InstructionMarkdownListResponse {
  readonly scope: InstructionFilesScope;
  readonly dir: string | null;
  readonly files: readonly InstructionMarkdownCandidate[];
}

export interface InstructionFileTranslateInput {
  readonly content: string;
  readonly signal?: AbortSignal;
}

export interface InstructionFileTranslateResponse {
  readonly translated: string;
  readonly cached: boolean;
  readonly alreadyChinese: boolean;
}
