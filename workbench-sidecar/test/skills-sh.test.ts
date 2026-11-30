import assert from "node:assert/strict";
import { test } from "node:test";

import { SidecarError } from "../src/errors.ts";
import {
  SkillsShService,
  parseGithubSource,
  parseSkillId,
  parseSkillMarkdown,
  requireCommitSha,
} from "../src/skills/skills-sh.ts";
import { buildTarGz, jsonResponse, recordingFetch, textResponse } from "./helpers.ts";

const SHA = "b".repeat(40);
const SOURCE = "anthropics/skills";

test("parses SKILL.md front matter", () => {
  const parsed = parseSkillMarkdown(
    ["---", "name: pdf", 'description: "Fills PDF forms."', "---", "# PDF", "", "Body text."].join(
      "\n",
    ),
  );
  assert.equal(parsed.name, "pdf");
  assert.equal(parsed.description, "Fills PDF forms.");
  assert.equal(parsed.body.trim(), "# PDF\n\nBody text.");
});

test("parses folded and literal front matter descriptions", () => {
  const folded = parseSkillMarkdown(
    [
      "---",
      "name: pdf",
      "description: >",
      "  Fills PDF forms",
      "  and reads them.",
      "---",
      "body",
    ].join("\n"),
  );
  assert.equal(folded.description, "Fills PDF forms and reads them.");

  const literal = parseSkillMarkdown(
    ["---", "name: pdf", "description: |", "  line one", "  line two", "---", "body"].join("\n"),
  );
  assert.equal(literal.description, "line one line two");
});

test("handles documents without front matter", () => {
  const parsed = parseSkillMarkdown("# Just a skill\n");
  assert.equal(parsed.name, null);
  assert.equal(parsed.description, null);
  assert.equal(parsed.body, "# Just a skill\n");
});

test("validates GitHub sources and pinned commits", () => {
  assert.equal(parseGithubSource(" anthropics/skills "), "anthropics/skills");
  for (const bad of ["anthropics", "anthropics/skills/extra", "../evil/skills", "a b/c"]) {
    assert.throws(
      () => parseGithubSource(bad),
      (error: unknown) => error instanceof SidecarError && error.code === "invalid_source",
    );
  }
  assert.equal(requireCommitSha(SHA), SHA);
  for (const bad of ["main", "abc123", `${SHA}z`, undefined, null]) {
    assert.throws(
      () => requireCommitSha(bad),
      (error: unknown) => error instanceof SidecarError && error.code === "invalid_commit",
    );
  }
  assert.equal(parseSkillId("pdf"), "pdf");
  assert.throws(
    () => parseSkillId("../evil"),
    (error: unknown) => error instanceof SidecarError && error.code === "invalid_skill_id",
  );
});

test("proxies skills.sh search", async () => {
  const { fetch, requests } = recordingFetch(() =>
    jsonResponse({
      query: "pdf",
      skills: [
        { id: "anthropics/skills/pdf", source: SOURCE, skillId: "pdf", name: "pdf", installs: 12 },
        { id: "bad", source: "not a repo", skillId: "x", name: "x", installs: 1 },
      ],
    }),
  );
  const service = new SkillsShService({ fetchImpl: fetch });
  const result = await service.search("pdf", 500);
  assert.equal(result.query, "pdf");
  assert.deepEqual(result.items, [
    { id: "anthropics/skills/pdf", source: SOURCE, skillId: "pdf", name: "pdf", installs: 12 },
  ]);
  const url = new URL(requests[0]?.url ?? "");
  assert.equal(url.origin + url.pathname, "https://www.skills.sh/api/search");
  assert.equal(url.searchParams.get("q"), "pdf");
  assert.equal(url.searchParams.get("limit"), "50");
});

test("rejects an empty search query", async () => {
  const service = new SkillsShService({
    fetchImpl: recordingFetch(() => jsonResponse({})).fetch,
  });
  await assert.rejects(
    () => service.search("   ", 20),
    (error: unknown) => error instanceof SidecarError && error.code === "invalid_query",
  );
});

test("previews a skill at a pinned commit", async () => {
  const { fetch, requests } = recordingFetch((request) => {
    if (request.url === "https://api.github.com/repos/anthropics/skills") {
      return jsonResponse({ default_branch: "main" });
    }
    if (request.url === "https://api.github.com/repos/anthropics/skills/commits/main") {
      return jsonResponse({ sha: SHA });
    }
    if (request.url.startsWith("https://api.github.com/repos/anthropics/skills/git/trees/")) {
      return jsonResponse({
        tree: [
          { path: "plugins/pdf/SKILL.md", type: "blob" },
          { path: "plugins/pdf/scripts/extract.py", type: "blob" },
        ],
      });
    }
    if (request.url.startsWith("https://raw.githubusercontent.com/")) {
      return textResponse(
        ["---", "name: pdf", "description: Fills PDF forms.", "---", "# PDF"].join("\n"),
      );
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });
  const service = new SkillsShService({ fetchImpl: fetch });
  const preview = await service.preview({ source: SOURCE, skillId: "pdf" });
  assert.equal(preview.name, "pdf");
  assert.equal(preview.description, "Fills PDF forms.");
  assert.equal(preview.commitSha, SHA);
  assert.equal(preview.skillPath, "plugins/pdf");
  assert.equal(preview.repoUrl, "https://github.com/anthropics/skills");
  assert.equal(preview.archiveUrl, `https://codeload.github.com/anthropics/skills/tar.gz/${SHA}`);
  const raw = requests.find((request) =>
    request.url.startsWith("https://raw.githubusercontent.com/"),
  );
  assert.equal(
    raw?.url,
    `https://raw.githubusercontent.com/anthropics/skills/${SHA}/plugins/pdf/SKILL.md`,
  );
});

test("reports a missing repository", async () => {
  const { fetch } = recordingFetch(() => jsonResponse({ message: "Not Found" }, 404));
  const service = new SkillsShService({ fetchImpl: fetch });
  await assert.rejects(
    () => service.preview({ source: "no/such-repo", skillId: "pdf" }),
    (error: unknown) => error instanceof SidecarError && error.code === "repo_not_found",
  );
});

test("downloads an archive and refuses oversized ones", async () => {
  const archive = buildTarGz([{ path: "repo-main/SKILL.md", data: "x" }]);
  const { fetch } = recordingFetch(() => new Response(archive, { status: 200 }));
  const service = new SkillsShService({ fetchImpl: fetch, maxArchiveBytes: archive.byteLength });
  const body = await service.downloadArchive(SOURCE, SHA);
  assert.equal(body.equals(archive), true);

  const small = new SkillsShService({ fetchImpl: fetch, maxArchiveBytes: 8 });
  await assert.rejects(
    () => small.downloadArchive(SOURCE, SHA),
    (error: unknown) => error instanceof SidecarError && error.code === "archive_too_large",
  );
});

test("rejects archives requested with a non-pinned commit", async () => {
  const service = new SkillsShService({ fetchImpl: recordingFetch(() => jsonResponse({})).fetch });
  await assert.rejects(
    () => service.downloadArchive(SOURCE, "main"),
    (error: unknown) => error instanceof SidecarError && error.code === "invalid_commit",
  );
});

test("requests plain 40-byte GitHub SHA to avoid oversized commit diff payloads", async () => {
  const { fetch, requests } = recordingFetch((request) => {
    if (request.url === "https://api.github.com/repos/obra/superpowers") {
      return jsonResponse({ default_branch: "main" });
    }
    if (request.url === "https://api.github.com/repos/obra/superpowers/commits/main") {
      assert.equal(request.headers.accept, "application/vnd.github.sha");
      return textResponse(`${SHA}\n`);
    }
    if (request.url.startsWith("https://api.github.com/repos/obra/superpowers/git/trees/")) {
      return jsonResponse({
        tree: [{ path: "skills/brainstorming/SKILL.md", type: "blob" }],
      });
    }
    return textResponse("---\nname: brainstorming\ndescription: Ideas.\n---\nBody");
  });
  const service = new SkillsShService({ fetchImpl: fetch });
  const preview = await service.preview({ source: "obra/superpowers", skillId: "brainstorming" });
  assert.equal(preview.commitSha, SHA);
  assert.equal(preview.skillPath, "skills/brainstorming");
  assert.equal(
    requests.find((r) => r.url.endsWith("/commits/main"))?.headers.accept,
    "application/vnd.github.sha",
  );
});
