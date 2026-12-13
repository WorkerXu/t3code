/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench agent-docs dialogs */
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  RefreshCwIcon,
  StethoscopeIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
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
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { WorkbenchApiError } from "../workbench/api";
import {
  AgentDocsCommitCheckError,
  commitAgentDocsGit,
  createAgentDocFile,
  fetchAgentDocsDoctor,
  fetchAgentDocsGitStatus,
  fixAgentDocsSymlinks,
  isAgentDocsAbortError,
  type AgentDocsCheckIssue,
  type AgentDocsCheckResult,
  type AgentDocsDoctorResult,
  type AgentDocsGitStatusResponse,
} from "./api";

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  try {
    return date.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function CreateDocDialog({
  open,
  environmentId,
  repoDir,
  onCreated,
  onClose,
}: {
  readonly open: boolean;
  readonly environmentId: string;
  readonly repoDir: string | null;
  readonly onCreated: (path: string, checkResult: AgentDocsCheckResult | null) => void;
  readonly onClose: () => void;
}) {
  const [rawPath, setRawPath] = useState("docs/");
  const [title, setTitle] = useState("");
  const [scope, setScope] = useState("engineering");
  const [triggersText, setTriggersText] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    let normalized = rawPath.trim().replace(/^\/+/u, "");
    if (!normalized || normalized === "docs" || normalized === "docs/") {
      setError("请输入 docs/ 下的相对路径，例如 docs/eng/testing.md");
      return;
    }
    if (!normalized.startsWith("docs/")) {
      normalized = `docs/${normalized}`;
    }
    if (!normalized.endsWith(".md")) {
      normalized = `${normalized}.md`;
    }

    const triggers = triggersText
      .split(/[,，]/u)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    setSaving(true);
    setError(null);
    try {
      const result = await createAgentDocFile({
        environmentId,
        path: normalized,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(scope.trim() ? { scope: scope.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(triggers.length > 0 ? { triggers } : {}),
        ...(repoDir ? { repoDir } : {}),
      });
      setSaving(false);
      onCreated(result.file.path, result.checkResult);
      onClose();
    } catch (err: unknown) {
      setSaving(false);
      setError(err instanceof Error ? err.message : "新建文档失败。");
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-lg" data-agent-docs-create-dialog="true">
        <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>新建文档</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="space-y-1">
                <label
                  htmlFor="agent-doc-create-path"
                  className="text-xs font-medium text-foreground"
                >
                  相对路径
                </label>
                <Input
                  id="agent-doc-create-path"
                  size="sm"
                  value={rawPath}
                  onChange={(event) => setRawPath(event.currentTarget.value)}
                  placeholder="docs/engineering/example.md"
                  autoFocus
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="agent-doc-create-title"
                    className="text-xs font-medium text-foreground"
                  >
                    标题
                  </label>
                  <Input
                    id="agent-doc-create-title"
                    size="sm"
                    value={title}
                    onChange={(event) => setTitle(event.currentTarget.value)}
                    placeholder="测试规范"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="agent-doc-create-scope"
                    className="text-xs font-medium text-foreground"
                  >
                    分组（scope）
                  </label>
                  <Input
                    id="agent-doc-create-scope"
                    size="sm"
                    value={scope}
                    onChange={(event) => setScope(event.currentTarget.value)}
                    placeholder="engineering / ops / project"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="agent-doc-create-triggers"
                  className="text-xs font-medium text-foreground"
                >
                  触发词（逗号分隔）
                </label>
                <Input
                  id="agent-doc-create-triggers"
                  size="sm"
                  value={triggersText}
                  onChange={(event) => setTriggersText(event.currentTarget.value)}
                  placeholder="vitest, 浏览器测试, deploy"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="agent-doc-create-desc"
                  className="text-xs font-medium text-foreground"
                >
                  简介（可选）
                </label>
                <Input
                  id="agent-doc-create-desc"
                  size="sm"
                  value={description}
                  onChange={(event) => setDescription(event.currentTarget.value)}
                  placeholder="一行说明适用场景"
                />
              </div>

              {error ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={saving} data-agent-docs-create-submit="true">
              {saving ? <Spinner size="xs" aria-hidden="true" /> : null}
              <span>创建文档</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

interface DoctorLoadState {
  readonly key: string;
  readonly result: AgentDocsDoctorResult | null;
  readonly error: string | null;
}

export function DoctorDialog({
  open,
  environmentId,
  onClose,
}: {
  readonly open: boolean;
  readonly environmentId: string;
  readonly onClose: () => void;
}) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadState, setLoadState] = useState<DoctorLoadState | null>(null);
  const [fixing, setFixing] = useState(false);

  const requestKey = open ? `${environmentId}\0${String(reloadNonce)}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads three-client doctor status whenever the dialog opens or refreshes
  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    void fetchAgentDocsDoctor(environmentId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setLoadState({ key: requestKey, result, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAgentDocsAbortError(error)) return;
        setLoadState({
          key: requestKey,
          result: null,
          error: error instanceof WorkbenchApiError ? error.message : "三端体检执行失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, requestKey]);

  const loading = requestKey !== null && (loadState === null || loadState.key !== requestKey);
  const result = requestKey !== null && loadState?.key === requestKey ? loadState.result : null;
  const loadError = requestKey !== null && loadState?.key === requestKey ? loadState.error : null;

  const hasUnhealthyCheck = result ? result.checks.some((item) => item.status !== "ok") : false;

  const handleFixSymlinks = async () => {
    if (fixing) return;
    setFixing(true);
    try {
      const response = await fixAgentDocsSymlinks(environmentId);
      setFixing(false);
      if (requestKey) {
        setLoadState({ key: requestKey, result: response.doctor, error: null });
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "三端软链已修复",
          description: `已处理 ${String(response.fixed.length)} 处全局入口软链`,
        }),
      );
    } catch (error: unknown) {
      setFixing(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "修复三端软链失败",
          description: error instanceof Error ? error.message : "请稍后重试。",
        }),
      );
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !fixing) onClose();
      }}
    >
      <DialogPopup className="max-w-xl" data-agent-docs-doctor-dialog="true">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <StethoscopeIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <DialogTitle>三端体检</DialogTitle>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={loading || fixing}
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              <RefreshCwIcon className="size-3.5" aria-hidden="true" />
              <span>重新体检</span>
            </Button>
          </div>
        </DialogHeader>
        <DialogPanel>
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Spinner size="sm" aria-hidden="true" />
              <span>正在检查三端软链与钩子状态…</span>
            </div>
          ) : loadError ? (
            <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
              <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>{loadError}</span>
            </div>
          ) : result ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs">
                <div className="flex items-center gap-2">
                  {result.ok ? (
                    <Badge variant="success" size="sm">
                      全部正常
                    </Badge>
                  ) : (
                    <Badge variant="warning" size="sm">
                      发现异常
                    </Badge>
                  )}
                  <span className="truncate font-mono text-muted-foreground">
                    {result.agentsPath}
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                {result.checks.map((item) => (
                  <div
                    key={item.id}
                    data-doctor-check-id={item.id}
                    className="flex items-start justify-between gap-3 rounded-lg border border-border/70 bg-card/60 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        {item.status === "ok" ? (
                          <CheckCircle2Icon
                            className="size-3.5 shrink-0 text-success-foreground"
                            aria-hidden="true"
                          />
                        ) : item.status === "warn" ? (
                          <TriangleAlertIcon
                            className="size-3.5 shrink-0 text-warning-foreground"
                            aria-hidden="true"
                          />
                        ) : (
                          <AlertCircleIcon
                            className="size-3.5 shrink-0 text-destructive"
                            aria-hidden="true"
                          />
                        )}
                        <span className="text-xs font-medium text-foreground">{item.label}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">{item.detail}</p>
                      {item.target ? (
                        <p className="truncate font-mono text-2xs text-muted-foreground">
                          {item.target}
                        </p>
                      ) : null}
                    </div>
                    <Badge
                      variant={
                        item.status === "ok"
                          ? "success"
                          : item.status === "warn"
                            ? "warning"
                            : "error"
                      }
                      size="sm"
                    >
                      {item.status === "ok" ? "正常" : item.status === "warn" ? "警告" : "异常"}
                    </Badge>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {hasUnhealthyCheck ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={fixing || loading}
              data-doctor-fix-symlinks="true"
              onClick={() => void handleFixSymlinks()}
            >
              {fixing ? (
                <Spinner size="xs" aria-hidden="true" />
              ) : (
                <WrenchIcon className="size-3.5" aria-hidden="true" />
              )}
              <span>修复三端软链</span>
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="outline" disabled={fixing} onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

interface GitLoadState {
  readonly key: string;
  readonly data: AgentDocsGitStatusResponse | null;
  readonly error: string | null;
}

export function GitStatusDialog({
  open,
  environmentId,
  repoDir,
  onCommitted,
  onClose,
}: {
  readonly open: boolean;
  readonly environmentId: string;
  readonly repoDir: string | null;
  readonly onCommitted: () => void;
  readonly onClose: () => void;
}) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadState, setLoadState] = useState<GitLoadState | null>(null);
  const [message, setMessage] = useState("");
  const [push, setPush] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [checkErrors, setCheckErrors] = useState<readonly AgentDocsCheckIssue[]>([]);

  const requestKey = open ? `${environmentId}\0${repoDir ?? ""}\0${String(reloadNonce)}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Git status, diff preview, and recent commits when opening the Git dialog
  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    void fetchAgentDocsGitStatus(environmentId, repoDir, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setLoadState({ key: requestKey, data, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAgentDocsAbortError(error)) return;
        setLoadState({
          key: requestKey,
          data: null,
          error: error instanceof WorkbenchApiError ? error.message : "读取 Git 状态失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, repoDir, requestKey]);

  const loading = requestKey !== null && (loadState === null || loadState.key !== requestKey);
  const data = requestKey !== null && loadState?.key === requestKey ? loadState.data : null;
  const loadError = requestKey !== null && loadState?.key === requestKey ? loadState.error : null;

  const handleCommit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (committing) return;
    const trimmed = message.trim();
    if (!trimmed) {
      setCommitError("请填写提交说明。");
      return;
    }
    setCommitting(true);
    setCommitError(null);
    setCheckErrors([]);
    try {
      const result = await commitAgentDocsGit({
        environmentId,
        repoDir,
        message: trimmed,
        push,
      });
      setCommitting(false);
      if (!result.committed) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "工作区没有可提交的更改",
          }),
        );
        return;
      }
      setMessage("");
      setReloadNonce((n) => n + 1);
      onCommitted();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: result.pushed ? "已提交并推送" : "已提交更改",
          description: result.shortSha ? `提交 ${result.shortSha}` : undefined,
        }),
      );
    } catch (error: unknown) {
      setCommitting(false);
      if (error instanceof AgentDocsCommitCheckError) {
        setCommitError(error.message);
        setCheckErrors(error.errors);
        return;
      }
      setCommitError(error instanceof Error ? error.message : "提交失败。");
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !committing) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl" data-agent-docs-git-dialog="true">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <GitBranchIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <DialogTitle>Git 状态与历史</DialogTitle>
              {data?.branch ? (
                <Badge variant="secondary" size="sm">
                  {data.branch}
                </Badge>
              ) : null}
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={loading || committing}
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              <RefreshCwIcon className="size-3.5" aria-hidden="true" />
              <span>刷新</span>
            </Button>
          </div>
        </DialogHeader>
        <DialogPanel>
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Spinner size="sm" aria-hidden="true" />
              <span>正在读取仓库状态…</span>
            </div>
          ) : loadError ? (
            <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
              <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>{loadError}</span>
            </div>
          ) : data ? (
            <div className="space-y-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">
                    未提交变更（{data.dirtyFiles.length}）
                  </span>
                </div>
                {data.dirtyFiles.length === 0 ? (
                  <p className="rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                    当前工作区干净
                  </p>
                ) : (
                  <>
                    <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border/70 bg-muted/20 p-2 font-mono text-xs">
                      {data.dirtyFiles.map((file) => (
                        <div
                          key={`${file.status}:${file.path}`}
                          className="flex items-center gap-2"
                        >
                          <Badge variant="outline" size="sm">
                            {file.status}
                          </Badge>
                          <span className="truncate text-foreground">{file.path}</span>
                        </div>
                      ))}
                    </div>

                    {data.diffPreview ? (
                      <pre className="max-h-48 overflow-auto rounded-md border border-border/70 bg-muted/30 p-2.5 font-mono text-2xs leading-relaxed text-foreground">
                        {data.diffPreview}
                      </pre>
                    ) : null}

                    <form
                      onSubmit={(event) => void handleCommit(event)}
                      className="space-y-2 rounded-lg border border-border/70 bg-card/60 p-3"
                    >
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <div className="min-w-0 flex-1">
                          <Input
                            size="sm"
                            aria-label="提交说明"
                            value={message}
                            onChange={(event) => setMessage(event.currentTarget.value)}
                            placeholder="docs: 更新规范说明"
                          />
                        </div>
                        <Button
                          type="submit"
                          size="sm"
                          disabled={committing || message.trim().length === 0}
                          data-agent-docs-git-commit-btn="true"
                        >
                          {committing ? (
                            <Spinner size="xs" aria-hidden="true" />
                          ) : (
                            <GitCommitHorizontalIcon className="size-3.5" aria-hidden="true" />
                          )}
                          <span>校验并提交</span>
                        </Button>
                      </div>
                      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                        <Checkbox
                          checked={push}
                          onCheckedChange={(checked) => setPush(checked === true)}
                        />
                        <span>提交后推送到远端</span>
                      </label>
                      {commitError ? (
                        <div
                          role="alert"
                          className="space-y-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
                        >
                          <p className="font-medium">{commitError}</p>
                          {checkErrors.map((issue, idx) => (
                            <p
                              key={`${issue.file}:${issue.rule}:${String(idx)}`}
                              className="text-2xs"
                            >
                              {issue.file ? `${issue.file}: ` : ""}
                              {issue.message}
                            </p>
                          ))}
                        </div>
                      ) : null}
                    </form>
                  </>
                )}
              </div>

              <div className="space-y-2">
                <span className="text-xs font-medium text-foreground">最近提交</span>
                {data.commits.length === 0 ? (
                  <p className="text-xs text-muted-foreground">暂无提交记录</p>
                ) : (
                  <div className="max-h-52 divide-y divide-border/60 overflow-y-auto rounded-md border border-border/70">
                    {data.commits.map((commit) => (
                      <div
                        key={commit.sha}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                            {commit.shortSha}
                          </span>
                          <span className="truncate text-foreground">{commit.subject}</span>
                        </div>
                        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                          {formatShortDate(commit.date)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" disabled={committing} onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
