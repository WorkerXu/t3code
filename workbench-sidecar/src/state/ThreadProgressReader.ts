import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { SidecarError } from "../errors.ts";
import { isRecord } from "../util.ts";

export interface ThreadProgressSnapshot {
  readonly threadId: string;
  readonly runId: string | null;
  readonly status: "running" | "completed" | "failed" | "interrupted" | "unknown";
  readonly progress: string | null;
  readonly answer: string | null;
  readonly error: string | null;
}

export interface ThreadProgressReaderLike {
  readThreadProgress(input: {
    readonly threadId: string;
    readonly runId?: string | null;
  }): Promise<ThreadProgressSnapshot>;
}

function openReadOnly(databasePath: string): DatabaseSync {
  const url = pathToFileURL(databasePath);
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, {
    readOnly: true,
    timeout: 500,
  });
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 500");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function normalizeRunStatus(raw: string | null): ThreadProgressSnapshot["status"] {
  switch (raw) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "interrupted";
    case "queued":
    case "starting":
    case "preparing":
    case "running":
    case "waiting":
      return "running";
    default:
      return "unknown";
  }
}

function extractTextFromPayload(payloadJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.text === "string" && parsed.text.trim()) return parsed.text.trim();
    if (typeof parsed.content === "string" && parsed.content.trim()) return parsed.content.trim();
    if (Array.isArray(parsed.parts)) {
      const text = parsed.parts
        .filter((p): p is Record<string, unknown> => isRecord(p) && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n")
        .trim();
      if (text) return text;
    }
    return null;
  } catch {
    return null;
  }
}

function extractErrorFromPayload(payloadJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
      return parsed.error.message.trim();
    }
    if (typeof parsed.errorMessage === "string" && parsed.errorMessage.trim()) {
      return parsed.errorMessage.trim();
    }
    return null;
  } catch {
    return null;
  }
}

function extractTurnItemSummary(type: string, payloadJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!isRecord(parsed)) return type;
    const title =
      (typeof parsed.title === "string" && parsed.title.trim()) ||
      (typeof parsed.toolName === "string" && parsed.toolName.trim()) ||
      (typeof parsed.command === "string" && parsed.command.trim()) ||
      (typeof parsed.summary === "string" && parsed.summary.trim()) ||
      (typeof parsed.label === "string" && parsed.label.trim());
    if (title) return title.slice(0, 140);
    return type;
  } catch {
    return type;
  }
}

export class ThreadProgressReader implements ThreadProgressReaderLike {
  readonly #databasePath: string;

  constructor(databasePath: string) {
    this.#databasePath = databasePath;
  }

  async readThreadProgress(input: {
    readonly threadId: string;
    readonly runId?: string | null;
  }): Promise<ThreadProgressSnapshot> {
    if (!fs.existsSync(this.#databasePath)) {
      throw new SidecarError(
        "state_unavailable",
        "The local T3 Code database is unavailable.",
        503,
      );
    }
    let db: DatabaseSync;
    try {
      db = openReadOnly(this.#databasePath);
    } catch {
      throw new SidecarError(
        "state_unavailable",
        "The local T3 Code database is unavailable.",
        503,
      );
    }
    try {
      const runRow = input.runId
        ? (db
            .prepare(
              `SELECT run_id, status, payload_json
               FROM orchestration_v2_projection_runs
               WHERE thread_id = ? AND run_id = ?
               LIMIT 1`,
            )
            .get(input.threadId, input.runId) as
            | { run_id: string; status: string; payload_json: string }
            | undefined)
        : (db
            .prepare(
              `SELECT run_id, status, payload_json
               FROM orchestration_v2_projection_runs
               WHERE thread_id = ?
               ORDER BY ordinal DESC
               LIMIT 1`,
            )
            .get(input.threadId) as
            | { run_id: string; status: string; payload_json: string }
            | undefined);

      const resolvedRunId = runRow?.run_id ?? input.runId ?? null;
      const status = normalizeRunStatus(runRow?.status ?? null);
      const error = runRow ? extractErrorFromPayload(runRow.payload_json) : null;

      const latestItem = resolvedRunId
        ? (db
            .prepare(
              `SELECT type, status, payload_json
               FROM orchestration_v2_projection_turn_items
               WHERE thread_id = ? AND run_id = ?
               ORDER BY ordinal DESC
               LIMIT 1`,
            )
            .get(input.threadId, resolvedRunId) as
            | { type: string; status: string; payload_json: string }
            | undefined)
        : (db
            .prepare(
              `SELECT type, status, payload_json
               FROM orchestration_v2_projection_turn_items
               WHERE thread_id = ?
               ORDER BY ordinal DESC
               LIMIT 1`,
            )
            .get(input.threadId) as
            | { type: string; status: string; payload_json: string }
            | undefined);

      const progress = latestItem
        ? extractTurnItemSummary(latestItem.type, latestItem.payload_json)
        : null;

      const assistantRow = resolvedRunId
        ? (db
            .prepare(
              `SELECT payload_json
               FROM orchestration_v2_projection_messages
               WHERE thread_id = ? AND run_id = ? AND role = 'assistant'
               ORDER BY created_at DESC, message_id DESC
               LIMIT 1`,
            )
            .get(input.threadId, resolvedRunId) as { payload_json: string } | undefined)
        : (db
            .prepare(
              `SELECT payload_json
               FROM orchestration_v2_projection_messages
               WHERE thread_id = ? AND role = 'assistant'
               ORDER BY created_at DESC, message_id DESC
               LIMIT 1`,
            )
            .get(input.threadId) as { payload_json: string } | undefined);

      const answer = assistantRow ? extractTextFromPayload(assistantRow.payload_json) : null;

      return {
        threadId: input.threadId,
        runId: resolvedRunId,
        status,
        progress,
        answer,
        error,
      };
    } catch (err) {
      if (err instanceof SidecarError) throw err;
      throw new SidecarError("state_unavailable", "Could not read local thread progress.", 503);
    } finally {
      db.close();
    }
  }
}
