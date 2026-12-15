import { useEffect, useState } from "react";

import { translateToolDescriptions } from "./toolsApi";

export interface TranslatableDescriptionItem {
  readonly id: string;
  readonly text: string;
}

const sessionTranslationCache = new Map<string, string>();

function normalizeText(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

function isLikelyChineseDescription(text: string): boolean {
  const cleaned = text
    .replace(/`[^`]+`/gu, " ")
    .replace(/https?:\/\/\S+/gu, " ")
    .trim();
  if (!cleaned) return true;
  const cjk = cleaned.match(/[\u4e00-\u9fff]/gu);
  const cjkCount = cjk ? cjk.length : 0;
  const latinWords = cleaned.match(/[A-Za-z]{3,}/gu);
  const latinWordCount = latinWords ? latinWords.length : 0;
  if (latinWordCount === 0) return true;
  return cjkCount >= 4 && cjkCount >= latinWordCount * 2;
}

export function useToolDescriptionTranslations(input: {
  readonly environmentId: string;
  readonly enabled: boolean;
  readonly items: ReadonlyArray<TranslatableDescriptionItem>;
  readonly defaultShowTranslated?: boolean;
}) {
  const { environmentId, enabled, items, defaultShowTranslated = true } = input;
  const [showTranslated, setShowTranslated] = useState(defaultShowTranslated);
  const [settledKey, setSettledKey] = useState("");
  const [translatedByText, setTranslatedByText] = useState<Readonly<Record<string, string>>>(() =>
    Object.fromEntries(sessionTranslationCache),
  );

  const translatableItems: TranslatableDescriptionItem[] = [];
  const uncachedItems: TranslatableDescriptionItem[] = [];
  const translatedById: Record<string, string> = {};

  for (const item of items) {
    const normalized = normalizeText(item.text);
    if (!normalized) continue;
    if (isLikelyChineseDescription(normalized)) continue;
    translatableItems.push({ id: item.id, text: normalized });
    const cached = translatedByText[normalized] ?? sessionTranslationCache.get(normalized);
    if (cached !== undefined) {
      translatedById[item.id] = cached;
    } else {
      uncachedItems.push({ id: item.id, text: normalized });
    }
  }

  const uncachedPayload =
    enabled && showTranslated && uncachedItems.length > 0 ? JSON.stringify(uncachedItems) : "";
  const requestKey = uncachedPayload ? `${environmentId}\0${uncachedPayload}` : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- batch-translates uncached English tool descriptions via Sidecar with disk cache
  useEffect(() => {
    if (!uncachedPayload || !requestKey) return;
    let snapshot: TranslatableDescriptionItem[];
    try {
      snapshot = JSON.parse(uncachedPayload) as TranslatableDescriptionItem[];
    } catch {
      return;
    }
    if (snapshot.length === 0) return;

    const controller = new AbortController();
    const textById = new Map(snapshot.map((item) => [item.id, item.text]));

    void translateToolDescriptions({
      environmentId,
      items: snapshot,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        const map = res?.translations;
        if (map && typeof map === "object") {
          const added: Record<string, string> = {};
          let hasNew = false;
          for (const [id, translated] of Object.entries(map)) {
            const sourceText = textById.get(id);
            if (sourceText && typeof translated === "string" && translated.trim()) {
              const trimmed = translated.trim();
              sessionTranslationCache.set(sourceText, trimmed);
              added[sourceText] = trimmed;
              hasNew = true;
            }
          }
          if (hasNew) {
            setTranslatedByText((prev) => ({ ...prev, ...added }));
          }
        }
      })
      .catch(() => {
        // Degrade silently to original English descriptions.
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setSettledKey(requestKey);
        }
      });

    return () => {
      controller.abort();
    };
  }, [environmentId, uncachedPayload, requestKey]);

  const translating = requestKey.length > 0 && settledKey !== requestKey;

  const resolveText = (id: string, original: string): string => {
    if (!showTranslated || !enabled) return original;
    return translatedById[id] ?? original;
  };

  return {
    showTranslated,
    setShowTranslated,
    translating,
    hasTranslatableItems: translatableItems.length > 0,
    resolveText,
  };
}
