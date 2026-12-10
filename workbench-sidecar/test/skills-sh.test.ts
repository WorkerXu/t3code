import assert from "node:assert/strict";
import crypto from "node:crypto";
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
  assert.equal(result.rawCount, 2);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.items, [
    { id: "anthropics/skills/pdf", source: SOURCE, skillId: "pdf", name: "pdf", installs: 12 },
  ]);
  const url = new URL(requests[0]?.url ?? "");
  assert.equal(url.origin + url.pathname, "https://www.skills.sh/api/search");
  assert.equal(url.searchParams.get("q"), "pdf");
  assert.equal(url.searchParams.get("limit"), "200");

  // Full upstream page still reports hasMore=true even when non-GitHub sources are filtered out.
  const paged = await service.search("rea", 2);
  assert.equal(paged.rawCount, 2);
  assert.equal(paged.items.length, 1);
  assert.equal(paged.hasMore, true);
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

test("resolves mismatched directory name via skills.sh snapshot Git blob SHA and returns full markdown/files", async () => {
  const skillMarkdown = [
    "---",
    "name: safe-greeting",
    "description: A simple greeting skill",
    "---",
    "",
    "# Greeting Skill",
    "",
    "Hello world.",
  ].join("\n");
  const buf = Buffer.from(skillMarkdown, "utf8");
  const blobSha = crypto
    .createHash("sha1")
    .update(`blob ${buf.byteLength}\0`)
    .update(buf)
    .digest("hex");
  const { fetch } = recordingFetch((request) => {
    if (request.url === "https://api.github.com/repos/nvidia/skillspector") {
      return jsonResponse({ default_branch: "main" });
    }
    if (request.url === "https://api.github.com/repos/nvidia/skillspector/commits/main") {
      return textResponse(SHA);
    }
    if (request.url.startsWith("https://api.github.com/repos/nvidia/skillspector/git/trees/")) {
      return jsonResponse({
        tree: [
          { path: "tests/fixtures/safe_skill/SKILL.md", type: "blob", sha: blobSha },
          {
            path: "tests/fixtures/safe_skill/references/guide.md",
            type: "blob",
            sha: "a".repeat(40),
          },
        ],
      });
    }
    if (request.url === "https://skills.sh/api/download/nvidia/skillspector/safe-greeting") {
      return jsonResponse({
        files: [{ path: "SKILL.md", contents: skillMarkdown }],
      });
    }
    if (request.url.endsWith("/tests/fixtures/safe_skill/references/guide.md")) {
      return textResponse("# Guide\nDetails.");
    }
    return textResponse("Not Found", 404);
  });

  const service = new SkillsShService({ fetchImpl: fetch });
  const preview = await service.preview({
    source: "nvidia/skillspector",
    skillId: "safe-greeting",
  });
  assert.equal(preview.skillPath, "tests/fixtures/safe_skill");
  assert.equal(preview.name, "safe-greeting");
  assert.equal(preview.markdown.trim(), "# Greeting Skill\n\nHello world.");
  assert.deepEqual(preview.frontmatter, [
    { key: "name", value: "safe-greeting" },
    { key: "description", value: "A simple greeting skill" },
  ]);
  assert.deepEqual(preview.files, ["SKILL.md", "references/guide.md"]);
  assert.equal(
    await service.resolveSkillPath("nvidia/skillspector", SHA, "safe-greeting"),
    "tests/fixtures/safe_skill",
  );

  const sibling = await service.readSkillFile({
    source: "nvidia/skillspector",
    commitSha: SHA,
    skillPath: preview.skillPath,
    filePath: "references/guide.md",
  });
  assert.equal(sibling.content, "# Guide\nDetails.");

  await assert.rejects(
    () =>
      service.readSkillFile({
        source: "nvidia/skillspector",
        commitSha: SHA,
        skillPath: preview.skillPath,
        filePath: "../secret.txt",
      }),
    (error: unknown) => error instanceof SidecarError && error.code === "invalid_request",
  );
});

test("falls back to bounded front matter scan when folder name differs from skillId and snapshot SHA is stale", async () => {
  const currentMarkdown = [
    "---",
    "name: design-taste-frontend",
    "description: Anti-slop frontend skill.",
    "---",
    "",
    "# Taste Skill",
  ].join("\n");
  const staleSnapshotMarkdown = [
    "---",
    "name: design-taste-frontend",
    "description: Older cached snapshot.",
    "---",
    "",
    "# Old Body",
  ].join("\n");

  const { fetch } = recordingFetch((request) => {
    if (request.url === "https://api.github.com/repos/leonxlnx/taste-skill") {
      return jsonResponse({ default_branch: "main" });
    }
    if (request.url === "https://api.github.com/repos/leonxlnx/taste-skill/commits/main") {
      return textResponse(SHA);
    }
    if (request.url.startsWith("https://api.github.com/repos/leonxlnx/taste-skill/git/trees/")) {
      return jsonResponse({
        tree: [
          { path: "tests/fixture/SKILL.md", type: "blob", sha: "1".repeat(40) },
          { path: "skills/taste-skill/SKILL.md", type: "blob", sha: "2".repeat(40) },
          { path: "skills/taste-skill/references/layout.md", type: "blob", sha: "3".repeat(40) },
        ],
      });
    }
    if (
      request.url === "https://skills.sh/api/download/leonxlnx/taste-skill/design-taste-frontend"
    ) {
      return jsonResponse({
        files: [{ path: "SKILL.md", contents: staleSnapshotMarkdown }],
      });
    }
    if (request.url.endsWith("/skills/taste-skill/SKILL.md")) {
      return textResponse(currentMarkdown);
    }
    return textResponse("Not Found", 404);
  });

  const service = new SkillsShService({ fetchImpl: fetch });
  const preview = await service.preview({
    source: "leonxlnx/taste-skill",
    skillId: "design-taste-frontend",
  });
  assert.equal(preview.skillPath, "skills/taste-skill");
  assert.equal(preview.name, "design-taste-frontend");
  assert.equal(preview.description, "Anti-slop frontend skill.");
  assert.deepEqual(preview.files, ["SKILL.md", "references/layout.md"]);

  // Cold service instance without preview cache also resolves skillPath cleanly for install.
  const cold = new SkillsShService({ fetchImpl: fetch });
  assert.equal(
    await cold.resolveSkillPath("leonxlnx/taste-skill", SHA, "design-taste-frontend"),
    "skills/taste-skill",
  );
});

test("prefers non-hidden, non-test skill paths over dot-directories like .agent/skills/*", async () => {
  const markdown = "---\nname: impeccable\ndescription: Design craft.\n---\n# Impeccable\n";
  const { fetch } = recordingFetch((request) => {
    if (request.url === "https://api.github.com/repos/pbakaus/impeccable") {
      return jsonResponse({ default_branch: "main" });
    }
    if (request.url === "https://api.github.com/repos/pbakaus/impeccable/commits/main") {
      return textResponse(SHA);
    }
    if (request.url.startsWith("https://api.github.com/repos/pbakaus/impeccable/git/trees/")) {
      return jsonResponse({
        tree: [
          { path: ".agent/skills/impeccable/SKILL.md", type: "blob", sha: "1".repeat(40) },
          { path: ".agents/skills/impeccable/SKILL.md", type: "blob", sha: "2".repeat(40) },
          { path: "tests/impeccable/SKILL.md", type: "blob", sha: "3".repeat(40) },
          { path: "cursor-plugin/skills/impeccable/SKILL.md", type: "blob", sha: "4".repeat(40) },
          { path: "plugin/skills/impeccable/SKILL.md", type: "blob", sha: "5".repeat(40) },
        ],
      });
    }
    if (request.url.endsWith("/cursor-plugin/skills/impeccable/SKILL.md")) {
      return textResponse(markdown);
    }
    return textResponse("Not Found", 404);
  });

  const service = new SkillsShService({ fetchImpl: fetch });
  const preview = await service.preview({
    source: "pbakaus/impeccable",
    skillId: "impeccable",
  });
  assert.equal(preview.skillPath, "cursor-plugin/skills/impeccable");

  // Still resolves dot-directory skills when no non-hidden path exists.
  const { fetch: dotOnlyFetch } = recordingFetch((request) => {
    if (request.url === "https://api.github.com/repos/acme/dot-only") {
      return jsonResponse({ default_branch: "main" });
    }
    if (request.url === "https://api.github.com/repos/acme/dot-only/commits/main") {
      return textResponse(SHA);
    }
    if (request.url.startsWith("https://api.github.com/repos/acme/dot-only/git/trees/")) {
      return jsonResponse({
        tree: [{ path: ".agents/skills/helper/SKILL.md", type: "blob", sha: "6".repeat(40) }],
      });
    }
    if (request.url.endsWith("/.agents/skills/helper/SKILL.md")) {
      return textResponse("---\nname: helper\ndescription: Dot skill.\n---\nBody");
    }
    return textResponse("Not Found", 404);
  });
  const dotService = new SkillsShService({ fetchImpl: dotOnlyFetch });
  const dotPreview = await dotService.preview({ source: "acme/dot-only", skillId: "helper" });
  assert.equal(dotPreview.skillPath, ".agents/skills/helper");
});
