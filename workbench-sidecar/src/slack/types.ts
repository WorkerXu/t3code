export type SlackPersonaKey = "muse" | "dot";

export type SlackConversationKind = "im" | "mpim" | "channel";

export interface SlackPersonaBinding {
  readonly channelId: string;
  readonly channelName: string;
  readonly kind: SlackConversationKind;
  readonly botUserId: string | null;
  readonly botDisplayName: string | null;
  readonly autoMention: boolean;
}

export interface SlackPersonasConfig {
  readonly muse: SlackPersonaBinding | null;
  readonly dot: SlackPersonaBinding | null;
}

export interface SlackStatusResponse {
  readonly configured: boolean;
  readonly maskedToken: string | null;
  readonly connected: boolean;
  readonly teamId: string | null;
  readonly teamName: string | null;
  readonly userId: string | null;
  readonly userName: string | null;
  readonly error: string | null;
  readonly personas: SlackPersonasConfig;
}

export interface SlackSummaryResponse {
  readonly configured: boolean;
  readonly totalUnread: number;
  readonly museUnread: number;
  readonly dotUnread: number;
  readonly hasNewReply: boolean;
  readonly checkedAt: number;
}

export interface SlackConversationItem {
  readonly id: string;
  readonly name: string;
  readonly kind: SlackConversationKind;
  readonly isPrivate: boolean;
  readonly peerUserId: string | null;
  readonly peerIsBot: boolean;
  readonly unreadCount: number;
  readonly lastMessageTs: string | null;
  readonly lastMessagePreview: string | null;
  readonly personaKey: SlackPersonaKey | null;
}

export interface SlackUserItem {
  readonly id: string;
  readonly displayName: string;
  readonly realName: string;
  readonly isBot: boolean;
}

export interface SlackFileAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly isImage: boolean;
  readonly previewUrl: string | null;
}

export interface SlackMessageItem {
  readonly ts: string;
  readonly threadTs: string | null;
  readonly userId: string | null;
  readonly botId: string | null;
  readonly senderName: string;
  readonly isBot: boolean;
  readonly mine: boolean;
  readonly text: string;
  readonly rawText: string;
  readonly createdAt: number;
  readonly editedAt: number | null;
  readonly replyCount: number;
  readonly latestReplyTs: string | null;
  readonly files: readonly SlackFileAttachment[];
}

export interface SlackManifestResponse {
  readonly yaml: string;
  readonly json: Readonly<Record<string, unknown>>;
  readonly scopes: readonly string[];
  readonly createUrl: string;
}

export interface SlackSettings {
  readonly personas: SlackPersonasConfig;
  readonly lastReadTsByChannel: Readonly<Record<string, string>>;
}

export interface SlackAuthIdentity {
  readonly teamId: string;
  readonly teamName: string;
  readonly userId: string;
  readonly userName: string;
}

export interface SlackConversationsResponse {
  readonly conversations: readonly SlackConversationItem[];
  readonly users: readonly SlackUserItem[];
  readonly selfUserId: string | null;
}

export interface SlackMessagesResponse {
  readonly channelId: string;
  readonly messages: readonly SlackMessageItem[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface SlackThreadResponse {
  readonly channelId: string;
  readonly threadTs: string;
  readonly messages: readonly SlackMessageItem[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface SlackSaveToLibraryResult {
  readonly ok: true;
  readonly path: string;
  readonly title: string;
}

export type SlackMentionPayload =
  | {
      readonly kind: "thread";
      readonly channelId: string;
      readonly threadTs: string;
      readonly channelName?: string;
      readonly title?: string;
    }
  | {
      readonly kind: "message";
      readonly channelId: string;
      readonly messageTs: string;
      readonly threadTs?: string;
      readonly channelName?: string;
      readonly title?: string;
    }
  | {
      readonly kind: "channel";
      readonly channelId: string;
      readonly channelName?: string;
      readonly limit?: number;
      readonly title?: string;
    };

export interface ExpandedSlackMentionBlock {
  readonly sourceId: "slack";
  readonly delivery?: "inline" | "attachment";
  readonly filename: string;
  readonly text: string;
  readonly title: string;
}
