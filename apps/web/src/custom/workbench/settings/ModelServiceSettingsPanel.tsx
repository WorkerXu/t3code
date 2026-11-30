/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench settings UI */
import { useAtomValue } from "@effect/atom-react";
import {
  CheckCircle2Icon,
  KeyRoundIcon,
  RefreshCwIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../../components/settings/settingsLayout";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { Spinner } from "../../../components/ui/spinner";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../../skill-search/api";
import {
  clearGeminiApiKey,
  describeWorkbenchError,
  fetchModelServiceStatus,
  fetchModelServiceTestStatus,
  fetchWorkbenchSettings,
  resolveWorkbenchLocalEnvironment,
  saveGeminiApiKey,
  startModelServiceTest,
  updateWorkbenchSettings,
  WorkbenchApiError,
  type ModelServiceStatusData,
  type ModelTestResultData,
  type WorkbenchSettingsData,
} from "../api";

const TEST_POLL_INTERVAL_MS = 500;
const TEST_POLL_MAX_ATTEMPTS = 90;

export function ModelServiceSettingsPanel() {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const [phase, setPhase] = useState<"loading" | "unavailable" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [status, setStatus] = useState<ModelServiceStatusData | null>(null);
  const [settings, setSettings] = useState<WorkbenchSettingsData | null>(null);

  const [keyInput, setKeyInput] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyFeedback, setKeyFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );

  const [modelInput, setModelInput] = useState("");
  const [timeoutInput, setTimeoutInput] = useState("");
  const [webUrlInput, setWebUrlInput] = useState("");
  const [configBusy, setConfigBusy] = useState(false);
  const [configFeedback, setConfigFeedback] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ModelTestResultData | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local sidecar model-service status and workbench settings
  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    const load = async () => {
      setPhase("loading");
      setLoadError(null);
      try {
        const verifiedEnv = await resolveWorkbenchLocalEnvironment(localEnvironmentId);
        if (!active || controller.signal.aborted) return;
        if (!verifiedEnv) {
          setPhase("unavailable");
          return;
        }
        const [nextStatus, nextSettings] = await Promise.all([
          fetchModelServiceStatus(verifiedEnv, controller.signal),
          fetchWorkbenchSettings(verifiedEnv, controller.signal),
        ]);
        if (!active || controller.signal.aborted) return;
        setStatus(nextStatus);
        setSettings(nextSettings);
        setModelInput(nextSettings.geminiModel);
        setTimeoutInput(String(nextSettings.geminiTimeoutMs));
        setWebUrlInput(nextSettings.webPublicUrl ?? "");
        setPhase("ready");
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setLoadError(
          error instanceof WorkbenchApiError
            ? error.message
            : describeWorkbenchError("workbench_unreachable"),
        );
        setPhase("error");
      }
    };

    void load();
    return () => {
      active = false;
      controller.abort();
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reloadNonce intentionally re-triggers the external fetch on retry
  }, [localEnvironmentId, reloadNonce]);

  const handleRetryLoad = () => {
    resetWorkbenchHealthCache();
    setReloadNonce((n) => n + 1);
  };

  const handleSaveKey = async () => {
    if (!localEnvironmentId || keyBusy) return;
    const trimmed = keyInput.trim();
    if (!trimmed) {
      setKeyFeedback({ kind: "error", text: "请输入 Gemini API 密钥。" });
      return;
    }
    setKeyBusy(true);
    setKeyFeedback(null);
    try {
      const next = await saveGeminiApiKey(localEnvironmentId, trimmed);
      setStatus(next);
      setKeyInput("");
      setTestResult(null);
      setTestError(null);
      setKeyFeedback({ kind: "ok", text: "密钥已加密保存（仅本机 0600 权限）。" });
    } catch (error) {
      setKeyFeedback({
        kind: "error",
        text: error instanceof WorkbenchApiError ? error.message : "保存密钥失败，请重试。",
      });
    }
    setKeyBusy(false);
  };

  const handleClearKey = async () => {
    if (!localEnvironmentId || keyBusy) return;
    setKeyBusy(true);
    setKeyFeedback(null);
    try {
      const next = await clearGeminiApiKey(localEnvironmentId);
      setStatus(next);
      setTestResult(null);
      setTestError(null);
      setKeyFeedback({ kind: "ok", text: "已清除保存的 Gemini 密钥。" });
    } catch (error) {
      setKeyFeedback({
        kind: "error",
        text: error instanceof WorkbenchApiError ? error.message : "清除密钥失败，请重试。",
      });
    }
    setKeyBusy(false);
  };

  const handleSaveConfig = async () => {
    if (!localEnvironmentId || configBusy) return;
    const parsedTimeout = Number(timeoutInput.trim());
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1000 || parsedTimeout > 120000) {
      setConfigFeedback({ kind: "error", text: "超时时间需为 1000～120000 之间的整数（毫秒）。" });
      return;
    }
    setConfigBusy(true);
    setConfigFeedback(null);
    try {
      const next = await updateWorkbenchSettings(localEnvironmentId, {
        geminiModel: modelInput.trim(),
        geminiTimeoutMs: parsedTimeout,
        webPublicUrl: webUrlInput.trim() || null,
      });
      setSettings(next);
      setModelInput(next.geminiModel);
      setTimeoutInput(String(next.geminiTimeoutMs));
      setWebUrlInput(next.webPublicUrl ?? "");
      setStatus((prev) =>
        prev ? { ...prev, modelName: next.geminiModel, timeoutMs: next.geminiTimeoutMs } : prev,
      );
      setConfigFeedback({ kind: "ok", text: "配置已保存。" });
    } catch (error) {
      setConfigFeedback({
        kind: "error",
        text: error instanceof WorkbenchApiError ? error.message : "保存配置失败，请重试。",
      });
    }
    setConfigBusy(false);
  };

  const handleTestConnection = async () => {
    if (!localEnvironmentId || testing) return;
    stopPolling();
    setTesting(true);
    setTestResult(null);
    setTestError(null);

    try {
      const started = await startModelServiceTest(localEnvironmentId);
      if (started.state === "done" && started.result) {
        setTestResult(started.result);
        setTesting(false);
        return;
      }

      let attempts = 0;
      const poll = async () => {
        attempts += 1;
        try {
          const job = await fetchModelServiceTestStatus(localEnvironmentId);
          if (job.state === "done" && job.result) {
            setTestResult(job.result);
            setTesting(false);
            pollTimerRef.current = null;
            return;
          }
          if (attempts >= TEST_POLL_MAX_ATTEMPTS) {
            setTestError("测试连接轮询超时，请稍后重试。");
            setTesting(false);
            pollTimerRef.current = null;
            return;
          }
          pollTimerRef.current = window.setTimeout(() => void poll(), TEST_POLL_INTERVAL_MS);
        } catch (error) {
          setTestError(
            error instanceof WorkbenchApiError ? error.message : "获取测试状态失败，请重试。",
          );
          setTesting(false);
          pollTimerRef.current = null;
        }
      };

      pollTimerRef.current = window.setTimeout(() => void poll(), TEST_POLL_INTERVAL_MS);
    } catch (error) {
      setTestError(
        error instanceof WorkbenchApiError ? error.message : "启动连接测试失败，请重试。",
      );
      setTesting(false);
    }
  };

  const configDirty =
    settings !== null &&
    (modelInput.trim() !== settings.geminiModel ||
      timeoutInput.trim() !== String(settings.geminiTimeoutMs) ||
      (webUrlInput.trim() || null) !== settings.webPublicUrl);

  return (
    <SettingsPageContainer>
      <div className="mb-2 px-3 sm:px-4">
        <h2 className="text-lg font-semibold text-foreground">模型服务</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          供钉钉智能体打分（Gemini Decisions）与 Jarvis 两步条件解析共用的本机 Gemini 配置。
        </p>
      </div>
      {phase === "loading" ? (
        <SettingsSection title="连接状态">
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Spinner size="sm" />
            <span>正在读取本机工作台配置…</span>
          </div>
        </SettingsSection>
      ) : phase === "unavailable" ? (
        <SettingsSection title="本机工作台未就绪">
          <SettingsRow
            title="当前无法使用模型服务配置"
            description="请确认当前处于本机环境，且 workbench-sidecar 服务正在运行。"
            control={
              <Button type="button" size="sm" variant="outline" onClick={handleRetryLoad}>
                <RefreshCwIcon className="size-3.5" />
                <span>重试</span>
              </Button>
            }
          />
        </SettingsSection>
      ) : phase === "error" ? (
        <SettingsSection title="读取失败">
          <SettingsRow
            title="加载模型服务状态失败"
            description={loadError ?? "本机工作台服务返回异常。"}
            control={
              <Button type="button" size="sm" variant="outline" onClick={handleRetryLoad}>
                <RefreshCwIcon className="size-3.5" />
                <span>重试</span>
              </Button>
            }
          />
        </SettingsSection>
      ) : (
        <>
          <SettingsSection title="Gemini API 密钥">
            <SettingsRow
              title="当前状态"
              description={
                status?.gemini.configured
                  ? `已保存密钥：${status.gemini.masked ?? "••••"}（仅本机 0600 文件，不经 Magpie 网关）`
                  : "直连 Google Gemini，不经过 Magpie 网关。尚未配置密钥。"
              }
              control={
                status?.gemini.configured ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={keyBusy}
                    onClick={() => void handleClearKey()}
                  >
                    <Trash2Icon className="size-3.5" />
                    <span>清除密钥</span>
                  </Button>
                ) : null
              }
            />
            <SettingsRow
              title="设置新密钥"
              description="输入后点击保存，原有密钥将被原子替换。"
              control={
                <div className="flex w-full max-w-sm items-center gap-2">
                  <Input
                    type="password"
                    autoComplete="off"
                    placeholder="输入 Gemini API Key"
                    value={keyInput}
                    disabled={keyBusy}
                    onChange={(event) => setKeyInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void handleSaveKey();
                    }}
                  />
                  <Button
                    type="button"
                    size="sm"
                    disabled={keyBusy || keyInput.trim().length === 0}
                    onClick={() => void handleSaveKey()}
                  >
                    <KeyRoundIcon className="size-3.5" />
                    <span>{keyBusy ? "保存中…" : "保存密钥"}</span>
                  </Button>
                </div>
              }
            />
            {keyFeedback ? (
              <p
                role="status"
                className={
                  keyFeedback.kind === "ok"
                    ? "px-1 pt-1 text-xs text-success"
                    : "px-1 pt-1 text-xs text-destructive"
                }
              >
                {keyFeedback.text}
              </p>
            ) : null}
          </SettingsSection>

          <SettingsSection title="模型与地址配置">
            <SettingsRow
              title="Gemini 模型名"
              description="用于 Jarvis 两步条件解析（默认 gemini-3.5-flash-lite）。"
              control={
                <Input
                  className="w-full max-w-xs"
                  value={modelInput}
                  disabled={configBusy}
                  placeholder="gemini-3.5-flash-lite"
                  onChange={(event) => setModelInput(event.target.value)}
                />
              }
            />
            <SettingsRow
              title="请求超时（毫秒）"
              description="单次 Gemini 请求超时上限（1000～120000 毫秒，默认 20000）。"
              control={
                <Input
                  className="w-full max-w-36"
                  inputMode="numeric"
                  value={timeoutInput}
                  disabled={configBusy}
                  placeholder="20000"
                  onChange={(event) => setTimeoutInput(event.target.value)}
                />
              }
            />
            <SettingsRow
              title="T3 Web 公开地址"
              description="可选。配置后钉钉进度卡片将附带「在 Web 打开会话」直达按钮（例如 https://t3.example.com）。"
              control={
                <Input
                  className="w-full max-w-xs"
                  value={webUrlInput}
                  disabled={configBusy}
                  placeholder="https://your-t3-host.example"
                  onChange={(event) => setWebUrlInput(event.target.value)}
                />
              }
            />
            <SettingsRow
              title="保存配置"
              description="变更立即对后续钉钉与 Jarvis 请求生效。"
              control={
                <Button
                  type="button"
                  size="sm"
                  disabled={configBusy || !configDirty}
                  onClick={() => void handleSaveConfig()}
                >
                  {configBusy ? "保存中…" : "保存配置"}
                </Button>
              }
            />
            {configFeedback ? (
              <p
                role="status"
                className={
                  configFeedback.kind === "ok"
                    ? "px-1 pt-1 text-xs text-success"
                    : "px-1 pt-1 text-xs text-destructive"
                }
              >
                {configFeedback.text}
              </p>
            ) : null}
          </SettingsSection>

          <SettingsSection title="连接测试">
            <SettingsRow
              title="测试 Gemini 连通性"
              description={
                testing
                  ? "正在测试连接，请稍候…"
                  : testResult
                    ? testResult.ok
                      ? `连接正常（耗时 ${testResult.latencyMs} 毫秒）。`
                      : `测试失败：${
                          testResult.errorCode === "unauthorized"
                            ? "Gemini API 密钥无效或无权限，请检查密钥。"
                            : describeWorkbenchError(testResult.errorCode ?? "provider_failed")
                        }`
                    : testError
                      ? `测试失败：${testError}`
                      : "验证当前密钥与网络链路是否畅通。"
              }
              control={
                <div className="flex items-center gap-2">
                  {testResult?.ok ? (
                    <CheckCircle2Icon className="size-4 text-success" />
                  ) : testResult || testError ? (
                    <XCircleIcon className="size-4 text-destructive" />
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={testing || !status?.gemini.configured}
                    onClick={() => void handleTestConnection()}
                  >
                    {testing ? <Spinner size="xs" /> : <RefreshCwIcon className="size-3.5" />}
                    <span>
                      {testing ? "测试中…" : testResult || testError ? "重试" : "测试连接"}
                    </span>
                  </Button>
                </div>
              }
            />
          </SettingsSection>
        </>
      )}
    </SettingsPageContainer>
  );
}
