import path from "node:path";

import { ArchifyWorkspaceRootsResolver } from "./archify/workspaceRoots.ts";
import { LocalEnvironmentResolver, SessionAuthenticator } from "./auth.ts";
import { readConfig } from "./config.ts";
import { DingTalkAgentCatalog, DingTalkAgentSettingsStore } from "./dingtalk/agents.ts";
import { DingTalkDispatcher } from "./dingtalk/dispatch.ts";
import { DingTalkDwsClient } from "./dingtalk/dws/client.ts";
import { DingTalkDwsInstaller } from "./dingtalk/dws/install.ts";
import { DingTalkMentionService } from "./dingtalk/mentions.ts";
import { DingTalkService } from "./dingtalk/service.ts";
import type { DingTalkSettingsView } from "./dingtalk/types.ts";
import { FirecrawlService } from "./firecrawl/service.ts";
import { FsPickerService } from "./fs-picker/service.ts";
import { HostDiskService } from "./host-disk/service.ts";
import { InstructionFilesService } from "./instruction-files/service.ts";
import { JarvisMentionService } from "./jarvis/mentions.ts";
import { JarvisPickerStore } from "./jarvis/pickerStore.ts";
import { JarvisService } from "./jarvis/service.ts";
import { LibraryClipService } from "./library/clipService.ts";
import { LibraryClipTokenStore } from "./library/clipToken.ts";
import { LibraryCrawlService } from "./library/crawlService.ts";
import { HindsightLibraryEngine } from "./library/hindsightLibraryEngine.ts";
import { LibraryMentionService } from "./library/mentions.ts";
import { LibraryStorage } from "./library/storage.ts";
import { MagpieClient, SerialQueue, readMagpieWebKey } from "./magpie.ts";
import { readStrictMagpieLibrarySnapshot } from "./magpieLibrary.ts";
import { HindsightClient } from "./memory/hindsightClient.ts";
import { PageScenarioStore } from "./memory/pageScenarioStore.ts";
import { ProjectMemoryService } from "./memory/projectMemory.ts";
import { RepoEntityLabelsSyncer } from "./memory/repoEntityLabelsSync.ts";
import { MemoryService } from "./memory/service.ts";
import { PromptPredictService } from "./prompt-history/predict.ts";
import { PromptHistoryService } from "./prompt-history/service.ts";
import { GitHubRepositoryFetcher } from "./repos/github.ts";
import { GitLabRepositoryProvider } from "./repos/gitlab.ts";
import { RepositoryService } from "./repos/service.ts";
import { createServer } from "./server.ts";
import { ensureLocalApiToken } from "./shared/localApiToken.ts";
import { Logger } from "./shared/logger.ts";
import { ModelService } from "./shared/modelService.ts";
import { SecretStore } from "./shared/secrets.ts";
import { WorkbenchSettingsStore } from "./shared/settingsStore.ts";
import { Installer } from "./skills/installer.ts";
import { SkillsShService } from "./skills/skills-sh.ts";
import { OpenCliConversationService } from "./opencli/conversations.ts";
import { SlackClient } from "./slack/client.ts";
import { SlackConfigStore } from "./slack/configStore.ts";
import { SlackMentionService } from "./slack/mentions.ts";
import { OpenCliSlackSender } from "./slack/opencliSender.ts";
import { SlackService } from "./slack/service.ts";
import { ReadOnlyRelationWorker, serveReadOnlyWorker } from "./state/readOnlyWorker.ts";
import {
  describeTargets,
  readMagpieLibrarySnapshot,
  type MagpieLibrarySnapshot,
} from "./skills/targets.ts";
import { isRecord } from "./util.ts";
import { AntigravitySkillsSyncService } from "./tools/antigravitySkillsSync.ts";
import { McpSchemaService } from "./tools/mcpSchemas.ts";
import { ToolSearchService } from "./tools/search.ts";
import { SiliconFlowToolClient } from "./tools/siliconflowClient.ts";
import { LocalSkillDetailService } from "./tools/skillDetails.ts";
import { WorktreeAddBranchService } from "./worktree/addBranch.ts";
import { WorktreeSafetyService } from "./worktree/safetyService.ts";
import { WorktreeRemovalService } from "./worktree/service.ts";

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

const magpieWrites = new SerialQueue();
const installer = new Installer({
  skills,
  magpie,
  magpieWrites,
  readLibrary: readLibrarySnapshot,
  resolveTarget: resolveTargets,
  homeDir: config.homeDir,
});
const threadLaunchRelations = new ReadOnlyRelationWorker(config.t3DatabasePath);
const logger = new Logger(config.workbenchDataDir);
const secrets = new SecretStore(config.workbenchDataDir);
const localApiToken = await ensureLocalApiToken(secrets, logger);
const settingsStore = new WorkbenchSettingsStore(config.workbenchDataDir);
const modelService = new ModelService({
  secrets,
  logger,
  getSettings: () => settingsStore.read(),
  updateSettings: (patch) => settingsStore.update(patch),
  ...(config.geminiTestOrigin ? { getTestOrigin: async () => config.geminiTestOrigin } : {}),
});
const hindsightClient = new HindsightClient({
  configPath: config.hindsightConfigPath,
  apiUrl: config.hindsightApiUrl,
  apiToken: config.hindsightApiToken,
  homeDir: config.homeDir,
});
const memoryService = new MemoryService({
  hindsight: hindsightClient,
  logger,
});
const pageScenarioStore = new PageScenarioStore({
  dataDir: config.workbenchDataDir,
});
const repoLabelsSyncer = new RepoEntityLabelsSyncer({
  configPath: config.hindsightConfigPath,
  homeDir: config.homeDir,
  t3StateDir: config.t3StateDir,
  databasePath: config.t3DatabasePath,
  hindsight: hindsightClient,
  logger,
});
const projectMemoryService = new ProjectMemoryService({
  configPath: config.hindsightConfigPath,
  homeDir: config.homeDir,
  t3StateDir: config.t3StateDir,
  t3DatabasePath: config.t3DatabasePath,
  hindsight: hindsightClient,
  pageScenarioStore,
  logger,
  repoLabelsSyncer,
});
const githubRepoFetcher = new GitHubRepositoryFetcher({
  githubToken: config.githubToken,
  timeoutMs: Math.max(config.fetchTimeoutMs, 20_000),
});
const gitlabRepoProvider = new GitLabRepositoryProvider({
  dataDir: config.workbenchDataDir,
  homeDir: config.homeDir,
  secrets,
  logger,
  getSettings: async () => {
    const s = await settingsStore.read();
    return { baseUrl: s.gitlabBaseUrl, sshHost: s.gitlabSshHost };
  },
  timeoutMs: Math.max(config.fetchTimeoutMs, 20_000),
});
const repositoryService = new RepositoryService({
  github: githubRepoFetcher,
  gitlab: gitlabRepoProvider,
  settingsStore,
  logger,
});
const jarvisService = new JarvisService({
  dataDir: config.workbenchDataDir,
  logger,
  modelService,
  getSettings: () => settingsStore.read(),
});
const jarvisMentions = new JarvisMentionService({
  cli: jarvisService.cli,
  service: jarvisService,
});
const jarvisPickerStore = new JarvisPickerStore(config.workbenchDataDir);

const readDingTalkSettings = async (): Promise<DingTalkSettingsView> => {
  const s = await settingsStore.read();
  return {
    dwsVersion: s.dingtalkDwsVersion,
    dwsDownloadUrl: s.dingtalkDwsDownloadUrl,
    dwsSha256: s.dingtalkDwsSha256,
    dwsChecksumsUrl: s.dingtalkDwsChecksumsUrl,
    dwsExecutable: s.dingtalkDwsExecutable,
    home: s.dingtalkHome ?? config.homeDir,
    codexHome: s.dingtalkCodexHome ?? process.env.CODEX_HOME ?? path.join(config.homeDir, ".codex"),
  };
};
const dingtalkInstaller = new DingTalkDwsInstaller({
  dataDir: config.workbenchDataDir,
  logger,
  getSettings: readDingTalkSettings,
});
const dingtalkClient = new DingTalkDwsClient({
  dataDir: config.workbenchDataDir,
  logger,
  getSettings: readDingTalkSettings,
  installer: dingtalkInstaller,
});
const dingtalkService = new DingTalkService({
  logger,
  client: dingtalkClient,
  installer: dingtalkInstaller,
  dataDir: config.workbenchDataDir,
});
const dingtalkAgentSettings = new DingTalkAgentSettingsStore(config.workbenchDataDir);
const dingtalkAgentCatalog = new DingTalkAgentCatalog({
  getSettings: readDingTalkSettings,
  magpie,
  logger,
});
const firecrawlService = new FirecrawlService({
  homeDir: config.homeDir,
});
const libraryStorage = new LibraryStorage({
  libraryDir: config.libraryDir ?? path.join(config.workbenchDataDir, "library"),
  t3StateDir: config.t3StateDir,
  t3DatabasePath: config.t3DatabasePath,
});
let libraryCrawlService: LibraryCrawlService | null = null;
const libraryRunner = new HindsightLibraryEngine({
  storage: libraryStorage,
  hindsight: hindsightClient,
  ...(config.libraryKnowledgeBankId ? { bankId: config.libraryKnowledgeBankId } : {}),
  getActiveCrawlJobs: () => libraryCrawlService?.activeJobCount() ?? 0,
});
libraryCrawlService = new LibraryCrawlService({
  storage: libraryStorage,
  runner: libraryRunner,
  firecrawl: firecrawlService,
});
const libraryMentions = new LibraryMentionService({
  storage: libraryStorage,
});
const libraryClipService = new LibraryClipService({
  storage: libraryStorage,
  runner: libraryRunner,
  firecrawl: firecrawlService,
});
const libraryClipToken = new LibraryClipTokenStore({
  secrets,
  logger,
});
const archifyWorkspaceRoots = new ArchifyWorkspaceRootsResolver({
  projectWorkspaces: threadLaunchRelations,
});
const slackConfigStore = new SlackConfigStore({
  dataDir: config.workbenchDataDir,
  secrets,
  logger,
});
const slackClient = new SlackClient({
  timeoutMs: Math.max(config.fetchTimeoutMs, 15_000),
  logger,
});
const slackBrowserSender =
  config.slackOpenCliDaemonUrl || config.slackOpenCliSshHost
    ? new OpenCliSlackSender({
        ...(config.slackOpenCliDaemonUrl ? { daemonUrl: config.slackOpenCliDaemonUrl } : {}),
        ...(config.slackOpenCliSshHost ? { sshHost: config.slackOpenCliSshHost } : {}),
        ...(config.slackOpenCliBin ? { opencliBin: config.slackOpenCliBin } : {}),
        ...(config.slackOpenCliTimeoutMs ? { timeoutMs: config.slackOpenCliTimeoutMs } : {}),
        controlDir: path.join(config.workbenchDataDir, "ssh-ctl"),
        logger,
      })
    : undefined;
const slackService = new SlackService({
  configStore: slackConfigStore,
  client: slackClient,
  ...(slackBrowserSender ? { browserSender: slackBrowserSender } : {}),
  libraryStorage,
  libraryEngine: libraryRunner,
  logger,
});
const openCliConversations = new OpenCliConversationService({
  ...(config.slackOpenCliDaemonUrl ? { daemonUrl: config.slackOpenCliDaemonUrl } : {}),
  ...(config.slackOpenCliSshHost ? { sshHost: config.slackOpenCliSshHost } : {}),
  ...(config.slackOpenCliBin ? { opencliBin: config.slackOpenCliBin } : {}),
  ...(config.slackOpenCliTimeoutMs ? { timeoutMs: config.slackOpenCliTimeoutMs } : {}),
  controlDir: path.join(config.workbenchDataDir, "ssh-ctl"),
  logger,
});
const slackMentions = new SlackMentionService({
  reader: slackService,
});
const dingtalkDispatcher = new DingTalkDispatcher({
  service: dingtalkService,
  settings: dingtalkAgentSettings,
  agents: dingtalkAgentCatalog,
  model: modelService,
  client: dingtalkClient,
  progressReader: threadLaunchRelations,
  firecrawl: firecrawlService,
  logger,
  dataDir: config.workbenchDataDir,
  getWebPublicUrl: async () => (await settingsStore.read()).webPublicUrl,
});
const dingtalkMentions = new DingTalkMentionService({
  service: dingtalkService,
  client: dingtalkClient,
  getDwsCommand: async () => (await dingtalkClient.executable()) ?? "dws",
});
const worktreeRemovalService = new WorktreeRemovalService({
  databasePath: config.t3DatabasePath,
  workbenchDataDir: config.workbenchDataDir,
});
const worktreeAddBranchService = new WorktreeAddBranchService({
  databasePath: config.t3DatabasePath,
});
const worktreeSafetyService = new WorktreeSafetyService({
  databasePath: config.t3DatabasePath,
});
const fsPickerService = new FsPickerService({
  homeDir: config.homeDir,
  modelService,
  logger,
});
const instructionFilesService = new InstructionFilesService({
  homeDir: config.homeDir,
  workbenchDataDir: config.workbenchDataDir,
  modelService,
  logger,
});
const hostDiskService = new HostDiskService({
  t3StateDir: config.t3StateDir,
  homeDir: config.homeDir,
});
const promptHistoryService = new PromptHistoryService({
  databasePath: config.t3DatabasePath,
});
const promptPredictService = new PromptPredictService({
  databasePath: config.t3DatabasePath,
  promptHistory: promptHistoryService,
  modelService,
  logger,
});
const mcpSchemaService = new McpSchemaService({
  homeDir: config.homeDir,
  t3StateDir: config.t3StateDir,
  workbenchDataDir: config.workbenchDataDir,
  logger,
});
const localSkillDetailService = new LocalSkillDetailService({
  homeDir: config.homeDir,
  t3StateDir: config.t3StateDir,
  workbenchDataDir: config.workbenchDataDir,
  modelService,
  logger,
});
const antigravitySkillsSyncService = new AntigravitySkillsSyncService({
  t3StateDir: config.t3StateDir,
  workbenchDataDir: config.workbenchDataDir,
  homeDir: config.homeDir,
  projectWorkspaces: threadLaunchRelations,
  logger: (message) => {
    void logger.warn("tools.antigravity_skills_sync", { message });
  },
});
const siliconflowToolClient = new SiliconFlowToolClient({
  hindsightEnvPath: config.hindsightEnvPath,
  homeDir: config.homeDir,
  apiKey: config.siliconflowApiKey,
  baseUrl: config.siliconflowBaseUrl,
  embeddingModel: config.siliconflowEmbeddingModel,
  rerankModel: config.siliconflowRerankModel,
  logger,
});
const toolSearchService = new ToolSearchService({
  workbenchDataDir: config.workbenchDataDir,
  mcpSchemas: mcpSchemaService,
  siliconflow: siliconflowToolClient,
  modelService,
  getCachedTranslation: (text) => localSkillDetailService.getCachedDescriptionTranslation(text),
  logger,
});

const server = createServer({
  config,
  skills,
  installer,
  auth,
  localEnvironment,
  resolveTargets,
  threadLaunchRelations,
  settingsStore,
  modelService,
  localApiToken,
  jarvis: {
    service: jarvisService,
    mentions: jarvisMentions,
    pickerStore: jarvisPickerStore,
  },
  dingtalk: {
    installer: dingtalkInstaller,
    client: dingtalkClient,
    service: dingtalkService,
    agentSettings: dingtalkAgentSettings,
    agentCatalog: dingtalkAgentCatalog,
    dispatcher: dingtalkDispatcher,
    mentions: dingtalkMentions,
  },
  memory: memoryService,
  projectMemory: projectMemoryService,
  repos: repositoryService,
  worktree: worktreeRemovalService,
  worktreeAddBranch: worktreeAddBranchService,
  worktreeSafety: worktreeSafetyService,
  fsPicker: fsPickerService,
  instructionFiles: instructionFilesService,
  firecrawl: firecrawlService,
  library: {
    storage: libraryStorage,
    runner: libraryRunner,
    crawl: libraryCrawlService,
    mentions: libraryMentions,
    clip: libraryClipService,
    clipToken: libraryClipToken,
    archifyWorkspaceRoots,
  },
  archify: {
    workspaceRoots: archifyWorkspaceRoots,
    libraryStorage,
  },
  slack: {
    service: slackService,
    mentions: slackMentions,
  },
  opencli: {
    conversations: openCliConversations,
  },
  hostDisk: hostDiskService,
  promptPredict: promptPredictService,
  tools: {
    mcpSchemas: mcpSchemaService,
    search: toolSearchService,
    skillDetails: localSkillDetailService,
    antigravitySkillsSync: antigravitySkillsSyncService,
  },
});

server.listen(config.port, config.host, () => {
  process.stdout.write(
    `workbench-sidecar listening on http://${config.host}:${String(config.port)}\n`,
  );
  void dingtalkService.warmUp();
  void dingtalkDispatcher.recover();
  jarvisService.warmUpProjects();
  void modelService.warmUp();
  void promptHistoryService.getIndex().catch(() => undefined);
  repoLabelsSyncer.start();
});

const shutdown = (signal: NodeJS.Signals) => {
  process.stdout.write(`workbench-sidecar stopping (${signal})\n`);
  repoLabelsSyncer.stop();
  repositoryService.dispose();
  jarvisMentions.dispose();
  jarvisService.dispose();
  dingtalkMentions.dispose();
  dingtalkDispatcher.dispose();
  libraryCrawlService.dispose();
  libraryRunner.dispose();
  promptHistoryService.close();
  server.close(async () => {
    await Promise.all([
      dingtalkService.dispose(),
      dingtalkClient.dispose(),
      threadLaunchRelations.close(),
      logger.close(),
    ]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
