export type ArchifyKind = "diagram" | "explainer";

export type ArchifyBlueprintPairing = "verified" | "weak";

export type ArchifyBlueprintStatus = "fresh" | "stale" | "missing";

export type ArchifyBlueprintFormat = "json" | "markdown";

export type ArchifyDiffKind = "branch" | "unstaged" | "commit" | "turn";

export interface ArchifySourceEvidenceRepository {
  readonly url: string;
  readonly revision: string;
  readonly shortRevision?: string;
  readonly label?: string;
  readonly href?: string;
}

export interface ArchifyHtmlDetection {
  readonly isArchify: boolean;
  readonly kind?: ArchifyKind;
  readonly title?: string;
  readonly diagramType?: string;
  readonly hasSourceEvidence?: boolean;
  readonly evidenceRepository?: ArchifySourceEvidenceRepository | null;
}

export interface ArchifyProbeItem {
  readonly path: string;
  readonly resolvedPath?: string;
  readonly isArchify: boolean;
  readonly kind?: ArchifyKind;
  readonly title?: string;
  readonly diagramType?: string;
  readonly hasBlueprint?: boolean;
  readonly blueprintPath?: string;
  readonly blueprintPairing?: ArchifyBlueprintPairing;
  readonly hasSourceEvidence?: boolean;
  readonly sizeBytes?: number;
  readonly mtimeMs?: number;
}

export interface ArchifyViewResponse {
  readonly html: string;
  readonly kind: ArchifyKind;
  readonly title: string;
  readonly diagramType: string;
  readonly hasSourceEvidence: boolean;
  readonly hasBlueprint: boolean;
  readonly blueprintPath: string | null;
  readonly blueprintPairing: ArchifyBlueprintPairing | null;
  readonly repoRoot: string | null;
  readonly repoMatched: boolean;
  readonly revisionDrift: boolean;
  readonly headSha: string | null;
  readonly evidenceRevision: string | null;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface ArchifyDiffFileEntry {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface ArchifyDiffModuleSummary {
  readonly module: string;
  readonly fileCount: number;
}

export interface ArchifyDiffContextResponse {
  readonly repoPath: string;
  readonly repoName: string;
  readonly kind: ArchifyDiffKind;
  readonly branchName: string | null;
  readonly headSha: string | null;
  readonly baseRef: string | null;
  readonly mergeBaseSha: string | null;
  readonly hasOriginRemote: boolean;
  readonly recommendedSkill: "archify-pr" | "archify-compare";
  readonly totalChangedFiles: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly truncated: boolean;
  readonly files: readonly ArchifyDiffFileEntry[];
  readonly moduleSummary: readonly ArchifyDiffModuleSummary[];
}

export interface LibraryEntryArchifyMeta {
  readonly isArchify: true;
  readonly kind: ArchifyKind;
  readonly hasBlueprint: boolean;
  readonly blueprintStatus?: ArchifyBlueprintStatus;
}

export interface LibraryArchifyBlueprintResponse {
  readonly path: string;
  readonly status: ArchifyBlueprintStatus;
  readonly format: ArchifyBlueprintFormat | null;
  readonly content: string | null;
  readonly sizeBytes: number;
  readonly mtimeMs: number | null;
}
