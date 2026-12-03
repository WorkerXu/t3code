import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AddProjectFolderDialog } from "../my-repositories/AddProjectFolderDialog";
import type {
  FsPickerEntryData,
  FsPickerListData,
  FsPickerPreviewData,
  FsPickerRootsData,
  FsPickerSearchData,
} from "./api";
import { MacFilePicker } from "./MacFilePicker";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeEntry(
  overrides: Partial<FsPickerEntryData> & { readonly name: string; readonly path: string },
): FsPickerEntryData {
  const kind = overrides.kind ?? "directory";
  const targetKind =
    overrides.targetKind ??
    (kind === "directory" ? "directory" : kind === "file" ? "file" : "unknown");
  return {
    kind,
    targetKind,
    isHidden: overrides.name.startsWith("."),
    size: targetKind === "file" ? 128 : 0,
    mtimeMs: 1_730_000_000_000,
    extension:
      targetKind === "file" && overrides.name.includes(".")
        ? `.${overrides.name.split(".").pop()}`
        : "",
    isGitRepo: false,
    ...overrides,
  };
}

interface MockFsState {
  readonly roots: FsPickerRootsData;
  readonly lists: Record<string, FsPickerListData>;
  readonly previews: Record<string, FsPickerPreviewData>;
  searchHandler?: (body: Record<string, unknown>) => FsPickerSearchData;
  mkdirHandler?: (body: Record<string, unknown>) => { entry: FsPickerEntryData };
  rmdirHandler?: (body: Record<string, unknown>) => { deletedPath: string; parentDir: string };
}

function installFsMock(state: MockFsState) {
  window.localStorage.clear();
  const calls: Array<{ readonly method: string; readonly url: string; readonly body: unknown }> =
    [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, url: `${url.pathname}${url.search}`, body });

    if (url.pathname === "/api/workbench/fs-picker/roots") {
      return jsonResponse(state.roots);
    }
    if (url.pathname === "/api/workbench/fs-picker/list") {
      const dir = url.searchParams.get("dir") ?? state.roots.homeDir;
      const showHidden = url.searchParams.get("showHidden") === "1";
      const sort = url.searchParams.get("sort") ?? "name";
      const order = url.searchParams.get("order") ?? "asc";
      const base = state.lists[dir] ?? {
        dir,
        parentDir: dir === "/" ? null : dir.split("/").slice(0, -1).join("/") || "/",
        entries: [],
        totalCount: 0,
        truncated: false,
      };
      const filtered = showHidden ? base.entries : base.entries.filter((e) => !e.isHidden);
      const sorted = [...filtered].sort((a, b) => {
        const aDir = a.targetKind === "directory" ? 0 : 1;
        const bDir = b.targetKind === "directory" ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        const cmp =
          sort === "size"
            ? a.size - b.size
            : sort === "mtime"
              ? a.mtimeMs - b.mtimeMs
              : a.name.localeCompare(b.name);
        return order === "desc" ? -cmp : cmp;
      });
      return jsonResponse({ ...base, entries: sorted, totalCount: sorted.length });
    }
    if (url.pathname === "/api/workbench/fs-picker/preview") {
      const targetPath = url.searchParams.get("path") ?? "";
      const preview = state.previews[targetPath] ?? {
        path: targetPath,
        name: targetPath.split("/").pop() || "/",
        kind: "directory",
        targetKind: "directory",
        size: 0,
        mtimeMs: 1_730_000_000_000,
        isGitRepo: false,
        gitBranch: null,
        childCount: 0,
        childCountMore: false,
        previewKind: "directory",
        previewText: null,
        truncated: false,
      };
      return jsonResponse(preview);
    }
    if (url.pathname === "/api/workbench/fs-picker/search" && method === "POST" && body) {
      if (state.searchHandler) {
        return jsonResponse(state.searchHandler(body));
      }
      return jsonResponse({
        items: [],
        truncated: false,
        durationMs: 4,
        semantic: body.semantic === true,
        degraded: false,
      });
    }
    if (url.pathname === "/api/workbench/fs-picker/mkdir" && method === "POST" && body) {
      const parentDir = String(body.parentDir ?? "");
      const name = String(body.name ?? "");
      const created = state.mkdirHandler
        ? state.mkdirHandler(body)
        : {
            entry: makeEntry({
              name,
              path: `${parentDir}/${name}`,
              kind: "directory",
              targetKind: "directory",
            }),
          };
      const existing = state.lists[parentDir];
      if (existing) {
        state.lists[parentDir] = {
          ...existing,
          entries: [...existing.entries, created.entry],
          totalCount: existing.totalCount + 1,
        };
      }
      state.lists[created.entry.path] = {
        dir: created.entry.path,
        parentDir,
        entries: [],
        totalCount: 0,
        truncated: false,
      };
      return jsonResponse(created);
    }
    if (url.pathname === "/api/workbench/fs-picker/rmdir" && method === "POST" && body) {
      const targetPath = String(body.path ?? "");
      const parentDir = targetPath.split("/").slice(0, -1).join("/") || "/";
      const result = state.rmdirHandler
        ? state.rmdirHandler(body)
        : { deletedPath: targetPath, parentDir };
      const parentList = state.lists[parentDir];
      if (parentList) {
        state.lists[parentDir] = {
          ...parentList,
          entries: parentList.entries.filter((e) => e.path !== targetPath),
          totalCount: Math.max(0, parentList.totalCount - 1),
        };
      }
      delete state.lists[targetPath];
      return jsonResponse(result);
    }
    if (url.pathname === "/api/workbench/repos/gitlab/status") {
      return jsonResponse({
        baseUrl: "",
        host: "",
        sshHost: "",
        token: { configured: false, masked: null },
      });
    }
    return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
  });

  return {
    calls,
    [Symbol.dispose]: () => {
      fetchSpy.mockRestore();
      window.localStorage.clear();
    },
  };
}

function createSampleFsState(): MockFsState {
  const home = "/home/tester";
  const desktop = "/home/tester/Desktop";
  const repo = "/home/tester/t3code";
  const src = "/home/tester/t3code/src";
  return {
    roots: {
      homeDir: home,
      sep: "/",
      roots: [
        { id: "project", label: "当前项目", path: repo },
        { id: "home", label: "主目录", path: home },
        { id: "desktop", label: "桌面", path: desktop },
      ],
    },
    lists: {
      [home]: {
        dir: home,
        parentDir: "/home",
        totalCount: 4,
        truncated: false,
        entries: [
          makeEntry({ name: "Desktop", path: desktop, mtimeMs: 1_730_000_000_000 }),
          makeEntry({ name: "t3code", path: repo, isGitRepo: true, mtimeMs: 1_730_100_000_000 }),
          makeEntry({
            name: "notes.txt",
            path: `${home}/notes.txt`,
            kind: "file",
            targetKind: "file",
            size: 512,
            mtimeMs: 1_730_200_000_000,
          }),
          makeEntry({ name: ".hidden", path: `${home}/.hidden` }),
        ],
      },
      [repo]: {
        dir: repo,
        parentDir: home,
        totalCount: 2,
        truncated: false,
        entries: [
          makeEntry({ name: "src", path: src, mtimeMs: 1_730_300_000_000 }),
          makeEntry({
            name: "README.md",
            path: `${repo}/README.md`,
            kind: "file",
            targetKind: "file",
            size: 1024,
            mtimeMs: 1_730_400_000_000,
          }),
        ],
      },
      [src]: {
        dir: src,
        parentDir: repo,
        totalCount: 1,
        truncated: false,
        entries: [
          makeEntry({
            name: "index.ts",
            path: `${src}/index.ts`,
            kind: "file",
            targetKind: "file",
            size: 256,
            mtimeMs: 1_730_500_000_000,
          }),
        ],
      },
      [desktop]: {
        dir: desktop,
        parentDir: home,
        totalCount: 1,
        truncated: false,
        entries: [
          makeEntry({
            name: "drafts",
            path: `${desktop}/drafts`,
            mtimeMs: 1_730_050_000_000,
          }),
        ],
      },
    },
    previews: {
      [repo]: {
        path: repo,
        name: "t3code",
        kind: "directory",
        targetKind: "directory",
        size: 0,
        mtimeMs: 1_730_100_000_000,
        isGitRepo: true,
        gitBranch: "main",
        childCount: 2,
        childCountMore: false,
        previewKind: "readme",
        previewText: "# T3 Code\nMinimal GUI for coding agents.",
        truncated: false,
      },
      [src]: {
        path: src,
        name: "src",
        kind: "directory",
        targetKind: "directory",
        size: 0,
        mtimeMs: 1_730_300_000_000,
        isGitRepo: false,
        gitBranch: null,
        childCount: 1,
        childCountMore: false,
        previewKind: "directory",
        previewText: null,
        truncated: false,
      },
      [`${src}/index.ts`]: {
        path: `${src}/index.ts`,
        name: "index.ts",
        kind: "file",
        targetKind: "file",
        size: 256,
        mtimeMs: 1_730_500_000_000,
        isGitRepo: false,
        gitBranch: null,
        childCount: null,
        childCountMore: false,
        previewKind: "text",
        previewText: "export const ready = true;",
        truncated: false,
      },
    },
  };
}

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => async () => ({ _tag: "Failure", cause: {} }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success", value: { cwd: "/tmp/cloned" } }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, isPending: false, error: null }),
}));

describe("MacFilePicker", () => {
  it("browses Miller columns, expands child columns, shows right preview, supports sidebar shortcuts and mkdir", async () => {
    await page.viewport(1280, 800);
    const state = createSampleFsState();
    using _mock = installFsMock(state);
    const onSelect = vi.fn();
    const onCancel = vi.fn();

    await using _screen = await render(
      <div className="w-240">
        <MacFilePicker
          environmentId="env-local"
          mode="directory"
          initialDir="/home/tester/t3code"
          projectCwd="/home/tester/t3code"
          confirmLabel="选择"
          onSelect={onSelect}
          onCancel={onCancel}
        />
      </div>,
    );

    // Miller columns show home + t3code contents, preview pane shows Git branch and README
    await expect.element(page.getByText("常用位置")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "src" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "README.md" })).toBeDisabled();
    const preview = page.getByTestId("mac-picker-preview");
    await expect.element(preview.getByText("main", { exact: true })).toBeVisible();
    await expect.element(preview.getByText(/Minimal GUI for coding agents\./)).toBeVisible();

    // Click 'src' expands third column showing index.ts
    await page.getByRole("button", { name: "src" }).click();
    await expect.element(page.getByRole("button", { name: "index.ts" })).toBeVisible();

    // Sidebar shortcut jumps to Desktop
    await page.getByRole("button", { name: "桌面" }).click();
    await expect.element(page.getByRole("button", { name: "drafts" })).toBeVisible();

    // Create new folder inside Desktop
    await page.getByRole("button", { name: "新建文件夹" }).click();
    const folderInput = page.getByLabelText("新文件夹名称");
    await folderInput.fill("demo-dir");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("button", { name: "demo-dir", exact: true }).first())
      .toBeVisible();

    // Confirm selection records recent path and invokes onSelect
    await page.getByRole("button", { name: "选择", exact: true }).click();
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/home/tester/Desktop/demo-dir",
        name: "demo-dir",
        kind: "directory",
      }),
    );
    expect(window.localStorage.getItem("t3code.macPicker.recentPaths.v1")).toContain(
      "/home/tester/Desktop/demo-dir",
    );
  });

  it("switches to list view with sorting, toggles hidden files, and navigates with keyboard arrows", async () => {
    await page.viewport(1280, 800);
    const state = createSampleFsState();
    using mock = installFsMock(state);
    const onSelect = vi.fn();

    await using _screen = await render(
      <div className="w-240">
        <MacFilePicker
          environmentId="env-local"
          mode="both"
          initialDir="/home/tester"
          onSelect={onSelect}
          onCancel={vi.fn()}
        />
      </div>,
    );

    await expect.element(page.getByRole("button", { name: "t3code", exact: true })).toBeVisible();

    // Keyboard navigation in Miller Columns: focus main, ArrowDown -> Desktop -> t3code, ArrowRight -> src -> index.ts
    const mainEl = page.getByTestId("mac-picker-main").element();
    if (mainEl instanceof HTMLElement) mainEl.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("button", { name: "drafts" })).toBeVisible();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("button", { name: "src" })).toBeVisible();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(page.getByRole("button", { name: "index.ts" })).toBeVisible();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(page.getByRole("button", { name: "src" })).toBeVisible();

    // Switch to list view & sort by size
    await page.getByRole("button", { name: "列表" }).click();
    await expect.element(page.getByTestId("mac-picker-list")).toBeVisible();
    await page.getByRole("button", { name: "大小" }).click();
    expect(
      mock.calls.some(
        (c) => c.url.includes("/api/workbench/fs-picker/list") && c.url.includes("sort=size"),
      ),
    ).toBe(true);

    // Toggle show hidden files
    await page.getByRole("button", { name: "显示隐藏文件" }).click();
    expect(
      mock.calls.some(
        (c) => c.url.includes("/api/workbench/fs-picker/list") && c.url.includes("showHidden=1"),
      ),
    ).toBe(true);
  });

  it("supports normal search, semantic search with reason & snippet, and graceful degradation badge", async () => {
    await page.viewport(1280, 800);
    const state = createSampleFsState();
    let degradedMode = false;
    state.searchHandler = (body) => {
      if (body.semantic === true) {
        return {
          items: [
            {
              path: "/home/tester/t3code/src/index.ts",
              relativePath: "src/index.ts",
              name: "index.ts",
              kind: "file",
              targetKind: "file",
              isGitRepo: false,
              size: 256,
              mtimeMs: 1_730_500_000_000,
              score: 9900,
              snippet: "export const ready = true;",
              reason: degradedMode ? null : "入口导出",
            },
          ],
          truncated: false,
          durationMs: 12,
          semantic: true,
          degraded: degradedMode,
          ...(degradedMode ? { degradedReason: "按名称匹配" } : {}),
        };
      }
      return {
        items: [
          {
            path: "/home/tester/t3code/src",
            relativePath: "src",
            name: "src",
            kind: "directory",
            targetKind: "directory",
            isGitRepo: false,
            size: 0,
            mtimeMs: 1_730_300_000_000,
            score: 1000,
          },
        ],
        truncated: false,
        durationMs: 2,
        semantic: false,
        degraded: false,
      };
    };

    using _mock = installFsMock(state);
    const onSelect = vi.fn();

    await using _screen = await render(
      <div className="w-240">
        <MacFilePicker
          environmentId="env-local"
          mode="both"
          initialDir="/home/tester/t3code"
          onSelect={onSelect}
          onCancel={vi.fn()}
        />
      </div>,
    );

    await expect.element(page.getByRole("button", { name: "src" })).toBeVisible();

    // Normal name search
    const searchInput = page.getByLabelText("搜索");
    await expect.element(searchInput).toHaveAttribute("placeholder", "搜索名称");
    await searchInput.fill("src");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("1 项")).toBeVisible();

    // Toggle semantic search
    await page.getByRole("button", { name: "语义" }).click();
    await expect.element(searchInput).toHaveAttribute("placeholder", "描述想找的文件或目录");
    await searchInput.fill("入口文件");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByText("入口导出")).toBeVisible();
    await expect.element(page.getByText("export const ready = true;")).toBeVisible();

    // Clicking result loads preview
    await page.getByRole("button", { name: /index\.ts/ }).click();
    await expect
      .element(page.getByTestId("mac-picker-preview").getByText("export const ready = true;"))
      .toBeVisible();

    // Degraded semantic search displays '按名称匹配' badge
    degradedMode = true;
    await searchInput.fill("index");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("按名称匹配")).toBeVisible();
  });

  it("integrates MacFilePicker into AddProjectFolderDialog for local tab and remote clone destination", async () => {
    await page.viewport(1280, 800);
    const state = createSampleFsState();
    using _mock = installFsMock(state);
    const onAddLocal = vi.fn();
    const onCloned = vi.fn();
    const onClose = vi.fn();

    await using _screen = await render(
      <AddProjectFolderDialog
        environmentId={EnvironmentId.make("env-local")}
        isLocalEnvironment
        workspaceRoot="/home/tester/t3code"
        workspaceRootIsGit
        platform="linux"
        canBrowse
        busy={false}
        onAddLocal={onAddLocal}
        onCloned={onCloned}
        onClose={onClose}
      />,
    );

    // Local tab embeds MacFilePicker directly without verbose subtitle
    await expect.element(page.getByTestId("mac-file-picker")).toBeVisible();
    await expect.element(page.getByText(/选择本机已有目录/)).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Desktop", exact: true }).click();
    await page.getByRole("button", { name: "添加文件夹", exact: true }).click();
    expect(onAddLocal).toHaveBeenCalledWith({
      path: "/home/tester/Desktop",
      name: "Desktop",
    });

    // Switch to Git URL tab and pick clone target parent folder via MacFilePickerDialog
    await page.getByRole("tab", { name: "Git URL" }).click();
    await page.getByLabelText("远程 Git URL").fill("https://github.com/acme/widget.git");
    await expect.element(page.getByText("克隆后导入提交历史到项目记忆库")).toBeVisible();

    await page.getByRole("button", { name: "选择目录" }).click();
    await expect.element(page.getByText("选择目标目录")).toBeVisible();
    await expect.element(page.getByText("最近")).toBeVisible();
    await page
      .getByTestId("mac-picker-columns")
      .getByRole("button", { name: "Desktop", exact: true })
      .click();
    await page.getByRole("button", { name: "选择", exact: true }).click();

    await expect
      .element(page.getByLabelText("克隆目标目录"))
      .toHaveValue("/home/tester/Desktop/widget");
  });

  it("confirms before deleting a directory, keeps it on cancel, and removes it on confirm", async () => {
    await page.viewport(1280, 800);
    const state = createSampleFsState();
    using mock = installFsMock(state);

    await using _screen = await render(
      <div className="w-240">
        <MacFilePicker
          environmentId="env-local"
          mode="directory"
          initialDir="/home/tester/t3code"
          projectCwd="/home/tester/t3code"
          confirmLabel="选择"
          onSelect={vi.fn()}
          onCancel={vi.fn()}
        />
      </div>,
    );

    const columns = page.getByTestId("mac-picker-columns");
    const srcColumnButton = columns.getByRole("button", { name: "src", exact: true });
    const deleteButton = page.getByRole("button", { name: "删除文件夹" });
    await expect.element(srcColumnButton).toBeVisible();

    // Protected current project directory cannot be deleted
    await expect.element(deleteButton).toBeDisabled();

    // Select child folder 'src' -> delete button becomes enabled
    await srcColumnButton.click();
    await expect.element(deleteButton).toBeEnabled();

    // Open confirm dialog and cancel -> folder remains and /rmdir is not called
    await deleteButton.click();
    await expect.element(page.getByText("确定永久删除「src」吗？此操作无法撤销。")).toBeVisible();
    await expect.element(page.getByText("/home/tester/t3code/src")).toBeVisible();
    await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(mock.calls.some((c) => c.url === "/api/workbench/fs-picker/rmdir")).toBe(false);
    await expect.element(srcColumnButton).toBeVisible();

    // Open confirm dialog and confirm -> calls /rmdir with confirm: true and removes 'src'
    await deleteButton.click();
    await page.getByRole("alertdialog").getByRole("button", { name: "确认删除" }).click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(
      mock.calls.some(
        (c) =>
          c.url === "/api/workbench/fs-picker/rmdir" &&
          typeof c.body === "object" &&
          c.body !== null &&
          (c.body as Record<string, unknown>).path === "/home/tester/t3code/src" &&
          (c.body as Record<string, unknown>).confirm === true,
      ),
    ).toBe(true);
    await expect.element(srcColumnButton).not.toBeInTheDocument();
    await expect.element(deleteButton).toBeDisabled();
  });
});
