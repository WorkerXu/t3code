/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Slack companion dock */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  AtSignIcon,
  BookmarkPlusIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  GripVerticalIcon,
  HashIcon,
  LibraryBigIcon,
  LockIcon,
  MessageSquareReplyIcon,
  MessageSquareTextIcon,
  PanelRightCloseIcon,
  PaperclipIcon,
  PinIcon,
  PinOffIcon,
  QuoteIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  UserIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useWorkbenchLocalEnvironment } from "../skill-search/useSkillSearchInstall";
import {
  WorkbenchApiError,
  buildSlackFileRawUrl,
  deleteSlackToken,
  fetchSlackConversations,
  fetchSlackManifest,
  fetchSlackMessages,
  fetchSlackStatus,
  fetchSlackSummary,
  fetchSlackThread,
  markSlackRead,
  saveSlackPersonas,
  saveSlackToLibrary,
  saveSlackToken,
  sendSlackMessage,
  type SlackConversationData,
  type SlackFileAttachmentData,
  type SlackMessageData,
  type SlackPersonaBindingData,
  type SlackPersonaKey,
  type SlackStatusData,
  type SlackUserData,
} from "../workbench/api";
import {
  encodeSlackMessageMentionItemId,
  encodeSlackThreadMentionItemId,
} from "../workbench-mentions/mentionItems";
import {
  useWorkbenchMentionStore,
  type WorkbenchMentionChip,
} from "../workbench-mentions/workbenchMentionStore";
import {
  SLACK_COMPANION_MAX_WIDTH,
  SLACK_COMPANION_MIN_HEIGHT,
  SLACK_COMPANION_MIN_WIDTH,
  SLACK_COMPANION_TOPBAR_CLEARANCE,
  clampSlackFloatHeight,
  clampSlackFloatPos,
  formatSlackCompanionShortcut,
  useSlackCompanionStore,
} from "./slackCompanionStore";
import {
  formatSlackConversationTitle,
  formatSlackFileSize,
  formatSlackPlainPreview,
  formatSlackTimestamp,
  parseSlackMessageSegments,
} from "./slackFormat";

const ACTIVE_POLL_INTERVAL_MS = 2_500;

interface PersonaDraftForm {
  readonly channelId: string;
  readonly botUserId: string;
  readonly autoMentionInChannel: boolean;
}

function toPersonaDraft(binding: SlackPersonaBindingData | undefined): PersonaDraftForm {
  return {
    channelId: binding?.channelId ?? "",
    botUserId: binding?.botUserId ?? "",
    autoMentionInChannel: binding?.autoMentionInChannel ?? true,
  };
}

function personaLabel(key: SlackPersonaKey): string {
  return key === "muse" ? "Muse" : "Dot";
}

function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  return Promise.resolve(false);
}

function renderConversationIcon(conv: SlackConversationData) {
  if (conv.type === "im" || conv.type === "mpim") {
    return conv.isBot ? (
      <BotIcon className="size-3.5 shrink-0 text-primary" />
    ) : (
      <UserIcon className="size-3.5 shrink-0 text-muted-foreground" />
    );
  }
  if (conv.type === "private_channel") {
    return <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <HashIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

function SlackMessageText({ text }: { readonly text: string }) {
  const segments = parseSlackMessageSegments(text);
  if (segments.length === 0) {
    return <span className="italic text-muted-foreground">[无文本内容]</span>;
  }
  return (
    <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
      {segments.map((segment) => {
        const segmentKey = `${segment.kind}:${segment.start}`;
        if (segment.kind === "link" && segment.href) {
          return (
            <a
              key={segmentKey}
              href={segment.href}
              target="_blank"
              rel="noreferrer"
              className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
            >
              {segment.text}
            </a>
          );
        }
        if (segment.kind === "mention") {
          return (
            <span
              key={segmentKey}
              className="rounded bg-primary/10 px-1 py-0.5 font-medium text-primary"
            >
              {segment.text}
            </span>
          );
        }
        return <span key={segmentKey}>{segment.text}</span>;
      })}
    </div>
  );
}

function SlackMessageAttachments({
  environmentId,
  files,
  onPreviewImage,
}: {
  readonly environmentId: string;
  readonly files: readonly SlackFileAttachmentData[];
  readonly onPreviewImage: (item: { readonly url: string; readonly name: string }) => void;
}) {
  if (files.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      {files.map((file) => {
        const rawUrl = buildSlackFileRawUrl(environmentId, file.id);
        const displayName = file.title ?? file.name;
        if (file.isImage) {
          return (
            <button
              key={file.id}
              type="button"
              aria-label={`预览图片 ${displayName}`}
              onClick={() => onPreviewImage({ url: rawUrl, name: displayName })}
              className="group/img relative w-fit max-w-full cursor-pointer overflow-hidden rounded-lg border border-border bg-muted/40 text-left outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset"
            >
              <img
                src={rawUrl}
                alt={displayName}
                className="max-h-48 max-w-full object-contain"
                loading="lazy"
              />
              <span className="block truncate border-t border-border/60 bg-card/90 px-2 py-1 text-2xs text-muted-foreground">
                {displayName}
              </span>
            </button>
          );
        }
        const sizeLabel = formatSlackFileSize(file.sizeBytes);
        return (
          <a
            key={file.id}
            href={rawUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-background/80 px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent"
          >
            <PaperclipIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate font-medium">{displayName}</span>
            {sizeLabel ? (
              <span className="shrink-0 text-2xs text-muted-foreground">{sizeLabel}</span>
            ) : null}
          </a>
        );
      })}
    </div>
  );
}

function SlackMessageRow({
  environmentId,
  message,
  inThreadView,
  savingLibraryKey,
  onOpenThread,
  onCiteMessage,
  onSaveMessageToLibrary,
  onPreviewImage,
}: {
  readonly environmentId: string;
  readonly message: SlackMessageData;
  readonly inThreadView: boolean;
  readonly savingLibraryKey: string | null;
  readonly onOpenThread: (threadTs: string) => void;
  readonly onCiteMessage: (message: SlackMessageData) => void;
  readonly onSaveMessageToLibrary: (message: SlackMessageData) => void;
  readonly onPreviewImage: (item: { readonly url: string; readonly name: string }) => void;
}) {
  const saveKey = `msg:${message.ts}`;
  const isSaving = savingLibraryKey === saveKey;

  return (
    <article
      data-slack-message-ts={message.ts}
      className={cn(
        "group rounded-xl border px-3 py-2 transition-colors",
        message.isMine
          ? "border-primary/25 bg-primary/5"
          : "border-border/60 bg-background/70 hover:border-border",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold",
              message.isBot
                ? "bg-primary/15 text-primary"
                : message.isMine
                  ? "bg-secondary text-secondary-foreground"
                  : "bg-muted text-muted-foreground",
            )}
          >
            {message.isBot ? (
              <BotIcon className="size-3" />
            ) : (
              (Array.from(message.senderName)[0] ?? "S")
            )}
          </span>
          <span className="truncate text-xs font-semibold text-foreground">
            {message.senderName}
          </span>
          {message.isBot ? (
            <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-3xs font-medium text-primary">
              APP
            </span>
          ) : null}
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
            {formatSlackTimestamp(message.createdAtMs)}
          </span>
          {message.editedTs ? (
            <span className="shrink-0 text-3xs text-muted-foreground">已编辑</span>
          ) : null}
        </div>
      </div>

      <div className="mt-1">
        <SlackMessageText text={message.text} />
      </div>

      <SlackMessageAttachments
        environmentId={environmentId}
        files={message.files}
        onPreviewImage={onPreviewImage}
      />

      <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          {!inThreadView && message.replyCount > 0 ? (
            <button
              type="button"
              data-slack-open-thread={message.ts}
              onClick={() => onOpenThread(message.ts)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/15"
            >
              <MessageSquareTextIcon className="size-3" />
              <span>{message.replyCount} 条回复</span>
            </button>
          ) : !inThreadView ? (
            <button
              type="button"
              data-slack-reply-thread={message.ts}
              onClick={() => onOpenThread(message.ts)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground opacity-80 transition-colors hover:bg-accent hover:text-foreground group-hover:opacity-100"
            >
              <MessageSquareReplyIcon className="size-3" />
              <span>回复线程</span>
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-1 opacity-85 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <button
            type="button"
            data-slack-cite-message={message.ts}
            onClick={() => onCiteMessage(message)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-card px-1.5 py-0.5 text-2xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent"
          >
            <QuoteIcon className="size-3 text-primary" />
            <span>引到当前对话</span>
          </button>
          <button
            type="button"
            data-slack-save-library={message.ts}
            disabled={isSaving}
            onClick={() => onSaveMessageToLibrary(message)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-card px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <BookmarkPlusIcon className="size-3" />
            <span>{isSaving ? "保存中…" : "存入资料库"}</span>
          </button>
        </div>
      </div>
    </article>
  );
}

function SlackPersonaQuickBindCard({
  personaKey,
  conversations,
  users,
  loadingConversations,
  onRefreshConversations,
  onBind,
  onOpenSettings,
}: {
  readonly personaKey: SlackPersonaKey;
  readonly conversations: readonly SlackConversationData[];
  readonly users: readonly SlackUserData[];
  readonly loadingConversations: boolean;
  readonly onRefreshConversations: () => void;
  readonly onBind: (personaKey: SlackPersonaKey, draft: PersonaDraftForm) => Promise<void>;
  readonly onOpenSettings: () => void;
}) {
  const [channelId, setChannelId] = useState("");
  const [botUserId, setBotUserId] = useState("");
  const [autoMentionInChannel, setAutoMentionInChannel] = useState(true);
  const [saving, setSaving] = useState(false);

  const selectedConv = conversations.find((conv) => conv.id === channelId) ?? null;
  const isChannel = selectedConv !== null && selectedConv.type !== "im";
  const sortedUsers = [...users].toSorted((a, b) => Number(b.isBot) - Number(a.isBot));
  const label = personaLabel(personaKey);

  const handleConfirm = async () => {
    if (!channelId) return;
    setSaving(true);
    try {
      await onBind(personaKey, {
        channelId,
        botUserId: isChannel ? botUserId : "",
        autoMentionInChannel,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-slack-unbound-card={personaKey}
      className="m-3 flex flex-col gap-3 rounded-xl border border-border bg-background/80 p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-foreground">一键绑定 {label}</div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            选择 {label} 所在的 Slack 私聊或频道，之后点顶部胶囊即可直达。
          </p>
        </div>
        <button
          type="button"
          aria-label="刷新 Slack 会话"
          onClick={onRefreshConversations}
          disabled={loadingConversations}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <RefreshCwIcon className={cn("size-3.5", loadingConversations && "animate-spin")} />
        </button>
      </div>

      <label className="flex flex-col gap-1 text-xs">
        <span className="font-medium text-foreground">选择私聊或频道</span>
        <select
          aria-label={`快速绑定 ${label} 会话`}
          value={channelId}
          onChange={(event) => setChannelId(event.target.value)}
          className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
        >
          <option value="">请选择 Slack 会话…</option>
          {conversations.map((conv) => (
            <option key={conv.id} value={conv.id}>
              {conv.type === "im" ? `@ ${conv.displayName}` : `# ${conv.displayName}`}
            </option>
          ))}
        </select>
      </label>

      {isChannel ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-2.5">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">指定 {label} 机器人成员</span>
            <select
              aria-label={`快速绑定 ${label} 机器人`}
              value={botUserId}
              onChange={(event) => setBotUserId(event.target.value)}
              className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
            >
              <option value="">不指定机器人</option>
              {sortedUsers.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.isBot ? `[Bot] ${user.displayName}` : user.displayName}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={autoMentionInChannel}
              onChange={(event) => setAutoMentionInChannel(event.target.checked)}
              className="size-3.5 rounded border-input accent-primary"
            />
            <span>发送时自动 @该机器人</span>
          </label>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button size="xs" variant="ghost" onClick={onOpenSettings}>
          打开完整设置
        </Button>
        <Button size="xs" disabled={!channelId || saving} onClick={() => void handleConfirm()}>
          {saving ? "绑定中…" : `立即绑定 ${label}`}
        </Button>
      </div>
    </div>
  );
}

function SlackSettingsPanel({
  environmentId,
  status,
  conversations,
  users,
  loadingConversations,
  onStatusUpdated,
  onRefreshConversations,
  onBackToChat,
}: {
  readonly environmentId: string;
  readonly status: SlackStatusData | null;
  readonly conversations: readonly SlackConversationData[];
  readonly users: readonly SlackUserData[];
  readonly loadingConversations: boolean;
  readonly onStatusUpdated: (next: SlackStatusData) => void;
  readonly onRefreshConversations: () => void;
  readonly onBackToChat: () => void;
}) {
  const [tokenInput, setTokenInput] = useState("");
  const [savingToken, setSavingToken] = useState(false);
  const [deletingToken, setDeletingToken] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [copyingManifest, setCopyingManifest] = useState(false);
  const [manifestCopied, setManifestCopied] = useState(false);
  const [manifestUrl, setManifestUrl] = useState("https://api.slack.com/apps?new_app=1");

  const [museForm, setMuseForm] = useState<PersonaDraftForm>(() =>
    toPersonaDraft(status?.personas.muse),
  );
  const [dotForm, setDotForm] = useState<PersonaDraftForm>(() =>
    toPersonaDraft(status?.personas.dot),
  );
  const [savingPersonas, setSavingPersonas] = useState(false);
  const [personaError, setPersonaError] = useState<string | null>(null);

  const syncedPersonaKey = JSON.stringify([status?.personas.muse, status?.personas.dot]);
  const [lastSyncedPersonaKey, setLastSyncedPersonaKey] = useState(syncedPersonaKey);
  if (lastSyncedPersonaKey !== syncedPersonaKey) {
    setLastSyncedPersonaKey(syncedPersonaKey);
    setMuseForm(toPersonaDraft(status?.personas.muse));
    setDotForm(toPersonaDraft(status?.personas.dot));
  }

  const sortedUsers = [...users].toSorted((a, b) => Number(b.isBot) - Number(a.isBot));

  const handleCopyManifest = async () => {
    setCopyingManifest(true);
    setTokenError(null);
    try {
      const manifest = await fetchSlackManifest(environmentId);
      setManifestUrl(manifest.appCreateUrl);
      const copied = await copyTextToClipboard(manifest.json || manifest.yaml);
      if (copied) {
        setManifestCopied(true);
        window.setTimeout(() => setManifestCopied(false), 2_000);
        toastManager.add({
          type: "success",
          title: "已复制 Slack App Manifest",
          description: "打开 api.slack.com/apps 选择 Create New App → From a manifest 粘贴即可。",
        });
      } else {
        toastManager.add({
          type: "warning",
          title: "剪贴板不可用",
          description: "未能写入系统剪贴板，请检查浏览器权限。",
        });
      }
    } catch (err) {
      setTokenError(err instanceof WorkbenchApiError ? err.message : "获取 Slack Manifest 失败。");
    } finally {
      setCopyingManifest(false);
    }
  };

  const handleSaveToken = async () => {
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setTokenError("请粘贴 xoxp- 开头的 User OAuth Token。");
      return;
    }
    setSavingToken(true);
    setTokenError(null);
    try {
      const next = await saveSlackToken(environmentId, trimmed);
      setTokenInput("");
      onStatusUpdated(next);
      toastManager.add({
        type: "success",
        title: "Slack Token 已验证并保存",
        description: next.teamName
          ? `已连接工作区：${next.teamName}`
          : "可以开始绑定 Muse 和 Dot。",
      });
    } catch (err) {
      setTokenError(err instanceof WorkbenchApiError ? err.message : "验证 Slack Token 失败。");
    } finally {
      setSavingToken(false);
    }
  };

  const handleDeleteToken = async () => {
    setDeletingToken(true);
    setTokenError(null);
    try {
      const next = await deleteSlackToken(environmentId);
      onStatusUpdated(next);
      toastManager.add({
        type: "info",
        title: "已清除 Slack 令牌",
      });
    } catch (err) {
      setTokenError(err instanceof WorkbenchApiError ? err.message : "清除 Slack Token 失败。");
    } finally {
      setDeletingToken(false);
    }
  };

  const buildBindingPayload = (form: PersonaDraftForm) => {
    const conv = conversations.find((item) => item.id === form.channelId) ?? null;
    const isChannel = conv !== null && conv.type !== "im";
    const botUser = isChannel ? (users.find((user) => user.id === form.botUserId) ?? null) : null;
    return {
      channelId: form.channelId || null,
      channelName: conv?.displayName ?? null,
      channelType: conv?.type ?? null,
      botUserId: isChannel && form.botUserId ? form.botUserId : null,
      botDisplayName: botUser?.displayName ?? null,
      autoMentionInChannel: form.autoMentionInChannel,
    };
  };

  const handleSavePersonas = async () => {
    setSavingPersonas(true);
    setPersonaError(null);
    try {
      const next = await saveSlackPersonas(environmentId, {
        muse: buildBindingPayload(museForm),
        dot: buildBindingPayload(dotForm),
      });
      onStatusUpdated(next);
      toastManager.add({
        type: "success",
        title: "已保存 Muse / Dot 绑定",
      });
    } catch (err) {
      setPersonaError(err instanceof WorkbenchApiError ? err.message : "保存绑定失败。");
    } finally {
      setSavingPersonas(false);
    }
  };

  const renderPersonaEditor = (
    key: SlackPersonaKey,
    form: PersonaDraftForm,
    onChange: (next: PersonaDraftForm) => void,
  ) => {
    const label = personaLabel(key);
    const selectedConv = conversations.find((item) => item.id === form.channelId) ?? null;
    const isChannel = selectedConv !== null && selectedConv.type !== "im";
    return (
      <div
        key={key}
        data-slack-bind-section={key}
        className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background/70 p-2.5"
      >
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground">{label}</span>
          {selectedConv ? (
            <span className="truncate text-2xs text-muted-foreground">
              {formatSlackConversationTitle(selectedConv)}
            </span>
          ) : (
            <span className="text-2xs text-muted-foreground">未绑定</span>
          )}
        </div>
        <select
          aria-label={`${label} 绑定会话`}
          value={form.channelId}
          onChange={(event) => onChange({ ...form, channelId: event.target.value })}
          className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
        >
          <option value="">暂不绑定</option>
          {conversations.map((conv) => (
            <option key={conv.id} value={conv.id}>
              {conv.type === "im" ? `@ ${conv.displayName}` : `# ${conv.displayName}`}
            </option>
          ))}
        </select>
        {isChannel ? (
          <div className="flex flex-col gap-1.5">
            <select
              aria-label={`${label} 机器人成员`}
              value={form.botUserId}
              onChange={(event) => onChange({ ...form, botUserId: event.target.value })}
              className="h-8 rounded-md border border-input bg-card px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
            >
              <option value="">选择对应机器人成员（可选）</option>
              {sortedUsers.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.isBot ? `[Bot] ${user.displayName}` : user.displayName}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                aria-label={`${label} 发送时自动 @该机器人`}
                checked={form.autoMentionInChannel}
                onChange={(event) =>
                  onChange({ ...form, autoMentionInChannel: event.target.checked })
                }
                className="size-3.5 rounded border-input accent-primary"
              />
              <span>发送时自动 @该机器人</span>
            </label>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div
      data-slack-settings-panel=""
      className="flex flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs"
    >
      {status?.configured ? (
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">Slack 接入与绑定</span>
          <Button size="xs" variant="ghost" onClick={onBackToChat}>
            返回聊天
          </Button>
        </div>
      ) : null}

      <section className="flex flex-col gap-2.5 rounded-xl border border-border bg-background/80 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">30 秒极简接入 Slack</span>
          <a
            href={manifestUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-2xs font-medium text-primary hover:underline"
          >
            <span>打开 api.slack.com/apps</span>
            <ExternalLinkIcon className="size-3" />
          </a>
        </div>

        <ol className="list-decimal space-y-1 pl-4 text-2xs leading-relaxed text-muted-foreground">
          <li>点击下方复制 Slack App Manifest。</li>
          <li>在 api.slack.com/apps 选择 Create New App → From a manifest 并粘贴。</li>
          <li>安装到工作区后，复制 User OAuth Token（xoxp- 开头）填到下方验证保存。</li>
        </ol>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-slack-copy-manifest=""
            disabled={copyingManifest}
            onClick={() => void handleCopyManifest()}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {manifestCopied ? (
              <CheckIcon className="size-3.5 text-success" />
            ) : (
              <CopyIcon className="size-3.5 text-primary" />
            )}
            <span>
              {copyingManifest
                ? "正在获取 Manifest…"
                : manifestCopied
                  ? "已复制 Manifest"
                  : "复制 Slack App Manifest"}
            </span>
          </button>
        </div>

        {status?.configured ? (
          <div
            data-slack-connected-card=""
            className="flex items-center justify-between gap-2 rounded-lg border border-success/30 bg-success/10 px-2.5 py-2"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <span className="inline-block size-2 rounded-full bg-success" />
                <span className="truncate">{status.teamName ?? "Slack Workspace"}</span>
                {status.userName ? (
                  <span className="truncate text-2xs text-muted-foreground">
                    · @{status.userName}
                  </span>
                ) : null}
              </div>
              {status.maskedToken ? (
                <div className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                  {status.maskedToken}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              data-slack-delete-token=""
              disabled={deletingToken}
              onClick={() => void handleDeleteToken()}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-destructive/30 bg-card px-2 text-2xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
            >
              <Trash2Icon className="size-3" />
              <span>{deletingToken ? "清除中…" : "清除"}</span>
            </button>
          </div>
        ) : null}

        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Input
              aria-label="Slack User OAuth Token"
              data-slack-token-input=""
              type="password"
              size="sm"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void handleSaveToken();
                }
              }}
              placeholder={
                status?.configured
                  ? "粘贴新的 xoxp-... 令牌以更新"
                  : "粘贴 xoxp-... User OAuth Token"
              }
            />
          </div>
          <Button
            size="xs"
            data-slack-save-token=""
            disabled={savingToken}
            onClick={() => void handleSaveToken()}
          >
            {savingToken ? "验证中…" : "验证并保存"}
          </Button>
        </div>

        {tokenError ? (
          <div role="alert" className="text-2xs text-destructive">
            {tokenError}
          </div>
        ) : null}
      </section>

      {status?.configured ? (
        <section className="flex flex-col gap-2.5 rounded-xl border border-border bg-background/80 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">Muse 与 Dot 绑定</span>
            <button
              type="button"
              aria-label="刷新频道与成员"
              onClick={onRefreshConversations}
              disabled={loadingConversations}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border bg-card px-2 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              <RefreshCwIcon className={cn("size-3", loadingConversations && "animate-spin")} />
              <span>刷新列表</span>
            </button>
          </div>

          {renderPersonaEditor("muse", museForm, setMuseForm)}
          {renderPersonaEditor("dot", dotForm, setDotForm)}

          {personaError ? (
            <div role="alert" className="text-2xs text-destructive">
              {personaError}
            </div>
          ) : null}

          <div className="flex justify-end">
            <Button
              size="xs"
              data-slack-save-personas=""
              disabled={savingPersonas}
              onClick={() => void handleSavePersonas()}
            >
              {savingPersonas ? "保存中…" : "保存绑定"}
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function SlackCompanionDockPanel({ environmentId }: { readonly environmentId: string }) {
  const mode = useSlackCompanionStore((state) => state.mode);
  const width = useSlackCompanionStore((state) => state.width);
  const floatPos = useSlackCompanionStore((state) => state.floatPos);
  const floatHeight = useSlackCompanionStore((state) => state.floatHeight);
  const activeTab = useSlackCompanionStore((state) => state.activeTab);
  const selectedChannelId = useSlackCompanionStore((state) => state.selectedChannelId);
  const activeThreadTs = useSlackCompanionStore((state) => state.activeThreadTs);
  const settingsOpen = useSlackCompanionStore((state) => state.settingsOpen);
  const summary = useSlackCompanionStore((state) => state.summary);
  const draftsByKey = useSlackCompanionStore((state) => state.draftsByKey);

  const [draggingWindow, setDraggingWindow] = useState(false);
  const dockRef = useRef<HTMLElement | null>(null);

  const [status, setStatus] = useState<SlackStatusData | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [conversations, setConversations] = useState<readonly SlackConversationData[]>([]);
  const [users, setUsers] = useState<readonly SlackUserData[]>([]);
  const [loadingConversations, setLoadingConversations] = useState(false);

  const [channelPopoverOpen, setChannelPopoverOpen] = useState(false);
  const [channelQuery, setChannelQuery] = useState("");

  const [messages, setMessages] = useState<readonly SlackMessageData[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);

  const [threadMessages, setThreadMessages] = useState<readonly SlackMessageData[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);

  const [sending, setSending] = useState(false);
  const [savingLibraryKey, setSavingLibraryKey] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<{
    readonly url: string;
    readonly name: string;
  } | null>(null);

  const lastMarkedTsByChannelRef = useRef<Map<string, string>>(new Map());
  const messageListRef = useRef<HTMLDivElement | null>(null);

  const activePersonaBinding: SlackPersonaBindingData | null =
    activeTab === "muse"
      ? (status?.personas.muse ?? null)
      : activeTab === "dot"
        ? (status?.personas.dot ?? null)
        : null;

  const activeChannelId: string | null =
    activeTab === "muse"
      ? (status?.personas.muse.channelId ?? null)
      : activeTab === "dot"
        ? (status?.personas.dot.channelId ?? null)
        : selectedChannelId;

  const activeConversation = conversations.find((item) => item.id === activeChannelId) ?? null;

  const activeChannelTitle =
    activeConversation !== null
      ? formatSlackConversationTitle(activeConversation)
      : activePersonaBinding?.channelName
        ? activePersonaBinding.channelType === "im"
          ? activePersonaBinding.channelName
          : `#${activePersonaBinding.channelName}`
        : activeTab === "muse"
          ? "Muse"
          : activeTab === "dot"
            ? "Dot"
            : "选择频道";

  const showSettingsView = !loadingStatus && (!status?.configured || settingsOpen);

  const draftKey = activeChannelId
    ? `${activeChannelId}:${activeThreadTs ?? "main"}`
    : `tab:${activeTab}`;
  const draftText = draftsByKey[draftKey] ?? "";

  const loadConversationsList = async (refresh = false) => {
    setLoadingConversations(true);
    try {
      const res = await fetchSlackConversations(environmentId, { refresh });
      setConversations(res.conversations);
      setUsers(res.users);
    } catch {
      // Errors surface in main stream / settings if needed.
    } finally {
      setLoadingConversations(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Slack connection status, summary, and conversation catalog when the companion dock opens
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    void fetchSlackStatus(environmentId, controller.signal)
      .then((nextStatus) => {
        if (!active) return;
        setStatus(nextStatus);
        setLoadingStatus(false);
        if (nextStatus.configured) {
          setLoadingConversations(true);
          void fetchSlackConversations(environmentId, {
            refresh: false,
            signal: controller.signal,
          })
            .then((convRes) => {
              if (!active) return;
              setConversations(convRes.conversations);
              setUsers(convRes.users);
            })
            .catch(() => undefined)
            .finally(() => {
              if (active) setLoadingConversations(false);
            });
          void fetchSlackSummary(environmentId, controller.signal)
            .then((nextSummary) => {
              if (active) {
                useSlackCompanionStore.getState().setSummary(nextSummary);
              }
            })
            .catch(() => undefined);
        }
      })
      .catch(() => {
        if (!active) return;
        setLoadingStatus(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches and incrementally polls the active Slack channel every 2.5s while visible in main view
  useEffect(() => {
    if (showSettingsView || !status?.configured || !activeChannelId || activeThreadTs !== null) {
      return;
    }
    let active = true;
    let inflight: AbortController | null = null;

    const load = (initial: boolean) => {
      if (!active) return;
      if (!initial && typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      if (initial) {
        setLoadingMessages(true);
        setMessagesError(null);
      }
      void fetchSlackMessages(environmentId, activeChannelId, {
        limit: 40,
        signal: controller.signal,
      })
        .then((res) => {
          if (!active || inflight !== controller) return;
          setMessages(res.messages);
          setMessagesError(null);
          const latestTs = res.messages.at(-1)?.ts;
          if (latestTs && lastMarkedTsByChannelRef.current.get(activeChannelId) !== latestTs) {
            lastMarkedTsByChannelRef.current.set(activeChannelId, latestTs);
            useSlackCompanionStore.getState().markChannelReadLocally(activeChannelId);
            void markSlackRead(environmentId, {
              channelId: activeChannelId,
              ts: latestTs,
            }).catch(() => undefined);
          }
        })
        .catch((err: unknown) => {
          if (!active || inflight !== controller) return;
          if (initial) {
            setMessagesError(
              err instanceof WorkbenchApiError ? err.message : "加载 Slack 消息失败。",
            );
          }
        })
        .finally(() => {
          if (active && inflight === controller) {
            setLoadingMessages(false);
          }
        });
    };

    load(true);
    const intervalId = window.setInterval(() => load(false), ACTIVE_POLL_INTERVAL_MS);
    return () => {
      active = false;
      inflight?.abort();
      window.clearInterval(intervalId);
    };
  }, [activeChannelId, activeThreadTs, environmentId, showSettingsView, status?.configured]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches and incrementally polls the active Slack thread every 2.5s while in Thread view
  useEffect(() => {
    if (showSettingsView || !status?.configured || !activeChannelId || activeThreadTs === null) {
      return;
    }
    let active = true;
    let inflight: AbortController | null = null;

    const load = (initial: boolean) => {
      if (!active) return;
      if (!initial && typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      if (initial) {
        setLoadingThread(true);
        setThreadError(null);
      }
      void fetchSlackThread(environmentId, activeChannelId, activeThreadTs, {
        limit: 50,
        signal: controller.signal,
      })
        .then((res) => {
          if (!active || inflight !== controller) return;
          setThreadMessages(res.messages);
          setThreadError(null);
        })
        .catch((err: unknown) => {
          if (!active || inflight !== controller) return;
          if (initial) {
            setThreadError(
              err instanceof WorkbenchApiError ? err.message : "加载 Slack Thread 失败。",
            );
          }
        })
        .finally(() => {
          if (active && inflight === controller) {
            setLoadingThread(false);
          }
        });
    };

    load(true);
    const intervalId = window.setInterval(() => load(false), ACTIVE_POLL_INTERVAL_MS);
    return () => {
      active = false;
      inflight?.abort();
      window.clearInterval(intervalId);
    };
  }, [activeChannelId, activeThreadTs, environmentId, showSettingsView, status?.configured]);

  const handleStatusUpdated = (next: SlackStatusData) => {
    const wasConfigured = status?.configured === true;
    setStatus(next);
    if (next.configured) {
      if (!wasConfigured && !next.personas.muse.channelId && !next.personas.dot.channelId) {
        useSlackCompanionStore.getState().setSettingsOpen(true);
      }
      void loadConversationsList(false);
      void fetchSlackSummary(environmentId)
        .then((nextSummary) => useSlackCompanionStore.getState().setSummary(nextSummary))
        .catch(() => undefined);
    } else {
      setConversations([]);
      setUsers([]);
      setMessages([]);
      setThreadMessages([]);
      useSlackCompanionStore.getState().setSummary(null);
    }
  };

  const handleInlineQuickBind = async (key: SlackPersonaKey, form: PersonaDraftForm) => {
    const conv = conversations.find((item) => item.id === form.channelId) ?? null;
    const isChannel = conv !== null && conv.type !== "im";
    const botUser = isChannel ? (users.find((user) => user.id === form.botUserId) ?? null) : null;
    try {
      const next = await saveSlackPersonas(environmentId, {
        [key]: {
          channelId: form.channelId || null,
          channelName: conv?.displayName ?? null,
          channelType: conv?.type ?? null,
          botUserId: isChannel && form.botUserId ? form.botUserId : null,
          botDisplayName: botUser?.displayName ?? null,
          autoMentionInChannel: form.autoMentionInChannel,
        },
      });
      setStatus(next);
      toastManager.add({
        type: "success",
        title: `已绑定 ${personaLabel(key)}`,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "绑定失败",
        description: err instanceof WorkbenchApiError ? err.message : "保存绑定时出错。",
      });
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-clamps custom floating coordinates when browser viewport resizes so the dock stays reachable
  useEffect(() => {
    if (mode !== "float" || floatPos === null) return;
    const onViewportResize = () => {
      const state = useSlackCompanionStore.getState();
      if (!state.floatPos) return;
      state.setFloatBounds({
        floatPos: clampSlackFloatPos(state.floatPos, state.width),
        floatHeight:
          state.floatHeight !== null
            ? clampSlackFloatHeight(state.floatHeight, state.floatPos.y)
            : null,
      });
    };
    window.addEventListener("resize", onViewportResize);
    return () => window.removeEventListener("resize", onViewportResize);
  }, [mode, floatPos]);

  const handleHeaderMouseDown = (event: ReactMouseEvent<HTMLElement>) => {
    if (mode !== "float" || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, textarea, [role='button'], [data-no-drag]")) {
      return;
    }
    const rect = dockRef.current?.getBoundingClientRect();
    if (!rect) return;
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const startLeft = rect.left;
    const startTop = rect.top;
    const currentState = useSlackCompanionStore.getState();
    const lockedHeight = currentState.floatHeight ?? Math.round(rect.height);
    let activeDrag = false;
    const prevUserSelect = document.body.style.userSelect;

    const onMouseMove = (moveEvent: globalThis.MouseEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!activeDrag && Math.hypot(dx, dy) < 3) {
        return;
      }
      if (!activeDrag) {
        activeDrag = true;
        setDraggingWindow(true);
        document.body.style.userSelect = "none";
      }
      useSlackCompanionStore.getState().setFloatBounds({
        floatPos: { x: startLeft + dx, y: startTop + dy },
        floatHeight: lockedHeight,
      });
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      if (activeDrag) {
        document.body.style.userSelect = prevUserSelect;
        setDraggingWindow(false);
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const handleHeaderDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (mode !== "float") return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, textarea, [role='button'], [data-no-drag]")) {
      return;
    }
    useSlackCompanionStore.getState().resetFloatBounds();
  };

  const handleResizeMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startState = useSlackCompanionStore.getState();
    const startWidth = startState.width;
    const startFloatPos = startState.floatPos;
    const startRightEdge = startFloatPos ? startFloatPos.x + startWidth : null;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";

    const onMouseMove = (moveEvent: globalThis.MouseEvent) => {
      const delta = startX - moveEvent.clientX;
      const nextWidth = Math.max(
        SLACK_COMPANION_MIN_WIDTH,
        Math.min(SLACK_COMPANION_MAX_WIDTH, Math.round(startWidth + delta)),
      );
      if (mode === "float" && startFloatPos && startRightEdge !== null) {
        useSlackCompanionStore.getState().setFloatBounds({
          width: nextWidth,
          floatPos: { x: startRightEdge - nextWidth, y: startFloatPos.y },
        });
      } else {
        useSlackCompanionStore.getState().setWidth(nextWidth);
      }
    };
    const onMouseUp = () => {
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const handleRightResizeMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (mode !== "float") return;
    event.preventDefault();
    const rect = dockRef.current?.getBoundingClientRect();
    const startX = event.clientX;
    const startWidth = useSlackCompanionStore.getState().width;
    const startTop = rect?.top ?? SLACK_COMPANION_TOPBAR_CLEARANCE;
    const startLeft = rect?.left ?? 0;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";

    const onMouseMove = (moveEvent: globalThis.MouseEvent) => {
      const nextWidth = startWidth + (moveEvent.clientX - startX);
      useSlackCompanionStore.getState().setFloatBounds({
        width: nextWidth,
        floatPos: useSlackCompanionStore.getState().floatPos ?? { x: startLeft, y: startTop },
      });
    };
    const onMouseUp = () => {
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const handleBottomResizeMouseDown = (
    event: ReactMouseEvent<HTMLDivElement>,
    includeWidth: boolean,
  ) => {
    if (mode !== "float") return;
    event.preventDefault();
    const rect = dockRef.current?.getBoundingClientRect();
    if (!rect) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = useSlackCompanionStore.getState().width;
    const startHeight = Math.round(rect.height);
    const currentPos = useSlackCompanionStore.getState().floatPos ?? {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
    };
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";

    const onMouseMove = (moveEvent: globalThis.MouseEvent) => {
      const nextHeight = startHeight + (moveEvent.clientY - startY);
      const nextWidth = includeWidth ? startWidth + (moveEvent.clientX - startX) : startWidth;
      useSlackCompanionStore.getState().setFloatBounds({
        width: nextWidth,
        floatPos: currentPos,
        floatHeight: nextHeight,
      });
    };
    const onMouseUp = () => {
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const injectSlackMentionChip = (chip: WorkbenchMentionChip) => {
    const target = useSlackCompanionStore.getState().activeComposerTarget;
    if (!target) {
      toastManager.add({
        type: "warning",
        title: "未检测到活跃 T3 对话",
        description: "请先打开一个 T3 对话页，再引用 Slack 内容。",
      });
      return;
    }
    if (target.environmentId !== environmentId) {
      toastManager.add({
        type: "warning",
        title: "当前对话不在本机环境",
        description: "仅本机工作台对话支持引用 Slack 只读上下文。",
      });
      return;
    }
    const result = useWorkbenchMentionStore.getState().addMention(target.draftKey, chip);
    if (result.added) {
      toastManager.add({
        type: "success",
        title: "已引用到当前 T3 对话",
        description: chip.label,
      });
      return;
    }
    if (result.reason === "duplicate") {
      toastManager.add({
        type: "info",
        title: "该 Slack 内容已在当前对话引用中",
        description: chip.label,
      });
      return;
    }
    toastManager.add({
      type: "warning",
      title: "引用数量已达上限（最多 4 项）",
      description: "请先在 T3 对话输入框移除部分引用后再添加。",
    });
  };

  const handleCiteMessage = (message: SlackMessageData) => {
    if (!activeChannelId) return;
    const preview = formatSlackPlainPreview(message.text, 36);
    const title = `${activeChannelTitle} · ${message.senderName}`;
    injectSlackMentionChip({
      sourceId: "slack",
      itemId: encodeSlackMessageMentionItemId({
        channelId: activeChannelId,
        messageTs: message.ts,
        title,
      }),
      label: `Slack：${activeChannelTitle}（${message.senderName}）`,
      ...(preview ? { sublabel: preview } : {}),
    });
  };

  const handleCiteCurrentThread = () => {
    if (!activeChannelId || !activeThreadTs) return;
    const parent = threadMessages[0] ?? messages.find((m) => m.ts === activeThreadTs) ?? null;
    const preview = parent ? formatSlackPlainPreview(parent.text, 36) : "";
    const title = `${activeChannelTitle} Thread`;
    injectSlackMentionChip({
      sourceId: "slack",
      itemId: encodeSlackThreadMentionItemId({
        channelId: activeChannelId,
        threadTs: activeThreadTs,
        title,
      }),
      label: `Slack 线程：${activeChannelTitle}`,
      ...(preview ? { sublabel: preview } : {}),
    });
  };

  const handleSaveMessageToLibrary = async (message: SlackMessageData) => {
    if (!activeChannelId) return;
    const key = `msg:${message.ts}`;
    setSavingLibraryKey(key);
    try {
      const result = await saveSlackToLibrary(environmentId, {
        channelId: activeChannelId,
        messageTs: message.ts,
        title: `${activeChannelTitle}-${message.senderName}`,
      });
      toastManager.add({
        type: "success",
        title: "已存入本地资料库",
        description: result.path,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "存入资料库失败",
        description: err instanceof WorkbenchApiError ? err.message : "请稍后重试。",
      });
    } finally {
      setSavingLibraryKey(null);
    }
  };

  const handleSaveThreadToLibrary = async () => {
    if (!activeChannelId || !activeThreadTs) return;
    const key = `thread:${activeThreadTs}`;
    setSavingLibraryKey(key);
    try {
      const result = await saveSlackToLibrary(environmentId, {
        channelId: activeChannelId,
        threadTs: activeThreadTs,
        title: `${activeChannelTitle}-thread`,
      });
      toastManager.add({
        type: "success",
        title: "已存入本地资料库",
        description: result.path,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "存入资料库失败",
        description: err instanceof WorkbenchApiError ? err.message : "请稍后重试。",
      });
    } finally {
      setSavingLibraryKey(null);
    }
  };

  const handleSend = async () => {
    const trimmed = draftText.trim();
    if (!trimmed || !activeChannelId || sending) return;
    setSending(true);
    try {
      const res = await sendSlackMessage(environmentId, {
        channelId: activeChannelId,
        text: trimmed,
        ...(activeThreadTs ? { threadTs: activeThreadTs } : {}),
        ...(activeTab === "muse" || activeTab === "dot" ? { personaKey: activeTab } : {}),
      });
      useSlackCompanionStore.getState().clearDraft(draftKey);
      if (activeThreadTs) {
        if (res.message) {
          setThreadMessages((prev) =>
            prev.some((m) => m.ts === res.message!.ts) ? prev : [...prev, res.message!],
          );
        } else {
          const refreshed = await fetchSlackThread(environmentId, activeChannelId, activeThreadTs, {
            limit: 50,
          });
          setThreadMessages(refreshed.messages);
        }
      } else if (res.message) {
        setMessages((prev) =>
          prev.some((m) => m.ts === res.message!.ts) ? prev : [...prev, res.message!],
        );
      } else {
        const refreshed = await fetchSlackMessages(environmentId, activeChannelId, { limit: 40 });
        setMessages(refreshed.messages);
      }
      window.requestAnimationFrame(() => {
        if (messageListRef.current) {
          messageListRef.current.scrollTop = messageListRef.current.scrollHeight;
        }
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "发送 Slack 消息失败",
        description: err instanceof WorkbenchApiError ? err.message : "请稍后重试。",
      });
    } finally {
      setSending(false);
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const filteredConversations = conversations.filter((conv) => {
    const needle = channelQuery.trim().toLocaleLowerCase();
    if (!needle) return true;
    return (
      conv.displayName.toLocaleLowerCase().includes(needle) ||
      conv.name.toLocaleLowerCase().includes(needle)
    );
  });

  const showAutoMentionHint =
    (activeTab === "muse" || activeTab === "dot") &&
    activePersonaBinding !== null &&
    activePersonaBinding.channelId !== null &&
    (activeConversation?.type ?? activePersonaBinding.channelType) !== "im" &&
    activePersonaBinding.autoMentionInChannel;

  const autoMentionTargetName =
    activePersonaBinding?.botDisplayName ||
    (activeTab === "muse" ? "Muse" : activeTab === "dot" ? "Dot" : "");

  const museUnread = Boolean(
    summary?.muse.hasUnread && !(activeTab === "muse" && !showSettingsView),
  );
  const dotUnread = Boolean(summary?.dot.hasUnread && !(activeTab === "dot" && !showSettingsView));

  const selectedChannelLabel =
    activeTab === "channel" && activeConversation
      ? formatSlackConversationTitle(activeConversation)
      : "频道";

  const isCustomFloating = mode === "float" && floatPos !== null;
  const effectiveFloatPos = isCustomFloating ? clampSlackFloatPos(floatPos, width) : null;
  const effectiveFloatHeight =
    mode === "float" && floatHeight !== null
      ? clampSlackFloatHeight(floatHeight, effectiveFloatPos?.y)
      : null;

  const dockStyle =
    mode === "float" && effectiveFloatPos !== null
      ? {
          width: `${width}px`,
          left: `${effectiveFloatPos.x}px`,
          top: `${effectiveFloatPos.y}px`,
          ...(effectiveFloatHeight !== null
            ? { height: `${effectiveFloatHeight}px` }
            : { bottom: "12px" }),
        }
      : mode === "float" && effectiveFloatHeight !== null
        ? {
            width: `${width}px`,
            height: `${effectiveFloatHeight}px`,
          }
        : { width: `${width}px` };

  return (
    <aside
      ref={dockRef}
      role="complementary"
      aria-label="Slack 伴随聊"
      data-slack-companion-dock=""
      data-slack-mode={mode}
      data-slack-floating-custom={isCustomFloating ? "true" : "false"}
      style={dockStyle}
      className={cn(
        mode === "float"
          ? cn(
              "fixed z-[60] flex max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-2xl border border-border bg-card/95 text-card-foreground shadow-2xl backdrop-blur-md",
              !isCustomFloating && "top-[calc(var(--workspace-topbar-height,52px)+4px)] right-3",
              !isCustomFloating && effectiveFloatHeight === null && "bottom-3",
              draggingWindow && "ring-1 ring-primary/40",
            )
          : "relative flex h-full max-w-[55vw] shrink-0 flex-col overflow-hidden border-l border-border bg-card pt-(--workspace-topbar-height) text-card-foreground",
      )}
    >
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="调整 Slack 伴随舱宽度"
        aria-valuemin={SLACK_COMPANION_MIN_WIDTH}
        aria-valuemax={SLACK_COMPANION_MAX_WIDTH}
        aria-valuenow={width}
        data-slack-resize-handle=""
        onMouseDown={handleResizeMouseDown}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            useSlackCompanionStore.getState().setWidth(width + 20);
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            useSlackCompanionStore.getState().setWidth(width - 20);
          }
        }}
        className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize outline-hidden transition-colors hover:bg-primary/30 focus-visible:bg-primary/40"
      />
      {mode === "float" && isCustomFloating ? (
        <div
          aria-hidden="true"
          data-slack-resize-right=""
          onMouseDown={handleRightResizeMouseDown}
          className="absolute inset-y-0 right-0 z-20 w-1.5 cursor-col-resize transition-colors hover:bg-primary/30"
        />
      ) : null}
      {mode === "float" ? (
        <>
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="调整 Slack 伴随舱高度"
            aria-valuemin={SLACK_COMPANION_MIN_HEIGHT}
            data-slack-resize-bottom=""
            onMouseDown={(event) => handleBottomResizeMouseDown(event, false)}
            className="absolute inset-x-3 bottom-0 z-20 h-1.5 cursor-row-resize transition-colors hover:bg-primary/30"
          />
          <div
            aria-hidden="true"
            data-slack-resize-corner=""
            onMouseDown={(event) => handleBottomResizeMouseDown(event, true)}
            className="absolute right-0 bottom-0 z-30 size-3.5 cursor-nwse-resize"
          />
        </>
      ) : null}

      <header
        data-slack-drag-header=""
        onMouseDown={handleHeaderMouseDown}
        onDoubleClick={handleHeaderDoubleClick}
        className={cn(
          "flex shrink-0 items-center justify-between gap-1.5 border-b border-border/80 bg-card/90 px-2.5 py-2",
          mode === "dock" && "border-t border-border/80",
          mode === "float" && (draggingWindow ? "cursor-grabbing select-none" : "cursor-grab"),
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {mode === "float" ? (
            <SharedTooltipTrigger
              label="按住顶栏可自由拖动，双击还原默认位置"
              render={
                <span
                  aria-hidden="true"
                  className="inline-flex shrink-0 items-center text-muted-foreground/60"
                >
                  <GripVerticalIcon className="size-3.5" />
                </span>
              }
            />
          ) : null}
          <button
            type="button"
            data-slack-tab="muse"
            aria-pressed={activeTab === "muse" && !showSettingsView}
            onClick={() => {
              const store = useSlackCompanionStore.getState();
              store.setSettingsOpen(false);
              store.setActiveTab("muse");
            }}
            className={cn(
              "relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
              activeTab === "muse" && !showSettingsView
                ? "bg-primary text-primary-foreground shadow-xs"
                : "bg-muted/80 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <span>Muse</span>
            {museUnread ? (
              <span
                aria-label="Muse 有未读回复"
                data-slack-tab-unread="muse"
                className="inline-block size-1.5 rounded-full bg-destructive"
              />
            ) : null}
          </button>

          <button
            type="button"
            data-slack-tab="dot"
            aria-pressed={activeTab === "dot" && !showSettingsView}
            onClick={() => {
              const store = useSlackCompanionStore.getState();
              store.setSettingsOpen(false);
              store.setActiveTab("dot");
            }}
            className={cn(
              "relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
              activeTab === "dot" && !showSettingsView
                ? "bg-primary text-primary-foreground shadow-xs"
                : "bg-muted/80 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <span>Dot</span>
            {dotUnread ? (
              <span
                aria-label="Dot 有未读回复"
                data-slack-tab-unread="dot"
                className="inline-block size-1.5 rounded-full bg-destructive"
              />
            ) : null}
          </button>

          <Popover open={channelPopoverOpen} onOpenChange={setChannelPopoverOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-slack-channel-dropdown-trigger=""
                  aria-label="切换 Slack 频道或私聊"
                  disabled={!status?.configured}
                  className={cn(
                    "inline-flex h-7 min-w-0 max-w-32 cursor-pointer items-center gap-1 rounded-full px-2 text-xs font-medium transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
                    activeTab === "channel" && !showSettingsView
                      ? "bg-secondary text-secondary-foreground"
                      : "bg-muted/60 text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <span className="truncate">{selectedChannelLabel}</span>
                  <ChevronDownIcon className="size-3 shrink-0" />
                </button>
              }
            />
            <PopoverPopup
              align="start"
              aria-label="Slack 频道与私聊列表"
              data-slack-channel-dropdown=""
              padding="compact"
              side="bottom"
              sideOffset={6}
              width="sm"
            >
              <div className="flex items-center gap-1.5 border-b border-border/60 pb-2">
                <div className="relative min-w-0 flex-1">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    aria-label="搜索 Slack 频道或私聊"
                    data-slack-channel-search=""
                    value={channelQuery}
                    onChange={(event) => setChannelQuery(event.target.value)}
                    placeholder="搜索频道或私聊…"
                    className="h-7 w-full rounded-md border border-input bg-background pr-2 pl-7 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
                  />
                </div>
                <button
                  type="button"
                  aria-label="刷新频道列表"
                  onClick={() => void loadConversationsList(true)}
                  disabled={loadingConversations}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCwIcon
                    className={cn("size-3.5", loadingConversations && "animate-spin")}
                  />
                </button>
              </div>
              <div className="mt-1.5 flex max-h-64 flex-col gap-0.5 overflow-y-auto">
                {loadingConversations && conversations.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
                    <Spinner className="size-3.5" />
                    <span>加载频道列表…</span>
                  </div>
                ) : filteredConversations.length === 0 ? (
                  <div className="py-4 text-center text-xs text-muted-foreground">
                    未找到匹配的频道或私聊
                  </div>
                ) : (
                  filteredConversations.map((conv) => {
                    const isSelected = activeTab === "channel" && selectedChannelId === conv.id;
                    return (
                      <button
                        key={conv.id}
                        type="button"
                        data-slack-channel-option={conv.id}
                        onClick={() => {
                          const store = useSlackCompanionStore.getState();
                          store.setSelectedChannelId(conv.id);
                          store.setActiveTab("channel");
                          store.setSettingsOpen(false);
                          setChannelPopoverOpen(false);
                          setChannelQuery("");
                        }}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                          isSelected
                            ? "bg-accent font-medium text-accent-foreground"
                            : "text-foreground hover:bg-accent/60",
                        )}
                      >
                        {renderConversationIcon(conv)}
                        <span className="min-w-0 flex-1 truncate">{conv.displayName}</span>
                        {conv.isBot ? (
                          <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-3xs text-primary">
                            APP
                          </span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </PopoverPopup>
          </Popover>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <SharedTooltipTrigger
            label={mode === "float" ? "停靠右侧分屏" : "切换悬浮浮层"}
            render={
              <button
                type="button"
                data-slack-mode-toggle=""
                aria-label={mode === "float" ? "停靠右侧分屏" : "切换悬浮浮层"}
                aria-pressed={mode === "dock"}
                onClick={() => useSlackCompanionStore.getState().toggleMode()}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset"
              >
                {mode === "float" ? (
                  <PinIcon className="size-3.5" />
                ) : (
                  <PinOffIcon className="size-3.5 text-primary" />
                )}
              </button>
            }
          />
          <SharedTooltipTrigger
            label="Slack 设置与绑定"
            render={
              <button
                type="button"
                data-slack-settings-toggle=""
                aria-label="Slack 设置与绑定"
                aria-pressed={settingsOpen}
                onClick={() => useSlackCompanionStore.getState().setSettingsOpen(!settingsOpen)}
                className={cn(
                  "inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
                  settingsOpen
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <SlidersHorizontalIcon className="size-3.5" />
              </button>
            }
          />
          <SharedTooltipTrigger
            label={`收起（${formatSlackCompanionShortcut()}）`}
            render={
              <button
                type="button"
                data-slack-close-button=""
                aria-label="收起 Slack 伴随舱"
                onClick={() => useSlackCompanionStore.getState().setOpen(false)}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset"
              >
                <PanelRightCloseIcon className="size-3.5" />
              </button>
            }
          />
        </div>
      </header>

      {loadingStatus ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-4" />
          <span>正在连接 Slack…</span>
        </div>
      ) : showSettingsView ? (
        <SlackSettingsPanel
          environmentId={environmentId}
          status={status}
          conversations={conversations}
          users={users}
          loadingConversations={loadingConversations}
          onStatusUpdated={handleStatusUpdated}
          onRefreshConversations={() => void loadConversationsList(true)}
          onBackToChat={() => useSlackCompanionStore.getState().setSettingsOpen(false)}
        />
      ) : activeChannelId === null ? (
        activeTab === "muse" || activeTab === "dot" ? (
          <div className="flex-1 overflow-y-auto">
            <SlackPersonaQuickBindCard
              personaKey={activeTab}
              conversations={conversations}
              users={users}
              loadingConversations={loadingConversations}
              onRefreshConversations={() => void loadConversationsList(true)}
              onBind={handleInlineQuickBind}
              onOpenSettings={() => useSlackCompanionStore.getState().setSettingsOpen(true)}
            />
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
            <HashIcon className="size-6 opacity-50" />
            <span>请从顶部「频道」下拉列表选择一个会话</span>
          </div>
        )
      ) : (
        <>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3 py-1.5 text-xs">
            {activeThreadTs !== null ? (
              <>
                <div className="flex min-w-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-slack-thread-back=""
                    aria-label="返回主会话"
                    onClick={() => useSlackCompanionStore.getState().setActiveThreadTs(null)}
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <ArrowLeftIcon className="size-3.5" />
                    <span>返回</span>
                  </button>
                  <span className="truncate font-semibold text-foreground">
                    Thread · {activeChannelTitle}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    data-slack-cite-thread={activeThreadTs}
                    onClick={handleCiteCurrentThread}
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border bg-card px-2 text-2xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent"
                  >
                    <QuoteIcon className="size-3 text-primary" />
                    <span>引到当前对话</span>
                  </button>
                  <button
                    type="button"
                    data-slack-save-thread-library=""
                    disabled={savingLibraryKey === `thread:${activeThreadTs}`}
                    onClick={() => void handleSaveThreadToLibrary()}
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border bg-card px-2 text-2xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    <LibraryBigIcon className="size-3" />
                    <span>
                      {savingLibraryKey === `thread:${activeThreadTs}` ? "保存中…" : "存入资料库"}
                    </span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-semibold text-foreground">
                    {activeChannelTitle}
                  </span>
                  {activeTab === "muse" || activeTab === "dot" ? (
                    <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-3xs font-medium text-primary">
                      {personaLabel(activeTab)}
                    </span>
                  ) : null}
                </div>
                <span className="shrink-0 text-2xs text-muted-foreground">实时同步</span>
              </>
            )}
          </div>

          <div
            ref={messageListRef}
            data-slack-message-list=""
            className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3"
          >
            {activeThreadTs !== null ? (
              loadingThread && threadMessages.length === 0 ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Spinner className="size-4" />
                  <span>正在加载 Thread…</span>
                </div>
              ) : threadError && threadMessages.length === 0 ? (
                <div className="py-6 text-center text-xs text-destructive">{threadError}</div>
              ) : threadMessages.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  该 Thread 暂无消息
                </div>
              ) : (
                threadMessages.map((msg) => (
                  <SlackMessageRow
                    key={msg.ts}
                    environmentId={environmentId}
                    message={msg}
                    inThreadView
                    savingLibraryKey={savingLibraryKey}
                    onOpenThread={(ts) => useSlackCompanionStore.getState().setActiveThreadTs(ts)}
                    onCiteMessage={handleCiteMessage}
                    onSaveMessageToLibrary={(item) => void handleSaveMessageToLibrary(item)}
                    onPreviewImage={setPreviewImage}
                  />
                ))
              )
            ) : loadingMessages && messages.length === 0 ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-4" />
                <span>正在加载消息…</span>
              </div>
            ) : messagesError && messages.length === 0 ? (
              <div className="py-6 text-center text-xs text-destructive">{messagesError}</div>
            ) : messages.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                暂无历史消息，发一句开始聊吧
              </div>
            ) : (
              messages.map((msg) => (
                <SlackMessageRow
                  key={msg.ts}
                  environmentId={environmentId}
                  message={msg}
                  inThreadView={false}
                  savingLibraryKey={savingLibraryKey}
                  onOpenThread={(ts) => useSlackCompanionStore.getState().setActiveThreadTs(ts)}
                  onCiteMessage={handleCiteMessage}
                  onSaveMessageToLibrary={(item) => void handleSaveMessageToLibrary(item)}
                  onPreviewImage={setPreviewImage}
                />
              ))
            )}
          </div>

          <div className="shrink-0 border-t border-border/80 bg-card/95 p-2.5">
            {showAutoMentionHint ? (
              <div
                data-slack-auto-mention-hint=""
                className="mb-1.5 flex items-center gap-1 text-2xs text-muted-foreground"
              >
                <AtSignIcon className="size-3 text-primary" />
                <span>将自动 @{autoMentionTargetName} 发送</span>
              </div>
            ) : null}
            <div className="flex items-end gap-1.5 rounded-xl border border-input bg-background px-2.5 py-1.5 focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/25">
              <textarea
                aria-label={activeThreadTs ? "在 Thread 中回复" : `发消息给 ${activeChannelTitle}`}
                data-slack-composer-input=""
                rows={2}
                value={draftText}
                onChange={(event) =>
                  useSlackCompanionStore.getState().setDraft(draftKey, event.target.value)
                }
                onKeyDown={handleComposerKeyDown}
                placeholder={
                  activeThreadTs
                    ? "在 Thread 中回复…（Enter 发送，Shift+Enter 换行）"
                    : `给 ${activeChannelTitle} 发消息…（Enter 发送，Shift+Enter 换行）`
                }
                className="max-h-32 min-h-10 min-w-0 flex-1 resize-none bg-transparent text-xs leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
              />
              <Button
                size="icon-sm"
                data-slack-send-button=""
                aria-label="发送 Slack 消息"
                disabled={sending || draftText.trim().length === 0}
                onClick={() => void handleSend()}
              >
                {sending ? <Spinner className="size-3.5" /> : <SendIcon className="size-3.5" />}
              </Button>
            </div>
          </div>
        </>
      )}

      {previewImage ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`图片预览：${previewImage.name}`}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setPreviewImage(null);
            }
          }}
          className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-background/90 p-4 backdrop-blur-sm"
        >
          <div className="flex w-full items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-foreground">
              {previewImage.name}
            </span>
            <div className="flex items-center gap-1.5">
              <a
                href={previewImage.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-2xs font-medium text-foreground hover:bg-accent"
              >
                <ExternalLinkIcon className="size-3" />
                <span>新标签打开</span>
              </a>
              <button
                type="button"
                aria-label="关闭图片预览"
                onClick={() => setPreviewImage(null)}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          </div>
          <img
            src={previewImage.url}
            alt={previewImage.name}
            className="max-h-[75%] max-w-full rounded-lg border border-border object-contain shadow-lg"
          />
        </div>
      ) : null}
    </aside>
  );
}

export function SlackCompanionDock({
  environmentId: environmentIdProp,
}: {
  readonly environmentId?: EnvironmentId | null;
} = {}) {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const resolvedEnvironmentId =
    environmentIdProp !== undefined ? environmentIdProp : localEnvironmentId;
  const isLocalWorkbenchReachable = useWorkbenchLocalEnvironment(resolvedEnvironmentId);
  const open = useSlackCompanionStore((state) => state.open);

  const canActivate = resolvedEnvironmentId !== null && isLocalWorkbenchReachable;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds global Alt+Shift+S shortcut to toggle the Slack companion dock anywhere in the app
  useEffect(() => {
    if (!canActivate) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.defaultPrevented) return;
      if (
        event.altKey &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        event.code === "KeyS"
      ) {
        event.preventDefault();
        useSlackCompanionStore.getState().toggleOpen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [canActivate]);

  if (!canActivate || !open) {
    return null;
  }

  return (
    <SlackCompanionDockPanel key={resolvedEnvironmentId} environmentId={resolvedEnvironmentId} />
  );
}
