/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom Hindsight knowledge page draft and page view chips in chat markdown */
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { BookOpenIcon, CheckCircle2Icon, FileDiffIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { ContextChip, ContextChipLabel } from "../../components/ContextChip";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScope } from "../../state/session";
import type { HindsightPageTriggerData } from "../workbench/api";
import { fetchProjectCustomPages, type ProjectCustomTreeNodeData } from "./api";
import {
  fetchProjectPageDraft,
  isDraftApplied,
  markProjectPageDraftApplied,
  recordDraftApplied,
  subscribeDraftApplied,
  type ProjectPageDraftResponseData,
} from "./pageDraftApi";
import { parseHindsightPageDraftLink, type HindsightPageDraftLink } from "./pageDraftLink";
import {
  ProjectCustomPageFormDialog,
  ProjectCustomPageViewDialog,
  type FolderOption,
} from "./ProjectCustomPageDialog";

function collectFolderOptions(
  nodes: readonly ProjectCustomTreeNodeData[],
  out: FolderOption[] = [],
): FolderOption[] {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    out.push({ id: node.id, label: node.folderPath });
    collectFolderOptions(node.children, out);
  }
  return out;
}

interface MarkdownHindsightPageDraftLinkProps {
  readonly environmentId: EnvironmentId | null;
  readonly cwd?: string | undefined;
  readonly link: HindsightPageDraftLink;
  readonly label: string | null;
}

interface ActiveDraftDialogState {
  readonly payload: ProjectPageDraftResponseData;
  readonly bankId: string;
  readonly workspaceRoot: string;
}

export function MarkdownHindsightPageDraftLink({
  environmentId,
  cwd,
  link,
  label,
}: MarkdownHindsightPageDraftLinkProps) {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const isLocalWorkbench =
    environmentId !== null && localEnvironmentId !== null && environmentId === localEnvironmentId;

  const normalizedLabel = label && parseHindsightPageDraftLink(label) === null ? label : null;

  if (link.kind === "page") {
    return (
      <HindsightPageViewChip
        environmentId={environmentId}
        bankId={link.bankId}
        pageId={link.pageId}
        label={normalizedLabel}
        canOperate={canOperate}
        isLocalWorkbench={isLocalWorkbench}
      />
    );
  }

  return (
    <HindsightPageDraftChip
      environmentId={environmentId}
      cwd={cwd}
      draftId={link.draftId}
      label={normalizedLabel}
      isLocalWorkbench={isLocalWorkbench}
    />
  );
}

function HindsightPageDraftChip({
  environmentId,
  cwd,
  draftId,
  label,
  isLocalWorkbench,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd?: string | undefined;
  readonly draftId: string;
  readonly label: string | null;
  readonly isLocalWorkbench: boolean;
}) {
  const applied = useSyncExternalStore(
    subscribeDraftApplied,
    () => isDraftApplied(draftId),
    () => false,
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeDraft, setActiveDraft] = useState<ActiveDraftDialogState | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight draft load when the chip unmounts
  useEffect(
    () => () => {
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [],
  );

  const displayLabel = label?.trim() || "知识页草稿";

  if (!isLocalWorkbench || environmentId === null) {
    return (
      <SharedTooltipTrigger
        render={
          <ContextChip
            kind="skill"
            state="unresolved"
            data-hindsight-draft-link={draftId}
            aria-disabled="true"
          >
            <FileDiffIcon aria-hidden />
            <ContextChipLabel>{displayLabel}</ContextChipLabel>
          </ContextChip>
        }
        label="仅支持本机工作台环境打开知识页草稿"
      />
    );
  }

  const handleOpenDraft = async () => {
    if (loading) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      const payload = await fetchProjectPageDraft({
        environmentId,
        draftId,
        workspaceRoot: cwd ?? null,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (payload.draft.appliedAt) {
        recordDraftApplied(draftId);
      }
      if (payload.currentPageWarning) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "目标知识页不存在",
            description: payload.currentPageWarning,
          }),
        );
      }
      const resolvedBankId = payload.bankId ?? payload.draft.bankId ?? "";
      const resolvedWorkspaceRoot =
        payload.workspaceRoot ?? payload.draft.workspaceRoot ?? cwd ?? "";
      if (!resolvedBankId && !resolvedWorkspaceRoot) {
        const message = "无法解析目标记忆库，请先绑定项目记忆库。";
        setLoadError(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "打开知识页草稿失败",
            description: message,
          }),
        );
        setLoading(false);
        return;
      }
      setActiveDraft({
        payload,
        bankId: resolvedBankId,
        workspaceRoot: resolvedWorkspaceRoot,
      });
      setLoading(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      const message = err instanceof Error ? err.message : "读取知识页草稿失败。";
      setLoadError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "打开知识页草稿失败",
          description: message,
        }),
      );
      setLoading(false);
    }
  };

  const tooltipText = loadError
    ? `打开失败：${loadError}`
    : applied
      ? "已应用，点击再次查看预览并编辑知识页"
      : "点击查看预览并编辑知识页";

  const draft = activeDraft?.payload.draft ?? null;
  const currentPage = activeDraft?.payload.currentPage ?? null;
  const mergedTrigger: HindsightPageTriggerData | null =
    currentPage?.trigger || draft?.trigger ? { ...currentPage?.trigger, ...draft?.trigger } : null;

  return (
    <>
      <SharedTooltipTrigger
        render={
          <ContextChip
            kind="skill"
            {...(loadError ? { state: "invalid" as const } : {})}
            data-hindsight-draft-link={draftId}
            data-draft-applied={applied ? "true" : "false"}
            render={
              <button type="button" disabled={loading} onClick={() => void handleOpenDraft()} />
            }
            aria-label={applied ? `${displayLabel}（已应用）` : displayLabel}
          >
            {loading ? (
              <Spinner className="size-[1em]" />
            ) : applied ? (
              <CheckCircle2Icon aria-hidden />
            ) : (
              <FileDiffIcon aria-hidden />
            )}
            <ContextChipLabel>{displayLabel}</ContextChipLabel>
            {applied ? (
              <span
                data-hindsight-draft-applied-badge="true"
                className="ml-0.5 shrink-0 rounded bg-success/15 px-1 py-0.5 text-3xs leading-none font-medium text-success-foreground"
              >
                已应用
              </span>
            ) : null}
          </ContextChip>
        }
        label={tooltipText}
      />

      {activeDraft && draft ? (
        <ProjectCustomPageFormDialog
          mode={draft.mode}
          environmentId={environmentId}
          bankId={activeDraft.bankId}
          workspaceRoot={activeDraft.workspaceRoot}
          folderOptions={activeDraft.payload.folderOptions}
          initial={{
            ...((draft.pageId ?? currentPage?.id)
              ? { pageId: (draft.pageId ?? currentPage?.id)! }
              : {}),
            mentalModelId: draft.mentalModelId ?? currentPage?.mentalModelId ?? null,
            name: draft.name || currentPage?.name || "",
            parentId:
              draft.parentId ?? (draft.newFolderName ? null : (currentPage?.parentId ?? null)),
            sourceQuery: draft.sourceQuery || currentPage?.sourceQuery || "",
            consultScenario: draft.consultScenario || currentPage?.consultScenario || "",
            ...(typeof draft.globalConsult === "boolean"
              ? { globalConsult: draft.globalConsult }
              : currentPage?.globalConsult !== undefined
                ? { globalConsult: currentPage.globalConsult }
                : {}),
            tags: draft.tags.length > 0 ? draft.tags : (currentPage?.tags ?? []),
            maxTokens: draft.maxTokens ?? currentPage?.maxTokens ?? 4096,
            ...(mergedTrigger ? { trigger: mergedTrigger } : {}),
          }}
          initialTriggerDirty={draft.trigger !== null}
          initialPreviewResult={draft.preview}
          initialNewFolderName={draft.parentId ? null : draft.newFolderName}
          onClose={() => setActiveDraft(null)}
          onSaved={async (saved) => {
            try {
              await markProjectPageDraftApplied({
                environmentId,
                draftId,
                pageId: saved?.pageId ?? draft.pageId ?? null,
                name: saved?.name ?? (draft.name || null),
              });
            } catch {
              // Page was already persisted; still reflect applied state locally.
              recordDraftApplied(draftId);
            }
            setActiveDraft(null);
          }}
        />
      ) : null}
    </>
  );
}

function HindsightPageViewChip({
  environmentId,
  bankId,
  pageId,
  label,
  canOperate,
  isLocalWorkbench,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly bankId: string;
  readonly pageId: string;
  readonly label: string | null;
  readonly canOperate: boolean;
  readonly isLocalWorkbench: boolean;
}) {
  const [viewing, setViewing] = useState(false);
  const [folderOptions, setFolderOptions] = useState<readonly FolderOption[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight folder lookup when the chip unmounts
  useEffect(
    () => () => {
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [],
  );

  const displayLabel = label?.trim() || pageId;

  if (!isLocalWorkbench || environmentId === null) {
    return (
      <SharedTooltipTrigger
        render={
          <ContextChip
            kind="skill"
            state="unresolved"
            data-hindsight-page-link={pageId}
            aria-disabled="true"
          >
            <BookOpenIcon aria-hidden />
            <ContextChipLabel>{displayLabel}</ContextChipLabel>
          </ContextChip>
        }
        label="仅支持本机工作台环境查看知识页"
      />
    );
  }

  const handleOpenPage = () => {
    setViewing(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    void fetchProjectCustomPages({
      environmentId,
      bankId,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setFolderOptions(collectFolderOptions(res.tree));
      })
      .catch(() => {
        // Folder list is only needed if user clicks edit inside the view dialog.
      });
  };

  return (
    <>
      <SharedTooltipTrigger
        render={
          <ContextChip
            kind="skill"
            data-hindsight-page-link={pageId}
            render={<button type="button" onClick={handleOpenPage} />}
            aria-label={displayLabel}
          >
            <BookOpenIcon aria-hidden />
            <ContextChipLabel>{displayLabel}</ContextChipLabel>
          </ContextChip>
        }
        label="点击查看知识页详情"
      />

      {viewing ? (
        <ProjectCustomPageViewDialog
          environmentId={environmentId}
          bankId={bankId}
          workspaceRoot=""
          pageId={pageId}
          initialName={displayLabel}
          canOperate={canOperate}
          folderOptions={folderOptions}
          onClose={() => setViewing(false)}
          onMutated={() => undefined}
        />
      ) : null}
    </>
  );
}
