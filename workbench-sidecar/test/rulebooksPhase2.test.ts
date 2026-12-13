import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";
import { SidecarError } from "../src/errors.ts";
import { handleRulebooksRoute } from "../src/rulebooks/routes.ts";
import { RulebooksService, type RulebooksServiceOptions } from "../src/rulebooks/service.ts";

function setup(t: TestContext, options: Partial<RulebooksServiceOptions> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rules-inbox-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rulebooksDir = path.join(root, "rules");
  const service = new RulebooksService({
    rulebooksDir,
    workbenchDataDir: root,
    t3StateDir: root,
    ...options,
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: rulebooksDir, encoding: "utf8" }).trim();
  return { root, rulebooksDir, service, git };
}

it("serializes concurrent captures, bounds UTF-8 content, and commits only the changed inbox file", async (t) => {
  const { service, rulebooksDir, git } = setup(t);
  await service.ensureRepoInitialized();
  assert.equal(
    fs.readFileSync(path.join(rulebooksDir, "t3.json"), "utf8"),
    '{"defaultThreadEnvMode":"local"}\n',
  );
  const first = await Promise.all(
    ["first", "second"].map((prefix) =>
      service.inbox.save(
        {
          quote: `${prefix}\n---\nstatus: archived\n`,
          note: '备注\n"引用"',
          sourceRole: "user",
          sourceMessageId: "m1",
          repoNames: ["t3code"],
        },
        false,
      ),
    ),
  );
  assert.notEqual(first[0]?.id, first[1]?.id);
  assert.equal(git("status", "--porcelain"), "");
  const item = first[0]!;
  const listing = await service.inbox.list();
  assert.equal(listing.openCount, 2);
  assert.deepEqual(
    listing.items.find((i) => i.id === item.id),
    item,
  );
  fs.writeFileSync(path.join(rulebooksDir, "review.md"), "pending");
  git("add", "review.md");
  fs.writeFileSync(
    path.join(rulebooksDir, "t3.json"),
    JSON.stringify({ iconPath: "logo.png", defaultThreadEnvMode: "worktree" }),
  );
  await service.ensureRepoInitialized();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(rulebooksDir, "t3.json"), "utf8")), {
    iconPath: "logo.png",
    defaultThreadEnvMode: "local",
  });
  await service.inbox.save(
    {
      id: item.id,
      status: "processed",
      note: "new",
      quote: "updated",
      repoNames: [],
      targetPackId: "web",
    },
    true,
  );
  assert.equal((await service.inbox.list("processed")).items[0]?.quote, "updated");
  assert.equal((await service.inbox.list("open")).processedCount, 1);
  assert.equal(git("diff", "--cached", "--name-only"), "review.md");
  assert.equal(git("show", "--pretty=", "--name-only", "HEAD"), `inbox/${item.id}.md`);
  await assert.rejects(service.inbox.save({ quote: "中".repeat(11000) }, false), /字节/u);
  await assert.rejects(service.inbox.save({ quote: "x", note: "中".repeat(1400) }, false), /字节/u);
  await assert.rejects(service.inbox.delete("../t3"));
  await service.inbox.delete(item.id);
  assert.equal(fs.existsSync(item.filePath), false);
  assert.equal(git("status", "--porcelain"), "A  review.md");
});

it("reflects against the explicit bank without tag filters, resolves worktrees and retains untagged sources in both handoff modes", async (t) => {
  const { service, root, git } = setup(t, {
    resolveMappedBankForWorkspace: (p) => (p === "/main" ? "main" : null),
    hindsightClient: {
      listBanks: async () =>
        ["other", "main"].map((bankId) => ({
          bankId,
          name: null,
          factCount: 1,
          lastWriteAt: null,
          updatedAt: null,
        })),
      getPage: async () => null,
      reflect: async (request) => {
        assert.equal(request.bankId, "main");
        assert.equal(request.budget, "high");
        assert.equal(request.includeFacts, true);
        assert.equal(request.tags, undefined);
        assert.match(request.query, /上线规则/u);
        assert.match(request.query, /验收/u);
        const memories = [
          ["原话", ["project:t3-abc"]],
          ["未打标签", []],
          ["other-service.stock-v2", []],
        ].map(([text, tags], index) => ({
          id: String(index),
          bankId: "main",
          text: String(text),
          tags: tags as string[],
          context: index === 1 ? "见 /main/SERVICE.Stock/README.md" : null,
          type: "world",
          occurredStart: "2026-12-10",
          occurredEnd: null,
          mentionedAt: null,
          documentId: "source",
          chunkId: "chunk",
        }));
        return {
          text: "综合摘要",
          basedOn: { memories, mentalModels: [], directives: [] },
          usage: null,
          trace: null,
          structuredOutput: null,
        };
      },
    },
  });
  const db = new DatabaseSync(path.join(root, "statev2.sqlite"));
  db.exec(
    "CREATE TABLE task_folders (root TEXT, real_root TEXT, project_root TEXT, repositories_json TEXT)",
  );
  const add = db.prepare("INSERT INTO task_folders VALUES (?, ?, ?, ?)");
  add.run(
    "/wt/t3-abc",
    "/real/t3-abc",
    "/main",
    JSON.stringify(["/main/t3code", { path: "/main/colab" }, { name: "backend" }]),
  );
  add.run("/wt/t3-bad", "/real/t3-bad", "/main", "bad");
  db.close();
  await service.savePack({ id: "web", title: "上线规则", boundRepos: ["t3code"] });
  assert.equal((await service.evidence.banks("/main")).suggestedBankId, "main");
  const evidence = await service.evidence.harvest({
    bankId: "main",
    budget: "high",
    query: "验收",
    repoNames: ["t3code", "service.stock"],
    targetPackId: "web",
  });
  assert.deepEqual(evidence.memories[0]?.resolvedRepos, ["t3code", "colab", "backend"]);
  assert.deepEqual(
    evidence.memories.map((m) => m.matchedTargetRepos),
    [["t3code"], ["service.stock"], []],
  );
  assert.equal(evidence.memories[2]?.relevance, "untagged_or_general");
  assert.equal(evidence.resolvedWorktreeCount, 1);
  const item = await service.inbox.save({ quote: "用户原话", note: "人工补充" }, false);
  const handoff = await service.evidence.handoff({
    targetPackId: "web",
    inboxIds: [item.id],
    evidence,
  });
  assert.equal(handoff.selectedInboxCount, 1);
  assert.equal(handoff.evidenceCount, 3);
  assert.ok(handoff.prompt.includes(item.filePath));
  assert.ok(handoff.prompt.includes(handoff.targetSkillPath));
  assert.match(handoff.prompt, /切勿.*Hindsight MCP/u);
  const file = fs.readFileSync(handoff.handoffFilePath!, "utf8");
  for (const value of [
    "综合摘要",
    "未打标签",
    "chunk",
    "人工补充",
    "用户原话",
    "t3code",
    handoff.bindingsPath,
  ])
    assert.ok(file.includes(value));
  assert.equal(git("status", "--porcelain"), "");
  assert.ok(git("check-ignore", handoff.handoffFilePath!));
  const inline = await service.evidence.handoff({
    newPackId: "infra",
    newPackTitle: "基础设施",
    evidence,
    inboxIds: [item.id],
    writeHandoffFile: false,
  });
  assert.equal(inline.handoffFilePath, null);
  assert.ok(inline.prompt.includes("未打标签"));
  assert.ok(inline.targetSkillPath.endsWith("packs/infra/SKILL.md"));
  await assert.rejects(service.evidence.handoff({ inboxIds: ["missing"] }));
});

it("guards every route and supports PATCH, both delete routes and inbox-only handoff while Hindsight is offline", async (t) => {
  const { service, rulebooksDir } = setup(t);
  let scope = "";
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    void handleRulebooksRoute(url.pathname.slice(1), req, res, url, service, {
      requireSessionScope: async (requested) => {
        scope = requested;
        return null;
      },
      requireLocalEnv: async (env) => {
        if (env !== "local") throw new SidecarError("not_local_environment", "remote");
      },
      requireJsonContentType: () => {},
    }).catch((e: SidecarError) => {
      res.writeHead(e.status ?? 500);
      res.end(e.message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const call = (action: string, method: string, env: string, data: Record<string, unknown> = {}) =>
    fetch(
      `http://127.0.0.1:${addr.port}/${action}?${new URLSearchParams({ environmentId: env, id: String(data.id ?? "") })}`,
      {
        method,
        ...(method === "GET" || method === "DELETE"
          ? {}
          : { body: JSON.stringify({ environmentId: env, ...data }) }),
      },
    );
  for (const [action, method] of [
    ["inbox", "GET"],
    ["inbox", "POST"],
    ["inbox/item", "PATCH"],
    ["inbox/item", "DELETE"],
    ["inbox/delete", "POST"],
    ["hindsight-banks", "GET"],
    ["harvest-evidence", "POST"],
    ["prepare-handoff", "POST"],
  ] as const)
    assert.equal((await call(action, method, "remote")).status, 400);
  assert.equal(fs.existsSync(rulebooksDir), false);
  const banks = (await (await call("hindsight-banks", "GET", "local")).json()) as Awaited<
    ReturnType<typeof service.evidence.banks>
  >;
  assert.equal(banks.available, false);
  assert.equal(banks.suggestedBankId, null);
  for (const method of ["POST", "DELETE"]) {
    const item = (await (await call("inbox", "POST", "local", { quote: "capture" })).json()) as {
      id: string;
    };
    assert.equal(
      (await call("inbox/item", "PATCH", "local", { id: item.id, status: "archived" })).status,
      200,
    );
    const list = (await (await call("inbox", "GET", "local")).json()) as { archivedCount: number };
    assert.equal(list.archivedCount, 1);
    assert.equal(
      (await call("prepare-handoff", "POST", "local", { newPackId: "new", inboxIds: [item.id] }))
        .status,
      200,
    );
    assert.equal(scope, "orchestration:operate");
    assert.equal(
      (
        await call(method === "POST" ? "inbox/delete" : "inbox/item", method, "local", {
          id: item.id,
        })
      ).status,
      200,
    );
  }
});
