import { readFile } from "node:fs/promises";
import { SidecarError } from "../../errors.ts";

export const SEND_ALLOWLIST_ENV = "WORKBENCH_DINGTALK_SEND_ALLOWLIST";
export const TEST_MESSAGE_PREFIX = "【工作台测试】";

export interface SendPolicyOptions {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly readParentEnvironment?: () => Promise<string>;
}

const READ_COMMANDS = new Set([
  "auth status",
  "version",
  "chat search",
  "contact user search",
  "chat group list-all",
  "chat +at-me",
  "chat +conversation-info",
  "chat message list",
  "chat +search-msg",
  "chat +chat-members-list",
  "chat message list-unread-conversations",
  "chat message query-send-status",
  "chat message read-status",
]);

function argument(args: readonly string[], names: readonly string[]): string | null {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    for (const name of names) {
      if (token === name) values.push(args[index + 1] ?? "");
      else if (token.startsWith(`${name}=`)) values.push(token.slice(name.length + 1));
    }
  }
  return values.length === 1 && values[0] ? values[0] : null;
}

function labelledCard(content: string): string {
  try {
    const messages: unknown = JSON.parse(content);
    if (!Array.isArray(messages)) throw new Error();
    return JSON.stringify(
      messages.map((raw: unknown) => {
        if (typeof raw !== "string") throw new Error();
        const message = JSON.parse(raw);
        const components = message.updateComponents?.components;
        if (Array.isArray(components)) {
          const root = components.find((component: { id?: string }) => component.id === "root");
          if (root && Array.isArray(root.children)) {
            root.children = [
              "workbenchTestNotice",
              ...root.children.filter((id: string) => id !== "workbenchTestNotice"),
            ];
            components.push({
              id: "workbenchTestNotice",
              component: "Markdown",
              content: TEST_MESSAGE_PREFIX,
            });
          }
        }
        if (message.updateDataModel?.path === "/answer/displayText") {
          message.updateDataModel.value = `${TEST_MESSAGE_PREFIX}${message.updateDataModel.value ?? ""}`;
        }
        return JSON.stringify(message);
      }),
    );
  } catch {
    throw new SidecarError("invalid_params", "测试卡片内容格式不正确，未发送。", 400);
  }
}

export class DingTalkSendPolicy {
  readonly #allowed: Promise<Set<string> | null>;
  readonly #cards = new Map<string, string>();

  constructor(options: SendPolicyOptions = {}) {
    this.#allowed = this.#load(options);
  }

  async #load(options: SendPolicyOptions): Promise<Set<string> | null> {
    let value = (options.environment ?? process.env)[SEND_ALLOWLIST_ENV];
    if (value === undefined) {
      const parent = await (
        options.readParentEnvironment ?? (() => readFile(`/proc/${process.ppid}/environ`, "latin1"))
      )().catch(() => "");
      value = parent
        .split("\0")
        .find((entry) => entry.startsWith(`${SEND_ALLOWLIST_ENV}=`))
        ?.slice(SEND_ALLOWLIST_ENV.length + 1);
    }
    if (value === undefined) return null;
    return new Set(
      value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    );
  }

  async assertTarget(target: { group: string } | { openDingTalkId: string }): Promise<void> {
    const allowed = await this.#allowed;
    if (allowed !== null && (!("group" in target) || !allowed.has(target.group))) this.#reject();
  }

  async restricted(): Promise<boolean> {
    return (await this.#allowed) !== null;
  }

  async prepare(args: readonly string[]): Promise<string[]> {
    const allowed = await this.#allowed;
    if (allowed === null) return [...args];
    const command = args
      .slice(0, args[0] === "chat" && args[1] === "message" ? 3 : args[0] === "version" ? 1 : 2)
      .join(" ");
    if (READ_COMMANDS.has(command)) return [...args];
    if (command === "chat mark-read" || command === "chat clear-red-point") {
      if (args.some((value) => /^--(?:open-dingtalk-id|user|users)(?:=|$)/u.test(value))) {
        this.#reject();
      }
      const target = argument(args, ["--conversation-id", "--group", "--id"]);
      if (!target || !allowed.has(target)) this.#reject();
      return [...args];
    }
    if (
      command === "chat clear-all-red-point" ||
      command === "chat +conversation-clear-all-red-point"
    ) {
      throw new SidecarError(
        "dingtalk_send_not_allowed",
        "测试发送白名单模式下禁止执行全部已读。",
        403,
      );
    }
    if (command === "chat message update-a2ui-card") {
      const bizId = argument(args, ["--biz-id"]);
      const target = bizId ? this.#cards.get(bizId) : null;
      if (!target || !allowed.has(target)) this.#reject();
    } else if (command === "chat message send" || command === "chat message send-a2ui-card") {
      if (args.some((value) => /^--(?:open-dingtalk-id|user|users)(?:=|$)/u.test(value))) {
        this.#reject();
      }
      const target = argument(args, ["--conversation-id", "--group"]);
      if (!target || !allowed.has(target)) this.#reject();
    } else {
      this.#reject();
    }
    const output = [...args];
    if (command === "chat message send" && argument(output, ["--msg-type"]) === "file") {
      const file = argument(output, ["--file"]);
      if (
        !file ||
        output.some((value) => value === "--content" || value.startsWith("--content="))
      ) {
        this.#reject();
      }
      return output;
    }
    const contentIndex = output.indexOf("--content");
    if (contentIndex < 0 || typeof output[contentIndex + 1] !== "string") this.#reject();
    const content = output[contentIndex + 1] ?? "";
    output[contentIndex + 1] =
      command === "chat message send"
        ? content.startsWith(TEST_MESSAGE_PREFIX)
          ? content
          : `${TEST_MESSAGE_PREFIX}${content}`
        : labelledCard(content);
    const summaryIndex = output.indexOf("--summary");
    if (summaryIndex >= 0) {
      output[summaryIndex + 1] = `${TEST_MESSAGE_PREFIX}${output[summaryIndex + 1] ?? ""}`;
    }
    return output;
  }

  recordCard(args: readonly string[], bizId: string): void {
    const target = argument(args, ["--conversation-id", "--group"]);
    if (!target) return;
    if (this.#cards.size >= 512) this.#cards.delete(this.#cards.keys().next().value ?? "");
    this.#cards.set(bizId, target);
  }

  #reject(): never {
    throw new SidecarError(
      "dingtalk_send_not_allowed",
      "测试发送白名单禁止向这个会话写入，未发送。",
      403,
    );
  }
}
