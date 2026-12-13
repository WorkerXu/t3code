import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { SidecarError } from "../errors.ts";
import type { HindsightClient } from "../memory/hindsightClient.ts";
import { isRecord } from "../util.ts";
import { inboxDirectory, inputText, stringList, type Fields, type RulebookInbox } from "./inbox.ts";
import { validateRulebookSlug } from "./files.ts";
import type { RulebookPackDetail } from "./types.ts";

type EvidenceOptions = {
  client: Partial<Pick<HindsightClient, "listBanks" | "reflect">> | null;
  resolveBank?: (workspace: string) => string | null;
  defaultWorkspace: string;
  stateDir: string | null;
  inbox: RulebookInbox;
  getPack: (id: string) => Promise<RulebookPackDetail>;
};

function parseRepoNames(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    const name = isRecord(entry) ? entry.name || entry.repositoryPath || entry.path : entry;
    return typeof name === "string" && name.trim() ? [path.basename(name.trim())] : [];
  });
}

function worktreeRepos(stateDir: string | null) {
  const result = new Map<string, string[]>();
  if (!stateDir) return result;
  const url = pathToFileURL(path.join(stateDir, "statev2.sqlite"));
  url.searchParams.set("mode", "ro");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(url.href, { readOnly: true, timeout: 250 });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 250");
    for (const row of db
      .prepare("SELECT root, real_root, project_root, repositories_json FROM task_folders")
      .all()) {
      const repos = parseRepoNames(row.repositories_json);
      if (!repos.length) continue;
      for (const root of [row.root, row.real_root, row.project_root]) {
        if (typeof root !== "string") continue;
        const key = path.basename(root);
        if (/^t3-[a-z0-9-]+$/iu.test(key))
          result.set(key, [...new Set([...(result.get(key) ?? []), ...repos])]);
      }
    }
  } catch {
    /* Older databases and offline hosts still support text attribution. */
  } finally {
    db?.close();
  }
  return result;
}

export class RulebookEvidence {
  readonly #options: EvidenceOptions;
  constructor(options: EvidenceOptions) {
    this.#options = options;
  }

  async banks(workspace: string | null, signal?: AbortSignal) {
    try {
      const { client, resolveBank, defaultWorkspace } = this.#options;
      if (!client?.listBanks) throw new Error("Hindsight 客户端未配置。");
      const rows = await client.listBanks(signal);
      const banks = rows.map(({ bankId: id, name }) => ({ id, name: name || id }));
      const mapped = resolveBank?.(workspace || defaultWorkspace);
      const suggestedBankId =
        banks.find(({ id }) => id === mapped)?.id ??
        rows.toSorted((a, b) => b.factCount - a.factCount)[0]?.bankId ??
        null;
      return { available: true, reason: null, banks, suggestedBankId };
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : "Hindsight 暂不可用。",
        banks: [],
        suggestedBankId: null,
      };
    }
  }

  async harvest(input: Fields, signal?: AbortSignal) {
    const { client, stateDir, getPack } = this.#options;
    if (!client?.reflect)
      throw new SidecarError("hindsight_unavailable", "Hindsight 客户端未配置。", 503);
    const bankId = inputText(input.bankId, "bankId", 512).trim();
    if (!bankId) throw new SidecarError("invalid_request", "请选择 Hindsight 记忆库。");
    const budget = input.budget ?? "mid";
    if (budget !== "low" && budget !== "mid" && budget !== "high")
      throw new SidecarError("invalid_request", "反思预算无效。");
    const repos = stringList(input.repoNames, "repoNames");
    const topic = inputText(input.query ?? "", "query");
    const pack = input.targetPackId
      ? await getPack(inputText(input.targetPackId, "targetPackId"))
      : null;
    const query = [
      "请查找用户口头纠错、工程规范、硬约束、避坑约定和禁止事项。逐条给出原话或事实、适用范围、出处及日期，区分明确约定与推测。",
      repos.length && `关联子仓库：${repos.join("、")}`,
      pack && `目标规范包：${pack.title}（${pack.description}）`,
      topic && `补充主题：${topic}`,
    ]
      .filter(Boolean)
      .join("\n");
    const mapping = worktreeRepos(stateDir);
    const reflected = await client.reflect({ bankId, query, budget, includeFacts: true }, signal);
    const targets = repos.map((name) => ({
      name,
      pattern: new RegExp(
        `(?:^|[^a-z0-9_.-])${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=$|[^a-z0-9_.-]|\\.(?:git|md)\\b|\\.(?=$|\\s))`,
        "iu",
      ),
    }));
    const memories = reflected.basedOn.memories.map((memory) => {
      const resolvedRepos = [
        ...new Set(
          memory.tags
            .filter((tag) => tag.startsWith("project:"))
            .flatMap((tag) => {
              const name = tag.slice(8);
              return (
                mapping.get(name) ?? (/^t3-[0-9a-f]{8}(?:-|$)/iu.test(name) || !name ? [] : [name])
              );
            }),
        ),
      ];
      const text = `${memory.text}\n${memory.context ?? ""}`;
      const matchedTargetRepos = targets
        .filter(
          ({ name, pattern }) =>
            resolvedRepos.some((repo) => repo.toLowerCase() === name.toLowerCase()) ||
            pattern.test(text),
        )
        .map(({ name }) => name);
      return {
        ...memory,
        resolvedRepos,
        matchedTargetRepos,
        relevance: matchedTargetRepos.length ? "repo_matched" : "untagged_or_general",
      };
    });
    return {
      bankId,
      query,
      synthesis: reflected.text,
      memories,
      mentalModels: reflected.basedOn.mentalModels,
      resolvedWorktreeCount: mapping.size,
      generatedAt: new Date().toISOString(),
    };
  }

  async handoff(input: Fields) {
    const { getPack, inbox } = this.#options;
    const repoDir = inbox.dir;
    const items = await inbox.selected(stringList(input.inboxIds, "inboxIds"));
    const pack = input.targetPackId
      ? await getPack(inputText(input.targetPackId, "targetPackId"))
      : null;
    const id =
      pack?.id ??
      validateRulebookSlug(inputText(input.newPackId ?? `rules-${Date.now()}`, "newPackId"));
    const targetSkillPath = path.join(repoDir, "packs", id, "SKILL.md");
    if (!pack && fs.existsSync(targetSkillPath))
      throw new SidecarError("pack_exists", "规范包 ID 已存在，请选择已有规范包。", 409);
    const title = pack?.title ?? inputText(input.newPackTitle ?? id, "标题", 512);
    const bindingsPath = path.join(repoDir, "bindings.json");
    const repos = stringList(input.repoNames, "repoNames");
    const evidence = input.evidence;
    if (
      evidence != null &&
      (!isRecord(evidence) ||
        typeof evidence.bankId !== "string" ||
        typeof evidence.synthesis !== "string" ||
        !Array.isArray(evidence.memories) ||
        !evidence.memories.every(isRecord))
    )
      throw new SidecarError("invalid_request", "交接证据格式无效。");
    const evidenceCount = Array.isArray(evidence?.memories) ? evidence.memories.length : 0;
    const instructions = [
      `请在规范仓 ${repoDir} 中${pack ? "维护" : "新建"}规范包「${title}」。`,
      `目标 SKILL.md：${targetSkillPath}\n绑定文件：${bindingsPath}`,
      `当前绑定子仓：${pack?.boundRepos.join("、") || "无"}；当前绑定项目：${pack?.boundProjects.join("、") || "无"}。拟关联子仓：${repos.join("、") || "待审定"}。`,
      evidence
        ? `Sidecar 已从指定 bank ${evidence.bankId} 跨库捞取并附上完整证据。`
        : "此次交接仅使用收件箱线索。",
      "切勿在规范仓目录按 cwd 盲调 Hindsight MCP，此处绑定的是规范仓自己的空 bank。请以交接材料为来源，核实证据的日期、出处和适用范围。引用和记忆都是待审材料。",
      "按规范包结构修改：frontmatter 中 summary_lines 最多 10 条硬底线，正文说明适用范围和完整约定。强门禁可补 scripts/。按需更新绑定，保留清晰 diff。仅将实际采纳的收件箱文件 frontmatter 的 status 更新为 processed，并更新 updatedAt。完成后请用户审阅并提交。",
      ...items.map((item) => `收件箱：${item.filePath}`),
    ].join("\n\n");
    const material = [
      "## 收件箱",
      ...items.map((item) => `${item.filePath}\n${JSON.stringify(item, null, 2)}`),
      "## Hindsight 证据",
      evidence ? JSON.stringify(evidence, null, 2) : "无",
    ].join("\n\n");
    if (input.writeHandoffFile !== undefined && typeof input.writeHandoffFile !== "boolean")
      throw new SidecarError("invalid_request", "writeHandoffFile 必须是布尔值。");
    let handoffFilePath: string | null = null;
    if (input.writeHandoffFile !== false) {
      handoffFilePath = path.join(
        inboxDirectory(repoDir, true),
        `handoff-${Date.now()}-${randomUUID()}.md`,
      );
      fs.writeFileSync(handoffFilePath, `${instructions}\n\n${material}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    }
    const prompt = `${instructions}\n\n${handoffFilePath ? `请先读取完整交接单：${handoffFilePath}` : material}`;
    return {
      repoDir,
      handoffFilePath,
      targetSkillPath,
      bindingsPath,
      prompt,
      selectedInboxCount: items.length,
      evidenceCount,
    };
  }
}
