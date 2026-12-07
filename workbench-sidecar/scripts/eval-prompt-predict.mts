#!/usr/bin/env node
// Leak-free offline & optional --live Gemini evaluation harness for prompt autocomplete.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { cleanPromptText, extractHumanMessageText } from "../src/prompt-history/cleaner.ts";
import {
  extractConversationContext,
  parseAndSanitizePrediction,
  PromptPredictService,
  selectRelevantHistoryExamples,
} from "../src/prompt-history/predict.ts";
import { PromptHistoryService } from "../src/prompt-history/service.ts";
import { Logger } from "../src/shared/logger.ts";
import { ModelService } from "../src/shared/modelService.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import { WorkbenchSettingsStore } from "../src/shared/settingsStore.ts";
import { isRecord } from "../src/util.ts";

interface SplitSample {
  readonly rowid: number;
  readonly threadId: string;
  readonly projectId: string | null;
  readonly fullText: string;
  readonly prefix: string;
  readonly expectedSuffix: string;
}

const args = new Set(process.argv.slice(2));
const liveMode = args.has("--live");
const limitArg = process.argv.slice(2).find((arg) => arg.startsWith("--limit="));
const sampleLimit = limitArg ? Math.max(1, Number.parseInt(limitArg.slice(8), 10) || 8) : 8;

const homeDir = os.homedir();
const dbPath =
  process.env.T3_DATABASE_PATH ?? path.join(homeDir, ".t3", "userdata", "statev2.sqlite");
const workbenchDataDir =
  process.env.WORKBENCH_DATA_DIR ?? path.join(homeDir, ".config", "t3code-workbench");

const MINI_SCHEMA = `
  CREATE TABLE projection_projects (
    project_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    tracked_folders_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE orchestration_v2_projection_messages (
    message_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    node_id TEXT,
    role TEXT NOT NULL,
    streaming INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
`;

function openReadOnlyDb(databasePath: string): DatabaseSync {
  const url = pathToFileURL(databasePath);
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, { readOnly: true, timeout: 500 });
  db.exec("PRAGMA query_only = ON");
  return db;
}

function splitAtSafeMidpoint(
  text: string,
): { readonly prefix: string; readonly suffix: string } | null {
  const chars = [...text];
  if (chars.length < 14 || chars.length > 100) return null;
  const splitIdx = Math.max(4, Math.min(chars.length - 4, Math.floor(chars.length * 0.45)));
  const prefix = chars.slice(0, splitIdx).join("");
  const suffix = chars.slice(splitIdx).join("");
  if (prefix.includes("model:") && !/model:[a-zA-Z0-9_-]+\/[^\s,"']+\s/u.test(prefix)) {
    return null;
  }
  if (prefix.trim().length < 4 || suffix.trim().length < 3) return null;
  return { prefix, suffix };
}

function sampleRealUserPrompts(databasePath: string, limit: number): SplitSample[] {
  const db = openReadOnlyDb(databasePath);
  try {
    const rows = db
      .prepare(
        `SELECT m.rowid, m.thread_id, m.message_id, m.payload_json, t.project_id
         FROM orchestration_v2_projection_messages m
         LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
         WHERE m.role = 'user' AND m.streaming = 0
         ORDER BY m.created_at DESC, m.rowid DESC
         LIMIT 250`,
      )
      .all();

    const samples: SplitSample[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (
        !isRecord(row) ||
        typeof row.rowid !== "number" ||
        typeof row.payload_json !== "string" ||
        typeof row.thread_id !== "string"
      ) {
        continue;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        continue;
      }
      const raw = extractHumanMessageText({
        role: "user",
        messageId: typeof row.message_id === "string" ? row.message_id : null,
        payload,
      });
      if (!raw) continue;
      const cleaned = cleanPromptText(raw);
      if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\n")) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      const split = splitAtSafeMidpoint(cleaned);
      if (!split) continue;
      seen.add(key);
      samples.push({
        rowid: row.rowid,
        threadId: row.thread_id,
        projectId: typeof row.project_id === "string" ? row.project_id : null,
        fullText: cleaned,
        prefix: split.prefix,
        expectedSuffix: split.suffix,
      });
      if (samples.length >= limit) break;
    }
    return samples;
  } finally {
    db.close();
  }
}

function writeLeakFreeMiniDb(sourceDbPath: string, miniDbPath: string, sample: SplitSample): void {
  const src = openReadOnlyDb(sourceDbPath);
  const dst = new DatabaseSync(miniDbPath);
  try {
    dst.exec(MINI_SCHEMA);
    const threadRow = src
      .prepare(
        "SELECT thread_id, project_id, title FROM orchestration_v2_projection_threads WHERE thread_id = ?",
      )
      .get(sample.threadId);
    if (
      isRecord(threadRow) &&
      typeof threadRow.thread_id === "string" &&
      typeof threadRow.project_id === "string" &&
      typeof threadRow.title === "string"
    ) {
      dst
        .prepare(
          "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title) VALUES (?, ?, ?)",
        )
        .run(threadRow.thread_id, threadRow.project_id, threadRow.title);
      const projRow = src
        .prepare(
          "SELECT project_id, title, workspace_root FROM projection_projects WHERE project_id = ?",
        )
        .get(threadRow.project_id);
      if (
        isRecord(projRow) &&
        typeof projRow.project_id === "string" &&
        typeof projRow.title === "string" &&
        typeof projRow.workspace_root === "string"
      ) {
        dst
          .prepare(
            "INSERT INTO projection_projects (project_id, title, workspace_root) VALUES (?, ?, ?)",
          )
          .run(projRow.project_id, projRow.title, projRow.workspace_root);
      }
    }

    const priorMsgs = src
      .prepare(
        `SELECT message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
         FROM orchestration_v2_projection_messages
         WHERE thread_id = ? AND streaming = 0 AND rowid < ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 50`,
      )
      .all(sample.threadId, sample.rowid);
    const insertMsg = dst.prepare(
      `INSERT INTO orchestration_v2_projection_messages
       (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of priorMsgs.toReversed()) {
      if (
        !isRecord(row) ||
        typeof row.message_id !== "string" ||
        typeof row.thread_id !== "string" ||
        typeof row.role !== "string" ||
        typeof row.created_at !== "string" ||
        typeof row.updated_at !== "string" ||
        typeof row.payload_json !== "string"
      ) {
        continue;
      }
      insertMsg.run(
        row.message_id,
        row.thread_id,
        typeof row.run_id === "string" ? row.run_id : null,
        typeof row.node_id === "string" ? row.node_id : null,
        row.role,
        typeof row.streaming === "number" ? row.streaming : 0,
        row.created_at,
        row.updated_at,
        row.payload_json,
      );
    }
  } finally {
    src.close();
    dst.close();
  }
}

function bigramOverlapScore(predicted: string, expected: string): number {
  const toBigrams = (s: string): Set<string> => {
    const clean = s.toLowerCase().replace(/\s+/g, "");
    const set = new Set<string>();
    for (let i = 0; i < clean.length - 1; i += 1) {
      set.add(clean.slice(i, i + 2));
    }
    return set;
  };
  const pred = toBigrams(predicted);
  const exp = toBigrams(expected);
  if (pred.size === 0 || exp.size === 0) return 0;
  let hits = 0;
  for (const bg of pred) {
    if (exp.has(bg)) hits += 1;
  }
  return hits / Math.max(pred.size, exp.size);
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

async function main(): Promise<void> {
  const historyService = new PromptHistoryService({ databasePath: dbPath });
  const historyIndex = await historyService.getIndex();
  const samples = sampleRealUserPrompts(dbPath, sampleLimit);

  const nonDispatchProbes = [
    "这个方案我认可，",
    "把上面的改动",
    "查一下线上",
    "帮我看一下",
    "登录页按钮颜色",
    "数据库查询慢",
    "测试结果不对",
    "fix the",
  ];
  const dispatchProbes = ["排两个", "帮我派发两个"];

  console.log("=== Prompt Autocomplete Offline Audit ===");
  console.log(
    `History entries: ${String(historyIndex.entries.length)} | Sampled real prompts: ${String(samples.length)}`,
  );

  let modelHijackCount = 0;
  for (const probe of nonDispatchProbes) {
    const selected = selectRelevantHistoryExamples(historyIndex.entries, probe, null, 5);
    const hasModelLeak = selected.some((item) => item.includes("model:"));
    if (hasModelLeak) modelHijackCount += 1;
    console.log(
      `  [non-dispatch] "${probe}" -> history=${String(selected.length)} modelLeak=${String(hasModelLeak)}${selected.length > 0 ? ` | ${JSON.stringify(selected)}` : ""}`,
    );
  }
  for (const probe of dispatchProbes) {
    const selected = selectRelevantHistoryExamples(historyIndex.entries, probe, null, 5);
    console.log(
      `  [dispatch]     "${probe}" -> history=${String(selected.length)} | ${JSON.stringify(selected)}`,
    );
  }

  const singleChar = parseAndSanitizePrediction("下", "请先测试一");
  const wordSafe = parseAndSanitizePrediction(
    `${"请帮我全面检查线上接口和任务调度逻辑以及".repeat(4)}查一下数据库里的记录状态`,
    "帮我",
  );
  console.log(
    `  [parser] singleHan("请先测试一" + "下")="${singleChar.completion}" | wordSafeEndsWith数=${String(wordSafe.completion.endsWith("数"))}`,
  );
  console.log(
    `Offline summary: nonDispatchModelLeaks=${String(modelHijackCount)}/${String(nonDispatchProbes.length)}`,
  );

  if (!liveMode) {
    historyService.close();
    return;
  }

  console.log("\n=== Live Gemini Evaluation (Leak-Free) ===");
  const logger = new Logger(workbenchDataDir);
  const settingsStore = new WorkbenchSettingsStore(workbenchDataDir);
  const secrets = new SecretStore(workbenchDataDir);
  const modelService = new ModelService({
    secrets,
    logger,
    getSettings: () => settingsStore.read(),
  });
  const modelStatus = await modelService.status();
  console.log(
    `Model: ${modelStatus.modelName} | configured=${String(modelStatus.gemini.configured)} | keys=${String(modelStatus.keys.length)}`,
  );

  const predictService = new PromptPredictService({
    databasePath: dbPath,
    promptHistory: historyService,
    modelService,
  });

  const latestThreadId = samples[0]?.threadId ?? null;
  const latestCtx = extractConversationContext({
    databasePath: dbPath,
    threadId: latestThreadId,
    projectId: samples[0]?.projectId ?? null,
  });
  console.log(
    `Anchor thread: ${latestCtx.threadTitle ?? "(untitled)"} | turns=${String(latestCtx.turns.length)}`,
  );

  const regressionCases = [
    "这个方案我认可，",
    "把上面的改动",
    "查一下线上",
    "帮我派发两个",
    "排两个",
    "请先测试一",
  ];
  const latencies: number[] = [];
  let liveHijacks = 0;

  console.log("\n--- Regression Probes ---");
  for (const prefix of regressionCases) {
    const t0 = Date.now();
    const res = await predictService.predict({
      prefix,
      threadId: latestThreadId,
      projectId: samples[0]?.projectId ?? null,
    });
    const ms = Date.now() - t0;
    latencies.push(ms);
    const isNonDispatch = !prefix.includes("派") && !prefix.includes("排");
    if (isNonDispatch && res.completion.includes("model:")) {
      liveHijacks += 1;
    }
    console.log(
      `  [${String(ms)}ms] "${prefix}" -> replace=${String(res.replaceChars)}${res.degraded ? ` degraded=${res.degraded}` : ""} | "${res.completion}"`,
    );
  }

  console.log(`\n--- Leak-Free Real User Split Replay (${String(samples.length)} cases) ---`);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-prompt-eval-"));
  let nonEmpty = 0;
  let totalOverlap = 0;
  try {
    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i]!;
      const miniDbPath = path.join(tmpDir, `sample-${String(i)}.sqlite`);
      writeLeakFreeMiniDb(dbPath, miniDbPath, sample);
      const filteredHistory = {
        getIndex: async () => ({
          ...historyIndex,
          entries: historyIndex.entries.filter(
            (entry) =>
              entry.text.toLowerCase() !== sample.fullText.toLowerCase() &&
              !sample.fullText.toLowerCase().includes(entry.text.toLowerCase()),
          ),
        }),
      };
      const samplePredict = new PromptPredictService({
        databasePath: miniDbPath,
        promptHistory: filteredHistory,
        modelService,
      });
      const t0 = Date.now();
      const res = await samplePredict.predict({
        prefix: sample.prefix,
        threadId: sample.threadId,
        projectId: sample.projectId,
      });
      const ms = Date.now() - t0;
      latencies.push(ms);
      if (res.completion.length > 0) nonEmpty += 1;
      if (
        !sample.prefix.includes("派") &&
        !sample.prefix.includes("排") &&
        res.completion.includes("model:")
      ) {
        liveHijacks += 1;
      }
      const overlap = bigramOverlapScore(res.completion, sample.expectedSuffix);
      totalOverlap += overlap;
      console.log(
        `  [${String(ms)}ms] "${sample.prefix}"\n    pred: "${res.completion}"\n    real: "${sample.expectedSuffix}" (overlap=${overlap.toFixed(2)})`,
      );
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  console.log("\n=== Live Summary ===");
  console.log(
    `Latency p50=${String(percentile(latencies, 50))}ms p95=${String(percentile(latencies, 95))}ms | nonEmpty=${String(nonEmpty)}/${String(samples.length)} | nonDispatchModelHijacks=${String(liveHijacks)} | avgBigramOverlap=${(totalOverlap / Math.max(1, samples.length)).toFixed(3)}`,
  );
  historyService.close();
  await logger.close();
}

await main();
