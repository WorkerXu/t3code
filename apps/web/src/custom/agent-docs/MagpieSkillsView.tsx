/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench Magpie third-party skills UI */
import {
  AlertCircleIcon,
  BlocksIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  FileTextIcon,
  LanguagesIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import {
  LocalSkillDetailDialog,
  type LocalSkillDetailTarget,
} from "../mcp-tools/LocalSkillDetailDialog";
import {
  useToolDescriptionTranslations,
  type TranslatableDescriptionItem,
} from "../mcp-tools/useToolDescriptionTranslations";
import { WorkbenchApiError } from "../workbench/api";
import {
  fetchMagpieSkillsOverview,
  isAgentDocsAbortError,
  setMagpieSkillAgents,
  type MagpieSkillItem,
  type MagpieSkillsOverview,
} from "./api";
import { resolveMagpieAgentItems, resolveMagpieSkillMdPath } from "./magpieHelpers";

interface MagpieSkillsViewProps {
  readonly environmentId: string;
}

interface MagpieLoadState {
  readonly key: string;
  readonly overview: MagpieSkillsOverview | null;
  readonly error: string | null;
}

function MagpieSkillDescription({
  skillName,
  text,
  expanded,
  onToggle,
}: {
  readonly skillName: string;
  readonly text: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const paragraphRef = useRef<HTMLParagraphElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes clamped text box via observeResize so the expand toggle only renders when content truncates
  useEffect(() => {
    const el = paragraphRef.current;
    if (!el || expanded || !text) return;
    let frameId: number | null = null;
    const scheduleMeasure = () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        setOverflowing(el.scrollHeight > el.clientHeight + 1);
      });
    };
    scheduleMeasure();
    const stop = observeResize(el, scheduleMeasure);
    return () => {
      stop();
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [text, expanded]);

  return (
    <div className="min-w-0 space-y-1">
      <p
        ref={paragraphRef}
        data-magpie-skill-description={skillName}
        className={cn(
          "break-words text-xs leading-relaxed text-muted-foreground",
          !expanded && "line-clamp-2",
        )}
      >
        {text}
      </p>
      {expanded || overflowing ? (
        <button
          type="button"
          data-magpie-expand-desc={skillName}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
          className="inline-flex cursor-pointer items-center gap-0.5 text-2xs font-medium text-muted-foreground hover:text-foreground"
        >
          {expanded ? (
            <>
              <span>收起</span>
              <ChevronUpIcon className="size-3" aria-hidden="true" />
            </>
          ) : (
            <>
              <span>展开</span>
              <ChevronDownIcon className="size-3" aria-hidden="true" />
            </>
          )}
        </button>
      ) : null}
    </div>
  );
}

export function MagpieSkillsView({ environmentId }: MagpieSkillsViewProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedGroup, setSelectedGroup] = useState<string>("all");
  const [savingSkillName, setSavingSkillName] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<MagpieLoadState | null>(null);
  const [showSecondaryAgents, setShowSecondaryAgents] = useState(false);
  const [expandedDescriptions, setExpandedDescriptions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expandedSecondarySkillNames, setExpandedSecondarySkillNames] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [detailSkill, setDetailSkill] = useState<LocalSkillDetailTarget | null>(null);

  const requestKey = `${environmentId}\0${String(reloadNonce)}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads installed Magpie third-party skills when entering the Magpie tab or refreshing
  useEffect(() => {
    const controller = new AbortController();
    void fetchMagpieSkillsOverview(environmentId, controller.signal)
      .then((overview) => {
        if (controller.signal.aborted) return;
        setLoadState({ key: requestKey, overview, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAgentDocsAbortError(error)) return;
        setLoadState({
          key: requestKey,
          overview: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取 Magpie 技能列表失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, requestKey]);

  const loading = loadState === null || loadState.key !== requestKey;
  const loadError = loadState?.key === requestKey ? loadState.error : null;
  const overview = loadState?.key === requestKey ? loadState.overview : null;

  const translatableItems: TranslatableDescriptionItem[] = [];
  if (overview?.available) {
    for (const skill of overview.skills) {
      if (skill.description) {
        translatableItems.push({ id: skill.name, text: skill.description });
      }
    }
  }

  const descTranslations = useToolDescriptionTranslations({
    environmentId,
    enabled: Boolean(overview?.available),
    items: translatableItems,
  });

  const handleToggleAgent = async (skill: MagpieSkillItem, agentId: string, checked: boolean) => {
    if (savingSkillName !== null) return;
    const nextAgents = checked
      ? skill.agents.includes(agentId)
        ? skill.agents
        : [...skill.agents, agentId]
      : skill.agents.filter((item) => item !== agentId);

    setSavingSkillName(skill.name);
    try {
      const result = await setMagpieSkillAgents({
        environmentId,
        name: skill.name,
        agents: nextAgents,
      });
      setLoadState({ key: requestKey, overview: result.overview, error: null });
      setSavingSkillName(null);
    } catch (error: unknown) {
      setSavingSkillName(null);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "更新技能同步失败",
          description: error instanceof Error ? error.message : "请确认 Magpie 服务运行后重试。",
        }),
      );
    }
  };

  const toggleDescriptionExpanded = (skillName: string) => {
    setExpandedDescriptions((prev) => {
      const next = new Set(prev);
      if (next.has(skillName)) {
        next.delete(skillName);
      } else {
        next.add(skillName);
      }
      return next;
    });
  };

  const toggleCardSecondaryAgents = (skillName: string) => {
    setExpandedSecondarySkillNames((prev) => {
      const next = new Set(prev);
      if (next.has(skillName)) {
        next.delete(skillName);
      } else {
        next.add(skillName);
      }
      return next;
    });
  };

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
        <Spinner size="sm" aria-hidden="true" />
        <span>正在读取 Magpie 第三方技能…</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
          <span>{loadError}</span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          重试
        </Button>
      </div>
    );
  }

  if (!overview || !overview.available) {
    return (
      <div
        data-magpie-unavailable="true"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
      >
        <BlocksIcon className="size-6 text-muted-foreground/60" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">Magpie 技能服务当前不可用</p>
          <p className="text-xs text-muted-foreground">
            {overview?.reason || "未连接到本机 Magpie 技能管理服务。"}
          </p>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          重新检测
        </Button>
      </div>
    );
  }

  const resolvedAgents = resolveMagpieAgentItems(overview);
  const primaryAgents = resolvedAgents.filter((agent) => agent.primary);
  const secondaryAgents = resolvedAgents.filter((agent) => !agent.primary);

  const activeGroup =
    selectedGroup !== "all" && overview.groups.includes(selectedGroup) ? selectedGroup : "all";
  const lowerQuery = searchQuery.trim().toLowerCase();
  const filteredSkills = overview.skills.filter((skill) => {
    if (activeGroup !== "all" && skill.group !== activeGroup) {
      return false;
    }
    if (!lowerQuery) return true;
    const translatedDescription = descTranslations.resolveText(skill.name, skill.description);
    return (
      skill.name.toLowerCase().includes(lowerQuery) ||
      skill.description.toLowerCase().includes(lowerQuery) ||
      translatedDescription.toLowerCase().includes(lowerQuery) ||
      (skill.source ?? "").toLowerCase().includes(lowerQuery) ||
      (skill.group ?? "").toLowerCase().includes(lowerQuery)
    );
  });

  const openSkillDetail = (skill: MagpieSkillItem) => {
    const mdPath = resolveMagpieSkillMdPath(skill);
    const enabledAgents = resolvedAgents.filter((agent) => skill.agents.includes(agent.id));
    const providerLabels =
      enabledAgents.length <= 3
        ? enabledAgents.map((agent) => agent.name)
        : [
            ...enabledAgents.slice(0, 3).map((agent) => agent.name),
            `+${String(enabledAgents.length - 3)}`,
          ];
    setDetailSkill({
      name: skill.name,
      displayName: skill.name,
      ...(mdPath ? { path: mdPath } : {}),
      ...(skill.description ? { description: skill.description } : {}),
      ...(skill.source ? { sourceLabel: skill.source } : {}),
      ...(providerLabels.length > 0 ? { providerLabels } : {}),
    });
  };

  return (
    <div data-magpie-skills-view="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="w-full max-w-xs">
            <Input
              size="sm"
              aria-label="筛选第三方技能"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              placeholder="按名称、描述或来源筛选…"
            />
          </div>
          {searchQuery.length > 0 ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="清空筛选"
              onClick={() => setSearchQuery("")}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {overview.sharedSkills ? (
            <Badge variant="secondary" size="sm">
              共享技能目录
            </Badge>
          ) : null}
          {overview.skillRouter ? (
            <Badge variant="info" size="sm">
              Skill Router
            </Badge>
          ) : null}
          <span className="text-xs tabular-nums text-muted-foreground">
            {filteredSkills.length === overview.skills.length
              ? `共 ${String(overview.skills.length)} 项`
              : `显示 ${String(filteredSkills.length)} / ${String(overview.skills.length)} 项`}
          </span>
          {descTranslations.hasTranslatableItems ? (
            <Button
              type="button"
              size="xs"
              variant={descTranslations.showTranslated ? "secondary" : "outline"}
              data-magpie-translate-toggle="true"
              aria-pressed={descTranslations.showTranslated}
              onClick={() => descTranslations.setShowTranslated((current) => !current)}
            >
              {descTranslations.translating ? (
                <Spinner size="xs" aria-hidden="true" />
              ) : (
                <LanguagesIcon className="size-3.5" aria-hidden="true" />
              )}
              <span>
                {descTranslations.translating
                  ? "翻译中…"
                  : descTranslations.showTranslated
                    ? "中文简介"
                    : "原文"}
              </span>
            </Button>
          ) : null}
          {secondaryAgents.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant={showSecondaryAgents ? "secondary" : "outline"}
              data-magpie-secondary-agents-toggle="true"
              aria-pressed={showSecondaryAgents}
              onClick={() => setShowSecondaryAgents((current) => !current)}
            >
              显示其他端（{secondaryAgents.length}）
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="刷新 Magpie 技能"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {overview.groups.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-4 py-2">
          <button
            type="button"
            onClick={() => setSelectedGroup("all")}
            className={cn(
              "rounded-md px-2.5 py-1 text-xs transition-colors",
              activeGroup === "all"
                ? "bg-accent font-medium text-accent-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            全部
          </button>
          {overview.groups.map((group) => (
            <button
              key={group}
              type="button"
              onClick={() => setSelectedGroup(group)}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs transition-colors",
                activeGroup === group
                  ? "bg-accent font-medium text-accent-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {group}
            </button>
          ))}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto p-4 scrollbar-gutter-both">
        {overview.skills.length === 0 ? (
          <div className="py-12 text-center text-xs text-muted-foreground">
            Magpie 中暂未安装第三方技能
          </div>
        ) : filteredSkills.length === 0 ? (
          <div className="py-12 text-center text-xs text-muted-foreground">
            没有匹配的第三方技能
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-2.5">
            {filteredSkills.map((skill) => {
              const isSaving = savingSkillName === skill.name;
              const displayDescription = descTranslations.resolveText(
                skill.name,
                skill.description,
              );
              const isDescExpanded = expandedDescriptions.has(skill.name);
              const cardShowSecondary =
                showSecondaryAgents || expandedSecondarySkillNames.has(skill.name);
              const visibleAgents = cardShowSecondary
                ? [...primaryAgents, ...secondaryAgents]
                : primaryAgents;
              const enabledSecondaryCount = secondaryAgents.filter((agent) =>
                skill.agents.includes(agent.id),
              ).length;

              return (
                <div
                  key={skill.name}
                  data-magpie-skill-name={skill.name}
                  className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/80 bg-card/60 px-4 py-3"
                >
                  <div className="flex min-w-0 items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                      <button
                        type="button"
                        data-magpie-skill-open={skill.name}
                        onClick={() => openSkillDetail(skill)}
                        className="max-w-full cursor-pointer truncate text-left font-mono text-sm font-semibold text-foreground hover:text-primary hover:underline"
                      >
                        {skill.name}
                      </button>
                      {skill.manual ? (
                        <Badge variant="warning" size="sm" data-magpie-manual-badge={skill.name}>
                          仅手动
                        </Badge>
                      ) : null}
                      {skill.group ? (
                        <Badge variant="secondary" size="sm">
                          {skill.group}
                        </Badge>
                      ) : null}
                      {skill.sourceUrl ? (
                        <a
                          href={skill.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-magpie-source-link={skill.name}
                          className="inline-flex min-w-0 max-w-56 items-center gap-1 text-2xs text-muted-foreground hover:text-foreground hover:underline"
                        >
                          <span className="truncate">{skill.source ?? skill.sourceUrl}</span>
                          <ExternalLinkIcon className="size-3 shrink-0" aria-hidden="true" />
                        </a>
                      ) : skill.source ? (
                        <span
                          data-magpie-source-label={skill.name}
                          className="min-w-0 max-w-56 truncate text-2xs text-muted-foreground"
                        >
                          {skill.source}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-magpie-skill-detail={skill.name}
                        onClick={() => openSkillDetail(skill)}
                      >
                        <FileTextIcon className="size-3.5" aria-hidden="true" />
                        <span>详情</span>
                      </Button>
                    </div>
                  </div>

                  {displayDescription ? (
                    <MagpieSkillDescription
                      skillName={skill.name}
                      text={displayDescription}
                      expanded={isDescExpanded}
                      onToggle={() => toggleDescriptionExpanded(skill.name)}
                    />
                  ) : null}

                  <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/50 pt-2.5">
                    <span className="shrink-0 text-2xs font-medium text-muted-foreground">
                      同步到：
                    </span>
                    {visibleAgents.map((agent) => {
                      const enabled = skill.agents.includes(agent.id);
                      return (
                        <label
                          key={agent.id}
                          className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground"
                        >
                          <Switch
                            size="sm"
                            checked={enabled}
                            disabled={isSaving || savingSkillName !== null}
                            aria-label={`${skill.name} 同步到 ${agent.name}`}
                            data-magpie-toggle={`${skill.name}:${agent.id}`}
                            onCheckedChange={(checked) =>
                              void handleToggleAgent(skill, agent.id, checked)
                            }
                          />
                          <span className="select-none">{agent.name}</span>
                        </label>
                      );
                    })}
                    {secondaryAgents.length > 0 && !showSecondaryAgents ? (
                      <div className="flex items-center gap-1.5">
                        {!cardShowSecondary && enabledSecondaryCount > 0 ? (
                          <Badge
                            variant="outline"
                            size="sm"
                            data-magpie-secondary-synced={skill.name}
                          >
                            其他端已同步 {enabledSecondaryCount}
                          </Badge>
                        ) : null}
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          data-magpie-card-secondary-toggle={skill.name}
                          onClick={() => toggleCardSecondaryAgents(skill.name)}
                        >
                          {cardShowSecondary
                            ? "收起其他端"
                            : `+${String(secondaryAgents.length)} 其他端`}
                        </Button>
                      </div>
                    ) : null}
                    {isSaving ? <Spinner size="xs" aria-hidden="true" /> : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {detailSkill ? (
        <LocalSkillDetailDialog
          environmentId={environmentId}
          isLocalWorkbench
          skill={detailSkill}
          onClose={() => setDetailSkill(null)}
        />
      ) : null}
    </div>
  );
}
