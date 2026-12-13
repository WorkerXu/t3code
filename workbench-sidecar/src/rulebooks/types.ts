export interface RulebookGroup {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly order: number;
}

export interface RulebookPackSummary {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly group: string;
  readonly summaryLines: readonly string[];
  readonly skillPath: string;
  readonly hasScripts: boolean;
  readonly scriptFiles: readonly string[];
  readonly boundRepos: readonly string[];
  readonly boundProjects: readonly string[];
  readonly updatedAt: string | null;
}

export interface RulebookPackDetail extends RulebookPackSummary {
  readonly body: string;
  readonly rawMarkdown: string;
}

export interface RulebookAvailableRepo {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface RulebooksOverviewResponse {
  readonly repoDir: string;
  readonly initialized: boolean;
  readonly groups: readonly RulebookGroup[];
  readonly packs: readonly RulebookPackSummary[];
  readonly repoBindings: Readonly<Record<string, readonly string[]>>;
  readonly projectBindings: Readonly<Record<string, readonly string[]>>;
  readonly availableRepos: readonly RulebookAvailableRepo[];
}

export interface RulebookCommitEntry {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly author: string;
  readonly date: string;
  readonly files: readonly string[];
}

export interface RulebookCommitDiff {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly author: string;
  readonly date: string;
  readonly stat: string;
  readonly diff: string;
  readonly truncated: boolean;
}

export type RulebookPrepareReason =
  | "first_turn"
  | "fresh_session"
  | "compaction"
  | "provider_changed"
  | "changed"
  | "cleared";

export interface RulebookThreadState {
  readonly pinnedPackIds: readonly string[];
  readonly suppressedPackIds: readonly string[];
  readonly lastInjectedSignature: string | null;
  readonly lastInjectedCompactionId: string | null;
  readonly lastInjectedProviderInstanceId: string | null;
  readonly lastInjectedMessageId: string | null;
  readonly lastInjectedReason: RulebookPrepareReason | null;
  readonly lastInjectedAt: string | null;
  readonly updatedAt: string;
}

export type RulebookThreadSource = "repo" | "project" | "thread_pinned";

export interface ResolvedThreadRulebookItem {
  readonly pack: RulebookPackSummary;
  readonly source: RulebookThreadSource;
  readonly matchedRepos: readonly string[];
  readonly suppressed: boolean;
}

export interface RulebookThreadResolveResponse {
  readonly threadId: string;
  readonly items: readonly ResolvedThreadRulebookItem[];
  readonly pinnedPackIds: readonly string[];
  readonly suppressedPackIds: readonly string[];
  readonly activeCount: number;
  readonly pendingInjection: boolean;
  readonly lastInjectedAt: string | null;
  readonly lastInjectedReason: RulebookPrepareReason | null;
}

export interface RulebookPrepareSendResponse {
  readonly shouldInject: boolean;
  readonly reason?: RulebookPrepareReason;
  readonly activeCount: number;
  readonly activePackIds: readonly string[];
  readonly block?: {
    readonly filename: "thread-rulebooks-guide.txt";
    readonly text: string;
  };
  readonly commitState?: {
    readonly signature: string;
    readonly compactionId: string | null;
    readonly providerInstanceId: string | null;
    readonly reason: RulebookPrepareReason;
  };
}

export interface RulebookMarkInjectedResponse {
  readonly ok: true;
  readonly threadId: string;
  readonly lastInjectedSignature: string;
  readonly lastInjectedCompactionId: string | null;
  readonly lastInjectedProviderInstanceId: string | null;
  readonly lastInjectedMessageId: string | null;
  readonly lastInjectedReason: RulebookPrepareReason | null;
  readonly lastInjectedAt: string;
}

export interface SaveRulebookPackInput {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly group?: string;
  readonly summaryLines?: readonly string[];
  readonly body?: string;
  readonly boundRepos?: readonly string[];
  readonly boundProjects?: readonly string[];
  readonly commitMessage?: string;
}

export interface SaveRulebookPackResult {
  readonly pack: RulebookPackDetail;
  readonly commitSha: string | null;
}

export interface DeleteRulebookPackResult {
  readonly deleted: true;
  readonly id: string;
  readonly commitSha: string | null;
}

export interface SaveGroupsResult {
  readonly groups: readonly RulebookGroup[];
  readonly commitSha: string | null;
}

export interface UpdateBindingsInput {
  readonly repoBindings?: Readonly<Record<string, readonly string[]>>;
  readonly projectBindings?: Readonly<Record<string, readonly string[]>>;
}

export interface SetPackBindingsInput {
  readonly repos?: readonly string[];
  readonly projects?: readonly string[];
}

export interface UpdateBindingsResult {
  readonly repoBindings: Readonly<Record<string, readonly string[]>>;
  readonly projectBindings: Readonly<Record<string, readonly string[]>>;
  readonly commitSha: string | null;
}

export interface RollbackRulebooksResult {
  readonly rolledBackToSha: string;
  readonly shortSha: string;
  readonly packId: string | null;
  readonly commitSha: string | null;
  readonly changed: boolean;
}

export interface ImportHindsightPageInput {
  readonly bankId: string;
  readonly pageId: string;
  readonly packId: string;
  readonly group?: string;
  readonly repos?: readonly string[];
  readonly projects?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface ImportHindsightPageResult {
  readonly pack: RulebookPackDetail;
  readonly commitSha: string | null;
  readonly importedFrom: {
    readonly bankId: string;
    readonly pageId: string;
    readonly pageName: string;
  };
}

export interface ThreadRulebooksContextInput {
  readonly threadId: string;
  readonly projectId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly repoNames?: readonly string[];
  readonly repoPaths?: readonly string[];
  readonly latestCompactionId?: string | null;
  readonly providerInstanceId?: string | null;
}

export interface SetThreadRulebookOverridesInput extends ThreadRulebooksContextInput {
  readonly pinnedPackIds: readonly string[];
  readonly suppressedPackIds: readonly string[];
}

export interface PrepareThreadRulebooksSendInput extends ThreadRulebooksContextInput {
  readonly freshSession?: boolean;
  readonly forceCompaction?: boolean;
  readonly isFirstTurn?: boolean;
}

export interface MarkRulebooksInjectedInput {
  readonly threadId: string;
  readonly signature: string;
  readonly compactionId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly messageId?: string | null;
  readonly reason?: RulebookPrepareReason | null;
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

export interface RulebookTranslateResponse {
  readonly translated: string;
  readonly cached: boolean;
  readonly alreadyChinese: boolean;
}
