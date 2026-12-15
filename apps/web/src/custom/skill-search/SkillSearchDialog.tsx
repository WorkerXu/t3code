/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom skill-search option copy without modifying upstream i18n catalogs */
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { DownloadIcon, FileTextIcon, LanguagesIcon } from "lucide-react";
import { type UIEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import {
  checkWorkbenchConflict,
  fetchWorkbenchTargets,
  installWorkbenchSkill,
  previewWorkbenchSkill,
  readWorkbenchSkillFile,
  searchWorkbenchSkills,
  translateWorkbenchSkillFile,
  WorkbenchRequestError,
  type WorkbenchConflict,
  type WorkbenchInstallResult,
  type WorkbenchPreview,
  type WorkbenchSearchItem,
  type WorkbenchTargetMode,
  type WorkbenchTargets,
} from "./api";
import { SkillConflictDialog, type SkillConflictChoice } from "./SkillConflictDialog";
import { SkillMarkdownView } from "./SkillMarkdownView";
import {
  freezeInstallPayload,
  installPayloadMatchesContext,
  PreviewRequests,
  type SkillInstallPayload,
} from "./skillSearchState";

const SEARCH_DEBOUNCE_MS = 320;
const MIN_QUERY_LENGTH = 2;
const SEARCH_LIMIT_STEPS = [20, 50, 100, 200] as const;
const MAX_SEARCH_LIMIT = 200;
const SCROLL_LOAD_THRESHOLD_PX = 48;

type SearchState =
  | {
      readonly query: string;
      readonly attempt: number;
      readonly kind: "ready";
      readonly items: ReadonlyArray<WorkbenchSearchItem>;
      readonly loadedLimit: number;
      readonly loadMoreAttempt: number;
      readonly hasMore: boolean;
      readonly loadMoreError: string | null;
    }
  | {
      readonly query: string;
      readonly attempt: number;
      readonly kind: "error";
      readonly message: string;
    };

function mergeSearchItems(
  previous: ReadonlyArray<WorkbenchSearchItem>,
  incoming: ReadonlyArray<WorkbenchSearchItem>,
): ReadonlyArray<WorkbenchSearchItem> {
  if (previous.length === 0) return incoming;
  const seen = new Set(previous.map((item) => item.id));
  const appended: WorkbenchSearchItem[] = [];
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    appended.push(item);
  }
  return appended.length === 0 ? previous : [...previous, ...appended];
}

function describeError(error: unknown): string {
  if (error instanceof WorkbenchRequestError) return error.message;
  if (error instanceof Error) return error.message;
  return "";
}

function isTruthyYamlBoolean(rawValue: string): boolean {
  const withoutComment = rawValue.replace(/[ \t]+#.*$/u, "").trim();
  const unquoted =
    (withoutComment.startsWith('"') &&
      withoutComment.endsWith('"') &&
      withoutComment.length >= 2) ||
    (withoutComment.startsWith("'") && withoutComment.endsWith("'") && withoutComment.length >= 2)
      ? withoutComment.slice(1, -1).trim()
      : withoutComment;
  const normalized = unquoted.toLowerCase();
  return normalized === "true" || normalized === "yes" || normalized === "on" || normalized === "1";
}

export function SkillSearchDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId | null;
  readonly cwd?: string | null | undefined;
  /** The `$query` the menu opened with, so the dialog starts on that search. */
  readonly initialQuery?: string | undefined;
  readonly onClose: () => void;
  readonly onInstalled: (result: WorkbenchInstallResult) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [loadMoreAttempt, setLoadMoreAttempt] = useState(0);
  const [limitForQuery, setLimitForQuery] = useState<{
    readonly query: string;
    readonly limit: number;
  }>({ query: "", limit: SEARCH_LIMIT_STEPS[0] });
  const [searchState, setSearchState] = useState<SearchState | null>(null);
  const [targetsEntry, setTargetsEntry] = useState<{
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly requestSeq: number;
    readonly value: WorkbenchTargets;
  } | null>(null);
  const [targetsFailure, setTargetsFailure] = useState<{
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly requestSeq: number;
    readonly message: string;
  } | null>(null);
  const [targetsRequestSeq, setTargetsRequestSeq] = useState(0);
  const [useMagpie, setUseMagpie] = useState(true);
  const [manualOnly, setManualOnly] = useState(false);
  const [selected, setSelected] = useState<WorkbenchSearchItem | null>(null);
  const [preview, setPreview] = useState<WorkbenchPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [activeFile, setActiveFile] = useState("SKILL.md");
  const [fileContent, setFileContent] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [translatedByKey, setTranslatedByKey] = useState<
    Readonly<
      Record<
        string,
        {
          readonly markdown: string;
          readonly frontmatter: Readonly<Record<string, string>>;
        }
      >
    >
  >({});
  const [showTranslated, setShowTranslated] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<WorkbenchConflict | null>(null);
  const [pendingInstall, setPendingInstall] = useState<Readonly<SkillInstallPayload> | null>(null);
  const [busyInstall, setBusyInstall] = useState<Readonly<SkillInstallPayload> | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const previewRequests = useRef(new PreviewRequests());
  const fileRequestRef = useRef<AbortController | null>(null);
  const translateRequestRef = useRef<AbortController | null>(null);
  const targetsRequestSeqRef = useRef(0);
  const targetsContextRef = useRef<string | null>(null);
  const actionSeqRef = useRef(0);
  const conflictRequestRef = useRef<AbortController | null>(null);

  const { environmentId, instanceId } = props;
  const cwd = props.cwd ?? null;
  const busy =
    busyInstall !== null &&
    busyInstall.skillId === selected?.skillId &&
    installPayloadMatchesContext(busyInstall, { environmentId, instanceId, cwd });
  const finishInstall = (payload: Readonly<SkillInstallPayload>) =>
    setBusyInstall((active) => (active === payload ? null : active));
  const actionContextRef = useRef({
    environmentId,
    instanceId,
    cwd,
    selectedSkillId: selected?.id ?? null,
  });
  // A response belongs to the exact provider context that asked for it; the
  // display and the install button never read another context's folders, and a
  // rapid round trip must wait for the newest request rather than revive an
  // older response that happens to share the same instance id.
  const targets =
    instanceId !== null &&
    targetsEntry !== null &&
    targetsEntry.environmentId === environmentId &&
    targetsEntry.instanceId === instanceId &&
    targetsEntry.requestSeq === targetsRequestSeq
      ? targetsEntry.value
      : null;
  const targetsError =
    targets === null &&
    instanceId !== null &&
    targetsFailure !== null &&
    targetsFailure.environmentId === environmentId &&
    targetsFailure.instanceId === instanceId &&
    targetsFailure.requestSeq === targetsRequestSeq
      ? targetsFailure.message
      : null;
  const targetsLoading = instanceId !== null && targets === null && targetsError === null;
  const targetsReady = targets !== null && !targetsLoading;

  // A dialog closed mid-preview must not resolve into a later selection.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts an in-flight request when the dialog unmounts
  useLayoutEffect(() => {
    const requests = previewRequests.current;
    return () => {
      requests.cancel();
      fileRequestRef.current?.abort();
      translateRequestRef.current?.abort();
      actionSeqRef.current += 1;
      conflictRequestRef.current?.abort();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces a network search against skills.sh
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a provider switch must hide the previous folders before paint
  useLayoutEffect(() => {
    const contextKey = `${environmentId}\u0000${instanceId ?? ""}`;
    if (targetsContextRef.current === contextKey) return;
    targetsContextRef.current = contextKey;
    targetsRequestSeqRef.current += 1;
    setTargetsRequestSeq(targetsRequestSeqRef.current);
    setTargetsEntry(null);
    setTargetsFailure(null);
  }, [environmentId, instanceId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the sidecar's local target folders
  useEffect(() => {
    if (instanceId === null) return;
    const requestSeq = targetsRequestSeqRef.current;
    const controller = new AbortController();
    void fetchWorkbenchTargets({ environmentId, instanceId, signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted || targetsRequestSeqRef.current !== requestSeq) return;
        setTargetsEntry({ environmentId, instanceId, requestSeq, value });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || targetsRequestSeqRef.current !== requestSeq) return;
        setTargetsFailure({ environmentId, instanceId, requestSeq, message: describeError(error) });
      });
    return () => controller.abort();
  }, [environmentId, instanceId]);

  // A new target context or a new skill invalidates any conflict check that is
  // still in flight; only the check started in this exact context may install.
  // This must run during the commit, before any post-commit microtask can settle
  // an older check against the context that is no longer on screen.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the action's identity is its frozen context and selected skill
  useLayoutEffect(() => {
    actionSeqRef.current += 1;
    actionContextRef.current = {
      environmentId,
      instanceId,
      cwd,
      selectedSkillId: selected?.id ?? null,
    };
    conflictRequestRef.current?.abort();
    conflictRequestRef.current = null;
  }, [cwd, environmentId, instanceId, selected]);

  const requestedLimit =
    limitForQuery.query === debouncedQuery ? limitForQuery.limit : SEARCH_LIMIT_STEPS[0];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- searches skills.sh whenever the debounced query settles, expands, or user retries
  useEffect(() => {
    if (debouncedQuery.length < MIN_QUERY_LENGTH) return;
    const controller = new AbortController();
    void searchWorkbenchSkills({
      query: debouncedQuery,
      limit: requestedLimit,
      signal: controller.signal,
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        setSearchState((previous) => {
          const expandingFrom =
            previous !== null &&
            previous.kind === "ready" &&
            previous.query === debouncedQuery &&
            previous.attempt === searchAttempt &&
            requestedLimit > previous.loadedLimit
              ? previous
              : null;
          const items =
            expandingFrom !== null
              ? mergeSearchItems(expandingFrom.items, value.items)
              : value.items;
          const grew = expandingFrom === null || items.length > expandingFrom.items.length;
          const hasMore =
            typeof value.hasMore === "boolean"
              ? requestedLimit < MAX_SEARCH_LIMIT && value.hasMore
              : requestedLimit < MAX_SEARCH_LIMIT && value.items.length >= requestedLimit && grew;
          return {
            query: debouncedQuery,
            attempt: searchAttempt,
            kind: "ready",
            items,
            loadedLimit: requestedLimit,
            loadMoreAttempt,
            hasMore,
            loadMoreError: null,
          };
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message = describeError(error);
        setSearchState((previous) => {
          if (
            previous !== null &&
            previous.kind === "ready" &&
            previous.query === debouncedQuery &&
            previous.attempt === searchAttempt &&
            requestedLimit > previous.loadedLimit
          ) {
            return { ...previous, loadMoreAttempt, loadMoreError: message };
          }
          return {
            query: debouncedQuery,
            attempt: searchAttempt,
            kind: "error",
            message,
          };
        });
      });
    return () => controller.abort();
  }, [debouncedQuery, searchAttempt, requestedLimit, loadMoreAttempt]);

  const activeQuery = query.trim();
  const searchSettled =
    searchState !== null &&
    searchState.query === debouncedQuery &&
    searchState.attempt === searchAttempt;
  const searchActive = activeQuery.length >= MIN_QUERY_LENGTH;
  const searching = searchActive && (activeQuery !== debouncedQuery || !searchSettled);
  const readyState =
    searchActive && searchSettled && searchState?.kind === "ready" ? searchState : null;
  const results = readyState?.items ?? [];
  const hasMore = readyState?.hasMore ?? false;
  const loadMoreError = readyState?.loadMoreError ?? null;
  const loadingMore =
    readyState !== null && readyState.loadedLimit < requestedLimit && loadMoreError === null;
  const searchError =
    searchActive && searchSettled && searchState?.kind === "error" ? searchState.message : null;

  const loadNextPage = () => {
    if (!hasMore || loadingMore || searching) return;
    const nextLimit = SEARCH_LIMIT_STEPS.find((step) => step > requestedLimit);
    if (nextLimit === undefined) return;
    setLimitForQuery({ query: debouncedQuery, limit: nextLimit });
  };

  const handleResultsScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!hasMore || loadingMore || searching || loadMoreError !== null) return;
    const target = event.currentTarget;
    if (target.scrollHeight - target.scrollTop - target.clientHeight <= SCROLL_LOAD_THRESHOLD_PX) {
      loadNextPage();
    }
  };

  const magpie = targets?.magpie ?? null;
  const canUseMagpie = magpie?.available === true && magpie.sharedMode !== true;
  const targetMode: WorkbenchTargetMode = useMagpie && canUseMagpie ? "magpie" : "agent";
  const magpieSyncAgents =
    magpie === null
      ? []
      : [
          ...new Set([
            ...(magpie.enabledAgents ?? []),
            ...(magpie.agentId ? [magpie.agentId] : []),
          ]),
        ].sort();
  const targetDirectory =
    targetMode === "magpie" && magpie?.libraryDir !== undefined
      ? `${magpie.libraryDir}/skills`
      : (targets?.agentSkillsDir ?? null);
  const previewAlreadyManualOnly =
    preview?.frontmatter?.some(
      (entry) =>
        entry.key.trim().toLowerCase() === "disable-model-invocation" &&
        isTruthyYamlBoolean(entry.value),
    ) ?? false;

  const choose = async (item: WorkbenchSearchItem) => {
    const token = previewRequests.current.begin();
    fileRequestRef.current?.abort();
    fileRequestRef.current = null;
    translateRequestRef.current?.abort();
    translateRequestRef.current = null;
    setSelected(item);
    setPreview(null);
    setActiveFile("SKILL.md");
    setFileContent(null);
    setFileLoading(false);
    setFileError(null);
    setShowTranslated(false);
    setTranslating(false);
    setTranslateError(null);
    setPreviewing(true);
    setInstallError(null);
    try {
      const value = await previewWorkbenchSkill({
        source: item.source,
        skillId: item.skillId,
        signal: token.signal,
      });
      if (previewRequests.current.isCurrent(token.sequence)) setPreview(value);
    } catch (error) {
      if (previewRequests.current.isCurrent(token.sequence)) {
        setInstallError(describeError(error));
      }
    }
    if (previewRequests.current.isCurrent(token.sequence)) setPreviewing(false);
  };

  const selectPreviewFile = async (nextFile: string) => {
    if (preview === null) return;
    fileRequestRef.current?.abort();
    fileRequestRef.current = null;
    translateRequestRef.current?.abort();
    translateRequestRef.current = null;
    setActiveFile(nextFile);
    setFileError(null);
    setShowTranslated(false);
    setTranslating(false);
    setTranslateError(null);
    if (nextFile === "SKILL.md") {
      setFileContent(null);
      setFileLoading(false);
      return;
    }
    const controller = new AbortController();
    fileRequestRef.current = controller;
    setFileLoading(true);
    setFileContent(null);
    try {
      const result = await readWorkbenchSkillFile({
        source: preview.source,
        commitSha: preview.commitSha,
        skillPath: preview.skillPath ?? "",
        filePath: nextFile,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setFileContent(result.content);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setFileError(describeError(error));
      }
    }
    if (!controller.signal.aborted) {
      setFileLoading(false);
    }
  };

  const translationKey =
    preview === null
      ? null
      : `${preview.source}@${preview.commitSha}:${preview.skillPath ?? ""}/${activeFile}`;
  const activeFrontmatterEntries =
    activeFile === "SKILL.md" && preview !== null
      ? preview.frontmatter && preview.frontmatter.length > 0
        ? preview.frontmatter
        : [
            { key: "name", value: preview.name },
            ...(preview.description.length > 0
              ? [{ key: "description", value: preview.description }]
              : []),
          ]
      : [];
  const activeMarkdownContent =
    activeFile === "SKILL.md"
      ? (preview?.markdown ?? preview?.contentPreview ?? "")
      : activeFile.toLowerCase().endsWith(".md")
        ? fileContent
        : null;
  const canTranslate =
    activeMarkdownContent !== null &&
    (activeMarkdownContent.trim().length > 0 ||
      activeFrontmatterEntries.some((entry) => entry.key.toLowerCase() === "description"));
  const translatedEntry =
    translationKey !== null ? (translatedByKey[translationKey] ?? null) : null;
  const translatedMarkdown = translatedEntry?.markdown ?? null;
  const translatedFrontmatter = translatedEntry?.frontmatter ?? null;

  const toggleTranslate = async () => {
    if (preview === null || translationKey === null || !canTranslate) return;
    if (showTranslated) {
      setShowTranslated(false);
      setTranslateError(null);
      return;
    }
    if (translatedEntry !== null) {
      setShowTranslated(true);
      setTranslateError(null);
      return;
    }
    translateRequestRef.current?.abort();
    const controller = new AbortController();
    translateRequestRef.current = controller;
    setTranslating(true);
    setTranslateError(null);
    try {
      const result = await translateWorkbenchSkillFile({
        environmentId,
        source: preview.source,
        commitSha: preview.commitSha,
        skillPath: preview.skillPath ?? "",
        filePath: activeFile,
        content: activeMarkdownContent ?? "",
        ...(activeFile === "SKILL.md"
          ? {
              frontmatter: activeFrontmatterEntries,
              description: preview.description,
            }
          : {}),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setTranslatedByKey((prev) => ({
          ...prev,
          [translationKey]: {
            markdown: result.translated,
            frontmatter: result.translatedFrontmatter ?? {},
          },
        }));
        setShowTranslated(true);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof WorkbenchRequestError && error.code === "missing_key") {
          setTranslateError(gt`未配置 Gemini API Key，请先在工作台设置中填写。`);
        } else {
          setTranslateError(describeError(error));
        }
      }
    }
    if (!controller.signal.aborted) {
      setTranslating(false);
    }
  };

  const runInstall = async (
    payload: Readonly<SkillInstallPayload>,
    resolution: "ask" | "reuse" | "overwrite",
    seq: number,
  ) => {
    if (
      actionSeqRef.current !== seq ||
      !installPayloadMatchesContext(payload, actionContextRef.current)
    ) {
      setConflict(null);
      setPendingInstall(null);
      setInstallError(gt`当前智能体实例已切换，请重新选择 Skill 并安装。`);
      return;
    }
    setInstallError(null);
    let resolvedConflict = false;
    try {
      const result = await installWorkbenchSkill({
        environmentId: payload.environmentId,
        instanceId: payload.instanceId,
        targetMode: payload.targetMode,
        source: payload.source,
        skillId: payload.skillId,
        commitSha: payload.commitSha,
        resolution,
        manualOnly: payload.manualOnly,
      });
      if (actionSeqRef.current !== seq) return;
      setConflict(null);
      setPendingInstall(null);
      props.onInstalled(result);
    } catch (error) {
      if (actionSeqRef.current !== seq) return;
      if (error instanceof WorkbenchRequestError && error.code === "skill_conflict") {
        const controller = new AbortController();
        conflictRequestRef.current?.abort();
        conflictRequestRef.current = controller;
        const checked = await checkWorkbenchConflict({
          environmentId: payload.environmentId,
          instanceId: payload.instanceId,
          targetMode: payload.targetMode,
          source: payload.source,
          skillId: payload.skillId,
          commitSha: payload.commitSha,
          signal: controller.signal,
        }).catch(() => null);
        if (conflictRequestRef.current === controller) conflictRequestRef.current = null;
        if (
          checked !== null &&
          actionSeqRef.current === seq &&
          installPayloadMatchesContext(payload, actionContextRef.current)
        ) {
          setConflict(checked);
          setPendingInstall(payload);
          resolvedConflict = true;
        }
      }
      if (!resolvedConflict && actionSeqRef.current === seq) setInstallError(describeError(error));
    }
  };

  const startInstall = async () => {
    if (instanceId === null || preview === null || selected === null || !targetsReady) return;
    const payload = freezeInstallPayload({
      environmentId,
      instanceId,
      driver: targets?.driver ?? null,
      cwd,
      source: preview.source,
      skillId: selected.skillId,
      name: preview.name,
      commitSha: preview.commitSha,
      targetMode,
      manualOnly,
    });
    const seq = actionSeqRef.current;
    const controller = new AbortController();
    conflictRequestRef.current?.abort();
    conflictRequestRef.current = controller;
    setPendingInstall(payload);
    setBusyInstall(payload);
    setInstallError(null);
    try {
      const checked = await checkWorkbenchConflict({
        environmentId: payload.environmentId,
        instanceId: payload.instanceId,
        targetMode: payload.targetMode,
        source: payload.source,
        skillId: payload.skillId,
        commitSha: payload.commitSha,
        signal: controller.signal,
      });
      if (conflictRequestRef.current === controller) conflictRequestRef.current = null;
      // The dialog may have moved to another instance, folder, or skill while
      // this check was in flight; its answer no longer belongs to the screen.
      if (
        actionSeqRef.current === seq &&
        installPayloadMatchesContext(payload, actionContextRef.current)
      ) {
        if (checked.conflict) {
          setConflict(checked);
        } else {
          await runInstall(payload, "ask", seq);
        }
      }
    } catch (error) {
      if (actionSeqRef.current === seq) setInstallError(describeError(error));
    }
    if (conflictRequestRef.current === controller) conflictRequestRef.current = null;
    finishInstall(payload);
  };

  const handleConflictChoice = (choice: SkillConflictChoice) => {
    if (choice === "cancel" || pendingInstall === null) {
      setConflict(null);
      setPendingInstall(null);
      return;
    }
    setBusyInstall(pendingInstall);
    void runInstall(pendingInstall, choice, actionSeqRef.current).finally(() =>
      finishInstall(pendingInstall),
    );
  };

  // A confirmation opened for one agent must never execute against another.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the active provider instance is external state
  useEffect(() => {
    if (pendingInstall === null) return;
    if (
      pendingInstall.environmentId === environmentId &&
      pendingInstall.instanceId === instanceId &&
      pendingInstall.cwd === cwd
    ) {
      return;
    }
    // oxlint-disable-next-line react/set-state-in-effect -- a new active instance invalidates the open confirmation
    setConflict(null);
    setPendingInstall(null);
    setInstallError(gt`当前智能体实例已切换，请重新选择 Skill 并安装。`);
  }, [cwd, environmentId, instanceId, pendingInstall, gt]);

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !busy) props.onClose();
        }}
      >
        <DialogPopup className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{gt`搜索并安装 Skill`}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={gt`搜索 Skill，例如 pdf、release-notes`}
              autoFocus
            />

            <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-3 text-xs leading-relaxed">
              <p className="flex items-center gap-2">
                <span className="text-muted-foreground">{gt`安装目录`}</span>
                <span className="truncate font-mono text-foreground">
                  {instanceId === null
                    ? gt`当前没有可用的本机智能体`
                    : targetsError !== null
                      ? gt`读取失败`
                      : (targetDirectory ?? gt`正在读取…`)}
                </span>
              </p>
              {targetsError === null ? null : <p className="text-destructive">{targetsError}</p>}
              {magpie?.available === true ? (
                <label className="flex items-center justify-between gap-3 pt-1">
                  <span className="flex min-w-0 flex-col">
                    <span className="text-foreground">{gt`安装到 Magpie 资源库`}</span>
                    <span className="text-muted-foreground">
                      {magpie.sharedMode === true
                        ? gt`共享目录模式，暂不支持单独分发`
                        : magpieSyncAgents.length > 1
                          ? `同步至 ${magpieSyncAgents.join("、")}`
                          : gt`仅同步至 ${{ agent: magpieSyncAgents[0] ?? magpie.agentId ?? "unknown" }}`}
                    </span>
                  </span>
                  <Switch
                    checked={useMagpie && canUseMagpie}
                    disabled={!canUseMagpie}
                    onCheckedChange={(checked) => setUseMagpie(checked)}
                    aria-label={gt`安装到 Magpie Skill 资源库`}
                    data-skill-search-magpie="true"
                  />
                </label>
              ) : null}
              <label className="flex items-center justify-between gap-3 pt-1">
                <span className="flex min-w-0 flex-col">
                  <span className="text-foreground">仅手动调用</span>
                  <span className="text-muted-foreground">
                    {previewAlreadyManualOnly
                      ? "原 Skill 已配置仅手动，开启后将同时补齐 Codex 配置"
                      : "自动写入 SKILL.md 与 Codex openai.yaml，仅在输入 / 或 $ 时触发"}
                  </span>
                </span>
                <Switch
                  checked={manualOnly}
                  onCheckedChange={(checked) => setManualOnly(checked)}
                  aria-label="仅手动调用"
                  data-skill-search-manual-only="true"
                />
              </label>
            </div>

            {!searchActive ? null : (
              <div
                className="max-h-56 overflow-y-auto rounded-lg border border-border"
                onScroll={handleResultsScroll}
              >
                {searching ? (
                  <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
                    <Spinner size="sm" aria-hidden="true" />
                    {gt`正在搜索 skills.sh…`}
                  </div>
                ) : searchError !== null ? (
                  <div className="flex items-center justify-between gap-3 p-4 text-sm text-destructive">
                    <span>{searchError}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setSearchAttempt((n) => n + 1)}
                    >
                      {gt`重试`}
                    </Button>
                  </div>
                ) : results.length === 0 && !hasMore && !loadingMore ? (
                  <p className="p-4 text-sm text-muted-foreground">{gt`没有匹配的 Skill。`}</p>
                ) : (
                  <>
                    <ul className="divide-y divide-border">
                      {results.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-accent ${
                              selected?.id === item.id ? "bg-accent" : ""
                            }`}
                            onClick={() => void choose(item)}
                          >
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium">
                                {item.name}
                              </span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {item.source}
                              </span>
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {gt`${{ count: item.installs.toLocaleString() }} 次安装`}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    {loadingMore ? (
                      <div className="flex items-center justify-center gap-2 border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
                        <Spinner size="xs" aria-hidden="true" />
                        {gt`正在加载更多…`}
                      </div>
                    ) : loadMoreError !== null ? (
                      <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2 text-xs text-destructive">
                        <span className="truncate">{loadMoreError}</span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            setSearchState((previous) =>
                              previous !== null && previous.kind === "ready"
                                ? { ...previous, loadMoreError: null }
                                : previous,
                            );
                            setLoadMoreAttempt((n) => n + 1);
                          }}
                        >
                          {gt`重试`}
                        </Button>
                      </div>
                    ) : hasMore ? (
                      <button
                        type="button"
                        className="flex w-full items-center justify-center border-t border-border px-4 py-2 text-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                        onClick={loadNextPage}
                      >
                        {gt`下滑或点击加载更多（已显示 ${{ count: results.length }} 条）`}
                      </button>
                    ) : (
                      <p className="border-t border-border px-4 py-2 text-center text-xs text-muted-foreground">
                        {gt`已加载全部 ${{ count: results.length }} 条结果`}
                      </p>
                    )}
                  </>
                )}
              </div>
            )}

            {!previewing && preview === null ? null : (
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                {previewing ? (
                  <p className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
                    <Spinner size="sm" aria-hidden="true" />
                    {gt`正在读取 SKILL.md…`}
                  </p>
                ) : preview === null ? null : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground">
                          <FileTextIcon className="size-3.5" />
                        </span>
                        <span className="truncate text-sm font-semibold text-foreground">
                          {preview.name}
                        </span>
                        {preview.files && preview.files.length > 1 ? (
                          <select
                            aria-label={gt`切换预览文件`}
                            className="max-w-52 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs text-foreground"
                            value={activeFile}
                            onChange={(event) => void selectPreviewFile(event.target.value)}
                          >
                            {preview.files.map((file) => (
                              <option key={file} value={file}>
                                {file}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs text-muted-foreground">
                            {activeFile}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {canTranslate ? (
                          <Button
                            type="button"
                            size="xs"
                            variant={showTranslated ? "secondary" : "outline"}
                            disabled={translating}
                            onClick={() => void toggleTranslate()}
                          >
                            {translating ? (
                              <Spinner size="xs" aria-hidden="true" />
                            ) : (
                              <LanguagesIcon className="size-3.5" />
                            )}
                            {translating
                              ? gt`翻译中…`
                              : showTranslated
                                ? gt`查看原文`
                                : gt`译为中文`}
                          </Button>
                        ) : null}
                        <span className="font-mono text-xs text-muted-foreground">
                          {preview.source} · {preview.commitSha.slice(0, 8)}
                        </span>
                      </div>
                    </div>

                    {translateError === null ? null : (
                      <div className="border-b border-border bg-destructive/10 px-4 py-2 text-xs text-destructive">
                        {translateError}
                      </div>
                    )}

                    <div className="max-h-[42vh] overflow-y-auto p-4">
                      {activeFile === "SKILL.md" ? (
                        <div className="space-y-4">
                          {activeFrontmatterEntries.length > 0 ? (
                            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-b border-border pb-3 text-xs leading-relaxed">
                              {activeFrontmatterEntries.map((entry) => (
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
                          <SkillMarkdownView
                            markdown={
                              showTranslated && translatedMarkdown !== null
                                ? translatedMarkdown
                                : (preview.markdown ?? preview.contentPreview)
                            }
                          />
                        </div>
                      ) : fileLoading ? (
                        <p className="flex items-center gap-2 text-sm text-muted-foreground">
                          <Spinner size="sm" aria-hidden="true" />
                          {gt`正在读取文件…`}
                        </p>
                      ) : fileError !== null ? (
                        <p className="text-sm text-destructive">{fileError}</p>
                      ) : fileContent !== null ? (
                        activeFile.toLowerCase().endsWith(".md") ? (
                          <SkillMarkdownView
                            markdown={
                              showTranslated && translatedMarkdown !== null
                                ? translatedMarkdown
                                : fileContent
                            }
                          />
                        ) : (
                          <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 text-foreground">
                            <code>{fileContent}</code>
                          </pre>
                        )
                      ) : null}
                    </div>
                  </>
                )}
              </div>
            )}
          </DialogPanel>
          {installError === null ? null : (
            <div
              role="alert"
              className="border-t border-destructive/30 bg-destructive/10 px-6 py-2.5 text-sm text-destructive"
            >
              {installError}
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={busy} onClick={props.onClose}>
              {gt`关闭`}
            </Button>
            <Button
              size="sm"
              disabled={
                busy || previewing || preview === null || instanceId === null || !targetsReady
              }
              onClick={() => void startInstall()}
            >
              {busy ? (
                <Spinner size="sm" aria-hidden="true" />
              ) : (
                <DownloadIcon className="size-4" />
              )}
              {gt`安装`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      {conflict === null ? null : (
        <SkillConflictDialog
          conflict={conflict}
          targetMode={pendingInstall?.targetMode ?? targetMode}
          manualOnly={pendingInstall?.manualOnly ?? manualOnly}
          busy={busy}
          onChoose={handleConflictChoice}
        />
      )}
    </>
  );
}
