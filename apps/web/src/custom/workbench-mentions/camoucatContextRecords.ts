import type { ComposerContextRecord, UnknownContextRecord } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import type { WorkbenchMentionChip } from "./workbenchMentionStore";

const WORKBENCH_CAMOUCAT_CONTEXT_KIND = "workbench-camoucat";
const CAMOUCAT_PROFILE_ROOT = "/home/ubuntu/.local/share/t3-camoucat/profiles";
const CAMOUCAT_CONTEXT = [
  "使用 Camoucat 浏览器完成当前任务。",
  `登录态固定保存在 ${CAMOUCAT_PROFILE_ROOT}，按站点建子目录复用。`,
].join("\n");

export interface CamoucatContextPayload {
  readonly v: 1;
  readonly title: string;
  readonly content: string;
}

export function buildCamoucatContextRecords(input: {
  readonly requestId: string;
  readonly chips: readonly WorkbenchMentionChip[];
}): readonly UnknownContextRecord[] {
  return input.chips.map((chip, index) => {
    const title = chip.label.trim() || "Camoucat 浏览器";
    const label = sanitizeComposerContextLabel(title, WORKBENCH_CAMOUCAT_CONTEXT_KIND);
    const payload: CamoucatContextPayload = {
      v: 1,
      title,
      content: CAMOUCAT_CONTEXT,
    };
    return {
      version: 1,
      kind: WORKBENCH_CAMOUCAT_CONTEXT_KIND,
      contextId: toKindScopedComposerContextId(
        WORKBENCH_CAMOUCAT_CONTEXT_KIND,
        `${input.requestId}-camoucat-${String(index + 1)}`,
      ),
      label,
      payload,
    };
  });
}

export function parseCamoucatContextRecord(
  record: ComposerContextRecord | undefined,
): { readonly label: string; readonly payload: CamoucatContextPayload } | null {
  if (!record || record.kind !== WORKBENCH_CAMOUCAT_CONTEXT_KIND || !("payload" in record)) {
    return null;
  }
  const raw = record.payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.content !== "string" || obj.content.trim().length === 0) {
    return null;
  }
  const title =
    typeof obj.title === "string" && obj.title.trim().length > 0 ? obj.title.trim() : record.label;
  return {
    label: record.label,
    payload: {
      v: 1,
      title,
      content: obj.content,
    },
  };
}
