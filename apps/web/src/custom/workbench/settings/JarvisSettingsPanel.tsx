/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench settings page */
import { useAtomValue } from "@effect/atom-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../../hooks/useStableCallback";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../../components/settings/settingsLayout";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import {
  WorkbenchApiError,
  cancelJarvisLogin,
  completeJarvisLogin,
  fetchJarvisInstallStatus,
  fetchJarvisLoginSession,
  fetchJarvisStatus,
  fetchWorkbenchSettings,
  resolveWorkbenchLocalEnvironment,
  startJarvisInstall,
  startJarvisLogin,
  updateWorkbenchSettings,
  type JarvisInstallJobData,
  type JarvisLoginSessionData,
  type JarvisStatusData,
  type WorkbenchSettingsData,
} from "../api";

interface Feedback {
  readonly tone: "success" | "error" | "info";
  readonly text: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function JarvisSettingsPanel() {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const [resolvedEnvId, setResolvedEnvId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [status, setStatus] = useState<JarvisStatusData | null>(null);
  const [installJob, setInstallJob] = useState<JarvisInstallJobData | null>(null);
  const [loginSession, setLoginSession] = useState<JarvisLoginSessionData | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [settings, setSettings] = useState<WorkbenchSettingsData | null>(null);

  const [geminiModelInput, setGeminiModelInput] = useState("");
  const [geminiTimeoutInput, setGeminiTimeoutInput] = useState("");
  const [versionInput, setVersionInput] = useState("");
  const [releaseApiInput, setReleaseApiInput] = useState("");
  const [downloadBaseInput, setDownloadBaseInput] = useState("");
  const [executableInput, setExecutableInput] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [busyInstall, setBusyInstall] = useState(false);
  const [busyLogin, setBusyLogin] = useState(false);
  const [busyComplete, setBusyComplete] = useState(false);
  const [busySave, setBusySave] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const loadAll = useStableCallback(async (envId: string) => {
    const [nextStatus, nextSettings, nextInstall, nextSession] = await Promise.all([
      fetchJarvisStatus(envId),
      fetchWorkbenchSettings(envId),
      fetchJarvisInstallStatus(envId),
      fetchJarvisLoginSession(envId),
    ]);
    setStatus(nextStatus);
    setSettings(nextSettings);
    setInstallJob(nextInstall);
    setLoginSession(nextSession.session);
    setGeminiModelInput(nextSettings.geminiModel);
    setGeminiTimeoutInput(String(nextSettings.geminiTimeoutMs));
    setVersionInput(nextSettings.jarvisVersion);
    setReleaseApiInput(nextSettings.jarvisReleaseApiUrl);
    setDownloadBaseInput(nextSettings.jarvisDownloadBaseUrl);
    setExecutableInput(nextSettings.jarvisExecutable ?? "");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial Jarvis status from the local sidecar on mount/environment change
  useEffect(() => {
    let active = true;
    const run = async () => {
      setLoading(true);
      setUnavailableReason(null);
      const envId = await resolveWorkbenchLocalEnvironment(localEnvironmentId);
      if (!active) return;
      if (!envId) {
        setResolvedEnvId(null);
        setUnavailableReason("Jarvis 配置仅在运行工作台 Sidecar 的本机环境可用。");
        setLoading(false);
        return;
      }
      setResolvedEnvId(envId);
      try {
        await loadAll(envId);
      } catch (error) {
        if (!active) return;
        setUnavailableReason(
          error instanceof WorkbenchApiError ? error.message : "读取 Jarvis 状态失败。",
        );
      }
      if (active) setLoading(false);
    };
    void run();
    return () => {
      active = false;
    };
  }, [localEnvironmentId, loadAll]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the sidecar install job timer while an install is running
  useEffect(() => {
    if (!resolvedEnvId || installJob?.state !== "running") return;
    let active = true;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const next = await fetchJarvisInstallStatus(resolvedEnvId);
          if (!active) return;
          setInstallJob(next);
          if (next.state === "installed") {
            setBusyInstall(false);
            setFeedback({ tone: "success", text: `Jarvis CLI ${next.version ?? ""} 安装完成。` });
            await loadAll(resolvedEnvId);
          } else if (next.state === "failed") {
            setBusyInstall(false);
            setFeedback({
              tone: "error",
              text: `Jarvis CLI 安装失败（${next.errorCode ?? "install_failed"}）。`,
            });
          }
        } catch {
          // Keep polling until next tick.
        }
      })();
    }, 600);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [resolvedEnvId, installJob?.state, loadAll]);

  const handleRefresh = async () => {
    if (!resolvedEnvId) return;
    setFeedback(null);
    try {
      await loadAll(resolvedEnvId);
      setFeedback({ tone: "info", text: "已刷新 Jarvis 状态。" });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "刷新状态失败。",
      });
    }
  };

  const handleInstall = async () => {
    if (!resolvedEnvId) return;
    setBusyInstall(true);
    setFeedback(null);
    try {
      const job = await startJarvisInstall(resolvedEnvId);
      setInstallJob(job);
      if (job.state === "installed") {
        setBusyInstall(false);
        await loadAll(resolvedEnvId);
      }
    } catch (error) {
      setBusyInstall(false);
      setFeedback({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "启动安装失败。",
      });
    }
  };

  const handleStartLogin = async () => {
    if (!resolvedEnvId) return;
    setBusyLogin(true);
    setFeedback(null);
    try {
      const session = await startJarvisLogin(resolvedEnvId);
      setLoginSession(session);
      setCallbackUrl("");
      setFeedback({
        tone: "info",
        text: "请在新标签页打开登录链接，完成后把浏览器跳转后的回调地址粘贴到下方。",
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "启动登录失败。",
      });
    }
    setBusyLogin(false);
  };

  const handleCompleteLogin = async () => {
    if (!resolvedEnvId || !callbackUrl.trim()) return;
    setBusyComplete(true);
    setFeedback(null);
    try {
      await completeJarvisLogin(resolvedEnvId, callbackUrl.trim());
      setLoginSession(null);
      setCallbackUrl("");
      await loadAll(resolvedEnvId);
      setFeedback({ tone: "success", text: "Jarvis 登录成功。" });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "提交回调地址失败。",
      });
    }
    setBusyComplete(false);
  };

  const handleCancelLogin = async () => {
    if (!resolvedEnvId) return;
    setFeedback(null);
    try {
      await cancelJarvisLogin(resolvedEnvId);
      setLoginSession(null);
      setCallbackUrl("");
      setFeedback({ tone: "info", text: "已取消当前登录会话。" });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "取消登录失败。",
      });
    }
  };

  const handleCopyAuthUrl = async () => {
    if (!loginSession?.authUrl) return;
    try {
      await navigator.clipboard.writeText(loginSession.authUrl);
      setFeedback({ tone: "info", text: "已复制登录链接。" });
    } catch {
      setFeedback({ tone: "error", text: "复制失败，请手动选中链接复制。" });
    }
  };

  const handleSaveAdvanced = async () => {
    if (!resolvedEnvId) return;
    const parsedTimeout = Number(geminiTimeoutInput.trim());
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1000 || parsedTimeout > 120000) {
      setFeedback({ tone: "error", text: "请求超时需为 1000～120000 的整数。" });
      return;
    }
    setBusySave(true);
    setFeedback(null);
    try {
      const updated = await updateWorkbenchSettings(resolvedEnvId, {
        geminiModel: geminiModelInput.trim(),
        geminiTimeoutMs: parsedTimeout,
        jarvisVersion: versionInput.trim(),
        jarvisReleaseApiUrl: releaseApiInput.trim(),
        jarvisDownloadBaseUrl: downloadBaseInput.trim(),
        jarvisExecutable: executableInput.trim() || null,
      });
      setSettings(updated);
      setGeminiModelInput(updated.geminiModel);
      setGeminiTimeoutInput(String(updated.geminiTimeoutMs));
      setVersionInput(updated.jarvisVersion);
      setReleaseApiInput(updated.jarvisReleaseApiUrl);
      setDownloadBaseInput(updated.jarvisDownloadBaseUrl);
      setExecutableInput(updated.jarvisExecutable ?? "");
      await loadAll(resolvedEnvId);
      setFeedback({ tone: "success", text: "高级配置已保存。" });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: error instanceof WorkbenchApiError ? error.message : "保存配置失败。",
      });
    }
    setBusySave(false);
  };

  const needsUpgrade =
    status?.installed &&
    status.version &&
    status.configuredVersion &&
    status.version !== status.configuredVersion;

  return (
    <SettingsPageContainer>
      <div className="flex items-center justify-between gap-2 px-3 sm:px-4">
        <h1 className="text-lg font-semibold text-foreground">Jarvis</h1>
        {resolvedEnvId ? (
          <Button variant="outline" size="sm" onClick={() => void handleRefresh()}>
            <RefreshCwIcon className="mr-1.5 size-3.5" />
            刷新状态
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground">
          正在读取 Jarvis 状态…
        </div>
      ) : unavailableReason ? (
        <div className="rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground">
          {unavailableReason}
        </div>
      ) : (
        <>
          {feedback ? (
            <div
              role="status"
              className={`rounded-lg border px-3.5 py-2.5 text-sm ${
                feedback.tone === "success"
                  ? "border-success/40 bg-success/10 text-success"
                  : feedback.tone === "error"
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : "border-border bg-card text-foreground"
              }`}
            >
              {feedback.text}
            </div>
          ) : null}

          <SettingsSection title="CLI 安装状态">
            <SettingsRow
              title="jarvis CLI"
              description={
                status?.installed
                  ? `已安装 v${status.version ?? "未知"}（${status.platform ?? status.configuredPlatform}），目标版本 v${status.configuredVersion}`
                  : `尚未安装本机 jarvis CLI（目标版本 v${status?.configuredVersion ?? ""}）。`
              }
              control={
                <Button
                  size="sm"
                  disabled={busyInstall || installJob?.state === "running"}
                  onClick={() => void handleInstall()}
                >
                  {installJob?.state === "running"
                    ? installJob.total
                      ? `下载中 ${formatBytes(installJob.received)} / ${formatBytes(installJob.total)}`
                      : "正在下载…"
                    : status?.installed
                      ? needsUpgrade
                        ? `升级到 v${status.configuredVersion}`
                        : "重新安装"
                      : "安装 Jarvis CLI"}
                </Button>
              }
            />
          </SettingsSection>

          <SettingsSection title="登录状态">
            <SettingsRow
              title="当前账号"
              description={
                status?.authenticated
                  ? `已登录：${status.userName ?? "未知用户"}（ID ${status.userId ?? "-"}）`
                  : status?.installed
                    ? "未登录 Jarvis，登录后即可在聊天框使用 @Jarvis 检索并引用 Bug。"
                    : "请先安装 Jarvis CLI 后再登录。"
              }
              control={
                <Button
                  size="sm"
                  variant={status?.authenticated ? "outline" : "default"}
                  disabled={!status?.installed || busyLogin}
                  onClick={() => void handleStartLogin()}
                >
                  {busyLogin ? "正在生成链接…" : status?.authenticated ? "重新登录" : "发起登录"}
                </Button>
              }
            />

            {loginSession ? (
              <div className="flex flex-col gap-3 border-t border-border p-4">
                <div className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">
                    1. 打开下方登录链接完成企业认证
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={loginSession.authUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-sm text-primary underline underline-offset-4 break-all"
                    >
                      打开 Jarvis 登录页
                      <ExternalLinkIcon className="size-3.5 shrink-0" />
                    </a>
                    <Button size="xs" variant="outline" onClick={() => void handleCopyAuthUrl()}>
                      <CopyIcon className="mr-1 size-3" />
                      复制链接
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => void handleCancelLogin()}>
                      取消登录
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">
                    2. 把浏览器跳转后的回环回调地址粘贴到这里（端口 {loginSession.callbackPort}）
                  </span>
                  <p className="text-xs text-muted-foreground">
                    如果是在 Mac 远程浏览器中打开，登录成功后浏览器可能会提示「无法连接
                    localhost」，这属于正常现象，直接把地址栏里的完整 http://localhost:
                    {loginSession.callbackPort}/... 地址复制并粘贴到下方即可完成登录。
                  </p>
                  <div className="flex items-center gap-2">
                    <Input
                      value={callbackUrl}
                      onChange={(event) => setCallbackUrl(event.target.value)}
                      placeholder={`http://127.0.0.1:${loginSession.callbackPort}/callback?code=...`}
                    />
                    <Button
                      size="sm"
                      disabled={busyComplete || !callbackUrl.trim()}
                      onClick={() => void handleCompleteLogin()}
                    >
                      {busyComplete ? "提交中…" : "完成登录"}
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}
          </SettingsSection>

          <SettingsSection title="高级配置">
            <div className="p-4">
              <button
                type="button"
                className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
                onClick={() => setAdvancedOpen((prev) => !prev)}
              >
                {advancedOpen ? (
                  <ChevronDownIcon className="size-4" />
                ) : (
                  <ChevronRightIcon className="size-4" />
                )}
                模型与发布源设置
              </button>

              {advancedOpen ? (
                <div className="mt-4 flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-muted-foreground"
                      htmlFor="jarvis-gemini-model"
                    >
                      Gemini 模型名
                    </label>
                    <Input
                      id="jarvis-gemini-model"
                      value={geminiModelInput}
                      onChange={(event) => setGeminiModelInput(event.target.value)}
                      placeholder="gemini-3.5-flash-lite"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-muted-foreground"
                      htmlFor="jarvis-gemini-timeout"
                    >
                      请求超时（毫秒）
                    </label>
                    <Input
                      id="jarvis-gemini-timeout"
                      inputMode="numeric"
                      value={geminiTimeoutInput}
                      onChange={(event) => setGeminiTimeoutInput(event.target.value)}
                      placeholder="20000"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-muted-foreground"
                      htmlFor="jarvis-version"
                    >
                      目标版本号
                    </label>
                    <Input
                      id="jarvis-version"
                      value={versionInput}
                      onChange={(event) => setVersionInput(event.target.value)}
                      placeholder={settings?.jarvisVersion ?? "0.26.0"}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-muted-foreground"
                      htmlFor="jarvis-release-api"
                    >
                      Release API 地址
                    </label>
                    <Input
                      id="jarvis-release-api"
                      value={releaseApiInput}
                      onChange={(event) => setReleaseApiInput(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-muted-foreground"
                      htmlFor="jarvis-download-base"
                    >
                      下载基址
                    </label>
                    <Input
                      id="jarvis-download-base"
                      value={downloadBaseInput}
                      onChange={(event) => setDownloadBaseInput(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-xs font-medium text-muted-foreground"
                      htmlFor="jarvis-executable"
                    >
                      自定义可执行文件路径
                    </label>
                    <Input
                      id="jarvis-executable"
                      value={executableInput}
                      onChange={(event) => setExecutableInput(event.target.value)}
                      placeholder="/usr/local/bin/jarvis"
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button size="sm" disabled={busySave} onClick={() => void handleSaveAdvanced()}>
                      {busySave ? "保存中…" : "保存配置"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </SettingsSection>
        </>
      )}
    </SettingsPageContainer>
  );
}
