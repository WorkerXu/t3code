/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom local Skill detail and translation dialog */
import { AlertCircleIcon, LanguagesIcon, XIcon, ZapIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { SkillMarkdownView } from "../skill-search/SkillMarkdownView";
import { WorkbenchApiError } from "../workbench/api";
import {
  fetchLocalSkillDetail,
  translateLocalSkillDetail,
  type LocalSkillDetailData,
  type LocalSkillFrontmatterEntryData,
} from "./toolsApi";

export interface LocalSkillDetailTarget {
  readonly name: string;
  readonly displayName: string;
  readonly path?: string | undefined;
  readonly description?: string | undefined;
  readonly sourceLabel?: string | undefined;
  readonly providerLabels?: readonly string[] | undefined;
}

export interface LocalSkillDetailDialogProps {
  readonly environmentId: string;
  readonly isLocalWorkbench: boolean;
  readonly skill: LocalSkillDetailTarget;
  readonly onClose: () => void;
}

interface SkillFetchState {
  readonly key: string;
  readonly detail: LocalSkillDetailData | null;
  readonly error: string | null;
}

interface SkillTranslateState {
  readonly key: string;
  readonly show: boolean;
  readonly translating: boolean;
  readonly error: string | null;
  readonly markdown: string | null;
  readonly frontmatter: Readonly<Record<string, string>> | null;
}

export function LocalSkillDetailDialog({
  environmentId,
  isLocalWorkbench,
  skill,
  onClose,
}: LocalSkillDetailDialogProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [fetchState, setFetchState] = useState<SkillFetchState | null>(null);
  const [translateState, setTranslateState] = useState<SkillTranslateState | null>(null);

  const translateAbortRef = useRef<AbortController | null>(null);

  const skillKey = `${environmentId}\0${skill.path ?? ""}\0${skill.name}`;
  const requestKey = `${skillKey}\0${String(reloadNonce)}`;
  const shouldFetchLocal = Boolean(isLocalWorkbench && skill.path);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local SKILL.md detail via Sidecar when dialog opens
  useEffect(() => {
    translateAbortRef.current?.abort();
    translateAbortRef.current = null;

    if (!shouldFetchLocal || !skill.path) {
      return;
    }

    const controller = new AbortController();
    const activeRequestKey = requestKey;

    void fetchLocalSkillDetail({
      environmentId,
      skillPath: skill.path,
      fallbackName: skill.name,
      ...(skill.description ? { fallbackDescription: skill.description } : {}),
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted) {
          setFetchState({ key: activeRequestKey, detail: data, error: null });
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setFetchState({
            key: activeRequestKey,
            detail: null,
            error: error instanceof Error ? error.message : "读取 SKILL.md 失败",
          });
        }
      });

    return () => {
      controller.abort();
      translateAbortRef.current?.abort();
    };
  }, [environmentId, shouldFetchLocal, skill.path, skill.name, skill.description, requestKey]);

  const loading = shouldFetchLocal && fetchState?.key !== requestKey;
  const detail = fetchState?.key === requestKey ? fetchState.detail : null;
  const loadError = fetchState?.key === requestKey ? fetchState.error : null;

  const currentTranslate = translateState?.key === skillKey ? translateState : null;
  const showTranslated = currentTranslate?.show ?? false;
  const translating = currentTranslate?.translating ?? false;
  const translateError = currentTranslate?.error ?? null;
  const translatedMarkdown = currentTranslate?.markdown ?? null;
  const translatedFrontmatter = currentTranslate?.frontmatter ?? null;

  const frontmatterEntries: readonly LocalSkillFrontmatterEntryData[] =
    detail && detail.frontmatter.length > 0
      ? detail.frontmatter
      : [
          { key: "name", value: detail?.name || skill.name },
          ...(detail?.description || skill.description
            ? [{ key: "description", value: detail?.description || skill.description || "" }]
            : []),
        ];

  const markdownBody = detail?.markdown ?? "";
  const canTranslate =
    isLocalWorkbench &&
    !loading &&
    (markdownBody.trim().length > 0 ||
      frontmatterEntries.some((entry) => entry.key.toLowerCase() === "description"));

  const handleToggleTranslate = async () => {
    if (!canTranslate || translating) return;
    if (showTranslated) {
      setTranslateState((prev) =>
        prev && prev.key === skillKey ? { ...prev, show: false, error: null } : prev,
      );
      return;
    }
    if (translatedMarkdown !== null || translatedFrontmatter !== null) {
      setTranslateState((prev) =>
        prev && prev.key === skillKey ? { ...prev, show: true, error: null } : prev,
      );
      return;
    }

    translateAbortRef.current?.abort();
    const controller = new AbortController();
    translateAbortRef.current = controller;
    setTranslateState({
      key: skillKey,
      show: false,
      translating: true,
      error: null,
      markdown: null,
      frontmatter: null,
    });

    try {
      const localPath = skill.path?.trim() ?? "";
      const result = await translateLocalSkillDetail(
        localPath && detail !== null
          ? {
              environmentId,
              skillPath: localPath,
              ...(detail.contentHash ? { contentHash: detail.contentHash } : {}),
              signal: controller.signal,
            }
          : {
              environmentId,
              ...(detail?.contentHash ? { contentHash: detail.contentHash } : {}),
              markdown: markdownBody,
              frontmatter: frontmatterEntries,
              ...(detail?.description || skill.description
                ? { description: detail?.description || skill.description || "" }
                : {}),
              signal: controller.signal,
            },
      );
      if (!controller.signal.aborted) {
        setTranslateState({
          key: skillKey,
          show: true,
          translating: false,
          error: null,
          markdown: result.translatedMarkdown,
          frontmatter: result.translatedFrontmatter ?? {},
        });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message =
          error instanceof WorkbenchApiError && error.code === "missing_key"
            ? "未配置 Gemini API Key，请先在工作台设置中填写。"
            : error instanceof Error
              ? error.message
              : "翻译失败";
        setTranslateState({
          key: skillKey,
          show: false,
          translating: false,
          error: message,
          markdown: null,
          frontmatter: null,
        });
      }
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      data-local-skill-detail-dialog="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.stopPropagation();
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Skill 详情：${skill.displayName}`}
        className="flex max-h-[82vh] w-full max-w-2xl animate-step-in flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <ZapIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <h2 className="truncate text-sm font-semibold text-foreground">{skill.displayName}</h2>
            {skill.name !== skill.displayName ? (
              <span className="truncate rounded border border-border bg-background px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                {skill.name}
              </span>
            ) : null}
            {skill.sourceLabel ? (
              <Badge variant="outline" size="sm" className="shrink-0">
                {skill.sourceLabel}
              </Badge>
            ) : null}
            {skill.providerLabels && skill.providerLabels.length > 0 ? (
              <Badge variant="outline" size="sm" className="shrink-0">
                {skill.providerLabels.join(" / ")}
              </Badge>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {canTranslate ? (
              <Button
                type="button"
                size="xs"
                variant={showTranslated ? "secondary" : "outline"}
                disabled={translating}
                data-local-skill-translate-btn="true"
                onClick={() => void handleToggleTranslate()}
              >
                {translating ? (
                  <Spinner className="size-3" />
                ) : (
                  <LanguagesIcon className="size-3.5" aria-hidden />
                )}
                {translating ? "翻译中…" : showTranslated ? "查看原文" : "译为中文"}
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭 Skill 详情"
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        {translateError ? (
          <div
            role="alert"
            className="border-b border-border bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            {translateError}
          </div>
        ) : null}

        <div className="min-h-40 flex-1 overflow-y-auto p-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              <span>正在读取 SKILL.md…</span>
            </div>
          ) : (
            <div className="space-y-4">
              {frontmatterEntries.length > 0 ? (
                <dl
                  data-local-skill-frontmatter="true"
                  className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-b border-border pb-3 text-xs leading-relaxed"
                >
                  {frontmatterEntries.map((entry) => (
                    <div key={entry.key} className="contents">
                      <dt className="font-mono text-muted-foreground">{entry.key}</dt>
                      <dd className="min-w-0 break-words text-foreground">
                        {showTranslated && translatedFrontmatter?.[entry.key]
                          ? translatedFrontmatter[entry.key]
                          : entry.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}

              {loadError ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <AlertCircleIcon className="size-3.5 shrink-0" />
                    <span className="truncate">{loadError}</span>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setReloadNonce((n) => n + 1)}
                  >
                    重试
                  </Button>
                </div>
              ) : markdownBody.trim().length > 0 ? (
                <SkillMarkdownView
                  markdown={
                    showTranslated && translatedMarkdown !== null
                      ? translatedMarkdown
                      : markdownBody
                  }
                />
              ) : !skill.path ? (
                <p className="text-xs text-muted-foreground">
                  该 Skill 为内置技能，无独立本地 SKILL.md 文件。
                </p>
              ) : !isLocalWorkbench ? (
                <p className="text-xs text-muted-foreground">
                  远程环境暂不支持读取本地 SKILL.md 全文。
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">该 Skill 暂无正文说明。</p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2">
          <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
            {skill.path || skill.name}
          </span>
          <Button type="button" size="xs" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
