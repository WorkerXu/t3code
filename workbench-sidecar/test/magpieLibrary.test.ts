import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SidecarError } from "../src/errors.ts";
import { MagpieClient } from "../src/magpie.ts";
import { mergeMagpieLibrary, readStrictMagpieLibrarySnapshot } from "../src/magpieLibrary.ts";
import { Installer, type InstallResult, type TargetMode } from "../src/skills/installer.ts";
import type { SerialQueue } from "../src/magpie.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { MagpieLibrarySnapshot, TargetDescription } from "../src/skills/targets.ts";
import { readMagpieLibrarySnapshot } from "../src/skills/targets.ts";

const SHA = "d".repeat(40);
const KEY = "0123456789abcdef0123456789abcdef";

function fakeSkills(skillPath = "pdf"): SkillsShService {
  return {
    preview: async () => ({
      name: "pdf",
      source: "anthropics/skills",
      description: "Fills PDF forms.",
      contentPreview: "Read a PDF.",
      repoUrl: "https://github.com/anthropics/skills",
      commitSha: SHA,
      archiveUrl: `https://codeload.github.com/anthropics/skills/tar.gz/${SHA}`,
      skillPath,
    }),
  } as unknown as SkillsShService;
}

function magpieTarget(): TargetDescription {
  return {
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/tmp/unused",
    magpie: {
      available: true,
      sharedMode: false,
      agentId: "codex",
      libraryDir: "/tmp/workbench-library",
      routerEnabled: false,
    },
  };
}

function installInput(skillPathMode: TargetMode = "magpie") {
  return {
    environmentId: "env-local",
    instanceId: "codex",
    targetMode: skillPathMode,
    source: "anthropics/skills",
    skillId: "pdf",
    commitSha: SHA,
    resolution: "overwrite" as const,
  };
}

function makeInstaller(input: {
  readonly library: MagpieLibrarySnapshot;
  readonly skillPath?: string;
}): { installer: Installer; calls: { path: string; body: unknown }[] } {
  const calls: { path: string; body: unknown }[] = [];
  const installer = new Installer({
    skills: fakeSkills(input.skillPath ?? "pdf"),
    magpie: {
      call: async (callPath: string, body: unknown) => {
        calls.push({ path: callPath, body });
        return {};
      },
    } as unknown as MagpieClient,
    magpieWrites: { run: (task: () => Promise<unknown>) => task() } as unknown as SerialQueue,
    readLibrary: async () => input.library,
    resolveTarget: async () => magpieTarget(),
  });
  return { installer, calls };
}

test("enriches live string sources with the disk structured source by name", () => {
  const merged = mergeMagpieLibrary(
    {
      dir: "/tmp/library",
      sharedSkills: false,
      skillRouter: false,
      skills: [
        {
          name: "pdf",
          kind: "github",
          source: "anthropics/skills",
          agents: ["codex"],
        },
      ],
    },
    {
      sharedSkills: true,
      skillRouter: true,
      agents: ["stale"],
      skills: [
        {
          name: "pdf",
          source: { kind: "github", repo: "anthropics/skills", path: "pdf" },
        },
      ],
    },
  );
  // Live rows stay authoritative for shared mode, routing, and agent lists.
  assert.equal(merged.sharedSkills, false);
  assert.equal(merged.skillRouter, false);
  assert.equal(merged.agents, undefined);
  assert.deepEqual(merged.skills, [
    {
      name: "pdf",
      kind: "github",
      source: { kind: "github", repo: "anthropics/skills", path: "pdf" },
      agents: ["codex"],
    },
  ]);
});

test("keeps live instructions authoritative while enriching missing live instructions from disk", () => {
  const fromDisk = mergeMagpieLibrary(
    { dir: "/tmp/library", sharedSkills: false, skills: [] },
    { instructions: { agents: ["agy", "claude", "codex"] }, skills: [] },
  );
  assert.deepEqual(fromDisk.instructions, { agents: ["agy", "claude", "codex"] });

  const liveWins = mergeMagpieLibrary(
    {
      dir: "/tmp/library",
      sharedSkills: false,
      instructions: { agents: [{ agent: "codex", on: true }] },
      skills: [],
    },
    { instructions: { agents: ["agy", "claude", "codex"] }, skills: [] },
  );
  assert.deepEqual(liveWins.instructions, { agents: [{ agent: "codex", on: true }] });
});

test("recognizes a live string source and a disk structured source as the same skill", async () => {
  const library = mergeMagpieLibrary(
    {
      dir: "/tmp/workbench-library",
      sharedSkills: false,
      skillRouter: false,
      skills: [{ name: "pdf", kind: "github", source: "anthropics/skills" }],
    },
    {
      skills: [
        {
          name: "pdf",
          source: { kind: "github", repo: "anthropics/skills", path: "pdf" },
        },
      ],
    },
  );
  const { installer, calls } = makeInstaller({ library: { kind: "ok", library } });
  const result = (await installer.install(installInput())) as InstallResult;
  assert.equal(result.status, "overwritten");
  assert.deepEqual(
    calls.map((call) => call.path),
    ["/api/library/skills/update", "/api/library/skills/agents"],
  );
});

test("keeps subpath comparison case-sensitive when merging sources", async () => {
  const library = mergeMagpieLibrary(
    {
      dir: "/tmp/workbench-library",
      sharedSkills: false,
      skills: [{ name: "pdf", kind: "github", source: "anthropics/skills" }],
    },
    {
      skills: [
        {
          name: "pdf",
          source: { kind: "github", repo: "anthropics/skills", path: "PDF" },
        },
      ],
    },
  );
  const { installer, calls } = makeInstaller({ library: { kind: "ok", library } });
  await assert.rejects(
    () => installer.install(installInput()),
    (error: unknown) => error instanceof SidecarError && error.code === "overwrite_blocked",
  );
  assert.deepEqual(calls, []);
});

test("a live string source without a disk manifest still matches by skill name", async () => {
  const { installer, calls } = makeInstaller({
    library: {
      kind: "ok",
      library: {
        dir: "/tmp/workbench-library",
        sharedSkills: false,
        skills: [{ name: "pdf", kind: "github", source: "anthropics/skills" }],
      },
    },
  });
  assert.equal((await installer.install(installInput())).status, "overwritten");
  assert.equal(calls.length, 2);
});

test("a redirected live library read fails closed with zero Magpie writes", async () => {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-magpie-strict-"));
  const libraryDir = path.join(configDir, "library");
  await fs.mkdir(libraryDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "library.json"),
    JSON.stringify({
      skills: [{ name: "pdf", source: { kind: "github", repo: "anthropics/skills", path: "pdf" } }],
    }),
    "utf8",
  );
  const magpieServer = http.createServer((request, response) => {
    if (request.url?.startsWith("/?k=") === true) {
      response.writeHead(303, {
        location: "/",
        "set-cookie": "magpie_web=session-value; Path=/",
      });
      response.end("ok");
      return;
    }
    if (request.url === "/api/library") {
      response.writeHead(303, { location: "/" });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
  const address = magpieServer.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  let writes = 0;
  try {
    const client = new MagpieClient({
      baseUrl: `http://127.0.0.1:${String(port)}`,
      getWebKey: async () => KEY,
    });
    const readLibrary = () =>
      readStrictMagpieLibrarySnapshot({
        readLive: () => client.get("/api/library"),
        readDisk: () => readMagpieLibrarySnapshot({ configDir, libraryDir }),
      });
    const installer = new Installer({
      skills: fakeSkills(),
      magpie: {
        get: (pathname: string) => client.get(pathname),
        call: async (pathname: string, body: unknown) => {
          writes += 1;
          return client.call(pathname, body);
        },
      } as unknown as MagpieClient,
      magpieWrites: { run: (task: () => Promise<unknown>) => task() } as unknown as SerialQueue,
      readLibrary,
      resolveTarget: async () => magpieTarget(),
    });
    await assert.rejects(
      () => installer.install(installInput()),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.code === "magpie_redirect_refused" &&
        error.status === 502,
    );
    assert.equal(writes, 0);
  } finally {
    await new Promise<void>((resolve) => magpieServer.close(() => resolve()));
    await fs.rm(configDir, { recursive: true, force: true });
  }
});

test("an incomplete 200 live library fails closed with zero Magpie writes", async () => {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-magpie-incomplete-"));
  const libraryDir = path.join(configDir, "library");
  await fs.mkdir(libraryDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "library.json"),
    JSON.stringify({
      skills: [{ name: "pdf", source: { kind: "github", repo: "anthropics/skills", path: "pdf" } }],
    }),
    "utf8",
  );
  const magpieServer = http.createServer((request, response) => {
    if (request.url?.startsWith("/?k=") === true) {
      response.writeHead(303, {
        location: "/",
        "set-cookie": "magpie_web=session-value; Path=/",
      });
      response.end("ok");
      return;
    }
    if (request.url === "/api/library") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
  const address = magpieServer.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  let writes = 0;
  try {
    const client = new MagpieClient({
      baseUrl: `http://127.0.0.1:${String(port)}`,
      getWebKey: async () => KEY,
    });
    const installer = new Installer({
      skills: fakeSkills(),
      magpie: {
        get: (pathname: string) => client.get(pathname),
        call: async (pathname: string, body: unknown) => {
          writes += 1;
          return client.call(pathname, body);
        },
      } as unknown as MagpieClient,
      magpieWrites: { run: (task: () => Promise<unknown>) => task() } as unknown as SerialQueue,
      readLibrary: () =>
        readStrictMagpieLibrarySnapshot({
          readLive: () => client.get("/api/library"),
          readDisk: () => readMagpieLibrarySnapshot({ configDir, libraryDir }),
        }),
      resolveTarget: async () => magpieTarget(),
    });
    await assert.rejects(
      () => installer.install(installInput()),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.code === "magpie_invalid_response" &&
        error.status === 502,
    );
    assert.equal(writes, 0);
  } finally {
    await new Promise<void>((resolve) => magpieServer.close(() => resolve()));
    await fs.rm(configDir, { recursive: true, force: true });
  }
});

test("the strict snapshot rejects a live library without skills or shared mode", async () => {
  for (const live of [
    {},
    { skills: [] },
    { sharedSkills: false },
    { skills: [], sharedSkills: 1 },
  ]) {
    await assert.rejects(
      () =>
        readStrictMagpieLibrarySnapshot({
          readLive: async () => live,
          readDisk: async () => ({
            kind: "ok",
            library: { skills: [{ name: "pdf" }], sharedSkills: false },
          }),
        }),
      (error: unknown) =>
        error instanceof SidecarError &&
        error.code === "magpie_invalid_response" &&
        error.status === 502,
    );
  }
});

test("a missing disk manifest cannot authorize a write when the live read fails", async () => {
  await assert.rejects(
    () =>
      readStrictMagpieLibrarySnapshot({
        readLive: async () => {
          throw new SidecarError("magpie_unreachable", "offline", 502);
        },
        readDisk: async () => ({ kind: "missing" }),
      }),
    (error: unknown) => error instanceof SidecarError && error.status === 502,
  );
});
