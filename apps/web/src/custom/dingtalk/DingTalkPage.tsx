/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench page */
import { useAtomValue } from "@effect/atom-react";
import {
  ProviderInstanceId,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import {
  AtSignIcon,
  BellIcon,
  BellOffIcon,
  BotIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  MessageSquareIcon,
  PaperclipIcon,
  PinIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  Settings2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { disallowedProviderSendBlock } from "../../components/chat/composerSend.logic";
import { ProviderModelPicker } from "../../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../../components/chat/TraitsPicker";
import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import {
  resolveAllowedDirectModelSelection,
  resolveProviderDriverForInstance,
} from "../providers/allowedProviders";
import { newMessageId, newThreadId } from "../../lib/utils";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  WorkbenchApiError,
  cancelDingTalkLogin,
  deleteDingTalkAttachment,
  dingtalkMediaUrl,
  dingtalkStreamUrl,
  fetchDingTalkAgents,
  fetchDingTalkConversations,
  fetchDingTalkMembers,
  fetchDingTalkMessages,
  fetchDingTalkRecents,
  fetchDingTalkStatus,
  markAllDingTalkRead,
  markDingTalkRead,
  markDingTalkViewed,
  prefetchDingTalkConversations,
  prepareDingTalkDispatch,
  resolveWorkbenchLocalEnvironment,
  saveDingTalkAgentSetting,
  scoreDingTalkDispatch,
  scrapeWorkbenchWebpage,
  searchDingTalk,
  sendDingTalkMessage,
  setDingTalkConversationMuted,
  startDingTalkDwsInstall,
  startDingTalkLogin,
  trackDingTalkDispatch,
  uploadDingTalkAttachment,
  type DingTalkAgentData,
  type DingTalkConversationData,
  type DingTalkMemberData,
  type DingTalkMessageData,
  type DingTalkScoreResultData,
  type DingTalkStatusData,
  type WebpageScrapeData,
} from "../workbench/api";
import {
  filterLocalConversations,
  selectDisplayRecents,
  splitUnreadConversations,
} from "./conversationGroups";
import {
  DingTalkMessageBody,
  DingTalkMessageCopyButton,
  extractCopyableDingTalkMessageText,
  extractPrimaryDingTalkMessageLink,
  normalizeDuplicateMentions,
  type DingTalkScrapeLinkTarget,
} from "./messageContent";
import { syncDingTalkAtMeFromConversations } from "./useDingTalkAtMeBadge";

const PENDING_POLL_MS = 350;
const PENDING_POLL_MAX_ATTEMPTS = 30;
const BACKGROUND_REFRESH_MS = 15_000;
const TOP_LOAD_THRESHOLD_PX = 80;
const GROUP_WINDOW_MS = 5 * 60_000;
const MAX_TEMP_INSTRUCTIONS_LENGTH = 2_000;
const MAX_PENDING_IMAGES = 3;
const MAX_PENDING_FILES = 10;
const MAX_PENDING_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PENDING_FILE_BYTES = 50 * 1024 * 1024;
const MAX_SENT_IMAGE_PREVIEWS = 24;
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ALLOWED_IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const DIRECT_PROJECT_STORAGE_KEY = "t3.dingtalk.directProjectId";
const DIRECT_MODEL_STORAGE_KEY = "t3.dingtalk.directModelSelection";

interface PendingAttachmentItem {
  readonly localId: string;
  readonly kind: "image" | "file";
  readonly file: File;
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly previewUrl?: string;
  readonly uploadId?: string;
}

interface ConversationReplyDraft {
  readonly text: string;
  readonly mentions: readonly DingTalkMemberData[];
  readonly images: readonly PendingAttachmentItem[];
  readonly files: readonly PendingAttachmentItem[];
}

const EMPTY_REPLY_DRAFT: ConversationReplyDraft = {
  text: "",
  mentions: [],
  images: [],
  files: [],
};

function isSupportedImageFile(file: File): boolean {
  const mime = file.type.trim().toLowerCase();
  if (mime) return ALLOWED_IMAGE_MIME_TYPES.has(mime);
  return /\.(?:png|jpe?g|webp|gif)$/iu.test(file.name);
}

function defaultImageFileName(file: File): string {
  const trimmed = file.name.trim();
  if (trimmed) return trimmed;
  const mime = file.type.trim().toLowerCase();
  if (mime === "image/jpeg") return "截图.jpg";
  if (mime === "image/gif") return "截图.gif";
  if (mime === "image/webp") return "截图.webp";
  return "截图.png";
}

function extractClipboardFiles(clipboard: DataTransfer | null): File[] {
  if (!clipboard) return [];
  const extracted: File[] = [];
  if (clipboard.items && clipboard.items.length > 0) {
    for (let i = 0; i < clipboard.items.length; i += 1) {
      const item = clipboard.items[i];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) extracted.push(file);
    }
  }
  if (extracted.length === 0 && clipboard.files && clipboard.files.length > 0) {
    for (let i = 0; i < clipboard.files.length; i += 1) {
      const file = clipboard.files[i];
      if (file) extracted.push(file);
    }
  }
  return extracted;
}

function readStoredString(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredString(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors.
  }
}

function readStoredModelSelection(): ModelSelection | null {
  const raw = readStoredString(DIRECT_MODEL_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ModelSelection>;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.instanceId === "string" &&
      parsed.instanceId.trim() &&
      typeof parsed.model === "string" &&
      parsed.model.trim()
    ) {
      return createModelSelection(
        ProviderInstanceId.make(parsed.instanceId),
        parsed.model,
        Array.isArray(parsed.options) ? parsed.options : undefined,
      );
    }
  } catch {
    // Ignore invalid JSON.
  }
  return null;
}

const AVATAR_PALETTES = [
  "bg-primary/15 text-primary",
  "bg-info/15 text-info",
  "bg-success/15 text-success",
  "bg-warning/15 text-warning",
  "bg-accent text-accent-foreground",
  "bg-destructive/15 text-destructive",
] as const;

function hashText(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function avatarColorClass(seed: string): string {
  return AVATAR_PALETTES[hashText(seed || "dt") % AVATAR_PALETTES.length] ?? AVATAR_PALETTES[0];
}

const CJK_NAME_PATTERN = /^[\u3400-\u9fff]{2,4}$/u;

function avatarLabel(title: string, isPerson = false): string {
  const cleaned = title
    .replace(/[（(][^()（）]*[）)]$/u, "")
    .replace(/^[【[\s]+/u, "")
    .replace(/[】\]\s]+$/u, "")
    .trim();
  if (!cleaned) return "钉";
  const chars = Array.from(cleaned);
  if (isPerson && CJK_NAME_PATTERN.test(cleaned)) {
    return chars.slice(-2).join("");
  }
  return chars.slice(0, 2).join("");
}

function formatConversationTime(ts: number | null): string {
  if (!ts) return "";
  const date = new Date(ts);
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatMessageTime(ts: number | null): string {
  if (!ts) return "";
  const date = new Date(ts);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function dayKeyOf(ts: number | null): string {
  if (!ts) return "";
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function formatDateDivider(ts: number | null): string {
  if (!ts) return "";
  const date = new Date(ts);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((todayStart - targetStart) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function describeScoreError(errorCode: string | null): string {
  switch (errorCode) {
    case "missing_key":
      return "未配置 Gemini API Key，无法自动评分，可前往工作台设置填写；仍可手动勾选派发。";
    case "unauthorized":
      return "Gemini API Key 鉴权失败，无法自动评分；仍可手动勾选派发。";
    case "rate_limited":
      return "Gemini 评分请求过于频繁，请稍后重试或手动勾选派发。";
    case "quota_exhausted":
      return "Gemini 配额不足，无法自动评分；仍可手动勾选派发。";
    default:
      return "暂未获取到匹配评分，你仍可直接勾选智能体派发。";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function groupBadgeLabel(conv: DingTalkConversationData): string | null {
  if (conv.singleChat) return null;
  if (!conv.groupType) return null;
  const raw = conv.groupType.trim();
  if (!raw) return null;
  if (/internal|inner|内部/iu.test(raw)) return "内部群";
  if (/dept|department|部门/iu.test(raw)) return "部门群";
  if (/all|全员/iu.test(raw)) return "全员群";
  if (/external|外部/iu.test(raw)) return "外部群";
  return raw.slice(0, 6);
}

const ALL_MENTION_ID = "__all__";

interface MentionTrigger {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const beforeCaret = text.slice(0, caret);
  const atIndex = beforeCaret.lastIndexOf("@");
  if (atIndex === -1) return null;
  if (atIndex > 0) {
    const prevChar = beforeCaret[atIndex - 1] ?? "";
    if (!/[\s，。！？,.:;；：()（）]/u.test(prevChar)) return null;
  }
  const query = beforeCaret.slice(atIndex + 1);
  if (query.length > 24 || /[\s@]/u.test(query)) return null;
  return { start: atIndex, end: caret, query };
}

function latestRealMessage(messages: readonly DingTalkMessageData[]): DingTalkMessageData | null {
  for (const msg of messages) {
    const id = msg.messageId.trim();
    if (id && !id.startsWith("local-send:")) return msg;
  }
  return null;
}

function showDingTalkNotice(tone: "info" | "success" | "error", text: string): void {
  toastManager.add(
    stackedThreadToast({
      type: tone,
      title: text,
      timeout: tone === "error" ? 5_000 : 3_000,
    }),
  );
}

export function DingTalkPage({
  initialConversationId,
}: {
  readonly initialConversationId?: string;
} = {}) {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const allProjects = useProjects();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const [envId, setEnvId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [status, setStatus] = useState<DingTalkStatusData | null>(null);

  // Conversations & messages
  const [conversations, setConversations] = useState<readonly DingTalkConversationData[]>([]);
  const [recentConversations, setRecentConversations] = useState<
    readonly DingTalkConversationData[]
  >([]);
  const [mutedGroupsExpanded, setMutedGroupsExpanded] = useState(false);
  const [recentsExpanded, setRecentsExpanded] = useState(false);
  const [conversationsLoaded, setConversationsLoaded] = useState(false);
  const [conversationsPending, setConversationsPending] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedConversation, setSelectedConversation] = useState<DingTalkConversationData | null>(
    null,
  );
  const [messages, setMessages] = useState<readonly DingTalkMessageData[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [scrollToBottomSeq, setScrollToBottomSeq] = useState(0);

  // Search
  const [searchText, setSearchText] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<readonly DingTalkConversationData[] | null>(
    null,
  );

  // Lightbox & broken-image tracking
  const [lightboxImage, setLightboxImage] = useState<{
    readonly src: string;
    readonly alt: string;
  } | null>(null);
  const [failedImages, setFailedImages] = useState<Readonly<Record<string, true>>>({});

  // Agents modal
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [agents, setAgents] = useState<readonly DingTalkAgentData[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [savingAgentId, setSavingAgentId] = useState<string | null>(null);

  // Dispatch modal
  const [dispatchMessage, setDispatchMessage] = useState<DingTalkMessageData | null>(null);
  const [dispatchMode, setDispatchMode] = useState<"agent" | "direct">("agent");
  const [scoreResult, setScoreResult] = useState<DingTalkScoreResultData | null>(null);
  const [scoring, setScoring] = useState(false);
  const [selectedAgents, setSelectedAgents] = useState<readonly string[]>([]);
  const [agentExtraInstructions, setAgentExtraInstructions] = useState("");
  const [directProjectId, setDirectProjectId] = useState("");
  const [directReplyScope, setDirectReplyScope] = useState<"group" | "direct">("group");
  const [directInstructions, setDirectInstructions] = useState("");
  const [directModelSelection, setDirectModelSelection] = useState<ModelSelection | null>(() =>
    readStoredModelSelection(),
  );
  const [dispatchIncludeLinkContent, setDispatchIncludeLinkContent] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  // Manual link-card webpage preview modal
  const [webpagePreview, setWebpagePreview] = useState<{
    readonly target: DingTalkScrapeLinkTarget;
    readonly loading: boolean;
    readonly data: WebpageScrapeData | null;
    readonly error: string | null;
  } | null>(null);
  const webpagePreviewAbortRef = useRef<AbortController | null>(null);
  const webpagePreviewEpochRef = useRef(0);

  // Reply composer, per-conversation drafts & @mentions
  const [draftsByConv, setDraftsByConv] = useState<
    Readonly<Record<string, ConversationReplyDraft>>
  >({});
  const draftsByConvRef = useRef<Readonly<Record<string, ConversationReplyDraft>>>({});
  const [sendingByConv, setSendingByConv] = useState<Readonly<Record<string, true>>>({});
  const [sentImagePreviews, setSentImagePreviews] = useState<Readonly<Record<string, string>>>({});
  const sentImagePreviewsRef = useRef<Readonly<Record<string, string>>>({});
  const [isComposerDragOver, setIsComposerDragOver] = useState(false);
  const composerDragDepthRef = useRef(0);
  const attachmentSeqRef = useRef(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [groupMembers, setGroupMembers] = useState<readonly DingTalkMemberData[]>([]);
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  // Read-sync & mute actions
  const [markingReadId, setMarkingReadId] = useState<string | null>(null);
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [confirmMarkAllRead, setConfirmMarkAllRead] = useState(false);
  const [mutingId, setMutingId] = useState<string | null>(null);

  const envIdRef = useRef<string | null>(null);
  const activeConvRef = useRef<{
    conversationId: string;
    lastMessageAt: number;
    hadUnread: boolean;
    latestRealMessageId: string | null;
    fallbackSynced: boolean;
  } | null>(null);
  const conversationEpochRef = useRef(0);
  const searchEpochRef = useRef(0);
  const scoreEpochRef = useRef(0);
  const convPollTimerRef = useRef<number | null>(null);
  const recentsPollTimerRef = useRef<number | null>(null);
  const msgPollTimerRef = useRef<number | null>(null);
  const sseConvTimerRef = useRef<number | null>(null);
  const confirmMarkAllTimerRef = useRef<number | null>(null);
  const appliedInitialConvRef = useRef<string | null>(null);
  const syncedReadRef = useRef(new Map<string, string>());
  const inflightAutoSyncRef = useRef(new Set<string>());
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);
  const membersCacheRef = useRef(new Map<string, readonly DingTalkMemberData[]>());
  const stickToBottomRef = useRef(true);
  const prefetchedIdsRef = useRef(new Set<string>());

  const scrollMessagesToBottom = useStableCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  });

  const triggerPrefetch = useStableCallback(
    (targetEnvId: string, conversationIds: readonly string[]) => {
      const fresh = conversationIds.filter((id) => id && !prefetchedIdsRef.current.has(id));
      if (fresh.length === 0) return;
      for (const id of fresh) prefetchedIdsRef.current.add(id);
      void prefetchDingTalkConversations(targetEnvId, fresh).catch(() => undefined);
    },
  );

  const syncAutoRead = useStableCallback(
    async (
      targetEnvId: string,
      conversationId: string,
      messageId: string | null,
      lastMessageAt: number,
    ): Promise<void> => {
      if (messageId && syncedReadRef.current.get(conversationId) === messageId) return;
      const lockKey = `${conversationId}\u0000${messageId ?? ""}`;
      if (inflightAutoSyncRef.current.has(lockKey)) return;
      inflightAutoSyncRef.current.add(lockKey);
      try {
        const result = await markDingTalkRead(targetEnvId, {
          conversationId,
          ...(messageId ? { messageId } : {}),
          ...(lastMessageAt > 0 ? { lastMessageAt } : {}),
        });
        if (result.ok && messageId) {
          syncedReadRef.current.set(conversationId, messageId);
        }
      } catch {
        // Auto-sync failure falls back quietly to local viewed state without interrupting chat.
      }
      inflightAutoSyncRef.current.delete(lockKey);
    },
  );

  const localProjects = allProjects.filter((project) => project.environmentId === envId);
  const envSettings = useEnvironmentSettings((envId ?? localEnvironmentId ?? "") as EnvironmentId);
  const providersByEnvironment = useEnvironmentProviders();
  const envProviders =
    (envId ? providersByEnvironment.get(envId as EnvironmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const selectedDirectProject =
    localProjects.find((project) => project.id === directProjectId) ?? localProjects[0] ?? null;
  const { allowedEntries: directInstanceEntries, activeSelection: activeDirectModelSelection } =
    resolveAllowedDirectModelSelection({
      entries: providerInstanceEntriesFor(
        envProviders,
        envSettings,
        selectedDirectProject?.id ?? null,
      ),
      storedSelection: directModelSelection,
      projectDefaultSelection: selectedDirectProject?.defaultModelSelection,
      envDefaultSelection: envSettings.defaultModelSelection,
      createSelection: (instanceId, model) => createModelSelection(instanceId, model),
    });
  const activeDirectInstanceId =
    activeDirectModelSelection?.instanceId ??
    directInstanceEntries[0]?.instanceId ??
    ("" as ProviderInstanceId);
  const activeDirectModel = activeDirectModelSelection?.model ?? "";
  const activeDirectEntry = directInstanceEntries.find(
    (entry) => entry.instanceId === activeDirectInstanceId,
  );
  const directModelOptionsByInstance = getCustomModelOptionsByInstance(
    envSettings,
    envProviders,
    activeDirectInstanceId,
    activeDirectModel,
  );

  const loadConversations = useStableCallback(async (targetEnvId: string): Promise<void> => {
    const runAttempt = async (attempt: number): Promise<void> => {
      if (convPollTimerRef.current !== null) {
        window.clearTimeout(convPollTimerRef.current);
        convPollTimerRef.current = null;
      }
      const activeId = activeConvRef.current?.conversationId ?? null;
      const res = await fetchDingTalkConversations(targetEnvId, {
        activeConversationId: activeId,
      });
      if (envIdRef.current !== targetEnvId) return;
      setConversationsPending(res.pending);
      if (res.conversations.length > 0 || !res.pending) {
        const currentActiveId = activeConvRef.current?.conversationId ?? null;
        setConversationsLoaded(true);
        setConversations(
          res.conversations.map((item) =>
            item.conversationId === currentActiveId
              ? { ...item, unreadCount: 0, atMe: false }
              : item,
          ),
        );
        if (res.conversations.length > 0) {
          triggerPrefetch(
            targetEnvId,
            res.conversations.slice(0, 6).map((item) => item.conversationId),
          );
        }
      }
      if (res.pending && attempt < PENDING_POLL_MAX_ATTEMPTS) {
        convPollTimerRef.current = window.setTimeout(() => {
          void runAttempt(attempt + 1).catch(() => undefined);
        }, PENDING_POLL_MS);
      }
    };
    await runAttempt(0);
  });

  const loadRecents = useStableCallback(
    async (targetEnvId: string, refresh: boolean = false): Promise<void> => {
      const runAttempt = async (attempt: number): Promise<void> => {
        if (recentsPollTimerRef.current !== null) {
          window.clearTimeout(recentsPollTimerRef.current);
          recentsPollTimerRef.current = null;
        }
        try {
          const res = await fetchDingTalkRecents(targetEnvId, {
            refresh: refresh && attempt === 0,
          });
          if (envIdRef.current !== targetEnvId) return;
          if (res.conversations.length > 0 || !res.pending) {
            setRecentConversations(res.conversations);
          }
          if (res.pending && attempt < 15) {
            recentsPollTimerRef.current = window.setTimeout(() => {
              void runAttempt(attempt + 1);
            }, PENDING_POLL_MS);
          }
        } catch {
          // Recents are supplementary; keep existing list if unavailable.
        }
      };
      await runAttempt(0);
    },
  );

  const loadMessages = useStableCallback(
    async (
      targetEnvId: string,
      conversationId: string,
      options: {
        readonly before?: number;
        readonly epoch: number;
        readonly silent?: boolean;
      },
    ): Promise<void> => {
      const runAttempt = async (attempt: number): Promise<void> => {
        if (options.before === undefined) {
          if (msgPollTimerRef.current !== null) {
            window.clearTimeout(msgPollTimerRef.current);
            msgPollTimerRef.current = null;
          }
          if (attempt === 0 && !options.silent) setMessagesLoading(true);
        } else {
          setLoadingOlder(true);
        }
        try {
          const res = await fetchDingTalkMessages(targetEnvId, conversationId, {
            limit: 40,
            ...(options.before ? { before: options.before } : {}),
          });
          if (conversationEpochRef.current !== options.epoch) return;
          if (options.before) {
            const container = messagesContainerRef.current;
            const previousHeight = container?.scrollHeight ?? 0;
            const previousTop = container?.scrollTop ?? 0;
            setMessages((prev) => {
              const seen = new Set(prev.map((m) => m.messageId));
              return [...prev, ...res.messages.filter((m) => !seen.has(m.messageId))];
            });
            setHasMore(res.hasMore);
            setNextCursor(res.nextCursor);
            setLoadingOlder(false);
            if (container) {
              window.requestAnimationFrame(() => {
                const delta = container.scrollHeight - previousHeight;
                if (delta > 0) {
                  container.scrollTop = previousTop + delta;
                }
              });
            }
            return;
          }
          const serverReportsUnread =
            (res.conversation?.unreadCount ?? 0) > 0 || res.conversation?.atMe === true;
          if (res.conversation) {
            setSelectedConversation({ ...res.conversation, unreadCount: 0, atMe: false });
          }
          if (res.messages.length > 0 || !res.pending) {
            setMessages(res.messages);
            setHasMore(res.hasMore);
            setNextCursor(res.nextCursor);
            setMessagesLoading(false);
            const newest = res.messages[0]?.createdAt ?? 0;
            const newestReal = latestRealMessage(res.messages);
            const activeConv =
              activeConvRef.current?.conversationId === conversationId
                ? activeConvRef.current
                : null;
            if (newest > 0) {
              if (activeConv) {
                activeConv.lastMessageAt = Math.max(activeConv.lastMessageAt, newest);
              }
              void markDingTalkViewed(targetEnvId, conversationId, newest, true).catch(
                () => undefined,
              );
            }
            if (activeConv && newestReal) {
              const prevLatestId = activeConv.latestRealMessageId;
              const receivedNewMessage =
                prevLatestId !== null && prevLatestId !== newestReal.messageId;
              activeConv.latestRealMessageId = newestReal.messageId;
              if (activeConv.hadUnread || serverReportsUnread || receivedNewMessage) {
                activeConv.hadUnread = false;
                void syncAutoRead(
                  targetEnvId,
                  conversationId,
                  newestReal.messageId,
                  newestReal.createdAt || newest,
                );
              }
            } else if (
              activeConv &&
              !newestReal &&
              !res.pending &&
              res.refreshing !== true &&
              (activeConv.hadUnread || serverReportsUnread) &&
              !activeConv.fallbackSynced
            ) {
              activeConv.hadUnread = false;
              activeConv.fallbackSynced = true;
              void syncAutoRead(targetEnvId, conversationId, null, activeConv.lastMessageAt);
            }
            if ((attempt === 0 && !options.silent) || stickToBottomRef.current) {
              setScrollToBottomSeq((seq) => seq + 1);
            }
          }
          if (
            (res.pending || (res.refreshing === true && attempt < 4)) &&
            attempt < PENDING_POLL_MAX_ATTEMPTS
          ) {
            msgPollTimerRef.current = window.setTimeout(() => {
              void runAttempt(attempt + 1);
            }, PENDING_POLL_MS);
            return;
          }
          setMessagesLoading(false);
        } catch (error) {
          if (conversationEpochRef.current !== options.epoch) return;
          showDingTalkNotice(
            "error",
            error instanceof WorkbenchApiError ? error.message : "读取消息失败。",
          );
          setMessagesLoading(false);
          setLoadingOlder(false);
        }
      };
      await runAttempt(0);
    },
  );

  const refreshStatus = useStableCallback(
    async (targetEnvId: string, forceAuth: boolean = false) => {
      const statusPromise = fetchDingTalkStatus(targetEnvId, forceAuth);
      const convPromise = forceAuth ? null : loadConversations(targetEnvId).catch(() => undefined);
      const recentsPromise = forceAuth ? null : loadRecents(targetEnvId, false);
      const next = await statusPromise;
      if (envIdRef.current !== targetEnvId) return next;
      setStatus(next);
      if (next.auth.authenticated) {
        if (convPromise) {
          await Promise.all([convPromise, recentsPromise ?? Promise.resolve()]);
        } else {
          await Promise.all([loadConversations(targetEnvId), loadRecents(targetEnvId, true)]);
        }
      }
      return next;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial DingTalk status and cleans up viewed state on unmount
  useEffect(() => {
    let active = true;
    const init = async () => {
      setLoading(true);
      setUnavailable(null);
      setConversationsLoaded(false);
      const resolved = await resolveWorkbenchLocalEnvironment(localEnvironmentId);
      if (!active) return;
      if (!resolved) {
        envIdRef.current = null;
        setEnvId(null);
        setUnavailable("钉钉工作台仅在运行 Sidecar 的本机环境可用。");
        setLoading(false);
        return;
      }
      envIdRef.current = resolved;
      setEnvId(resolved);
      try {
        await refreshStatus(resolved);
      } catch (error) {
        if (!active) return;
        setUnavailable(error instanceof WorkbenchApiError ? error.message : "读取钉钉状态失败。");
      }
      if (active) setLoading(false);
    };
    void init();
    return () => {
      active = false;
      conversationEpochRef.current += 1;
      if (convPollTimerRef.current !== null) {
        window.clearTimeout(convPollTimerRef.current);
        convPollTimerRef.current = null;
      }
      if (recentsPollTimerRef.current !== null) {
        window.clearTimeout(recentsPollTimerRef.current);
        recentsPollTimerRef.current = null;
      }
      if (msgPollTimerRef.current !== null) {
        window.clearTimeout(msgPollTimerRef.current);
        msgPollTimerRef.current = null;
      }
      if (confirmMarkAllTimerRef.current !== null) {
        window.clearTimeout(confirmMarkAllTimerRef.current);
        confirmMarkAllTimerRef.current = null;
      }
      const leavingEnv = envIdRef.current;
      const leavingConv = activeConvRef.current;
      if (leavingEnv && leavingConv) {
        void markDingTalkViewed(
          leavingEnv,
          leavingConv.conversationId,
          leavingConv.lastMessageAt,
          false,
        ).catch(() => undefined);
      }
      activeConvRef.current = null;
    };
  }, [localEnvironmentId, refreshStatus]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the sidecar status timer while dws install or device login is in progress
  useEffect(() => {
    if (!envId) return;
    if (!status?.dws.installing && status?.login.state !== "pending") return;
    let active = true;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const next = await fetchDingTalkStatus(envId, status.login.state === "pending");
          if (!active) return;
          setStatus(next);
          if (next.auth.authenticated) {
            await Promise.all([loadConversations(envId), loadRecents(envId, false)]);
          }
        } catch {
          // Keep polling on transient error.
        }
      })();
    }, 1_500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [envId, status?.dws.installing, status?.login.state, loadConversations, loadRecents]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs loaded and read conversation state to the sidebar @me badge store without extra network calls
  useEffect(() => {
    if (!envId || !status?.auth.authenticated || !conversationsLoaded) return;
    syncDingTalkAtMeFromConversations(conversations, envId);
  }, [conversations, conversationsLoaded, envId, status?.auth.authenticated]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to sidecar SSE push events for real-time conversation and active chat updates
  useEffect(() => {
    if (!envId || !status?.auth.authenticated || typeof EventSource === "undefined") return;
    const source = new EventSource(dingtalkStreamUrl(envId));
    const scheduleConversationRefresh = () => {
      if (sseConvTimerRef.current !== null) return;
      sseConvTimerRef.current = window.setTimeout(() => {
        sseConvTimerRef.current = null;
        if (envIdRef.current === envId) {
          void loadConversations(envId).catch(() => undefined);
          void loadRecents(envId, false);
        }
      }, 150);
    };
    const onUpdate = (event: Event) => {
      const raw = (event as MessageEvent<string>).data;
      let payload: { type?: string; conversationId?: string } | null = null;
      try {
        payload = JSON.parse(raw) as { type?: string; conversationId?: string };
      } catch {
        payload = null;
      }
      scheduleConversationRefresh();
      const activeId = activeConvRef.current?.conversationId ?? null;
      if (
        payload?.type === "message" &&
        payload.conversationId &&
        payload.conversationId === activeId
      ) {
        void loadMessages(envId, activeId, {
          epoch: conversationEpochRef.current,
          silent: true,
        }).catch(() => undefined);
      }
    };
    source.addEventListener("update", onUpdate);
    return () => {
      source.removeEventListener("update", onUpdate);
      source.close();
      if (sseConvTimerRef.current !== null) {
        window.clearTimeout(sseConvTimerRef.current);
        sseConvTimerRef.current = null;
      }
    };
  }, [envId, status?.auth.authenticated, loadConversations, loadMessages, loadRecents]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- periodically syncs unread conversations and the active chat as a fallback if SSE misses an event
  useEffect(() => {
    if (!envId || !status?.auth.authenticated) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadConversations(envId).catch(() => undefined);
      void loadRecents(envId, false);
      const activeId = activeConvRef.current?.conversationId ?? null;
      if (activeId) {
        void loadMessages(envId, activeId, {
          epoch: conversationEpochRef.current,
          silent: true,
        }).catch(() => undefined);
      }
    }, BACKGROUND_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [envId, status?.auth.authenticated, loadConversations, loadMessages, loadRecents]);

  const handleInstallDws = async () => {
    if (!envId) return;
    try {
      await startDingTalkDwsInstall(envId);
      await refreshStatus(envId);
      showDingTalkNotice("info", "已开始下载并校验 dws CLI…");
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "启动 dws 安装失败。",
      );
    }
  };

  const handleStartLogin = async () => {
    if (!envId) return;
    try {
      await startDingTalkLogin(envId);
      await refreshStatus(envId);
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "发起钉钉登录失败。",
      );
    }
  };

  const handleCancelLogin = async () => {
    if (!envId) return;
    try {
      await cancelDingTalkLogin(envId);
      await refreshStatus(envId);
    } catch {
      // Ignore cancel error.
    }
  };

  const handleSelectConversation = useStableCallback((conv: DingTalkConversationData) => {
    if (!envId) return;
    const previous = activeConvRef.current;
    if (previous && previous.conversationId !== conv.conversationId) {
      void markDingTalkViewed(envId, previous.conversationId, previous.lastMessageAt, false).catch(
        () => undefined,
      );
      setConversations((prev) =>
        prev.filter((item) => item.conversationId !== previous.conversationId),
      );
    }

    conversationEpochRef.current += 1;
    const epoch = conversationEpochRef.current;
    if (msgPollTimerRef.current !== null) {
      window.clearTimeout(msgPollTimerRef.current);
      msgPollTimerRef.current = null;
    }
    activeConvRef.current = {
      conversationId: conv.conversationId,
      lastMessageAt: conv.lastMessageAt ?? 0,
      hadUnread: conv.unreadCount > 0 || conv.atMe === true,
      latestRealMessageId: null,
      fallbackSynced: false,
    };
    stickToBottomRef.current = true;
    setSelectedId(conv.conversationId);
    setSelectedConversation({ ...conv, unreadCount: 0, atMe: false });
    setMessages([]);
    setLoadingOlder(false);
    setHasMore(false);
    setNextCursor(null);
    setMentionTrigger(null);
    setMentionIndex(0);
    setIsComposerDragOver(false);
    composerDragDepthRef.current = 0;
    setGroupMembers(membersCacheRef.current.get(conv.conversationId) ?? []);
    setConversations((prev) =>
      prev.map((item) =>
        item.conversationId === conv.conversationId
          ? { ...item, unreadCount: 0, atMe: false }
          : item,
      ),
    );
    void markDingTalkViewed(envId, conv.conversationId, conv.lastMessageAt ?? 0, true).catch(
      () => undefined,
    );
    void loadMessages(envId, conv.conversationId, { epoch });
    if (!conv.singleChat && !membersCacheRef.current.has(conv.conversationId)) {
      void fetchDingTalkMembers(envId, conv.conversationId)
        .then((res) => {
          if (res.available && res.members.length > 0) {
            membersCacheRef.current.set(conv.conversationId, res.members);
            if (activeConvRef.current?.conversationId === conv.conversationId) {
              setGroupMembers(res.members);
            }
          }
        })
        .catch(() => undefined);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies deep-linked conversationId from URL search params once authenticated
  useEffect(() => {
    const targetId = initialConversationId?.trim();
    if (!targetId || !envId || !status?.auth.authenticated) return;
    if (!conversationsLoaded && recentConversations.length === 0) return;
    if (appliedInitialConvRef.current === targetId) return;
    appliedInitialConvRef.current = targetId;
    const matched = conversations.find((item) => item.conversationId === targetId) ??
      recentConversations.find((item) => item.conversationId === targetId) ?? {
        conversationId: targetId,
        title: "",
        singleChat: false,
        unreadCount: 0,
        lastMessageAt: null,
        muted: false,
      };
    handleSelectConversation(matched);
  }, [
    conversations,
    conversationsLoaded,
    envId,
    handleSelectConversation,
    initialConversationId,
    recentConversations,
    status?.auth.authenticated,
  ]);

  const handleSearchSubmit = async () => {
    if (!envId) return;
    const q = searchText.trim();
    searchEpochRef.current += 1;
    const epoch = searchEpochRef.current;
    if (!q) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    try {
      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (searchEpochRef.current !== epoch) return;
        const res = await searchDingTalk(envId, q);
        if (searchEpochRef.current !== epoch) return;
        if (!res.pending) {
          setSearchResults(res.conversations);
          setSearching(false);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 350));
      }
      if (searchEpochRef.current !== epoch) return;
      showDingTalkNotice("error", "搜索超时，请重试。");
    } catch (error) {
      if (searchEpochRef.current !== epoch) return;
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "搜索失败。",
      );
    }
    if (searchEpochRef.current === epoch) {
      setSearching(false);
    }
  };

  const handleOpenAgents = async () => {
    if (!envId) return;
    setAgentsOpen(true);
    setAgentsLoading(true);
    try {
      const res = await fetchDingTalkAgents(envId, true);
      setAgents(res.agents);
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "读取智能体列表失败。",
      );
    }
    setAgentsLoading(false);
  };

  const handleSaveAgent = async (
    agent: DingTalkAgentData,
    patch: Partial<{
      enabled: boolean;
      replyScope: "group" | "direct";
      projectId: string | null;
      projectName: string | null;
      projectPath: string | null;
    }>,
  ) => {
    if (!envId) return;
    setSavingAgentId(agent.id);
    try {
      await saveDingTalkAgentSetting(envId, {
        id: agent.id,
        enabled: patch.enabled ?? agent.enabled,
        replyScope: patch.replyScope ?? agent.replyScope,
        projectId: patch.projectId !== undefined ? patch.projectId : agent.projectId,
        projectName: patch.projectName !== undefined ? patch.projectName : agent.projectName,
        projectPath: patch.projectPath !== undefined ? patch.projectPath : agent.projectPath,
      });
      const res = await fetchDingTalkAgents(envId, false);
      setAgents(res.agents);
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "保存智能体配置失败。",
      );
    }
    setSavingAgentId(null);
  };

  const handleOpenDispatch = async (msg: DingTalkMessageData) => {
    if (!envId) return;
    scoreEpochRef.current += 1;
    const epoch = scoreEpochRef.current;
    setDispatchMessage(msg);
    setDispatchMode("agent");
    setScoreResult(null);
    setSelectedAgents([]);
    setAgentExtraInstructions("");
    setDirectInstructions("");
    setDispatchIncludeLinkContent(false);
    setDirectReplyScope(selectedConversation?.singleChat ? "direct" : "group");
    const savedProjectId = readStoredString(DIRECT_PROJECT_STORAGE_KEY);
    const resolvedProjectId =
      (savedProjectId && localProjects.some((p) => p.id === savedProjectId)
        ? savedProjectId
        : null) ??
      (directProjectId && localProjects.some((p) => p.id === directProjectId)
        ? directProjectId
        : null) ??
      localProjects[0]?.id ??
      "";
    setDirectProjectId(resolvedProjectId);
    setScoring(true);
    try {
      const res = await scoreDingTalkDispatch(envId, msg.conversationId, msg.messageId);
      if (scoreEpochRef.current !== epoch) return;
      setScoreResult(res);
      if (res.suggestedAgentId) {
        setSelectedAgents([res.suggestedAgentId]);
      } else if (res.candidates.length === 0) {
        setDispatchMode("direct");
      }
    } catch (error) {
      if (scoreEpochRef.current !== epoch) return;
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "评分失败，请手动勾选智能体。",
      );
    }
    if (scoreEpochRef.current === epoch) {
      setScoring(false);
    }
  };

  const toggleAgentSelection = (agentId: string) => {
    setSelectedAgents((prev) =>
      prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId],
    );
  };

  const closeWebpagePreview = useStableCallback(() => {
    webpagePreviewEpochRef.current += 1;
    webpagePreviewAbortRef.current?.abort();
    webpagePreviewAbortRef.current = null;
    setWebpagePreview(null);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes lightbox or webpage preview modals on Escape regardless of focus
  useEffect(() => {
    if (!lightboxImage && !webpagePreview) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (lightboxImage) {
        setLightboxImage(null);
        return;
      }
      if (webpagePreview) {
        closeWebpagePreview();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [lightboxImage, webpagePreview, closeWebpagePreview]);

  const openWebpagePreview = async (target: DingTalkScrapeLinkTarget, refresh = false) => {
    if (!envId) return;
    webpagePreviewEpochRef.current += 1;
    const epoch = webpagePreviewEpochRef.current;
    webpagePreviewAbortRef.current?.abort();
    const controller = new AbortController();
    webpagePreviewAbortRef.current = controller;
    setWebpagePreview((prev) => ({
      target,
      loading: true,
      data: refresh && prev?.target.url === target.url ? prev.data : null,
      error: null,
    }));
    try {
      const res = await scrapeWorkbenchWebpage(envId, target.url, {
        refresh,
        signal: controller.signal,
      });
      if (webpagePreviewEpochRef.current !== epoch) return;
      setWebpagePreview({
        target,
        loading: false,
        data: res.webpage,
        error: null,
      });
    } catch (error) {
      if (webpagePreviewEpochRef.current !== epoch) return;
      setWebpagePreview((prev) => ({
        target,
        loading: false,
        data: prev?.target.url === target.url ? prev.data : null,
        error:
          error instanceof WorkbenchApiError ? error.message : "抓取网页正文失败，请稍后重试。",
      }));
    }
  };

  const handleCopyWebpageMarkdown = async () => {
    const markdown = webpagePreview?.data?.markdown;
    if (!markdown) return;
    try {
      await navigator.clipboard.writeText(markdown);
      showDingTalkNotice("success", "已复制网页正文。");
    } catch {
      showDingTalkNotice("error", "复制失败，请手动选中复制。");
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight webpage preview scrape and revokes local object URLs on unmount
  useEffect(() => {
    return () => {
      webpagePreviewAbortRef.current?.abort();
      for (const draft of Object.values(draftsByConvRef.current)) {
        for (const item of draft.images) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      }
      for (const previewUrl of Object.values(sentImagePreviewsRef.current)) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, []);

  const isWebpagePreviewOpen = webpagePreview !== null;
  const closeWebpagePreviewStable = useStableCallback(closeWebpagePreview);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for window Escape key while the webpage preview dialog is open
  useEffect(() => {
    if (!isWebpagePreviewOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeWebpagePreviewStable();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeWebpagePreviewStable, isWebpagePreviewOpen]);

  const dispatchPrimaryLink = dispatchMessage
    ? extractPrimaryDingTalkMessageLink(dispatchMessage)
    : null;

  const handleConfirmDispatch = async () => {
    if (!envId || !dispatchMessage) return;
    const isDirect = dispatchMode === "direct";
    const includeLinkContent = dispatchIncludeLinkContent && dispatchPrimaryLink !== null;
    if (isDirect) {
      if (!selectedDirectProject) {
        showDingTalkNotice("error", "请先选择工作项目。");
        return;
      }
      if (directInstructions.trim().length > MAX_TEMP_INSTRUCTIONS_LENGTH) {
        showDingTalkNotice("error", `临时指令不能超过 ${MAX_TEMP_INSTRUCTIONS_LENGTH} 字。`);
        return;
      }
    } else {
      if (selectedAgents.length === 0) return;
      if (agentExtraInstructions.trim().length > MAX_TEMP_INSTRUCTIONS_LENGTH) {
        showDingTalkNotice("error", `临时补充指令不能超过 ${MAX_TEMP_INSTRUCTIONS_LENGTH} 字。`);
        return;
      }
    }
    setDispatching(true);
    try {
      const prepared = isDirect
        ? await prepareDingTalkDispatch(
            envId,
            dispatchMessage.conversationId,
            dispatchMessage.messageId,
            [],
            {
              includeLinkContent,
              directDispatch: {
                projectId: selectedDirectProject!.id,
                projectName: selectedDirectProject!.title,
                instructions: directInstructions.trim() || null,
                replyScope: selectedConversation?.singleChat ? "direct" : directReplyScope,
              },
            },
          )
        : await prepareDingTalkDispatch(
            envId,
            dispatchMessage.conversationId,
            dispatchMessage.messageId,
            selectedAgents,
            {
              includeLinkContent,
              extraInstructions: agentExtraInstructions.trim() || null,
            },
          );
      const startedNames: string[] = [];
      const errors: string[] = [];
      for (const item of prepared.items) {
        if (!item.ok || !item.projectId || !item.prompt || !item.title) {
          errors.push(`${item.name}：${item.error ?? "配置不完整"}`);
          continue;
        }
        try {
          const threadId = item.threadId ? (item.threadId as ThreadId) : newThreadId();
          const messageId = newMessageId();
          const createdAt = new Date().toISOString();
          const modelSelection = isDirect
            ? (activeDirectModelSelection ??
              createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4"))
            : createModelSelection(
                ProviderInstanceId.make("codex"),
                item.model || "gpt-5.4",
                item.reasoningEffort
                  ? [{ id: "reasoningEffort", value: item.reasoningEffort }]
                  : undefined,
              );
          const targetDriver = resolveProviderDriverForInstance(
            modelSelection.instanceId,
            envProviders,
            envSettings,
          );
          const providerBlock = disallowedProviderSendBlock(targetDriver);
          if (providerBlock !== null) {
            errors.push(`${item.name}：${providerBlock}`);
            continue;
          }
          const turnResult = await startThreadTurn({
            environmentId: envId as EnvironmentId,
            input: {
              threadId,
              message: {
                messageId,
                role: "user",
                text: item.prompt,
                attachments: [],
              },
              modelSelection,
              titleSeed: item.title,
              runtimeMode: "full-access",
              interactionMode: "default",
              bootstrap: {
                createThread: {
                  projectId: item.projectId as ProjectId,
                  title: item.title,
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  createdAt,
                },
              },
              createdAt,
            },
          });
          if (turnResult._tag === "Failure") {
            errors.push(`${item.name}：创建 T3 会话失败`);
            continue;
          }
          startedNames.push(item.name);
          try {
            const track = await trackDingTalkDispatch(envId, {
              conversationId: dispatchMessage.conversationId,
              messageId: dispatchMessage.messageId,
              agentId: item.agentId,
              threadId,
              ...(item.replyScope ? { replyScope: item.replyScope } : {}),
              ...(item.projectName ? { projectName: item.projectName } : {}),
              agentName: item.name,
            });
            if (!track.cardSent && track.error) {
              errors.push(`${item.name}：${track.error}`);
            }
          } catch {
            // Sidecar pre-registered the threadId on prepare() and will still track & reply to DingTalk.
          }
        } catch (error) {
          errors.push(
            `${item.name}：${error instanceof WorkbenchApiError ? error.message : "派发失败"}`,
          );
        }
      }
      setDispatchMessage(null);
      if (selectedId) {
        void loadMessages(envId, selectedId, { epoch: conversationEpochRef.current, silent: true });
      }
      if (errors.length > 0 && startedNames.length === 0) {
        showDingTalkNotice("error", errors.join("；"));
      } else if (errors.length > 0) {
        showDingTalkNotice(
          "info",
          `已派发：${startedNames.join("、")}；部分提示：${errors.join("；")}`,
        );
      } else {
        showDingTalkNotice(
          "success",
          `已成功派发给 ${startedNames.join("、")}，进度将自动同步至钉钉卡片。`,
        );
      }
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "派发失败。",
      );
    }
    setDispatching(false);
  };

  const trimmedSearch = searchText.trim();
  const isLocalFiltering = !searching && searchResults === null && trimmedSearch.length > 0;
  const localFilteredConversations = isLocalFiltering
    ? filterLocalConversations(trimmedSearch, conversations, recentConversations)
    : [];
  const {
    primary: primaryUnread,
    mutedGroups,
    mutedUnreadTotal,
  } = splitUnreadConversations(conversations);
  const displayRecents = selectDisplayRecents(recentConversations, primaryUnread);
  const visibleRecents = recentsExpanded ? displayRecents : displayRecents.slice(0, 6);
  const visibleConversations = searchResults ?? conversations;
  const unreadConversationCount = conversations.filter(
    (conv) => conv.unreadCount > 0 || conv.atMe === true,
  ).length;
  const activeBadge = selectedConversation ? groupBadgeLabel(selectedConversation) : null;
  const orderedMessages = messages.slice().reverse();

  const handleToggleConversationMuted = async (conv: DingTalkConversationData) => {
    if (!envId || mutingId) return;
    const nextMuted = !conv.muted;
    setMutingId(conv.conversationId);
    try {
      const result = await setDingTalkConversationMuted(envId, {
        conversationId: conv.conversationId,
        muted: nextMuted,
      });
      const patchMuted = (list: readonly DingTalkConversationData[]) =>
        list.map((item) =>
          item.conversationId === conv.conversationId ? { ...item, muted: result.muted } : item,
        );
      setConversations(patchMuted);
      setRecentConversations(patchMuted);
      setSearchResults((prev) => (prev ? patchMuted(prev) : prev));
      setSelectedConversation((prev) =>
        prev && prev.conversationId === conv.conversationId
          ? { ...prev, muted: result.muted }
          : prev,
      );
      showDingTalkNotice("success", result.muted ? "已开启免打扰。" : "已取消免打扰。");
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "切换免打扰失败，请稍后重试。",
      );
    }
    setMutingId(null);
  };

  const cancelConfirmMarkAllRead = () => {
    if (confirmMarkAllTimerRef.current !== null) {
      window.clearTimeout(confirmMarkAllTimerRef.current);
      confirmMarkAllTimerRef.current = null;
    }
    setConfirmMarkAllRead(false);
  };

  const handleRequestMarkAllRead = () => {
    if (!envId || markingAllRead || unreadConversationCount === 0) return;
    setConfirmMarkAllRead(true);
    if (confirmMarkAllTimerRef.current !== null) {
      window.clearTimeout(confirmMarkAllTimerRef.current);
    }
    confirmMarkAllTimerRef.current = window.setTimeout(() => {
      confirmMarkAllTimerRef.current = null;
      setConfirmMarkAllRead(false);
    }, 5_000);
  };

  const handleConfirmMarkAllRead = async () => {
    if (!envId || markingAllRead) return;
    cancelConfirmMarkAllRead();
    setMarkingAllRead(true);
    try {
      const result = await markAllDingTalkRead(envId);
      const currentActiveId = activeConvRef.current?.conversationId ?? null;
      if (activeConvRef.current) {
        activeConvRef.current.hadUnread = false;
      }
      setConversations((prev) =>
        prev
          .filter((item) => item.conversationId === currentActiveId)
          .map((item) => ({ ...item, unreadCount: 0, atMe: false })),
      );
      setSelectedConversation((prev) => (prev ? { ...prev, unreadCount: 0, atMe: false } : prev));
      setSearchResults((prev) =>
        prev ? prev.map((item) => ({ ...item, unreadCount: 0, atMe: false })) : prev,
      );
      showDingTalkNotice(
        "success",
        result.clearedCount > 0
          ? `已将全部未读会话（${result.clearedCount} 个）同步标记为已读。`
          : "已同步清除全部钉钉会话未读红点。",
      );
      void loadConversations(envId).catch(() => undefined);
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "全部已读同步失败，请稍后重试。",
      );
    }
    setMarkingAllRead(false);
  };

  const handleMarkConversationRead = async (
    conversationId: string,
    row?: DingTalkConversationData,
  ) => {
    if (!envId || markingReadId || markingAllRead) return;
    setMarkingReadId(conversationId);
    const isSelected = selectedId === conversationId;
    const newestReal = isSelected ? latestRealMessage(messages) : null;
    const lastMessageAt =
      newestReal?.createdAt ??
      row?.lastMessageAt ??
      (isSelected ? (selectedConversation?.lastMessageAt ?? 0) : 0);
    try {
      const result = await markDingTalkRead(envId, {
        conversationId,
        ...(newestReal ? { messageId: newestReal.messageId } : {}),
        ...(lastMessageAt > 0 ? { lastMessageAt } : {}),
        force: true,
      });
      if (newestReal) {
        syncedReadRef.current.set(conversationId, newestReal.messageId);
      }
      if (activeConvRef.current?.conversationId === conversationId) {
        activeConvRef.current.hadUnread = false;
      }
      setConversations((prev) =>
        isSelected
          ? prev.map((item) =>
              item.conversationId === conversationId
                ? { ...item, unreadCount: 0, atMe: false }
                : item,
            )
          : prev.filter((item) => item.conversationId !== conversationId),
      );
      if (isSelected) {
        setSelectedConversation((prev) => (prev ? { ...prev, unreadCount: 0, atMe: false } : prev));
      }
      setSearchResults((prev) =>
        prev
          ? prev.map((item) =>
              item.conversationId === conversationId
                ? { ...item, unreadCount: 0, atMe: false }
                : item,
            )
          : prev,
      );
      showDingTalkNotice(
        "success",
        result.mode === "mark-read" ? "已同步标记该会话为已读。" : "已同步清除该会话未读红点。",
      );
    } catch (error) {
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "标记已读失败，请稍后重试。",
      );
    }
    setMarkingReadId(null);
  };

  const isGroupChat = selectedConversation !== null && !selectedConversation.singleChat;
  const mentionCandidates: readonly DingTalkMemberData[] = (() => {
    if (!isGroupChat || !mentionTrigger) return [];
    const byId = new Map<string, DingTalkMemberData>();
    for (const member of groupMembers) {
      if (member.openDingTalkId && member.name) {
        byId.set(member.openDingTalkId, member);
      }
    }
    for (const msg of messages) {
      if (!msg.mine && !msg.bot && msg.senderId && msg.senderName && !byId.has(msg.senderId)) {
        byId.set(msg.senderId, { openDingTalkId: msg.senderId, name: msg.senderName });
      }
    }
    const query = mentionTrigger.query.trim().toLocaleLowerCase();
    const list: DingTalkMemberData[] = [];
    if (!query || "所有人".includes(query) || "all".includes(query)) {
      list.push({ openDingTalkId: ALL_MENTION_ID, name: "所有人" });
    }
    for (const member of byId.values()) {
      if (!query || member.name.toLocaleLowerCase().includes(query)) {
        list.push(member);
      }
      if (list.length >= 12) break;
    }
    return list;
  })();

  const activeMentionIndex =
    mentionCandidates.length > 0 ? Math.min(mentionIndex, mentionCandidates.length - 1) : 0;

  const currentDraft = selectedId
    ? (draftsByConv[selectedId] ?? EMPTY_REPLY_DRAFT)
    : EMPTY_REPLY_DRAFT;
  const replyText = currentDraft.text;
  const pendingImages = currentDraft.images;
  const pendingFiles = currentDraft.files;
  const sendingReply = selectedId ? sendingByConv[selectedId] === true : false;
  const canSendReply =
    !sendingReply &&
    (replyText.trim().length > 0 || pendingImages.length > 0 || pendingFiles.length > 0);

  const updateConversationDraft = (
    conversationId: string,
    updater: (draft: ConversationReplyDraft) => ConversationReplyDraft,
  ) => {
    const prev = draftsByConvRef.current;
    const current = prev[conversationId] ?? EMPTY_REPLY_DRAFT;
    const nextDraft = updater(current);
    if (nextDraft === current) return;
    const next = { ...prev, [conversationId]: nextDraft };
    draftsByConvRef.current = next;
    setDraftsByConv(next);
  };

  const rememberSentImagePreview = (uploadId: string, previewUrl: string | undefined) => {
    if (!previewUrl) return;
    const key = `local-image:${uploadId}`;
    const prev = sentImagePreviewsRef.current;
    const entries = Object.entries(prev).filter(([existingKey, existingUrl]) => {
      if (existingKey === key) {
        if (existingUrl !== previewUrl) URL.revokeObjectURL(existingUrl);
        return false;
      }
      return true;
    });
    entries.push([key, previewUrl]);
    while (entries.length > MAX_SENT_IMAGE_PREVIEWS) {
      const evicted = entries.shift();
      if (evicted) URL.revokeObjectURL(evicted[1]);
    }
    const next = Object.fromEntries(entries);
    sentImagePreviewsRef.current = next;
    setSentImagePreviews(next);
  };

  const appendPendingFiles = (
    conversationId: string,
    incomingFiles: readonly File[],
    mode: "image" | "file" | "auto",
  ) => {
    if (!conversationId || incomingFiles.length === 0) return;
    const current = draftsByConvRef.current[conversationId] ?? EMPTY_REPLY_DRAFT;
    const candidateImages: File[] = [];
    const candidateFiles: File[] = [];
    let hasEmptyFile = false;
    let hasUnsupportedImage = false;
    let hasOversizedImage = false;
    let hasOversizedFile = false;

    for (const file of incomingFiles) {
      if (file.size === 0) {
        hasEmptyFile = true;
        continue;
      }
      const treatAsImage =
        mode === "image" ? true : mode === "file" ? false : isSupportedImageFile(file);
      if (treatAsImage) {
        if (!isSupportedImageFile(file)) {
          hasUnsupportedImage = true;
          continue;
        }
        if (file.size > MAX_PENDING_IMAGE_BYTES) {
          hasOversizedImage = true;
          continue;
        }
        candidateImages.push(file);
      } else {
        if (file.size > MAX_PENDING_FILE_BYTES) {
          hasOversizedFile = true;
          continue;
        }
        candidateFiles.push(file);
      }
    }

    const remainingImageSlots = Math.max(0, MAX_PENDING_IMAGES - current.images.length);
    const exceededImages = candidateImages.length > remainingImageSlots;
    const acceptedImages = candidateImages.slice(0, remainingImageSlots);

    const remainingFileSlots = Math.max(0, MAX_PENDING_FILES - current.files.length);
    const exceededFiles = candidateFiles.length > remainingFileSlots;
    const acceptedFiles = candidateFiles.slice(0, remainingFileSlots);

    if (acceptedImages.length > 0 || acceptedFiles.length > 0) {
      const nextImageItems: PendingAttachmentItem[] = acceptedImages.map((file) => {
        attachmentSeqRef.current += 1;
        return {
          localId: `att-${attachmentSeqRef.current}`,
          kind: "image",
          file,
          name: defaultImageFileName(file),
          sizeBytes: file.size,
          mimeType: file.type || "image/png",
          previewUrl: URL.createObjectURL(file),
        };
      });
      const nextFileItems: PendingAttachmentItem[] = acceptedFiles.map((file) => {
        attachmentSeqRef.current += 1;
        return {
          localId: `att-${attachmentSeqRef.current}`,
          kind: "file",
          file,
          name: file.name.trim() || "attachment.bin",
          sizeBytes: file.size,
          mimeType: file.type || "application/octet-stream",
        };
      });
      updateConversationDraft(conversationId, (draft) => ({
        ...draft,
        images: [...draft.images, ...nextImageItems],
        files: [...draft.files, ...nextFileItems],
      }));
    }

    if (exceededImages) {
      showDingTalkNotice("error", "单条消息最多发送 3 张图片，请分批发送");
    }
    if (exceededFiles) {
      showDingTalkNotice("error", "单次最多发送 10 个文件，请分批发送");
    }
    if (hasOversizedImage) {
      showDingTalkNotice("error", "单张图片不能超过 10 MiB");
    }
    if (hasOversizedFile) {
      showDingTalkNotice("error", "单个文件不能超过 50 MiB");
    }
    if (hasUnsupportedImage) {
      showDingTalkNotice("error", "仅支持 PNG、JPEG、GIF、WebP 格式图片");
    }
    if (hasEmptyFile) {
      showDingTalkNotice("error", "不能发送空文件");
    }
  };

  const handleRemovePendingAttachment = (conversationId: string, localId: string) => {
    if (sendingByConv[conversationId]) return;
    const current = draftsByConvRef.current[conversationId];
    if (!current) return;
    const target =
      current.images.find((item) => item.localId === localId) ??
      current.files.find((item) => item.localId === localId);
    if (!target) return;
    if (target.previewUrl) {
      if (lightboxImage?.src === target.previewUrl) {
        setLightboxImage(null);
      }
      URL.revokeObjectURL(target.previewUrl);
    }
    if (target.uploadId && envId) {
      void deleteDingTalkAttachment(envId, conversationId, target.uploadId).catch(() => undefined);
    }
    updateConversationDraft(conversationId, (draft) => ({
      ...draft,
      images: draft.images.filter((item) => item.localId !== localId),
      files: draft.files.filter((item) => item.localId !== localId),
    }));
  };

  const handleReplyChange = (value: string, caret: number) => {
    if (!selectedId) return;
    updateConversationDraft(selectedId, (draft) => ({ ...draft, text: value }));
    if (isGroupChat) {
      const nextTrigger = detectMentionTrigger(value, caret);
      setMentionTrigger(nextTrigger);
      if (nextTrigger) setMentionIndex(0);
    } else {
      setMentionTrigger(null);
    }
  };

  const handleInsertMention = (member: DingTalkMemberData) => {
    if (!selectedId || !mentionTrigger) return;
    const inserted = `@${member.name} `;
    const nextText =
      replyText.slice(0, mentionTrigger.start) + inserted + replyText.slice(mentionTrigger.end);
    const nextCaret = mentionTrigger.start + inserted.length;
    updateConversationDraft(selectedId, (draft) => ({
      ...draft,
      text: nextText,
      mentions:
        member.openDingTalkId !== ALL_MENTION_ID &&
        !draft.mentions.some((item) => item.openDingTalkId === member.openDingTalkId)
          ? [...draft.mentions, member]
          : draft.mentions,
    }));
    setMentionTrigger(null);
    setMentionIndex(0);
    window.requestAnimationFrame(() => {
      const input = replyInputRef.current;
      if (input) {
        input.focus();
        input.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleTriggerMentionButton = () => {
    const input = replyInputRef.current;
    const caret = input?.selectionStart ?? replyText.length;
    const prefix =
      caret > 0 && !/[\s，。！？,.:;；：()（）]/u.test(replyText[caret - 1] ?? "") ? " @" : "@";
    const nextText = replyText.slice(0, caret) + prefix + replyText.slice(caret);
    const nextCaret = caret + prefix.length;
    handleReplyChange(nextText, nextCaret);
    window.requestAnimationFrame(() => {
      if (input) {
        input.focus();
        input.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleReplyPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!selectedId || sendingReply) return;
    const pastedFiles = extractClipboardFiles(event.clipboardData);
    if (pastedFiles.length === 0) return;
    const plainText = event.clipboardData?.getData("text/plain") ?? "";
    if (!plainText) {
      event.preventDefault();
    }
    appendPendingFiles(selectedId, pastedFiles, "auto");
  };

  const handleComposerDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!selectedId || sendingReply) return;
    if (!event.dataTransfer?.types || !Array.from(event.dataTransfer.types).includes("Files")) {
      return;
    }
    event.preventDefault();
    composerDragDepthRef.current += 1;
    setIsComposerDragOver(true);
  };

  const handleComposerDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!selectedId || sendingReply) return;
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
    event.preventDefault();
  };

  const handleComposerDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!selectedId) return;
    event.preventDefault();
    composerDragDepthRef.current = Math.max(0, composerDragDepthRef.current - 1);
    if (composerDragDepthRef.current === 0) {
      setIsComposerDragOver(false);
    }
  };

  const handleComposerDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!selectedId || sendingReply) return;
    event.preventDefault();
    composerDragDepthRef.current = 0;
    setIsComposerDragOver(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      appendPendingFiles(selectedId, dropped, "auto");
    }
  };

  const handleSendReply = async () => {
    if (!envId || !selectedId || sendingByConv[selectedId]) return;
    const targetEnvId = envId;
    const targetConvId = selectedId;
    const targetIsGroup = isGroupChat;
    const draftSnapshot = draftsByConvRef.current[targetConvId] ?? EMPTY_REPLY_DRAFT;
    const trimmed = draftSnapshot.text.trim();
    const imagesSnapshot = draftSnapshot.images;
    const filesSnapshot = draftSnapshot.files;
    if (!trimmed && imagesSnapshot.length === 0 && filesSnapshot.length === 0) return;

    setSendingByConv((prev) => ({ ...prev, [targetConvId]: true }));
    const activeMentions = targetIsGroup
      ? draftSnapshot.mentions.filter((member) => trimmed.includes(`@${member.name}`))
      : [];
    const atAll = targetIsGroup && trimmed.includes("@所有人");

    const clearSending = () => {
      setSendingByConv((prev) => {
        if (!prev[targetConvId]) return prev;
        const next = { ...prev };
        delete next[targetConvId];
        return next;
      });
    };

    try {
      const imageUploadIds: string[] = [];
      const fileUploadIds: string[] = [];
      const imagePreviewByUploadId = new Map<string, string>();

      for (const img of imagesSnapshot) {
        if (img.uploadId) {
          imageUploadIds.push(img.uploadId);
          if (img.previewUrl) imagePreviewByUploadId.set(img.uploadId, img.previewUrl);
          continue;
        }
        let uploaded: { readonly uploadId: string };
        try {
          uploaded = await uploadDingTalkAttachment(targetEnvId, {
            conversationId: targetConvId,
            kind: "image",
            file: img.file,
            fileName: img.name,
            mimeType: img.mimeType,
          });
        } catch (error) {
          showDingTalkNotice(
            "error",
            `上传图片「${img.name}」失败：${error instanceof WorkbenchApiError ? error.message : "请稍后重试。"}`,
          );
          clearSending();
          return;
        }
        imageUploadIds.push(uploaded.uploadId);
        if (img.previewUrl) imagePreviewByUploadId.set(uploaded.uploadId, img.previewUrl);
        updateConversationDraft(targetConvId, (draft) => ({
          ...draft,
          images: draft.images.map((item) =>
            item.localId === img.localId ? { ...item, uploadId: uploaded.uploadId } : item,
          ),
        }));
      }

      for (const file of filesSnapshot) {
        if (file.uploadId) {
          fileUploadIds.push(file.uploadId);
          continue;
        }
        let uploaded: { readonly uploadId: string };
        try {
          uploaded = await uploadDingTalkAttachment(targetEnvId, {
            conversationId: targetConvId,
            kind: "file",
            file: file.file,
            fileName: file.name,
            mimeType: file.mimeType,
          });
        } catch (error) {
          showDingTalkNotice(
            "error",
            `上传文件「${file.name}」失败：${error instanceof WorkbenchApiError ? error.message : "请稍后重试。"}`,
          );
          clearSending();
          return;
        }
        fileUploadIds.push(uploaded.uploadId);
        updateConversationDraft(targetConvId, (draft) => ({
          ...draft,
          files: draft.files.map((item) =>
            item.localId === file.localId ? { ...item, uploadId: uploaded.uploadId } : item,
          ),
        }));
      }

      const result = await sendDingTalkMessage(targetEnvId, {
        conversationId: targetConvId,
        text: trimmed,
        mentions: activeMentions,
        atAll,
        ...(imageUploadIds.length > 0 ? { imageUploadIds } : {}),
        ...(fileUploadIds.length > 0 ? { fileUploadIds } : {}),
      });

      const sentImageIds = result.ok ? imageUploadIds : (result.sentImageUploadIds ?? []);
      const sentFileIds = result.ok ? fileUploadIds : (result.sentFileUploadIds ?? []);
      const sentImageSet = new Set(sentImageIds);
      const sentFileSet = new Set(sentFileIds);
      const clearText = result.ok || result.textSent === true;
      const expiredUploadIds = new Set(
        (result.failedItems ?? [])
          .filter((item) => item.errorCode === "invalid_upload" && item.uploadId)
          .map((item) => item.uploadId!),
      );

      for (const sentImageId of sentImageIds) {
        rememberSentImagePreview(sentImageId, imagePreviewByUploadId.get(sentImageId));
      }

      updateConversationDraft(targetConvId, (draft) => ({
        text: clearText ? "" : draft.text,
        mentions: clearText ? [] : draft.mentions,
        images: draft.images
          .filter((item) => !item.uploadId || !sentImageSet.has(item.uploadId))
          .map((item) =>
            item.uploadId && expiredUploadIds.has(item.uploadId)
              ? {
                  localId: item.localId,
                  kind: item.kind,
                  file: item.file,
                  name: item.name,
                  sizeBytes: item.sizeBytes,
                  mimeType: item.mimeType,
                  ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}),
                }
              : item,
          ),
        files: draft.files
          .filter((item) => !item.uploadId || !sentFileSet.has(item.uploadId))
          .map((item) =>
            item.uploadId && expiredUploadIds.has(item.uploadId)
              ? {
                  localId: item.localId,
                  kind: item.kind,
                  file: item.file,
                  name: item.name,
                  sizeBytes: item.sizeBytes,
                  mimeType: item.mimeType,
                }
              : item,
          ),
      }));

      if (activeConvRef.current?.conversationId === targetConvId) {
        if (clearText) {
          setMentionTrigger(null);
          setMentionIndex(0);
        }
        stickToBottomRef.current = true;
        void loadMessages(targetEnvId, targetConvId, { epoch: conversationEpochRef.current });
      }
      if (clearText || sentImageIds.length > 0 || sentFileIds.length > 0) {
        void loadRecents(targetEnvId, false);
      }

      if (!result.ok) {
        const failedNames = (result.failedItems ?? [])
          .map((item) => item.name)
          .filter((name): name is string => Boolean(name));
        showDingTalkNotice(
          "error",
          failedNames.length > 0
            ? `部分内容发送失败（${failedNames.join("、")}），失败项已保留，可重试。`
            : "部分内容发送失败，失败项已保留，可重试。",
        );
      }
    } catch (error) {
      if (error instanceof WorkbenchApiError && error.code === "invalid_upload") {
        updateConversationDraft(targetConvId, (draft) => ({
          ...draft,
          images: draft.images.map((item) => ({
            localId: item.localId,
            kind: item.kind,
            file: item.file,
            name: item.name,
            sizeBytes: item.sizeBytes,
            mimeType: item.mimeType,
            ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}),
          })),
          files: draft.files.map((item) => ({
            localId: item.localId,
            kind: item.kind,
            file: item.file,
            name: item.name,
            sizeBytes: item.sizeBytes,
            mimeType: item.mimeType,
          })),
        }));
      }
      showDingTalkNotice(
        "error",
        error instanceof WorkbenchApiError ? error.message : "发送钉钉消息失败。",
      );
    }
    clearSending();
  };

  const handleReplyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (mentionTrigger && mentionCandidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((prev) => (prev + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const picked = mentionCandidates[activeMentionIndex];
        if (picked) handleInsertMention(picked);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionTrigger(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSendReply();
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the message list scroll position to the newest message after DOM commit
  useLayoutEffect(() => {
    if (scrollToBottomSeq === 0 || !selectedId || !stickToBottomRef.current) return;
    scrollMessagesToBottom();
    const frameId = window.requestAnimationFrame(() => {
      if (stickToBottomRef.current) {
        scrollMessagesToBottom();
      }
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [selectedId, scrollToBottomSeq, scrollMessagesToBottom]);

  const handleMessagesScroll = (event: UIEvent<HTMLDivElement>) => {
    const container = event.currentTarget;
    stickToBottomRef.current =
      container.scrollHeight - container.scrollTop - container.clientHeight <= 80;
    if (!envId || !selectedId || !hasMore || !nextCursor || loadingOlder || messagesLoading) {
      return;
    }
    if (container.scrollTop <= TOP_LOAD_THRESHOLD_PX) {
      void loadMessages(envId, selectedId, {
        before: nextCursor,
        epoch: conversationEpochRef.current,
      });
    }
  };

  const renderConversationRow = (
    conv: DingTalkConversationData,
    options: {
      readonly showUnread?: boolean;
      readonly showPin?: boolean;
      readonly showMutedHint?: boolean;
      readonly timestamp?: number | null;
    } = {},
  ) => {
    const active = selectedId === conv.conversationId;
    const title = conv.title || (conv.singleChat ? "私聊" : "未命名群聊");
    const badge = groupBadgeLabel(conv);
    const showUnread = options.showUnread !== false;
    const hasUnread = showUnread && (conv.unreadCount > 0 || conv.atMe === true);
    const showMuteAction = !conv.singleChat;
    const displayTime = options.timestamp !== undefined ? options.timestamp : conv.lastMessageAt;
    return (
      <div key={conv.conversationId} className="group/conv relative flex items-center">
        <button
          type="button"
          className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-2.5 text-left transition-colors ${
            active ? "bg-primary/12 text-foreground" : "hover:bg-accent/60"
          }`}
          onMouseEnter={() => {
            if (envId) triggerPrefetch(envId, [conv.conversationId]);
          }}
          onClick={() => handleSelectConversation(conv)}
        >
          <div className="relative shrink-0">
            <div
              className={`flex size-9 items-center justify-center rounded-lg text-xs font-semibold ${avatarColorClass(
                conv.conversationId,
              )}`}
            >
              {avatarLabel(title, conv.singleChat)}
            </div>
            {showUnread && conv.unreadCount > 0 ? (
              <span
                className={`absolute -top-1.5 -right-1.5 inline-flex min-w-4.5 items-center justify-center rounded-full px-1 text-3xs font-semibold leading-4 ring-2 ring-background ${
                  conv.muted
                    ? "bg-muted-foreground/80 text-background"
                    : "bg-destructive text-primary-foreground"
                }`}
              >
                {conv.unreadCount > 99 ? "99+" : conv.unreadCount}
              </span>
            ) : null}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1">
                <span className="truncate text-sm font-medium text-foreground">{title}</span>
                {options.showPin && conv.pinned ? (
                  <PinIcon aria-label="已置顶" className="size-3 shrink-0 text-primary/80" />
                ) : null}
                {options.showMutedHint && conv.muted ? (
                  <BellOffIcon
                    aria-label="已免打扰"
                    className="size-3 shrink-0 text-muted-foreground/80"
                  />
                ) : null}
                {badge ? (
                  <span className="shrink-0 rounded border border-primary/35 bg-primary/8 px-1 py-0 text-2xs leading-4 text-primary">
                    {badge}
                  </span>
                ) : null}
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {formatConversationTime(displayTime)}
              </span>
            </div>
            {showUnread && conv.atMe ? (
              <div className="mt-1 flex items-center">
                <span className="inline-flex rounded bg-warning/15 px-1.5 py-0 text-2xs font-medium leading-4 text-warning">
                  @我
                </span>
              </div>
            ) : null}
          </div>
        </button>
        {showMuteAction || hasUnread ? (
          <div className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover/conv:opacity-100">
            {showMuteAction ? (
              <button
                type="button"
                aria-label={conv.muted ? `取消「${title}」免打扰` : `将「${title}」设为免打扰`}
                disabled={mutingId === conv.conversationId}
                className="inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-card/95 text-muted-foreground shadow-2xs hover:border-primary/40 hover:text-primary disabled:opacity-50"
                onClick={(event) => {
                  event.stopPropagation();
                  void handleToggleConversationMuted(conv);
                }}
              >
                {mutingId === conv.conversationId ? (
                  <Spinner size="xs" aria-hidden="true" />
                ) : conv.muted ? (
                  <BellIcon className="size-3.5" />
                ) : (
                  <BellOffIcon className="size-3.5" />
                )}
              </button>
            ) : null}
            {hasUnread ? (
              <button
                type="button"
                aria-label={`标记「${title}」已读`}
                disabled={markingReadId === conv.conversationId || markingAllRead}
                className="inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-card/95 text-muted-foreground shadow-2xs hover:border-primary/40 hover:text-primary disabled:opacity-50"
                onClick={(event) => {
                  event.stopPropagation();
                  void handleMarkConversationRead(conv.conversationId, conv);
                }}
              >
                {markingReadId === conv.conversationId ? (
                  <Spinner size="xs" aria-hidden="true" />
                ) : (
                  <CheckIcon className="size-3.5" />
                )}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" aria-hidden="true" />
            <span>正在连接本机钉钉工作台…</span>
          </div>
        ) : unavailable ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {unavailable}
          </div>
        ) : !status?.dws.installed ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-6 shadow-xs">
              <h2 className="text-base font-semibold">安装钉钉 dws CLI</h2>
              <p className="text-sm text-muted-foreground">
                钉钉工作台需要本机 dws CLI（{status?.dws.expectedVersion ?? "v1.0.68"}
                ），下载后将自动校验 SHA-256。
              </p>
              {status?.dws.installError ? (
                <p className="text-xs text-destructive">上次安装失败：{status.dws.installError}</p>
              ) : null}
              <Button disabled={status?.dws.installing} onClick={() => void handleInstallDws()}>
                {status?.dws.installing
                  ? status.dws.totalBytes
                    ? `下载中 ${formatBytes(status.dws.downloadedBytes)} / ${formatBytes(status.dws.totalBytes)}`
                    : "正在下载 dws…"
                  : "安装 dws CLI"}
              </Button>
            </div>
          </div>
        ) : !status.auth.authenticated ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-6 shadow-xs">
              <h2 className="text-base font-semibold">登录钉钉账号</h2>
              <p className="text-sm text-muted-foreground">
                通过设备码完成本机 dws 登录，登录态仅保存在本机，工作台不会持久化消息正文。
              </p>
              {status.login.state === "pending" ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
                  {status.login.userCode ? (
                    <div className="text-sm">
                      设备码：
                      <span className="font-mono font-semibold">{status.login.userCode}</span>
                    </div>
                  ) : null}
                  {status.login.verificationUri ? (
                    <a
                      href={status.login.verificationUri}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 break-all text-sm text-primary underline underline-offset-4"
                    >
                      打开钉钉授权页
                      <ExternalLinkIcon className="size-3.5 shrink-0" />
                    </a>
                  ) : null}
                  <div className="flex justify-end">
                    <Button size="xs" variant="ghost" onClick={() => void handleCancelLogin()}>
                      取消登录
                    </Button>
                  </div>
                </div>
              ) : (
                <Button onClick={() => void handleStartLogin()}>发起钉钉登录</Button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            {/* Left column: native DingTalk conversation list */}
            <aside className="flex w-76 shrink-0 flex-col border-r border-border/80 bg-card/40">
              <div className="flex h-13 shrink-0 items-center gap-1.5 border-b border-border/70 px-3">
                <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-input bg-background px-2">
                  {searching ? (
                    <Spinner size="xs" aria-hidden="true" className="shrink-0" />
                  ) : (
                    <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <input
                    type="text"
                    className="w-full min-w-0 bg-transparent py-1.5 text-xs leading-4 text-foreground outline-none placeholder:text-muted-foreground"
                    value={searchText}
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setSearchText(nextValue);
                      if (!nextValue.trim()) {
                        searchEpochRef.current += 1;
                        setSearching(false);
                        setSearchResults(null);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void handleSearchSubmit();
                    }}
                    placeholder="搜索群聊或联系人"
                  />
                  {searchText ? (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        searchEpochRef.current += 1;
                        setSearchText("");
                        setSearching(false);
                        setSearchResults(null);
                      }}
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  ) : null}
                </div>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="刷新会话"
                  disabled={searching}
                  onClick={() => {
                    if (searchText.trim()) {
                      void handleSearchSubmit();
                    } else if (envId) {
                      void refreshStatus(envId, true);
                    }
                  }}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="智能体配置"
                  onClick={() => void handleOpenAgents()}
                >
                  <Settings2Icon className="size-3.5" />
                </Button>
              </div>

              <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-muted-foreground">
                <span className="shrink-0 font-medium text-foreground/80">
                  {searching
                    ? "正在搜索…"
                    : searchResults
                      ? `搜索结果（${visibleConversations.length}）`
                      : isLocalFiltering
                        ? `本地匹配（${localFilteredConversations.length}）`
                        : "未读消息"}
                </span>
                <div className="flex items-center gap-1.5">
                  {searching ? (
                    <span className="inline-flex items-center gap-1 text-primary">
                      <Spinner size="xs" aria-hidden="true" />
                      搜索中
                    </span>
                  ) : conversationsPending ? (
                    <span className="inline-flex items-center gap-1">
                      <Spinner size="xs" aria-hidden="true" />
                      同步中
                    </span>
                  ) : null}
                  {isLocalFiltering ? (
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => void handleSearchSubmit()}
                    >
                      搜索全部
                    </Button>
                  ) : !searching && !searchResults ? (
                    confirmMarkAllRead ? (
                      <div className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={markingAllRead}
                          onClick={() => void handleConfirmMarkAllRead()}
                        >
                          确认已读
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={markingAllRead}
                          onClick={cancelConfirmMarkAllRead}
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        aria-label="全部已读"
                        disabled={unreadConversationCount === 0 || markingAllRead}
                        onClick={handleRequestMarkAllRead}
                      >
                        {markingAllRead ? (
                          <Spinner size="xs" aria-hidden="true" className="mr-1" />
                        ) : (
                          <CheckCheckIcon className="mr-1 size-3.5" />
                        )}
                        {markingAllRead ? "同步中…" : "全部已读"}
                      </Button>
                    )
                  ) : null}
                </div>
              </div>

              <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-2">
                {searching ? (
                  <div className="flex flex-col items-center justify-center gap-2 px-3 py-10 text-center text-xs text-muted-foreground">
                    <Spinner size="sm" aria-hidden="true" />
                    <span>正在搜索群聊、联系人和消息…</span>
                  </div>
                ) : searchResults ? (
                  visibleConversations.length === 0 ? (
                    <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                      没有匹配的会话
                    </div>
                  ) : (
                    visibleConversations.map((conv) =>
                      renderConversationRow(conv, { showPin: true, showMutedHint: true }),
                    )
                  )
                ) : isLocalFiltering ? (
                  localFilteredConversations.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-xs text-muted-foreground">
                      <span>本地未匹配，按回车搜索钉钉</span>
                      <Button size="xs" variant="outline" onClick={() => void handleSearchSubmit()}>
                        搜索全部
                      </Button>
                    </div>
                  ) : (
                    <>
                      {localFilteredConversations.map((conv) =>
                        renderConversationRow(conv, { showPin: true, showMutedHint: true }),
                      )}
                      <div className="pt-1 text-center">
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          onClick={() => void handleSearchSubmit()}
                        >
                          按回车搜索全部群聊与联系人
                        </Button>
                      </div>
                    </>
                  )
                ) : (
                  <>
                    {primaryUnread.length === 0 ? (
                      <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                        {conversationsPending
                          ? "正在同步钉钉未读会话…"
                          : mutedGroups.length > 0
                            ? "暂无提醒未读"
                            : displayRecents.length > 0
                              ? "暂无未读会话"
                              : "暂无未读会话，可在上方搜索群聊或联系人"}
                      </div>
                    ) : (
                      primaryUnread.map((conv) => renderConversationRow(conv))
                    )}

                    {mutedGroups.length > 0 ? (
                      <div className="pt-1.5" data-dingtalk-muted-section="">
                        <button
                          type="button"
                          aria-expanded={mutedGroupsExpanded}
                          data-dingtalk-muted-toggle=""
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                          onClick={() => setMutedGroupsExpanded((prev) => !prev)}
                        >
                          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                            {mutedGroupsExpanded ? (
                              <ChevronDownIcon className="size-3.5 shrink-0" />
                            ) : (
                              <ChevronRightIcon className="size-3.5 shrink-0" />
                            )}
                            <BellOffIcon className="size-3.5 shrink-0" />
                            <span className="truncate">免打扰群聊</span>
                            <span className="rounded-full bg-muted px-1.5 py-0 text-2xs leading-4 tabular-nums">
                              {mutedGroups.length}
                            </span>
                          </span>
                          {mutedUnreadTotal > 0 ? (
                            <span className="shrink-0 text-2xs tabular-nums">
                              {mutedUnreadTotal > 99 ? "99+" : mutedUnreadTotal} 未读
                            </span>
                          ) : null}
                        </button>
                        {mutedGroupsExpanded ? (
                          <div className="mt-1 space-y-1" data-dingtalk-muted-list="">
                            {mutedGroups.map((conv) => renderConversationRow(conv))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {displayRecents.length > 0 ? (
                      <div
                        className="mt-2 border-t border-border/60 pt-2"
                        data-dingtalk-recents-section=""
                      >
                        <div className="flex items-center justify-between gap-2 px-1 pb-1 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground/80">最近发过</span>
                          {displayRecents.length > 6 ? (
                            <button
                              type="button"
                              className="text-2xs text-muted-foreground hover:text-foreground"
                              onClick={() => setRecentsExpanded((prev) => !prev)}
                            >
                              {recentsExpanded ? "收起" : `展开全部（${displayRecents.length}）`}
                            </button>
                          ) : null}
                        </div>
                        <div className="space-y-1">
                          {visibleRecents.map((conv) =>
                            renderConversationRow(conv, {
                              showUnread: false,
                              showPin: true,
                              showMutedHint: true,
                              timestamp: conv.lastSentAt ?? conv.lastMessageAt,
                            }),
                          )}
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 px-3 py-2 text-xs text-muted-foreground">
                <span className="truncate">
                  {status.auth.userName ?? "已登录"}
                  {status.auth.corpName ? ` · ${status.auth.corpName}` : ""}
                </span>
                <span className="inline-flex shrink-0 items-center gap-1.5">
                  <span
                    className={`size-1.5 rounded-full ${
                      status.events.running ? "bg-success" : "bg-warning"
                    }`}
                  />
                  {status.events.running ? "实时" : "等待"}
                </span>
              </div>
            </aside>

            {/* Right column: native DingTalk chat stream */}
            <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
              {!selectedId ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                  <MessageSquareIcon className="size-8 opacity-30" />
                  <span>从左侧选择一个会话查看消息，悬停消息可派发给智能体</span>
                </div>
              ) : (
                <>
                  <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-background px-5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div
                        className={`flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${avatarColorClass(
                          selectedId,
                        )}`}
                      >
                        {avatarLabel(
                          selectedConversation?.title || "钉钉",
                          selectedConversation?.singleChat === true,
                        )}
                      </div>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <h1 className="truncate text-sm font-semibold text-foreground">
                          {selectedConversation?.title || "钉钉会话"}
                        </h1>
                        {selectedConversation?.memberCount ? (
                          <span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground">
                            <UsersIcon className="size-3" />
                            {selectedConversation.memberCount}
                          </span>
                        ) : null}
                        {activeBadge ? (
                          <span className="shrink-0 rounded border border-primary/35 bg-primary/8 px-1.5 py-0 text-xs leading-4 text-primary">
                            {activeBadge}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="xs"
                        variant={selectedConversation?.muted ? "secondary" : "ghost"}
                        className="shrink-0"
                        data-dingtalk-header-mute=""
                        disabled={!selectedConversation || mutingId === selectedId}
                        onClick={() => {
                          if (selectedConversation) {
                            void handleToggleConversationMuted(selectedConversation);
                          }
                        }}
                      >
                        {mutingId === selectedId ? (
                          <Spinner size="xs" aria-hidden="true" className="mr-1" />
                        ) : selectedConversation?.muted ? (
                          <BellIcon className="mr-1 size-3.5" />
                        ) : (
                          <BellOffIcon className="mr-1 size-3.5" />
                        )}
                        {selectedConversation?.muted ? "取消免打扰" : "免打扰"}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        className="shrink-0"
                        disabled={markingReadId === selectedId || markingAllRead}
                        onClick={() => void handleMarkConversationRead(selectedId)}
                      >
                        {markingReadId === selectedId ? (
                          <Spinner size="xs" aria-hidden="true" className="mr-1" />
                        ) : (
                          <CheckIcon className="mr-1 size-3.5" />
                        )}
                        {markingReadId === selectedId ? "同步中…" : "标记已读"}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        className="shrink-0"
                        onClick={() => void handleOpenAgents()}
                      >
                        <Settings2Icon className="mr-1 size-3.5" />
                        智能体配置
                      </Button>
                    </div>
                  </header>

                  <div
                    ref={messagesContainerRef}
                    onScroll={handleMessagesScroll}
                    className="flex-1 overflow-x-hidden overflow-y-auto bg-muted/20 px-5 py-4 dark:bg-background"
                  >
                    <div className="flex w-full min-w-0 flex-col">
                      {loadingOlder ? (
                        <div className="mb-3 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                          <Spinner size="xs" aria-hidden="true" />
                          <span>正在加载更早消息…</span>
                        </div>
                      ) : !hasMore && orderedMessages.length > 0 ? (
                        <div className="mb-3 text-center text-xs text-muted-foreground/75">
                          已加载全部历史消息
                        </div>
                      ) : null}

                      {messagesLoading && orderedMessages.length === 0 ? (
                        <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                          <Spinner size="sm" aria-hidden="true" />
                          <span>正在加载消息…</span>
                        </div>
                      ) : orderedMessages.length === 0 ? (
                        <div className="py-12 text-center text-xs text-muted-foreground">
                          暂无消息
                        </div>
                      ) : (
                        orderedMessages.map((msg, index) => {
                          const prev = index > 0 ? (orderedMessages[index - 1] ?? null) : null;
                          const currentDay = dayKeyOf(msg.createdAt);
                          const showDateDivider =
                            currentDay !== "" && currentDay !== dayKeyOf(prev?.createdAt ?? null);
                          const sameSender =
                            prev !== null &&
                            !showDateDivider &&
                            prev.mine === msg.mine &&
                            (prev.senderId ?? prev.senderName) === (msg.senderId ?? msg.senderName);
                          const withinGroupWindow =
                            sameSender &&
                            prev !== null &&
                            Math.abs((msg.createdAt || 0) - (prev.createdAt || 0)) <=
                              GROUP_WINDOW_MS;
                          const resources = msg.resources ?? [];
                          const imageResources = resources.filter((r) => r.kind === "image");
                          const fileResources = resources.filter((r) => r.kind === "file");
                          const pureImages =
                            imageResources.length > 0 &&
                            fileResources.length === 0 &&
                            !msg.text &&
                            !msg.card &&
                            !msg.cardTitle &&
                            !msg.quotedMessage;
                          const hasVisibleContent =
                            Boolean(msg.text) ||
                            Boolean(msg.card) ||
                            Boolean(msg.cardTitle) ||
                            Boolean(msg.quotedMessage) ||
                            resources.length > 0;
                          const copyableText = extractCopyableDingTalkMessageText(msg);

                          return (
                            <div key={msg.messageId} className="min-w-0">
                              {showDateDivider ? (
                                <div className="my-4 flex justify-center">
                                  <span className="rounded-full bg-muted/80 px-3 py-0.5 text-xs text-muted-foreground">
                                    {formatDateDivider(msg.createdAt)}
                                  </span>
                                </div>
                              ) : null}

                              <div
                                className={`group flex min-w-0 items-start gap-2.5 ${
                                  msg.mine ? "flex-row-reverse" : ""
                                } ${
                                  index === 0 || showDateDivider
                                    ? ""
                                    : withinGroupWindow
                                      ? "mt-1"
                                      : "mt-4"
                                }`}
                              >
                                {withinGroupWindow ? (
                                  <div className="w-8 shrink-0" aria-hidden="true" />
                                ) : (
                                  <div
                                    className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${avatarColorClass(
                                      msg.senderId ?? msg.senderName,
                                    )}`}
                                  >
                                    {avatarLabel(msg.senderName, true)}
                                  </div>
                                )}

                                <div
                                  className={`flex min-w-0 max-w-[min(78%,44rem)] flex-col ${
                                    msg.mine ? "items-end" : "items-start"
                                  }`}
                                >
                                  {!withinGroupWindow ? (
                                    <div
                                      className={`mb-1 flex items-center gap-2 text-xs text-muted-foreground ${
                                        msg.mine ? "flex-row-reverse" : ""
                                      }`}
                                    >
                                      <span className="font-medium text-foreground/80">
                                        {msg.senderName}
                                      </span>
                                      <span>{formatMessageTime(msg.createdAt)}</span>
                                      <button
                                        type="button"
                                        aria-label="派发智能体"
                                        className="pointer-events-none inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border/80 bg-card/95 px-2 py-0.5 text-xs text-muted-foreground opacity-0 shadow-2xs transition-opacity hover:border-primary/40 hover:text-primary focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
                                        onClick={() => void handleOpenDispatch(msg)}
                                      >
                                        <SendIcon className="size-3" />
                                        派发智能体
                                      </button>
                                    </div>
                                  ) : null}

                                  <div
                                    className={`inline-flex max-w-full items-end gap-1.5 ${
                                      msg.mine ? "flex-row-reverse" : ""
                                    }`}
                                  >
                                    <div
                                      className={`relative inline-flex min-w-0 max-w-full ${
                                        msg.mine ? "justify-end" : "justify-start"
                                      }`}
                                    >
                                      {withinGroupWindow ? (
                                        <button
                                          type="button"
                                          aria-label="派发智能体"
                                          className={`pointer-events-none absolute -top-3 z-10 inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border/80 bg-card/95 px-2 py-0.5 text-xs text-muted-foreground opacity-0 shadow-xs backdrop-blur-xs transition-opacity hover:border-primary/40 hover:text-primary focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 ${
                                            msg.mine ? "right-1" : "left-1"
                                          }`}
                                          onClick={() => void handleOpenDispatch(msg)}
                                        >
                                          <SendIcon className="size-3" />
                                          派发智能体
                                        </button>
                                      ) : null}
                                      {pureImages ? (
                                        <div className="flex flex-wrap gap-1.5">
                                          {imageResources.map((resource) => {
                                            const imgKey = `${msg.messageId}:${resource.resourceId}`;
                                            const broken = failedImages[imgKey] === true;
                                            const isLocal = resource.resourceIdType === "local";
                                            const src = isLocal
                                              ? (sentImagePreviews[resource.resourceId] ?? null)
                                              : envId
                                                ? dingtalkMediaUrl({
                                                    environmentId: envId,
                                                    conversationId: msg.conversationId,
                                                    messageId: msg.messageId,
                                                    resourceId: resource.resourceId,
                                                    resourceIdType: resource.resourceIdType,
                                                    name: resource.name,
                                                  })
                                                : null;
                                            if (!src || broken) {
                                              return (
                                                <span
                                                  key={imgKey}
                                                  className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-card px-2.5 py-1.5 text-xs text-muted-foreground"
                                                >
                                                  <ImageIcon className="size-3.5" />
                                                  {resource.name || "图片"}
                                                </span>
                                              );
                                            }
                                            return (
                                              <button
                                                key={imgKey}
                                                type="button"
                                                className="block overflow-hidden rounded-xl border border-border/60 bg-card transition-opacity hover:opacity-95"
                                                onClick={() =>
                                                  setLightboxImage({
                                                    src,
                                                    alt: resource.name || "钉钉图片",
                                                  })
                                                }
                                              >
                                                <img
                                                  src={src}
                                                  alt={resource.name || "钉钉图片"}
                                                  loading="lazy"
                                                  className="max-h-56 max-w-xs object-contain"
                                                  onLoad={() => {
                                                    if (stickToBottomRef.current) {
                                                      scrollMessagesToBottom();
                                                    }
                                                  }}
                                                  onError={() =>
                                                    setFailedImages((prevFailed) => ({
                                                      ...prevFailed,
                                                      [imgKey]: true,
                                                    }))
                                                  }
                                                />
                                              </button>
                                            );
                                          })}
                                        </div>
                                      ) : (
                                        <div
                                          className={`min-w-0 max-w-full rounded-xl px-3.5 py-2.5 text-sm leading-6 ${
                                            msg.mine
                                              ? "rounded-tr-sm border border-primary/25 bg-primary/12 text-foreground"
                                              : "rounded-tl-sm border border-border/60 bg-card text-foreground shadow-2xs"
                                          }`}
                                        >
                                          {msg.quotedMessage ? (
                                            <div className="mb-2 min-w-0 rounded-lg border-l-2 border-primary/50 bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">
                                              <div className="font-medium text-foreground/80">
                                                {msg.quotedMessage.senderName}：
                                              </div>
                                              <div className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                                                {normalizeDuplicateMentions(msg.quotedMessage.text)}
                                              </div>
                                            </div>
                                          ) : null}
                                          <DingTalkMessageBody
                                            card={msg.card}
                                            cardTitle={msg.cardTitle}
                                            text={msg.text}
                                            format={msg.format}
                                            onScrapeLink={
                                              envId
                                                ? (target) => void openWebpagePreview(target, false)
                                                : undefined
                                            }
                                          />
                                          {imageResources.length > 0 ? (
                                            <div
                                              className={`flex flex-wrap gap-1.5 ${
                                                msg.text || msg.card || msg.cardTitle ? "mt-2" : ""
                                              }`}
                                            >
                                              {imageResources.map((resource) => {
                                                const imgKey = `${msg.messageId}:${resource.resourceId}`;
                                                const broken = failedImages[imgKey] === true;
                                                const isLocal = resource.resourceIdType === "local";
                                                const src = isLocal
                                                  ? (sentImagePreviews[resource.resourceId] ?? null)
                                                  : envId
                                                    ? dingtalkMediaUrl({
                                                        environmentId: envId,
                                                        conversationId: msg.conversationId,
                                                        messageId: msg.messageId,
                                                        resourceId: resource.resourceId,
                                                        resourceIdType: resource.resourceIdType,
                                                        name: resource.name,
                                                      })
                                                    : null;
                                                if (!src || broken) {
                                                  return (
                                                    <span
                                                      key={imgKey}
                                                      className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground"
                                                    >
                                                      <ImageIcon className="size-3" />
                                                      {resource.name || "图片"}
                                                    </span>
                                                  );
                                                }
                                                return (
                                                  <button
                                                    key={imgKey}
                                                    type="button"
                                                    className="block overflow-hidden rounded-lg border border-border/60 bg-background"
                                                    onClick={() =>
                                                      setLightboxImage({
                                                        src,
                                                        alt: resource.name || "钉钉图片",
                                                      })
                                                    }
                                                  >
                                                    <img
                                                      src={src}
                                                      alt={resource.name || "钉钉图片"}
                                                      loading="lazy"
                                                      className="max-h-48 max-w-xs object-contain"
                                                      onLoad={() => {
                                                        if (stickToBottomRef.current) {
                                                          scrollMessagesToBottom();
                                                        }
                                                      }}
                                                      onError={() =>
                                                        setFailedImages((prevFailed) => ({
                                                          ...prevFailed,
                                                          [imgKey]: true,
                                                        }))
                                                      }
                                                    />
                                                  </button>
                                                );
                                              })}
                                            </div>
                                          ) : null}
                                          {fileResources.length > 0 ? (
                                            <div
                                              className={`flex flex-col gap-1.5 ${
                                                msg.text ||
                                                msg.card ||
                                                msg.cardTitle ||
                                                imageResources.length > 0
                                                  ? "mt-2"
                                                  : ""
                                              }`}
                                            >
                                              {fileResources.map((resource) => {
                                                const isLocal = resource.resourceIdType === "local";
                                                const href =
                                                  !isLocal && envId
                                                    ? dingtalkMediaUrl({
                                                        environmentId: envId,
                                                        conversationId: msg.conversationId,
                                                        messageId: msg.messageId,
                                                        resourceId: resource.resourceId,
                                                        resourceIdType: resource.resourceIdType,
                                                        name: resource.name,
                                                        download: true,
                                                      })
                                                    : null;
                                                return (
                                                  <div
                                                    key={`${msg.messageId}:${resource.resourceId}`}
                                                    className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-xs"
                                                  >
                                                    <div className="flex min-w-0 items-center gap-2">
                                                      <FileTextIcon className="size-4 shrink-0 text-primary" />
                                                      <div className="min-w-0">
                                                        <div className="truncate font-medium text-foreground">
                                                          {resource.name || "附件"}
                                                        </div>
                                                        {resource.sizeBytes ? (
                                                          <div className="text-2xs text-muted-foreground">
                                                            {formatBytes(resource.sizeBytes)}
                                                          </div>
                                                        ) : null}
                                                      </div>
                                                    </div>
                                                    {href ? (
                                                      <a
                                                        href={href}
                                                        download={resource.name || true}
                                                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground hover:bg-accent"
                                                      >
                                                        <DownloadIcon className="size-3" />
                                                        下载
                                                      </a>
                                                    ) : isLocal ? (
                                                      <span className="shrink-0 text-xs text-muted-foreground">
                                                        已发送
                                                      </span>
                                                    ) : null}
                                                  </div>
                                                );
                                              })}
                                            </div>
                                          ) : null}
                                          {!hasVisibleContent ? (
                                            <div className="text-xs text-muted-foreground">
                                              [非文本消息，请在钉钉客户端查看]
                                            </div>
                                          ) : null}
                                        </div>
                                      )}
                                    </div>
                                    {copyableText ? (
                                      <DingTalkMessageCopyButton text={copyableText} />
                                    ) : null}
                                  </div>

                                  {(msg.reactions && msg.reactions.length > 0) ||
                                  (msg.dispatchedAgents && msg.dispatchedAgents.length > 0) ? (
                                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                      {msg.reactions?.map((reaction) => (
                                        <span
                                          key={reaction.emoji}
                                          className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-card px-2 py-0.5 text-xs text-muted-foreground"
                                        >
                                          <span>{reaction.emoji}</span>
                                          <span>{reaction.count}</span>
                                        </span>
                                      ))}
                                      {msg.dispatchedAgents?.map((mark) => (
                                        <Link
                                          key={`${mark.agentId}-${mark.threadId}`}
                                          to="/$environmentId/$threadId"
                                          params={{
                                            environmentId: envId ?? "",
                                            threadId: mark.threadId,
                                          }}
                                          className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-xs text-primary hover:underline"
                                        >
                                          <BotIcon className="size-3" />
                                          已派发：{mark.name}
                                        </Link>
                                      ))}
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            </div>
                          );
                        })
                      )}
                      <div ref={messagesEndRef} />
                    </div>
                  </div>

                  <div
                    className="relative shrink-0 border-t border-border/80 bg-background px-4 py-2.5"
                    onDragEnter={handleComposerDragEnter}
                    onDragOver={handleComposerDragOver}
                    onDragLeave={handleComposerDragLeave}
                    onDrop={handleComposerDrop}
                  >
                    <input
                      ref={imageInputRef}
                      type="file"
                      accept={ALLOWED_IMAGE_ACCEPT}
                      multiple
                      aria-label="选择图片"
                      className="hidden"
                      onChange={(event) => {
                        const files = Array.from(event.currentTarget.files ?? []);
                        event.currentTarget.value = "";
                        if (selectedId && files.length > 0) {
                          appendPendingFiles(selectedId, files, "image");
                        }
                      }}
                    />
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      aria-label="选择文件"
                      className="hidden"
                      onChange={(event) => {
                        const files = Array.from(event.currentTarget.files ?? []);
                        event.currentTarget.value = "";
                        if (selectedId && files.length > 0) {
                          appendPendingFiles(selectedId, files, "file");
                        }
                      }}
                    />
                    {mentionTrigger && mentionCandidates.length > 0 ? (
                      <div
                        role="listbox"
                        aria-label="选择要提及的成员"
                        className="absolute right-4 bottom-full left-4 z-20 mb-1.5 max-h-52 max-w-xs overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-md"
                      >
                        {mentionCandidates.map((member, idx) => (
                          <button
                            key={member.openDingTalkId}
                            type="button"
                            role="option"
                            aria-selected={idx === activeMentionIndex}
                            className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                              idx === activeMentionIndex
                                ? "bg-accent text-accent-foreground"
                                : "text-foreground hover:bg-muted/70"
                            }`}
                            onMouseDown={(event) => {
                              event.preventDefault();
                              handleInsertMention(member);
                            }}
                          >
                            <span
                              className={`flex size-6 shrink-0 items-center justify-center rounded-md text-2xs font-semibold ${
                                member.openDingTalkId === ALL_MENTION_ID
                                  ? "bg-primary/15 text-primary"
                                  : avatarColorClass(member.openDingTalkId)
                              }`}
                            >
                              {member.openDingTalkId === ALL_MENTION_ID
                                ? "全"
                                : avatarLabel(member.name, true)}
                            </span>
                            <span className="truncate font-medium">{member.name}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}

                    <div
                      className={`rounded-xl border px-3 py-2 transition-colors focus-within:border-primary/50 ${
                        isComposerDragOver
                          ? "border-primary bg-primary/5"
                          : "border-border/80 bg-card"
                      }`}
                    >
                      {pendingImages.length > 0 || pendingFiles.length > 0 ? (
                        <div className="mb-2 flex flex-col gap-2 border-b border-border/60 pb-2">
                          {pendingImages.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-2">
                              {pendingImages.map((item) => (
                                <div key={item.localId} className="relative shrink-0">
                                  <button
                                    type="button"
                                    aria-label={`预览图片 ${item.name}`}
                                    className="block size-14 overflow-hidden rounded-lg border border-border/70 bg-muted/40 transition-opacity hover:opacity-90"
                                    onClick={() => {
                                      if (item.previewUrl) {
                                        setLightboxImage({
                                          src: item.previewUrl,
                                          alt: item.name,
                                        });
                                      }
                                    }}
                                  >
                                    {item.previewUrl ? (
                                      <img
                                        src={item.previewUrl}
                                        alt={item.name}
                                        className="size-full object-cover"
                                      />
                                    ) : (
                                      <span className="flex size-full items-center justify-center text-muted-foreground">
                                        <ImageIcon className="size-4" />
                                      </span>
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`移除图片 ${item.name}`}
                                    disabled={sendingReply}
                                    className="absolute -top-1.5 -right-1.5 inline-flex size-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-2xs transition-colors hover:border-destructive/50 hover:text-destructive disabled:opacity-50"
                                    onClick={() => {
                                      if (selectedId) {
                                        handleRemovePendingAttachment(selectedId, item.localId);
                                      }
                                    }}
                                  >
                                    <XIcon className="size-2.5" />
                                  </button>
                                </div>
                              ))}
                              <span className="inline-flex items-center rounded-md bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                                {pendingImages.length}/{MAX_PENDING_IMAGES}
                              </span>
                            </div>
                          ) : null}

                          {pendingFiles.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {pendingFiles.map((item) => (
                                <div
                                  key={item.localId}
                                  className="inline-flex max-w-64 items-center gap-1.5 rounded-lg border border-border/70 bg-muted/40 px-2 py-1 text-xs"
                                >
                                  <FileTextIcon className="size-3.5 shrink-0 text-primary" />
                                  <span className="min-w-0 truncate font-medium text-foreground">
                                    {item.name}
                                  </span>
                                  <span className="shrink-0 text-2xs text-muted-foreground">
                                    {formatBytes(item.sizeBytes)}
                                  </span>
                                  <button
                                    type="button"
                                    aria-label={`移除文件 ${item.name}`}
                                    disabled={sendingReply}
                                    className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive disabled:opacity-50"
                                    onClick={() => {
                                      if (selectedId) {
                                        handleRemovePendingAttachment(selectedId, item.localId);
                                      }
                                    }}
                                  >
                                    <XIcon className="size-3" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      <div className="flex items-end gap-1.5">
                        <textarea
                          ref={replyInputRef}
                          rows={1}
                          aria-label="回复消息"
                          placeholder={
                            isGroupChat
                              ? "输入回复，@ 提及成员，可粘贴或拖入图片/文件"
                              : "输入回复，可粘贴或拖入图片/文件"
                          }
                          value={replyText}
                          disabled={sendingReply}
                          onChange={(event) =>
                            handleReplyChange(
                              event.target.value,
                              event.target.selectionStart ?? event.target.value.length,
                            )
                          }
                          onClick={(event) =>
                            handleReplyChange(
                              event.currentTarget.value,
                              event.currentTarget.selectionStart ??
                                event.currentTarget.value.length,
                            )
                          }
                          onPaste={handleReplyPaste}
                          onKeyDown={handleReplyKeyDown}
                          className="max-h-32 min-h-6 flex-1 resize-none bg-transparent text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground"
                        />
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="发送图片"
                          title="发送图片（最多 3 张）"
                          disabled={sendingReply}
                          onClick={() => imageInputRef.current?.click()}
                        >
                          <ImageIcon className="size-3.5" />
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="发送文件"
                          title="发送文件"
                          disabled={sendingReply}
                          onClick={() => fileInputRef.current?.click()}
                        >
                          <PaperclipIcon className="size-3.5" />
                        </Button>
                        {isGroupChat ? (
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label="提及群成员"
                            disabled={sendingReply}
                            onClick={handleTriggerMentionButton}
                          >
                            <AtSignIcon className="size-3.5" />
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="xs"
                          disabled={!canSendReply}
                          onClick={() => void handleSendReply()}
                        >
                          {sendingReply ? (
                            <Spinner className="size-3" />
                          ) : (
                            <SendIcon className="size-3" />
                          )}
                          发送
                        </Button>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </section>
          </div>
        )}

        {/* Image lightbox */}
        {lightboxImage
          ? createPortal(
              <div
                role="dialog"
                aria-modal="true"
                aria-label="大图预览"
                className="fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-6 backdrop-blur-xs"
                onClick={() => setLightboxImage(null)}
              >
                <div
                  className="relative max-h-[90vh] max-w-[90vw]"
                  onClick={(event) => event.stopPropagation()}
                >
                  <Button
                    size="icon-xs"
                    variant="outline"
                    aria-label="关闭大图"
                    className="absolute -top-3 -right-3"
                    onClick={() => setLightboxImage(null)}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                  <img
                    src={lightboxImage.src}
                    alt={lightboxImage.alt}
                    className="max-h-[85vh] max-w-[85vw] rounded-xl border border-border bg-card object-contain shadow-lg"
                  />
                </div>
              </div>,
              document.body,
            )
          : null}

        {/* Agent settings modal */}
        {agentsOpen ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-xs">
            <div className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-xl border border-border bg-card shadow-lg">
              <div className="flex items-center justify-between border-b border-border px-4 py-3">
                <h2 className="text-sm font-semibold">钉钉派发智能体配置</h2>
                <Button size="xs" variant="ghost" onClick={() => setAgentsOpen(false)}>
                  <XIcon className="size-4" />
                </Button>
              </div>
              <div className="flex-1 space-y-3 overflow-y-auto p-4">
                {agentsLoading ? (
                  <div className="text-sm text-muted-foreground">正在读取子代理列表…</div>
                ) : agents.length === 0 ? (
                  <div className="text-sm text-muted-foreground">
                    未发现可用的 Codex 子代理（请检查 Magpie 资料库或本地 Codex agents 目录）。
                  </div>
                ) : (
                  agents.map((agent) => (
                    <div
                      key={agent.id}
                      className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-medium">{agent.name}</div>
                          <div className="text-xs text-muted-foreground">{agent.description}</div>
                        </div>
                        <label className="flex items-center gap-1.5 text-xs">
                          <input
                            type="checkbox"
                            checked={agent.enabled}
                            disabled={savingAgentId === agent.id}
                            onChange={(event) =>
                              void handleSaveAgent(agent, { enabled: event.target.checked })
                            }
                          />
                          启用派发
                        </label>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        <label className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">工作项目：</span>
                          <select
                            className="rounded border border-border bg-card px-2 py-1 text-xs"
                            value={agent.projectId ?? ""}
                            disabled={savingAgentId === agent.id}
                            onChange={(event) => {
                              const proj = localProjects.find((p) => p.id === event.target.value);
                              void handleSaveAgent(agent, {
                                projectId: proj?.id ?? null,
                                projectName: proj?.title ?? null,
                                projectPath: proj?.workspaceRoot ?? null,
                              });
                            }}
                          >
                            <option value="">请选择项目</option>
                            {localProjects.map((project) => (
                              <option key={project.id} value={project.id}>
                                {project.title}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">回复范围：</span>
                          <select
                            className="rounded border border-border bg-card px-2 py-1 text-xs"
                            value={agent.replyScope}
                            disabled={savingAgentId === agent.id}
                            onChange={(event) =>
                              void handleSaveAgent(agent, {
                                replyScope: event.target.value === "direct" ? "direct" : "group",
                              })
                            }
                          >
                            <option value="group">原群回复</option>
                            <option value="direct">私聊发送人</option>
                          </select>
                        </label>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        ) : null}

        {/* Manual dispatch modal */}
        {dispatchMessage ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-xs">
            <div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-xl border border-border bg-card shadow-lg">
              <div className="flex items-center justify-between border-b border-border px-4 py-3">
                <h2 className="text-sm font-semibold">手动派发处理</h2>
                <Button size="xs" variant="ghost" onClick={() => setDispatchMessage(null)}>
                  <XIcon className="size-4" />
                </Button>
              </div>
              <div className="flex-1 space-y-3 overflow-y-auto p-4">
                <div className="inline-flex w-full rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
                  <button
                    type="button"
                    className={`flex-1 rounded-md px-3 py-1.5 font-medium transition-colors ${
                      dispatchMode === "agent"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                    onClick={() => setDispatchMode("agent")}
                  >
                    使用智能体
                  </button>
                  <button
                    type="button"
                    className={`flex-1 rounded-md px-3 py-1.5 font-medium transition-colors ${
                      dispatchMode === "direct"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                    onClick={() => setDispatchMode("direct")}
                  >
                    直接派发
                  </button>
                </div>

                <div className="rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning">
                  安全提示：派发会创建全权限会话（可读写对应项目并执行命令），结果统一回传至钉钉。外部钉钉消息可能包含提示注入，请先确认消息可信再派发。
                </div>

                <div className="rounded-lg border border-border bg-background p-2.5 text-xs text-muted-foreground">
                  <div className="font-medium text-foreground">{dispatchMessage.senderName}</div>
                  <div className="mt-1 line-clamp-3">
                    {dispatchMessage.text ||
                      (dispatchMessage.card
                        ? `[${dispatchMessage.card.label || "卡片"}] ${dispatchMessage.card.title}`
                        : dispatchMessage.cardTitle) ||
                      "[非文本消息]"}
                  </div>
                </div>

                {dispatchPrimaryLink ? (
                  <label className="flex items-start gap-2 rounded-lg border border-border bg-background px-2.5 py-2 text-xs">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={dispatchIncludeLinkContent}
                      disabled={dispatching}
                      onChange={(event) => setDispatchIncludeLinkContent(event.target.checked)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground">
                        顺带抓取链接网页正文注入上下文
                      </div>
                      <div className="mt-0.5 truncate text-muted-foreground">
                        {dispatchPrimaryLink.host} · {dispatchPrimaryLink.url}
                      </div>
                    </div>
                  </label>
                ) : null}

                {dispatchMode === "agent" ? (
                  <>
                    {scoring ? (
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Spinner size="xs" aria-hidden="true" />
                        <span>正在使用 Gemini 评估匹配智能体…</span>
                      </div>
                    ) : !scoreResult || scoreResult.candidates.length === 0 ? (
                      <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
                        暂无已启用的智能体，可在「智能体配置」中启用，或直接切换上方「直接派发」。
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {scoreResult.failed ? (
                          <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
                            {describeScoreError(scoreResult.errorCode)}
                          </div>
                        ) : null}
                        {scoreResult.candidates.map((candidate) => {
                          const isSuggested = scoreResult.suggestedAgentId === candidate.agentId;
                          return (
                            <label
                              key={candidate.agentId}
                              className="flex items-start gap-2.5 rounded-lg border border-border bg-background p-2.5 text-xs"
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5"
                                disabled={!candidate.ready}
                                checked={selectedAgents.includes(candidate.agentId)}
                                onChange={() => toggleAgentSelection(candidate.agentId)}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                                    {candidate.name}
                                    {isSuggested ? (
                                      <span className="rounded bg-primary/12 px-1.5 py-0 text-2xs font-medium leading-4 text-primary">
                                        推荐
                                      </span>
                                    ) : null}
                                  </span>
                                  {candidate.score !== null ? (
                                    <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary">
                                      匹配度 {Math.round(candidate.score * 100)}%
                                    </span>
                                  ) : null}
                                </div>
                                <div className="text-muted-foreground">{candidate.description}</div>
                                {candidate.reason ? (
                                  <div className="mt-0.5 text-foreground/75">
                                    {candidate.reason}
                                  </div>
                                ) : null}
                                {!candidate.ready ? (
                                  <div className="text-destructive">未绑定工作项目，无法派发</div>
                                ) : null}
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <label
                          htmlFor="agent-extra-instructions"
                          className="font-medium text-foreground"
                        >
                          临时补充指令（可选）
                        </label>
                        <span className="text-muted-foreground">
                          {agentExtraInstructions.trim().length}/{MAX_TEMP_INSTRUCTIONS_LENGTH}
                        </span>
                      </div>
                      <textarea
                        id="agent-extra-instructions"
                        rows={3}
                        maxLength={MAX_TEMP_INSTRUCTIONS_LENGTH}
                        value={agentExtraInstructions}
                        onChange={(event) => setAgentExtraInstructions(event.target.value)}
                        placeholder="例如：重点排查锁库存逻辑，先给结论不要改代码（会发送给所有勾选的智能体）"
                        className="w-full resize-y rounded-lg border border-input bg-background px-2.5 py-2 text-xs leading-5 text-foreground outline-none focus:border-primary/50"
                      />
                    </div>
                  </>
                ) : (
                  <div className="space-y-3 text-xs">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="direct-project-select"
                        className="font-medium text-foreground"
                      >
                        工作项目
                      </label>
                      {localProjects.length === 0 ? (
                        <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-2 text-muted-foreground">
                          当前本机环境暂无已登记项目，请先在左侧添加项目。
                        </div>
                      ) : (
                        <select
                          id="direct-project-select"
                          value={selectedDirectProject?.id ?? ""}
                          onChange={(event) => {
                            const nextId = event.target.value;
                            setDirectProjectId(nextId);
                            if (nextId) writeStoredString(DIRECT_PROJECT_STORAGE_KEY, nextId);
                          }}
                          className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary/50"
                        >
                          {localProjects.map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.title}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <div className="font-medium text-foreground">模型与推理强度</div>
                      {directInstanceEntries.length > 0 && envId ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ProviderModelPicker
                            environmentId={envId as EnvironmentId}
                            disabled={dispatching}
                            activeInstanceId={activeDirectInstanceId}
                            model={activeDirectModel}
                            lockedProvider={null}
                            instanceEntries={directInstanceEntries}
                            modelOptionsByInstance={directModelOptionsByInstance}
                            isComposerOwned={false}
                            onInstanceModelChange={(instanceId, model) => {
                              const next = createModelSelection(instanceId, model);
                              setDirectModelSelection(next);
                              writeStoredString(DIRECT_MODEL_STORAGE_KEY, JSON.stringify(next));
                            }}
                          />
                          {activeDirectModelSelection && activeDirectEntry ? (
                            <TraitsPicker
                              provider={activeDirectEntry.driverKind}
                              models={activeDirectEntry.models}
                              model={activeDirectModel}
                              modelOptions={activeDirectModelSelection.options ?? []}
                              allowPromptInjectedEffort={false}
                              includePlanAgent={selectsPlanAgent(
                                activeDirectModelSelection.options,
                              )}
                              disabled={dispatching}
                              onModelOptionsChange={(options) => {
                                const next = createModelSelection(
                                  activeDirectInstanceId,
                                  activeDirectModel,
                                  options,
                                );
                                setDirectModelSelection(next);
                                writeStoredString(DIRECT_MODEL_STORAGE_KEY, JSON.stringify(next));
                              }}
                            />
                          ) : null}
                        </div>
                      ) : (
                        <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-muted-foreground">
                          默认使用 Codex（gpt-5.4）
                        </div>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="direct-reply-scope" className="font-medium text-foreground">
                        回复范围
                      </label>
                      {selectedConversation?.singleChat ? (
                        <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-muted-foreground">
                          单聊会话，结果自动回复给对方
                        </div>
                      ) : (
                        <select
                          id="direct-reply-scope"
                          value={directReplyScope}
                          onChange={(event) =>
                            setDirectReplyScope(
                              event.target.value === "direct" ? "direct" : "group",
                            )
                          }
                          className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary/50"
                        >
                          <option value="group">原群回复</option>
                          <option value="direct">私聊发送人</option>
                        </select>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label
                          htmlFor="direct-temp-instructions"
                          className="font-medium text-foreground"
                        >
                          临时指令（可选）
                        </label>
                        <span className="text-muted-foreground">
                          {directInstructions.trim().length}/{MAX_TEMP_INSTRUCTIONS_LENGTH}
                        </span>
                      </div>
                      <textarea
                        id="direct-temp-instructions"
                        rows={3}
                        maxLength={MAX_TEMP_INSTRUCTIONS_LENGTH}
                        value={directInstructions}
                        onChange={(event) => setDirectInstructions(event.target.value)}
                        placeholder="留空则直接按钉钉消息与上下文处理；也可填写临时排查要求或跨会话搜索说明"
                        className="w-full resize-y rounded-lg border border-input bg-background px-2.5 py-2 text-xs leading-5 text-foreground outline-none focus:border-primary/50"
                      />
                    </div>
                  </div>
                )}
              </div>
              <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
                <Button size="sm" variant="outline" onClick={() => setDispatchMessage(null)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  disabled={
                    dispatching ||
                    (dispatchMode === "agent"
                      ? selectedAgents.length === 0 ||
                        agentExtraInstructions.trim().length > MAX_TEMP_INSTRUCTIONS_LENGTH
                      : !selectedDirectProject ||
                        directInstructions.trim().length > MAX_TEMP_INSTRUCTIONS_LENGTH)
                  }
                  onClick={() => void handleConfirmDispatch()}
                >
                  {dispatching ? "正在派发…" : "确认派发"}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Webpage preview modal */}
        {webpagePreview
          ? createPortal(
              <div
                role="dialog"
                aria-modal="true"
                aria-label="网页正文预览"
                tabIndex={-1}
                onClick={(event) => {
                  if (event.target === event.currentTarget) {
                    closeWebpagePreview();
                  }
                }}
                className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-xs"
              >
                <div className="flex max-h-full w-full max-w-2xl flex-col rounded-xl border border-border bg-card shadow-lg">
                  <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <GlobeIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
                      <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
                        {webpagePreview.data?.title ||
                          webpagePreview.target.title ||
                          "网页正文预览"}
                      </h2>
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label="关闭网页预览"
                      onClick={closeWebpagePreview}
                    >
                      <XIcon className="size-4" />
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-muted/25 px-4 py-2 text-xs text-muted-foreground">
                    <span className="min-w-0 truncate">
                      {webpagePreview.data?.host ||
                        webpagePreview.target.host ||
                        webpagePreview.target.url}
                    </span>
                    {webpagePreview.data?.engine ? (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-foreground">
                        {webpagePreview.data.engine === "local-browser"
                          ? "浏览器渲染"
                          : webpagePreview.data.engine === "local-fetch"
                            ? "本地解析"
                            : webpagePreview.data.engine}
                      </span>
                    ) : null}
                    {webpagePreview.data ? (
                      <span>{webpagePreview.data.markdown.length.toLocaleString()} 字</span>
                    ) : null}
                    {webpagePreview.data?.cached ? (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-2xs">缓存</span>
                    ) : null}
                    {webpagePreview.data?.truncated ? (
                      <span className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning">
                        已截断
                      </span>
                    ) : null}
                  </div>

                  <div className="flex-1 space-y-3 overflow-y-auto p-4">
                    {webpagePreview.error ? (
                      <div
                        role="alert"
                        className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                      >
                        <span>{webpagePreview.error}</span>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={webpagePreview.loading}
                          onClick={() => void openWebpagePreview(webpagePreview.target, true)}
                        >
                          重试
                        </Button>
                      </div>
                    ) : null}

                    {webpagePreview.loading && !webpagePreview.data ? (
                      <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                        <Spinner size="xs" aria-hidden="true" />
                        <span>正在抓取网页正文…</span>
                      </div>
                    ) : webpagePreview.data ? (
                      <div className="max-h-96 overflow-y-auto rounded-lg border border-border bg-background p-3">
                        <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                          {webpagePreview.data.markdown}
                        </pre>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs">
                    <div className="flex items-center gap-2">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={webpagePreview.loading}
                        onClick={() => void openWebpagePreview(webpagePreview.target, true)}
                      >
                        <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                        <span>重新抓取</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!webpagePreview.data || webpagePreview.loading}
                        onClick={() => void handleCopyWebpageMarkdown()}
                      >
                        <CopyIcon className="size-3.5" aria-hidden="true" />
                        <span>复制正文</span>
                      </Button>
                      <a
                        href={webpagePreview.data?.finalUrl || webpagePreview.target.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                      >
                        <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                        <span>新窗口打开</span>
                      </a>
                    </div>
                    <Button size="xs" variant="ghost" onClick={closeWebpagePreview}>
                      关闭
                    </Button>
                  </div>
                </div>
              </div>,
              document.body,
            )
          : null}
      </div>
    </SidebarInset>
  );
}
