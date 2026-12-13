export interface AgentDocFrontmatter {
  readonly title: string | null;
  readonly description: string | null;
  readonly triggers: readonly string[];
  readonly scope: string | null;
}

export interface AgentDocFileSummary {
  readonly path: string;
  readonly readOnly: boolean;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly title: string | null;
  readonly description: string | null;
  readonly triggers: readonly string[];
  readonly scope: string | null;
}

export interface AgentDocsOverviewResponse {
  readonly repoDir: string;
  readonly defaultRepoDir: string;
  readonly exists: boolean;
  readonly isWorktree: boolean;
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly dirtyCount: number;
  readonly remoteUrl: string | null;
  readonly files: readonly AgentDocFileSummary[];
}

export interface AgentDocFileDetail {
  readonly path: string;
  readonly content: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly readOnly: boolean;
  readonly frontmatter: AgentDocFrontmatter;
}

export interface AgentDocsCheckIssue {
  readonly file: string;
  readonly rule: string;
  readonly message: string;
}

export interface AgentDocsCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly indexUpdated: boolean;
  readonly errors: readonly AgentDocsCheckIssue[];
  readonly warnings: readonly AgentDocsCheckIssue[];
}

export interface AgentDocFileWriteResponse {
  readonly file: AgentDocFileDetail;
  readonly checkResult: AgentDocsCheckResult | null;
}

export interface AgentDocFileDeleteResponse {
  readonly deleted: true;
  readonly path: string;
  readonly checkResult: AgentDocsCheckResult | null;
}

export interface AgentDocsDoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: "ok" | "warn" | "error";
  readonly detail: string;
  readonly target?: string;
}

export interface AgentDocsDoctorResult {
  readonly ok: boolean;
  readonly repoDir: string;
  readonly agentsPath: string;
  readonly checks: readonly AgentDocsDoctorCheck[];
}

export interface AgentDocsFixSymlinksItem {
  readonly target: string;
  readonly action: "already_ok" | "created" | "updated" | "backed_up_and_linked";
  readonly backupPath?: string;
}

export interface AgentDocsFixSymlinksResponse {
  readonly fixed: readonly AgentDocsFixSymlinksItem[];
  readonly doctor: AgentDocsDoctorResult;
}

export interface AgentDocsGitDirtyFile {
  readonly status: string;
  readonly path: string;
}

export interface AgentDocsGitCommit {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly date: string;
  readonly author: string;
}

export interface AgentDocsGitStatusResponse {
  readonly branch: string | null;
  readonly isWorktree: boolean;
  readonly dirtyFiles: readonly AgentDocsGitDirtyFile[];
  readonly diffStat: string;
  readonly diffPreview: string;
  readonly commits: readonly AgentDocsGitCommit[];
}

export interface AgentDocsGitCommitResponse {
  readonly committed: boolean;
  readonly sha: string | null;
  readonly shortSha: string | null;
  readonly pushed: boolean;
  readonly checkResult: AgentDocsCheckResult | null;
}

export interface AgentDocsTranslateResponse {
  readonly translated: string;
  readonly cached: boolean;
  readonly alreadyChinese: boolean;
}

export interface MagpieAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly primary: boolean;
}

export interface MagpieSkillItem {
  readonly name: string;
  readonly description: string;
  readonly group: string | null;
  readonly source: string | null;
  readonly sourceUrl: string | null;
  readonly manual: boolean;
  readonly kind: string | null;
  readonly agents: readonly string[];
  readonly path: string | null;
  readonly skillMdPath: string | null;
}

export interface MagpieSkillsOverview {
  readonly available: boolean;
  readonly reason: string | null;
  readonly sharedSkills: boolean;
  readonly skillRouter: boolean;
  readonly knownAgents: readonly string[];
  readonly knownAgentItems: readonly MagpieAgentInfo[];
  readonly groups: readonly string[];
  readonly skills: readonly MagpieSkillItem[];
}

export interface SetMagpieSkillAgentsResult {
  readonly name: string;
  readonly agents: readonly string[];
  readonly skill: MagpieSkillItem | null;
  readonly overview: MagpieSkillsOverview;
}
