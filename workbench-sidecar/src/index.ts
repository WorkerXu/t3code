import { LocalEnvironmentResolver, SessionAuthenticator } from "./auth.ts";
import { readConfig } from "./config.ts";
import { MagpieClient, SerialQueue, readMagpieWebKey } from "./magpie.ts";
import { readStrictMagpieLibrarySnapshot } from "./magpieLibrary.ts";
import { createServer } from "./server.ts";
import { Installer } from "./skills/installer.ts";
import { SkillsShService } from "./skills/skills-sh.ts";
import { ReadOnlyRelationWorker, serveReadOnlyWorker } from "./state/readOnlyWorker.ts";
import {
  describeTargets,
  readMagpieLibrarySnapshot,
  type MagpieLibrarySnapshot,
} from "./skills/targets.ts";
import { isRecord } from "./util.ts";

if (process.argv[2] === "--read-thread-launches") {
  if (!process.send || !process.argv[3]) process.exit(1);
  await serveReadOnlyWorker(process.argv[3]);
  process.exit(0);
}

const config = readConfig();
const localEnvironment = new LocalEnvironmentResolver({
  origin: config.t3ServerOrigin,
  timeoutMs: config.fetchTimeoutMs,
});
const auth = new SessionAuthenticator({
  origin: config.t3ServerOrigin,
  timeoutMs: config.fetchTimeoutMs,
});
const skills = new SkillsShService({
  timeoutMs: config.fetchTimeoutMs,
  githubToken: config.githubToken,
});
const magpie = new MagpieClient({
  baseUrl: config.magpieBaseUrl,
  getWebKey: () => readMagpieWebKey({ processEnv: process.env }),
  timeoutMs: config.fetchTimeoutMs,
});

const readLiveMagpieLibrary = async (): Promise<Readonly<Record<string, unknown>> | null> => {
  try {
    const value = await magpie.get("/api/library");
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
};

let targetLiveCache: {
  readonly at: number;
  readonly value: Promise<Readonly<Record<string, unknown>> | null>;
} | null = null;

const readLiveMagpieLibraryForTargets = (): Promise<Readonly<Record<string, unknown>> | null> => {
  const now = Date.now();
  if (targetLiveCache !== null && now - targetLiveCache.at < 10_000) return targetLiveCache.value;
  const value = readLiveMagpieLibrary();
  targetLiveCache = { at: now, value };
  return value;
};

// Writes re-read the live library first so a stale or missing file can never
// authorize a write Magpie would refuse.
const readLibrarySnapshot = (): Promise<MagpieLibrarySnapshot> =>
  readStrictMagpieLibrarySnapshot({
    readLive: () => magpie.get("/api/library"),
    readDisk: () =>
      readMagpieLibrarySnapshot({
        configDir: config.magpieConfigDir,
        libraryDir: config.magpieLibraryDir,
      }),
  });

const resolveTargets = async (environmentId: string, instanceId: string) =>
  describeTargets({
    environmentId,
    instanceId,
    localEnvironmentId: await localEnvironment.get(),
    stateDir: config.t3StateDir,
    homeDir: config.homeDir,
    magpieConfigDir: config.magpieConfigDir,
    magpieLibraryDir: config.magpieLibraryDir,
    allowMagpie: true,
    readLibrary: async () => {
      const live = await readLiveMagpieLibraryForTargets();
      if (live !== null) return { kind: "ok" as const, library: live };
      return readMagpieLibrarySnapshot({
        configDir: config.magpieConfigDir,
        libraryDir: config.magpieLibraryDir,
      });
    },
  });

const installer = new Installer({
  skills,
  magpie,
  magpieWrites: new SerialQueue(),
  readLibrary: readLibrarySnapshot,
  resolveTarget: resolveTargets,
});
const threadLaunchRelations = new ReadOnlyRelationWorker(config.t3DatabasePath);

const server = createServer({
  config,
  skills,
  installer,
  auth,
  localEnvironment,
  resolveTargets,
  threadLaunchRelations,
});

server.listen(config.port, config.host, () => {
  process.stdout.write(
    `workbench-sidecar listening on http://${config.host}:${String(config.port)}\n`,
  );
});

const shutdown = (signal: NodeJS.Signals) => {
  process.stdout.write(`workbench-sidecar stopping (${signal})\n`);
  server.close(async () => {
    await threadLaunchRelations.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
