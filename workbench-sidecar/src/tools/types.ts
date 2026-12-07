export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
}

export type McpMetadataSource = "antigravity_cache" | "probed" | "none";

export interface McpServerMetadata {
  readonly name: string;
  readonly source: McpMetadataSource;
  readonly tools: readonly McpToolDefinition[];
  readonly instructions: string | null;
  readonly note: string;
  readonly probing: boolean;
  readonly lastError: string | null;
  readonly updatedAt: string | null;
}

export interface ToolsMetadataResponse {
  readonly servers: Readonly<Record<string, McpServerMetadata>>;
  readonly probingMcpNames: readonly string[];
}

export type ToolKind = "mcp" | "skill";

export interface ToolSearchCandidate {
  readonly id: string;
  readonly kind: ToolKind;
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly transportType?: "stdio" | "http";
  readonly sourceLabel?: string;
}

export type ToolSearchMatchKind = "exact" | "hybrid" | "semantic" | "lexical";

export interface ToolSearchResultItem {
  readonly id: string;
  readonly kind: ToolKind;
  readonly name: string;
  readonly matchKind: ToolSearchMatchKind;
  readonly similarity: number | null;
  readonly snippet: string;
}

export interface ToolSearchResponse {
  readonly query: string;
  readonly mode: "hybrid" | "lexical";
  readonly degraded: boolean;
  readonly items: readonly ToolSearchResultItem[];
  readonly probingMcpNames: readonly string[];
}

export interface PinnedSkillItem {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
}

export type ThreadPinnedSkillsPrepareReason =
  | "first_turn"
  | "fresh_session"
  | "compaction"
  | "provider_changed"
  | "changed"
  | "cleared";

export interface ThreadPinnedSkillsResponse {
  readonly environmentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly revision: number;
  readonly items: readonly PinnedSkillItem[];
  readonly pendingInjection: boolean;
  readonly lastInjectedAt: string | null;
  readonly lastInjectedReason: ThreadPinnedSkillsPrepareReason | null;
}

export interface ThreadPinnedSkillsPrepareResponse {
  readonly shouldInject: boolean;
  readonly reason?: ThreadPinnedSkillsPrepareReason;
  readonly skillCount?: number;
  readonly block?: {
    readonly text: string;
  };
  readonly commitState?: {
    readonly signature: string;
    readonly compactionId: string | null;
    readonly providerInstanceId: string;
    readonly reason: ThreadPinnedSkillsPrepareReason;
    readonly cleared: boolean;
  };
}

export interface LocalSkillFrontmatterEntry {
  readonly key: string;
  readonly value: string;
}

export interface LocalSkillDetailResponse {
  readonly name: string;
  readonly description: string;
  readonly frontmatter: readonly LocalSkillFrontmatterEntry[];
  readonly markdown: string;
  readonly contentHash: string;
}

export interface LocalSkillTranslateResponse {
  readonly translatedMarkdown: string;
  readonly translatedFrontmatter: Readonly<Record<string, string>>;
  readonly cached: boolean;
}

export interface ToolDescriptionTranslateItem {
  readonly id: string;
  readonly text: string;
}

export interface ToolDescriptionTranslateResponse {
  readonly translations: Readonly<Record<string, string>>;
  readonly degraded: boolean;
  readonly cachedCount: number;
  readonly translatedCount: number;
}
