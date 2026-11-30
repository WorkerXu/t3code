import type { DingTalkProgressStep } from "./types.ts";

const SURFACE = "codexhost-dingtalk-dispatch";
const CATALOG = "https://dingtalk.com/card/a2ui/catalogs/public/catalog.json";
const encode = (messages: unknown[]): string =>
  JSON.stringify(messages.map((message) => JSON.stringify(message)));

export type DingTalkCardPhase = "running" | "completed" | "failed" | "cancelled";
export type DingTalkCardStepStatus = DingTalkProgressStep["status"] | "stopped";

export interface DingTalkCardStep {
  id: string;
  kind: DingTalkProgressStep["kind"];
  title: string;
  detail: string;
  status: DingTalkCardStepStatus;
}

export interface DingTalkCardState {
  phase: DingTalkCardPhase;
  steps: readonly DingTalkCardStep[];
  status: string;
  answer: string;
  mentions: string | null;
  agentName?: string;
  senderName?: string;
  sourceSummary?: string;
  projectName?: string;
  startedAt?: number;
  finishedAt?: number;
  threadUrl?: string | null;
}

const STEP_ACTION: Record<DingTalkProgressStep["kind"], string> = {
  context: "读取上下文",
  command: "执行命令",
  tool: "调用工具",
  file: "修改文件",
  search: "搜索资料",
  answer: "撰写回答",
};

export function dingtalkStepStatus(kind: DingTalkProgressStep["kind"]): string {
  return `正在${STEP_ACTION[kind]}…`;
}

const stepId = (index: number): string => `step_${index + 1}`;
const stepDetailId = (index: number): string => `step_${index + 1}_detail`;

function formatDurationLabel(seconds: number): string {
  if (seconds < 3_600) return `${seconds} 秒`;
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
}

function panelTitle(state: DingTalkCardState, duration: number): string {
  if (state.phase === "running") return `[AIGenerating]${state.status}`;
  if (state.phase === "completed") {
    return duration > 0
      ? `处理过程 · 用时 ${formatDurationLabel(duration)}`
      : `处理过程 · ${state.steps.length} 步`;
  }
  const failed = state.steps.findIndex((step) => step.status === "failed");
  return state.phase === "failed" ? `处理失败（第 ${Math.max(1, failed + 1)} 步）` : "已取消";
}

function stepComponents(step: DingTalkCardStep, index: number): unknown[] {
  const colorToken =
    step.status === "failed"
      ? "common_red1_color"
      : step.status === "done"
        ? "common_green1_color"
        : step.status === "running"
          ? "theme_primary1_color"
          : "common_level3_base_color";
  const label =
    step.detail && step.detail !== step.title
      ? `${step.title} · ${oneLine(step.detail, 80)}`
      : step.title;
  return [
    {
      id: stepId(index),
      component: "Row",
      children: [`${stepId(index)}_icon`, stepDetailId(index)],
      align: "center",
      gap: 6,
    },
    {
      id: `${stepId(index)}_icon`,
      component: "Icon",
      name:
        step.status === "failed"
          ? "Error_L_outlined"
          : step.status === "done"
            ? "Check_L_outlined"
            : step.status === "running"
              ? "SpinLoading_L_outlined"
              : "Close_L_outlined",
      colorToken,
    },
    {
      id: stepDetailId(index),
      component: "Text",
      text: label,
      colorToken: "common_level2_base_color",
      variant: "caption",
      maxLine: 1,
      weight: 1,
    },
  ];
}

function panelIdFor(phase: DingTalkCardPhase): string {
  return phase === "running" ? "executionPanel" : "executionPanelDone";
}

function panel(state: DingTalkCardState, duration: number): unknown {
  const running = state.phase === "running";
  return {
    id: panelIdFor(state.phase),
    component: "CollapsiblePanel",
    title: panelTitle(state, duration),
    ...(running ? { textEffect: "shimmer" } : {}),
    children: ["executionTimeline"],
    colorToken: "common_level3_base_color",
    variant: "reasoning",
    fallbackMarkdown: "处理进度",
    defaultExpanded: running,
  };
}

function timeline(state: DingTalkCardState): unknown {
  return {
    id: "executionTimeline",
    component: "Column",
    gap: 6,
    children: state.steps.map((_, index) => stepId(index)),
  };
}

function root(state: DingTalkCardState): unknown {
  const running = state.phase === "running";
  const hasSteps = state.steps.length > 0;
  const children = running
    ? [
        "runningHeader",
        ...(hasSteps ? [panelIdFor(state.phase)] : []),
        ...(state.mentions ? ["answer"] : []),
      ]
    : [
        "answer",
        ...(hasSteps ? [panelIdFor(state.phase)] : []),
        ...(state.threadUrl ? ["actions"] : []),
      ];
  return {
    id: "root",
    component: "Column",
    align: "stretch",
    gap: 8,
    children,
  };
}

function oneLine(text: string, limit: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

function sourceText(text: string, limit: number): string {
  return oneLine(text, limit)
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/[\\`*_[\]{}()#!|~]/gu, "\\$&");
}

/** T3 Code thread URL format: `<webPublicUrl>/<environmentId>/<threadId>` */
export function dingtalkThreadWebUrl(
  base: string | null | undefined,
  environmentId: string | null | undefined,
  threadId: string,
): string | null {
  if (!base || !environmentId || !threadId) return null;
  try {
    const url = new URL(base);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    const prefix = url.toString().replace(/\/+$/u, "");
    return `${prefix}/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
  } catch {
    return null;
  }
}

function durationSecondsOf(state: DingTalkCardState): number {
  return Math.max(
    0,
    Math.round(((state.finishedAt ?? state.startedAt ?? 0) - (state.startedAt ?? 0)) / 1_000),
  );
}

function answerDisplayText(state: DingTalkCardState): string {
  const mentionPrefix = state.mentions ? `${state.mentions} ` : "";
  if (state.phase === "running") {
    return state.mentions ? `${state.mentions} 正在处理中…` : "";
  }
  return `${mentionPrefix}${state.answer}`;
}

function chrome(state: DingTalkCardState): unknown[] {
  const components: unknown[] = [];
  if (state.phase === "running") {
    components.push(
      {
        id: "runningHeader",
        component: "Row",
        align: "center",
        gap: 6,
        children: ["runningSpinner", "runningTitle", "elapsed"],
      },
      {
        id: "runningSpinner",
        component: "Icon",
        name: "SpinLoading_L_outlined",
        colorToken: "theme_primary1_color",
      },
      {
        id: "runningTitle",
        component: "Text",
        text: state.status || "正在处理…",
        textEffect: "shimmer",
        bold: true,
        weight: 1,
        maxLine: 1,
        colorToken: "common_level1_base_color",
      },
      {
        id: "elapsed",
        component: "ElapsedTime",
        startTime: state.startedAt ?? 0,
        prefix: "",
      },
    );
  }
  if (state.phase !== "running" && state.threadUrl) {
    components.push(
      {
        id: "actions",
        component: "Row",
        align: "center",
        gap: 8,
        children: ["openThread"],
      },
      {
        id: "openThread",
        component: "Button",
        variant: "text",
        child: "openThreadLabel",
        action: { functionCall: { call: "openUrl", args: { url: state.threadUrl } } },
      },
      { id: "openThreadLabel", component: "Text", text: "查看会话详情" },
    );
  }
  return components;
}

function answerComponent(): unknown {
  return {
    id: "answer",
    component: "Markdown",
    content: { path: "/answer/displayText" },
  };
}

export function dingtalkMentionLine(
  mentions: readonly string[],
  atAll: boolean,
  names: Readonly<Record<string, string>> = {},
): string | null {
  const label = (id: string) =>
    sourceText(names[id]?.replace(/[<>&"]/gu, "") || "成员", 24) || "成员";
  const tags = [
    ...mentions.map((id) => `<a atId="${id.replace(/["<>&]/gu, "")}">${label(id)}</a>`),
    ...(atAll ? ['<a atId="all">所有人</a>'] : []),
  ];
  return tags.length ? tags.join(" ") : null;
}

export function dingtalkA2uiCreate(state: DingTalkCardState): string {
  const duration = durationSecondsOf(state);
  return encode([
    {
      version: "v1.0",
      createSurface: {
        surfaceId: SURFACE,
        catalogId: CATALOG,
        dataModel: { answer: { displayText: answerDisplayText(state) } },
      },
    },
    {
      version: "v1.0",
      updateComponents: {
        surfaceId: SURFACE,
        components: [
          root(state),
          ...chrome(state),
          ...(state.mentions ? [answerComponent()] : []),
          ...(state.steps.length > 0
            ? [panel(state, duration), timeline(state), ...state.steps.flatMap(stepComponents)]
            : []),
        ],
      },
    },
  ]);
}

export function dingtalkA2uiUpdate(state: DingTalkCardState): string {
  const terminal = state.phase !== "running";
  const duration = durationSecondsOf(state);
  return encode([
    {
      version: "v1.0",
      updateComponents: {
        surfaceId: SURFACE,
        components: [
          ...(state.steps.length > 0
            ? [panel(state, duration), timeline(state), ...state.steps.flatMap(stepComponents)]
            : []),
          root(state),
          ...chrome(state),
          ...(terminal || state.mentions ? [answerComponent()] : []),
        ],
      },
    },
    ...(terminal
      ? [
          {
            version: "v1.0",
            updateDataModel: {
              surfaceId: SURFACE,
              path: "/answer/displayText",
              value: answerDisplayText(state),
            },
          },
        ]
      : []),
  ]);
}

export const DINGTALK_A2UI_ARTIFACT = JSON.stringify([
  { surfaceId: SURFACE, componentId: "answer", type: "artifact" },
]);
