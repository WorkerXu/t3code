/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom project Hindsight memory settings */
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { AlertCircleIcon, AlertTriangleIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScope } from "../../state/session";
import {
  bindProjectMemory,
  fetchProjectMemoryStatus,
  subscribeProjectMemoryChanged,
  unbindProjectMemory,
  type ProjectMemoryStatusData,
} from "./api";
import { ProjectCustomPagesSection } from "./ProjectCustomPagesSection";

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
  const [isSaving, setIsSaving] = useState(false);
  const [bankIdDraft, setBankIdDraft] = useState<{
    readonly key: string;
    readonly value: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const isLoading = loadedKey !== requestKey;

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
        setError(null);
        setLoadedKey(requestKey);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "读取项目记忆库配置失败。");
        setLoadedKey(requestKey);
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, member.workspaceRoot, trackedPathsKey, requestKey, reloadNonce]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to sibling repository/folder updates so binding and external folder status stay fresh
  useEffect(() => {
    const normalizedRoot = member.workspaceRoot.trim().replace(/\/+$/u, "");
    return subscribeProjectMemoryChanged((changedRoot) => {
      if (changedRoot === normalizedRoot) {
        setReloadNonce((n) => n + 1);
      }
    });
  }, [member.workspaceRoot]);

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
        setNotice(`已启用：${res.status.bankId ?? ""}`);
      } else {
        const res = await unbindProjectMemory({
          environmentId,
          workspaceRoot: member.workspaceRoot,
          repoPaths: trackedPaths,
        });
        applyStatus(res.status, true);
        setNotice("已关闭（已有记忆不会删除）");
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
      setNotice(`已保存：${res.status.bankId ?? nextBank}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存记忆库名称失败。");
    }
    setIsSaving(false);
  };

  const canModify = canOperate && isConnected && !isSaving;
  const currentBankId = status?.bankId ?? "";
  const bankDirty =
    bankIdDraft !== null &&
    bankIdDraft.key === requestKey &&
    bankIdDraft.value.trim() !== currentBankId;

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

          {status.bankId ? (
            <ProjectCustomPagesSection
              environmentId={environmentId}
              bankId={status.bankId}
              workspaceRoot={member.workspaceRoot}
              canOperate={canOperate && isConnected}
            />
          ) : null}
        </>
      ) : null}

      {notice ? (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          {notice}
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
