/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench settings UI */
import { useAtomValue } from "@effect/atom-react";
import { CheckCircle2Icon, RefreshCwIcon, Trash2Icon, XCircleIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../../components/settings/settingsLayout";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { Spinner } from "../../../components/ui/spinner";
import { localEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../../skill-search/api";
import {
  addModelServiceApiKey,
  deleteModelServiceApiKey,
  describeWorkbenchError,
  fetchModelServiceStatus,
  promoteModelServiceApiKey,
  resolveWorkbenchLocalEnvironment,
  testModelServiceApiKey,
  updateModelServiceConfig,
  WorkbenchApiError,
  type GeminiKeySummaryData,
  type GeminiKeyTestResponseData,
  type ModelServiceProvider,
  type ModelServiceStatusData,
} from "../api";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";

function shortTestError(errorCode: string | null, quotaScope?: "day" | "minute" | null): string {
  switch (errorCode) {
    case "unauthorized":
      return "密钥无效";
    case "quota_exhausted":
      return quotaScope === "day" ? "日配额已用尽" : "配额耗尽";
    case "rate_limited":
      return "限流";
    case "invalid_params":
      return "参数或模型无效";
    case "timeout":
      return "超时";
    default:
      return "失败";
  }
}

function formatRemainingDuration(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1_000));
  if (totalSeconds < 60) {
    return `约 ${String(totalSeconds)} 秒`;
  }
  const totalMinutes = Math.max(1, Math.round(remainingMs / 60_000));
  if (totalMinutes < 60) {
    return `约 ${String(totalMinutes)} 分钟`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0
    ? `约 ${String(hours)} 小时`
    : `约 ${String(hours)} 小时 ${String(minutes)} 分钟`;
}

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function formatResetClock(targetMs: number, nowMs: number): string {
  const target = new Date(targetMs);
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const hhmm = `${hh}:${mm}`;
  const dayDiff = Math.round((startOfLocalDay(targetMs) - startOfLocalDay(nowMs)) / 86_400_000);
  if (dayDiff === 0) return hhmm;
  if (dayDiff === 1) return `明日 ${hhmm}`;
  const month = String(target.getMonth() + 1).padStart(2, "0");
  const day = String(target.getDate()).padStart(2, "0");
  return `${month}-${day} ${hhmm}`;
}

function describeCooldownStatus(
  item: GeminiKeySummaryData,
  cooldownUntil: number,
  nowMs: number,
): string {
  const remaining = formatRemainingDuration(cooldownUntil - nowMs);
  const resetClock = formatResetClock(cooldownUntil, nowMs);
  const errorCode =
    item.lastErrorCode ?? (item.lastTest && !item.lastTest.ok ? item.lastTest.errorCode : null);
  const quotaScope =
    item.quotaScope ??
    (item.lastTest && !item.lastTest.ok ? (item.lastTest.quotaScope ?? null) : null);

  if (quotaScope === "day") {
    return `日配额已用尽 · ${remaining}后重置（${resetClock}）`;
  }
  if (errorCode === "quota_exhausted") {
    return `配额耗尽 · ${remaining}后恢复（${resetClock}）`;
  }
  if (errorCode === "rate_limited" || quotaScope === "minute") {
    return `限流 · ${remaining}后恢复（${resetClock}）`;
  }
  return `冷却中 · ${remaining}后恢复（${resetClock}）`;
}

function computeCooldownTickIntervalMs(
  keys: readonly GeminiKeySummaryData[],
  nowMs: number,
): number | null {
  let minRemainingMs = Number.POSITIVE_INFINITY;
  for (const item of keys) {
    if (item.cooldownUntil !== null && item.cooldownUntil > nowMs) {
      minRemainingMs = Math.min(minRemainingMs, item.cooldownUntil - nowMs);
    }
  }
  if (!Number.isFinite(minRemainingMs)) return null;
  return minRemainingMs <= 60_000 ? 1_000 : 15_000;
}

function readProviderKeys(
  status: ModelServiceStatusData | null,
  provider: ModelServiceProvider,
): readonly GeminiKeySummaryData[] {
  if (!status) return [];
  if (provider === "openai") {
    return status.openai?.keys ?? [];
  }
  return status.gemini?.keys ?? status.keys ?? [];
}

function testToken(provider: ModelServiceProvider, keyId: string): string {
  return `${provider}:${keyId}`;
}

interface KeyPoolRowsProps {
  readonly provider: ModelServiceProvider;
  readonly keys: readonly GeminiKeySummaryData[];
  readonly now: number;
  readonly testingTokens: ReadonlySet<string>;
  readonly mutatingToken: string | null;
  readonly adding: boolean;
  readonly onPromote: (provider: ModelServiceProvider, keyId: string) => void;
  readonly onTest: (provider: ModelServiceProvider, keyId: string) => void;
  readonly onDelete: (provider: ModelServiceProvider, keyId: string) => void;
}

function KeyPoolRows({
  provider,
  keys,
  now,
  testingTokens,
  mutatingToken,
  adding,
  onPromote,
  onTest,
  onDelete,
}: KeyPoolRowsProps) {
  if (keys.length === 0) {
    return <div className="px-3 py-3 text-sm text-muted-foreground sm:px-4">暂无密钥</div>;
  }

  const anyMutating = mutatingToken !== null || adding;

  return (
    <>
      {keys.map((item) => {
        const token = testToken(provider, item.id);
        const isTesting = testingTokens.has(token);
        const isCooling = item.cooldownUntil !== null && item.cooldownUntil > now;
        const effectiveErrorCode =
          item.lastErrorCode ??
          (item.lastTest && !item.lastTest.ok ? item.lastTest.errorCode : null);
        const isExpiredCooldownTest =
          item.cooldownUntil !== null &&
          item.cooldownUntil <= now &&
          item.lastTest !== null &&
          !item.lastTest.ok &&
          (item.lastTest.errorCode === "rate_limited" ||
            item.lastTest.errorCode === "quota_exhausted");

        return (
          <div
            key={item.id}
            data-key-id={item.id}
            data-key-provider={provider}
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              {keys.length > 1 && item.isPrimary ? (
                <Badge size="sm" variant="secondary">
                  主
                </Badge>
              ) : null}
              {item.label ? (
                <span className="truncate text-sm font-medium text-foreground">{item.label}</span>
              ) : null}
              <span className="font-mono text-xs text-muted-foreground">{item.masked}</span>
              {isTesting ? (
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <Spinner size="xs" />
                  <span>测试中</span>
                </span>
              ) : isCooling && effectiveErrorCode !== "unauthorized" ? (
                <span className="text-xs text-warning">
                  {describeCooldownStatus(item, item.cooldownUntil!, now)}
                </span>
              ) : item.lastTest && !item.lastTest.ok && !isExpiredCooldownTest ? (
                <span className="inline-flex items-center gap-1 text-xs text-destructive">
                  <XCircleIcon className="size-3.5" />
                  <span>{shortTestError(item.lastTest.errorCode, item.lastTest.quotaScope)}</span>
                </span>
              ) : effectiveErrorCode === "unauthorized" ? (
                <span className="inline-flex items-center gap-1 text-xs text-destructive">
                  <XCircleIcon className="size-3.5" />
                  <span>密钥无效</span>
                </span>
              ) : item.lastTest?.ok ? (
                <span className="inline-flex items-center gap-1 text-xs text-success">
                  <CheckCircle2Icon className="size-3.5" />
                  <span>{item.lastTest.latencyMs}ms</span>
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!item.isPrimary ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={anyMutating || isTesting}
                  onClick={() => onPromote(provider, item.id)}
                >
                  设为主用
                </Button>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={anyMutating || isTesting}
                onClick={() => onTest(provider, item.id)}
              >
                测试
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="删除密钥"
                disabled={anyMutating || isTesting}
                onClick={() => onDelete(provider, item.id)}
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
          </div>
        );
      })}
    </>
  );
}

export function ModelServiceSettingsPanel() {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const [phase, setPhase] = useState<"loading" | "unavailable" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [status, setStatus] = useState<ModelServiceStatusData | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [switchingProvider, setSwitchingProvider] = useState(false);
  const [providerError, setProviderError] = useState<string | null>(null);

  const [geminiLabelInput, setGeminiLabelInput] = useState("");
  const [geminiKeyInput, setGeminiKeyInput] = useState("");
  const [geminiAdding, setGeminiAdding] = useState(false);
  const [geminiActionError, setGeminiActionError] = useState<string | null>(null);

  const [openaiBaseUrlInput, setOpenaiBaseUrlInput] = useState(DEFAULT_OPENAI_BASE_URL);
  const [openaiModelInput, setOpenaiModelInput] = useState(DEFAULT_OPENAI_MODEL);
  const [savingOpenAIConfig, setSavingOpenAIConfig] = useState(false);
  const [openaiConfigSaved, setOpenaiConfigSaved] = useState(false);
  const [openaiConfigError, setOpenaiConfigError] = useState<string | null>(null);

  const [openaiLabelInput, setOpenaiLabelInput] = useState("");
  const [openaiKeyInput, setOpenaiKeyInput] = useState("");
  const [openaiAdding, setOpenaiAdding] = useState(false);
  const [openaiActionError, setOpenaiActionError] = useState<string | null>(null);

  const [mutatingToken, setMutatingToken] = useState<string | null>(null);
  const [testingTokens, setTestingTokens] = useState<ReadonlySet<string>>(() => new Set());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local sidecar model-service status on mount or retry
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
        const nextStatus = await fetchModelServiceStatus(verifiedEnv, controller.signal);
        if (!active || controller.signal.aborted) return;
        setStatus(nextStatus);
        setOpenaiBaseUrlInput(nextStatus.openai?.baseUrl ?? DEFAULT_OPENAI_BASE_URL);
        setOpenaiModelInput(nextStatus.openai?.modelName ?? DEFAULT_OPENAI_MODEL);
        setOpenaiConfigSaved(false);
        setNow(Date.now());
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
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reloadNonce intentionally re-triggers the external fetch on retry
  }, [localEnvironmentId, reloadNonce]);

  const handleRetryLoad = () => {
    resetWorkbenchHealthCache();
    setReloadNonce((n) => n + 1);
  };

  const applyTestResponse = (
    provider: ModelServiceProvider,
    response: GeminiKeyTestResponseData,
  ) => {
    setNow(Date.now());
    setStatus((prev) => {
      if (!prev) return response.status;
      if (provider === "openai") {
        const responseKeys = response.status.openai?.keys;
        const updated = responseKeys?.find((entry) => entry.id === response.keyId);
        if (!updated || !prev.openai) return response.status;
        return {
          ...prev,
          openai: {
            ...prev.openai,
            keys: prev.openai.keys.map((entry) => (entry.id === response.keyId ? updated : entry)),
          },
        };
      }
      const responseKeys = response.status.gemini?.keys ?? response.status.keys;
      const updated = responseKeys.find((entry) => entry.id === response.keyId);
      if (!updated) return response.status;
      const nextGeminiKeys = (prev.gemini?.keys ?? prev.keys).map((entry) =>
        entry.id === response.keyId ? updated : entry,
      );
      return {
        ...prev,
        gemini: {
          ...prev.gemini,
          keys: nextGeminiKeys,
        },
        keys: nextGeminiKeys,
      };
    });
  };

  const handleSwitchProvider = async (nextProvider: ModelServiceProvider) => {
    if (!localEnvironmentId || switchingProvider || status?.provider === nextProvider) return;
    setSwitchingProvider(true);
    setProviderError(null);
    try {
      const next = await updateModelServiceConfig(localEnvironmentId, { provider: nextProvider });
      setStatus(next);
      setNow(Date.now());
    } catch (error) {
      setProviderError(error instanceof WorkbenchApiError ? error.message : "切换失败");
    }
    setSwitchingProvider(false);
  };

  const handleSaveOpenAIConfig = async () => {
    if (!localEnvironmentId || savingOpenAIConfig) return;
    setSavingOpenAIConfig(true);
    setOpenaiConfigError(null);
    setOpenaiConfigSaved(false);
    try {
      const next = await updateModelServiceConfig(localEnvironmentId, {
        openaiBaseUrl: openaiBaseUrlInput.trim(),
        openaiModel: openaiModelInput.trim(),
      });
      setStatus(next);
      setOpenaiBaseUrlInput(next.openai?.baseUrl ?? DEFAULT_OPENAI_BASE_URL);
      setOpenaiModelInput(next.openai?.modelName ?? DEFAULT_OPENAI_MODEL);
      setOpenaiConfigSaved(true);
      setNow(Date.now());
    } catch (error) {
      setOpenaiConfigError(error instanceof WorkbenchApiError ? error.message : "保存失败");
    }
    setSavingOpenAIConfig(false);
  };

  const setProviderActionError = (provider: ModelServiceProvider, message: string | null) => {
    if (provider === "openai") {
      setOpenaiActionError(message);
    } else {
      setGeminiActionError(message);
    }
  };

  const handleAddKey = async (provider: ModelServiceProvider) => {
    if (!localEnvironmentId) return;
    const isOpenAI = provider === "openai";
    if (isOpenAI ? openaiAdding : geminiAdding) return;
    const trimmedKey = (isOpenAI ? openaiKeyInput : geminiKeyInput).trim();
    const trimmedLabel = (isOpenAI ? openaiLabelInput : geminiLabelInput).trim();
    if (!trimmedKey) {
      setProviderActionError(
        provider,
        isOpenAI ? "请输入 OpenAI API 密钥" : "请输入 Gemini API 密钥",
      );
      return;
    }
    if (isOpenAI) setOpenaiAdding(true);
    else setGeminiAdding(true);
    setProviderActionError(provider, null);
    try {
      const next = await addModelServiceApiKey(
        localEnvironmentId,
        provider,
        trimmedKey,
        trimmedLabel,
      );
      setStatus(next);
      setNow(Date.now());
      if (isOpenAI) {
        setOpenaiKeyInput("");
        setOpenaiLabelInput("");
      } else {
        setGeminiKeyInput("");
        setGeminiLabelInput("");
      }
    } catch (error) {
      setProviderActionError(
        provider,
        error instanceof WorkbenchApiError ? error.message : "添加失败",
      );
    }
    if (isOpenAI) setOpenaiAdding(false);
    else setGeminiAdding(false);
  };

  const handleDeleteKey = async (provider: ModelServiceProvider, keyId: string) => {
    if (!localEnvironmentId || mutatingToken !== null) return;
    const token = testToken(provider, keyId);
    setMutatingToken(token);
    setProviderActionError(provider, null);
    try {
      const next = await deleteModelServiceApiKey(localEnvironmentId, provider, keyId);
      setStatus(next);
      setNow(Date.now());
    } catch (error) {
      setProviderActionError(
        provider,
        error instanceof WorkbenchApiError ? error.message : "删除失败",
      );
    }
    setMutatingToken(null);
  };

  const handlePromoteKey = async (provider: ModelServiceProvider, keyId: string) => {
    if (!localEnvironmentId || mutatingToken !== null) return;
    const token = testToken(provider, keyId);
    setMutatingToken(token);
    setProviderActionError(provider, null);
    try {
      const next = await promoteModelServiceApiKey(localEnvironmentId, provider, keyId);
      setStatus(next);
      setNow(Date.now());
    } catch (error) {
      setProviderActionError(
        provider,
        error instanceof WorkbenchApiError ? error.message : "设为主用失败",
      );
    }
    setMutatingToken(null);
  };

  const runSingleTest = async (provider: ModelServiceProvider, keyId: string) => {
    if (!localEnvironmentId) return;
    const token = testToken(provider, keyId);
    setTestingTokens((prev) => {
      const next = new Set(prev);
      next.add(token);
      return next;
    });
    setProviderActionError(provider, null);
    try {
      const response = await testModelServiceApiKey(localEnvironmentId, provider, keyId);
      applyTestResponse(provider, response);
    } catch (error) {
      setProviderActionError(
        provider,
        error instanceof WorkbenchApiError ? error.message : "测试失败",
      );
    }
    setTestingTokens((prev) => {
      const next = new Set(prev);
      next.delete(token);
      return next;
    });
  };

  const handleTestAll = async (provider: ModelServiceProvider) => {
    const targetKeys = readProviderKeys(status, provider);
    const hasProviderTesting = [...testingTokens].some((entry) => entry.startsWith(`${provider}:`));
    if (!localEnvironmentId || targetKeys.length === 0 || hasProviderTesting) return;
    const ids = targetKeys.map((entry) => entry.id);
    await Promise.all(ids.map((id) => runSingleTest(provider, id)));
  };

  const activeProvider: ModelServiceProvider = status?.provider ?? "gemini";
  const geminiKeys = readProviderKeys(status, "gemini");
  const openaiKeys = readProviderKeys(status, "openai");
  const allKeys = [...geminiKeys, ...openaiKeys];
  const cooldownTickIntervalMs = computeCooldownTickIntervalMs(allKeys, now);

  const geminiTesting = [...testingTokens].some((entry) => entry.startsWith("gemini:"));
  const openaiTesting = [...testingTokens].some((entry) => entry.startsWith("openai:"));
  const geminiMutating = mutatingToken !== null || geminiAdding;
  const openaiMutating = mutatingToken !== null || openaiAdding;

  const savedOpenAIBaseUrl = status?.openai?.baseUrl ?? DEFAULT_OPENAI_BASE_URL;
  const savedOpenAIModel = status?.openai?.modelName ?? DEFAULT_OPENAI_MODEL;
  const openaiConfigDirty =
    openaiBaseUrlInput.trim() !== savedOpenAIBaseUrl ||
    openaiModelInput.trim() !== savedOpenAIModel;

  const activeProviderHasKeys =
    activeProvider === "openai" ? openaiKeys.length > 0 : geminiKeys.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks display clock while any API key cooldown is active so reset countdowns update and clear automatically
  useEffect(() => {
    if (cooldownTickIntervalMs === null) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, cooldownTickIntervalMs);
    return () => window.clearInterval(timer);
  }, [cooldownTickIntervalMs]);

  return (
    <SettingsPageContainer>
      {phase === "loading" ? (
        <SettingsSection title="Gemini API 密钥">
          <div className="flex items-center gap-2 px-3 py-4 text-sm text-muted-foreground sm:px-4">
            <Spinner size="sm" />
            <span>加载中…</span>
          </div>
        </SettingsSection>
      ) : phase === "unavailable" ? (
        <SettingsSection title="Gemini API 密钥">
          <SettingsRow
            title="本机工作台未就绪"
            control={
              <Button type="button" size="sm" variant="outline" onClick={handleRetryLoad}>
                <RefreshCwIcon className="size-3.5" />
                <span>重试</span>
              </Button>
            }
          />
        </SettingsSection>
      ) : phase === "error" ? (
        <SettingsSection title="Gemini API 密钥">
          <SettingsRow
            title={loadError ?? "加载失败"}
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
          <SettingsSection title="默认提供方">
            <SettingsRow
              title="当前使用"
              description={
                activeProviderHasKeys
                  ? `${activeProvider === "openai" ? "OpenAI" : "Gemini"} · ${status?.modelName ?? ""}`
                  : "当前所选提供方尚未配置密钥"
              }
              control={
                <div
                  role="group"
                  aria-label="切换默认模型提供方"
                  className="inline-flex items-center gap-1"
                >
                  <Button
                    type="button"
                    size="xs"
                    variant={activeProvider === "gemini" ? "default" : "outline"}
                    aria-pressed={activeProvider === "gemini"}
                    disabled={switchingProvider}
                    onClick={() => void handleSwitchProvider("gemini")}
                  >
                    Gemini
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={activeProvider === "openai" ? "default" : "outline"}
                    aria-pressed={activeProvider === "openai"}
                    disabled={switchingProvider}
                    onClick={() => void handleSwitchProvider("openai")}
                  >
                    OpenAI
                  </Button>
                </div>
              }
            />
            {providerError ? (
              <div className="px-3 py-2 sm:px-4">
                <p role="alert" className="text-xs text-destructive">
                  {providerError}
                </p>
              </div>
            ) : null}
          </SettingsSection>

          <SettingsSection
            title="Gemini API 密钥"
            headerAction={
              <div className="flex items-center gap-2">
                {activeProvider === "gemini" ? (
                  <Badge size="sm" variant="secondary">
                    使用中
                  </Badge>
                ) : null}
                {geminiKeys.length > 1 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={geminiTesting || geminiMutating}
                    onClick={() => void handleTestAll("gemini")}
                  >
                    {geminiTesting ? <Spinner size="xs" /> : null}
                    <span>全部测试</span>
                  </Button>
                ) : null}
              </div>
            }
          >
            <KeyPoolRows
              provider="gemini"
              keys={geminiKeys}
              now={now}
              testingTokens={testingTokens}
              mutatingToken={mutatingToken}
              adding={geminiAdding}
              onPromote={(provider, id) => void handlePromoteKey(provider, id)}
              onTest={(provider, id) => void runSingleTest(provider, id)}
              onDelete={(provider, id) => void handleDeleteKey(provider, id)}
            />

            <div className="px-3 py-3 sm:px-4">
              <div className="flex items-center gap-2">
                <Input
                  className="w-28 sm:w-32"
                  autoComplete="off"
                  maxLength={32}
                  placeholder="备注（可选）"
                  value={geminiLabelInput}
                  disabled={geminiAdding}
                  onChange={(event) => setGeminiLabelInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleAddKey("gemini");
                  }}
                />
                <Input
                  className="flex-1"
                  type="password"
                  autoComplete="off"
                  placeholder="输入 Gemini API Key"
                  value={geminiKeyInput}
                  disabled={geminiAdding}
                  onChange={(event) => setGeminiKeyInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleAddKey("gemini");
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={geminiAdding || geminiKeyInput.trim().length === 0}
                  onClick={() => void handleAddKey("gemini")}
                >
                  {geminiAdding ? "添加中…" : "添加"}
                </Button>
              </div>
              {geminiActionError ? (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {geminiActionError}
                </p>
              ) : null}
            </div>
          </SettingsSection>

          <SettingsSection
            title="OpenAI API 密钥"
            headerAction={
              <div className="flex items-center gap-2">
                {activeProvider === "openai" ? (
                  <Badge size="sm" variant="secondary">
                    使用中
                  </Badge>
                ) : null}
                {openaiKeys.length > 1 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={openaiTesting || openaiMutating}
                    onClick={() => void handleTestAll("openai")}
                  >
                    {openaiTesting ? <Spinner size="xs" /> : null}
                    <span>全部测试</span>
                  </Button>
                ) : null}
              </div>
            }
          >
            <div className="space-y-2.5 px-3 py-3 sm:px-4">
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_13rem_auto] sm:items-end">
                <div className="min-w-0 space-y-1">
                  <label
                    htmlFor="openai-base-url"
                    className="block text-xs font-medium text-muted-foreground"
                  >
                    接口地址（Base URL）
                  </label>
                  <Input
                    id="openai-base-url"
                    autoComplete="off"
                    placeholder={DEFAULT_OPENAI_BASE_URL}
                    value={openaiBaseUrlInput}
                    disabled={savingOpenAIConfig}
                    onChange={(event) => {
                      setOpenaiBaseUrlInput(event.target.value);
                      setOpenaiConfigSaved(false);
                      setOpenaiConfigError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && openaiConfigDirty) {
                        void handleSaveOpenAIConfig();
                      }
                    }}
                  />
                </div>
                <div className="min-w-0 space-y-1">
                  <label
                    htmlFor="openai-model-name"
                    className="block text-xs font-medium text-muted-foreground"
                  >
                    模型名称
                  </label>
                  <Input
                    id="openai-model-name"
                    autoComplete="off"
                    placeholder={DEFAULT_OPENAI_MODEL}
                    value={openaiModelInput}
                    disabled={savingOpenAIConfig}
                    onChange={(event) => {
                      setOpenaiModelInput(event.target.value);
                      setOpenaiConfigSaved(false);
                      setOpenaiConfigError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && openaiConfigDirty) {
                        void handleSaveOpenAIConfig();
                      }
                    }}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={savingOpenAIConfig || !openaiConfigDirty}
                  onClick={() => void handleSaveOpenAIConfig()}
                >
                  {savingOpenAIConfig ? "保存中…" : "保存"}
                </Button>
              </div>
              {openaiConfigError ? (
                <p role="alert" className="text-xs text-destructive">
                  {openaiConfigError}
                </p>
              ) : openaiConfigSaved ? (
                <p className="inline-flex items-center gap-1 text-xs text-success">
                  <CheckCircle2Icon className="size-3.5" />
                  <span>已保存接口地址与模型</span>
                </p>
              ) : null}
            </div>

            <KeyPoolRows
              provider="openai"
              keys={openaiKeys}
              now={now}
              testingTokens={testingTokens}
              mutatingToken={mutatingToken}
              adding={openaiAdding}
              onPromote={(provider, id) => void handlePromoteKey(provider, id)}
              onTest={(provider, id) => void runSingleTest(provider, id)}
              onDelete={(provider, id) => void handleDeleteKey(provider, id)}
            />

            <div className="px-3 py-3 sm:px-4">
              <div className="flex items-center gap-2">
                <Input
                  className="w-28 sm:w-32"
                  autoComplete="off"
                  maxLength={32}
                  placeholder="备注（可选）"
                  value={openaiLabelInput}
                  disabled={openaiAdding}
                  onChange={(event) => setOpenaiLabelInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleAddKey("openai");
                  }}
                />
                <Input
                  className="flex-1"
                  type="password"
                  autoComplete="off"
                  placeholder="输入 OpenAI API Key"
                  value={openaiKeyInput}
                  disabled={openaiAdding}
                  onChange={(event) => setOpenaiKeyInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleAddKey("openai");
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={openaiAdding || openaiKeyInput.trim().length === 0}
                  onClick={() => void handleAddKey("openai")}
                >
                  {openaiAdding ? "添加中…" : "添加"}
                </Button>
              </div>
              {openaiActionError ? (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {openaiActionError}
                </p>
              ) : null}
            </div>
          </SettingsSection>
        </>
      )}
    </SettingsPageContainer>
  );
}
