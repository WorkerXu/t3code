import {
  DINGTALK_A2UI_ARTIFACT,
  dingtalkA2uiCreate,
  dingtalkA2uiUpdate,
  dingtalkMentionLine,
  dingtalkStepStatus,
  dingtalkThreadWebUrl,
  type DingTalkCardPhase,
  type DingTalkCardState,
  type DingTalkCardStep,
} from "./a2ui.ts";
import type { DingTalkProgressStep } from "./types.ts";

export interface CardTarget {
  target: { group: string } | { openDingTalkId: string };
  atOpenDingTalkIds?: readonly string[];
  atNames?: Readonly<Record<string, string>>;
  atAll?: boolean;
  agentName?: string;
  senderName?: string;
  sourceSummary?: string;
  projectName?: string;
  webPublicUrl?: string | null;
  environmentId?: string | null;
}

export interface CardService {
  sendCard(input: {
    target: { group: string } | { openDingTalkId: string };
    content: string;
    summary: string;
    atOpenDingTalkIds?: readonly string[];
    atAll?: boolean;
  }): Promise<{ ok: boolean; bizId: string | null; errorCode: string | null }>;
  updateCard(input: {
    bizId: string;
    content: string;
    flowStatus: "INPUTTING" | "FINISH";
    annotations?: string;
  }): Promise<{ ok: boolean; errorCode: string | null }>;
}

function settleSteps(
  steps: readonly DingTalkCardStep[],
  phase: DingTalkCardPhase,
  reason: string,
): DingTalkCardStep[] {
  const reversedIndex = [...steps]
    .reverse()
    .findIndex((step) => step.status === "running" || step.status === "failed");
  const failedIndex = reversedIndex < 0 ? -1 : steps.length - reversedIndex - 1;
  const settled = steps.map((step, index): DingTalkCardStep => {
    if (phase === "failed" && index === failedIndex) {
      return { ...step, status: "failed", detail: reason };
    }
    return step.status === "running"
      ? { ...step, status: phase === "completed" ? "done" : "stopped" }
      : step;
  });
  if (phase === "failed" && failedIndex < 0) {
    settled.push({
      id: "failure",
      kind: "tool",
      title: "智能体执行",
      detail: reason,
      status: "failed",
    });
  }
  return settled;
}

export class DingTalkProgressCard {
  readonly service: CardService;
  #bizId: string | null = null;
  #stopped = false;
  #finished = false;
  #queue = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #lastWrite = Date.now();
  #state: DingTalkCardState = {
    phase: "running",
    steps: [],
    status: "正在准备…",
    answer: "",
    mentions: null,
  };
  #revision = 0;
  #written = 0;
  #writing = false;
  #webPublicUrl: string | null = null;
  #environmentId: string | null = null;

  constructor(service: CardService) {
    this.service = service;
  }

  bizId(): string | null {
    return this.#bizId;
  }

  attach(bizId: string, input: CardTarget, threadId: string, startedAt?: number): void {
    this.#bizId = bizId;
    this.#stopped = false;
    this.#finished = false;
    this.#webPublicUrl = input.webPublicUrl ?? null;
    this.#environmentId = input.environmentId ?? null;
    this.#state = {
      phase: "running",
      steps: [
        {
          id: "execution",
          kind: "context",
          title: "理解问题",
          detail: "服务已恢复跟踪，正在继续处理",
          status: "running",
        },
      ],
      status: "正在继续处理…",
      answer: "",
      agentName: input.agentName || "智能体",
      senderName: input.senderName || "发送人",
      sourceSummary: input.sourceSummary || "钉钉消息",
      projectName: input.projectName || "工作项目",
      startedAt: startedAt ?? Date.now(),
      threadUrl: dingtalkThreadWebUrl(this.#webPublicUrl, this.#environmentId, threadId),
      mentions:
        "group" in input.target
          ? dingtalkMentionLine(
              input.atOpenDingTalkIds ?? [],
              input.atAll === true,
              input.atNames ?? {},
            )
          : null,
    };
    this.#lastWrite = Date.now();
  }

  async create(input: CardTarget, first: DingTalkProgressStep): Promise<boolean> {
    this.#webPublicUrl = input.webPublicUrl ?? null;
    this.#environmentId = input.environmentId ?? null;
    this.#state = {
      phase: "running",
      steps: [{ ...first }],
      status: dingtalkStepStatus(first.kind),
      answer: "",
      agentName: input.agentName || "智能体",
      senderName: input.senderName || "发送人",
      sourceSummary: input.sourceSummary || "钉钉消息",
      projectName: input.projectName || "工作项目",
      startedAt: Date.now(),
      mentions:
        "group" in input.target
          ? dingtalkMentionLine(
              input.atOpenDingTalkIds ?? [],
              input.atAll === true,
              input.atNames ?? {},
            )
          : null,
    };
    this.#revision = 1;
    const result = await this.service
      .sendCard({
        target: input.target,
        content: dingtalkA2uiCreate(this.#state),
        summary: `${input.agentName || "智能体"}负责处理${input.senderName ? `${input.senderName}的` : "钉钉"}消息，进度与结果见卡片。`,
        ...("group" in input.target
          ? {
              ...(input.atOpenDingTalkIds?.length
                ? { atOpenDingTalkIds: [...input.atOpenDingTalkIds] }
                : {}),
              ...(input.atAll === true ? { atAll: true } : {}),
            }
          : {}),
      })
      .catch(() => null);
    if (!result?.ok || !result.bizId) {
      this.#stopped = true;
      return false;
    }
    this.#bizId = result.bizId;
    this.#lastWrite = Date.now();
    return true;
  }

  threadStarted(threadId: string): void {
    if (this.#finished || this.#stopped) return;
    this.#state = {
      ...this.#state,
      threadUrl: dingtalkThreadWebUrl(this.#webPublicUrl, this.#environmentId, threadId),
    };
    this.#updateStep({
      id: "execution",
      kind: "context",
      title: "理解问题",
      detail: "已收到消息，正在分析需求",
      status: "running",
    });
    this.#touch();
  }

  progress(
    event: { type: "status"; text: string } | { type: "step"; step: DingTalkProgressStep },
  ): void {
    if (this.#finished || this.#stopped) return;
    if (event.type === "status") {
      if (!event.text.trim()) return;
      this.#state = { ...this.#state, status: event.text.trim().slice(0, 80) };
      this.#touch();
      return;
    }
    if (event.step.id !== "execution") {
      const execution = this.#state.steps.find((step) => step.id === "execution");
      if (execution?.status === "running") this.#updateStep({ ...execution, status: "done" });
    }
    this.#updateStep(event.step);
    if (event.step.status === "running") {
      this.#state = { ...this.#state, status: dingtalkStepStatus(event.step.kind) };
    }
    this.#touch();
  }

  #updateStep(step: DingTalkProgressStep): void {
    const index = this.#state.steps.findIndex((entry) => entry.id === step.id);
    if (index >= 0) {
      const steps = [...this.#state.steps];
      steps[index] = { ...step };
      this.#state = { ...this.#state, steps };
      return;
    }
    this.#state = { ...this.#state, steps: [...this.#state.steps, { ...step }] };
  }

  #touch(): void {
    this.#revision += 1;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#timer || this.#writing || this.#finished || this.#stopped) return;
    if (this.#revision === this.#written) return;
    this.#timer = setTimeout(
      () => {
        this.#timer = null;
        void this.#flush();
      },
      Math.max(0, 5_000 - (Date.now() - this.#lastWrite)),
    );
    this.#timer.unref?.();
  }

  async #flush(): Promise<void> {
    if (this.#stopped || this.#finished || !this.#bizId) return;
    const revision = this.#revision;
    this.#writing = true;
    await this.#enqueue("INPUTTING", this.#state);
    this.#writing = false;
    this.#written = revision;
    if (this.#revision > revision) this.#schedule();
  }

  #enqueue(flowStatus: "INPUTTING" | "FINISH", state: DingTalkCardState): Promise<void> {
    this.#queue = this.#queue.then(async () => {
      if (this.#stopped || !this.#bizId) return;
      const result = await this.service
        .updateCard({
          bizId: this.#bizId,
          content: dingtalkA2uiUpdate(state),
          flowStatus,
          ...(flowStatus === "FINISH" ? { annotations: DINGTALK_A2UI_ARTIFACT } : {}),
        })
        .catch(() => null);
      this.#lastWrite = Date.now();
      if (!result?.ok) this.#stopped = true;
    });
    return this.#queue;
  }

  async finish(
    phase: Exclude<DingTalkCardPhase, "running">,
    answer: string,
    failureReason = "智能体处理失败",
  ): Promise<boolean> {
    this.#finished = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#state = {
      ...this.#state,
      phase,
      answer,
      finishedAt: Date.now(),
      steps: settleSteps(this.#state.steps, phase, failureReason),
    };
    this.#revision += 1;
    await this.#enqueue("FINISH", this.#state);
    return !this.#stopped;
  }

  dispose(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
