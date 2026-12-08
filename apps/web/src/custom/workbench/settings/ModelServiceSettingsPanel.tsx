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
  addGeminiApiKey,
  deleteGeminiApiKey,
  describeWorkbenchError,
  fetchModelServiceStatus,
  promoteGeminiApiKey,
  resolveWorkbenchLocalEnvironment,
  testGeminiApiKey,
  WorkbenchApiError,
  type GeminiKeySummaryData,
  type GeminiKeyTestResponseData,
  type ModelServiceStatusData,
} from "../api";

function shortTestError(errorCode: string | null, quotaScope?: "day" | "minute" | null): string {
  switch (errorCode) {
    case "unauthorized":
      return "密钥无效";
    case "quota_exhausted":
      return quotaScope === "day" ? "日配额已用尽" : "配额耗尽";
    case "rate_limited":
      return "限流";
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

export function ModelServiceSettingsPanel() {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const [phase, setPhase] = useState<"loading" | "unavailable" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [status, setStatus] = useState<ModelServiceStatusData | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [labelInput, setLabelInput] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<string | null>(null);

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

  const applyTestResponse = (response: GeminiKeyTestResponseData) => {
    setNow(Date.now());
    setStatus((prev) => {
      if (!prev) return response.status;
      const updated = response.status.keys.find((entry) => entry.id === response.keyId);
      if (!updated) return response.status;
      return {
        ...prev,
        keys: prev.keys.map((entry) => (entry.id === response.keyId ? updated : entry)),
      };
    });
  };

  const handleAddKey = async () => {
    if (!localEnvironmentId || adding) return;
    const trimmedKey = keyInput.trim();
    if (!trimmedKey) {
      setActionError("请输入 Gemini API 密钥");
      return;
    }
    setAdding(true);
    setActionError(null);
    try {
      const next = await addGeminiApiKey(localEnvironmentId, trimmedKey, labelInput.trim());
      setStatus(next);
      setNow(Date.now());
      setKeyInput("");
      setLabelInput("");
    } catch (error) {
      setActionError(error instanceof WorkbenchApiError ? error.message : "添加失败");
    }
    setAdding(false);
  };

  const handleDeleteKey = async (keyId: string) => {
    if (!localEnvironmentId || mutatingId !== null) return;
    setMutatingId(keyId);
    setActionError(null);
    try {
      const next = await deleteGeminiApiKey(localEnvironmentId, keyId);
      setStatus(next);
      setNow(Date.now());
    } catch (error) {
      setActionError(error instanceof WorkbenchApiError ? error.message : "删除失败");
    }
    setMutatingId(null);
  };

  const handlePromoteKey = async (keyId: string) => {
    if (!localEnvironmentId || mutatingId !== null) return;
    setMutatingId(keyId);
    setActionError(null);
    try {
      const next = await promoteGeminiApiKey(localEnvironmentId, keyId);
      setStatus(next);
      setNow(Date.now());
    } catch (error) {
      setActionError(error instanceof WorkbenchApiError ? error.message : "设为主用失败");
    }
    setMutatingId(null);
  };

  const runSingleTest = async (keyId: string) => {
    if (!localEnvironmentId) return;
    setTestingIds((prev) => {
      const next = new Set(prev);
      next.add(keyId);
      return next;
    });
    setActionError(null);
    try {
      const response = await testGeminiApiKey(localEnvironmentId, keyId);
      applyTestResponse(response);
    } catch (error) {
      setActionError(error instanceof WorkbenchApiError ? error.message : "测试失败");
    }
    setTestingIds((prev) => {
      const next = new Set(prev);
      next.delete(keyId);
      return next;
    });
  };

  const handleTestAll = async () => {
    if (!localEnvironmentId || !status || status.keys.length === 0 || testingIds.size > 0) return;
    const ids = status.keys.map((entry) => entry.id);
    await Promise.all(ids.map((id) => runSingleTest(id)));
  };

  const keys: readonly GeminiKeySummaryData[] = status?.keys ?? [];
  const cooldownTickIntervalMs = computeCooldownTickIntervalMs(keys, now);
  const anyTesting = testingIds.size > 0;
  const anyMutating = mutatingId !== null || adding;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks display clock while any Gemini key cooldown is active so reset countdowns update and clear automatically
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
        <SettingsSection
          title="Gemini API 密钥"
          headerAction={
            keys.length > 1 ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={anyTesting || anyMutating}
                onClick={() => void handleTestAll()}
              >
                {anyTesting ? <Spinner size="xs" /> : null}
                <span>全部测试</span>
              </Button>
            ) : null
          }
        >
          {keys.length === 0 ? (
            <div className="px-3 py-3 text-sm text-muted-foreground sm:px-4">暂无密钥</div>
          ) : (
            keys.map((item) => {
              const isTesting = testingIds.has(item.id);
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
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    {keys.length > 1 && item.isPrimary ? (
                      <Badge size="sm" variant="secondary">
                        主
                      </Badge>
                    ) : null}
                    {item.label ? (
                      <span className="truncate text-sm font-medium text-foreground">
                        {item.label}
                      </span>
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
                        <span>
                          {shortTestError(item.lastTest.errorCode, item.lastTest.quotaScope)}
                        </span>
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
                        onClick={() => void handlePromoteKey(item.id)}
                      >
                        设为主用
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={anyMutating || isTesting}
                      onClick={() => void runSingleTest(item.id)}
                    >
                      测试
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      aria-label="删除密钥"
                      disabled={anyMutating || isTesting}
                      onClick={() => void handleDeleteKey(item.id)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })
          )}

          <div className="px-3 py-3 sm:px-4">
            <div className="flex items-center gap-2">
              <Input
                className="w-28 sm:w-32"
                autoComplete="off"
                maxLength={32}
                placeholder="备注（可选）"
                value={labelInput}
                disabled={adding}
                onChange={(event) => setLabelInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleAddKey();
                }}
              />
              <Input
                className="flex-1"
                type="password"
                autoComplete="off"
                placeholder="输入 Gemini API Key"
                value={keyInput}
                disabled={adding}
                onChange={(event) => setKeyInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleAddKey();
                }}
              />
              <Button
                type="button"
                size="sm"
                disabled={adding || keyInput.trim().length === 0}
                onClick={() => void handleAddKey()}
              >
                {adding ? "添加中…" : "添加"}
              </Button>
            </div>
            {actionError ? (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {actionError}
              </p>
            ) : null}
          </div>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}
