import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SHA = "c".repeat(40);

let tempRoot: string;
let bundlePath: string;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-compiled-"));
  bundlePath = path.join(tempRoot, "sidecar.mjs");
  await build({
    entryPoints: [path.join(packageRoot, "src/index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["onnxruntime-node"],
    outfile: bundlePath,
    logLevel: "silent",
  });
});

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

function waitForListening(child: ChildProcess, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      if (!chunk.toString("utf8").includes(`:${String(port)}`)) return;
      cleanup();
      resolve();
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`The compiled sidecar exited before listening (${String(code)}).`));
    };
    const cleanup = () => {
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
  });
}

async function withCompiledSidecar(
  input: { readonly t3ServerOrigin: string },
  run: (target: { readonly port: number; readonly homeDir: string }) => Promise<void>,
): Promise<void> {
  const port = await freePort();
  const stateDir = path.join(tempRoot, `state-${String(port)}`);
  const homeDir = path.join(tempRoot, `home-${String(port)}`);
  const workbenchDir = path.join(tempRoot, `workbench-${String(port)}`);
  const magpieDir = path.join(tempRoot, `magpie-${String(port)}`);
  await fs.mkdir(homeDir, { recursive: true });
  const child = spawn(process.execPath, [bundlePath], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      T3_SERVER_ORIGIN: input.t3ServerOrigin,
      T3_STATE_DIR: stateDir,
      WORKBENCH_DATA_DIR: workbenchDir,
      HOME: homeDir,
      MAGPIE_CONFIG_DIR: magpieDir,
      MAGPIE_LIBRARY_DIR: path.join(magpieDir, "library"),
      WORKBENCH_TRUSTED_PROXY_PROTO: "1",
      SIDECAR_FETCH_TIMEOUT_MS: "2000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForListening(child, port);
    await run({ port, homeDir });
  } finally {
    child.kill("SIGTERM");
    await waitForExit(child);
  }
}

function installRequest(
  port: number,
  headers: Readonly<Record<string, string>>,
): Promise<{ readonly status: number | undefined; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      environmentId: "env-local",
      instanceId: "codex",
      targetMode: "agent",
      source: "anthropics/skills",
      skillId: "pdf",
      commitSha: SHA,
      resolution: "ask",
    });
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/workbench/skills/install",
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "t3=good",
          ...headers,
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode, body: text }));
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

function assertOriginRefused(response: {
  readonly status: number | undefined;
  readonly body: string;
}): void {
  assert.equal(response.status, 403);
  assert.equal(
    (JSON.parse(response.body) as { error: { code: string } }).error.code,
    "origin_refused",
  );
}

test("the compiled sidecar cannot mint http for a Host on https :443", async () => {
  await withCompiledSidecar({ t3ServerOrigin: "http://example.com" }, async ({ port, homeDir }) => {
    const response = await installRequest(port, {
      host: "example.com:443",
      origin: "http://example.com",
      "x-forwarded-proto": "https",
    });
    assertOriginRefused(response);
    // The request never reached the installer, so nothing was written.
    assert.deepEqual(await fs.readdir(homeDir), []);
  });
});

test("the compiled sidecar cannot mint https for a Host on http :80", async () => {
  await withCompiledSidecar(
    { t3ServerOrigin: "https://example.com" },
    async ({ port, homeDir }) => {
      const response = await installRequest(port, {
        host: "example.com:80",
        origin: "https://example.com",
        "x-forwarded-proto": "http",
      });
      assertOriginRefused(response);
      assert.deepEqual(await fs.readdir(homeDir), []);
    },
  );
});
