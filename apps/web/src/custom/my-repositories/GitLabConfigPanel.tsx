/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom GitLab config panel */
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  KeyRoundIcon,
  PlugIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import {
  clearGitLabToken,
  fetchGitLabConfigStatus,
  mintGitLabTokenViaSsh,
  saveGitLabConfig,
  saveGitLabToken,
  testGitLabConnection,
  type GitLabConfigStatusData,
  type GitLabConnectionTestResultData,
} from "./api";

export interface GitLabConfigPanelProps {
  readonly environmentId: string;
  readonly onBack: () => void;
  readonly onChanged: () => void;
}

export function GitLabConfigPanel({ environmentId, onBack, onChanged }: GitLabConfigPanelProps) {
  const [status, setStatus] = useState<GitLabConfigStatusData | null>(null);
  const [loadedEnvironmentId, setLoadedEnvironmentId] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState("https://gitlab.xianghuanji.com");
  const [sshHost, setSshHost] = useState("mac");
  const [tokenInput, setTokenInput] = useState("");
  const [busyAction, setBusyAction] = useState<
    "mint" | "save-token" | "clear-token" | "save-config" | "test" | null
  >(null);
  const [feedback, setFeedback] = useState<{
    readonly kind: "success" | "error";
    readonly text: string;
  } | null>(null);
  const [testResult, setTestResult] = useState<GitLabConnectionTestResultData | null>(null);
  const loading = loadedEnvironmentId !== environmentId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads GitLab configuration from workbench sidecar when environmentId changes
  useEffect(() => {
    const controller = new AbortController();
    void fetchGitLabConfigStatus(environmentId, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setStatus(loaded);
        setBaseUrl(loaded.baseUrl);
        setSshHost(loaded.sshHost);
        setLoadedEnvironmentId(environmentId);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLoadedEnvironmentId(environmentId);
        setFeedback({
          kind: "error",
          text: error instanceof Error ? error.message : "读取 GitLab 配置失败。",
        });
      });
    return () => {
      controller.abort();
    };
  }, [environmentId]);

  const handleMintViaSsh = async () => {
    if (busyAction !== null) return;
    setBusyAction("mint");
    setFeedback(null);
    try {
      const minted = await mintGitLabTokenViaSsh(environmentId);
      setStatus((prev) => (prev ? { ...prev, token: minted.token } : prev));
      setFeedback({
        kind: "success",
        text: `${minted.expiresNote}${minted.username ? `（@${minted.username}）` : ""}，已保存到本机凭据文件。`,
      });
      onChanged();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : "通过 Mac SSH 生成 Token 失败。",
      });
    }
    setBusyAction(null);
  };

  const handleSaveToken = async () => {
    const trimmed = tokenInput.trim();
    if (!trimmed || busyAction !== null) return;
    setBusyAction("save-token");
    setFeedback(null);
    try {
      const saved = await saveGitLabToken(environmentId, trimmed);
      setTokenInput("");
      setStatus((prev) => (prev ? { ...prev, token: saved.token } : prev));
      setFeedback({
        kind: "success",
        text: `Token 校验通过并已保存${saved.username ? `（@${saved.username}）` : ""}。`,
      });
      onChanged();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : "保存 GitLab Token 失败。",
      });
    }
    setBusyAction(null);
  };

  const handleClearToken = async () => {
    if (busyAction !== null) return;
    setBusyAction("clear-token");
    setFeedback(null);
    try {
      const cleared = await clearGitLabToken(environmentId);
      setStatus((prev) => (prev ? { ...prev, token: cleared.token } : prev));
      setFeedback({ kind: "success", text: "已清除已保存的 GitLab Token。" });
      onChanged();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : "清除 Token 失败。",
      });
    }
    setBusyAction(null);
  };

  const handleSaveConfig = async () => {
    if (busyAction !== null) return;
    setBusyAction("save-config");
    setFeedback(null);
    try {
      const updated = await saveGitLabConfig(environmentId, {
        baseUrl: baseUrl.trim(),
        sshHost: sshHost.trim(),
      });
      setStatus(updated);
      setBaseUrl(updated.baseUrl);
      setSshHost(updated.sshHost);
      setFeedback({ kind: "success", text: "GitLab 地址与 Mac SSH 别名已保存。" });
      onChanged();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : "保存配置失败。",
      });
    }
    setBusyAction(null);
  };

  const handleTest = async () => {
    if (busyAction !== null) return;
    setBusyAction("test");
    setFeedback(null);
    setTestResult(null);
    try {
      const result = await testGitLabConnection(environmentId);
      setTestResult(result);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : "测试连接失败。",
      });
    }
    setBusyAction(null);
  };

  return (
    <div className="flex max-h-[min(40rem,84vh)] flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onBack}
            aria-label="返回我的仓库"
          >
            <ArrowLeftIcon className="size-3.5" />
            <span>返回</span>
          </Button>
          <span className="font-medium text-sm text-foreground">内网 GitLab 配置</span>
        </div>
        {status ? (
          <span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {status.token.configured ? (
              <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
            ) : null}
            <span>
              {status.token.configured
                ? `Token 已配置 (${status.token.masked ?? "***"})`
                : "Token 未配置"}
            </span>
          </span>
        ) : null}
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3 text-sm">
        {loading ? (
          <div className="flex items-center gap-2 py-6 text-muted-foreground text-sm">
            <Spinner className="size-4" />
            <span>正在读取配置...</span>
          </div>
        ) : (
          <>
            {feedback ? (
              <div
                role={feedback.kind === "error" ? "alert" : "status"}
                className={
                  feedback.kind === "error"
                    ? "flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    : "flex items-center gap-2 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-xs text-foreground"
                }
              >
                {feedback.kind === "success" ? (
                  <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
                ) : (
                  <AlertCircleIcon className="size-3.5 shrink-0 text-destructive" />
                )}
                <span>{feedback.text}</span>
              </div>
            ) : null}
            <section className="rounded-lg border border-border bg-card/50 p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="font-medium text-sm text-foreground">
                    通过 Mac SSH 生成只读 Token
                  </div>
                  <p className="text-xs text-muted-foreground">
                    经 {sshHost} 签发 read_api Token 并存到本机
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleMintViaSsh();
                  }}
                >
                  {busyAction === "mint" ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <KeyRoundIcon className="size-3.5" />
                  )}
                  <span>一键生成</span>
                </Button>
              </div>
            </section>

            <section className="space-y-2 rounded-lg border border-border bg-card/50 p-3">
              <div className="font-medium text-sm text-foreground">手动输入 Token</div>
              <div className="flex items-center gap-2">
                <Input
                  type="password"
                  name="gitlab-read-api-token"
                  value={tokenInput}
                  onChange={(event) => {
                    setTokenInput(event.target.value);
                  }}
                  placeholder="粘贴 read_api Token"
                  autoComplete="new-password"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null || tokenInput.trim().length < 8}
                  onClick={() => {
                    void handleSaveToken();
                  }}
                >
                  {busyAction === "save-token" ? <Spinner className="size-3.5" /> : null}
                  <span>保存</span>
                </Button>
                {status?.token.configured ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busyAction !== null}
                    onClick={() => {
                      void handleClearToken();
                    }}
                    aria-label="清除已保存 Token"
                  >
                    <Trash2Icon className="size-3.5 text-destructive" />
                  </Button>
                ) : null}
              </div>
            </section>

            <section className="space-y-2.5 rounded-lg border border-border bg-card/50 p-3">
              <div className="font-medium text-sm text-foreground">连接参数</div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="space-y-1 sm:col-span-2">
                  <span className="block text-xs text-muted-foreground">GitLab 地址</span>
                  <Input
                    value={baseUrl}
                    onChange={(event) => {
                      setBaseUrl(event.target.value);
                    }}
                    placeholder="https://gitlab.xianghuanji.com"
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-xs text-muted-foreground">Mac SSH 别名</span>
                  <Input
                    value={sshHost}
                    onChange={(event) => {
                      setSshHost(event.target.value);
                    }}
                    placeholder="mac"
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleSaveConfig();
                  }}
                >
                  {busyAction === "save-config" ? <Spinner className="size-3.5" /> : null}
                  <span>保存连接参数</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleTest();
                  }}
                >
                  {busyAction === "test" ? (
                    <Spinner className="size-3" />
                  ) : testResult?.ok ? (
                    <CheckCircle2Icon className="size-3.5 text-success" />
                  ) : testResult ? (
                    <AlertCircleIcon className="size-3.5 text-warning" />
                  ) : (
                    <PlugIcon className="size-3" />
                  )}
                  <span>测试 SSH 与 API</span>
                </Button>
                {testResult ? (
                  <span
                    role="status"
                    className={
                      testResult.ok
                        ? "inline-flex items-center gap-1.5 text-xs font-medium text-success"
                        : "inline-flex items-center gap-1.5 text-xs font-medium text-warning"
                    }
                  >
                    {testResult.ok ? (
                      <CheckCircle2Icon className="size-3.5 shrink-0" />
                    ) : (
                      <AlertCircleIcon className="size-3.5 shrink-0" />
                    )}
                    <span>{testResult.message}</span>
                  </span>
                ) : null}
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
