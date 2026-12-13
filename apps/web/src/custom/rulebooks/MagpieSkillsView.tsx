/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench rulebooks UI */
import { AlertCircleIcon, BlocksIcon, RefreshCwIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { WorkbenchApiError } from "../workbench/api";
import {
  fetchMagpieSkillsOverview,
  isRulebooksAbortError,
  setMagpieSkillAgents,
  type MagpieSkillItem,
  type MagpieSkillsOverview,
} from "./api";
import { formatMagpieAgentLabel, formatRulebookPathForDisplay } from "./rulebooksHelpers";

interface MagpieSkillsViewProps {
  readonly environmentId: string;
}

interface MagpieLoadState {
  readonly key: string;
  readonly overview: MagpieSkillsOverview | null;
  readonly error: string | null;
}

export function MagpieSkillsView({ environmentId }: MagpieSkillsViewProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedGroup, setSelectedGroup] = useState<string>("all");
  const [savingSkillName, setSavingSkillName] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<MagpieLoadState | null>(null);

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
        if (controller.signal.aborted || isRulebooksAbortError(error)) return;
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

  const lowerQuery = searchQuery.trim().toLowerCase();
  const filteredSkills = overview.skills.filter((skill) => {
    if (selectedGroup !== "all" && skill.group !== selectedGroup) {
      return false;
    }
    if (!lowerQuery) return true;
    return (
      skill.name.toLowerCase().includes(lowerQuery) ||
      skill.description.toLowerCase().includes(lowerQuery) ||
      (skill.source ?? "").toLowerCase().includes(lowerQuery) ||
      (skill.group ?? "").toLowerCase().includes(lowerQuery)
    );
  });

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
            共 {overview.skills.length} 项
          </span>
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
              selectedGroup === "all"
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
                selectedGroup === group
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
          <div className="mx-auto flex max-w-5xl flex-col gap-2">
            {filteredSkills.map((skill) => {
              const isSaving = savingSkillName === skill.name;
              return (
                <div
                  key={skill.name}
                  data-magpie-skill-name={skill.name}
                  className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-sm font-medium text-foreground">
                        {skill.name}
                      </span>
                      {skill.group ? (
                        <Badge variant="secondary" size="sm">
                          {skill.group}
                        </Badge>
                      ) : null}
                      {skill.source ? (
                        <span className="truncate text-2xs text-muted-foreground">
                          {skill.source}
                        </span>
                      ) : null}
                    </div>
                    {skill.description ? (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {skill.description}
                      </p>
                    ) : null}
                    {skill.path ? (
                      <p className="truncate font-mono text-2xs text-muted-foreground/80">
                        {formatRulebookPathForDisplay(skill.path)}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-3">
                    {overview.knownAgents.map((agentId) => {
                      const enabled = skill.agents.includes(agentId);
                      const agentLabel = formatMagpieAgentLabel(agentId);
                      return (
                        <label
                          key={agentId}
                          className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground"
                        >
                          <Switch
                            size="sm"
                            checked={enabled}
                            disabled={isSaving || savingSkillName !== null}
                            aria-label={`${skill.name} 同步到 ${agentLabel}`}
                            data-magpie-toggle={`${skill.name}:${agentId}`}
                            onCheckedChange={(checked) =>
                              void handleToggleAgent(skill, agentId, checked)
                            }
                          />
                          <span className="select-none">{agentLabel}</span>
                        </label>
                      );
                    })}
                    {isSaving ? <Spinner size="xs" aria-hidden="true" /> : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
