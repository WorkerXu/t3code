import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { SidebarProvider } from "../../components/ui/sidebar";
import { ToastProvider } from "../../components/ui/toast";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import {
  WorkbenchApiError,
  describeWorkbenchError,
  startLibraryCrawl,
  uploadDingTalkAttachment,
  uploadLibraryFile,
  type LibraryCrawlJobData,
  type LibraryFileEntry,
  type LibraryFolderEntry,
  type LibraryHistoricalAttachmentData,
  type LibraryStatusData,
} from "../workbench/api";
import { LIBRARY_CLIP_PAYLOAD_MESSAGE, LIBRARY_CLIP_READY_MESSAGE } from "./clipBookmarklet";
import { CLIPPER_GUIDE_DISMISSED_STORAGE_KEY } from "./clipperGuide";
import { LibraryPage } from "./LibraryPage";
import { SaveAttachmentToLibraryButton } from "./SaveAttachmentToLibraryButton";

let mockLocalEnvironmentId: string | null = "env-local";

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (mockLocalEnvironmentId as never)
        : actual.useAtomValue(atom as never),
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeStatus(overrides: Partial<LibraryStatusData> = {}): LibraryStatusData {
  return {
    engine: "hindsight_kb",
    bankId: "workbench-library",
    available: true,
    errorCode: null,
    errorMessage: null,
    libraryDir: "/home/ubuntu/.t3/library",
    index: {
      state: "ready",
      indexedFiles: 1,
      pendingFiles: 0,
      failedFiles: 0,
      totalFiles: 1,
      documentsByMediaType: { text: 1, document: 0, image: 0, audio: 0, video: 0 },
      lastIndexedAt: 1760000000000,
      lastError: null,
    },
    activeCrawlJobs: 0,
    ...overrides,
  };
}

function stubFetch(localEnvironmentId: string | null) {
  mockLocalEnvironmentId = localEnvironmentId;
  resetWorkbenchHealthCache();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
    },
  };
}

function readHeader(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return found ? found[1] : null;
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry ? entry[1] : null;
}

async function useViewport(width: number, height: number) {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return {
    [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
  };
}

describe("LibraryPage", () => {
  it("shows local-only notice when local environment is unavailable", async () => {
    using env = stubFetch(null);
    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("本地资料库仅在运行 Sidecar 的本机环境可用"),
    );
    expect(env.fetchMock).not.toHaveBeenCalled();
  });

  it("creates collections, streams uploads with octet-stream + X-Workbench-Filename, and rejects unsupported binaries with Chinese toast", async () => {
    using env = stubFetch("env-local");
    const folders: LibraryFolderEntry[] = [];
    const files: LibraryFileEntry[] = [];
    const uploadedHeaders: Array<{
      readonly contentType: string | null;
      readonly encodedName: string | null;
      readonly url: string;
    }> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(
          makeStatus({
            index: {
              state: files.length > 0 ? "ready" : "empty",
              indexedFiles: files.length,
              pendingFiles: 0,
              failedFiles: 0,
              totalFiles: files.length,
              documentsByMediaType: {
                text: files.filter((f) => f.mediaType === "text").length,
                document: files.filter((f) => f.mediaType === "document").length,
                image: files.filter((f) => f.mediaType === "image").length,
                audio: files.filter((f) => f.mediaType === "audio").length,
                video: files.filter((f) => f.mediaType === "video").length,
              },
              lastIndexedAt: 1760000000000,
              lastError: null,
            },
          }),
        );
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({
          folders,
          files,
          totalFiles: files.length,
          totalSizeBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
        });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/folders") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { path: string };
        const entry: LibraryFolderEntry = {
          path: body.path,
          name: body.path.split("/").at(-1) ?? body.path,
          parentPath: "",
          fileCount: 0,
          updatedAt: 1760000000000,
        };
        folders.push(entry);
        return jsonResponse({ ok: true, folder: entry });
      }
      if (url.includes("/api/workbench/library/upload") && method === "POST") {
        const encodedName = readHeader(init?.headers, "X-Workbench-Filename");
        const contentType = readHeader(init?.headers, "Content-Type");
        uploadedHeaders.push({ contentType, encodedName, url });
        const decodedName = encodedName ? decodeURIComponent(encodedName) : "doc.md";
        const parsedUrl = new URL(url, "http://localhost");
        const folder = parsedUrl.searchParams.get("folder") ?? "";
        const isPdf = decodedName.toLowerCase().endsWith(".pdf");
        const entry: LibraryFileEntry = {
          path: folder ? `${folder}/${decodedName}` : decodedName,
          name: decodedName,
          folder,
          extension: isPdf ? ".pdf" : ".md",
          mediaType: isPdf ? "document" : "text",
          mimeType: isPdf ? "application/pdf" : "text/markdown",
          sizeBytes: 128,
          updatedAt: 1760000000000,
        };
        files.push(entry);
        return jsonResponse({ ok: true, file: entry, indexingTriggered: true });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("本地资料库"));

    // Create a collection
    const newFolderBtn = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("新建合集"),
    );
    expect(newFolderBtn).toBeDefined();
    await act(async () => {
      newFolderBtn!.click();
    });
    const folderInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="合集名称，如 api-docs"]',
    );
    expect(folderInput).not.toBeNull();
    await userEvent.type(folderInput!, "设计文档");
    const createBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "创建",
    );
    await act(async () => {
      createBtn!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("设计文档"));

    // Upload a Markdown document + a supported PDF + an unsupported ZIP in one batch
    const uploadInput = document.querySelector<HTMLInputElement>(
      'input[data-library-upload-input="true"]',
    );
    expect(uploadInput).not.toBeNull();
    const mdFile = new File(["# 架构设计\n\n正文内容"], "架构指南.md", {
      type: "text/markdown",
    });
    const pdfFile = new File(["%PDF-1.4"], "手册.pdf", { type: "application/pdf" });
    const zipFile = new File(["PK\x03\x04"], "归档.zip", { type: "application/zip" });
    await userEvent.upload(uploadInput!, [mdFile, pdfFile, zipFile]);

    await vi.waitFor(() => expect(uploadedHeaders).toHaveLength(2));
    expect(uploadedHeaders[0]?.contentType).toBe("application/octet-stream");
    expect(uploadedHeaders[0]?.encodedName).toBe(encodeURIComponent("架构指南.md"));
    expect(uploadedHeaders[0]?.url).toContain(encodeURIComponent("设计文档"));
    expect(uploadedHeaders[1]?.contentType).toBe("application/octet-stream");
    expect(uploadedHeaders[1]?.encodedName).toBe(encodeURIComponent("手册.pdf"));
    expect(uploadedHeaders[1]?.url).toContain(encodeURIComponent("设计文档"));

    await vi.waitFor(() => expect(document.body.textContent).toContain("架构指南.md"));
    await vi.waitFor(() => expect(document.body.textContent).toContain("手册.pdf"));
    await vi.waitFor(() => expect(document.body.textContent).toContain("不支持的文件格式"));
  });

  it("runs semantic search, opens portaled preview modal and closes on Escape, triggers rebuild without model selector, crawls with polling & cancel, and imports historical attachments", async () => {
    using env = stubFetch("env-local");
    const files: LibraryFileEntry[] = [
      {
        path: "guides/auth.md",
        name: "auth.md",
        folder: "guides",
        extension: ".md",
        mediaType: "text",
        mimeType: "text/markdown",
        sizeBytes: 512,
        updatedAt: 1760000000000,
      },
    ];
    const folders: LibraryFolderEntry[] = [
      {
        path: "guides",
        name: "guides",
        parentPath: "",
        fileCount: 1,
        updatedAt: 1760000000000,
      },
    ];
    let crawlJob: LibraryCrawlJobData | null = null;
    let crawlPollCount = 0;
    const reindexPayloads: Array<Record<string, unknown>> = [];
    const importPayloads: Array<Record<string, unknown>> = [];
    let cancelledJobId: string | null = null;

    const historicalItems: LibraryHistoricalAttachmentData[] = [
      {
        attachmentId: "att-1",
        fileName: "release-notes.md",
        extension: ".md",
        mediaType: "text",
        mimeType: "text/markdown",
        sizeBytes: 340,
        threadTitle: "发版回顾对话",
        createdAt: 1760000000000,
      },
    ];

    const realSetInterval = window.setInterval.bind(window);
    const intervalCallbacks: Array<() => void> = [];
    const setIntervalSpy = vi.spyOn(window, "setInterval").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
    ) => {
      if (typeof handler === "function") {
        intervalCallbacks.push(handler as () => void);
      }
      return realSetInterval(() => undefined, timeout ?? 60_000);
    }) as typeof window.setInterval);

    try {
      env.fetchMock.mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/api/workbench/health")) {
          return jsonResponse({
            ok: true,
            pid: 100,
            uptimeMs: 100,
            localEnvironmentId: "env-local",
          });
        }
        if (url.includes("/api/workbench/library/status")) {
          return jsonResponse(
            makeStatus({
              activeCrawlJobs: crawlJob && crawlJob.state === "running" ? 1 : 0,
              index: {
                state: "ready",
                indexedFiles: files.length,
                pendingFiles: 0,
                failedFiles: 0,
                totalFiles: files.length,
                documentsByMediaType: {
                  text: files.length,
                  document: 0,
                  image: 0,
                  audio: 0,
                  video: 0,
                },
                lastIndexedAt: 1760000000000,
                lastError: null,
              },
            }),
          );
        }
        if (url.includes("/api/workbench/library/tree")) {
          return jsonResponse({
            folders,
            files,
            totalFiles: files.length,
            totalSizeBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
          });
        }
        if (url.includes("/api/workbench/library/search") && method === "POST") {
          return jsonResponse({
            query: "OAuth 鉴权流程",
            durationMs: 18,
            hits: [
              {
                id: "hit-1",
                path: "guides/auth.md",
                fileName: "auth.md",
                folder: "guides",
                mediaType: "text",
                mimeType: "text/markdown",
                documentId: "lib-auth",
                passageIndex: 0,
                page: null,
                startMs: null,
                endMs: null,
                hasPassageMedia: false,
                rank: 1,
                score: 0.92,
                kind: "section",
                heading: "鉴权说明",
                scope: "guides",
                startLine: 3,
                endLine: 8,
                snippet: "使用 OAuth2 Bearer Token 完成会话校验。",
              },
            ],
          });
        }
        if (url.includes("/api/workbench/library/file") && method === "GET") {
          return jsonResponse({
            file: files[0]!,
            mediaType: "text",
            mimeType: "text/markdown",
            previewableAsText: true,
            content: "# 鉴权说明\n\n使用 OAuth2 Bearer Token 完成会话校验。",
            truncated: false,
            totalChars: 28,
          });
        }
        if (url.includes("/api/workbench/library/reindex") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          reindexPayloads.push(body);
          return jsonResponse({
            ok: true,
            started: true,
            index: {
              state: "ready",
              indexedFiles: files.length,
              pendingFiles: 0,
              failedFiles: 0,
              totalFiles: files.length,
              documentsByMediaType: {
                text: files.length,
                document: 0,
                image: 0,
                audio: 0,
                video: 0,
              },
              lastIndexedAt: 1760000001000,
              lastError: null,
            },
          });
        }
        if (url.includes("/api/workbench/library/crawl/") && method === "DELETE") {
          cancelledJobId = "job-crawl-1";
          crawlJob = {
            ...crawlJob!,
            state: "cancelled",
            finishedAt: 1760000005000,
          };
          return jsonResponse({ ok: true, job: crawlJob });
        }
        if (url.includes("/api/workbench/library/crawl") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            url: string;
            mode: "scrape" | "crawl";
            folder?: string;
            limit?: number;
            maxDepth?: number;
            browser?: "auto" | "never" | "always";
            entireDomain?: boolean;
            includePaths?: readonly string[];
            excludePaths?: readonly string[];
            concurrency?: number;
            ignoreRobots?: boolean;
          };
          crawlJob = {
            jobId: "job-crawl-1",
            url: body.url,
            host: "docs.example.com",
            mode: body.mode,
            folder: body.folder ?? "web/docs.example.com",
            limit: body.limit ?? 50,
            maxDepth: body.maxDepth ?? 2,
            browser: body.browser ?? "auto",
            entireDomain: body.entireDomain ?? false,
            includePaths: body.includePaths ?? [],
            excludePaths: body.excludePaths ?? [],
            concurrency: body.concurrency ?? null,
            ignoreRobots: body.ignoreRobots ?? false,
            state: "running",
            savedFiles: 1,
            startedAt: 1760000000000,
            finishedAt: null,
            error: null,
          };
          return jsonResponse({ ok: true, job: crawlJob });
        }
        if (url.includes("/api/workbench/library/crawl") && method === "GET") {
          if (crawlJob && crawlJob.state === "running") {
            crawlPollCount += 1;
            crawlJob = { ...crawlJob, savedFiles: 1 + crawlPollCount * 3 };
          }
          return jsonResponse({ jobs: crawlJob ? [crawlJob] : [] });
        }
        if (url.includes("/api/workbench/library/attachments") && method === "GET") {
          return jsonResponse({ items: historicalItems });
        }
        if (url.includes("/api/workbench/library/attachment-raw") && method === "GET") {
          return new Response("# 发版说明\n\n本次发版新增资料库导入。", {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
          });
        }
        if (url.includes("/api/workbench/library/import-attachments") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          importPayloads.push(body);
          const importedFile: LibraryFileEntry = {
            path: "guides/release-notes.md",
            name: "release-notes.md",
            folder: "guides",
            extension: ".md",
            mediaType: "text",
            mimeType: "text/markdown",
            sizeBytes: 340,
            updatedAt: 1760000002000,
          };
          files.push(importedFile);
          return jsonResponse({ ok: true, imported: [importedFile], skipped: [] });
        }
        return jsonResponse({ error: { code: "not_found", message: url } }, 404);
      });

      await using _screen = await render(
        <SidebarProvider defaultOpen>
          <ToastProvider>
            <LibraryPage />
          </ToastProvider>
        </SidebarProvider>,
      );

      await vi.waitFor(() => expect(document.body.textContent).toContain("auth.md"));

      // 1. Semantic search -> click hit -> portaled preview modal -> close on Escape
      const searchInput = document.querySelector<HTMLInputElement>(
        'input[aria-label="语义检索本地资料库"]',
      );
      expect(searchInput).not.toBeNull();
      await userEvent.type(searchInput!, "OAuth 鉴权流程{Enter}");
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("使用 OAuth2 Bearer Token 完成会话校验。"),
      );
      expect(document.body.textContent).toContain("L3-L8");

      const previewBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "预览全文",
      );
      await act(async () => {
        previewBtn!.click();
      });

      await vi.waitFor(() => {
        const modal = document.body.querySelector('div[role="dialog"][aria-modal="true"]');
        expect(modal).not.toBeNull();
        expect(modal?.parentElement).toBe(document.body);
        expect(modal?.textContent).toContain("# 鉴权说明");
      });

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await vi.waitFor(() =>
        expect(document.body.querySelector('div[role="dialog"][aria-modal="true"]')).toBeNull(),
      );

      // 2. Local embedding model selector is removed; clicking 重建索引 triggers Hindsight KB rebuild
      expect(document.querySelector('select[aria-label="选择向量模型"]')).toBeNull();
      const rebuildBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "重建索引",
      );
      expect(rebuildBtn).toBeDefined();
      await act(async () => {
        rebuildBtn!.click();
      });
      await vi.waitFor(() => expect(reindexPayloads).toHaveLength(1));
      expect(reindexPayloads[0]).toEqual({
        environmentId: "env-local",
        rebuild: true,
      });

      // 3. Open crawl dialog -> submit whole-site crawl -> verify progress polling -> cancel
      const openCrawlBtn = [...document.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("抓取入库"),
      );
      await act(async () => {
        openCrawlBtn!.click();
      });
      await vi.waitFor(() =>
        expect(
          document.body.querySelector('div[role="dialog"][aria-label="抓取网页或整站入库"]'),
        ).not.toBeNull(),
      );

      const crawlModeBtn = [...document.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("整站抓取"),
      );
      await act(async () => {
        crawlModeBtn!.click();
      });
      const crawlUrlInput = document.querySelector<HTMLInputElement>("#library-crawl-url");
      await userEvent.type(crawlUrlInput!, "https://docs.example.com/start");
      const startCrawlBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "开始整站抓取",
      );
      await act(async () => {
        startCrawlBtn!.click();
      });

      await vi.waitFor(() => expect(document.body.textContent).toContain("已保存 1 篇"));
      expect(intervalCallbacks.length).toBeGreaterThan(0);

      // Trigger poll tick deterministically
      await act(async () => {
        intervalCallbacks.at(-1)?.();
      });
      await vi.waitFor(() => expect(document.body.textContent).toContain("已保存 4 篇"));

      const cancelCrawlBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "取消抓取",
      );
      expect(cancelCrawlBtn).toBeDefined();
      await act(async () => {
        cancelCrawlBtn!.click();
      });
      await vi.waitFor(() => expect(cancelledJobId).toBe("job-crawl-1"));
      await vi.waitFor(() => expect(document.body.textContent).toContain("已取消"));

      // 4. Open historical attachments dialog -> select -> import
      const importTriggerBtn = [...document.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("历史附件"),
      );
      await act(async () => {
        importTriggerBtn!.click();
      });
      await vi.waitFor(() => expect(document.body.textContent).toContain("release-notes.md"));

      const attachmentCheckbox = document.querySelector<HTMLButtonElement>(
        'button[role="checkbox"][aria-label="选择 release-notes.md"]',
      );
      expect(attachmentCheckbox).not.toBeNull();
      await act(async () => {
        attachmentCheckbox!.click();
      });
      const importFolderSelect =
        document.querySelector<HTMLSelectElement>("#library-import-folder");
      await userEvent.selectOptions(importFolderSelect!, "guides");

      const confirmImportBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "导入到资料库",
      );
      await act(async () => {
        confirmImportBtn!.click();
      });

      await vi.waitFor(() => expect(importPayloads).toHaveLength(1));
      expect(importPayloads[0]).toMatchObject({
        environmentId: "env-local",
        attachmentIds: ["att-1"],
        folder: "guides",
      });
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("normalizes Sidecar response payloads and supports inline file rename and inline delete confirm", async () => {
    using env = stubFetch("env-local");
    let currentPath = "guides/old.md";
    let deleted = false;
    const renamePayloads: Array<Record<string, unknown>> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse({
          engine: "hindsight_kb",
          bankId: "workbench-library",
          available: true,
          errorCode: null,
          errorMessage: null,
          libraryDir: "/tmp/library",
          index: {
            state: deleted ? "empty" : "ready",
            indexing: false,
            queued: false,
            indexedFiles: deleted ? 0 : 1,
            pendingFiles: 0,
            failedFiles: 0,
            totalFiles: deleted ? 0 : 1,
            documentsByMediaType: {
              text: deleted ? 0 : 1,
              document: 0,
              image: 0,
              audio: 0,
              video: 0,
            },
            lastIndexedAt: 1760000000000,
            lastError: null,
          },
          activeCrawlJobs: 0,
        });
      }
      if (url.includes("/api/workbench/library/tree")) {
        const parsed = new URL(url, "http://localhost");
        const folder = parsed.searchParams.get("folder") ?? "";
        if (folder === "guides") {
          return jsonResponse({
            rootDir: "/tmp/library",
            folder: "guides",
            folders: [],
            files: deleted
              ? []
              : [
                  {
                    kind: "file",
                    name: currentPath.split("/").at(-1) ?? currentPath,
                    path: currentPath,
                    parentPath: "guides",
                    sizeBytes: 256,
                    mtimeMs: 1760000000000,
                    ext: ".md",
                  },
                ],
            entries: [],
            allFolders: ["guides"],
            totalFiles: deleted ? 0 : 1,
            totalBytes: deleted ? 0 : 256,
          });
        }
        return jsonResponse({
          rootDir: "/tmp/library",
          folder: "",
          folders: [
            {
              kind: "folder",
              name: "guides",
              path: "guides",
              parentPath: "",
              sizeBytes: 0,
              mtimeMs: 1760000000000,
              fileCount: deleted ? 0 : 1,
            },
          ],
          files: [],
          entries: [],
          allFolders: ["guides"],
          totalFiles: deleted ? 0 : 1,
          totalBytes: deleted ? 0 : 256,
        });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/file") && method === "GET") {
        return jsonResponse({
          ok: true,
          file: {
            path: currentPath,
            name: currentPath.split("/").at(-1) ?? currentPath,
            ext: ".md",
            sizeBytes: 256,
            mtimeMs: 1760000000000,
            totalLines: 3,
            content: "# Sidecar 文档正文\n\n来自嵌套文件结构。",
            truncated: false,
          },
        });
      }
      if (url.includes("/api/workbench/library/file") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { path: string; nextPath: string };
        renamePayloads.push(body);
        currentPath = body.nextPath;
        return jsonResponse({
          ok: true,
          file: {
            kind: "file",
            name: currentPath.split("/").at(-1) ?? currentPath,
            path: currentPath,
            parentPath: "guides",
            sizeBytes: 256,
            mtimeMs: 1760000001000,
            ext: ".md",
          },
        });
      }
      if (url.includes("/api/workbench/library/file") && method === "DELETE") {
        deleted = true;
        return jsonResponse({
          ok: true,
          deleted: true,
          path: currentPath,
          indexingTriggered: true,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("old.md"));
    expect(document.body.textContent).toContain("已索引 1/1 篇");

    // Preview reads nested `{ ok: true, file: { content } }` payload cleanly
    const previewBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="预览 old.md"]',
    );
    await act(async () => {
      previewBtn!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Sidecar 文档正文"));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // Inline rename
    const renameBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="重命名 old.md"]',
    );
    await act(async () => {
      renameBtn!.click();
    });
    const renameInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="重命名 old.md"]',
    );
    expect(renameInput).not.toBeNull();
    await userEvent.clear(renameInput!);
    await userEvent.type(renameInput!, "guides/renamed.md{Enter}");
    await vi.waitFor(() => expect(renamePayloads).toHaveLength(1));
    await vi.waitFor(() => expect(document.body.textContent).toContain("renamed.md"));

    // Inline delete with confirmation
    const deleteBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="删除 renamed.md"]',
    );
    await act(async () => {
      deleteBtn!.click();
    });
    const confirmDeleteBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "确认删除",
    );
    await act(async () => {
      confirmDeleteBtn!.click();
    });
    await vi.waitFor(() => expect(deleted).toBe(true));
    await vi.waitFor(() => expect(document.body.textContent).toContain("本地资料库暂无文档"));
  });

  it("collapses advanced crawl options by default, validates invalid regex client-side, and posts all 6 advanced crawl parameters", async () => {
    using env = stubFetch("env-local");
    const crawlPayloads: Array<Record<string, unknown>> = [];
    let latestCrawlJob: LibraryCrawlJobData | null = null;

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(makeStatus());
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({ folders: [], files: [], totalFiles: 0, totalSizeBytes: 0 });
      }
      if (url.includes("/api/workbench/library/crawl") && method === "GET") {
        return jsonResponse({ jobs: latestCrawlJob ? [latestCrawlJob] : [] });
      }
      if (url.includes("/api/workbench/library/crawl") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        crawlPayloads.push(body);
        latestCrawlJob = {
          jobId: "job-adv-1",
          url: String(body.url ?? ""),
          host: "docs.example.com",
          mode: body.mode === "crawl" ? "crawl" : "scrape",
          folder: typeof body.folder === "string" ? body.folder : "web/docs.example.com",
          limit: typeof body.limit === "number" ? body.limit : 50,
          maxDepth: typeof body.maxDepth === "number" ? body.maxDepth : 2,
          browser: body.browser === "never" || body.browser === "always" ? body.browser : "auto",
          entireDomain: body.entireDomain === true,
          includePaths: Array.isArray(body.includePaths)
            ? body.includePaths.filter((item): item is string => typeof item === "string")
            : [],
          excludePaths: Array.isArray(body.excludePaths)
            ? body.excludePaths.filter((item): item is string => typeof item === "string")
            : [],
          concurrency: typeof body.concurrency === "number" ? body.concurrency : null,
          ignoreRobots: body.ignoreRobots === true,
          state: "done",
          savedFiles: 3,
          startedAt: 1760000000000,
          finishedAt: 1760000001000,
          error: null,
        };
        return jsonResponse({ ok: true, job: latestCrawlJob });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("本地资料库"));

    // Open crawl dialog
    const openCrawlBtn = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("抓取入库"),
    );
    expect(openCrawlBtn).toBeDefined();
    await act(async () => {
      openCrawlBtn!.click();
    });

    await vi.waitFor(() =>
      expect(
        document.body.querySelector('div[role="dialog"][aria-label="抓取网页或整站入库"]'),
      ).not.toBeNull(),
    );

    // Single-page mode hides advanced crawl options
    expect(
      document.querySelector('button[aria-controls="library-crawl-advanced-panel"]'),
    ).toBeNull();

    // Switch to whole-site crawl mode
    const crawlModeBtn = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("整站抓取"),
    );
    await act(async () => {
      crawlModeBtn!.click();
    });

    // Verify relaxed limits & collapsed-by-default advanced toggle
    const limitInput = document.querySelector<HTMLInputElement>("#library-crawl-limit");
    const depthInput = document.querySelector<HTMLInputElement>("#library-crawl-depth");
    expect(limitInput?.max).toBe("500");
    expect(depthInput?.max).toBe("10");

    const advancedToggle = document.querySelector<HTMLButtonElement>(
      'button[aria-controls="library-crawl-advanced-panel"]',
    );
    expect(advancedToggle).not.toBeNull();
    expect(advancedToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("#library-crawl-advanced-panel")).toBeNull();

    // Expand advanced panel and verify all 6 controls are present
    await act(async () => {
      advancedToggle!.click();
    });
    expect(advancedToggle?.getAttribute("aria-expanded")).toBe("true");
    const panel = document.querySelector("#library-crawl-advanced-panel");
    expect(panel).not.toBeNull();

    const browserGroup = panel!.querySelector('[role="group"][aria-label="浏览器渲染策略"]');
    expect(browserGroup).not.toBeNull();
    const browserButtons = [...browserGroup!.querySelectorAll("button")];
    expect(browserButtons.map((btn) => btn.textContent?.trim())).toEqual([
      "自动",
      "禁用 Chrome",
      "强制渲染",
    ]);

    const concurrencyInput = panel!.querySelector<HTMLInputElement>("#library-crawl-concurrency");
    const includeTextarea = panel!.querySelector<HTMLTextAreaElement>(
      "#library-crawl-include-paths",
    );
    const excludeTextarea = panel!.querySelector<HTMLTextAreaElement>(
      "#library-crawl-exclude-paths",
    );
    const entireDomainCheckbox = panel!.querySelector<HTMLInputElement>(
      "#library-crawl-entire-domain",
    );
    const ignoreRobotsCheckbox = panel!.querySelector<HTMLInputElement>(
      "#library-crawl-ignore-robots",
    );
    expect(concurrencyInput).not.toBeNull();
    expect(includeTextarea).not.toBeNull();
    expect(excludeTextarea).not.toBeNull();
    expect(entireDomainCheckbox).not.toBeNull();
    expect(ignoreRobotsCheckbox).not.toBeNull();

    // Fill URL and an invalid include regex -> client blocks submit without issuing fetch
    const urlInput = document.querySelector<HTMLInputElement>("#library-crawl-url")!;
    await userEvent.fill(urlInput, "https://docs.example.com/start");
    await userEvent.fill(includeTextarea!, "[unclosed");

    const submitBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "开始整站抓取",
    )!;
    // Expanded dialog stays inside viewport and footer submit button stays visible without scrolling
    const dialogCard = document.body.querySelector<HTMLElement>(
      'div[role="dialog"][aria-label="抓取网页或整站入库"] > div',
    )!;
    expect(dialogCard.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(submitBtn.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);

    await act(async () => {
      submitBtn.click();
    });

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("包含路径规则不是有效的正则表达式"),
    );
    expect(crawlPayloads).toHaveLength(0);

    // Fix regex & configure all 6 advanced parameters + relaxed limit/depth
    await userEvent.fill(limitInput!, "500");
    await userEvent.fill(depthInput!, "10");

    const neverBrowserBtn = browserButtons.find(
      (btn) => btn.textContent?.trim() === "禁用 Chrome",
    )!;
    await act(async () => {
      neverBrowserBtn.click();
    });
    expect(neverBrowserBtn.getAttribute("aria-pressed")).toBe("true");

    await userEvent.fill(concurrencyInput!, "6");
    await userEvent.fill(includeTextarea!, "^/docs/\n-foo");
    await userEvent.fill(excludeTextarea!, "^/blog/\n^/changelog/");
    await userEvent.click(entireDomainCheckbox!);
    await userEvent.click(ignoreRobotsCheckbox!);

    // Badge on toggle reflects 6 configured items
    expect(advancedToggle?.textContent).toContain("已配置 6 项");

    // Submit and verify exact POST JSON payload
    await act(async () => {
      submitBtn.click();
    });

    await vi.waitFor(() => expect(crawlPayloads).toHaveLength(1));
    expect(crawlPayloads[0]).toEqual({
      environmentId: "env-local",
      url: "https://docs.example.com/start",
      mode: "crawl",
      limit: 500,
      maxDepth: 10,
      browser: "never",
      entireDomain: true,
      includePaths: ["^/docs/", "-foo"],
      excludePaths: ["^/blog/", "^/changelog/"],
      concurrency: 6,
      ignoreRobots: true,
    });

    // Verify configured tags display cleanly on the crawl job banner
    await vi.waitFor(() => expect(document.body.textContent).toContain("禁用 Chrome"));
    expect(document.body.textContent).toContain("全域名");
    expect(document.body.textContent).toContain("并发 6");
    expect(document.body.textContent).toContain("忽略 robots");
  });

  it("renders quick save-to-library button for supported multimodal non-library attachments and imports into 对话导入", async () => {
    mockLocalEnvironmentId = "env-local";
    resetWorkbenchHealthCache();
    const importPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/import-attachments")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        importPayloads.push(body);
        return jsonResponse({
          ok: true,
          imported: [
            {
              path: "对话导入/spec.md",
              name: "spec.md",
              folder: "对话导入",
              extension: ".md",
              mediaType: "text",
              mimeType: "text/markdown",
              sizeBytes: 120,
              updatedAt: 1760000000000,
            },
          ],
          skipped: [],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const onParentPreviewClick = vi.fn();
      await using _screen = await render(
        <ToastProvider>
          <div>
            <SaveAttachmentToLibraryButton
              environmentId="env-local"
              file={{
                type: "file",
                id: "att-md-1",
                name: "spec.md",
                mimeType: "text/markdown",
                sizeBytes: 120,
              }}
            />
            <SaveAttachmentToLibraryButton
              environmentId="env-local"
              file={{
                type: "file",
                id: "att-self-1",
                name: "library-existing.md",
                mimeType: "text/markdown",
                sizeBytes: 120,
              }}
            />
            <SaveAttachmentToLibraryButton
              environmentId="env-local"
              file={{
                type: "file",
                id: "att-pdf-1",
                name: "scan.pdf",
                mimeType: "application/pdf",
                sizeBytes: 4096,
              }}
            />
            <div className="group/media relative" onClick={onParentPreviewClick}>
              <SaveAttachmentToLibraryButton
                environmentId="env-local"
                appearance="floating"
                file={{
                  type: "image",
                  id: "att-img-1",
                  name: "diagram.png",
                  mimeType: "image/png",
                  sizeBytes: 2048,
                }}
              />
            </div>
            <div className="group/media relative">
              <SaveAttachmentToLibraryButton
                environmentId="env-local"
                appearance="floating"
                file={{
                  type: "file",
                  id: "att-vid-1",
                  name: "demo.mp4",
                  mimeType: "video/mp4",
                  sizeBytes: 4096,
                }}
              />
            </div>
            <SaveAttachmentToLibraryButton
              environmentId="env-local"
              file={{
                type: "file",
                id: "att-zip-1",
                name: "archive.zip",
                mimeType: "application/zip",
                sizeBytes: 8192,
              }}
            />
          </div>
        </ToastProvider>,
      );

      await vi.waitFor(() => {
        const btns = document.querySelectorAll('button[aria-label="存入本地资料库"]');
        expect(btns).toHaveLength(4);
      });

      const saveBtns = [
        ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="存入本地资料库"]'),
      ];
      await act(async () => {
        saveBtns[0]!.click();
      });

      await vi.waitFor(() => expect(importPayloads).toHaveLength(1));
      expect(importPayloads[0]).toMatchObject({
        environmentId: "env-local",
        attachmentIds: ["att-md-1"],
        folder: "对话导入",
        nameOverrides: { "att-md-1": "spec.md" },
      });

      // Clicking floating image corner button saves the image without bubbling to the preview wrapper
      const floatingImgBtn = saveBtns[2]!;
      expect(floatingImgBtn.parentElement?.className).toContain("absolute");
      await act(async () => {
        floatingImgBtn.click();
      });
      await vi.waitFor(() => expect(importPayloads).toHaveLength(2));
      expect(importPayloads[1]).toMatchObject({
        environmentId: "env-local",
        attachmentIds: ["att-img-1"],
        folder: "对话导入",
        nameOverrides: { "att-img-1": "diagram.png" },
      });
      expect(onParentPreviewClick).not.toHaveBeenCalled();

      await vi.waitFor(() =>
        expect(
          document.querySelectorAll('button[aria-label="已存入本地资料库"]').length,
        ).toBeGreaterThanOrEqual(2),
      );
      expect(document.body.textContent).toContain("已存入本地资料库（对话导入）");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves backend timeout messages and formats non-JSON 403/504 and flat JSON errors cleanly across workbench APIs", async () => {
    expect(describeWorkbenchError("timeout", "抓取网页超时，请稍后重试。")).toBe(
      "抓取网页超时，请稍后重试。",
    );
    expect(describeWorkbenchError("timeout")).toBe("请求超时，请检查网络连接后重试。");

    using env = stubFetch("env-local");

    // 1. JSON timeout preserves Sidecar message
    env.fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: "timeout", message: "抓取网页超时，请稍后重试。" } }, 504),
    );
    await expect(
      startLibraryCrawl("env-local", { url: "https://example.com/slow", mode: "scrape" }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError &&
        error.code === "timeout" &&
        error.status === 504 &&
        error.message === "抓取网页超时，请稍后重试。",
    );

    // 2. Non-JSON 403 HTML error page never falls back to 请求失败（workbench_error）。
    env.fetchMock.mockResolvedValueOnce(
      new Response("<html><body>403 Forbidden</body></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(
      startLibraryCrawl("env-local", { url: "https://example.com/blocked", mode: "scrape" }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError &&
        error.status === 403 &&
        error.message === "请求被拒绝或返回异常（HTTP 403），请稍后重试。" &&
        !error.message.includes("workbench_error"),
    );

    // 3. Non-JSON 504 HTML gateway timeout error page
    env.fetchMock.mockResolvedValueOnce(
      new Response("<html><body>504 Gateway Time-out</body></html>", {
        status: 504,
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(
      startLibraryCrawl("env-local", { url: "https://example.com/gateway", mode: "scrape" }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError &&
        error.status === 504 &&
        error.message === "服务暂时不可用（HTTP 504），请确认本机服务正常运行后重试。" &&
        !error.message.includes("workbench_error"),
    );

    // 4. Flat JSON string error and top-level message
    env.fetchMock.mockResolvedValueOnce(jsonResponse({ error: "上游访问受限" }, 403));
    await expect(
      startLibraryCrawl("env-local", { url: "https://example.com/flat-error", mode: "scrape" }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError &&
        error.status === 403 &&
        error.message === "上游访问受限",
    );

    env.fetchMock.mockResolvedValueOnce(jsonResponse({ message: "会话已过期，请重新登录" }, 401));
    await expect(
      startLibraryCrawl("env-local", { url: "https://example.com/top-msg", mode: "scrape" }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError &&
        error.status === 401 &&
        error.message === "会话已过期，请重新登录",
    );

    // 5. Upload endpoints reuse the same non-JSON 403/504 error formatting
    env.fetchMock.mockResolvedValueOnce(
      new Response("<html><body>403 Forbidden</body></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(
      uploadLibraryFile("env-local", {
        file: new File(["# hi"], "hi.md", { type: "text/markdown" }),
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError &&
        error.status === 403 &&
        error.message === "请求被拒绝或返回异常（HTTP 403），请稍后重试。",
    );

    env.fetchMock.mockResolvedValueOnce(
      new Response("<html><body>504 Gateway Time-out</body></html>", {
        status: 504,
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(
      uploadDingTalkAttachment("env-local", {
        conversationId: "cid-1",
        kind: "file",
        file: new File(["hello"], "note.txt", { type: "text/plain" }),
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkbenchApiError &&
        error.status === 504 &&
        error.message === "服务暂时不可用（HTTP 504），请确认本机服务正常运行后重试。",
    );
  });

  it("shows indexing notice instead of empty results when searching during background indexing and allows retrying once ready", async () => {
    using env = stubFetch("env-local");
    let indexingDone = false;
    let searchCalls = 0;
    const files: LibraryFileEntry[] = [
      {
        path: "guides/auth.md",
        name: "auth.md",
        folder: "guides",
        extension: ".md",
        mediaType: "text",
        mimeType: "text/markdown",
        sizeBytes: 512,
        updatedAt: 1760000000000,
      },
    ];

    const realSetInterval = window.setInterval.bind(window);
    const intervalCallbacks: Array<() => void> = [];
    const setIntervalSpy = vi.spyOn(window, "setInterval").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
    ) => {
      if (typeof handler === "function") {
        intervalCallbacks.push(handler as () => void);
      }
      return realSetInterval(() => undefined, timeout ?? 60_000);
    }) as typeof window.setInterval);

    try {
      env.fetchMock.mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/api/workbench/health")) {
          return jsonResponse({
            ok: true,
            pid: 100,
            uptimeMs: 100,
            localEnvironmentId: "env-local",
          });
        }
        if (url.includes("/api/workbench/library/status")) {
          return jsonResponse(
            makeStatus({
              index: {
                state: indexingDone ? "ready" : "indexing",
                indexedFiles: indexingDone ? 1 : 0,
                pendingFiles: indexingDone ? 0 : 1,
                failedFiles: 0,
                totalFiles: 1,
                documentsByMediaType: {
                  text: indexingDone ? 1 : 0,
                  document: 0,
                  image: 0,
                  audio: 0,
                  video: 0,
                },
                lastIndexedAt: 1760000000000,
                lastError: null,
              },
            }),
          );
        }
        if (url.includes("/api/workbench/library/tree")) {
          return jsonResponse({
            folders: [],
            files,
            totalFiles: files.length,
            totalSizeBytes: 512,
          });
        }
        if (url.includes("/api/workbench/library/crawl")) {
          return jsonResponse({ jobs: [] });
        }
        if (url.includes("/api/workbench/library/search") && method === "POST") {
          searchCalls += 1;
          if (!indexingDone) {
            return jsonResponse({
              query: "OAuth 鉴权",
              durationMs: 2,
              indexState: "indexing",
              notice: "资料库正在后台构建索引，暂不可执行检索，请等待索引完成后重试。",
              hits: [],
            });
          }
          return jsonResponse({
            query: "OAuth 鉴权",
            durationMs: 12,
            hits: [
              {
                id: "hit-1",
                path: "guides/auth.md",
                fileName: "auth.md",
                folder: "guides",
                mediaType: "text",
                mimeType: "text/markdown",
                documentId: "lib-auth",
                passageIndex: 0,
                page: null,
                startMs: null,
                endMs: null,
                hasPassageMedia: false,
                rank: 1,
                score: 0.94,
                kind: "section",
                heading: "鉴权说明",
                scope: "guides",
                startLine: 3,
                endLine: 8,
                snippet: "使用 OAuth2 Bearer Token 完成会话校验。",
              },
            ],
          });
        }
        return jsonResponse({ error: { code: "not_found", message: url } }, 404);
      });

      await using _screen = await render(
        <SidebarProvider defaultOpen>
          <ToastProvider>
            <LibraryPage />
          </ToastProvider>
        </SidebarProvider>,
      );

      // Lightweight indexing banner is visible before searching
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("正在后台构建索引，构建完成后即可检索"),
      );

      // Submit search while indexing is active
      const searchInput = document.querySelector<HTMLInputElement>(
        'input[aria-label="语义检索本地资料库"]',
      );
      expect(searchInput).not.toBeNull();
      await userEvent.type(searchInput!, "OAuth 鉴权{Enter}");

      await vi.waitFor(() =>
        expect(document.body.textContent).toContain(
          "资料库正在后台构建索引，暂不可执行检索，请等待索引完成后重试。",
        ),
      );
      expect(searchCalls).toBe(1);
      expect(document.body.textContent).toContain("索引构建中，暂未执行检索");
      expect(document.body.textContent).not.toContain("找到 0 条结果");
      expect(document.body.textContent).not.toContain("未找到匹配片段");
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(document.querySelector('[role="status"]')).not.toBeNull();

      // Indexing finishes on the next poll tick -> status card invites one-click retry
      indexingDone = true;
      expect(intervalCallbacks.length).toBeGreaterThan(0);
      await act(async () => {
        intervalCallbacks.at(-1)?.();
      });

      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("索引已构建完成，可立即重新检索。"),
      );
      expect(document.body.textContent).toContain("索引已就绪，可重新检索");

      const retryBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "重新检索",
      );
      expect(retryBtn).toBeDefined();
      await act(async () => {
        retryBtn!.click();
      });

      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("使用 OAuth2 Bearer Token 完成会话校验。"),
      );
      expect(searchCalls).toBe(2);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("clips pasted rich HTML via clip dialog, switches extraction mode, previews Markdown, and saves to chosen collection", async () => {
    using env = stubFetch("env-local");
    const folders: LibraryFolderEntry[] = [
      {
        path: "guides",
        name: "guides",
        parentPath: "",
        fileCount: 0,
        updatedAt: 1760000000000,
      },
    ];
    const files: LibraryFileEntry[] = [];
    const captureRequests: Array<Record<string, unknown>> = [];
    const commitRequests: Array<Record<string, unknown>> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(
          makeStatus({
            index: {
              state: files.length > 0 ? "ready" : "empty",
              indexedFiles: files.length,
              pendingFiles: 0,
              failedFiles: 0,
              totalFiles: files.length,
              documentsByMediaType: {
                text: files.length,
                document: 0,
                image: 0,
                audio: 0,
                video: 0,
              },
              lastIndexedAt: 1760000000000,
              lastError: null,
            },
          }),
        );
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({
          folders,
          files,
          totalFiles: files.length,
          totalSizeBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
        });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/capture/commit") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        commitRequests.push(body);
        const folder = typeof body.folder === "string" ? body.folder : "";
        const entry: LibraryFileEntry = {
          path: folder ? `${folder}/剪藏架构笔记.md` : "剪藏架构笔记.md",
          name: "剪藏架构笔记.md",
          folder,
          extension: ".md",
          mediaType: "text",
          mimeType: "text/markdown",
          sizeBytes: 256,
          updatedAt: 1760000002000,
        };
        files.push(entry);
        return jsonResponse({
          ok: true,
          entry,
          skipped: false,
          overwritten: false,
          indexTriggered: true,
        });
      }
      if (url.includes("/api/workbench/library/capture") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        captureRequests.push(body);
        const mode = body.mode === "full" ? "full" : "main";
        const markdown =
          mode === "full"
            ? "# 剪藏指南（全页）\n\n含导航与完整正文内容"
            : "# 剪藏指南\n\n精简后的正文内容";
        return jsonResponse({
          captureId: `cap-${captureRequests.length}`,
          title: "剪藏指南",
          sourceUrl: null,
          capturedUrl: null,
          folder: typeof body.folder === "string" ? body.folder : "",
          fileName: "剪藏指南.md",
          markdown,
          charCount: markdown.length,
          mode,
          selectionOnly: false,
          postsCaptured: null,
          conflict: null,
          warning: null,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("本地资料库"));

    // Click「剪藏网页」in toolbar
    const clipBtn = [...document.querySelectorAll<HTMLButtonElement>("header button")].find((btn) =>
      btn.textContent?.includes("剪藏网页"),
    );
    expect(clipBtn).toBeDefined();
    await act(async () => {
      clipBtn!.click();
    });

    const dialog = document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]');
    expect(dialog).not.toBeNull();

    // Dispatch rich HTML paste into textarea
    const pasteArea = dialog!.querySelector<HTMLTextAreaElement>("#library-clip-paste");
    expect(pasteArea).not.toBeNull();
    const dt = new DataTransfer();
    dt.setData("text/html", "<article><h1>剪藏指南</h1><p>富文本正文</p></article>");
    dt.setData("text/plain", "剪藏指南 富文本正文");
    await act(async () => {
      pasteArea!.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    });

    await vi.waitFor(() => expect(captureRequests).toHaveLength(1));
    expect(captureRequests[0]).toMatchObject({
      environmentId: "env-local",
      source: "paste",
      mode: "main",
      html: "<article><h1>剪藏指南</h1><p>富文本正文</p></article>",
    });
    await vi.waitFor(() =>
      expect(dialog!.querySelector('[data-clip-preview="true"]')?.textContent).toContain(
        "精简后的正文内容",
      ),
    );

    // Toggle extraction mode to「保留全页」-> automatically re-captures
    const fullModeBtn = [...dialog!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "保留全页",
    );
    expect(fullModeBtn).toBeDefined();
    await act(async () => {
      fullModeBtn!.click();
    });

    await vi.waitFor(() => expect(captureRequests).toHaveLength(2));
    expect(captureRequests[1]).toMatchObject({ mode: "full" });
    await vi.waitFor(() =>
      expect(dialog!.querySelector('[data-clip-preview="true"]')?.textContent).toContain(
        "含导航与完整正文内容",
      ),
    );

    // Choose collection chip「guides」and edit title, then commit
    const guidesChip = [...dialog!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "guides",
    );
    expect(guidesChip).toBeDefined();
    await act(async () => {
      guidesChip!.click();
    });
    const titleInput = dialog!.querySelector<HTMLInputElement>("#library-clip-title");
    expect(titleInput).not.toBeNull();
    await userEvent.clear(titleInput!);
    await userEvent.type(titleInput!, "剪藏架构笔记");

    const saveBtn = [...dialog!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "存入资料库",
    );
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
    });

    await vi.waitFor(() => expect(commitRequests).toHaveLength(1));
    expect(commitRequests[0]).toMatchObject({
      environmentId: "env-local",
      captureId: "cap-2",
      folder: "guides",
      title: "剪藏架构笔记",
    });

    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')).toBeNull(),
    );
    await vi.waitFor(() => expect(document.body.textContent).toContain("剪藏架构笔记.md"));
  });

  it("handles duplicate source conflicts with overwrite and save_as_new strategies", async () => {
    using env = stubFetch("env-local");
    const files: LibraryFileEntry[] = [
      {
        path: "web/linux-do/topic.md",
        name: "topic.md",
        folder: "web/linux-do",
        extension: ".md",
        mediaType: "text",
        mimeType: "text/markdown",
        sizeBytes: 120,
        updatedAt: 1760000000000,
      },
    ];
    const commitPayloads: Array<Record<string, unknown>> = [];
    let captureSeq = 0;

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(makeStatus());
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({
          folders: [
            {
              path: "web/linux-do",
              name: "linux-do",
              parentPath: "web",
              fileCount: files.length,
              updatedAt: 1760000000000,
            },
          ],
          files,
          totalFiles: files.length,
          totalSizeBytes: 240,
        });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/capture/commit") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        commitPayloads.push(body);
        const isOverwrite = body.onConflict === "overwrite";
        const entry: LibraryFileEntry = isOverwrite
          ? files[0]!
          : {
              path: "web/linux-do/topic-2.md",
              name: "topic-2.md",
              folder: "web/linux-do",
              extension: ".md",
              mediaType: "text",
              mimeType: "text/markdown",
              sizeBytes: 180,
              updatedAt: 1760000005000,
            };
        if (!isOverwrite) files.push(entry);
        return jsonResponse({
          ok: true,
          entry,
          skipped: false,
          overwritten: isOverwrite,
          indexTriggered: true,
        });
      }
      if (url.includes("/api/workbench/library/capture") && method === "POST") {
        captureSeq += 1;
        return jsonResponse({
          captureId: `cap-conflict-${captureSeq}`,
          title: "原帖更新",
          sourceUrl: "https://linux.do/t/demo/123",
          capturedUrl: "https://linux.do/t/demo/123/20",
          folder: "web/linux-do",
          fileName: "topic.md",
          markdown: "# 原帖更新\n\n新增楼层内容",
          charCount: 15,
          mode: "main",
          selectionOnly: false,
          postsCaptured: null,
          conflict: {
            existingPath: "web/linux-do/topic.md",
            existingTitle: "原帖",
            sameContent: false,
          },
          warning: null,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("topic.md"));

    const openAndPaste = async () => {
      const clipBtn = [...document.querySelectorAll<HTMLButtonElement>("header button")].find(
        (btn) => btn.textContent?.includes("剪藏网页"),
      );
      await act(async () => {
        clipBtn!.click();
      });
      const dialog = document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')!;
      const pasteArea = dialog.querySelector<HTMLTextAreaElement>("#library-clip-paste")!;
      const dt = new DataTransfer();
      dt.setData("text/html", "<p>新增楼层内容</p>");
      await act(async () => {
        pasteArea.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() =>
        expect(dialog.querySelector('[data-clip-conflict="true"]')?.textContent).toContain(
          "web/linux-do/topic.md",
        ),
      );
      return dialog;
    };

    // 1. Overwrite existing document
    const dialog1 = await openAndPaste();
    const overwriteRadio = [...dialog1.querySelectorAll('[role="radio"]')].find(
      (el) => el.textContent?.trim() === "覆盖更新",
    ) as HTMLButtonElement | undefined;
    expect(overwriteRadio).toBeDefined();
    expect(overwriteRadio!.getAttribute("aria-checked")).toBe("true");
    const saveBtn1 = [...dialog1.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "存入资料库",
    );
    await act(async () => {
      saveBtn1!.click();
    });
    await vi.waitFor(() => expect(commitPayloads).toHaveLength(1));
    expect(commitPayloads[0]).toMatchObject({ onConflict: "overwrite" });
    await vi.waitFor(() => expect(document.body.textContent).toContain("剪藏文档已覆盖更新"));

    // 2. Save as new document
    const dialog2 = await openAndPaste();
    const saveAsNewRadio = [...dialog2.querySelectorAll('[role="radio"]')].find(
      (el) => el.textContent?.trim() === "另存为新文档",
    ) as HTMLButtonElement | undefined;
    expect(saveAsNewRadio).toBeDefined();
    await act(async () => {
      saveAsNewRadio!.click();
    });
    expect(saveAsNewRadio!.getAttribute("aria-checked")).toBe("true");
    const saveBtn2 = [...dialog2.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "存入资料库",
    );
    await act(async () => {
      saveBtn2!.click();
    });
    await vi.waitFor(() => expect(commitPayloads).toHaveLength(2));
    expect(commitPayloads[1]).toMatchObject({ onConflict: "save_as_new" });
    await vi.waitFor(() => expect(document.body.textContent).toContain("topic-2.md"));
  });

  it("auto-opens clip dialog on ?clip=1&clipNonce=..., completes postMessage handshake, cleans URL, and renders bookmarklet tab with copy", async () => {
    using env = stubFetch("env-local");
    const originalHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const originalOpenerDescriptor = Object.getOwnPropertyDescriptor(window, "opener");
    const openerIframe = document.createElement("iframe");
    document.body.appendChild(openerIframe);
    const fakeOpener = openerIframe.contentWindow!;
    const openerPostMessage = vi
      .spyOn(fakeOpener, "postMessage")
      .mockImplementation(() => undefined);
    const captureRequests: Array<Record<string, unknown>> = [];

    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?clip=1&clipNonce=nonce-test-42`,
    );
    Object.defineProperty(window, "opener", {
      configurable: true,
      get: () => fakeOpener,
    });

    const writeTextSpy = vi.fn(async (_text: string) => undefined);
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    try {
      env.fetchMock.mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/api/workbench/health")) {
          return jsonResponse({
            ok: true,
            pid: 100,
            uptimeMs: 100,
            localEnvironmentId: "env-local",
          });
        }
        if (url.includes("/api/workbench/library/status")) {
          return jsonResponse(makeStatus());
        }
        if (url.includes("/api/workbench/library/tree")) {
          return jsonResponse({ folders: [], files: [], totalFiles: 0, totalSizeBytes: 0 });
        }
        if (url.includes("/api/workbench/library/crawl")) {
          return jsonResponse({ jobs: [] });
        }
        if (url.includes("/api/workbench/library/capture") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          captureRequests.push(body);
          return jsonResponse({
            captureId: "cap-bm-1",
            title: "Discourse 精华帖",
            sourceUrl: "https://linux.do/t/demo/123",
            capturedUrl: "https://linux.do/t/demo/123/8",
            folder: "web/linux-do",
            fileName: "Discourse-精华帖.md",
            markdown: "# Discourse 精华帖\n\n> alice:\n> 精华总结",
            charCount: 28,
            mode: "main",
            selectionOnly: body.selectionOnly === true,
            postsCaptured: typeof body.postsCaptured === "number" ? body.postsCaptured : null,
            conflict: null,
            warning: null,
          });
        }
        return jsonResponse({ error: { code: "not_found", message: url } }, 404);
      });

      await using _screen = await render(
        <SidebarProvider defaultOpen>
          <ToastProvider>
            <LibraryPage />
          </ToastProvider>
        </SidebarProvider>,
      );

      // Ready handshake message sent to window.opener with matching nonce
      await vi.waitFor(() =>
        expect(openerPostMessage).toHaveBeenCalledWith(
          { type: LIBRARY_CLIP_READY_MESSAGE, nonce: "nonce-test-42" },
          "*",
        ),
      );

      // Dialog opens automatically once envId resolves
      await vi.waitFor(() =>
        expect(document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')).not.toBeNull(),
      );

      // Wrong nonce is ignored
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: fakeOpener,
            origin: "https://linux.do",
            data: {
              type: LIBRARY_CLIP_PAYLOAD_MESSAGE,
              nonce: "wrong-nonce",
              payload: { html: "<p>ignored</p>" },
            },
          }),
        );
      });
      expect(captureRequests).toHaveLength(0);

      // Valid payload from window.opener with matching nonce triggers capture & cleans URL
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: fakeOpener,
            origin: "https://linux.do",
            data: {
              type: LIBRARY_CLIP_PAYLOAD_MESSAGE,
              nonce: "nonce-test-42",
              payload: {
                url: "https://linux.do/t/demo/123/8",
                title: "Discourse 精华帖 - LINUX DO",
                html: "<article><p>精华总结</p></article>",
                text: "精华总结",
                selectionOnly: true,
                postsCaptured: 6,
              },
            },
          }),
        );
      });

      await vi.waitFor(() => expect(captureRequests).toHaveLength(1));
      expect(captureRequests[0]).toMatchObject({
        source: "bookmarklet",
        url: "https://linux.do/t/demo/123/8",
        selectionOnly: true,
        postsCaptured: 6,
      });
      expect(window.location.search).toBe("");

      const dialog = document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')!;
      await vi.waitFor(() => expect(dialog.textContent).toContain("精华总结"));
      expect(dialog.textContent).toContain("仅选区");
      expect(dialog.textContent).toContain("已捕获 6 楼");

      // Switch to「浏览器书签」tab -> verify draggable href and copy button
      const bookmarkletTab = [...dialog.querySelectorAll('[role="tab"]')].find((el) =>
        el.textContent?.includes("浏览器书签"),
      ) as HTMLButtonElement | undefined;
      expect(bookmarkletTab).toBeDefined();
      await act(async () => {
        bookmarkletTab!.click();
      });

      const bookmarkletLink = dialog.querySelector<HTMLAnchorElement>(
        'a[data-clip-bookmarklet-link="true"]',
      );
      expect(bookmarkletLink).not.toBeNull();
      const href = bookmarkletLink!.getAttribute("href") ?? "";
      expect(href.startsWith("javascript:(function(){")).toBe(true);
      expect(href).toContain(window.location.origin);
      expect(href).toContain("/library?clip=1&clipNonce=");
      expect(href).toContain("ClipboardItem");

      const copyBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("复制书签代码"),
      );
      expect(copyBtn).toBeDefined();
      await act(async () => {
        copyBtn!.click();
      });
      await vi.waitFor(() => expect(writeTextSpy).toHaveBeenCalledWith(href));
      await vi.waitFor(() => expect(dialog.textContent).toContain("已复制"));
    } finally {
      openerPostMessage.mockRestore();
      openerIframe.remove();
      if (originalOpenerDescriptor) {
        Object.defineProperty(window, "opener", originalOpenerDescriptor);
      } else {
        Object.defineProperty(window, "opener", { configurable: true, value: null });
      }
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
      }
      window.history.replaceState(null, "", originalHref);
    }
  });

  it("renders guided userscript tab with platform install links, collapsible persisted guide, and clip token lifecycle", async () => {
    using env = stubFetch("env-local");
    window.localStorage.removeItem(CLIPPER_GUIDE_DISMISSED_STORAGE_KEY);

    let tokenConfigured = false;
    let tokenMasked: string | null = null;
    let rotateCount = 0;
    let revokeCount = 0;
    let scriptFetchCount = 0;

    const writeTextSpy = vi.fn(async (_text: string) => undefined);
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy },
    });
    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:t3-clipper-script");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    try {
      env.fetchMock.mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/api/workbench/health")) {
          return jsonResponse({
            ok: true,
            pid: 100,
            uptimeMs: 100,
            localEnvironmentId: "env-local",
          });
        }
        if (url.includes("/api/workbench/library/status")) {
          return jsonResponse(makeStatus());
        }
        if (url.includes("/api/workbench/library/tree")) {
          return jsonResponse({ folders: [], files: [], totalFiles: 0, totalSizeBytes: 0 });
        }
        if (url.includes("/api/workbench/library/crawl")) {
          return jsonResponse({ jobs: [] });
        }
        if (url.includes("/api/workbench/library/clip-token/rotate") && method === "POST") {
          rotateCount += 1;
          tokenConfigured = true;
          tokenMasked = rotateCount === 1 ? "••••a1b2" : "••••c3d4";
          return jsonResponse({ ok: true, configured: true, masked: tokenMasked });
        }
        if (url.includes("/api/workbench/library/clip-token") && method === "GET") {
          return jsonResponse({ ok: true, configured: tokenConfigured, masked: tokenMasked });
        }
        if (url.includes("/api/workbench/library/clip-token") && method === "DELETE") {
          revokeCount += 1;
          tokenConfigured = false;
          tokenMasked = null;
          return jsonResponse({ ok: true, configured: false, masked: null });
        }
        if (url.includes("/api/workbench/library/clipper-script") && method === "POST") {
          scriptFetchCount += 1;
          return jsonResponse({
            ok: true,
            filename: "t3-library-clipper.user.js",
            script: `// ==UserScript==\n// @name T3 资料库网页剪藏\n// ==/UserScript==\nconsole.log(${scriptFetchCount});`,
            masked: tokenMasked,
          });
        }
        return jsonResponse({ error: { code: "not_found", message: url } }, 404);
      });

      await using _screen = await render(
        <SidebarProvider defaultOpen>
          <ToastProvider>
            <LibraryPage />
          </ToastProvider>
        </SidebarProvider>,
      );

      await vi.waitFor(() => expect(document.body.textContent).toContain("本地资料库"));

      const clipBtn = [...document.querySelectorAll<HTMLButtonElement>("header button")].find(
        (btn) => btn.textContent?.includes("剪藏网页"),
      );
      expect(clipBtn).toBeDefined();
      await act(async () => {
        clipBtn!.click();
      });

      const dialog = document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')!;
      expect(dialog).not.toBeNull();

      const userscriptTab = [...dialog.querySelectorAll('[role="tab"]')].find((el) =>
        el.textContent?.includes("脚本剪藏"),
      ) as HTMLButtonElement | undefined;
      expect(userscriptTab).toBeDefined();
      expect(userscriptTab!.textContent).toContain("推荐");

      await act(async () => {
        userscriptTab!.click();
      });

      // Step 1 install guide is expanded by default
      await vi.waitFor(() =>
        expect(dialog.querySelector('[data-clip-manager-guide="true"]')).not.toBeNull(),
      );
      await vi.waitFor(() => expect(dialog.textContent).toContain("未生成"));

      // Toggle iPad platform -> Userscripts & Stay links visible
      const ipadBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("iPad / iPhone Safari"),
      );
      expect(ipadBtn).toBeDefined();
      await act(async () => {
        ipadBtn!.click();
      });
      expect(
        dialog.querySelector('a[href="https://apps.apple.com/app/userscripts/id1463298887"]'),
      ).not.toBeNull();
      expect(
        dialog.querySelector('a[href="https://apps.apple.com/app/stay-for-safari/id1591620171"]'),
      ).not.toBeNull();

      // Toggle desktop platform -> Tampermonkey & Violentmonkey links visible
      const desktopBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("电脑 Chrome / Edge"),
      );
      expect(desktopBtn).toBeDefined();
      await act(async () => {
        desktopBtn!.click();
      });
      expect(dialog.querySelector('a[href="https://www.tampermonkey.net/"]')).not.toBeNull();
      expect(dialog.querySelector('a[href="https://violentmonkey.github.io/"]')).not.toBeNull();

      // Collapse guide persists to localStorage, and re-expand clears it
      const dismissBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("我已安装，收起引导"),
      );
      expect(dismissBtn).toBeDefined();
      await act(async () => {
        dismissBtn!.click();
      });
      expect(dialog.querySelector('[data-clip-manager-guide="true"]')).toBeNull();
      expect(window.localStorage.getItem(CLIPPER_GUIDE_DISMISSED_STORAGE_KEY)).toBe("1");

      const reopenGuideBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("查看安装引导"),
      );
      expect(reopenGuideBtn).toBeDefined();
      await act(async () => {
        reopenGuideBtn!.click();
      });
      expect(dialog.querySelector('[data-clip-manager-guide="true"]')).not.toBeNull();
      expect(window.localStorage.getItem(CLIPPER_GUIDE_DISMISSED_STORAGE_KEY)).toBeNull();

      // Generate clip token
      const generateBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("生成剪藏令牌并准备脚本"),
      );
      expect(generateBtn).toBeDefined();
      await act(async () => {
        generateBtn!.click();
      });

      await vi.waitFor(() =>
        expect(dialog.querySelector('[data-clip-token-masked="true"]')?.textContent).toBe(
          "••••a1b2",
        ),
      );
      expect(rotateCount).toBe(1);

      const installLink = dialog.querySelector<HTMLAnchorElement>(
        'a[data-clip-userscript-install-link="true"]',
      );
      expect(installLink).not.toBeNull();
      expect(installLink!.getAttribute("href")).toBe(
        "/api/workbench/library/clipper.user.js?environmentId=env-local",
      );

      // Copy script code
      const copyScriptBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("复制脚本代码"),
      );
      expect(copyScriptBtn).toBeDefined();
      await act(async () => {
        copyScriptBtn!.click();
      });
      await vi.waitFor(() => expect(writeTextSpy).toHaveBeenCalledTimes(1));
      expect(writeTextSpy.mock.calls[0]?.[0]).toContain("==UserScript==");
      await vi.waitFor(() => expect(dialog.textContent).toContain("已复制"));

      // Download .user.js triggers Blob download
      const downloadBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("下载 .user.js"),
      );
      expect(downloadBtn).toBeDefined();
      await act(async () => {
        downloadBtn!.click();
      });
      await vi.waitFor(() => expect(createObjectUrlSpy).toHaveBeenCalledTimes(1));
      expect(scriptFetchCount).toBe(2);

      // Rotate token with inline confirm
      const rotateBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("重置令牌"),
      );
      expect(rotateBtn).toBeDefined();
      await act(async () => {
        rotateBtn!.click();
      });
      const confirmRotateBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("确认重置令牌"),
      );
      expect(confirmRotateBtn).toBeDefined();
      await act(async () => {
        confirmRotateBtn!.click();
      });
      await vi.waitFor(() =>
        expect(dialog.querySelector('[data-clip-token-masked="true"]')?.textContent).toBe(
          "••••c3d4",
        ),
      );
      expect(rotateCount).toBe(2);

      // Revoke token with inline confirm
      const revokeBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("停用令牌"),
      );
      expect(revokeBtn).toBeDefined();
      await act(async () => {
        revokeBtn!.click();
      });
      const confirmRevokeBtn = [...dialog.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("确认停用令牌"),
      );
      expect(confirmRevokeBtn).toBeDefined();
      await act(async () => {
        confirmRevokeBtn!.click();
      });
      await vi.waitFor(() => expect(dialog.textContent).toContain("未生成"));
      expect(revokeCount).toBe(1);
    } finally {
      window.localStorage.removeItem(CLIPPER_GUIDE_DISMISSED_STORAGE_KEY);
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
      }
    }
  });

  it("shows bookmarklet auto-close checkbox when launched with ?clip=1&clipPopup=1 and closes window only when checked", async () => {
    const originalHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => undefined);

    const runScenario = async (uncheckAutoClose: boolean) => {
      using env = stubFetch("env-local");
      window.history.replaceState(null, "", `${window.location.pathname}?clip=1&clipPopup=1`);

      env.fetchMock.mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/api/workbench/health")) {
          return jsonResponse({
            ok: true,
            pid: 100,
            uptimeMs: 100,
            localEnvironmentId: "env-local",
          });
        }
        if (url.includes("/api/workbench/library/status")) {
          return jsonResponse(makeStatus());
        }
        if (url.includes("/api/workbench/library/tree")) {
          return jsonResponse({ folders: [], files: [], totalFiles: 0, totalSizeBytes: 0 });
        }
        if (url.includes("/api/workbench/library/crawl")) {
          return jsonResponse({ jobs: [] });
        }
        if (url.includes("/api/workbench/library/capture/commit") && method === "POST") {
          return jsonResponse({
            ok: true,
            entry: {
              path: "popup-note.md",
              name: "popup-note.md",
              folder: "",
              extension: ".md",
              mediaType: "text",
              mimeType: "text/markdown",
              sizeBytes: 64,
              updatedAt: 1760000001000,
            },
            skipped: false,
            overwritten: false,
            indexTriggered: true,
          });
        }
        if (url.includes("/api/workbench/library/capture") && method === "POST") {
          return jsonResponse({
            captureId: "cap-popup-1",
            title: "弹窗剪藏",
            sourceUrl: null,
            capturedUrl: null,
            folder: "",
            fileName: "popup-note.md",
            markdown: "# 弹窗剪藏\n\n测试正文",
            charCount: 12,
            mode: "main",
            selectionOnly: false,
            postsCaptured: null,
            conflict: null,
            warning: null,
          });
        }
        return jsonResponse({ error: { code: "not_found", message: url } }, 404);
      });

      await using _screen = await render(
        <SidebarProvider defaultOpen>
          <ToastProvider>
            <LibraryPage />
          </ToastProvider>
        </SidebarProvider>,
      );

      await vi.waitFor(() =>
        expect(document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')).not.toBeNull(),
      );
      expect(window.location.search).toBe("");

      const dialog = document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')!;
      const autoCloseLabel = [...dialog.querySelectorAll("label")].find((el) =>
        el.textContent?.includes("保存后自动关闭窗口"),
      );
      expect(autoCloseLabel).toBeDefined();
      const autoCloseCheckbox =
        autoCloseLabel!.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(autoCloseCheckbox).not.toBeNull();
      expect(autoCloseCheckbox!.checked).toBe(true);

      if (uncheckAutoClose) {
        await act(async () => {
          autoCloseCheckbox!.click();
        });
        expect(autoCloseCheckbox!.checked).toBe(false);
      }

      const pasteArea = dialog.querySelector<HTMLTextAreaElement>("#library-clip-paste")!;
      const dt = new DataTransfer();
      dt.setData("text/plain", "测试正文");
      await act(async () => {
        pasteArea.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
        );
      });

      await vi.waitFor(() =>
        expect(dialog.querySelector('[data-clip-preview="true"]')?.textContent).toContain(
          "测试正文",
        ),
      );

      const saveBtn = [...dialog.querySelectorAll("button")].find(
        (btn) => btn.textContent?.trim() === "存入资料库",
      );
      expect(saveBtn).toBeDefined();
      await act(async () => {
        saveBtn!.click();
      });

      await vi.waitFor(() =>
        expect(document.querySelector('[role="dialog"][aria-label="剪藏网页入库"]')).toBeNull(),
      );
    };

    try {
      await runScenario(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      closeSpy.mockClear();
      await runScenario(true);
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      closeSpy.mockRestore();
      window.history.replaceState(null, "", originalHref);
    }
  });

  it("supports multimodal previews, media type filter capsules, and passage thumbnails/badges without embedding model selector", async () => {
    using env = stubFetch("env-local");
    const files: LibraryFileEntry[] = [
      {
        path: "media/poster.png",
        name: "poster.png",
        folder: "media",
        extension: ".png",
        mediaType: "image",
        mimeType: "image/png",
        sizeBytes: 4096,
        updatedAt: 1760000000000,
      },
      {
        path: "docs/report.docx",
        name: "report.docx",
        folder: "docs",
        extension: ".docx",
        mediaType: "document",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: 16384,
        updatedAt: 1760000000000,
      },
      {
        path: "media/podcast.mp3",
        name: "podcast.mp3",
        folder: "media",
        extension: ".mp3",
        mediaType: "audio",
        mimeType: "audio/mpeg",
        sizeBytes: 32768,
        updatedAt: 1760000000000,
      },
      {
        path: "docs/manual.pdf",
        name: "manual.pdf",
        folder: "docs",
        extension: ".pdf",
        mediaType: "document",
        mimeType: "application/pdf",
        sizeBytes: 65536,
        updatedAt: 1760000000000,
      },
      {
        path: "media/demo.mp4",
        name: "demo.mp4",
        folder: "media",
        extension: ".mp4",
        mediaType: "video",
        mimeType: "video/mp4",
        sizeBytes: 131072,
        updatedAt: 1760000000000,
      },
    ];
    const searchPayloads: Array<Record<string, unknown>> = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(
          makeStatus({
            index: {
              state: "ready",
              indexedFiles: files.length,
              pendingFiles: 0,
              failedFiles: 0,
              totalFiles: files.length,
              documentsByMediaType: {
                text: 0,
                document: 2,
                image: 1,
                audio: 1,
                video: 1,
              },
              lastIndexedAt: 1760000000000,
              lastError: null,
            },
          }),
        );
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({
          folders: [
            {
              path: "docs",
              name: "docs",
              parentPath: "",
              fileCount: 2,
              updatedAt: 1760000000000,
            },
            {
              path: "media",
              name: "media",
              parentPath: "",
              fileCount: 3,
              updatedAt: 1760000000000,
            },
          ],
          files,
          totalFiles: files.length,
          totalSizeBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
        });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/file") && method === "GET") {
        const parsed = new URL(url, "http://localhost");
        const targetPath = parsed.searchParams.get("path") ?? "";
        const found = files.find((f) => f.path === targetPath) ?? files[0]!;
        return jsonResponse({
          file: found,
          mediaType: found.mediaType,
          mimeType: found.mimeType,
          previewableAsText: false,
          content: "",
          truncated: false,
          totalChars: 0,
        });
      }
      if (url.includes("/api/workbench/library/search") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        searchPayloads.push(body);
        const mediaFilter = Array.isArray(body.mediaTypes) ? body.mediaTypes : [];
        const allHits = [
          {
            id: "hit-pdf",
            path: "docs/manual.pdf",
            fileName: "manual.pdf",
            folder: "docs",
            mediaType: "document",
            mimeType: "application/pdf",
            documentId: "lib-manual",
            passageIndex: 2,
            page: 3,
            startMs: null,
            endMs: null,
            hasPassageMedia: true,
            rank: 1,
            score: null,
            kind: "passage",
            heading: null,
            scope: null,
            startLine: 1,
            endLine: 1,
            snippet: "第三页季度架构指标汇总。",
          },
          {
            id: "hit-video",
            path: "media/demo.mp4",
            fileName: "demo.mp4",
            folder: "media",
            mediaType: "video",
            mimeType: "video/mp4",
            documentId: "lib-demo",
            passageIndex: 1,
            page: null,
            startMs: 12_000,
            endMs: 25_000,
            hasPassageMedia: false,
            rank: 2,
            score: null,
            kind: "passage",
            heading: null,
            scope: null,
            startLine: 1,
            endLine: 1,
            snippet: "演示多模态知识库检索流程。",
          },
        ];
        const filtered =
          mediaFilter.length > 0
            ? allHits.filter((hit) => mediaFilter.includes(hit.mediaType))
            : allHits;
        return jsonResponse({
          query: String(body.query ?? ""),
          durationMs: 24,
          hits: filtered,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("poster.png"));
    expect(document.querySelector('select[aria-label="选择向量模型"]')).toBeNull();

    // 1. Preview image file -> renders LibraryZoomableImage pointing to /api/workbench/library/raw with zoom toolbar & layered lightbox Escape
    const previewImgBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="预览 poster.png"]',
    );
    await act(async () => {
      previewImgBtn!.click();
    });
    const imageModal = await vi.waitFor(() => {
      const modal = document.body.querySelector<HTMLElement>(
        'div[role="dialog"][aria-label="预览资料文档"]',
      );
      const img = modal?.querySelector<HTMLImageElement>("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toContain("/api/workbench/library/raw?");
      expect(img?.getAttribute("src")).toContain(encodeURIComponent("media/poster.png"));
      expect(modal?.querySelector('[data-library-zoom-value="true"]')?.textContent).toBe("适应");
      return modal!;
    });

    // Zoom controls in main library image preview modal
    const modalZoomInBtn = imageModal.querySelector<HTMLButtonElement>(
      'button[aria-label="放大图片"]',
    );
    const modalOriginalBtn = [...imageModal.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "1:1 原图",
    );
    const modalFitBtn = [...imageModal.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "适应窗口",
    );
    expect(modalZoomInBtn).not.toBeNull();
    expect(modalOriginalBtn).toBeDefined();
    expect(modalFitBtn).toBeDefined();

    await act(async () => {
      modalZoomInBtn!.click();
    });
    await vi.waitFor(() =>
      expect(imageModal.querySelector('[data-library-zoom-value="true"]')?.textContent).toBe(
        "150%",
      ),
    );
    await act(async () => {
      modalOriginalBtn!.click();
    });
    await vi.waitFor(() =>
      expect(imageModal.querySelector('[data-library-zoom-value="true"]')?.textContent).toBe(
        "100%",
      ),
    );
    await act(async () => {
      modalFitBtn!.click();
    });
    await vi.waitFor(() =>
      expect(imageModal.querySelector('[data-library-zoom-value="true"]')?.textContent).toBe(
        "适应",
      ),
    );

    // Click image in fit mode -> opens fullscreen lightbox portaled to document.body
    const modalImg = imageModal.querySelector<HTMLImageElement>("img");
    expect(modalImg).not.toBeNull();
    await act(async () => {
      modalImg!.click();
    });
    await vi.waitFor(() => {
      const lightbox = document.body.querySelector<HTMLElement>(
        '[data-library-image-lightbox="true"]',
      );
      expect(lightbox).not.toBeNull();
      expect(lightbox?.parentElement).toBe(document.body);
    });

    // First Escape closes only the fullscreen lightbox; main preview modal remains open
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(document.body.querySelector('[data-library-image-lightbox="true"]')).toBeNull(),
    );
    expect(
      document.body.querySelector('div[role="dialog"][aria-label="预览资料文档"]'),
    ).not.toBeNull();

    // Second Escape closes the main preview modal
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(
        document.body.querySelector('div[role="dialog"][aria-label="预览资料文档"]'),
      ).toBeNull(),
    );

    // 2. Preview Office .docx file -> renders download card
    const previewDocxBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="预览 report.docx"]',
    );
    await act(async () => {
      previewDocxBtn!.click();
    });
    await vi.waitFor(() => {
      const modal = document.body.querySelector('div[role="dialog"][aria-modal="true"]');
      expect(modal?.textContent).toContain("下载原文件");
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 3. Preview audio file -> renders <audio controls>
    const previewAudioBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="预览 podcast.mp3"]',
    );
    await act(async () => {
      previewAudioBtn!.click();
    });
    await vi.waitFor(() => {
      const modal = document.body.querySelector('div[role="dialog"][aria-modal="true"]');
      const audio = modal?.querySelector<HTMLAudioElement>("audio");
      expect(audio).not.toBeNull();
      expect(audio?.getAttribute("src")).toContain("/api/workbench/library/raw?");
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 4. Multimodal search -> renders page badge, timestamp badge, passage thumbnail
    const searchInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="语义检索本地资料库"]',
    );
    let observedPassageThumbSrc: string | null = null;
    const thumbObserver = new MutationObserver(() => {
      if (observedPassageThumbSrc) return;
      const img = document.querySelector<HTMLImageElement>(
        'img[src*="/api/workbench/library/passage-media"]',
      );
      if (img) {
        observedPassageThumbSrc = img.getAttribute("src");
      }
    });
    thumbObserver.observe(document.body, { childList: true, subtree: true });
    try {
      await userEvent.type(searchInput!, "季度总结{Enter}");
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("第三页季度架构指标汇总。"),
      );
      expect(document.body.textContent).toContain("第 3 页");
      expect(document.body.textContent).toContain("00:12–00:25");
      const passageThumbSrc =
        document
          .querySelector<HTMLImageElement>('img[src*="/api/workbench/library/passage-media"]')
          ?.getAttribute("src") ?? observedPassageThumbSrc;
      expect(passageThumbSrc).not.toBeNull();
      expect(passageThumbSrc).toContain("documentId=lib-manual");
      expect(passageThumbSrc).toContain("index=2");
    } finally {
      thumbObserver.disconnect();
    }

    // 5. Open PDF hit preview -> renders <iframe> with #page=3
    const openPreviewButtons = [...document.querySelectorAll("button")].filter(
      (btn) => btn.textContent?.trim() === "打开预览",
    );
    expect(openPreviewButtons).toHaveLength(2);
    await act(async () => {
      openPreviewButtons[0]!.click();
    });
    await vi.waitFor(() => {
      const modal = document.body.querySelector('div[role="dialog"][aria-modal="true"]');
      const iframe = modal?.querySelector<HTMLIFrameElement>("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("src")).toContain("/api/workbench/library/raw?");
      expect(iframe?.getAttribute("src")).toContain("#page=3");
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 6. Open video hit preview -> renders <video controls>
    await act(async () => {
      openPreviewButtons[1]!.click();
    });
    await vi.waitFor(() => {
      const modal = document.body.querySelector('div[role="dialog"][aria-modal="true"]');
      const video = modal?.querySelector<HTMLVideoElement>("video");
      expect(video).not.toBeNull();
      expect(video?.getAttribute("src")).toContain("/api/workbench/library/raw?");
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 7. Click media type filter capsule「文档」-> re-runs search with mediaTypes: ["document"]
    expect(searchPayloads[0]).toMatchObject({ query: "季度总结", budget: "mid" });
    const filterGroup = document.querySelector('[role="group"][aria-label="按媒体类型筛选"]');
    expect(filterGroup).not.toBeNull();
    const docFilterBtn = [...filterGroup!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "文档",
    );
    expect(docFilterBtn).toBeDefined();
    await act(async () => {
      docFilterBtn!.click();
    });
    await vi.waitFor(() => expect(searchPayloads).toHaveLength(2));
    expect(searchPayloads[1]).toMatchObject({
      query: "季度总结",
      budget: "mid",
      mediaTypes: ["document"],
    });
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("demo.mp4"));

    // 8. Switch search budget「低 / 中 / 高」-> re-runs search with chosen budget
    const budgetGroup = document.querySelector('[role="group"][aria-label="搜索预算"]');
    expect(budgetGroup).not.toBeNull();
    const highBudgetBtn = [...budgetGroup!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "高",
    );
    const lowBudgetBtn = [...budgetGroup!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "低",
    );
    expect(highBudgetBtn).toBeDefined();
    expect(lowBudgetBtn).toBeDefined();
    await act(async () => {
      highBudgetBtn!.click();
    });
    await vi.waitFor(() => expect(searchPayloads).toHaveLength(3));
    expect(searchPayloads[2]).toMatchObject({
      query: "季度总结",
      budget: "high",
      mediaTypes: ["document"],
    });
    await act(async () => {
      lowBudgetBtn!.click();
    });
    await vi.waitFor(() => expect(searchPayloads).toHaveLength(4));
    expect(searchPayloads[3]).toMatchObject({
      query: "季度总结",
      budget: "low",
      mediaTypes: ["document"],
    });
  });

  it("renders redesigned historical attachment import dialog with row-click preview, zoomable lightbox, layered Escape, and independent checkbox selection", async () => {
    await using _viewport = await useViewport(1280, 860);
    using env = stubFetch("env-local");
    const historicalItems: LibraryHistoricalAttachmentData[] = [
      {
        attachmentId: "att-img-1",
        fileName: "image.png",
        extension: ".png",
        mediaType: "image",
        mimeType: "image/png",
        sizeBytes: 24_000,
        threadTitle: "首页设计评审",
        createdAt: 1760000005000,
      },
      {
        attachmentId: "att-img-2",
        fileName: "image.png",
        extension: ".png",
        mediaType: "image",
        mimeType: "image/png",
        sizeBytes: 18_500,
        threadTitle: "报错截图排查",
        createdAt: 1760000004000,
      },
      {
        attachmentId: "att-text-1",
        fileName: "notes.md",
        extension: ".md",
        mediaType: "text",
        mimeType: "text/markdown; charset=utf-8",
        sizeBytes: 512,
        threadTitle: "发版记录对话",
        createdAt: 1760000003000,
      },
      {
        attachmentId: "att-pdf-1",
        fileName: "spec.pdf",
        extension: ".pdf",
        mediaType: "document",
        mimeType: "application/pdf",
        sizeBytes: 120_000,
        threadTitle: "产品需求评审",
        createdAt: 1760000002000,
      },
      {
        attachmentId: "att-docx-1",
        fileName: "report.docx",
        extension: ".docx",
        mediaType: "document",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: 64_000,
        threadTitle: "季度汇报",
        createdAt: 1760000001500,
      },
      {
        attachmentId: "att-audio-1",
        fileName: "voice.mp3",
        extension: ".mp3",
        mediaType: "audio",
        mimeType: "audio/mpeg",
        sizeBytes: 320_000,
        threadTitle: "会议录音",
        createdAt: 1760000001000,
      },
      {
        attachmentId: "att-video-1",
        fileName: "demo.mp4",
        extension: ".mp4",
        mediaType: "video",
        mimeType: "video/mp4",
        sizeBytes: 2_400_000,
        threadTitle: "交互演示录屏",
        createdAt: 1760000000500,
      },
    ];
    const importPayloads: Array<Record<string, unknown>> = [];
    const attachmentRawRequests: string[] = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(makeStatus());
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({ folders: [], files: [], totalFiles: 0, totalSizeBytes: 0 });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/attachments") && method === "GET") {
        return jsonResponse({ items: historicalItems });
      }
      if (url.includes("/api/workbench/library/attachment-raw") && method === "GET") {
        attachmentRawRequests.push(url);
        return new Response("# 发版清单\n\n第一条：检查历史附件缩略图预览。", {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }
      if (url.includes("/api/workbench/library/import-attachments") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        importPayloads.push(body);
        return jsonResponse({
          ok: true,
          imported: [
            {
              path: "demo.mp4",
              name: "demo.mp4",
              folder: "",
              extension: ".mp4",
              mediaType: "video",
              mimeType: "video/mp4",
              sizeBytes: 2_400_000,
              updatedAt: 1760000009000,
            },
          ],
          skipped: [],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("本地资料库"));

    const openImportDialog = async () => {
      const importTriggerBtn = [...document.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("历史附件"),
      );
      expect(importTriggerBtn).toBeDefined();
      await act(async () => {
        importTriggerBtn!.click();
      });
      return vi.waitFor(() => {
        const el = document.body.querySelector<HTMLElement>(
          'div[role="dialog"][aria-label="导入历史对话附件"]',
        );
        expect(el).not.toBeNull();
        expect(el?.textContent).toContain("image.png");
        return el!;
      });
    };

    const dialog = await openImportDialog();

    // 1. Desktop auto-previews the first visible attachment immediately without selecting it
    await vi.waitFor(() => {
      const previewPane = dialog.querySelector('section[aria-label="附件内容预览"]');
      expect(previewPane).not.toBeNull();
      const bigImg = previewPane?.querySelector<HTMLImageElement>("img");
      expect(bigImg).not.toBeNull();
      expect(bigImg?.getAttribute("src")).toContain("attachmentId=att-img-1");
      expect(previewPane?.textContent).toContain("新标签打开");
      expect(previewPane?.textContent).toContain("下载");
    });
    expect(dialog.textContent).toContain("已选 0 个附件");
    expect(
      dialog.querySelector('[data-attachment-id="att-img-1"]')?.getAttribute("data-preview-active"),
    ).toBe("true");

    // 2. Standalone eye preview buttons are removed; each row has only checkbox + unified row trigger
    expect(dialog.querySelectorAll('button[aria-label^="预览 "]')).toHaveLength(0);
    expect(dialog.querySelectorAll('button[aria-label^="预览缩略图 "]')).toHaveLength(0);
    const firstRowButtons = dialog.querySelectorAll('[data-attachment-id="att-img-1"] button');
    expect(firstRowButtons).toHaveLength(2);

    // Duplicate image.png rows render distinct lazy thumbnails pointing to /attachment-raw
    const thumbImgs = [...dialog.querySelectorAll<HTMLImageElement>('img[loading="lazy"]')];
    expect(thumbImgs).toHaveLength(2);
    expect(thumbImgs[0]?.getAttribute("src")).toContain("/api/workbench/library/attachment-raw?");
    expect(thumbImgs[0]?.getAttribute("src")).toContain("attachmentId=att-img-1");
    expect(thumbImgs[1]?.getAttribute("src")).toContain("/api/workbench/library/attachment-raw?");
    expect(thumbImgs[1]?.getAttribute("src")).toContain("attachmentId=att-img-2");

    // 3. Clicking the second image row directly switches preview WITHOUT toggling import selection
    const secondImageRowTrigger = dialog.querySelector<HTMLButtonElement>(
      '[data-attachment-id="att-img-2"] button[data-attachment-row-trigger="true"]',
    );
    expect(secondImageRowTrigger).not.toBeNull();
    await act(async () => {
      secondImageRowTrigger!.click();
    });
    await vi.waitFor(() => {
      const previewPane = dialog.querySelector('section[aria-label="附件内容预览"]');
      const bigImg = previewPane?.querySelector<HTMLImageElement>("img");
      expect(bigImg?.getAttribute("src")).toContain("attachmentId=att-img-2");
    });
    expect(
      dialog.querySelector('[data-attachment-id="att-img-2"]')?.getAttribute("data-preview-active"),
    ).toBe("true");
    expect(dialog.textContent).toContain("已选 0 个附件");

    // 4. Clicking checkbox on another row toggles selection WITHOUT disturbing the active preview
    const notesCheckbox = dialog.querySelector<HTMLButtonElement>(
      '[data-attachment-id="att-text-1"] button[role="checkbox"]',
    );
    expect(notesCheckbox).not.toBeNull();
    await act(async () => {
      notesCheckbox!.click();
    });
    await vi.waitFor(() => expect(dialog.textContent).toContain("已选 1 个附件"));
    expect(notesCheckbox?.getAttribute("aria-checked")).toBe("true");
    expect(
      dialog.querySelector('section[aria-label="附件内容预览"] img')?.getAttribute("src"),
    ).toContain("attachmentId=att-img-2");
    // Uncheck to reset back to 0 selected
    await act(async () => {
      notesCheckbox!.click();
    });
    await vi.waitFor(() => expect(dialog.textContent).toContain("已选 0 个附件"));

    // 5. Inline image zoom toolbar (zoom in / out / 1:1 / fit / double-click) and fullscreen lightbox
    const previewPane = dialog.querySelector<HTMLElement>('section[aria-label="附件内容预览"]')!;
    const readZoomLabel = () =>
      previewPane.querySelector('[data-library-zoom-value="true"]')?.textContent?.trim();
    expect(readZoomLabel()).toBe("适应");

    const zoomInBtn = previewPane.querySelector<HTMLButtonElement>('button[aria-label="放大图片"]');
    const zoomOutBtn = previewPane.querySelector<HTMLButtonElement>(
      'button[aria-label="缩小图片"]',
    );
    const originalBtn = [...previewPane.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "1:1 原图",
    );
    const fitBtn = [...previewPane.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "适应窗口",
    );
    const fullscreenBtn = [...previewPane.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("全屏放大"),
    );
    expect(zoomInBtn).not.toBeNull();
    expect(zoomOutBtn).not.toBeNull();
    expect(originalBtn).toBeDefined();
    expect(fitBtn).toBeDefined();
    expect(fullscreenBtn).toBeDefined();

    await act(async () => {
      zoomInBtn!.click();
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("150%"));

    await act(async () => {
      zoomInBtn!.click();
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("200%"));

    await act(async () => {
      zoomOutBtn!.click();
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("150%"));

    await act(async () => {
      originalBtn!.click();
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("100%"));

    await act(async () => {
      zoomOutBtn!.click();
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("75%"));

    await act(async () => {
      zoomOutBtn!.click();
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("50%"));
    expect(zoomOutBtn?.disabled).toBe(true);

    await act(async () => {
      fitBtn!.click();
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("适应"));

    // Double-clicking the image toggles quickly between fit and 200%
    const inlineImg = previewPane.querySelector<HTMLImageElement>("img")!;
    await act(async () => {
      inlineImg.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("200%"));
    await act(async () => {
      inlineImg.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(readZoomLabel()).toBe("适应"));

    // Clicking the fitted image opens the fullscreen lightbox
    await act(async () => {
      inlineImg.click();
    });
    const firstLightbox = await vi.waitFor(() => {
      const lb = document.body.querySelector<HTMLElement>('[data-library-image-lightbox="true"]');
      expect(lb).not.toBeNull();
      expect(lb?.parentElement).toBe(document.body);
      return lb!;
    });

    // Wheel zoom works inside the fullscreen lightbox, and clicking backdrop closes it
    const lightboxStage = firstLightbox.querySelector<HTMLElement>(
      '[data-library-image-stage="lightbox"]',
    )!;
    await act(async () => {
      lightboxStage.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() =>
      expect(firstLightbox.querySelector('[data-library-zoom-value="true"]')?.textContent).toBe(
        "150%",
      ),
    );
    await act(async () => {
      firstLightbox.click();
    });
    await vi.waitFor(() =>
      expect(document.body.querySelector('[data-library-image-lightbox="true"]')).toBeNull(),
    );
    expect(
      document.body.querySelector('div[role="dialog"][aria-label="导入历史对话附件"]'),
    ).not.toBeNull();

    // 6. Media type filter capsules filter list cleanly and smoothly fall back preview when active item is filtered out
    const clickRow = async (attachmentId: string) => {
      const trigger = dialog.querySelector<HTMLButtonElement>(
        `[data-attachment-id="${attachmentId}"] button[data-attachment-row-trigger="true"]`,
      );
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.click();
      });
    };

    // Preview text file notes.md via row click
    await clickRow("att-text-1");
    await vi.waitFor(() => {
      expect(previewPane.textContent).toContain("第一条：检查历史附件缩略图预览。");
      expect(previewPane.textContent).toContain("复制内容");
    });
    expect(attachmentRawRequests.some((reqUrl) => reqUrl.includes("attachmentId=att-text-1"))).toBe(
      true,
    );
    expect(dialog.textContent).toContain("已选 0 个附件");

    // Preview PDF spec.pdf via row click
    await clickRow("att-pdf-1");
    await vi.waitFor(() => {
      const iframe = previewPane.querySelector<HTMLIFrameElement>("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("src")).toContain("attachmentId=att-pdf-1");
    });
    expect(dialog.textContent).toContain("已选 0 个附件");

    // Preview Office report.docx via row click
    await clickRow("att-docx-1");
    await vi.waitFor(() => {
      const downloadLinks = [...previewPane.querySelectorAll<HTMLAnchorElement>("a[download]")];
      expect(downloadLinks.length).toBeGreaterThan(0);
      expect(downloadLinks.some((link) => link.getAttribute("href")?.includes("download=1"))).toBe(
        true,
      );
      expect(previewPane.textContent).toContain("下载原文件");
    });

    // Preview audio voice.mp3 via row click
    await clickRow("att-audio-1");
    await vi.waitFor(() => {
      const audio = previewPane.querySelector<HTMLAudioElement>("audio[controls]");
      expect(audio).not.toBeNull();
      expect(audio?.getAttribute("src")).toContain("attachmentId=att-audio-1");
    });

    // Preview video demo.mp4 via row click
    await clickRow("att-video-1");
    await vi.waitFor(() => {
      const video = previewPane.querySelector<HTMLVideoElement>("video[controls]");
      expect(video).not.toBeNull();
      expect(video?.getAttribute("src")).toContain("attachmentId=att-video-1");
    });
    expect(dialog.textContent).toContain("已选 0 个附件");

    // Switching media filter to「图片」filters out demo.mp4 and falls back preview to first visible image
    const filterGroup = dialog.querySelector('[role="group"][aria-label="按媒体类型筛选附件"]');
    expect(filterGroup).not.toBeNull();
    const imageFilterBtn = [...filterGroup!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "图片",
    );
    const allFilterBtn = [...filterGroup!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "全部",
    );
    await act(async () => {
      imageFilterBtn!.click();
    });
    await vi.waitFor(() => {
      expect(dialog.querySelectorAll("[data-attachment-id]")).toHaveLength(2);
      expect(dialog.textContent).not.toContain("notes.md");
      expect(previewPane.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toContain(
        "attachmentId=att-img-1",
      );
    });

    // Reset filter to「全部」restores all 7 items while keeping image preview active
    await act(async () => {
      allFilterBtn!.click();
    });
    await vi.waitFor(() => expect(dialog.querySelectorAll("[data-attachment-id]")).toHaveLength(7));

    // 7. Fullscreen button opens lightbox -> first Escape closes ONLY lightbox -> second Escape closes import dialog
    const reopenFullscreenBtn = [...previewPane.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("全屏放大"),
    );
    expect(reopenFullscreenBtn).toBeDefined();
    await act(async () => {
      reopenFullscreenBtn!.click();
    });
    await vi.waitFor(() =>
      expect(document.body.querySelector('[data-library-image-lightbox="true"]')).not.toBeNull(),
    );

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(document.body.querySelector('[data-library-image-lightbox="true"]')).toBeNull(),
    );
    expect(
      document.body.querySelector('div[role="dialog"][aria-label="导入历史对话附件"]'),
    ).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(
        document.body.querySelector('div[role="dialog"][aria-label="导入历史对话附件"]'),
      ).toBeNull(),
    );

    // 8. Re-open dialog, click demo.mp4 row, toggle import from preview header, and submit
    const reopenedDialog = await openImportDialog();
    const demoRowTrigger = reopenedDialog.querySelector<HTMLButtonElement>(
      '[data-attachment-id="att-video-1"] button[data-attachment-row-trigger="true"]',
    );
    await act(async () => {
      demoRowTrigger!.click();
    });
    const previewSelectBtn = await vi.waitFor(() => {
      const pane = reopenedDialog.querySelector('section[aria-label="附件内容预览"]');
      const btn = [...(pane?.querySelectorAll("button") ?? [])].find(
        (candidate) => candidate.textContent?.trim() === "勾选导入",
      );
      expect(btn).toBeDefined();
      return btn!;
    });
    await act(async () => {
      previewSelectBtn.click();
    });
    await vi.waitFor(() => expect(reopenedDialog.textContent).toContain("已选 1 个附件"));

    const confirmImportBtn = [...reopenedDialog.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "导入到资料库",
    );
    expect(confirmImportBtn).toBeDefined();
    await act(async () => {
      confirmImportBtn!.click();
    });
    await vi.waitFor(() => expect(importPayloads).toHaveLength(1));
    expect(importPayloads[0]).toMatchObject({
      environmentId: "env-local",
      attachmentIds: ["att-video-1"],
    });
  });

  it("keeps narrow-screen attachment import list first and switches to full-width preview on row click", async () => {
    await using _viewport = await useViewport(480, 800);
    using env = stubFetch("env-local");
    const historicalItems: LibraryHistoricalAttachmentData[] = [
      {
        attachmentId: "att-narrow-1",
        fileName: "mobile-shot.png",
        extension: ".png",
        mediaType: "image",
        mimeType: "image/png",
        sizeBytes: 12_000,
        threadTitle: "移动端排查",
        createdAt: 1760000005000,
      },
    ];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(makeStatus());
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({ folders: [], files: [], totalFiles: 0, totalSizeBytes: 0 });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/attachments") && method === "GET") {
        return jsonResponse({ items: historicalItems });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen={false}>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    await vi.waitFor(() => expect(document.body.textContent).toContain("本地资料库"));

    const importTriggerBtn = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("历史附件"),
    );
    expect(importTriggerBtn).toBeDefined();
    await act(async () => {
      importTriggerBtn!.click();
    });

    const dialog = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLElement>(
        'div[role="dialog"][aria-label="导入历史对话附件"]',
      );
      expect(el).not.toBeNull();
      expect(el?.textContent).toContain("mobile-shot.png");
      return el!;
    });

    // Narrow viewport starts on list without auto-opening preview
    expect(
      dialog
        .querySelector('[data-attachment-id="att-narrow-1"]')
        ?.getAttribute("data-preview-active"),
    ).toBe("false");
    expect(dialog.querySelector('section[aria-label="附件内容预览"] img')).toBeNull();

    // Clicking the row opens full-width preview with「返回列表」button
    const rowTrigger = dialog.querySelector<HTMLButtonElement>(
      '[data-attachment-id="att-narrow-1"] button[data-attachment-row-trigger="true"]',
    );
    await act(async () => {
      rowTrigger!.click();
    });
    const backBtn = await vi.waitFor(() => {
      const previewPane = dialog.querySelector('section[aria-label="附件内容预览"]');
      expect(previewPane?.querySelector("img")).not.toBeNull();
      const btn = [...(previewPane?.querySelectorAll("button") ?? [])].find((candidate) =>
        candidate.textContent?.includes("返回列表"),
      );
      expect(btn).toBeDefined();
      return btn!;
    });

    // Clicking「返回列表」returns cleanly to the attachment list
    await act(async () => {
      backBtn.click();
    });
    await vi.waitFor(() => {
      expect(dialog.querySelector('section[aria-label="附件内容预览"] img')).toBeNull();
    });
  });

  it("renders Archify badges in file list, opens 3-view preview modal (interactive, stale JSON blueprint, HTML source), and never uses rawUrl as open-in-new-tab", async () => {
    using env = stubFetch("env-local");
    const files: LibraryFileEntry[] = [
      {
        path: "架构图/system-flow.archify.html",
        name: "system-flow.archify.html",
        folder: "架构图",
        extension: ".html",
        mediaType: "text",
        mimeType: "text/html",
        sizeBytes: 4096,
        updatedAt: 1760000000000,
        archify: {
          isArchify: true,
          kind: "diagram",
          hasBlueprint: true,
          blueprintStatus: "stale",
        },
      },
    ];
    const folders: LibraryFolderEntry[] = [
      {
        path: "架构图",
        name: "架构图",
        parentPath: "",
        fileCount: 1,
        updatedAt: 1760000000000,
      },
    ];
    const viewRequests: Array<{ source: string; path: string; embed?: boolean | undefined }> = [];
    const blueprintRequests: string[] = [];

    env.fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/workbench/health")) {
        return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
      }
      if (url.includes("/api/workbench/library/status")) {
        return jsonResponse(makeStatus());
      }
      if (url.includes("/api/workbench/library/tree")) {
        return jsonResponse({
          folders,
          files,
          totalFiles: files.length,
          totalSizeBytes: 4096,
        });
      }
      if (url.includes("/api/workbench/library/crawl")) {
        return jsonResponse({ jobs: [] });
      }
      if (url.includes("/api/workbench/library/file") && method === "GET") {
        return jsonResponse({
          file: files[0],
          previewableAsText: true,
          mediaType: "text",
          mimeType: "text/html",
          content:
            "<!doctype html><html><head><title>System Flow</title></head><body><h1>Archify HTML Source</h1></body></html>",
          truncated: false,
          totalChars: 112,
          totalLines: 1,
        });
      }
      if (url.includes("/api/workbench/archify/view") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          source: string;
          path: string;
          embed?: boolean;
        };
        viewRequests.push({ source: body.source, path: body.path, embed: body.embed });
        return jsonResponse({
          html: "<!doctype html><html><body><div>Archify Interactive Preview</div></body></html>",
          kind: "diagram",
          title: "System Flow Diagram",
          diagramType: "architecture",
          hasSourceEvidence: true,
          hasBlueprint: true,
          blueprintPath: null,
          blueprintPairing: null,
          repoRoot: null,
          repoMatched: false,
          revisionDrift: false,
          headSha: null,
          evidenceRevision: null,
          sizeBytes: 4096,
          mtimeMs: 1760000000000,
        });
      }
      if (url.includes("/api/workbench/library/archify/blueprint") && method === "GET") {
        blueprintRequests.push(url);
        return jsonResponse({
          path: "架构图/system-flow.archify.html",
          status: "stale",
          format: "json",
          content: JSON.stringify({
            schema_version: "1.0",
            diagram_type: "architecture",
            meta: { title: "System Flow Diagram" },
          }),
          sizeBytes: 128,
          mtimeMs: 1759999900000,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    });

    await using _screen = await render(
      <SidebarProvider defaultOpen>
        <ToastProvider>
          <LibraryPage />
        </ToastProvider>
      </SidebarProvider>,
    );

    // File list shows Archify + Blueprint badges
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("system-flow.archify.html");
      expect(document.body.textContent).toContain("Archify 架构图");
      expect(document.body.textContent).toContain("含蓝图");
    });

    // Click file row to open preview modal
    const fileBtn = [...document.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("system-flow.archify.html"),
    );
    expect(fileBtn).toBeDefined();
    await act(async () => {
      fileBtn!.click();
    });

    const dialog = await vi.waitFor(() => {
      const el = document.body.querySelector<HTMLElement>(
        'div[role="dialog"][aria-label="预览资料文档"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // Default tab is 交互视图, loads ArchifyViewer (source="library", embed=false) with safe sandbox
    await vi.waitFor(() => {
      expect(viewRequests).toEqual([
        { source: "library", path: "架构图/system-flow.archify.html", embed: false },
      ]);
      const iframe = dialog.querySelector<HTMLIFrameElement>("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-downloads allow-modals");
      expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe?.getAttribute("src")).toBeNull();
    });

    // Download HTML uses download=1; NEVER exposes rawUrl as open-in-new-tab
    const links = [...dialog.querySelectorAll("a")];
    const downloadLink = links.find((a) => a.textContent?.includes("下载 HTML"));
    expect(downloadLink?.getAttribute("href")).toContain("download=1");
    expect(links.some((a) => a.textContent?.includes("新标签打开"))).toBe(false);

    // Switch to JSON 蓝图 tab -> fetches blueprint, displays stale warning + formatted JSON + copy/download buttons
    const blueprintTab = [...dialog.querySelectorAll('[role="tab"]')].find((el) =>
      el.textContent?.includes("JSON 蓝图"),
    ) as HTMLButtonElement | undefined;
    expect(blueprintTab).toBeDefined();
    await act(async () => {
      blueprintTab!.click();
    });

    await vi.waitFor(() => {
      expect(blueprintRequests).toHaveLength(1);
      expect(dialog.textContent).toContain("蓝图已过期");
      expect(dialog.textContent).toContain('"schema_version": "1.0"');
      expect(dialog.textContent).toContain("复制蓝图");
      expect(dialog.textContent).toContain("下载 .json");
    });

    // Switch to HTML 源码 tab -> displays HTML source content
    const sourceTab = [...dialog.querySelectorAll('[role="tab"]')].find((el) =>
      el.textContent?.includes("HTML 源码"),
    ) as HTMLButtonElement | undefined;
    expect(sourceTab).toBeDefined();
    await act(async () => {
      sourceTab!.click();
    });

    await vi.waitFor(() => {
      expect(dialog.textContent).toContain("Archify HTML Source");
      expect(dialog.textContent).toContain("复制内容");
    });
  });
});
