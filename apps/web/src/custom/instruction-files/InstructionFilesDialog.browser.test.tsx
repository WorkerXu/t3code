import "~/index.css";
import type { EnvironmentId, ProjectId, TaskFolder, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import type {
  InstructionFileEntryData,
  InstructionFileName,
  InstructionFilesInspectData,
  InstructionFilesScanData,
  InstructionMarkdownListData,
} from "./api";
import { ComposerInstructionFilesButton } from "./ComposerInstructionFilesButton";
import { InstructionFilesDialogContent } from "./InstructionFilesDialog";
import {
  buildInstructionScopeTargets,
  buildOtherConversationOptions,
  formatComposerLinkPath,
  type InstructionScopeTarget,
  type OtherConversationImportOption,
} from "./scopeTargets";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFileEntry(
  dir: string,
  name: InstructionFileName,
  overrides: Partial<InstructionFileEntryData> = {},
): InstructionFileEntryData {
  const filePath = `${dir}/${name}`;
  return {
    name,
    path: filePath,
    exists: false,
    kind: "missing",
    symlinkTarget: null,
    resolvedPath: null,
    symlinksToAgents: false,
    includesAgentsDirective: false,
    content: "",
    sizeBytes: 0,
    mtimeMs: null,
    targetMtimeMs: null,
    tooLarge: false,
    error: null,
    ...overrides,
  };
}

const WORKTREE_ROOT = "/home/ubuntu/.t3/worktrees/agent/t3-demo";
const SUBREPO_T3 = `${WORKTREE_ROOT}/t3code`;
const SUBREPO_WB = `${WORKTREE_ROOT}/codexhost-workbench`;
const PROJECT_ROOT = "/home/ubuntu/agent";
const ENV_ID = "env-local" as EnvironmentId;

const SAMPLE_TARGETS: readonly InstructionScopeTarget[] = [
  {
    id: `dir:${WORKTREE_ROOT}`,
    group: "root",
    scope: "directory",
    dir: WORKTREE_ROOT,
    label: "当前目录根",
    badge: "worktree",
    pathHint: "~/.t3/worktrees/agent/t3-demo",
  },
  {
    id: `dir:${SUBREPO_WB}`,
    group: "subrepo",
    scope: "directory",
    dir: SUBREPO_WB,
    label: "codexhost-workbench",
    badge: null,
    pathHint: "~/.t3/worktrees/agent/t3-demo/codexhost-workbench",
  },
  {
    id: `dir:${SUBREPO_T3}`,
    group: "subrepo",
    scope: "directory",
    dir: SUBREPO_T3,
    label: "t3code",
    badge: null,
    pathHint: "~/.t3/worktrees/agent/t3-demo/t3code",
  },
  {
    id: `dir:${PROJECT_ROOT}`,
    group: "other",
    scope: "directory",
    dir: PROJECT_ROOT,
    label: "项目根目录",
    badge: "主目录",
    pathHint: "~/agent",
  },
  {
    id: "global",
    group: "other",
    scope: "global",
    dir: null,
    label: "全局规则",
    badge: null,
    pathHint: "~/.codex · ~/.claude · ~/.gemini",
  },
];

const SAMPLE_CONVERSATIONS: readonly OtherConversationImportOption[] = [
  {
    threadId: "thread-other-1" as ThreadId,
    title: "基础数据规则整理",
    projectTitle: "主工作区",
    branch: "t3/data-rules",
    isWorktree: true,
    dir: "/home/ubuntu/.t3/worktrees/agent/t3-other-1",
    updatedAt: "2026-12-11T16:00:00Z",
  },
  {
    threadId: "thread-other-2" as ThreadId,
    title: "旧项目排查",
    projectTitle: "后端服务",
    branch: null,
    isWorktree: false,
    dir: "/home/ubuntu/legacy",
    updatedAt: "2026-12-10T10:00:00Z",
  },
];

describe("scopeTargets helpers", () => {
  it("orders current root first, then thread subrepos, then project root and global", () => {
    const taskFolder: TaskFolder = {
      root: WORKTREE_ROOT,
      projectId: "proj-1" as ProjectId,
      projectRoot: PROJECT_ROOT,
      anchor: PROJECT_ROOT,
      projectPath: WORKTREE_ROOT,
      projectIsWorktree: false,
      repositories: [
        {
          name: "codexhost-workbench",
          repositoryPath: `${PROJECT_ROOT}/codexhost-workbench`,
          worktreePath: SUBREPO_WB,
        },
        {
          name: "t3code",
          repositoryPath: `${PROJECT_ROOT}/t3code`,
          worktreePath: SUBREPO_T3,
        },
      ],
    };

    const targets = buildInstructionScopeTargets({
      currentRoot: WORKTREE_ROOT,
      projectRoot: PROJECT_ROOT,
      isWorktree: true,
      taskFolder,
      trackedFolders: [],
    });

    expect(targets.map((t) => `${t.group}:${t.label}`)).toEqual([
      "root:当前目录根",
      "subrepo:codexhost-workbench",
      "subrepo:t3code",
      "other:项目根目录",
      "other:全局规则",
    ]);
    expect(formatComposerLinkPath(`${WORKTREE_ROOT}/AGENTS.md`, WORKTREE_ROOT)).toBe("AGENTS.md");
    expect(formatComposerLinkPath(`${SUBREPO_T3}/AGENTS.md`, WORKTREE_ROOT)).toBe(
      "t3code/AGENTS.md",
    );
    expect(formatComposerLinkPath("/home/ubuntu/.gemini/GEMINI.md", WORKTREE_ROOT)).toBe(
      "/home/ubuntu/.gemini/GEMINI.md",
    );
  });

  it("includes listed top-level and normal forked conversations while excluding active thread, subagents, side-chats, and archived threads", () => {
    const project = {
      id: "proj-1" as ProjectId,
      environmentId: ENV_ID,
      title: "主工作区",
      workspaceRoot: PROJECT_ROOT,
    } as never;

    const makeThread = (overrides: Record<string, unknown>) =>
      ({
        environmentId: ENV_ID,
        projectId: "proj-1" as ProjectId,
        title: "默认标题",
        branch: null,
        worktreePath: null,
        archivedAt: null,
        updatedAt: "2026-12-11T12:00:00Z",
        ...overrides,
      }) as never;

    const options = buildOtherConversationOptions({
      environmentId: ENV_ID,
      activeThreadId: "thread-current" as ThreadId,
      projects: [project],
      threads: [
        makeThread({
          id: "thread-current",
          title: "当前对话",
          worktreePath: WORKTREE_ROOT,
          lineage: {
            rootThreadId: "thread-current",
            parentThreadId: null,
            relationshipToParent: null,
          },
          updatedAt: "2026-12-11T17:00:00Z",
        }),
        makeThread({
          id: "thread-normal",
          title: "基础数据",
          worktreePath: "/home/ubuntu/.t3/worktrees/agent/t3-other",
          branch: "t3/other",
          lineage: {
            rootThreadId: "thread-normal",
            parentThreadId: null,
            relationshipToParent: null,
          },
          updatedAt: "2026-12-11T16:00:00Z",
        }),
        makeThread({
          id: "thread-fork",
          title: "分叉对话",
          worktreePath: null,
          lineage: {
            rootThreadId: "thread-normal",
            parentThreadId: "thread-normal",
            relationshipToParent: "fork",
          },
          updatedAt: "2026-12-11T15:00:00Z",
        }),
        makeThread({
          id: "thread-sidechat",
          title: "侧聊",
          worktreePath: WORKTREE_ROOT,
          lineage: {
            rootThreadId: "thread-normal",
            parentThreadId: "thread-normal",
            relationshipToParent: "fork",
            sideChat: true,
          },
          updatedAt: "2026-12-11T16:30:00Z",
        }),
        makeThread({
          id: "thread:subagent:abc",
          title: "子智能体",
          worktreePath: WORKTREE_ROOT,
          lineage: {
            rootThreadId: "thread-normal",
            parentThreadId: "thread-normal",
            relationshipToParent: "subagent",
          },
          updatedAt: "2026-12-11T16:40:00Z",
        }),
        makeThread({
          id: "thread-archived",
          title: "已归档对话",
          worktreePath: WORKTREE_ROOT,
          archivedAt: "2026-12-11T10:00:00Z",
          lineage: {
            rootThreadId: "thread-archived",
            parentThreadId: null,
            relationshipToParent: null,
          },
          updatedAt: "2026-12-11T16:50:00Z",
        }),
      ],
    });

    expect(options.map((item) => `${item.threadId}:${item.title}:${item.dir}`)).toEqual([
      "thread-normal:基础数据:/home/ubuntu/.t3/worktrees/agent/t3-other",
      `thread-fork:分叉对话:${PROJECT_ROOT}`,
    ]);
  });
});

describe("InstructionFilesDialog", () => {
  it("hides path/missing badges and symlink-to-agents button, supports @ markdown autocomplete, confirms path on new file creation, selects multiple composer links, and imports from another conversation", async () => {
    await page.viewport(1024, 768);
    const disk = new Map<string, InstructionFilesInspectData>([
      [
        WORKTREE_ROOT,
        {
          scope: "directory",
          dir: WORKTREE_ROOT,
          resolvedDir: WORKTREE_ROOT,
          files: [
            makeFileEntry(WORKTREE_ROOT, "AGENTS.md", {
              exists: true,
              kind: "file",
              content: "# Root Agents\n",
              sizeBytes: 14,
              mtimeMs: 1000,
              targetMtimeMs: 1000,
            }),
            makeFileEntry(WORKTREE_ROOT, "CLAUDE.md", {
              exists: true,
              kind: "symlink",
              symlinkTarget: "AGENTS.md",
              resolvedPath: `${WORKTREE_ROOT}/AGENTS.md`,
              symlinksToAgents: true,
              content: "# Root Agents\n",
              sizeBytes: 14,
              mtimeMs: 1001,
              targetMtimeMs: 1000,
            }),
            makeFileEntry(WORKTREE_ROOT, "GEMINI.md"),
          ],
        },
      ],
      [
        SUBREPO_T3,
        {
          scope: "directory",
          dir: SUBREPO_T3,
          resolvedDir: SUBREPO_T3,
          files: [
            makeFileEntry(SUBREPO_T3, "AGENTS.md", {
              exists: true,
              kind: "file",
              content: "# T3 Repo Rules\n",
              sizeBytes: 16,
              mtimeMs: 2000,
              targetMtimeMs: 2000,
            }),
            makeFileEntry(SUBREPO_T3, "CLAUDE.md", {
              exists: true,
              kind: "file",
              includesAgentsDirective: true,
              content: "@AGENTS.md\n",
              sizeBytes: 11,
              mtimeMs: 2001,
              targetMtimeMs: 2001,
            }),
            makeFileEntry(SUBREPO_T3, "GEMINI.md"),
          ],
        },
      ],
    ]);

    const markdownByDir = new Map<string, InstructionMarkdownListData>([
      [
        WORKTREE_ROOT,
        {
          scope: "directory",
          dir: WORKTREE_ROOT,
          files: [
            {
              insertText: "AGENTS.md",
              name: "AGENTS.md",
              relativeDir: "",
              path: `${WORKTREE_ROOT}/AGENTS.md`,
              isInstructionFile: true,
            },
            {
              insertText: "CLAUDE.md",
              name: "CLAUDE.md",
              relativeDir: "",
              path: `${WORKTREE_ROOT}/CLAUDE.md`,
              isInstructionFile: true,
            },
            {
              insertText: "docs/guide.md",
              name: "guide.md",
              relativeDir: "docs",
              path: `${WORKTREE_ROOT}/docs/guide.md`,
              isInstructionFile: false,
            },
          ],
        },
      ],
    ]);

    const scanPayload: InstructionFilesScanData = {
      dir: "/home/ubuntu/.t3/worktrees/agent/t3-other-1",
      dirExists: true,
      files: [
        {
          relativeDir: "",
          dir: "/home/ubuntu/.t3/worktrees/agent/t3-other-1",
          name: "AGENTS.md",
          path: "/home/ubuntu/.t3/worktrees/agent/t3-other-1/AGENTS.md",
          kind: "file",
          symlinkTarget: null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: "# Imported From Other Thread\n- Keep replies concise",
          sizeBytes: 51,
          mtimeMs: 3000,
        },
      ],
    };

    const writeCalls: Array<Record<string, unknown>> = [];
    const unlinkCalls: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        const dir = url.searchParams.get("dir") ?? "";
        const found = disk.get(dir);
        return jsonResponse(
          found ?? {
            scope: "directory",
            dir,
            resolvedDir: dir,
            files: [
              makeFileEntry(dir, "AGENTS.md"),
              makeFileEntry(dir, "CLAUDE.md"),
              makeFileEntry(dir, "GEMINI.md"),
            ],
          },
        );
      }
      if (url.pathname === "/api/workbench/instruction-files/markdown-files") {
        const dir = url.searchParams.get("dir") ?? "";
        return jsonResponse(
          markdownByDir.get(dir) ?? {
            scope: "directory",
            dir,
            files: [],
          },
        );
      }
      if (url.pathname === "/api/workbench/instruction-files/scan") {
        return jsonResponse(scanPayload);
      }
      if (url.pathname === "/api/workbench/instruction-files/write") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          dir: string;
          file: InstructionFileName;
          content: string;
        };
        writeCalls.push(body);
        const current = disk.get(body.dir)!;
        const next: InstructionFilesInspectData = {
          ...current,
          files: current.files.map((item) =>
            item.name === body.file
              ? {
                  ...item,
                  exists: true,
                  kind: item.kind === "symlink" ? "symlink" : "file",
                  content: body.content,
                  sizeBytes: body.content.length,
                  mtimeMs: 9000,
                  targetMtimeMs: 9000,
                }
              : item,
          ),
        };
        disk.set(body.dir, next);
        return jsonResponse(next);
      }
      if (url.pathname === "/api/workbench/instruction-files/unlink") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          dir: string;
          file: InstructionFileName;
        };
        unlinkCalls.push(body);
        const current = disk.get(body.dir)!;
        const next: InstructionFilesInspectData = {
          ...current,
          files: current.files.map((item) =>
            item.name === body.file
              ? {
                  ...item,
                  kind: "file",
                  symlinkTarget: null,
                  resolvedPath: item.path,
                  symlinksToAgents: false,
                }
              : item,
          ),
        };
        disk.set(body.dir, next);
        return jsonResponse(next);
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    vi.stubGlobal("fetch", fetchMock);
    const insertedLinks: Array<readonly string[]> = [];
    const onClose = vi.fn();

    try {
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <SharedTooltipProvider>
            <ComposerInstructionFilesButton enabled onOpen={() => setOpen(true)} />
            {open ? (
              <InstructionFilesDialogContent
                environmentId={ENV_ID}
                gitCwd={WORKTREE_ROOT}
                targets={SAMPLE_TARGETS}
                otherConversations={SAMPLE_CONVERSATIONS}
                onInsertLinks={(paths) => {
                  insertedLinks.push(paths);
                  return true;
                }}
                onClose={() => {
                  onClose();
                  setOpen(false);
                }}
              />
            ) : null}
          </SharedTooltipProvider>
        );
      }

      await using _screen = await render(<Harness />);

      // 1. Trigger button opens dialog on 当前目录根 -> AGENTS.md, without path strip
      const triggerButton = page.getByRole("button", { name: "规则文件" });
      await expect.element(triggerButton).toBeVisible();
      await userEvent.click(triggerButton);
      const editor = page.getByLabelText("AGENTS.md 内容编辑器");
      await expect.element(editor).toHaveValue("# Root Agents\n");
      await expect
        .element(page.getByText("~/.t3/worktrees/agent/t3-demo/AGENTS.md"))
        .not.toBeInTheDocument();

      // 2. Select 当前目录根/AGENTS.md for composer link insertion
      await userEvent.click(page.getByLabelText("选中 AGENTS.md 带入对话框"));
      await expect.element(page.getByRole("button", { name: "带入对话框 (1)" })).toBeVisible();

      // 3. Switch to GEMINI.md (missing on disk): NO "未创建" label and NO "软链到 AGENTS.md" button
      await userEvent.click(page.getByRole("tab", { name: /GEMINI\.md/ }));
      await expect.element(page.getByText("未创建")).not.toBeInTheDocument();
      await expect.element(page.getByText("尚未创建")).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "软链到 AGENTS.md" }))
        .not.toBeInTheDocument();

      // 4. Typing @ opens markdown autocomplete, filtering & picking inserts @docs/guide.md
      const geminiEditor = page.getByLabelText("GEMINI.md 内容编辑器");
      await userEvent.click(geminiEditor);
      await userEvent.type(geminiEditor, "@doc");
      const listbox = page.getByRole("listbox", { name: "选择要引用的 Markdown 文件" });
      await expect.element(listbox).toBeVisible();
      await expect.element(page.getByRole("option", { name: /docs\/guide\.md/ })).toBeVisible();
      await userEvent.click(page.getByRole("option", { name: /docs\/guide\.md/ }));
      await expect.element(geminiEditor).toHaveValue("@docs/guide.md");

      // 5. Clicking 保存 on missing file asks to confirm path & file creation before writing
      await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
      expect(writeCalls).toHaveLength(0);
      await expect
        .element(page.getByText(/将在此位置新建 GEMINI\.md，请确认保存路径/))
        .toBeVisible();
      await expect.element(page.getByText(`${WORKTREE_ROOT}/GEMINI.md`)).toBeVisible();

      await userEvent.click(page.getByRole("button", { name: "确认新建并保存" }));
      await vi.waitFor(() => expect(writeCalls).toHaveLength(1));
      expect(writeCalls[0]).toMatchObject({
        dir: WORKTREE_ROOT,
        file: "GEMINI.md",
        content: "@docs/guide.md",
      });
      await expect.element(page.getByText("已新建并保存 GEMINI.md")).toBeVisible();

      // 6. Existing symlinked CLAUDE.md still supports 解除软链
      await userEvent.click(page.getByRole("tab", { name: /CLAUDE\.md/ }));
      await expect.element(page.getByText("软链 → AGENTS.md")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "解除软链" }));
      await expect.element(page.getByText("已解除软链并保留为独立文件")).toBeVisible();
      expect(unlinkCalls).toHaveLength(1);

      // 7. Switch to subrepo t3code, import from another conversation with append, save, and insert 2 links
      await userEvent.click(page.getByRole("button", { name: "t3code" }));
      await userEvent.click(page.getByRole("tab", { name: /AGENTS\.md/ }));
      await expect
        .element(page.getByLabelText("AGENTS.md 内容编辑器"))
        .toHaveValue("# T3 Repo Rules\n");

      await userEvent.click(page.getByRole("button", { name: /从其他对话导入/ }));
      await expect.element(page.getByText("基础数据规则整理")).toBeVisible();
      await expect.element(page.getByText(/Imported From Other Thread/)).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "追加到末尾" }));

      await expect
        .element(page.getByLabelText("AGENTS.md 内容编辑器"))
        .toHaveValue("# T3 Repo Rules\n\n# Imported From Other Thread\n- Keep replies concise");

      await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
      await vi.waitFor(() => expect(writeCalls).toHaveLength(2));
      expect(writeCalls[1]?.dir).toBe(SUBREPO_T3);
      expect(writeCalls[1]?.file).toBe("AGENTS.md");

      await userEvent.click(page.getByLabelText("选中 AGENTS.md 带入对话框"));
      await userEvent.click(page.getByRole("button", { name: "带入对话框 (2)" }));

      expect(insertedLinks).toEqual([["AGENTS.md", "t3code/AGENTS.md"]]);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("guards unsaved edits on tab switch, handles 409 save conflict with force save, and supports 1-click single link insert", async () => {
    await page.viewport(420, 760);
    let failNextConflict = true;
    const insertedLinks: Array<readonly string[]> = [];
    const onClose = vi.fn();

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        const dir = url.searchParams.get("dir") ?? WORKTREE_ROOT;
        return jsonResponse({
          scope: "directory",
          dir,
          resolvedDir: dir,
          files: [
            makeFileEntry(dir, "AGENTS.md", {
              exists: true,
              kind: "file",
              content: "# Original\n",
              sizeBytes: 11,
              mtimeMs: 1000,
              targetMtimeMs: 1000,
            }),
            makeFileEntry(dir, "CLAUDE.md"),
            makeFileEntry(dir, "GEMINI.md"),
          ],
        });
      }
      if (url.pathname === "/api/workbench/instruction-files/markdown-files") {
        return jsonResponse({ scope: "directory", dir: WORKTREE_ROOT, files: [] });
      }
      if (url.pathname === "/api/workbench/instruction-files/write") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          dir: string;
          file: InstructionFileName;
          content: string;
          force?: boolean;
        };
        if (failNextConflict && body.force !== true) {
          failNextConflict = false;
          return jsonResponse(
            { error: { code: "file_conflict", message: "AGENTS.md 已被外部修改" } },
            409,
          );
        }
        return jsonResponse({
          scope: "directory",
          dir: body.dir,
          resolvedDir: body.dir,
          files: [
            makeFileEntry(body.dir, "AGENTS.md", {
              exists: true,
              kind: "file",
              content: body.content,
              sizeBytes: body.content.length,
              mtimeMs: 2000,
              targetMtimeMs: 2000,
            }),
            makeFileEntry(body.dir, "CLAUDE.md"),
            makeFileEntry(body.dir, "GEMINI.md"),
          ],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    vi.stubGlobal("fetch", fetchMock);
    try {
      await using _screen = await render(
        <SharedTooltipProvider>
          <InstructionFilesDialogContent
            environmentId={ENV_ID}
            gitCwd={WORKTREE_ROOT}
            targets={SAMPLE_TARGETS}
            otherConversations={[]}
            onInsertLinks={(paths) => {
              insertedLinks.push(paths);
              return true;
            }}
            onClose={onClose}
          />
        </SharedTooltipProvider>,
      );

      const editor = page.getByLabelText("AGENTS.md 内容编辑器");
      await expect.element(editor).toHaveValue("# Original\n");
      await userEvent.fill(editor, "# Edited Draft\n");

      // Attempting to switch tab while dirty shows inline guard instead of discarding
      await userEvent.click(page.getByRole("tab", { name: /CLAUDE\.md/ }));
      await expect.element(page.getByText(/当前 AGENTS\.md 有未保存修改/)).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "取消", exact: true }));
      await expect.element(editor).toHaveValue("# Edited Draft\n");

      // Saving hits 409 conflict -> user confirms 强制覆盖保存
      await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
      await expect.element(page.getByText("AGENTS.md 已被外部修改")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "强制覆盖保存" }));
      await expect.element(page.getByText("已保存 AGENTS.md")).toBeVisible();

      // Verify redundant edit/preview/refresh controls are removed
      await expect
        .element(page.getByRole("button", { name: "编辑", exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "预览", exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "刷新", exact: true }))
        .not.toBeInTheDocument();

      // 1-click insert current file link when 0 checkboxes selected
      await userEvent.click(page.getByRole("button", { name: "带入当前链接" }));
      expect(insertedLinks).toEqual([["AGENTS.md"]]);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("translates instruction markdown to Chinese, toggles back to original editor, reuses cache, handles Chinese notice and missing_key errors", async () => {
    await page.viewport(1024, 768);
    let translateCalls = 0;
    let failMissingKey = false;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://localhost");
      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        const dir = url.searchParams.get("dir") ?? WORKTREE_ROOT;
        return jsonResponse({
          scope: "directory",
          dir,
          resolvedDir: dir,
          files: [
            makeFileEntry(dir, "AGENTS.md", {
              exists: true,
              kind: "file",
              content: "# Repo Guidelines\n\nAlways run unit tests before commit.",
              sizeBytes: 56,
              mtimeMs: 1000,
              targetMtimeMs: 1000,
            }),
            makeFileEntry(dir, "CLAUDE.md", {
              exists: true,
              kind: "file",
              content: "# 中文规则\n\n回复尽量简短直接。",
              sizeBytes: 38,
              mtimeMs: 1001,
              targetMtimeMs: 1001,
            }),
            makeFileEntry(dir, "GEMINI.md", {
              exists: true,
              kind: "file",
              content: "# Gemini Rules\n\nNever modify unrelated files.",
              sizeBytes: 46,
              mtimeMs: 1002,
              targetMtimeMs: 1002,
            }),
          ],
        });
      }
      if (url.pathname === "/api/workbench/instruction-files/markdown-files") {
        return jsonResponse({ scope: "directory", dir: WORKTREE_ROOT, files: [] });
      }
      if (url.pathname === "/api/workbench/instruction-files/translate") {
        translateCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          environmentId: string;
          content: string;
        };
        if (failMissingKey) {
          return jsonResponse(
            { error: { code: "missing_key", message: "Gemini API key not configured" } },
            400,
          );
        }
        if (body.content.includes("中文规则")) {
          return jsonResponse({
            translated: body.content,
            cached: true,
            alreadyChinese: true,
          });
        }
        return jsonResponse({
          translated: "# 仓库规范\n\n提交前务必运行单元测试。",
          cached: false,
          alreadyChinese: false,
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    vi.stubGlobal("fetch", fetchMock);
    try {
      await using _screen = await render(
        <SharedTooltipProvider>
          <InstructionFilesDialogContent
            environmentId={ENV_ID}
            gitCwd={WORKTREE_ROOT}
            targets={SAMPLE_TARGETS}
            otherConversations={[]}
            onInsertLinks={() => true}
            onClose={vi.fn()}
          />
        </SharedTooltipProvider>,
      );

      // 1. Click 译为中文 -> renders translated Chinese Markdown and toggles label to 查看原文
      const editor = page.getByLabelText("AGENTS.md 内容编辑器");
      await expect
        .element(editor)
        .toHaveValue("# Repo Guidelines\n\nAlways run unit tests before commit.");
      await userEvent.click(page.getByRole("button", { name: "译为中文" }));

      await expect.element(page.getByText("仓库规范")).toBeVisible();
      await expect.element(page.getByText("提交前务必运行单元测试。")).toBeVisible();
      await expect.element(page.getByText("中文译文（只读）")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "查看原文" })).toBeVisible();
      expect(translateCalls).toBe(1);

      // 2. Toggle back 查看原文 -> restores untouched original draft in editor
      await userEvent.click(page.getByRole("button", { name: "查看原文" }));
      await expect
        .element(editor)
        .toHaveValue("# Repo Guidelines\n\nAlways run unit tests before commit.");

      // 3. Re-click 译为中文 -> reuses in-memory translation without another request
      await userEvent.click(page.getByRole("button", { name: "译为中文" }));
      await expect.element(page.getByText("提交前务必运行单元测试。")).toBeVisible();
      expect(translateCalls).toBe(1);

      // 4. Switch to Chinese file CLAUDE.md -> shows notice 当前内容已为中文 without leaving editor
      await userEvent.click(page.getByRole("tab", { name: /CLAUDE\.md/ }));
      await expect.element(page.getByLabelText("CLAUDE.md 内容编辑器")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "译为中文" }));
      await expect.element(page.getByText("当前内容已为中文")).toBeVisible();
      await expect.element(page.getByLabelText("CLAUDE.md 内容编辑器")).toBeVisible();
      expect(translateCalls).toBe(2);

      // 5. Switch to GEMINI.md and trigger missing_key error -> surfaces friendly API Key hint
      failMissingKey = true;
      await userEvent.click(page.getByRole("tab", { name: /GEMINI\.md/ }));
      await userEvent.click(page.getByRole("button", { name: "译为中文" }));
      await expect
        .element(page.getByText("未配置 Gemini API Key，请先在工作台设置中填写。"))
        .toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
