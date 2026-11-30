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

const PHASE = {
  running: { text: "进行中", theme: "blue" },
  completed: { text: "已完成", theme: "green" },
  failed: { text: "失败", theme: "red" },
  cancelled: { text: "已取消", theme: "gray" },
} as const;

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

function panelTitle(state: DingTalkCardState): string {
  if (state.phase === "running") return `[AIGenerating]${state.status}`;
  if (state.phase === "completed") {
    return `已完成 · ${state.steps.length} 步`;
  }
  const failed = state.steps.findIndex((step) => step.status === "failed");
  return state.phase === "failed" ? `失败于第 ${Math.max(1, failed + 1)} 步` : "已取消";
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
      text: `${step.title} · ${oneLine(step.detail, 100)}`,
      colorToken: "common_level2_base_color",
      variant: "caption",
      maxLine: 1,
      weight: 1,
    },
  ];
}

function panel(state: DingTalkCardState, initial: boolean): unknown {
  return {
    id: "executionPanel",
    component: "CollapsiblePanel",
    title: panelTitle(state),
    ...(state.phase === "running" ? { textEffect: "shimmer" } : {}),
    children: ["executionTimeline"],
    colorToken: "common_level2_base_color",
    variant: "reasoning",
    fallbackMarkdown: "任务进度",
    ...(initial ? { defaultExpanded: true } : {}),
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
  return {
    id: "root",
    component: "Column",
    align: "stretch",
    gap: 6,
    children: [
      "headerRow",
      "source",
      "executionPanel",
      ...(state.phase === "running" ? [] : ["answer"]),
      "divider",
      "actions",
    ],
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

function chrome(state: DingTalkCardState): unknown[] {
  const duration = Math.max(
    0,
    Math.round(((state.finishedAt ?? state.startedAt ?? 0) - (state.startedAt ?? 0)) / 1_000),
  );
  const phase = PHASE[state.phase];
  return [
    {
      id: "headerRow",
      component: "Row",
      align: "center",
      gap: 8,
      children: ["header", "headerStatus"],
    },
    {
      id: "header",
      component: "Text",
      text: state.agentName || "智能体",
      bold: true,
      weight: 1,
      maxLine: 1,
      colorToken: "common_level1_base_color",
    },
    {
      id: "headerStatus",
      component: "Row",
      align: "center",
      gap: 8,
      children: ["status", "elapsed"],
    },
    { id: "status", component: "Tag", text: phase.text, theme: phase.theme, variant: "filled" },
    state.phase === "running"
      ? {
          id: "elapsed",
          component: "ElapsedTime",
          startTime: state.startedAt ?? 0,
          prefix: "已用时 ",
        }
      : {
          id: "elapsed",
          component: "Text",
          text: `耗时 ${duration} 秒`,
          variant: "caption",
          colorToken: "common_level3_base_color",
        },
    { id: "divider", component: "Divider", borderColorToken: "common_line_light_color" },
    {
      id: "actions",
      component: "Row",
      align: "center",
      gap: 12,
      children: [...(state.threadUrl ? ["openThread"] : []), "project"],
    },
    ...(state.threadUrl
      ? [
          {
            id: "openThread",
            component: "Button",
            variant: "primary",
            child: "openThreadLabel",
            action: { functionCall: { call: "openUrl", args: { url: state.threadUrl } } },
          },
          { id: "openThreadLabel", component: "Text", text: "在 Web 打开会话" },
        ]
      : []),
    {
      id: "project",
      component: "Text",
      text: `项目：${oneLine(state.projectName || "工作项目", 40)}`,
      variant: "caption",
      colorToken: "common_level3_base_color",
      maxLine: 1,
      weight: 1,
    },
  ];
}

function sourceComponent(state: DingTalkCardState): unknown {
  const sender = state.mentions || sourceText(state.senderName || "发送人", 24);
  return {
    id: "source",
    component: "Markdown",
    content: `回复 ${sender}：${sourceText(state.sourceSummary || "钉钉消息", 80)}`,
  };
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
  return encode([
    {
      version: "v1.0",
      createSurface: {
        surfaceId: SURFACE,
        catalogId: CATALOG,
        dataModel: { answer: { displayText: "" } },
      },
    },
    {
      version: "v1.0",
      updateComponents: {
        surfaceId: SURFACE,
        components: [
          root(state),
          ...chrome(state),
          sourceComponent(state),
          panel(state, true),
          timeline(state),
          ...state.steps.flatMap(stepComponents),
        ],
      },
    },
  ]);
}

export function dingtalkA2uiUpdate(state: DingTalkCardState): string {
  const terminal = state.phase !== "running";
  return encode([
    {
      version: "v1.0",
      updateComponents: {
        surfaceId: SURFACE,
        components: [
          panel(state, false),
          timeline(state),
          ...state.steps.flatMap(stepComponents),
          root(state),
          ...chrome(state),
          ...(terminal ? [answerComponent()] : []),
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
              value: state.answer,
            },
          },
        ]
      : []),
  ]);
}

export const DINGTALK_A2UI_ARTIFACT = JSON.stringify([
  { surfaceId: SURFACE, componentId: "answer", type: "artifact" },
]);
