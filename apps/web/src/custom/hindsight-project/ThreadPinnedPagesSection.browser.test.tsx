import "~/index.css";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import type { ComposerFileAttachment } from "../../composerDraftStore";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import type { SelectedMemoryItem } from "../memory-assist/memoryAssistStore";
import { clearMemoryBankOptionsCache } from "../memory-assist/useMemoryBankOptions";
import { expandWorkbenchMentionsForSend } from "../workbench-mentions/expandWorkbenchMentionsForSend";
import type {
  HydratedThreadPinnedKnowledgeItemData,
  ProjectCustomFolderNodeData,
  ProjectCustomTreeNodeData,
  ProjectMemoryStatusData,
  ThreadPinnedKnowledgeItemRefData,
} from "./api";
import { ComposerAutoPageSearchToggleButton } from "./ComposerAutoPageSearchToggleButton";
import { renderCustomUserMessageContextChip } from "./KnowledgeContextChip";
import {
  appendKnowledgeContextReferences,
  buildKnowledgeGuideContextRecord,
  buildSelectedMemoryContextRecords,
} from "./knowledgeContextRecords";
import { ProjectHindsightMemorySettings } from "./ProjectHindsightMemorySettings";
import {
  clearThreadAutoPageSearch,
  commitThreadPinnedPagesInjection,
  prepareThreadPinnedPagesContextForSend,
} from "./threadPinnedPagesSend";
import { ThreadPinnedPagesSection } from "./ThreadPinnedPagesSection";
import { useThreadPinnedPagesStore } from "./threadPinnedPagesStore";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const THREAD_ID = ThreadId.make("thread-pinned-1");

const uploadMocks = vi.hoisted(() => ({
  localEnvId: "env-local",
  started: [] as ComposerFileAttachment[],
  released: [] as string[],
  shouldFailUpload: false,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (uploadMocks.localEnvId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock(import("../../rpc/atomRegistry"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    appAtomRegistry: {
      ...actual.appAtomRegistry,
      get: (atom: unknown) =>
        atom === localEnvironmentIdAtom
          ? (uploadMocks.localEnvId as never)
          : actual.appAtomRegistry.get(atom as never),
    },
  };
});

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: uploadMocks.localEnvId,
        connection: { phase: "connected" },
      },
    ],
  })) as never,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    startAttachmentUpload: ((input: { image: ComposerFileAttachment }) => {
      uploadMocks.started.push(input.image);
    }) as never,
    awaitAttachmentUploads: (async () => undefined) as never,
    getUploadedAttachments: ((input: { images: readonly ComposerFileAttachment[] }) => {
      if (uploadMocks.shouldFailUpload) return null;
      return input.images.map((image, idx) => ({
        type: "file" as const,
        id: `uploaded-${String(idx)}`,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      }));
    }) as never,
    releaseAttachmentUpload: ((id: string) => {
      uploadMocks.released.push(id);
    }) as never,
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeMember(): SidebarProjectGroupMember {
  return {
    id: ProjectId.make("proj-1"),
    environmentId: LOCAL_ENV_ID,
    physicalProjectKey: "env-local:/work/agent",
    name: "agent",
    workspaceRoot: "/work/agent",
    isScratch: false,
    trackedFolders: [],
  } as unknown as SidebarProjectGroupMember;
}

function makeStatus(overrides: Partial<ProjectMemoryStatusData> = {}): ProjectMemoryStatusData {
  return {
    workspaceRoot: "/work/agent",
    isScratch: false,
    bound: true,
    bankId: "主工作区",
    defaultBankId: "coding-agent::agent",
    worktreePath: "/home/test/.t3/worktrees/agent",
    worktreeMapped: true,
    retainTags: ["project:{gitProject}"],
    hasExternalFolders: false,
    externalFolderPaths: [],
    ...overrides,
  };
}

interface MockPage {
  id: string;
  mentalModelId: string | null;
  name: string;
  parentId: string | null;
  sourceQuery: string;
  consultScenario: string;
  globalConsult: boolean;
  body: string;
}

interface MockFolder {
  id: string;
  name: string;
  parentId: string | null;
  consultScenario: string;
  globalConsult: boolean;
}

function stubPinnedPagesBackend(
  options: {
    readonly bound?: boolean;
    readonly folders?: readonly MockFolder[];
    readonly pages?: readonly MockPage[];
    readonly defaultPinned?: readonly ThreadPinnedKnowledgeItemRefData[];
    readonly initialThreadItems?: readonly ThreadPinnedKnowledgeItemRefData[];
    readonly initialThreadItemsByThread?: Readonly<
      Record<string, readonly ThreadPinnedKnowledgeItemRefData[]>
    >;
    readonly initialLastInjectedSignature?: string | null;
    readonly initialLastInjectedCompactionId?: string | null;
    readonly prepareShouldFail?: boolean;
  } = {},
) {
  const bound = options.bound ?? true;
  const bankId = bound ? "主工作区" : null;
  const folders: MockFolder[] = [...(options.folders ?? [])];
  const pages: MockPage[] = [...(options.pages ?? [])];
  let defaultPinned: ThreadPinnedKnowledgeItemRefData[] = [...(options.defaultPinned ?? [])];
  let threadItems: ThreadPinnedKnowledgeItemRefData[] | null =
    options.initialThreadItems !== undefined ? [...options.initialThreadItems] : null;
  const threadItemsByThread = new Map<string, ThreadPinnedKnowledgeItemRefData[]>(
    Object.entries(options.initialThreadItemsByThread ?? {}).map(([key, value]) => [
      key,
      [...value],
    ]),
  );
  let lastInjectedSignature: string | null = options.initialLastInjectedSignature ?? null;
  let lastInjectedCompactionId: string | null = options.initialLastInjectedCompactionId ?? null;
  let lastInjectedAt: string | null = lastInjectedSignature ? "2026-12-06T09:00:00Z" : null;
  let seq = 50;
  let prepareShouldFail = options.prepareShouldFail ?? false;

  const createdPages: Array<Record<string, unknown>> = [];
  const updatedPages: Array<Record<string, unknown>> = [];
  const createdFolders: Array<Record<string, unknown>> = [];
  const updatedFolders: Array<Record<string, unknown>> = [];
  const putThreadPayloads: Array<Record<string, unknown>> = [];
  const putDefaultPayloads: Array<Record<string, unknown>> = [];
  const preparePayloads: Array<Record<string, unknown>> = [];
  const markPayloads: Array<Record<string, unknown>> = [];
  clearMemoryBankOptionsCache();

  const folderPathFor = (folderId: string | null): string => {
    if (!folderId) return "";
    const parts: string[] = [];
    let cursor: string | null = folderId;
    while (cursor) {
      const f = folders.find((entry) => entry.id === cursor);
      if (!f) break;
      parts.unshift(f.name);
      cursor = f.parentId;
    }
    return parts.join("/");
  };

  const isDefaultPinned = (kind: "page" | "folder", id: string) =>
    defaultPinned.some((item) => item.kind === kind && item.id === id);

  const buildTree = (parentId: string | null): ProjectCustomTreeNodeData[] => {
    const out: ProjectCustomTreeNodeData[] = [];
    for (const folder of folders.filter((entry) => entry.parentId === parentId)) {
      const node: ProjectCustomFolderNodeData = {
        kind: "folder",
        id: folder.id,
        name: folder.name,
        parentId: folder.parentId,
        folderPath: folderPathFor(folder.id),
        consultScenario: folder.consultScenario,
        globalConsult: folder.globalConsult,
        defaultPinned: isDefaultPinned("folder", folder.id),
        timestamp: "2026-12-06T08:00:00Z",
        children: buildTree(folder.id),
      };
      out.push(node);
    }
    for (const pg of pages.filter((entry) => entry.parentId === parentId)) {
      out.push({
        kind: "page",
        id: pg.id,
        mentalModelId: pg.mentalModelId,
        name: pg.name,
        parentId: pg.parentId,
        folderPath: folderPathFor(pg.parentId),
        sourceQuery: pg.sourceQuery,
        consultScenario: pg.consultScenario,
        globalConsult: pg.globalConsult,
        defaultPinned: isDefaultPinned("page", pg.id),
        tags: [],
        isStale: false,
        lastRefreshedAt: "2026-12-06T08:00:00Z",
        lastRefreshFailedAt: null,
        refreshCron: "15 * * * *",
        maxTokens: 4096,
      });
    }
    return out;
  };

  const hydrate = (
    refs: readonly ThreadPinnedKnowledgeItemRefData[],
  ): HydratedThreadPinnedKnowledgeItemData[] =>
    refs.map((ref) => {
      if (ref.kind === "page") {
        const live = pages.find((p) => p.id === ref.id);
        if (live) {
          return {
            kind: "page",
            id: live.id,
            name: live.name,
            folderPath: folderPathFor(live.parentId),
            consultScenario: live.consultScenario,
            globalConsult: live.globalConsult,
            exists: true,
          };
        }
        return {
          kind: "page",
          id: ref.id,
          name: ref.lastKnownName || ref.id,
          folderPath: ref.lastKnownFolderPath || "",
          consultScenario: "",
          globalConsult: false,
          exists: false,
        };
      }
      const live = folders.find((f) => f.id === ref.id);
      if (live) {
        return {
          kind: "folder",
          id: live.id,
          name: live.name,
          folderPath: folderPathFor(live.id),
          consultScenario: live.consultScenario,
          globalConsult: live.globalConsult,
          exists: true,
        };
      }
      return {
        kind: "folder",
        id: ref.id,
        name: ref.lastKnownName || ref.id,
        folderPath: ref.lastKnownFolderPath || "",
        consultScenario: "",
        globalConsult: false,
        exists: false,
      };
    });

  const signatureFor = (items: readonly HydratedThreadPinnedKnowledgeItemData[]): string => {
    const valid = items.filter((item) => item.exists);
    if (valid.length === 0) return "";
    return JSON.stringify(
      valid.map((item) => [item.kind, item.id, item.name, item.folderPath, item.consultScenario]),
    );
  };

  const threadResponse = (latestCompactionId?: string | null, reqThreadId?: string | null) => {
    if (!bound || !bankId) {
      return {
        bound: false,
        bankId: null,
        items: [],
        usingProjectDefaults: false,
        pendingInjection: false,
        lastInjectedAt: null,
      };
    }
    const threadScoped = reqThreadId ? threadItemsByThread.get(reqThreadId) : undefined;
    const effective = threadScoped ?? threadItems ?? defaultPinned;
    const hydrated = hydrate(effective);
    const sig = signatureFor(hydrated);
    const compactionChanged =
      Boolean(latestCompactionId) && latestCompactionId !== lastInjectedCompactionId && sig !== "";
    const pendingInjection =
      lastInjectedSignature === null
        ? sig !== ""
        : sig !== lastInjectedSignature || compactionChanged;
    return {
      bound: true,
      bankId,
      items: hydrated,
      usingProjectDefaults: threadScoped === undefined && threadItems === null,
      pendingInjection,
      lastInjectedAt,
    };
  };

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr, "http://127.0.0.1");
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};

    if (url.pathname === "/api/workbench/memory/bank-options") {
      return jsonResponse({ tags: [], mentalModels: [] });
    }

    if (url.pathname === "/api/workbench/hindsight/project" && method === "GET") {
      return jsonResponse(makeStatus({ bound, bankId }));
    }

    if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "GET") {
      return jsonResponse({
        bankId,
        tree: buildTree(null),
        pages: pages.map((pg) => ({
          id: pg.id,
          mentalModelId: pg.mentalModelId,
          name: pg.name,
          parentId: pg.parentId,
          folderPath: folderPathFor(pg.parentId),
          sourceQuery: pg.sourceQuery,
          consultScenario: pg.consultScenario,
          globalConsult: pg.globalConsult,
          defaultPinned: isDefaultPinned("page", pg.id),
          tags: [],
          isStale: false,
          lastRefreshedAt: "2026-12-06T08:00:00Z",
          lastRefreshFailedAt: null,
          refreshCron: "15 * * * *",
          maxTokens: 4096,
        })),
      });
    }

    if (url.pathname === "/api/workbench/hindsight/project/page" && method === "GET") {
      const pageId = url.searchParams.get("pageId") ?? "";
      const found = pages.find((p) => p.id === pageId);
      if (!found || !bankId) {
        return jsonResponse({ error: { code: "not_found", message: "未找到页面" } }, 404);
      }
      return jsonResponse({
        bankId,
        id: found.id,
        mentalModelId: found.mentalModelId,
        name: found.name,
        parentId: found.parentId,
        folderPath: folderPathFor(found.parentId),
        sourceQuery: found.sourceQuery,
        consultScenario: found.consultScenario,
        globalConsult: found.globalConsult,
        defaultPinned: isDefaultPinned("page", found.id),
        tags: [],
        isStale: false,
        lastRefreshedAt: "2026-12-06T08:00:00Z",
        lastRefreshFailedAt: null,
        refreshCron: "15 * * * *",
        maxTokens: 4096,
        body: found.body,
        markdown: found.body,
        createdAt: "2026-12-06T08:00:00Z",
        lastFullRefreshedAt: null,
      });
    }

    if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "POST") {
      createdPages.push(body);
      seq += 1;
      const newPage: MockPage = {
        id: `kp-${String(seq)}`,
        mentalModelId: `mm-${String(seq)}`,
        name: String(body.name ?? ""),
        parentId: typeof body.parentId === "string" ? body.parentId : null,
        sourceQuery: String(body.sourceQuery ?? ""),
        consultScenario: String(body.consultScenario ?? ""),
        globalConsult: body.globalConsult === true && String(body.consultScenario ?? "").length > 0,
        body: `# ${String(body.name ?? "")}`,
      };
      pages.push(newPage);
      return jsonResponse({
        page: {
          ...newPage,
          folderPath: folderPathFor(newPage.parentId),
          defaultPinned: false,
          tags: [],
          isStale: false,
          lastRefreshedAt: null,
          lastRefreshFailedAt: null,
          refreshCron: "15 * * * *",
        },
        operationId: "op-1",
      });
    }

    if (url.pathname === "/api/workbench/hindsight/project/pages" && method === "PATCH") {
      updatedPages.push(body);
      const found = pages.find((p) => p.id === body.pageId);
      if (found) {
        if (typeof body.name === "string") found.name = body.name;
        if (typeof body.consultScenario === "string") found.consultScenario = body.consultScenario;
        if (typeof body.globalConsult === "boolean") {
          found.globalConsult = body.globalConsult && found.consultScenario.length > 0;
        }
      }
      return jsonResponse({ page: found });
    }

    if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "POST") {
      createdFolders.push(body);
      seq += 1;
      const newFolder: MockFolder = {
        id: `kf-${String(seq)}`,
        name: String(body.name ?? ""),
        parentId: typeof body.parentId === "string" ? body.parentId : null,
        consultScenario: String(body.consultScenario ?? ""),
        globalConsult: body.globalConsult === true && String(body.consultScenario ?? "").length > 0,
      };
      folders.push(newFolder);
      return jsonResponse({
        folder: {
          kind: "folder",
          ...newFolder,
          folderPath: folderPathFor(newFolder.id),
          defaultPinned: false,
          timestamp: "2026-12-06T08:00:00Z",
          children: [],
        },
      });
    }

    if (url.pathname === "/api/workbench/hindsight/project/folders" && method === "PATCH") {
      updatedFolders.push(body);
      const found = folders.find((f) => f.id === body.folderId);
      if (found) {
        if (typeof body.name === "string") found.name = body.name;
        if (typeof body.consultScenario === "string") found.consultScenario = body.consultScenario;
        if (typeof body.globalConsult === "boolean") {
          found.globalConsult = body.globalConsult && found.consultScenario.length > 0;
        }
      }
      return jsonResponse({
        folder: found
          ? {
              kind: "folder",
              ...found,
              folderPath: folderPathFor(found.id),
              defaultPinned: isDefaultPinned("folder", found.id),
              timestamp: "2026-12-06T08:00:00Z",
              children: [],
            }
          : null,
      });
    }

    if (
      url.pathname === "/api/workbench/hindsight/project/default-pinned-pages" &&
      method === "PUT"
    ) {
      putDefaultPayloads.push(body);
      defaultPinned = Array.isArray(body.items)
        ? (body.items as ThreadPinnedKnowledgeItemRefData[])
        : [];
      return jsonResponse({ bankId, items: defaultPinned });
    }

    if (url.pathname === "/api/workbench/hindsight/thread/pinned-pages" && method === "GET") {
      const latestCompactionId = url.searchParams.get("latestCompactionId");
      const reqThreadId = url.searchParams.get("threadId");
      return jsonResponse(threadResponse(latestCompactionId, reqThreadId));
    }

    if (url.pathname === "/api/workbench/hindsight/thread/pinned-pages" && method === "PUT") {
      putThreadPayloads.push(body);
      const nextItems = Array.isArray(body.items)
        ? (body.items as ThreadPinnedKnowledgeItemRefData[])
        : [];
      const reqThreadId = typeof body.threadId === "string" ? body.threadId : null;
      if (reqThreadId && threadItemsByThread.has(reqThreadId)) {
        threadItemsByThread.set(reqThreadId, nextItems);
      } else {
        threadItems = nextItems;
      }
      return jsonResponse(
        threadResponse(
          typeof body.latestCompactionId === "string" ? body.latestCompactionId : null,
          reqThreadId,
        ),
      );
    }

    if (
      url.pathname === "/api/workbench/hindsight/thread/pinned-pages/prepare-send" &&
      method === "POST"
    ) {
      preparePayloads.push(body);
      if (prepareShouldFail) {
        return jsonResponse({ error: { code: "internal_error", message: "服务异常" } }, 500);
      }
      if (!bound || !bankId) return jsonResponse({ shouldInject: false });
      const effective = threadItems ?? defaultPinned;
      const hydrated = hydrate(effective);
      const valid = hydrated.filter((item) => item.exists);
      const currentSig = signatureFor(valid);
      const latestCompactionId =
        typeof body.latestCompactionId === "string" ? body.latestCompactionId : null;
      const freshSession = body.freshSession === true;
      const excludeSet = new Set(
        Array.isArray(body.excludePageIds) ? (body.excludePageIds as string[]) : [],
      );

      const autoSearchQuery =
        typeof body.autoSearchQuery === "string" ? body.autoSearchQuery.trim() : "";
      const autoHits =
        autoSearchQuery.length > 0
          ? pages.filter(
              (pg) =>
                !excludeSet.has(pg.id) &&
                !valid.some((item) => item.kind === "page" && item.id === pg.id),
            )
          : [];
      const autoBlock =
        autoHits.length > 0
          ? {
              filename: "auto-matched-pages.txt",
              text: [
                "本轮按提问自动匹配的知识页（如与当前问题相关，请调 hindsight_read_page 按 page_id 读取全文）：",
                ...autoHits.map((pg) => `- ${pg.name} (${pg.id}): ${pg.sourceQuery}`),
              ].join("\n"),
            }
          : null;

      let reason: string | null = null;
      if (lastInjectedSignature === null && currentSig !== "") {
        reason = "first_turn";
      } else if (freshSession && currentSig !== "") {
        reason = "fresh_session";
      } else if (body.forceCompaction === true && currentSig !== "") {
        reason = "compaction";
      } else if (
        latestCompactionId &&
        latestCompactionId !== lastInjectedCompactionId &&
        currentSig !== ""
      ) {
        reason = "compaction";
      } else if (currentSig !== lastInjectedSignature) {
        if (currentSig !== "") reason = "changed";
        else if (lastInjectedSignature && lastInjectedSignature !== "") reason = "cleared";
      }
      if (!reason) {
        if (autoBlock) {
          return jsonResponse({
            shouldInject: true,
            reason: "auto_search",
            autoMatchedCount: autoHits.length,
            block: autoBlock,
          });
        }
        return jsonResponse({ shouldInject: false });
      }
      if (reason === "cleared") {
        const clearedText = "本对话常驻知识页已清空，后续按常规检索处理即可。";
        return jsonResponse({
          shouldInject: true,
          reason: "cleared",
          pinnedCount: 0,
          ...(autoBlock ? { autoMatchedCount: autoHits.length } : {}),
          block: {
            filename: "thread-knowledge-guide.txt",
            text: autoBlock ? `${clearedText}\n\n${autoBlock.text}` : clearedText,
          },
          commitState: { bankId, signature: "", compactionId: latestCompactionId, reason },
        });
      }
      const renderItems = valid.filter(
        (item) => !(item.kind === "page" && excludeSet.has(item.id)),
      );
      if (renderItems.length === 0) {
        if (autoBlock) {
          return jsonResponse({
            shouldInject: true,
            reason: "auto_search",
            autoMatchedCount: autoHits.length,
            block: autoBlock,
          });
        }
        return jsonResponse({ shouldInject: false });
      }
      const lines = [
        "本对话常驻知识页（命中以下场景时调 hindsight_read_page / hindsight_search_pages 查阅）：",
        ...renderItems.map((item) =>
          item.kind === "page"
            ? item.consultScenario
              ? `- ${item.consultScenario} → 先读「${item.name}」(page_id: ${item.id})`
              : `- 「${item.name}」(page_id: ${item.id})`
            : item.consultScenario
              ? `- ${item.consultScenario} → 先查「${item.folderPath}」目录下的知识页`
              : `- 目录「${item.folderPath}」下的知识页`,
        ),
      ];
      return jsonResponse({
        shouldInject: true,
        reason,
        pinnedCount: renderItems.length,
        ...(autoBlock ? { autoMatchedCount: autoHits.length } : {}),
        block: {
          filename: "thread-knowledge-guide.txt",
          text: autoBlock ? `${lines.join("\n")}\n\n${autoBlock.text}` : lines.join("\n"),
        },
        commitState: { bankId, signature: currentSig, compactionId: latestCompactionId, reason },
      });
    }

    if (
      url.pathname === "/api/workbench/hindsight/thread/pinned-pages/mark-injected" &&
      method === "POST"
    ) {
      markPayloads.push(body);
      lastInjectedSignature = String(body.signature ?? "");
      lastInjectedCompactionId = typeof body.compactionId === "string" ? body.compactionId : null;
      lastInjectedAt = "2026-12-06T09:30:00Z";
      if (threadItems === null) threadItems = [...defaultPinned];
      return jsonResponse({
        ok: true,
        threadId: String(body.threadId ?? ""),
        bankId: String(body.bankId ?? ""),
        lastInjectedSignature,
        lastInjectedCompactionId,
        lastInjectedAt,
      });
    }

    return jsonResponse({ error: { code: "not_found", message: url.pathname } }, 404);
  });

  vi.stubGlobal("fetch", fetchMock);
  return {
    createdPages,
    updatedPages,
    createdFolders,
    updatedFolders,
    putThreadPayloads,
    putDefaultPayloads,
    preparePayloads,
    markPayloads,
    setThreadItems: (next: readonly ThreadPinnedKnowledgeItemRefData[]) => {
      threadItems = [...next];
    },
    setPrepareShouldFail: (next: boolean) => {
      prepareShouldFail = next;
    },
    [Symbol.dispose]() {
      uploadMocks.started.length = 0;
      uploadMocks.released.length = 0;
      uploadMocks.shouldFailUpload = false;
      useThreadPinnedPagesStore.setState({
        entries: {},
        revisionByThread: {},
        bankRevision: 0,
        autoSearchEnabledByDraft: {},
      });
      vi.unstubAllGlobals();
    },
  };
}

describe("ThreadPinnedPagesSection & settings & send integration (mocked API)", () => {
  it("renders nothing when the project is unbound to Hindsight", async () => {
    using _env = stubPinnedPagesBackend({ bound: false });
    await using _screen = await render(
      <ThreadPinnedPagesSection
        environmentId={LOCAL_ENV_ID}
        threadId={THREAD_ID}
        workspaceRoot="/work/agent"
      />,
    );
    await vi.waitFor(() => {
      expect(
        useThreadPinnedPagesStore.getState().entries[`${LOCAL_ENV_ID}\0${THREAD_ID}`]?.data?.bound,
      ).toBe(false);
    });
    expect(document.querySelector('[data-thread-pinned-pages-section="true"]')).toBeNull();
  });

  it("displays pinned pages/folders, missing item badge, opens page viewer, removes items, and adds via picker dialog", async () => {
    using env = stubPinnedPagesBackend({
      folders: [
        {
          id: "kf-fe",
          name: "前端规范",
          parentId: null,
          consultScenario: "涉及 UI 与弹窗改动",
          globalConsult: false,
        },
      ],
      pages: [
        {
          id: "kp-modal",
          mentalModelId: "mm-modal",
          name: "弹窗交互约定",
          parentId: "kf-fe",
          sourceQuery: "整理弹窗焦点约定",
          consultScenario: "涉及弹窗叠层与焦点管理",
          globalConsult: false,
          body: "# 弹窗交互约定\n\n弹窗必须挂载到 document.body。",
        },
        {
          id: "kp-deploy",
          mentalModelId: "mm-deploy",
          name: "发布与回滚手册",
          parentId: null,
          sourceQuery: "整理发布回滚流程",
          consultScenario: "涉及生产部署或重启",
          globalConsult: true,
          body: "# 发布与回滚手册",
        },
      ],
      initialThreadItems: [
        { kind: "page", id: "kp-modal" },
        { kind: "page", id: "kp-gone", lastKnownName: "已删旧页面" },
      ],
    });

    await using _screen = await render(
      <div className="w-[280px] rounded-xl border border-border bg-card">
        <ThreadPinnedPagesSection
          environmentId={LOCAL_ENV_ID}
          threadId={THREAD_ID}
          workspaceRoot="/work/agent"
        />
      </div>,
    );

    await expect.element(page.getByText("弹窗交互约定")).toBeVisible();
    await expect.element(page.getByText("已删旧页面")).toBeVisible();
    expect(document.querySelector('[data-pinned-pages-count="true"]')?.textContent).toBe("2");
    expect(document.querySelector('[data-pinned-pages-pending="true"]')?.textContent).toBe(
      "下轮生效",
    );
    expect(document.querySelector('[data-pinned-item-missing="true"]')?.textContent).toBe("已失效");

    // Clicking a valid page opens ProjectCustomPageViewDialog with page content
    await userEvent.click(page.getByRole("button", { name: /^弹窗交互约定/ }));
    await expect.element(page.getByText("弹窗必须挂载到 document.body。")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "关闭" }));

    // One-click remove deletes the missing item
    await userEvent.click(page.getByRole("button", { name: "移除 已删旧页面" }));
    await vi.waitFor(() => expect(env.putThreadPayloads).toHaveLength(1));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-pinned-pages-count="true"]')?.textContent).toBe("1");
    });

    // Open picker dialog via "+" button, search, select folder & another page, and save
    await userEvent.click(page.getByRole("button", { name: "添加常驻知识页" }));
    await expect.element(page.getByRole("dialog", { name: "添加常驻知识页" })).toBeVisible();

    const searchInput = page.getByLabelText("搜索知识页或目录");
    await userEvent.fill(searchInput, "生产部署");
    await expect.element(page.getByRole("checkbox", { name: /发布与回滚手册/ })).toBeVisible();
    expect(document.querySelector('[data-picker-item-id="kf-fe"]')).toBeNull();
    await userEvent.click(page.getByRole("checkbox", { name: /发布与回滚手册/ }));

    await userEvent.click(page.getByRole("button", { name: "清空搜索" }));
    await userEvent.click(page.getByRole("checkbox", { name: /前端规范/ }));
    expect(document.querySelector('[data-picker-selected-count="true"]')?.textContent).toBe(
      "已选 3 项",
    );

    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
    await vi.waitFor(() => expect(env.putThreadPayloads).toHaveLength(2));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-pinned-pages-count="true"]')?.textContent).toBe("3");
    });
    await expect.element(page.getByText("发布与回滚手册")).toBeVisible();
    await expect.element(page.getByText("前端规范")).toBeVisible();
    expect(document.querySelector('[data-pinned-pages-toggle="true"]')).toBeNull();
  });

  it("folds overflow items beyond 3 by default, toggles expand and collapse, and resets on threadId switch", async () => {
    const threadA = ThreadId.make("thread-fold-a");
    const threadB = ThreadId.make("thread-fold-b");
    const samplePages: MockPage[] = [
      {
        id: "kp-1",
        mentalModelId: "mm-1",
        name: "T3 工作台开发与上线约定",
        parentId: null,
        sourceQuery: "开发与上线约定",
        consultScenario: "涉及 t3code 二开、静态检查或同步上线",
        globalConsult: false,
        body: "# T3 工作台开发与上线约定",
      },
      {
        id: "kp-2",
        mentalModelId: "mm-2",
        name: "页面与交互实现规范",
        parentId: null,
        sourceQuery: "交互实现规范",
        consultScenario: "涉及 Web 组件、弹窗、样式或文案改动",
        globalConsult: false,
        body: "# 页面与交互实现规范",
      },
      {
        id: "kp-3",
        mentalModelId: "mm-3",
        name: "本机工具清单与运维经验",
        parentId: null,
        sourceQuery: "本机工具清单",
        consultScenario: "涉及本机服务、MCP 或补丁维护",
        globalConsult: false,
        body: "# 本机工具清单与运维经验",
      },
      {
        id: "kp-4",
        mentalModelId: "mm-4",
        name: "视频提取与本地转写",
        parentId: null,
        sourceQuery: "视频转写",
        consultScenario: "涉及视频下载、抽帧或本地语音转写",
        globalConsult: false,
        body: "# 视频提取与本地转写",
      },
      {
        id: "kp-5",
        mentalModelId: "mm-5",
        name: "工作树移除与分支清理约定",
        parentId: null,
        sourceQuery: "工作树移除",
        consultScenario: "涉及 worktree 清理或分支合并",
        globalConsult: false,
        body: "# 工作树移除与分支清理约定",
      },
      {
        id: "kp-b1",
        mentalModelId: "mm-b1",
        name: "对话二知识页 1",
        parentId: null,
        sourceQuery: "对话二 1",
        consultScenario: "对话二场景 1",
        globalConsult: false,
        body: "# 对话二知识页 1",
      },
      {
        id: "kp-b2",
        mentalModelId: "mm-b2",
        name: "对话二知识页 2",
        parentId: null,
        sourceQuery: "对话二 2",
        consultScenario: "对话二场景 2",
        globalConsult: false,
        body: "# 对话二知识页 2",
      },
      {
        id: "kp-b3",
        mentalModelId: "mm-b3",
        name: "对话二知识页 3",
        parentId: null,
        sourceQuery: "对话二 3",
        consultScenario: "对话二场景 3",
        globalConsult: false,
        body: "# 对话二知识页 3",
      },
      {
        id: "kp-b4",
        mentalModelId: "mm-b4",
        name: "对话二知识页 4",
        parentId: null,
        sourceQuery: "对话二 4",
        consultScenario: "对话二场景 4",
        globalConsult: false,
        body: "# 对话二知识页 4",
      },
      {
        id: "kp-b5",
        mentalModelId: "mm-b5",
        name: "对话二知识页 5",
        parentId: null,
        sourceQuery: "对话二 5",
        consultScenario: "对话二场景 5",
        globalConsult: false,
        body: "# 对话二知识页 5",
      },
    ];

    using _env = stubPinnedPagesBackend({
      pages: samplePages,
      initialThreadItemsByThread: {
        [threadA]: [
          { kind: "page", id: "kp-1" },
          { kind: "page", id: "kp-2" },
          { kind: "page", id: "kp-3" },
          { kind: "page", id: "kp-4" },
          { kind: "page", id: "kp-5" },
        ],
        [threadB]: [
          { kind: "page", id: "kp-b1" },
          { kind: "page", id: "kp-b2" },
          { kind: "page", id: "kp-b3" },
          { kind: "page", id: "kp-b4" },
          { kind: "page", id: "kp-b5" },
        ],
      },
    });

    await using screen = await render(
      <div className="w-[280px] rounded-xl border border-border bg-card">
        <ThreadPinnedPagesSection
          environmentId={LOCAL_ENV_ID}
          threadId={threadA}
          workspaceRoot="/work/agent"
        />
      </div>,
    );

    await expect.element(page.getByText("T3 工作台开发与上线约定")).toBeVisible();
    await expect.element(page.getByText("页面与交互实现规范")).toBeVisible();
    await expect.element(page.getByText("本机工具清单与运维经验")).toBeVisible();
    expect(document.querySelector('[data-pinned-pages-count="true"]')?.textContent).toBe("5");
    expect(document.querySelectorAll("[data-pinned-item-id]")).toHaveLength(3);
    expect(document.querySelector('[data-pinned-item-id="kp-4"]')).toBeNull();
    expect(document.querySelector('[data-pinned-item-id="kp-5"]')).toBeNull();

    const expandBtn = page.getByRole("button", { name: "展开其余 2 项" });
    await expect.element(expandBtn).toBeVisible();
    await expect.element(expandBtn).toHaveAttribute("aria-expanded", "false");

    // Expand shows all 5 items and switches label to "收起"
    await userEvent.click(expandBtn);
    await vi.waitFor(() => {
      expect(document.querySelectorAll("[data-pinned-item-id]")).toHaveLength(5);
    });
    await expect.element(page.getByText("视频提取与本地转写")).toBeVisible();
    await expect.element(page.getByText("工作树移除与分支清理约定")).toBeVisible();
    const collapseBtn = page.getByRole("button", { name: "收起" });
    await expect.element(collapseBtn).toBeVisible();
    await expect.element(collapseBtn).toHaveAttribute("aria-expanded", "true");

    // Collapse folds back to first 3 items
    await userEvent.click(collapseBtn);
    await vi.waitFor(() => {
      expect(document.querySelectorAll("[data-pinned-item-id]")).toHaveLength(3);
    });
    expect(document.querySelector('[data-pinned-item-id="kp-4"]')).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "展开其余 2 项" }))
      .toHaveAttribute("aria-expanded", "false");

    // Expand again, then switch threadId -> automatically resets to collapsed state
    await userEvent.click(page.getByRole("button", { name: "展开其余 2 项" }));
    await expect
      .element(page.getByRole("button", { name: "收起" }))
      .toHaveAttribute("aria-expanded", "true");

    await screen.rerender(
      <div className="w-[280px] rounded-xl border border-border bg-card">
        <ThreadPinnedPagesSection
          environmentId={LOCAL_ENV_ID}
          threadId={threadB}
          workspaceRoot="/work/agent"
        />
      </div>,
    );

    await expect.element(page.getByText("对话二知识页 1")).toBeVisible();
    await expect.element(page.getByText("对话二知识页 2")).toBeVisible();
    await expect.element(page.getByText("对话二知识页 3")).toBeVisible();
    expect(document.querySelectorAll("[data-pinned-item-id]")).toHaveLength(3);
    expect(document.querySelector('[data-pinned-item-id="kp-b4"]')).toBeNull();
    expect(document.querySelector('[data-pinned-item-id="kp-b5"]')).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "展开其余 2 项" }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("auto-expands when picker saves more than 3 items and hides toggle when removed back to 3", async () => {
    using env = stubPinnedPagesBackend({
      pages: [
        {
          id: "kp-1",
          mentalModelId: "mm-1",
          name: "知识页 1",
          parentId: null,
          sourceQuery: "查询 1",
          consultScenario: "场景 1",
          globalConsult: false,
          body: "# 知识页 1",
        },
        {
          id: "kp-2",
          mentalModelId: "mm-2",
          name: "知识页 2",
          parentId: null,
          sourceQuery: "查询 2",
          consultScenario: "场景 2",
          globalConsult: false,
          body: "# 知识页 2",
        },
        {
          id: "kp-3",
          mentalModelId: "mm-3",
          name: "知识页 3",
          parentId: null,
          sourceQuery: "查询 3",
          consultScenario: "场景 3",
          globalConsult: false,
          body: "# 知识页 3",
        },
        {
          id: "kp-4",
          mentalModelId: "mm-4",
          name: "知识页 4",
          parentId: null,
          sourceQuery: "查询 4",
          consultScenario: "场景 4",
          globalConsult: false,
          body: "# 知识页 4",
        },
        {
          id: "kp-5",
          mentalModelId: "mm-5",
          name: "知识页 5",
          parentId: null,
          sourceQuery: "查询 5",
          consultScenario: "场景 5",
          globalConsult: false,
          body: "# 知识页 5",
        },
      ],
      initialThreadItems: [
        { kind: "page", id: "kp-1" },
        { kind: "page", id: "kp-2" },
        { kind: "page", id: "kp-3" },
      ],
    });

    await using _screen = await render(
      <div className="w-[280px] rounded-xl border border-border bg-card">
        <ThreadPinnedPagesSection
          environmentId={LOCAL_ENV_ID}
          threadId={THREAD_ID}
          workspaceRoot="/work/agent"
        />
      </div>,
    );

    // 3 items: all visible, no expand button
    await expect.element(page.getByText("知识页 1")).toBeVisible();
    await expect.element(page.getByText("知识页 2")).toBeVisible();
    await expect.element(page.getByText("知识页 3")).toBeVisible();
    expect(document.querySelector('[data-pinned-pages-toggle="true"]')).toBeNull();

    // Add 4th & 5th items via picker dialog -> auto-expands so newly added items are immediately visible
    await userEvent.click(page.getByRole("button", { name: "添加常驻知识页" }));
    await expect.element(page.getByRole("dialog", { name: "添加常驻知识页" })).toBeVisible();
    await userEvent.click(page.getByRole("checkbox", { name: /知识页 4/ }));
    await userEvent.click(page.getByRole("checkbox", { name: /知识页 5/ }));
    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));

    await vi.waitFor(() => expect(env.putThreadPayloads).toHaveLength(1));
    await vi.waitFor(() => {
      expect(document.querySelectorAll("[data-pinned-item-id]")).toHaveLength(5);
    });
    await expect.element(page.getByText("知识页 4")).toBeVisible();
    await expect.element(page.getByText("知识页 5")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "收起" }))
      .toHaveAttribute("aria-expanded", "true");

    // Removing down to 3 items hides the expand/collapse button
    await userEvent.click(page.getByRole("button", { name: "移除 知识页 5" }));
    await vi.waitFor(() => expect(env.putThreadPayloads).toHaveLength(2));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-pinned-pages-count="true"]')?.textContent).toBe("4");
    });
    await expect.element(page.getByRole("button", { name: "收起" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "移除 知识页 4" }));
    await vi.waitFor(() => expect(env.putThreadPayloads).toHaveLength(3));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-pinned-pages-count="true"]')?.textContent).toBe("3");
    });
    expect(document.querySelector('[data-pinned-pages-toggle="true"]')).toBeNull();
    expect(document.querySelectorAll("[data-pinned-item-id]")).toHaveLength(3);
  });

  it("shows conditional globalConsult switch in page/folder dialogs and toggles defaultPinned pins in settings", async () => {
    using env = stubPinnedPagesBackend({
      folders: [
        {
          id: "kf-ops",
          name: "运维",
          parentId: null,
          consultScenario: "涉及本机服务运维",
          globalConsult: true,
        },
      ],
      pages: [
        {
          id: "kp-guide",
          mentalModelId: "mm-guide",
          name: "开发约定",
          parentId: null,
          sourceQuery: "总结开发约定",
          consultScenario: "涉及代码规范",
          globalConsult: true,
          body: "# 开发约定",
        },
      ],
      defaultPinned: [],
    });

    await using _screen = await render(<ProjectHindsightMemorySettings members={[makeMember()]} />);
    await expect.element(page.getByText("开发约定")).toBeVisible();

    // 1. Create page dialog: "同步到全局" switch is hidden when scenario is empty, appears (off by default) when filled
    await userEvent.click(page.getByRole("button", { name: "新建页面" }).first());
    await expect.element(page.getByRole("dialog", { name: "新建自定义知识页" })).toBeVisible();
    expect(document.querySelector('[data-page-global-consult-row="true"]')).toBeNull();

    await userEvent.fill(page.getByLabelText("页面名称"), "本地业务页");
    await userEvent.fill(page.getByLabelText("源查询"), "总结本地业务");
    await userEvent.fill(page.getByLabelText("自动查阅场景（选填）"), "涉及本地业务流程");
    const pageSwitch = page.getByRole("switch", { name: "同步到全局" });
    await expect.element(pageSwitch).toBeVisible();
    await expect.element(pageSwitch).toHaveAttribute("aria-checked", "false");

    await userEvent.click(page.getByRole("button", { name: "创建", exact: true }));
    await vi.waitFor(() => expect(env.createdPages).toHaveLength(1));
    expect(env.createdPages[0]).toMatchObject({
      name: "本地业务页",
      consultScenario: "涉及本地业务流程",
      globalConsult: false,
    });

    // 2. Folder edit dialog preserves globalConsult: true and allows toggling off
    await userEvent.click(page.getByRole("button", { name: "编辑文件夹 运维" }));
    await expect.element(page.getByRole("dialog", { name: "编辑文件夹" })).toBeVisible();
    const folderSwitch = page.getByRole("switch", { name: "同步到全局" });
    await expect.element(folderSwitch).toHaveAttribute("aria-checked", "true");
    await userEvent.click(folderSwitch);
    await expect.element(folderSwitch).toHaveAttribute("aria-checked", "false");
    await userEvent.click(page.getByRole("button", { name: "保存", exact: true }).last());
    await vi.waitFor(() => expect(env.updatedFolders).toHaveLength(1));
    expect(env.updatedFolders[0]).toMatchObject({
      folderId: "kf-ops",
      globalConsult: false,
    });

    // 3. Toggle defaultPinned pin icon on folder and page
    const folderPinBtn = document.querySelector<HTMLButtonElement>(
      '[data-custom-folder-id="kf-ops"] button[aria-label="设为新对话默认常驻"]',
    );
    expect(folderPinBtn).not.toBeNull();
    await userEvent.click(folderPinBtn!);
    await vi.waitFor(() => expect(env.putDefaultPayloads).toHaveLength(1));
    expect(env.putDefaultPayloads[0]).toMatchObject({
      items: [{ kind: "folder", id: "kf-ops", lastKnownName: "运维", lastKnownFolderPath: "运维" }],
    });
    await vi.waitFor(() => {
      const activeBtn = document.querySelector<HTMLButtonElement>(
        '[data-custom-folder-id="kf-ops"] button[aria-label="取消新对话默认常驻"]',
      );
      expect(activeBtn?.getAttribute("data-default-pin-active")).toBe("true");
    });

    const pagePinBtn = document.querySelector<HTMLButtonElement>(
      '[data-custom-page-id="kp-guide"] button[aria-label="设为新对话默认常驻"]',
    );
    expect(pagePinBtn).not.toBeNull();
    await userEvent.click(pagePinBtn!);
    await vi.waitFor(() => expect(env.putDefaultPayloads).toHaveLength(2));
    expect(env.putDefaultPayloads[1]?.items).toHaveLength(2);
  });

  it("injects on first turn, skips unchanged follow-up, re-injects on change/compaction/clear, clears panel pending badge, and degrades safely on error", async () => {
    using env = stubPinnedPagesBackend({
      pages: [
        {
          id: "kp-1",
          mentalModelId: "mm-1",
          name: "架构指南",
          parentId: null,
          sourceQuery: "架构",
          consultScenario: "涉及架构改动",
          globalConsult: false,
          body: "# 架构指南",
        },
        {
          id: "kp-2",
          mentalModelId: "mm-2",
          name: "测试约定",
          parentId: null,
          sourceQuery: "测试",
          consultScenario: "涉及测试改动",
          globalConsult: false,
          body: "# 测试约定",
        },
      ],
      initialThreadItems: [{ kind: "page", id: "kp-1" }],
    });

    await using _screen = await render(
      <ThreadPinnedPagesSection
        environmentId={LOCAL_ENV_ID}
        threadId={THREAD_ID}
        workspaceRoot="/work/agent"
      />,
    );
    await expect.element(page.getByText("架构指南")).toBeVisible();
    expect(document.querySelector('[data-pinned-pages-pending="true"]')?.textContent).toBe(
      "下轮生效",
    );

    // 0. Slash command (e.g. /compact) skips pinned-page injection completely without hitting Sidecar
    const compactBeforeFirst = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "/compact",
      workspaceRoot: "/work/agent",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: false,
    });
    expect(compactBeforeFirst.contextRecords).toHaveLength(0);
    expect(compactBeforeFirst.commitState).toBeNull();
    expect(env.preparePayloads).toHaveLength(0);

    // 1. First turn produces inline UnknownContextRecord (zero attachment uploads) and mark-injected clears "下轮生效" badge
    const firstTurn = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "帮我检查架构设计",
      workspaceRoot: "/work/agent",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: false,
      isFirstTurn: true,
    });
    expect(firstTurn.contextRecords).toHaveLength(1);
    expect(firstTurn.contextRecords[0]?.kind).toBe("hindsight-knowledge");
    expect(firstTurn.contextRecords[0]?.label).toBe("常驻知识页 · 1");
    expect(uploadMocks.started).toHaveLength(0);
    expect(firstTurn.commitState).not.toBeNull();

    // Verify native T3 projection inlines <hindsight_knowledge> directly for all providers
    const projectedFirst = projectComposerContextForProvider({
      text: appendKnowledgeContextReferences("帮我检查架构设计", firstTurn.contextRecords),
      records: firstTurn.contextRecords,
    });
    expect(projectedFirst).toContain('<t3_context version="1">');
    expect(projectedFirst).toContain("<hindsight_knowledge>");
    expect(projectedFirst).toContain("架构指南");
    expect(projectedFirst).toContain("</hindsight_knowledge>");

    await commitThreadPinnedPagesInjection({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      commitState: firstTurn.commitState!,
      messageId: "msg-1",
      providerInstanceId: "codex",
    });
    expect(env.markPayloads).toHaveLength(1);
    expect(env.markPayloads[0]?.messageId).toBe("msg-1");
    expect(env.markPayloads[0]?.providerInstanceId).toBe("codex");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-pinned-pages-pending="true"]')).toBeNull();
    });

    // 2. Unchanged follow-up turn does NOT inject
    const followUp = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "继续下一题",
      workspaceRoot: "/work/agent",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: false,
    });
    expect(followUp.contextRecords).toHaveLength(0);
    expect(followUp.commitState).toBeNull();
    expect(uploadMocks.started).toHaveLength(0);

    // 3. Modifying pinned items triggers re-injection and forwards excludePageIds
    env.setThreadItems([
      { kind: "page", id: "kp-1" },
      { kind: "page", id: "kp-2" },
    ]);
    const manualPage: SelectedMemoryItem = {
      key: "page:主工作区:kp-2",
      ref: { kind: "page", bankId: "主工作区", id: "kp-2" },
      badge: "知识页",
      bankId: "主工作区",
      title: "测试约定",
      text: "",
      context: null,
    };
    const afterModify = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "修改常驻页后发送",
      workspaceRoot: "/work/agent",
      latestCompactionId: null,
      providerInstanceId: "codex",
      freshSession: false,
      memoryItems: [manualPage],
    });
    expect(afterModify.contextRecords).toHaveLength(1);
    expect(env.preparePayloads.at(-1)?.excludePageIds).toEqual(["kp-2"]);
    await commitThreadPinnedPagesInjection({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      commitState: afterModify.commitState!,
      messageId: "msg-2",
      providerInstanceId: "codex",
    });

    // 4. Compaction (or forceCompaction) triggers re-injection with compactionId
    const afterCompaction = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "压缩后的首条消息",
      workspaceRoot: "/work/agent",
      latestCompactionId: "comp-1",
      providerInstanceId: "codex",
      freshSession: false,
      forceCompaction: true,
    });
    expect(afterCompaction.contextRecords).toHaveLength(1);
    expect(afterCompaction.commitState?.compactionId).toBe("comp-1");
    expect(env.preparePayloads.at(-1)?.forceCompaction).toBe(true);
    await commitThreadPinnedPagesInjection({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      commitState: afterCompaction.commitState!,
      messageId: "msg-3",
      providerInstanceId: "codex",
    });

    // 5. /clear (freshSession: true) triggers re-injection
    const afterClear = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "清空后的首条消息",
      workspaceRoot: "/work/agent",
      latestCompactionId: "comp-1",
      providerInstanceId: "codex",
      freshSession: true,
    });
    expect(afterClear.contextRecords).toHaveLength(1);
    expect(env.preparePayloads.at(-1)?.freshSession).toBe(true);

    // 6. Failure degrades gracefully without blocking message send
    env.setPrepareShouldFail(true);
    const degraded = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      promptText: "异常兜底测试",
      workspaceRoot: "/work/agent",
      latestCompactionId: "comp-2",
      providerInstanceId: "codex",
      freshSession: false,
    });
    expect(degraded).toEqual({
      contextRecords: [],
      commitState: null,
      autoSearchConsumed: false,
      autoSearchRevision: null,
    });
  });

  it("toggles one-shot auto page search button, protects slash commands & in-flight re-arms, and sends inline context records", async () => {
    using env = stubPinnedPagesBackend({
      pages: [
        {
          id: "kp-deploy",
          mentalModelId: "mm-deploy",
          name: "部署与上线流程",
          parentId: null,
          sourceQuery: "部署流程",
          consultScenario: "",
          globalConsult: false,
          body: "# 部署与上线流程",
        },
      ],
      initialThreadItems: [],
    });

    const draftKey = "thread:env-local:thread-pinned-1";
    await using _screen = await render(
      <SharedTooltipProvider>
        <ComposerAutoPageSearchToggleButton draftKey={draftKey} enabled={true} />
      </SharedTooltipProvider>,
    );

    const toggleBtn = page.getByRole("button", { name: "本轮自动匹配知识页" });
    await expect.element(toggleBtn).toBeVisible();
    await expect.element(toggleBtn).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector('[data-auto-page-search-dot="true"]')).toBeNull();

    // 1. When OFF, autoSearchQuery is omitted
    const whenOff = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      draftKey,
      promptText: "帮我看下部署流程",
      workspaceRoot: "/work/agent",
      latestCompactionId: null,
      freshSession: false,
    });
    expect(whenOff).toEqual({
      contextRecords: [],
      commitState: null,
      autoSearchConsumed: false,
      autoSearchRevision: null,
    });
    expect(env.preparePayloads.at(-1)?.autoSearchQuery).toBeUndefined();

    // 2. Click turns ON with pressed state and dot indicator
    await userEvent.click(toggleBtn);
    await expect.element(toggleBtn).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector('[data-auto-page-search-dot="true"]')).not.toBeNull();

    // 3. Slash command skips completely without consuming auto-search toggle
    const payloadsBeforeSlash = env.preparePayloads.length;
    const slashResult = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      draftKey,
      promptText: "/compact",
      workspaceRoot: "/work/agent",
      latestCompactionId: null,
      freshSession: false,
    });
    expect(slashResult).toEqual({
      contextRecords: [],
      commitState: null,
      autoSearchConsumed: false,
      autoSearchRevision: null,
    });
    expect(env.preparePayloads.length).toBe(payloadsBeforeSlash);

    // 4. Normal prompt forwards autoSearchQuery and builds inline UnknownContextRecord
    const whenOn = await prepareThreadPinnedPagesContextForSend({
      environmentId: LOCAL_ENV_ID,
      threadId: THREAD_ID,
      draftKey,
      promptText: "帮我看下部署流程",
      workspaceRoot: "/work/agent",
      latestCompactionId: null,
      freshSession: false,
    });
    expect(whenOn.autoSearchConsumed).toBe(true);
    expect(whenOn.autoSearchRevision).not.toBeNull();
    expect(whenOn.commitState).toBeNull();
    expect(whenOn.contextRecords).toHaveLength(1);
    expect(whenOn.contextRecords[0]?.label).toBe("自动匹配 · 1");
    expect(uploadMocks.started).toHaveLength(0);
    expect(env.preparePayloads.at(-1)?.autoSearchQuery).toBe("帮我看下部署流程");

    // 5. Before clearing (e.g. failed send), toggle stays ON
    await expect.element(toggleBtn).toHaveAttribute("aria-pressed", "true");

    // 6. Re-toggling off & back on bumps revision, so stale clear does NOT extinguish the new arm
    await userEvent.click(toggleBtn);
    await userEvent.click(toggleBtn);
    clearThreadAutoPageSearch(draftKey, whenOn.autoSearchRevision);
    await expect.element(toggleBtn).toHaveAttribute("aria-pressed", "true");

    // 7. Clearing with matching revision (or without revision) resets button back to OFF
    clearThreadAutoPageSearch(draftKey);
    await expect.element(toggleBtn).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector('[data-auto-page-search-dot="true"]')).toBeNull();
  });

  it("expands manual memory-assist cards into inline UnknownContextRecords without attachment uploads and renders knowledge chips with popover preview", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/workbench/mentions/expand")) {
        return jsonResponse({
          blocks: [
            {
              sourceId: "memory",
              filename: "hindsight-memory-context.txt",
              text: "<hindsight_memory>\n## 架构约定\n不要修改 apps/server 与 packages。\n</hindsight_memory>",
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    try {
      uploadMocks.started.length = 0;
      const expanded = await expandWorkbenchMentionsForSend({
        environmentId: LOCAL_ENV_ID,
        mentions: [],
        memoryItems: [
          {
            key: "page:主工作区:kp-arch",
            ref: { kind: "page", bankId: "主工作区", id: "kp-arch" },
            badge: "知识页",
            bankId: "主工作区",
            title: "架构约定",
            text: "",
            context: null,
          },
        ],
        usesAttachmentUploads: false,
      });
      expect(expanded.ok).toBe(true);
      if (!expanded.ok) return;
      expect(expanded.attachments).toHaveLength(0);
      expect(expanded.contextRecords).toHaveLength(1);
      expect(uploadMocks.started).toHaveLength(0);

      const projectedMemory = projectComposerContextForProvider({
        text: appendKnowledgeContextReferences("按约定帮我改下页面", expanded.contextRecords),
        records: expanded.contextRecords,
      });
      expect(projectedMemory).toContain("<hindsight_memory>");
      expect(projectedMemory).toContain("不要修改 apps/server 与 packages");

      // Render pinned + auto-search + manual memory chips in a realistic user bubble and verify popover
      const pinnedRecord = buildKnowledgeGuideContextRecord({
        producerId: "demo-pinned",
        reason: "first_turn",
        pinnedCount: 2,
        text: "本对话常驻知识页（命中以下场景时调 hindsight_read_page / hindsight_search_pages 查阅）：\n- 涉及 t3code 二开 → 先读「T3 工作台开发与上线约定」(page_id: kp-1)\n- 涉及页面改动 → 先读「页面与交互实现规范」(page_id: kp-2)",
      });
      const autoRecord = buildKnowledgeGuideContextRecord({
        producerId: "demo-auto",
        reason: "auto_search",
        autoMatchedCount: 3,
        text: "本轮按提问自动匹配的知识页：\n- 部署与上线流程 (kp-deploy): 本地构建与同步",
      });
      const memRecords = buildSelectedMemoryContextRecords({
        requestId: "demo-mem",
        text: "<hindsight_memory>\n不要修改 apps/server 与 packages。\n</hindsight_memory>",
        itemCount: 1,
        singleTitle: "架构约定",
      });

      const chips = [pinnedRecord, autoRecord, ...memRecords];
      await using _screen = await render(
        <SharedTooltipProvider>
          <div className="p-4">
            <div className="inline-flex max-w-[80%] flex-col gap-2 rounded-2xl bg-message px-3.5 py-2.5 text-sm text-message-foreground">
              <p>帮我检查常驻知识页和手选记忆的注入表现</p>
              <div className="flex flex-wrap items-center gap-2">
                {chips.map((record) => (
                  <span key={record.contextId}>
                    {renderCustomUserMessageContextChip({
                      reference: {
                        kind: record.kind,
                        contextId: record.contextId,
                        label: record.label,
                      },
                      record,
                      copyMarkdown: `[${record.label}](t3-context://v1/${record.kind}/${record.contextId})`,
                    })}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </SharedTooltipProvider>,
      );

      const pinnedChipBtn = page.getByRole("button", { name: /常驻知识页 · 2/ });
      await expect.element(pinnedChipBtn).toBeVisible();
      await expect.element(page.getByRole("button", { name: /自动匹配 · 3/ })).toBeVisible();
      await expect.element(page.getByRole("button", { name: /记忆 · 架构约定/ })).toBeVisible();

      await userEvent.click(pinnedChipBtn);
      await expect.element(page.getByText("首轮注入")).toBeVisible();
      await expect.element(page.getByText(/T3 工作台开发与上线约定/)).toBeVisible();
      // Raw XML wrapper tag must be stripped in user-facing Popover preview
      expect(document.body.textContent).not.toContain("<hindsight_knowledge>");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("isolates cached Project A pinned pages and bankId while moving a thread to Project B", async () => {
    const moveThreadId = ThreadId.make("thread-moved-project");
    useThreadPinnedPagesStore.setState({
      entries: {},
      revisionByThread: {},
      bankRevision: 0,
      autoSearchEnabledByDraft: {},
      autoSearchRevisionByDraft: {},
    });

    const projectBDeferred = Promise.withResolvers<Response>();
    const putCalls: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        window.location.origin,
      );
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/api/workbench/hindsight/thread/pinned-pages" && method === "GET") {
        const ws = url.searchParams.get("workspaceRoot");
        if (ws === "/work/proj-a") {
          return jsonResponse({
            bound: true,
            bankId: "bank-a",
            items: [
              {
                kind: "page",
                id: "kp-a1",
                name: "项目A架构约定",
                folderPath: "",
                consultScenario: "",
                globalConsult: false,
                exists: true,
              },
            ],
            usingProjectDefaults: false,
            pendingInjection: false,
            lastInjectedAt: "2026-12-06T09:00:00Z",
          });
        }
        if (ws === "/work/proj-b") {
          return projectBDeferred.promise;
        }
        if (ws === "/work/proj-c-error") {
          return jsonResponse({ error: { code: "internal", message: "boom" } }, 500);
        }
      }
      if (url.pathname === "/api/workbench/hindsight/thread/pinned-pages" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        putCalls.push(body);
        return jsonResponse({
          bound: true,
          bankId: body.bankId,
          items: [],
          usingProjectDefaults: false,
          pendingInjection: false,
          lastInjectedAt: null,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    try {
      await using screen = await render(
        <SharedTooltipProvider>
          <ThreadPinnedPagesSection
            environmentId={LOCAL_ENV_ID}
            threadId={moveThreadId}
            workspaceRoot="/work/proj-a"
          />
        </SharedTooltipProvider>,
      );

      await expect.element(page.getByText("项目A架构约定")).toBeVisible();

      // Move thread to Project B: while Project B response is still pending, Project A's cached data MUST NOT render
      await screen.rerender(
        <SharedTooltipProvider>
          <ThreadPinnedPagesSection
            environmentId={LOCAL_ENV_ID}
            threadId={moveThreadId}
            workspaceRoot="/work/proj-b"
          />
        </SharedTooltipProvider>,
      );
      expect(document.querySelector('[data-thread-pinned-pages-section="true"]')).toBeNull();
      expect(document.body.textContent).not.toContain("项目A架构约定");

      // Resolve Project B response -> Project B's bankId and items render and save under bank-b
      projectBDeferred.resolve(
        jsonResponse({
          bound: true,
          bankId: "bank-b",
          items: [
            {
              kind: "page",
              id: "kp-b1",
              name: "项目B发布规范",
              folderPath: "",
              consultScenario: "",
              globalConsult: false,
              exists: true,
            },
          ],
          usingProjectDefaults: false,
          pendingInjection: false,
          lastInjectedAt: null,
        }),
      );
      await expect.element(page.getByText("项目B发布规范")).toBeVisible();
      expect(document.body.textContent).not.toContain("项目A架构约定");

      await userEvent.click(page.getByRole("button", { name: "移除 项目B发布规范" }));
      await vi.waitFor(() => {
        expect(putCalls).toHaveLength(1);
      });
      expect(putCalls[0]).toMatchObject({
        bankId: "bank-b",
        workspaceRoot: "/work/proj-b",
      });

      // Moving to Project C whose fetch fails must NOT fall back to Project B's cached items
      await screen.rerender(
        <SharedTooltipProvider>
          <ThreadPinnedPagesSection
            environmentId={LOCAL_ENV_ID}
            threadId={moveThreadId}
            workspaceRoot="/work/proj-c-error"
          />
        </SharedTooltipProvider>,
      );
      await vi.waitFor(() => {
        const stored =
          useThreadPinnedPagesStore.getState().entries[`${LOCAL_ENV_ID}\0${moveThreadId}`];
        expect(stored?.error).toBeTruthy();
        expect(stored?.data).toBeNull();
      });
      expect(document.querySelector('[data-thread-pinned-pages-section="true"]')).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
