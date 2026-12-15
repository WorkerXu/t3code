/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Archify diff review button and prompts */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { GitCompareArrowsIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
} from "../../composerDraftStore";
import type { DiffPanelSelection } from "../../diffPanelStore";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { useWorkbenchLocalEnvironment } from "../skill-search/useSkillSearchInstall";
import {
  WorkbenchApiError,
  fetchArchifyDiffContext,
  type ArchifyDiffContextResponse,
  type ArchifyDiffKind,
} from "../workbench/api";
import {
  MAX_WORKBENCH_MENTIONS_PER_DRAFT,
  useWorkbenchMentionStore,
  type WorkbenchMentionChip,
} from "../workbench-mentions/workbenchMentionStore";

const MAX_TRACKED_AUTO_PROMPTS = 64;
const lastAutoFilledPromptByDraftKey = new Map<string, string>();

function rememberAutoFilledPrompt(draftKey: string, prompt: string): void {
  lastAutoFilledPromptByDraftKey.delete(draftKey);
  lastAutoFilledPromptByDraftKey.set(draftKey, prompt);
  if (lastAutoFilledPromptByDraftKey.size > MAX_TRACKED_AUTO_PROMPTS) {
    const oldestKey = lastAutoFilledPromptByDraftKey.keys().next().value;
    if (oldestKey !== undefined) {
      lastAutoFilledPromptByDraftKey.delete(oldestKey);
    }
  }
}

export function resetArchifyDiffAutoPromptCache(): void {
  lastAutoFilledPromptByDraftKey.clear();
}

function sanitizeSlugSegment(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, 32)
    .replace(/[.-]+$/gu, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function buildArchifyDiffOutputDir(
  context: ArchifyDiffContextResponse,
  commitSha?: string | null,
): string {
  if (context.kind === "commit") {
    const shortSha = sanitizeSlugSegment(
      (commitSha?.trim() || context.headSha || "head").slice(0, 10),
      "commit",
    );
    return `.archify/diff-commit-${shortSha}/`;
  }
  if (context.kind === "branch") {
    const branchSlug = sanitizeSlugSegment(context.branchName || context.repoName, "branch");
    return `.archify/diff-branch-${branchSlug}/`;
  }
  const repoSlug = sanitizeSlugSegment(context.repoName, "workspace");
  return `.archify/diff-${context.kind}-${repoSlug}/`;
}

function buildArchifyDiffChip(
  context: ArchifyDiffContextResponse,
  options?: {
    readonly baseRef?: string | null;
    readonly commitSha?: string | null;
  },
): WorkbenchMentionChip {
  const scopeToken =
    options?.commitSha?.trim() || context.baseRef?.trim() || options?.baseRef?.trim() || "head";
  const repoPath = context.repoPath.trim();
  const repoName = context.repoName.trim() || "仓库";

  return {
    sourceId: "archify-diff",
    itemId: `archify-diff:${repoPath}:${context.kind}:${scopeToken}`,
    label: `架构 Diff · ${repoName}`,
    sublabel: `${context.totalChangedFiles} 个文件 (+${context.totalAdditions}/-${context.totalDeletions})`,
    inlineArchify: {
      kind: "diff",
      repoPath,
      repoName,
      diffKind: context.kind,
      branchName: context.branchName,
      headSha: context.headSha,
      baseRef: context.baseRef,
      mergeBaseSha: context.mergeBaseSha,
      hasOriginRemote: context.hasOriginRemote,
      recommendedSkill: context.recommendedSkill,
      totalChangedFiles: context.totalChangedFiles,
      totalAdditions: context.totalAdditions,
      totalDeletions: context.totalDeletions,
      files: context.files,
      moduleSummary: context.moduleSummary,
    },
  };
}

function buildArchifyDiffPrompt(
  context: ArchifyDiffContextResponse,
  options?: {
    readonly baseRef?: string | null;
    readonly commitSha?: string | null;
  },
): string {
  const outputDir = buildArchifyDiffOutputDir(context, options?.commitSha);
  const effectiveBaseRef = context.baseRef?.trim() || options?.baseRef?.trim() || null;

  if (context.recommendedSkill === "archify-pr") {
    if (context.kind === "commit") {
      const targetCommit = options?.commitSha?.trim() || context.headSha || "HEAD";
      const baseFlagRef = effectiveBaseRef || `${targetCommit}~1`;
      return [
        `请使用已安装的 archify-pr 与 archify Skill，结合附带的架构 Diff 上下文，为仓库 ${context.repoPath} 的提交 ${targetCommit} 生成本地交互式变更架构 Diff HTML 评审图。`,
        `- 变更范围：具体提交 ${targetCommit}（请基于仓库 ${context.repoPath}，显式使用 --base ${baseFlagRef} 对比该提交引入的架构变更）。`,
        `- 输出要求：将交互式 HTML 与配对 JSON 蓝图（含 .delivery.json）输出到 ${outputDir}，保留 JSON 蓝图并在回复中链接该 HTML 文件。`,
        "- 严格约束：仅在本地生成与评审，严禁自动 git push，严禁创建、评论或挂载到任何 GitHub PR / GitLab MR。",
      ].join("\n");
    }

    const baseFlagRef = effectiveBaseRef || "main";
    const branchLabel = context.branchName ? `（当前分支 ${context.branchName}）` : "";
    return [
      `请使用已安装的 archify-pr 与 archify Skill，结合附带的架构 Diff 上下文，为仓库 ${context.repoPath} 生成本地交互式变更架构 Diff HTML 评审图。`,
      `- 变更范围：分支变更${branchLabel}，请基于仓库 ${context.repoPath}，显式使用 --base ${baseFlagRef} 进行架构差异对比。`,
      `- 输出要求：将交互式 HTML 与配对 JSON 蓝图（含 .delivery.json）输出到 ${outputDir}，保留 JSON 蓝图并在回复中链接该 HTML 文件。`,
      "- 严格约束：仅在本地生成与评审，严禁自动 git push，严禁创建、评论或挂载到任何 GitHub PR / GitLab MR。",
    ].join("\n");
  }

  const scopeLabel =
    context.kind === "turn" ? "本轮工作区改动（turn）" : "工作区未提交改动（unstaged）";
  return [
    `请使用已安装的 archify Skill（使用 archify compare architecture 对比改动前后架构结构），结合附带的架构 Diff 上下文，为仓库 ${context.repoPath} 生成本地交互式变更架构 Diff HTML 评审图。`,
    `- 变更范围：${scopeLabel}。当前包含工作区未提交改动，archify-pr 无法读取工作区未提交变更，请不要走 archify-pr，直接对比改动前后结构生成架构 Diff 图。`,
    `- 输出要求：将交互式 HTML 以及改动前后/对比 JSON 蓝图输出到 ${outputDir}，保留 JSON 蓝图并在回复中链接输出的 HTML 文件。`,
    "- 严格约束：仅在本地生成与评审，严禁自动 git push 或修改当前工作区提交状态。",
  ].join("\n");
}

function focusComposerInput(): void {
  requestWorkspaceFocus({ area: "composer" });
  if (typeof document === "undefined") return;
  const editor = document.querySelector<HTMLElement>(
    '[data-workspace-area="composer"] [contenteditable="true"]',
  );
  if (
    editor &&
    !editor.closest(
      '[hidden], [inert], [aria-hidden="true"], [data-chat-column-maximized-away="true"]',
    ) &&
    document.activeElement !== editor
  ) {
    editor.focus({ preventScroll: true });
  }
}

export interface ArchifyDiffButtonProps {
  readonly environmentId: EnvironmentId | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly draftId?: DraftId | null;
  readonly composerDraftTarget?: ComposerThreadTarget;
  readonly gitCwd: string | null | undefined;
  readonly diffKind: DiffPanelSelection["kind"];
  readonly baseRef?: string | null;
  readonly commitSha?: string | null;
  readonly hasChanges?: boolean;
}

export function ArchifyDiffButton({
  environmentId,
  threadRef,
  draftId,
  composerDraftTarget,
  gitCwd,
  diffKind,
  baseRef,
  commitSha,
  hasChanges = true,
}: ArchifyDiffButtonProps) {
  const validDiffKind: ArchifyDiffKind | null =
    diffKind === "branch" || diffKind === "unstaged" || diffKind === "commit" || diffKind === "turn"
      ? diffKind
      : null;
  const normalizedGitCwd =
    typeof gitCwd === "string" && gitCwd.trim().length > 0 ? gitCwd.trim() : null;
  const normalizedBaseRef =
    typeof baseRef === "string" && baseRef.trim().length > 0 ? baseRef.trim() : null;
  const normalizedCommitSha =
    typeof commitSha === "string" && commitSha.trim().length > 0 ? commitSha.trim() : null;

  const eligible =
    environmentId !== null &&
    threadRef !== null &&
    normalizedGitCwd !== null &&
    validDiffKind !== null &&
    hasChanges;
  const isLocalWorkbenchEnv = useWorkbenchLocalEnvironment(eligible ? environmentId : null);

  const requestScopeKey = `${environmentId ?? ""}\0${threadRef?.threadId ?? ""}\0${normalizedGitCwd ?? ""}\0${validDiffKind ?? ""}\0${normalizedBaseRef ?? ""}\0${normalizedCommitSha ?? ""}`;
  const [loadingScopeKey, setLoadingScopeKey] = useState<string | null>(null);
  const loading = loadingScopeKey === requestScopeKey;
  const activeRequestRef = useRef<{
    readonly seq: number;
    readonly scopeKey: string;
    readonly controller: AbortController;
  } | null>(null);
  const requestSeqRef = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight diff-context request when the active scope changes or the button unmounts
  useEffect(() => {
    const active = activeRequestRef.current;
    if (active && active.scopeKey !== requestScopeKey) {
      active.controller.abort();
      activeRequestRef.current = null;
    }
    return () => {
      activeRequestRef.current?.controller.abort();
      activeRequestRef.current = null;
    };
  }, [requestScopeKey]);

  if (!eligible || !isLocalWorkbenchEnv || !validDiffKind || !normalizedGitCwd) {
    return null;
  }

  const draftTarget: ComposerThreadTarget = composerDraftTarget ?? draftId ?? threadRef;
  const draftKey = composerTargetKey(draftTarget);

  const handleClick = async () => {
    if (loading || activeRequestRef.current !== null) return;

    const controller = new AbortController();
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    activeRequestRef.current = { seq, scopeKey: requestScopeKey, controller };
    setLoadingScopeKey(requestScopeKey);

    try {
      const context = await fetchArchifyDiffContext(
        environmentId,
        {
          threadId: threadRef.threadId,
          repoPath: normalizedGitCwd,
          kind: validDiffKind,
          ...(normalizedBaseRef ? { baseRef: normalizedBaseRef } : {}),
          ...(normalizedCommitSha ? { commitSha: normalizedCommitSha } : {}),
        },
        controller.signal,
      );

      if (controller.signal.aborted || activeRequestRef.current?.seq !== seq) {
        return;
      }

      if (context.totalChangedFiles === 0) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "当前范围暂无文件变更，无法生成架构 Diff 图",
            timeout: 3_500,
          }),
        );
        return;
      }

      const chip = buildArchifyDiffChip(context, {
        baseRef: normalizedBaseRef,
        commitSha: normalizedCommitSha,
      });
      const mentionStore = useWorkbenchMentionStore.getState();
      const existingMentions = mentionStore.getMentions(draftKey);
      const existingDiffChips = existingMentions.filter(
        (entry) => entry.sourceId === "archify-diff",
      );
      const nonDiffCount = existingMentions.length - existingDiffChips.length;

      if (nonDiffCount >= MAX_WORKBENCH_MENTIONS_PER_DRAFT) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "引用数量已达上限（最多 4 项）",
            description: "请先在对话输入框中清理部分引用后再试。",
            timeout: 4_000,
          }),
        );
        return;
      }

      for (const oldChip of existingDiffChips) {
        mentionStore.removeMention(draftKey, oldChip.sourceId, oldChip.itemId);
      }

      const addResult = mentionStore.addMention(draftKey, chip);
      if (!addResult.added) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "引用数量已达上限（最多 4 项）",
            description: "请先在对话输入框中清理部分引用后再试。",
            timeout: 4_000,
          }),
        );
        return;
      }

      const draftStore = useComposerDraftStore.getState();
      const currentPrompt = draftStore.getComposerDraft(draftTarget)?.prompt ?? "";
      const lastAutoFilled = lastAutoFilledPromptByDraftKey.get(draftKey);
      const shouldWritePrompt =
        currentPrompt.trim().length === 0 ||
        (lastAutoFilled !== undefined && currentPrompt.trim() === lastAutoFilled.trim());

      if (shouldWritePrompt) {
        const nextPrompt = buildArchifyDiffPrompt(context, {
          baseRef: normalizedBaseRef,
          commitSha: normalizedCommitSha,
        });
        draftStore.setPrompt(draftTarget, nextPrompt);
        rememberAutoFilledPrompt(draftKey, nextPrompt);
      }

      focusComposerInput();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: shouldWritePrompt
            ? "已填入架构 Diff 上下文与指令，确认后回车发送"
            : "已挂载架构 Diff 上下文（保留已输入内容），确认后回车发送",
          description: `${context.repoName} · ${context.totalChangedFiles} 个文件 (+${context.totalAdditions}/-${context.totalDeletions})`,
          timeout: 4_000,
        }),
      );
    } catch (error) {
      if (controller.signal.aborted || activeRequestRef.current?.seq !== seq) {
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "采集架构 Diff 上下文失败",
          description:
            error instanceof WorkbenchApiError
              ? error.message
              : "请确认本机工作台服务正常运行后重试。",
          timeout: 4_500,
        }),
      );
    } finally {
      if (activeRequestRef.current?.seq === seq) {
        activeRequestRef.current = null;
        setLoadingScopeKey(null);
      }
    }
  };

  const tooltipLabel =
    validDiffKind === "unstaged" || validDiffKind === "turn"
      ? "采集当前工作区变更并填入 Archify 架构对比图指令（不会自动发送）"
      : "采集当前 Git 变更并填入 archify-pr 架构评审图指令（不会自动发送）";

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="mr-1 shrink-0"
          disabled={loading}
          aria-busy={loading || undefined}
          data-archify-diff-button="true"
          data-archify-diff-kind={validDiffKind}
          onClick={() => void handleClick()}
        >
          {loading ? (
            <Spinner size="xs" aria-hidden="true" />
          ) : (
            <GitCompareArrowsIcon className="size-3.5 text-primary" aria-hidden="true" />
          )}
          <span>架构 Diff 图</span>
        </Button>
      }
      label={tooltipLabel}
    />
  );
}
