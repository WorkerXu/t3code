/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Slack companion dock */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  AtSignIcon,
  BookmarkPlusIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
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
  RotateCcwIcon,
  SearchIcon,
  SendIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  UserIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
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
  formatSlackDateDivider,
  formatSlackFileSize,
  formatSlackPlainPreview,
  formatSlackTimeOnly,
  formatSlackTimestamp,
  formatSlackTsTime,
  getSlackDayKey,
  parseSlackRichBlocks,
  pickSlackAvatarToneIndex,
  type SlackInlineRun,
} from "./slackFormat";
import slackStyles from "./slackTheme.module.css";

const SLACK_AVATAR_TONE_CLASSES = [
  slackStyles.avatarTone0,
  slackStyles.avatarTone1,
  slackStyles.avatarTone2,
  slackStyles.avatarTone3,
  slackStyles.avatarTone4,
  slackStyles.avatarTone5,
  slackStyles.avatarTone6,
] as const;

const ACTIVE_POLL_INTERVAL_MS = 2_500;
const STREAM_STICKY_THRESHOLD_PX = 96;

function computeStreamTailSignature(list: readonly SlackMessageData[]): string {
  const last = list.at(-1);
  if (!last) return "";
  return `${list.length}:${last.ts}:${last.replyCount}:${last.latestReplyTs ?? ""}`;
}

function isScrollElementNearBottom(el: HTMLElement | null): boolean {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= STREAM_STICKY_THRESHOLD_PX;
}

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

function renderConversationIcon(conv: SlackConversationData, active = false) {
  const iconTone = active ? "text-white" : slackStyles.inkMuted;
  if (conv.type === "im" || conv.type === "mpim") {
    return conv.isBot ? (
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <BotIcon className={cn("size-3.5", active ? "text-white" : slackStyles.accentIcon)} />
        <span
          aria-hidden="true"
          className={cn(
            slackStyles.presenceDot,
            slackStyles.presenceRing,
            "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full",
          )}
        />
      </span>
    ) : (
      <UserIcon className={cn("size-3.5 shrink-0", iconTone)} />
    );
  }
  if (conv.type === "private_channel") {
    return <LockIcon className={cn("size-3.5 shrink-0", iconTone)} />;
  }
  return <HashIcon className={cn("size-3.5 shrink-0", iconTone)} />;
}

function SlackAvatar({
  avatarUrl,
  name,
  seed,
  isBot,
  size = "md",
}: {
  readonly avatarUrl: string | null;
  readonly name: string;
  readonly seed: string;
  readonly isBot: boolean;
  readonly size?: "sm" | "md";
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(avatarUrl && failedUrl !== avatarUrl);
  const sizeClass =
    size === "sm"
      ? cn(slackStyles.avatarSm, "size-5 text-3xs")
      : cn(slackStyles.avatar, "size-8 text-xs");

  if (showImage && avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={name}
        loading="lazy"
        onError={() => setFailedUrl(avatarUrl)}
        className={cn(sizeClass, slackStyles.canvasSubtle, "shrink-0 object-cover")}
      />
    );
  }

  const initial = (Array.from(name.trim())[0] ?? "S").toUpperCase();
  const toneIndex = pickSlackAvatarToneIndex(seed, isBot, SLACK_AVATAR_TONE_CLASSES.length);
  return (
    <span
      className={cn(
        sizeClass,
        "inline-flex shrink-0 items-center justify-center font-bold select-none",
        SLACK_AVATAR_TONE_CLASSES[toneIndex],
      )}
    >
      {isBot ? <BotIcon className={size === "sm" ? "size-3" : "size-4"} /> : initial}
    </span>
  );
}

const SLACK_LIST_INDENT_CLASSES = [
  "",
  slackStyles.richListIndent1,
  slackStyles.richListIndent2,
  slackStyles.richListIndent3,
] as const;

interface OptimisticSlackMessage {
  readonly localId: string;
  readonly streamKey: string;
  readonly channelId: string;
  readonly threadTs: string | null;
  readonly personaKey?: SlackPersonaKey;
  readonly rawInputText: string;
  readonly displayText: string;
  readonly createdAtMs: number;
  readonly status: "sending" | "failed";
  readonly errorMessage: string | null;
}

function renderInlineRuns(runs: readonly SlackInlineRun[], blockKey: string) {
  return runs.map((run, idx) => {
    const key = `${blockKey}:${idx}:${run.kind}`;
    if (run.kind === "link") {
      return (
        <a
          key={key}
          href={run.href}
          target="_blank"
          rel="noreferrer"
          className={cn(slackStyles.link, "underline-offset-2 hover:underline")}
        >
          {run.text}
        </a>
      );
    }
    if (run.kind === "mention") {
      return (
        <span key={key} className={cn(slackStyles.mention, "px-1 py-px font-medium")}>
          {run.text}
        </span>
      );
    }
    if (run.kind === "code") {
      return (
        <code key={key} className={cn(slackStyles.codeInline, "px-1 py-px font-mono")}>
          {run.text}
        </code>
      );
    }
    if (run.kind === "bold") {
      return (
        <strong key={key} className={cn(slackStyles.ink, "font-bold")}>
          {renderInlineRuns(run.runs, key)}
        </strong>
      );
    }
    if (run.kind === "italic") {
      return (
        <em key={key} className="italic">
          {renderInlineRuns(run.runs, key)}
        </em>
      );
    }
    if (run.kind === "strike") {
      return (
        <del key={key} className="opacity-75">
          {renderInlineRuns(run.runs, key)}
        </del>
      );
    }
    return <span key={key}>{run.text}</span>;
  });
}

function SlackMessageText({ text }: { readonly text: string }) {
  const blocks = parseSlackRichBlocks(text);
  if (blocks.length === 0) {
    return <span className={cn(slackStyles.inkMuted, "italic")}>[无文本内容]</span>;
  }
  return (
    <div data-slack-rich-body="" className={cn(slackStyles.msgBody, "space-y-2")}>
      {blocks.map((block, idx) => {
        const blockKey = `${block.kind}:${idx}`;
        if (block.kind === "codeblock") {
          return (
            <pre
              key={blockKey}
              className={cn(
                slackStyles.codeBlock,
                "overflow-x-auto rounded-md px-2.5 py-2 font-mono leading-relaxed",
              )}
            >
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.kind === "blockquote") {
          return (
            <blockquote
              key={blockKey}
              className={cn(slackStyles.blockquote, "whitespace-pre-wrap break-words pl-3")}
            >
              {renderInlineRuns(block.runs, blockKey)}
            </blockquote>
          );
        }
        if (block.kind === "divider") {
          return <hr key={blockKey} className={slackStyles.richDivider} />;
        }
        if (block.kind === "heading") {
          const headingClass =
            block.level === 1
              ? slackStyles.richHeading1
              : block.level === 2
                ? slackStyles.richHeading2
                : slackStyles.richHeading3;
          return (
            <div key={blockKey} className={cn(headingClass, "break-words")}>
              {renderInlineRuns(block.runs, blockKey)}
            </div>
          );
        }
        if (block.kind === "ordered_list") {
          return (
            <ol key={blockKey} data-slack-list="ordered" className={slackStyles.richList}>
              {block.items.map((item) => (
                <li
                  key={item.key}
                  className={cn(
                    slackStyles.richListItem,
                    SLACK_LIST_INDENT_CLASSES[item.indent] ?? "",
                  )}
                >
                  <span className={slackStyles.richListMarker}>{item.marker}</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                    {renderInlineRuns(item.runs, item.key)}
                  </span>
                </li>
              ))}
            </ol>
          );
        }
        if (block.kind === "bullet_list") {
          return (
            <ul key={blockKey} data-slack-list="bullet" className={slackStyles.richList}>
              {block.items.map((item) => (
                <li
                  key={item.key}
                  className={cn(
                    slackStyles.richListItem,
                    SLACK_LIST_INDENT_CLASSES[item.indent] ?? "",
                  )}
                >
                  <span className={slackStyles.richListMarker}>{item.marker}</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                    {renderInlineRuns(item.runs, item.key)}
                  </span>
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={blockKey} data-slack-paragraph="" className="whitespace-pre-wrap break-words">
            {renderInlineRuns(block.runs, blockKey)}
          </p>
        );
      })}
    </div>
  );
}

function SlackPendingMessageRow({
  item,
  senderName,
  senderSeed,
  senderAvatarUrl,
  compact,
  inThreadView,
  onRetry,
  onRestoreDraft,
  onDismiss,
}: {
  readonly item: OptimisticSlackMessage;
  readonly senderName: string;
  readonly senderSeed: string;
  readonly senderAvatarUrl: string | null;
  readonly compact: boolean;
  readonly inThreadView: boolean;
  readonly onRetry: (entry: OptimisticSlackMessage) => void;
  readonly onRestoreDraft: (entry: OptimisticSlackMessage) => void;
  readonly onDismiss: (localId: string) => void;
}) {
  const timeLabel = inThreadView
    ? formatSlackTimestamp(item.createdAtMs)
    : formatSlackTimeOnly(item.createdAtMs);
  const isFailed = item.status === "failed";

  return (
    <article
      data-slack-pending-id={item.localId}
      data-slack-pending-status={item.status}
      className={cn(
        "relative flex gap-2.5 px-3.5",
        slackStyles.msgRow,
        compact ? "py-0.5" : "pt-2 pb-1.5",
        isFailed && slackStyles.pendingFailedRow,
      )}
    >
      <div className="w-8 shrink-0">
        {compact ? (
          <span className={cn(slackStyles.msgCompactTime, "block text-center tabular-nums")}>
            {formatSlackTimeOnly(item.createdAtMs)}
          </span>
        ) : (
          <div className={cn("mt-0.5", !isFailed && slackStyles.pendingSending)}>
            <SlackAvatar
              avatarUrl={senderAvatarUrl}
              name={senderName}
              seed={senderSeed}
              isBot={false}
            />
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        {!compact ? (
          <div className="mb-0.5 flex flex-wrap items-baseline gap-1.5">
            <span className={cn(slackStyles.msgSender, "truncate")}>{senderName}</span>
            <span className={cn(slackStyles.msgTime, "shrink-0 tabular-nums")}>{timeLabel}</span>
            {!isFailed ? (
              <span className={cn(slackStyles.msgTime, "inline-flex shrink-0 items-center gap-1")}>
                <Spinner className="size-2.5" />
                <span>发送中…</span>
              </span>
            ) : null}
          </div>
        ) : null}

        <div className={cn(!isFailed && slackStyles.pendingSending)}>
          <SlackMessageText text={item.displayText} />
        </div>

        {compact && !isFailed ? (
          <div className={cn(slackStyles.msgTime, "mt-0.5 inline-flex items-center gap-1")}>
            <Spinner className="size-2.5" />
            <span>发送中…</span>
          </div>
        ) : null}

        {isFailed ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className={cn(slackStyles.pendingErrorBar, "inline-flex items-center gap-1")}>
              <AlertCircleIcon className="size-3.5 shrink-0" />
              <span>发送失败：{item.errorMessage || "请稍后重试"}</span>
            </span>
            <button
              type="button"
              data-slack-retry-message={item.localId}
              onClick={() => onRetry(item)}
              className={cn(
                slackStyles.pendingActionBtn,
                slackStyles.pendingActionRetry,
                "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
              )}
            >
              <RotateCcwIcon className="size-3" />
              <span>重试</span>
            </button>
            <button
              type="button"
              data-slack-restore-draft={item.localId}
              onClick={() => onRestoreDraft(item)}
              className={cn(
                slackStyles.pendingActionBtn,
                "inline-flex h-6 cursor-pointer items-center rounded-md px-2 transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
              )}
            >
              放回输入框
            </button>
            <button
              type="button"
              aria-label="移除失败消息"
              data-slack-dismiss-failed={item.localId}
              onClick={() => onDismiss(item.localId)}
              className={cn(
                slackStyles.hoverBtn,
                "inline-flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
              )}
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
        ) : null}
      </div>
    </article>
  );
}

function SlackMessageAttachments({
  environmentId,
  files,
  onPreviewImage,
  onImageLoad,
}: {
  readonly environmentId: string;
  readonly files: readonly SlackFileAttachmentData[];
  readonly onPreviewImage: (item: { readonly url: string; readonly name: string }) => void;
  readonly onImageLoad?: () => void;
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
              className={cn(
                slackStyles.card,
                "group/img relative w-fit max-w-full cursor-pointer overflow-hidden rounded-lg text-left outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
              )}
            >
              <img
                src={rawUrl}
                alt={displayName}
                className="max-h-52 max-w-full object-contain"
                loading="lazy"
                onLoad={onImageLoad}
              />
              <span
                className={cn(
                  slackStyles.canvas,
                  slackStyles.inkMuted,
                  "block truncate border-t border-border/60 px-2.5 py-1 text-2xs",
                )}
              >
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
            className={cn(
              slackStyles.outlineBtn,
              "inline-flex max-w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors",
            )}
          >
            <PaperclipIcon className={cn(slackStyles.link, "size-3.5 shrink-0")} />
            <span className={cn(slackStyles.ink, "truncate font-medium")}>{displayName}</span>
            {sizeLabel ? (
              <span className={cn(slackStyles.inkMuted, "shrink-0 text-2xs")}>{sizeLabel}</span>
            ) : null}
          </a>
        );
      })}
    </div>
  );
}

function isSlackCompactContinuation(
  prev: SlackMessageData | undefined,
  curr: SlackMessageData,
): boolean {
  if (!prev) return false;
  if (getSlackDayKey(prev.createdAtMs) !== getSlackDayKey(curr.createdAtMs)) return false;
  const sameSender =
    (prev.userId !== null && prev.userId === curr.userId) ||
    (prev.userId === null && curr.userId === null && prev.senderName === curr.senderName);
  if (!sameSender) return false;
  if (prev.botId !== curr.botId || prev.isBot !== curr.isBot) return false;
  const deltaMs = curr.createdAtMs - prev.createdAtMs;
  return deltaMs >= 0 && deltaMs <= 5 * 60 * 1000;
}

function SlackDateDivider({ label }: { readonly label: string }) {
  if (!label) return null;
  return (
    <div
      data-slack-date-divider=""
      className="relative my-2 flex items-center justify-center px-3.5 select-none"
    >
      <div
        aria-hidden="true"
        className={cn(slackStyles.dateLine, "absolute inset-x-0 top-1/2 h-px")}
      />
      <span className={cn(slackStyles.datePill, "relative z-10 rounded-full px-3 py-0.5")}>
        {label}
      </span>
    </div>
  );
}

function SlackMessageRow({
  environmentId,
  message,
  compact,
  inThreadView,
  savingLibraryKey,
  onOpenThread,
  onCiteMessage,
  onSaveMessageToLibrary,
  onPreviewImage,
  onImageLoad,
}: {
  readonly environmentId: string;
  readonly message: SlackMessageData;
  readonly compact: boolean;
  readonly inThreadView: boolean;
  readonly savingLibraryKey: string | null;
  readonly onOpenThread: (threadTs: string) => void;
  readonly onCiteMessage: (message: SlackMessageData) => void;
  readonly onSaveMessageToLibrary: (message: SlackMessageData) => void;
  readonly onPreviewImage: (item: { readonly url: string; readonly name: string }) => void;
  readonly onImageLoad?: () => void;
}) {
  const saveKey = `msg:${message.ts}`;
  const isSaving = savingLibraryKey === saveKey;
  const latestReplyLabel = formatSlackTsTime(message.latestReplyTs);
  const timeLabel = inThreadView
    ? formatSlackTimestamp(message.createdAtMs)
    : formatSlackTimeOnly(message.createdAtMs);

  return (
    <article
      data-slack-message-ts={message.ts}
      data-slack-compact={compact ? "true" : "false"}
      className={cn(
        "group relative flex gap-2.5 px-3.5",
        slackStyles.msgRow,
        compact ? "py-0.5" : "pt-2 pb-1.5",
      )}
    >
      <div
        data-slack-hover-actions={message.ts}
        className={cn(
          slackStyles.hoverToolbar,
          "absolute -top-3 right-3 z-10 flex items-center gap-0.5 rounded-lg p-0.5 opacity-0 shadow-md transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
        )}
      >
        {!inThreadView ? (
          <SharedTooltipTrigger
            label="在线程中回复"
            render={
              <button
                type="button"
                data-slack-reply-thread={message.ts}
                aria-label="在线程中回复"
                onClick={() => onOpenThread(message.ts)}
                className={cn(
                  slackStyles.hoverBtn,
                  "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 font-medium transition-colors",
                )}
              >
                <MessageSquareReplyIcon className="size-3.5" />
                <span className="hidden sm:inline">回复</span>
              </button>
            }
          />
        ) : null}
        <SharedTooltipTrigger
          label="引到当前 T3 对话"
          render={
            <button
              type="button"
              data-slack-cite-message={message.ts}
              aria-label="引到当前对话"
              onClick={() => onCiteMessage(message)}
              className={cn(
                slackStyles.hoverBtnCite,
                "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 font-medium transition-colors",
              )}
            >
              <QuoteIcon className="size-3" />
              <span>引用</span>
            </button>
          }
        />
        <SharedTooltipTrigger
          label="存入本地资料库"
          render={
            <button
              type="button"
              data-slack-save-library={message.ts}
              aria-label={isSaving ? "保存中…" : "存入资料库"}
              disabled={isSaving}
              onClick={() => onSaveMessageToLibrary(message)}
              className={cn(
                slackStyles.hoverBtn,
                "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              )}
            >
              <BookmarkPlusIcon className="size-3.5" />
              <span className="sr-only">{isSaving ? "保存中…" : "存入资料库"}</span>
            </button>
          }
        />
      </div>

      <div className="w-8 shrink-0">
        {compact ? (
          <span
            className={cn(
              slackStyles.msgCompactTime,
              "block text-center opacity-0 transition-opacity group-hover:opacity-100 tabular-nums",
            )}
          >
            {formatSlackTimeOnly(message.createdAtMs)}
          </span>
        ) : (
          <div className="mt-0.5">
            <SlackAvatar
              avatarUrl={message.senderAvatarUrl}
              name={message.senderName}
              seed={message.userId ?? message.senderName}
              isBot={message.isBot}
            />
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        {!compact ? (
          <div className="mb-0.5 flex flex-wrap items-baseline gap-1.5">
            <span className={cn(slackStyles.msgSender, "truncate")}>{message.senderName}</span>
            {message.isBot ? (
              <span className={cn(slackStyles.appBadge, "shrink-0 px-1 py-px")}>APP</span>
            ) : null}
            <span className={cn(slackStyles.msgTime, "shrink-0 tabular-nums")}>{timeLabel}</span>
            {message.editedTs ? (
              <span className={cn(slackStyles.msgTime, "shrink-0")}>(已编辑)</span>
            ) : null}
          </div>
        ) : null}

        <SlackMessageText text={message.text} />

        <SlackMessageAttachments
          environmentId={environmentId}
          files={message.files}
          onPreviewImage={onPreviewImage}
          {...(onImageLoad ? { onImageLoad } : {})}
        />

        {!inThreadView && message.replyCount > 0 ? (
          <button
            type="button"
            data-slack-open-thread={message.ts}
            onClick={() => onOpenThread(message.ts)}
            className={cn(
              slackStyles.threadBar,
              "group/thread mt-1 -ml-1.5 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-all",
            )}
          >
            <span
              className={cn(
                slackStyles.accentBadge,
                slackStyles.avatarSm,
                "inline-flex size-5 shrink-0 items-center justify-center",
              )}
            >
              <MessageSquareTextIcon className="size-3" />
            </span>
            <span
              className={cn(
                slackStyles.link,
                "shrink-0 text-xs font-bold group-hover/thread:underline",
              )}
            >
              {message.replyCount} 条回复
            </span>
            {latestReplyLabel ? (
              <span className={cn(slackStyles.msgTime, "truncate")}>
                最后回复 {latestReplyLabel}
              </span>
            ) : null}
            <ChevronRightIcon
              className={cn(
                slackStyles.inkMuted,
                "ml-auto size-3.5 shrink-0 opacity-0 transition-opacity group-hover/thread:opacity-100",
              )}
            />
          </button>
        ) : null}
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
      className={cn(slackStyles.card, "m-3.5 flex flex-col gap-3 rounded-xl p-4 shadow-xs")}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className={cn(slackStyles.ink, "text-sm font-bold")}>一键绑定 {label}</div>
          <p className={cn(slackStyles.inkMuted, "mt-0.5 text-xs")}>
            选择 {label} 所在的 Slack 私聊或频道，之后点顶部标签即可直达。
          </p>
        </div>
        <button
          type="button"
          aria-label="刷新 Slack 会话"
          onClick={onRefreshConversations}
          disabled={loadingConversations}
          className={cn(
            slackStyles.outlineBtn,
            "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md disabled:opacity-50",
          )}
        >
          <RefreshCwIcon className={cn("size-3.5", loadingConversations && "animate-spin")} />
        </button>
      </div>

      <label className="flex flex-col gap-1 text-xs">
        <span className={cn(slackStyles.ink, "font-semibold")}>选择私聊或频道</span>
        <select
          aria-label={`快速绑定 ${label} 会话`}
          value={channelId}
          onChange={(event) => setChannelId(event.target.value)}
          className={cn(
            slackStyles.select,
            "h-8 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30",
          )}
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
        <div className={cn(slackStyles.subcard, "flex flex-col gap-2 rounded-lg p-2.5")}>
          <label className="flex flex-col gap-1 text-xs">
            <span className={cn(slackStyles.ink, "font-semibold")}>指定 {label} 机器人成员</span>
            <select
              aria-label={`快速绑定 ${label} 机器人`}
              value={botUserId}
              onChange={(event) => setBotUserId(event.target.value)}
              className={cn(
                slackStyles.select,
                "h-8 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30",
              )}
            >
              <option value="">不指定机器人</option>
              {sortedUsers.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.isBot ? `[Bot] ${user.displayName}` : user.displayName}
                </option>
              ))}
            </select>
          </label>
          <label className={cn(slackStyles.ink, "flex items-center gap-2 text-xs")}>
            <input
              type="checkbox"
              checked={autoMentionInChannel}
              onChange={(event) => setAutoMentionInChannel(event.target.checked)}
              className={cn(slackStyles.checkbox, "size-3.5 rounded")}
            />
            <span>发送时自动 @该机器人</span>
          </label>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button size="xs" variant="ghost" onClick={onOpenSettings}>
          打开完整设置
        </Button>
        <button
          type="button"
          disabled={!channelId || saving}
          onClick={() => void handleConfirm()}
          className={cn(
            slackStyles.btnGreen,
            "inline-flex h-7 cursor-pointer items-center justify-center rounded-md px-3 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
          )}
        >
          {saving ? "绑定中…" : `立即绑定 ${label}`}
        </button>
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
      className={cn(
        slackStyles.canvasSubtle,
        "flex flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs",
      )}
    >
      {status?.configured ? (
        <div className="flex items-center justify-between gap-2">
          <span className={cn(slackStyles.ink, "text-sm font-bold")}>Slack 接入与绑定</span>
          <Button size="xs" variant="ghost" onClick={onBackToChat}>
            返回聊天
          </Button>
        </div>
      ) : null}

      <section className={cn(slackStyles.card, "flex flex-col gap-2.5 rounded-xl p-3 shadow-2xs")}>
        <div className="flex items-center justify-between gap-2">
          <span className={cn(slackStyles.ink, "text-xs font-bold")}>30 秒极简接入 Slack</span>
          <a
            href={manifestUrl}
            target="_blank"
            rel="noreferrer"
            className={cn(
              slackStyles.link,
              "inline-flex items-center gap-1 text-2xs font-medium hover:underline",
            )}
          >
            <span>打开 api.slack.com/apps</span>
            <ExternalLinkIcon className="size-3" />
          </a>
        </div>

        <ol
          className={cn(
            slackStyles.inkMuted,
            "list-decimal space-y-1 pl-4 text-2xs leading-relaxed",
          )}
        >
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
            className={cn(
              slackStyles.outlineBtn,
              slackStyles.ink,
              "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors disabled:opacity-50",
            )}
          >
            {manifestCopied ? (
              <CheckIcon className="size-3.5 text-success" />
            ) : (
              <CopyIcon className={cn(slackStyles.accentIcon, "size-3.5")} />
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
            className={cn(
              slackStyles.connectedBox,
              "flex items-center justify-between gap-2 rounded-lg px-2.5 py-2",
            )}
          >
            <div className="min-w-0">
              <div className={cn(slackStyles.ink, "flex items-center gap-1.5 font-semibold")}>
                <span className={cn(slackStyles.presenceDot, "inline-block size-2 rounded-full")} />
                <span className="truncate">{status.teamName ?? "Slack Workspace"}</span>
                {status.userName ? (
                  <span className={cn(slackStyles.inkMuted, "truncate text-2xs font-normal")}>
                    · @{status.userName}
                  </span>
                ) : null}
              </div>
              {status.maskedToken ? (
                <div className={cn(slackStyles.inkMuted, "mt-0.5 truncate font-mono text-2xs")}>
                  {status.maskedToken}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              data-slack-delete-token=""
              disabled={deletingToken}
              onClick={() => void handleDeleteToken()}
              className={cn(
                slackStyles.dangerBtn,
                "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors disabled:opacity-50",
              )}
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
          <button
            type="button"
            data-slack-save-token=""
            disabled={savingToken}
            onClick={() => void handleSaveToken()}
            className={cn(
              slackStyles.btnGreen,
              "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md px-2.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
            )}
          >
            {savingToken ? "验证中…" : "验证并保存"}
          </button>
        </div>

        {tokenError ? (
          <div role="alert" className={cn(slackStyles.dangerText, "text-2xs")}>
            {tokenError}
          </div>
        ) : null}
      </section>

      {status?.configured ? (
        <section
          className={cn(slackStyles.card, "flex flex-col gap-2.5 rounded-xl p-3 shadow-2xs")}
        >
          <div className="flex items-center justify-between gap-2">
            <span className={cn(slackStyles.ink, "text-xs font-bold")}>Muse 与 Dot 绑定</span>
            <button
              type="button"
              aria-label="刷新频道与成员"
              onClick={onRefreshConversations}
              disabled={loadingConversations}
              className={cn(
                slackStyles.outlineBtn,
                "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs disabled:opacity-50",
              )}
            >
              <RefreshCwIcon className={cn("size-3", loadingConversations && "animate-spin")} />
              <span>刷新列表</span>
            </button>
          </div>

          {renderPersonaEditor("muse", museForm, setMuseForm)}
          {renderPersonaEditor("dot", dotForm, setDotForm)}

          {personaError ? (
            <div role="alert" className={cn(slackStyles.dangerText, "text-2xs")}>
              {personaError}
            </div>
          ) : null}

          <div className="flex justify-end">
            <button
              type="button"
              data-slack-save-personas=""
              disabled={savingPersonas}
              onClick={() => void handleSavePersonas()}
              className={cn(
                slackStyles.btnGreen,
                "inline-flex h-7 cursor-pointer items-center justify-center rounded-md px-3 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              )}
            >
              {savingPersonas ? "保存中…" : "保存绑定"}
            </button>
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

  const [messagesState, setMessagesState] = useState<{
    readonly channelId: string;
    readonly items: readonly SlackMessageData[];
  } | null>(null);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);

  const [threadState, setThreadState] = useState<{
    readonly streamKey: string;
    readonly items: readonly SlackMessageData[];
  } | null>(null);
  const [loadingThread, setLoadingThread] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);

  const [pendingMessages, setPendingMessages] = useState<readonly OptimisticSlackMessage[]>([]);
  const [savingLibraryKey, setSavingLibraryKey] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<{
    readonly url: string;
    readonly name: string;
  } | null>(null);
  const [unseenStreamKey, setUnseenStreamKey] = useState<string | null>(null);
  const [scrollNonce, setScrollNonce] = useState(0);

  const lastMarkedTsByChannelRef = useRef<Map<string, string>>(new Map());
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const forceScrollBottomRef = useRef(false);
  const lastTailSigByStreamRef = useRef<Map<string, string>>(new Map());
  const pendingSeqRef = useRef(0);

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

  const activeStreamKey = activeChannelId ? `${activeChannelId}:${activeThreadTs ?? "main"}` : null;
  const messages =
    activeChannelId !== null && messagesState?.channelId === activeChannelId
      ? messagesState.items
      : [];
  const threadMessages =
    activeStreamKey !== null &&
    activeThreadTs !== null &&
    threadState?.streamKey === activeStreamKey
      ? threadState.items
      : [];
  const activePendingMessages = activeStreamKey
    ? pendingMessages.filter((item) => item.streamKey === activeStreamKey)
    : [];
  const pendingTailSig = activePendingMessages
    .map((item) => `${item.localId}:${item.status}`)
    .join("|");
  const baseStreamTailSig = computeStreamTailSignature(
    activeThreadTs !== null ? threadMessages : messages,
  );
  const activeStreamTailSig = pendingTailSig
    ? `${baseStreamTailSig}#${pendingTailSig}`
    : baseStreamTailSig;
  const hasUnseenBelow = unseenStreamKey !== null && unseenStreamKey === activeStreamKey;

  const draftKey = activeStreamKey ?? `tab:${activeTab}`;
  const draftText = draftsByKey[draftKey] ?? "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps message list DOM scrollTop pinned to the latest rendered message after channel load, send, or polled updates
  useLayoutEffect(() => {
    if (scrollNonce === 0 || showSettingsView || !activeStreamKey || !activeStreamTailSig) return;
    if (!forceScrollBottomRef.current) return;
    const el = messageListRef.current;
    if (!el) return;
    forceScrollBottomRef.current = false;
    isNearBottomRef.current = true;
    el.scrollTop = el.scrollHeight;
  }, [scrollNonce, activeStreamKey, activeStreamTailSig, showSettingsView]);

  const handleMessageListScroll = () => {
    const nearBottom = isScrollElementNearBottom(messageListRef.current);
    isNearBottomRef.current = nearBottom;
    if (nearBottom && unseenStreamKey !== null) {
      setUnseenStreamKey(null);
    }
  };

  const handleMessageImageLoad = () => {
    const el = messageListRef.current;
    if (el && isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  };

  const handleJumpToLatest = () => {
    const el = messageListRef.current;
    isNearBottomRef.current = true;
    forceScrollBottomRef.current = false;
    setUnseenStreamKey(null);
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  };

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
          const streamKey = `${activeChannelId}:main`;
          const nextTailSig = computeStreamTailSignature(res.messages);
          const prevTailSig = lastTailSigByStreamRef.current.get(streamKey);
          lastTailSigByStreamRef.current.set(streamKey, nextTailSig);
          if (initial) {
            forceScrollBottomRef.current = true;
            isNearBottomRef.current = true;
            setUnseenStreamKey((curr) => (curr === streamKey ? null : curr));
            setScrollNonce((n) => n + 1);
          } else if (nextTailSig && nextTailSig !== prevTailSig) {
            if (isScrollElementNearBottom(messageListRef.current)) {
              forceScrollBottomRef.current = true;
              isNearBottomRef.current = true;
              setUnseenStreamKey((curr) => (curr === streamKey ? null : curr));
              setScrollNonce((n) => n + 1);
            } else {
              setUnseenStreamKey(streamKey);
            }
          }
          setMessagesState({ channelId: activeChannelId, items: res.messages });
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
          const streamKey = `${activeChannelId}:${activeThreadTs}`;
          const nextTailSig = computeStreamTailSignature(res.messages);
          const prevTailSig = lastTailSigByStreamRef.current.get(streamKey);
          lastTailSigByStreamRef.current.set(streamKey, nextTailSig);
          if (initial) {
            forceScrollBottomRef.current = true;
            isNearBottomRef.current = true;
            setUnseenStreamKey((curr) => (curr === streamKey ? null : curr));
            setScrollNonce((n) => n + 1);
          } else if (nextTailSig && nextTailSig !== prevTailSig) {
            if (isScrollElementNearBottom(messageListRef.current)) {
              forceScrollBottomRef.current = true;
              isNearBottomRef.current = true;
              setUnseenStreamKey((curr) => (curr === streamKey ? null : curr));
              setScrollNonce((n) => n + 1);
            } else {
              setUnseenStreamKey(streamKey);
            }
          }
          setThreadState({ streamKey, items: res.messages });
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
      setMessagesState(null);
      setThreadState(null);
      setPendingMessages([]);
      setUnseenStreamKey(null);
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

  const showAutoMentionHint =
    (activeTab === "muse" || activeTab === "dot") &&
    activePersonaBinding !== null &&
    activePersonaBinding.channelId !== null &&
    (activeConversation?.type ?? activePersonaBinding.channelType) !== "im" &&
    activePersonaBinding.autoMentionInChannel;

  const autoMentionTargetName =
    activePersonaBinding?.botDisplayName ||
    (activeTab === "muse" ? "Muse" : activeTab === "dot" ? "Dot" : "");

  const currentUserRecord = status?.userId
    ? (users.find((u) => u.id === status.userId) ?? null)
    : null;
  const currentUserDisplayName = currentUserRecord?.displayName || status?.userName || "我";
  const currentUserSeed = status?.userId || currentUserDisplayName;
  const currentUserAvatarUrl = currentUserRecord?.avatarUrl ?? null;

  const dispatchPendingMessage = async (entry: OptimisticSlackMessage) => {
    try {
      const res = await sendSlackMessage(environmentId, {
        channelId: entry.channelId,
        text: entry.rawInputText,
        ...(entry.threadTs ? { threadTs: entry.threadTs } : {}),
        ...(entry.personaKey ? { personaKey: entry.personaKey } : {}),
      });
      setPendingMessages((prev) => prev.filter((item) => item.localId !== entry.localId));
      if (isScrollElementNearBottom(messageListRef.current)) {
        forceScrollBottomRef.current = true;
        isNearBottomRef.current = true;
        setUnseenStreamKey((curr) => (curr === entry.streamKey ? null : curr));
        setScrollNonce((n) => n + 1);
      }
      if (entry.threadTs) {
        if (res.message) {
          const sentMsg = res.message;
          setThreadState((prev) => {
            if (prev && prev.streamKey !== entry.streamKey) return prev;
            const base = prev?.streamKey === entry.streamKey ? prev.items : [];
            const nextItems = base.some((m) => m.ts === sentMsg.ts) ? base : [...base, sentMsg];
            lastTailSigByStreamRef.current.set(
              entry.streamKey,
              computeStreamTailSignature(nextItems),
            );
            return { streamKey: entry.streamKey, items: nextItems };
          });
        } else {
          const refreshed = await fetchSlackThread(environmentId, entry.channelId, entry.threadTs, {
            limit: 50,
          });
          lastTailSigByStreamRef.current.set(
            entry.streamKey,
            computeStreamTailSignature(refreshed.messages),
          );
          setThreadState((prev) =>
            prev && prev.streamKey !== entry.streamKey
              ? prev
              : { streamKey: entry.streamKey, items: refreshed.messages },
          );
        }
      } else if (res.message) {
        const sentMsg = res.message;
        setMessagesState((prev) => {
          if (prev && prev.channelId !== entry.channelId) return prev;
          const base = prev?.channelId === entry.channelId ? prev.items : [];
          const nextItems = base.some((m) => m.ts === sentMsg.ts) ? base : [...base, sentMsg];
          lastTailSigByStreamRef.current.set(
            entry.streamKey,
            computeStreamTailSignature(nextItems),
          );
          return { channelId: entry.channelId, items: nextItems };
        });
      } else {
        const refreshed = await fetchSlackMessages(environmentId, entry.channelId, { limit: 40 });
        lastTailSigByStreamRef.current.set(
          entry.streamKey,
          computeStreamTailSignature(refreshed.messages),
        );
        setMessagesState((prev) =>
          prev && prev.channelId !== entry.channelId
            ? prev
            : { channelId: entry.channelId, items: refreshed.messages },
        );
      }
    } catch (err) {
      const errorMessage = err instanceof WorkbenchApiError ? err.message : "请稍后重试。";
      setPendingMessages((prev) =>
        prev.map((item) =>
          item.localId === entry.localId ? { ...item, status: "failed", errorMessage } : item,
        ),
      );
      toastManager.add({
        type: "error",
        title: "发送 Slack 消息失败",
        description: errorMessage,
      });
    }
  };

  const handleSend = () => {
    const trimmed = draftText.trim();
    if (!trimmed || !activeChannelId) return;
    const streamKey = `${activeChannelId}:${activeThreadTs ?? "main"}`;
    const personaKey = activeTab === "muse" || activeTab === "dot" ? activeTab : undefined;
    const needsAutoMentionPrefix =
      showAutoMentionHint &&
      autoMentionTargetName.length > 0 &&
      !trimmed.includes(`@${autoMentionTargetName}`);
    const displayText = needsAutoMentionPrefix ? `@${autoMentionTargetName} ${trimmed}` : trimmed;
    pendingSeqRef.current += 1;
    const entry: OptimisticSlackMessage = {
      localId: `pending-${Date.now()}-${pendingSeqRef.current}`,
      streamKey,
      channelId: activeChannelId,
      threadTs: activeThreadTs,
      ...(personaKey ? { personaKey } : {}),
      rawInputText: trimmed,
      displayText,
      createdAtMs: Date.now(),
      status: "sending",
      errorMessage: null,
    };

    useSlackCompanionStore.getState().clearDraft(draftKey);
    forceScrollBottomRef.current = true;
    isNearBottomRef.current = true;
    setUnseenStreamKey(null);
    setPendingMessages((prev) => [...prev, entry]);
    setScrollNonce((n) => n + 1);
    void dispatchPendingMessage(entry);
  };

  const handleRetryPending = (entry: OptimisticSlackMessage) => {
    const retrying: OptimisticSlackMessage = {
      ...entry,
      status: "sending",
      errorMessage: null,
      createdAtMs: Date.now(),
    };
    setPendingMessages((prev) =>
      prev.map((item) => (item.localId === entry.localId ? retrying : item)),
    );
    void dispatchPendingMessage(retrying);
  };

  const handleRestorePendingDraft = (entry: OptimisticSlackMessage) => {
    const store = useSlackCompanionStore.getState();
    const existing = store.draftsByKey[entry.streamKey] ?? "";
    const nextDraft = existing.trim() ? `${existing}\n${entry.rawInputText}` : entry.rawInputText;
    store.setDraft(entry.streamKey, nextDraft);
    setPendingMessages((prev) => prev.filter((item) => item.localId !== entry.localId));
  };

  const handleDismissPending = (localId: string) => {
    setPendingMessages((prev) => prev.filter((item) => item.localId !== localId));
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      handleSend();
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
  const filteredChannelConvs = filteredConversations.filter(
    (conv) => conv.type === "public_channel" || conv.type === "private_channel",
  );
  const filteredDirectConvs = filteredConversations.filter(
    (conv) => conv.type === "im" || conv.type === "mpim",
  );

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

  const activeChannelType = activeConversation?.type ?? activePersonaBinding?.channelType ?? null;
  const activeChannelDisplayName = activeChannelTitle.replace(/^#/u, "");
  const activeThreadRepliesCount = Math.max(0, threadMessages.length - 1);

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
        slackStyles.dockShell,
        mode === "float"
          ? cn(
              slackStyles.dockShellFloat,
              "fixed z-[60] flex max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-xl border shadow-2xl",
              !isCustomFloating && "top-[calc(var(--workspace-topbar-height,52px)+4px)] right-3",
              !isCustomFloating && effectiveFloatHeight === null && "bottom-3",
              draggingWindow && slackStyles.dockShellDragging,
            )
          : "relative flex h-full max-w-[55vw] shrink-0 flex-col overflow-hidden border-l pt-(--workspace-topbar-height)",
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
        className={cn(
          slackStyles.resizeEdge,
          "absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize outline-hidden transition-colors",
        )}
      />
      {mode === "float" && isCustomFloating ? (
        <div
          aria-hidden="true"
          data-slack-resize-right=""
          onMouseDown={handleRightResizeMouseDown}
          className={cn(
            slackStyles.resizeEdge,
            "absolute inset-y-0 right-0 z-20 w-1.5 cursor-col-resize transition-colors",
          )}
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
            className={cn(
              slackStyles.resizeEdge,
              "absolute inset-x-3 bottom-0 z-20 h-1.5 cursor-row-resize transition-colors",
            )}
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
          slackStyles.topbar,
          "flex shrink-0 items-center justify-between gap-1.5 px-2.5 py-2",
          mode === "dock" && slackStyles.topbarDock,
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
                  className="inline-flex shrink-0 items-center text-white/55 hover:text-white/85"
                >
                  <GripVerticalIcon className="size-3.5" />
                </span>
              }
            />
          ) : (
            <span
              aria-hidden="true"
              className="mr-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-white/15 font-bold text-white"
            >
              <HashIcon className="size-3" />
            </span>
          )}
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
              "relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-semibold transition-colors outline-hidden ring-white/50 focus-visible:ring-2 focus-visible:ring-inset",
              activeTab === "muse" && !showSettingsView
                ? "bg-white/20 text-white shadow-xs"
                : "text-white/75 hover:bg-white/10 hover:text-white",
            )}
          >
            <span>Muse</span>
            {museUnread ? (
              <span
                aria-label="Muse 有未读回复"
                data-slack-tab-unread="muse"
                className={cn(slackStyles.topbarUnread, "inline-block size-2 rounded-full")}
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
              "relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-semibold transition-colors outline-hidden ring-white/50 focus-visible:ring-2 focus-visible:ring-inset",
              activeTab === "dot" && !showSettingsView
                ? "bg-white/20 text-white shadow-xs"
                : "text-white/75 hover:bg-white/10 hover:text-white",
            )}
          >
            <span>Dot</span>
            {dotUnread ? (
              <span
                aria-label="Dot 有未读回复"
                data-slack-tab-unread="dot"
                className={cn(slackStyles.topbarUnread, "inline-block size-2 rounded-full")}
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
                    "inline-flex h-7 min-w-0 max-w-36 cursor-pointer items-center gap-1 rounded-md border px-2 text-xs font-medium transition-colors outline-hidden ring-white/50 focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-45",
                    activeTab === "channel" && !showSettingsView
                      ? "border-white/30 bg-white/20 text-white"
                      : "border-white/15 bg-white/10 text-white/85 hover:bg-white/15 hover:text-white",
                  )}
                >
                  <HashIcon className="size-3 shrink-0 opacity-75" />
                  <span className="truncate">{selectedChannelLabel.replace(/^#/u, "")}</span>
                  <ChevronDownIcon className="size-3 shrink-0 opacity-80" />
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
              <div className={slackStyles.popoverTheme}>
                <div className="flex items-center gap-1.5 border-b border-border/70 pb-2">
                  <div className="relative min-w-0 flex-1">
                    <SearchIcon
                      className={cn(
                        slackStyles.inkMuted,
                        "pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2",
                      )}
                    />
                    <input
                      type="text"
                      aria-label="搜索 Slack 频道或私聊"
                      data-slack-channel-search=""
                      value={channelQuery}
                      onChange={(event) => setChannelQuery(event.target.value)}
                      placeholder="跳转到频道或私聊…"
                      className={cn(
                        slackStyles.select,
                        "h-7 w-full rounded-md pr-2 pl-7 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30",
                      )}
                    />
                  </div>
                  <button
                    type="button"
                    aria-label="刷新频道列表"
                    onClick={() => void loadConversationsList(true)}
                    disabled={loadingConversations}
                    className={cn(
                      slackStyles.outlineBtn,
                      "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md disabled:opacity-50",
                    )}
                  >
                    <RefreshCwIcon
                      className={cn("size-3.5", loadingConversations && "animate-spin")}
                    />
                  </button>
                </div>
                <div className="mt-1.5 flex max-h-72 flex-col gap-2 overflow-y-auto">
                  {loadingConversations && conversations.length === 0 ? (
                    <div
                      className={cn(
                        slackStyles.inkMuted,
                        "flex items-center justify-center gap-2 py-4 text-xs",
                      )}
                    >
                      <Spinner className="size-3.5" />
                      <span>加载频道列表…</span>
                    </div>
                  ) : filteredConversations.length === 0 ? (
                    <div className={cn(slackStyles.inkMuted, "py-4 text-center text-xs")}>
                      未找到匹配的频道或私聊
                    </div>
                  ) : (
                    <>
                      {filteredChannelConvs.length > 0 ? (
                        <div className="flex flex-col gap-0.5">
                          <div
                            className={cn(
                              slackStyles.inkMuted,
                              "px-2 py-0.5 text-2xs font-semibold",
                            )}
                          >
                            频道
                          </div>
                          {filteredChannelConvs.map((conv) => {
                            const isSelected =
                              activeTab === "channel" && selectedChannelId === conv.id;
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
                                    ? cn(slackStyles.channelItemActive, "font-semibold")
                                    : slackStyles.channelItem,
                                )}
                              >
                                {renderConversationIcon(conv, isSelected)}
                                <span className="min-w-0 flex-1 truncate">{conv.displayName}</span>
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      {filteredDirectConvs.length > 0 ? (
                        <div className="flex flex-col gap-0.5">
                          <div
                            className={cn(
                              slackStyles.inkMuted,
                              "px-2 py-0.5 text-2xs font-semibold",
                            )}
                          >
                            私聊
                          </div>
                          {filteredDirectConvs.map((conv) => {
                            const isSelected =
                              activeTab === "channel" && selectedChannelId === conv.id;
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
                                    ? cn(slackStyles.channelItemActive, "font-semibold")
                                    : slackStyles.channelItem,
                                )}
                              >
                                {renderConversationIcon(conv, isSelected)}
                                <span className="min-w-0 flex-1 truncate">{conv.displayName}</span>
                                {conv.isBot ? (
                                  <span
                                    className={cn(
                                      "shrink-0 px-1 py-px",
                                      isSelected
                                        ? "rounded bg-white/20 text-3xs font-semibold text-white"
                                        : slackStyles.appBadge,
                                    )}
                                  >
                                    APP
                                  </span>
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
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
                className={cn(
                  "inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors outline-hidden ring-white/50 focus-visible:ring-2 focus-visible:ring-inset",
                  mode === "dock"
                    ? "bg-white/20 text-white"
                    : "text-white/75 hover:bg-white/15 hover:text-white",
                )}
              >
                {mode === "float" ? (
                  <PinIcon className="size-3.5" />
                ) : (
                  <PinOffIcon className="size-3.5" />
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
                  "inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors outline-hidden ring-white/50 focus-visible:ring-2 focus-visible:ring-inset",
                  settingsOpen
                    ? "bg-white/20 text-white"
                    : "text-white/75 hover:bg-white/15 hover:text-white",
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
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-white/75 transition-colors hover:bg-white/15 hover:text-white outline-hidden ring-white/50 focus-visible:ring-2 focus-visible:ring-inset"
              >
                <PanelRightCloseIcon className="size-3.5" />
              </button>
            }
          />
        </div>
      </header>

      {loadingStatus ? (
        <div
          className={cn(
            slackStyles.inkMuted,
            "flex flex-1 items-center justify-center gap-2 text-xs",
          )}
        >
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
          <div className={cn(slackStyles.canvasSubtle, "flex-1 overflow-y-auto")}>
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
          <div
            className={cn(
              slackStyles.inkMuted,
              "flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs",
            )}
          >
            <HashIcon className="size-6 opacity-45" />
            <span>请从顶部「频道」下拉列表选择一个会话</span>
          </div>
        )
      ) : (
        <>
          <div
            className={cn(
              slackStyles.subheader,
              "flex shrink-0 items-center justify-between gap-2 px-3.5 py-2",
            )}
          >
            {activeThreadTs !== null ? (
              <>
                <div className="flex min-w-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-slack-thread-back=""
                    aria-label="返回主会话"
                    onClick={() => useSlackCompanionStore.getState().setActiveThreadTs(null)}
                    className={cn(
                      slackStyles.hoverBtn,
                      "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors",
                    )}
                  >
                    <ArrowLeftIcon className="size-3.5" />
                  </button>
                  <span className={cn(slackStyles.ink, "shrink-0 text-sm font-extrabold")}>
                    线程
                  </span>
                  <span className={cn(slackStyles.inkMuted, "truncate text-xs")}>
                    {activeChannelTitle}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    data-slack-cite-thread={activeThreadTs}
                    onClick={handleCiteCurrentThread}
                    className={cn(
                      slackStyles.outlineBtnCite,
                      "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors",
                    )}
                  >
                    <QuoteIcon className="size-3" />
                    <span>引到当前对话</span>
                  </button>
                  <button
                    type="button"
                    data-slack-save-thread-library=""
                    disabled={savingLibraryKey === `thread:${activeThreadTs}`}
                    onClick={() => void handleSaveThreadToLibrary()}
                    className={cn(
                      slackStyles.outlineBtn,
                      "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors disabled:opacity-50",
                    )}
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
                  {activeChannelType === "im" || activeChannelType === "mpim" ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        slackStyles.presenceDot,
                        "inline-block size-2.5 shrink-0 rounded-full",
                      )}
                    />
                  ) : activeChannelType === "private_channel" ? (
                    <LockIcon className={cn(slackStyles.ink, "size-3.5 shrink-0")} />
                  ) : (
                    <HashIcon className={cn(slackStyles.ink, "size-4 shrink-0")} />
                  )}
                  <span className={cn(slackStyles.channelTitle, "truncate")}>
                    {activeChannelDisplayName}
                  </span>
                  {activeTab === "muse" || activeTab === "dot" ? (
                    <span className={cn(slackStyles.personaTag, "shrink-0 px-1.5 py-0.5")}>
                      {personaLabel(activeTab)}
                    </span>
                  ) : null}
                  {activeConversation?.topic ? (
                    <span
                      className={cn(
                        slackStyles.inkMuted,
                        "hidden min-w-0 truncate border-l border-border/70 pl-2 text-xs sm:inline",
                      )}
                    >
                      {activeConversation.topic}
                    </span>
                  ) : null}
                </div>
                <span
                  className={cn(
                    slackStyles.inkMuted,
                    "inline-flex shrink-0 items-center gap-1.5 text-2xs",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(slackStyles.presenceDot, "inline-block size-1.5 rounded-full")}
                  />
                  <span>实时同步</span>
                </span>
              </>
            )}
          </div>

          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              ref={messageListRef}
              data-slack-message-list=""
              onScroll={handleMessageListScroll}
              className={cn(
                slackStyles.canvas,
                "flex min-h-0 flex-1 flex-col overflow-y-auto pt-4 pb-2",
              )}
            >
              {activeThreadTs !== null ? (
                loadingThread && threadMessages.length === 0 ? (
                  <div
                    className={cn(
                      slackStyles.inkMuted,
                      "flex flex-1 items-center justify-center gap-2 text-xs",
                    )}
                  >
                    <Spinner className="size-4" />
                    <span>正在加载 Thread…</span>
                  </div>
                ) : threadError && threadMessages.length === 0 ? (
                  <div className={cn(slackStyles.dangerText, "px-4 py-6 text-center text-xs")}>
                    {threadError}
                  </div>
                ) : threadMessages.length === 0 && activePendingMessages.length === 0 ? (
                  <div className={cn(slackStyles.inkMuted, "px-4 py-6 text-center text-xs")}>
                    该 Thread 暂无消息
                  </div>
                ) : (
                  <>
                    {threadMessages.map((msg, idx) => {
                      const prev = idx > 1 ? threadMessages[idx - 1] : undefined;
                      const compact = idx > 1 && isSlackCompactContinuation(prev, msg);
                      return (
                        <div key={msg.ts}>
                          <SlackMessageRow
                            environmentId={environmentId}
                            message={msg}
                            compact={compact}
                            inThreadView
                            savingLibraryKey={savingLibraryKey}
                            onOpenThread={(ts) =>
                              useSlackCompanionStore.getState().setActiveThreadTs(ts)
                            }
                            onCiteMessage={handleCiteMessage}
                            onSaveMessageToLibrary={(item) => void handleSaveMessageToLibrary(item)}
                            onPreviewImage={setPreviewImage}
                            onImageLoad={handleMessageImageLoad}
                          />
                          {idx === 0 ? (
                            <div
                              data-slack-thread-divider=""
                              className="my-2 flex items-center gap-2.5 px-3.5 select-none"
                            >
                              <span className={cn(slackStyles.msgTime, "shrink-0 font-medium")}>
                                {activeThreadRepliesCount > 0
                                  ? `${activeThreadRepliesCount} 条回复`
                                  : "暂无回复"}
                              </span>
                              <div className={cn(slackStyles.dateLine, "h-px flex-1")} />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                    {activePendingMessages.map((item, pIdx) => {
                      const prevReal =
                        pIdx === 0 && threadMessages.length > 1 ? threadMessages.at(-1) : undefined;
                      const compact =
                        pIdx > 0 ||
                        (prevReal !== undefined &&
                          prevReal.isMine &&
                          !prevReal.isBot &&
                          item.createdAtMs - prevReal.createdAtMs <= 5 * 60 * 1000);
                      return (
                        <SlackPendingMessageRow
                          key={item.localId}
                          item={item}
                          senderName={currentUserDisplayName}
                          senderSeed={currentUserSeed}
                          senderAvatarUrl={currentUserAvatarUrl}
                          compact={compact}
                          inThreadView
                          onRetry={handleRetryPending}
                          onRestoreDraft={handleRestorePendingDraft}
                          onDismiss={handleDismissPending}
                        />
                      );
                    })}
                  </>
                )
              ) : loadingMessages && messages.length === 0 && activePendingMessages.length === 0 ? (
                <div
                  className={cn(
                    slackStyles.inkMuted,
                    "flex flex-1 items-center justify-center gap-2 text-xs",
                  )}
                >
                  <Spinner className="size-4" />
                  <span>正在加载消息…</span>
                </div>
              ) : messagesError && messages.length === 0 && activePendingMessages.length === 0 ? (
                <div className={cn(slackStyles.dangerText, "px-4 py-6 text-center text-xs")}>
                  {messagesError}
                </div>
              ) : messages.length === 0 && activePendingMessages.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-8 text-center">
                  <div
                    className={cn(
                      slackStyles.accentBadge,
                      "inline-flex size-10 items-center justify-center rounded-xl",
                    )}
                  >
                    <HashIcon className="size-5" />
                  </div>
                  <div className={cn(slackStyles.ink, "text-sm font-bold")}>
                    {activeChannelTitle}
                  </div>
                  <p className={cn(slackStyles.inkMuted, "text-xs")}>
                    暂无历史消息，发一句开始聊吧
                  </p>
                </div>
              ) : (
                <>
                  {messages.map((msg, idx) => {
                    const prev = idx > 0 ? messages[idx - 1] : undefined;
                    const dayKey = getSlackDayKey(msg.createdAtMs);
                    const prevDayKey = prev ? getSlackDayKey(prev.createdAtMs) : "";
                    const showDateDivider = dayKey !== "" && (idx === 0 || dayKey !== prevDayKey);
                    const compact = !showDateDivider && isSlackCompactContinuation(prev, msg);
                    return (
                      <div key={msg.ts}>
                        {showDateDivider ? (
                          <SlackDateDivider label={formatSlackDateDivider(msg.createdAtMs)} />
                        ) : null}
                        <SlackMessageRow
                          environmentId={environmentId}
                          message={msg}
                          compact={compact}
                          inThreadView={false}
                          savingLibraryKey={savingLibraryKey}
                          onOpenThread={(ts) =>
                            useSlackCompanionStore.getState().setActiveThreadTs(ts)
                          }
                          onCiteMessage={handleCiteMessage}
                          onSaveMessageToLibrary={(item) => void handleSaveMessageToLibrary(item)}
                          onPreviewImage={setPreviewImage}
                          onImageLoad={handleMessageImageLoad}
                        />
                      </div>
                    );
                  })}
                  {activePendingMessages.map((item, pIdx) => {
                    const prevReal = pIdx === 0 ? messages.at(-1) : undefined;
                    const dayKey = getSlackDayKey(item.createdAtMs);
                    const prevDayKey =
                      pIdx > 0
                        ? getSlackDayKey(activePendingMessages[pIdx - 1]!.createdAtMs)
                        : prevReal
                          ? getSlackDayKey(prevReal.createdAtMs)
                          : "";
                    const showDateDivider =
                      dayKey !== "" && (prevDayKey === "" || dayKey !== prevDayKey);
                    const compact =
                      !showDateDivider &&
                      (pIdx > 0 ||
                        (prevReal !== undefined &&
                          prevReal.isMine &&
                          !prevReal.isBot &&
                          item.createdAtMs - prevReal.createdAtMs <= 5 * 60 * 1000));
                    return (
                      <div key={item.localId}>
                        {showDateDivider ? (
                          <SlackDateDivider label={formatSlackDateDivider(item.createdAtMs)} />
                        ) : null}
                        <SlackPendingMessageRow
                          item={item}
                          senderName={currentUserDisplayName}
                          senderSeed={currentUserSeed}
                          senderAvatarUrl={currentUserAvatarUrl}
                          compact={compact}
                          inThreadView={false}
                          onRetry={handleRetryPending}
                          onRestoreDraft={handleRestorePendingDraft}
                          onDismiss={handleDismissPending}
                        />
                      </div>
                    );
                  })}
                </>
              )}
            </div>

            {hasUnseenBelow ? (
              <button
                type="button"
                data-slack-jump-latest=""
                onClick={handleJumpToLatest}
                className={cn(
                  slackStyles.jumpLatestPill,
                  "absolute bottom-2 left-1/2 z-20 inline-flex -translate-x-1/2 cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold shadow-md transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
                )}
              >
                <ArrowDownIcon className="size-3.5" />
                <span>有新消息</span>
              </button>
            ) : null}
          </div>

          <div className={cn(slackStyles.canvas, "shrink-0 px-3 pt-1.5 pb-3")}>
            <div className={cn(slackStyles.composerBox, "overflow-hidden rounded-lg")}>
              {showAutoMentionHint ? (
                <div
                  data-slack-auto-mention-hint=""
                  className={cn(slackStyles.composerHint, "flex items-center gap-1.5 px-2.5 py-1")}
                >
                  <AtSignIcon className={cn(slackStyles.link, "size-3 shrink-0")} />
                  <span>将自动 @{autoMentionTargetName} 发送</span>
                </div>
              ) : null}
              <textarea
                aria-label={activeThreadTs ? "在 Thread 中回复" : `发消息给 ${activeChannelTitle}`}
                data-slack-composer-input=""
                rows={2}
                value={draftText}
                onChange={(event) =>
                  useSlackCompanionStore.getState().setDraft(draftKey, event.target.value)
                }
                onKeyDown={handleComposerKeyDown}
                placeholder={activeThreadTs ? "回复线程…" : `给 ${activeChannelTitle} 发消息`}
                className={cn(
                  slackStyles.composerInput,
                  "block max-h-36 min-h-11 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 leading-relaxed outline-none",
                )}
              />
              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                <span className={cn(slackStyles.msgTime, "truncate opacity-85 select-none")}>
                  Enter 发送 · Shift+Enter 换行
                </span>
                <button
                  type="button"
                  data-slack-send-button=""
                  aria-label="发送 Slack 消息"
                  disabled={draftText.trim().length === 0}
                  onClick={handleSend}
                  className={cn(
                    "inline-flex h-7 w-8 shrink-0 items-center justify-center rounded-md transition-colors outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
                    draftText.trim().length === 0
                      ? cn(slackStyles.sendDisabled, "cursor-not-allowed")
                      : cn(slackStyles.btnGreen, "cursor-pointer shadow-xs"),
                  )}
                >
                  <SendIcon className="size-3.5" />
                </button>
              </div>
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
