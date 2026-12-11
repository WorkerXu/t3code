export const DINGTALK_LIVE_MAX_BYTES = 5 * 1024 * 1024;
export const DINGTALK_LIVE_MESSAGE_LIMIT = 50;
export const DINGTALK_LIVE_CONVERSATION_LIMIT = 20;
export const DINGTALK_MAX_CONVERSATIONS = 200;
export const DINGTALK_MAX_MEMBERS = 500;

export type DingTalkReplyScope = "group" | "direct";

export interface DingTalkConversation {
  conversationId: string;
  title: string;
  singleChat: boolean;
  unreadCount: number;
  lastMessageAt: number | null;
  muted: boolean;
  pinned?: boolean;
  lastSentAt?: number | null;
  preview?: string;
  groupType?: string | null;
  memberCount?: number | null;
  atMe?: boolean;
}

export interface DingTalkMuteResult {
  readonly ok: boolean;
  readonly conversationId: string;
  readonly muted: boolean;
  readonly errorCode: string | null;
}

export interface DingTalkAtMeConversationHint {
  readonly conversationId: string;
  readonly title: string;
  readonly unreadCount: number;
  readonly lastMessageAt: number | null;
  readonly singleChat?: boolean;
}

export interface DingTalkAtMeSummary {
  readonly authenticated: boolean;
  readonly count: number;
  readonly directCount?: number;
  readonly atMeCount?: number;
  readonly conversations: readonly DingTalkAtMeConversationHint[];
}

export interface DingTalkQuotedMessage {
  senderName: string;
  text: string;
  messageId?: string;
  createdAt?: number | null;
}

export interface DingTalkReaction {
  emoji: string;
  count: number;
}

export interface DingTalkMessageResource {
  kind: "image" | "file";
  name?: string;
  sizeBytes?: number;
  resourceId: string;
  resourceIdType: string;
}

export interface DingTalkDispatchMark {
  agentId: string;
  name: string;
  threadId: string;
}

export interface DingTalkMessageCard {
  kind: "link" | "card" | "chain" | "unsupported";
  label?: string;
  title: string;
  description?: string;
  url?: string;
  host?: string;
}

export interface DingTalkMessage {
  messageId: string;
  conversationId: string;
  senderName: string;
  senderId?: string;
  createdAt: number;
  text: string;
  unsupported: boolean;
  mine: boolean;
  quotedMessage?: DingTalkQuotedMessage;
  reactions?: DingTalkReaction[];
  resources?: DingTalkMessageResource[];
  dispatchedAgents?: DingTalkDispatchMark[];
  bot?: boolean;
  cardTitle?: string | null;
  card?: DingTalkMessageCard | null;
  format?: "text" | "markdown";
}

export interface DingTalkMember {
  openDingTalkId: string;
  name: string;
}

export interface DwsEventRecord {
  messageId: string;
  conversationId: string;
  senderName: string;
  senderId?: string;
  text: string;
  createdAt: number;
  kind: "group" | "direct";
  atMe: boolean;
  atAll: boolean;
  senderUserId?: string;
  conversationTitle?: string;
  bot?: boolean;
  mine?: boolean;
}

export interface DingTalkLiveMessagePage {
  messages: DingTalkMessage[];
  hasMore: boolean;
  nextCursor: number | null;
  cachedAt: number;
}

export interface DingTalkAuthStatus {
  installed: boolean;
  authenticated: boolean;
  userId: string | null;
  userName: string | null;
  corpName: string | null;
  errorCode: string | null;
}

export interface DingTalkDwsStatus {
  installed: boolean;
  managed: boolean;
  version: string | null;
  expectedVersion: string;
  executable: string | null;
  installing: boolean;
  installError: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
}

export interface DingTalkLoginState {
  state: "idle" | "pending" | "authenticated" | "failed";
  userCode: string | null;
  verificationUri: string | null;
  expiresAt: number | null;
  errorCode: string | null;
}

export interface DingTalkAgent {
  id: string;
  name: string;
  description: string;
  instructions: string;
  model: string | null;
  reasoningEffort: string | null;
  source: "magpie" | "codex" | "both";
  enabled: boolean;
  replyScope: DingTalkReplyScope;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  ready: boolean;
  error: string | null;
}

export interface DingTalkDispatchCandidate {
  agentId: string;
  name: string;
  description: string;
  ready: boolean;
  score: number | null;
  reason?: string | null;
}

export interface DingTalkProgressStep {
  id: string;
  kind: "context" | "command" | "tool" | "file" | "search" | "answer";
  title: string;
  detail: string;
  status: "running" | "done" | "failed";
}

export interface DingTalkSettingsView {
  readonly dwsVersion: string;
  readonly dwsDownloadUrl: string;
  readonly dwsSha256: string;
  readonly dwsChecksumsUrl: string;
  readonly dwsExecutable: string | null;
  readonly home: string;
  readonly codexHome: string;
}
