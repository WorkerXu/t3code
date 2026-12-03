/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project Hindsight memory settings */
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  DatabaseIcon,
  DownloadIcon,
  GitBranchIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { trackedFolderDisplayPath } from "../../components/settings/trackedFolders.logic";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScope } from "../../state/session";
import {
  bindProjectMemory,
  fetchProjectMemoryStatus,
  seedProjectMemory,
  subscribeProjectMemoryChanged,
  unbindProjectMemory,
  type ProjectMemoryRepoStatusData,
  type ProjectMemoryStatusData,
} from "./api";
import {
  DEFAULT_CUSTOM_SEED_DAYS,
  isSeedRangePresetId,
  resolveSeedRangePayload,
  SEED_RANGE_OPTIONS,
  type SeedRangePresetId,
} from "./seedRange.logic";

const POLL_INTERVAL_MS = 2_500;

function syncBadgeForRepo(repo: ProjectMemoryRepoStatusData): {
  readonly label: string;
  readonly variant: "outline" | "secondary" | "warning" | "error";
} {
  if (repo.jobState === "running") {
    return { label: "导入中…", variant: "secondary" };
  }
  if (repo.jobState === "queued") {
    return { label: "排队中", variant: "secondary" };
  }
  if (repo.jobState === "error") {
    return { label: "导入失败", variant: "error" };
  }
  switch (repo.syncStatus) {
    case "up_to_date":
      return { label: "已最新", variant: "outline" };
    case "outdated":
      return {
        label:
          repo.commitsBehind !== null && repo.commitsBehind > 0
            ? `落后 ${String(repo.commitsBehind)} 条提交`
            : "有新提交",
        variant: "warning",
      };
    case "not_seeded":
      return { label: "未导入", variant: "warning" };
    case "no_commits":
      return { label: "暂无提交", variant: "outline" };
    case "unbound":
      return { label: "未绑定", variant: "outline" };
    case "unknown":
      return { label: "状态未知", variant: "outline" };
  }
}

export function ProjectHindsightMemorySettings({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  if (localEnvironmentId === null) return null;
  const localCheckouts = members.filter(
    (member) => !member.isScratch && member.environmentId === localEnvironmentId,
  );
  if (localCheckouts.length === 0) return null;

  return (
    <SettingsSection id="project-hindsight-memory" title="项目记忆库">
      {localCheckouts.map((member) => (
        <CheckoutHindsightMemory key={member.physicalProjectKey} member={member} />
      ))}
    </SettingsSection>
  );
}

function CheckoutHindsightMemory({ member }: { readonly member: SidebarProjectGroupMember }) {
  const environmentId = member.environmentId;
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const isConnected = environment?.connection.phase === "connected";
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const trackedPathsKey = (member.trackedFolders ?? []).map((folder) => folder.path).join("\n");
  const requestKey = `${environmentId}\0${member.workspaceRoot}\0${trackedPathsKey}`;

  const [status, setStatus] = useState<ProjectMemoryStatusData | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTriggeringAll, setIsTriggeringAll] = useState(false);
  const [triggeringRepoPath, setTriggeringRepoPath] = useState<string | null>(null);
  const [bankIdDraft, setBankIdDraft] = useState<{
    readonly key: string;
    readonly value: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    readonly text: string;
    readonly clearWhenIdle?: boolean;
  } | null>(null);
  const [rangePreset, setRangePreset] = useState<SeedRangePresetId>("default");
  const [customDays, setCustomDays] = useState(DEFAULT_CUSTOM_SEED_DAYS);
  const [customCommits, setCustomCommits] = useState("");
  const isLoading = loadedKey !== requestKey;

  const resolvedRange = resolveSeedRangePayload({
    preset: rangePreset,
    customDays,
    customCommits,
  });
  const selectedRangeLabel =
    SEED_RANGE_OPTIONS.find((option) => option.id === rangePreset)?.label ?? "默认（增量）";

  const trackedPaths = trackedPathsKey.length > 0 ? trackedPathsKey.split("\n") : [];
  const bankIdInput =
    bankIdDraft !== null && bankIdDraft.key === requestKey
      ? bankIdDraft.value
      : (status?.bankId ?? status?.defaultBankId ?? "");

  const applyStatus = (next: ProjectMemoryStatusData, resetDraft = false) => {
    setStatus(next);
    if (resetDraft) {
      setBankIdDraft(null);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Hindsight project memory status from sidecar when workspace, tracked folders, or reload trigger changes
  useEffect(() => {
    const controller = new AbortController();
    const repoPaths = trackedPathsKey.length > 0 ? trackedPathsKey.split("\n") : [];
    const activeNonce = reloadNonce;
    void fetchProjectMemoryStatus({
      environmentId,
      workspaceRoot: member.workspaceRoot,
      repoPaths,
      signal: controller.signal,
    })
      .then((loaded) => {
        if (controller.signal.aborted || activeNonce < 0) return;
        setStatus(loaded);
        if (
          !loaded.repos.some((repo) => repo.jobState === "queued" || repo.jobState === "running")
        ) {
          setNotice((prev) => (prev?.clearWhenIdle ? null : prev));
        }
        setError(null);
        setLoadedKey(requestKey);
        setIsRefreshing(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "读取项目记忆库配置失败。");
        setLoadedKey(requestKey);
        setIsRefreshing(false);
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, member.workspaceRoot, trackedPathsKey, requestKey, reloadNonce]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to sibling repository clone/folder updates so the repo list and seed state stay fresh
  useEffect(() => {
    const normalizedRoot = member.workspaceRoot.trim().replace(/\/+$/u, "");
    return subscribeProjectMemoryChanged((changedRoot) => {
      if (changedRoot === normalizedRoot) {
        setReloadNonce((n) => n + 1);
      }
    });
  }, [member.workspaceRoot]);

  const hasActiveJobs =
    status?.repos.some((repo) => repo.jobState === "queued" || repo.jobState === "running") ??
    false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls sidecar seed job status while background deepen.js runs are active
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => {
      setReloadNonce((n) => n + 1);
    }, POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [hasActiveJobs]);

  const handleToggleBound = async (checked: boolean) => {
    if (!canOperate || !isConnected || isSaving) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (checked) {
        const res = await bindProjectMemory({
          environmentId,
          workspaceRoot: member.workspaceRoot,
          ...(bankIdInput.trim().length > 0 ? { bankId: bankIdInput.trim() } : {}),
          repoPaths: trackedPaths,
        });
        applyStatus(res.status, true);
        setNotice({ text: `已启用：${res.status.bankId ?? ""}` });
      } else {
        const res = await unbindProjectMemory({
          environmentId,
          workspaceRoot: member.workspaceRoot,
          repoPaths: trackedPaths,
        });
        applyStatus(res.status, true);
        setNotice({ text: "已关闭（已有记忆不会删除）" });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新项目记忆库失败。");
    }
    setIsSaving(false);
  };

  const handleSaveBankId = async () => {
    const nextBank = bankIdInput.trim();
    if (!canOperate || !isConnected || isSaving || nextBank.length === 0) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await bindProjectMemory({
        environmentId,
        workspaceRoot: member.workspaceRoot,
        bankId: nextBank,
        repoPaths: trackedPaths,
      });
      applyStatus(res.status, true);
      setNotice({ text: `已保存：${res.status.bankId ?? nextBank}` });
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存记忆库名称失败。");
    }
    setIsSaving(false);
  };

  const handleSeedAll = async () => {
    if (!canOperate || !isConnected || !status?.bound || isTriggeringAll || !resolvedRange.ok)
      return;
    setIsTriggeringAll(true);
    setError(null);
    setNotice(null);
    try {
      const res = await seedProjectMemory({
        environmentId,
        workspaceRoot: member.workspaceRoot,
        extraRepoPaths: trackedPaths,
        ...resolvedRange.range,
      });
      applyStatus(res.status, false);
      if (res.started.length > 0) {
        if (
          res.status.repos.some((repo) => repo.jobState === "queued" || repo.jobState === "running")
        ) {
          setNotice({
            text: `已开始导入 ${String(res.started.length)} 个仓库`,
            clearWhenIdle: true,
          });
        }
      } else {
        setNotice({ text: resolvedRange.isCustom ? "无可导入仓库" : "提交历史均为最新" });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "触发全部导入失败。");
    }
    setIsTriggeringAll(false);
  };

  const handleSeedSingle = async (repoPath: string, repoName: string) => {
    if (
      !canOperate ||
      !isConnected ||
      !status?.bound ||
      triggeringRepoPath !== null ||
      !resolvedRange.ok
    ) {
      return;
    }
    setTriggeringRepoPath(repoPath);
    setError(null);
    setNotice(null);
    try {
      const res = await seedProjectMemory({
        environmentId,
        workspaceRoot: member.workspaceRoot,
        repoPaths: [repoPath],
        extraRepoPaths: trackedPaths,
        force: true,
        ...resolvedRange.range,
      });
      applyStatus(res.status, false);
      if (res.started.length > 0) {
        if (
          res.status.repos.some((repo) => repo.jobState === "queued" || repo.jobState === "running")
        ) {
          setNotice({ text: `已开始导入 ${repoName}`, clearWhenIdle: true });
        }
      } else {
        setNotice({ text: `${repoName} 无需导入` });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `触发 ${repoName} 导入失败。`);
    }
    setTriggeringRepoPath(null);
  };

  const canModify = canOperate && isConnected && !isSaving;
  const currentBankId = status?.bankId ?? "";
  const bankDirty =
    bankIdDraft !== null &&
    bankIdDraft.key === requestKey &&
    bankIdDraft.value.trim() !== currentBankId;
  const seedableCount =
    status?.repos.filter(
      (repo) =>
        repo.currentHead !== null &&
        repo.jobState !== "running" &&
        repo.jobState !== "queued" &&
        (resolvedRange.isCustom || repo.syncStatus !== "up_to_date"),
    ).length ?? 0;

  const visibleNotice =
    notice !== null && (!notice.clearWhenIdle || hasActiveJobs) ? notice.text : null;

  return (
    <>
      <SettingsRow
        title="统一项目记忆库"
        description="项目与 worktree 对话共用同一个记忆库"
        control={
          isLoading && status === null ? (
            <Spinner className="size-4" />
          ) : (
            <Switch
              checked={status?.bound ?? false}
              disabled={!canModify || status === null}
              aria-label="启用统一项目记忆库"
              onCheckedChange={(checked) => void handleToggleBound(checked)}
            />
          )
        }
      />

      {status?.bound ? (
        <>
          <SettingsRow
            title="记忆库名称"
            control={
              <div className="flex items-center gap-2">
                <div className="w-56 max-w-full">
                  <Input
                    font="mono"
                    size="sm"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={!canModify}
                    value={bankIdInput}
                    onChange={(event) => {
                      setBankIdDraft({ key: requestKey, value: event.currentTarget.value });
                    }}
                  />
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canModify || !bankDirty || bankIdInput.trim().length === 0}
                  onClick={() => void handleSaveBankId()}
                >
                  {isSaving ? <Spinner className="size-3.5" /> : null}
                  保存
                </Button>
              </div>
            }
          />

          {status.hasExternalFolders ? (
            <div className="mx-3 my-2 flex items-start gap-2 rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-foreground sm:mx-4">
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
              <p className="min-w-0 flex-1 text-muted-foreground">
                含项目外目录，worktree 对话可能无法自动命中此记忆库
              </p>
            </div>
          ) : null}

          <SettingsRow
            title={
              <span className="flex items-center gap-1.5">
                <DatabaseIcon className="size-3.5 text-muted-foreground" />
                <span>提交历史</span>
                {status.repos.length > 0 ? (
                  <Badge size="sm" variant="outline">
                    {String(status.repos.length)}
                  </Badge>
                ) : null}
              </span>
            }
            description={
              !status.deepenAvailable
                ? "未检测到本机 Hindsight 插件脚本"
                : !status.hindsightReachable && status.hindsightError
                  ? `Hindsight 连接失败：${status.hindsightError}`
                  : undefined
            }
            control={
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <div className="w-40 shrink-0">
                  <Select
                    value={rangePreset}
                    onValueChange={(value) => {
                      if (!isSeedRangePresetId(value)) return;
                      setRangePreset(value);
                      if (
                        value === "custom" &&
                        customDays.trim().length === 0 &&
                        customCommits.trim().length === 0
                      ) {
                        setCustomDays(DEFAULT_CUSTOM_SEED_DAYS);
                      }
                    }}
                  >
                    <SelectTrigger size="xs" aria-label="导入范围">
                      <SelectValue>{selectedRangeLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {SEED_RANGE_OPTIONS.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={isRefreshing || isLoading}
                  onClick={() => {
                    setNotice(null);
                    setIsRefreshing(true);
                    setReloadNonce((n) => n + 1);
                  }}
                >
                  {isRefreshing ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <RefreshCwIcon className="size-3.5" />
                  )}
                  刷新
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={
                    !canOperate ||
                    !isConnected ||
                    (!resolvedRange.isCustom && !status.deepenAvailable) ||
                    !resolvedRange.ok ||
                    isTriggeringAll ||
                    status.repos.length === 0
                  }
                  onClick={() => void handleSeedAll()}
                >
                  {isTriggeringAll ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <DownloadIcon className="size-3.5" />
                  )}
                  {seedableCount > 0 ? `全部导入（${String(seedableCount)}）` : "全部导入"}
                </Button>
              </div>
            }
          >
            {rangePreset === "custom" ? (
              <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 pt-2 pb-1 text-xs text-muted-foreground">
                <label className="flex items-center gap-1.5">
                  <span>近</span>
                  <div className="w-20">
                    <Input
                      size="sm"
                      font="mono"
                      inputMode="numeric"
                      aria-label="自定义天数"
                      placeholder="不限"
                      value={customDays}
                      onChange={(event) => {
                        setCustomDays(event.currentTarget.value);
                      }}
                    />
                  </div>
                  <span>天</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <span>最多</span>
                  <div className="w-20">
                    <Input
                      size="sm"
                      font="mono"
                      inputMode="numeric"
                      aria-label="自定义条数"
                      placeholder="不限"
                      value={customCommits}
                      onChange={(event) => {
                        setCustomCommits(event.currentTarget.value);
                      }}
                    />
                  </div>
                  <span>条</span>
                </label>
                {!resolvedRange.ok ? (
                  <span role="alert" className="text-destructive">
                    {resolvedRange.error}
                  </span>
                ) : null}
              </div>
            ) : null}
          </SettingsRow>

          {status.repos.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">暂无 Git 仓库</p>
          ) : (
            status.repos.map((repo) => {
              const badge = syncBadgeForRepo(repo);
              const repoRunning =
                repo.jobState === "running" ||
                repo.jobState === "queued" ||
                triggeringRepoPath === repo.path;
              const displayPath = trackedFolderDisplayPath(repo.path, member.workspaceRoot);

              return (
                <SettingsRow
                  key={repo.path}
                  className="py-2"
                  title={
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="min-w-0 truncate">{repo.name}</span>
                      {repo.branch ? (
                        <Badge size="sm" variant="outline">
                          <GitBranchIcon className="size-3" />
                          {repo.branch}
                        </Badge>
                      ) : null}
                      {repo.isExternal ? (
                        <Badge size="sm" variant="outline">
                          外部目录
                        </Badge>
                      ) : null}
                      <Badge size="sm" variant={badge.variant}>
                        {badge.label}
                      </Badge>
                    </span>
                  }
                  description={
                    <span className="flex flex-col gap-0.5">
                      <span className="truncate font-mono text-xs">{displayPath}</span>
                      {repo.jobError ? (
                        <span className="text-xs text-destructive">{repo.jobError}</span>
                      ) : repo.jobMessage ? (
                        <span className="text-xs text-muted-foreground">{repo.jobMessage}</span>
                      ) : null}
                    </span>
                  }
                  control={
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={
                        !canOperate ||
                        !isConnected ||
                        (!resolvedRange.isCustom && !status.deepenAvailable) ||
                        !resolvedRange.ok ||
                        repo.currentHead === null ||
                        repoRunning
                      }
                      onClick={() => void handleSeedSingle(repo.path, repo.name)}
                    >
                      {repoRunning ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <DownloadIcon className="size-3.5" />
                      )}
                      {repoRunning ? "导入中…" : "导入"}
                    </Button>
                  }
                />
              );
            })
          )}
        </>
      ) : null}

      {visibleNotice ? (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          {visibleNotice}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="mx-3 my-2 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive sm:mx-4"
        >
          <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      ) : null}
    </>
  );
}
