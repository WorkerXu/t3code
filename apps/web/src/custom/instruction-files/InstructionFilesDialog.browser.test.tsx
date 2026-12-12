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
  it("switches scopes, saves edits, manages symlinks with overwrite confirmation, selects multiple files as composer links, and imports from another conversation", async () => {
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
              kind: "file",
              content: "# Legacy Claude\n",
              sizeBytes: 16,
              mtimeMs: 1001,
              targetMtimeMs: 1001,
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
    const symlinkCalls: Array<Record<string, unknown>> = [];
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
      if (url.pathname === "/api/workbench/instruction-files/symlink") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          dir: string;
          file: InstructionFileName;
          overwrite?: boolean;
        };
        symlinkCalls.push(body);
        const current = disk.get(body.dir)!;
        const agents = current.files.find((f) => f.name === "AGENTS.md")!;
        const next: InstructionFilesInspectData = {
          ...current,
          files: current.files.map((item) =>
            item.name === body.file
              ? {
                  ...item,
                  exists: true,
                  kind: "symlink",
                  symlinkTarget: "AGENTS.md",
                  resolvedPath: agents.path,
                  symlinksToAgents: true,
                  content: agents.content,
                  sizeBytes: agents.sizeBytes,
                  mtimeMs: 9100,
                  targetMtimeMs: agents.targetMtimeMs,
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

      // 1. Trigger button is visible and clicking it opens the dialog on 当前目录根 -> AGENTS.md
      const triggerButton = page.getByRole("button", { name: "规则文件" });
      await expect.element(triggerButton).toBeVisible();
      await userEvent.click(triggerButton);
      const editor = page.getByLabelText("AGENTS.md 内容编辑器");
      await expect.element(editor).toHaveValue("# Root Agents\n");

      // 2. Select 当前目录根/AGENTS.md for composer link insertion
      await userEvent.click(page.getByLabelText("选中 AGENTS.md 带入对话框"));
      await expect.element(page.getByRole("button", { name: "带入对话框 (1)" })).toBeVisible();

      // 3. Switch to GEMINI.md (missing) and one-click symlink to AGENTS.md
      await userEvent.click(page.getByRole("tab", { name: /GEMINI\.md/ }));
      await expect.element(page.getByText("未创建")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "软链到 AGENTS.md" }));
      await expect.element(page.getByText("软链 → AGENTS.md")).toBeVisible();
      expect(symlinkCalls).toHaveLength(1);

      // Unlink GEMINI.md back to standalone file
      await userEvent.click(page.getByRole("button", { name: "解除软链" }));
      await expect.element(page.getByText("已解除软链并保留为独立文件")).toBeVisible();
      expect(unlinkCalls).toHaveLength(1);

      // 4. Switch to CLAUDE.md (non-empty) -> symlink prompts inline overwrite confirmation
      await userEvent.click(page.getByRole("tab", { name: /CLAUDE\.md/ }));
      await expect
        .element(page.getByLabelText("CLAUDE.md 内容编辑器"))
        .toHaveValue("# Legacy Claude\n");
      await userEvent.click(page.getByRole("button", { name: "软链到 AGENTS.md" }));
      await expect
        .element(page.getByText(/确认将 CLAUDE\.md 替换为指向 AGENTS\.md 的软链/))
        .toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "确认覆盖并软链" }));
      await expect.element(page.getByText("软链 → AGENTS.md")).toBeVisible();
      expect(symlinkCalls).toHaveLength(2);
      expect(symlinkCalls[1]?.overwrite).toBe(true);

      // 5. Switch to subrepo t3code and verify @AGENTS.md directive badge & multi-file link selection
      await userEvent.click(page.getByRole("button", { name: "t3code" }));
      await expect.element(page.getByText("引用 AGENTS.md")).toBeVisible();
      await userEvent.click(page.getByRole("tab", { name: /AGENTS\.md/ }));
      await expect
        .element(page.getByLabelText("AGENTS.md 内容编辑器"))
        .toHaveValue("# T3 Repo Rules\n");

      // 6. Import from another conversation ("基础数据规则整理") with append mode
      await userEvent.click(page.getByRole("button", { name: /从其他对话导入/ }));
      await expect.element(page.getByText("基础数据规则整理")).toBeVisible();
      await expect.element(page.getByText(/Imported From Other Thread/)).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "追加到末尾" }));

      await expect
        .element(page.getByLabelText("AGENTS.md 内容编辑器"))
        .toHaveValue("# T3 Repo Rules\n\n# Imported From Other Thread\n- Keep replies concise");

      // Save updated t3code/AGENTS.md
      await userEvent.click(page.getByRole("button", { name: "保存", exact: true }));
      await vi.waitFor(() => expect(writeCalls).toHaveLength(1));
      expect(writeCalls[0]?.dir).toBe(SUBREPO_T3);
      expect(writeCalls[0]?.file).toBe("AGENTS.md");

      // Check t3code/AGENTS.md too and insert both selected links into composer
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

      // Switch to preview mode and verify markdown renders
      await userEvent.click(page.getByRole("button", { name: "预览", exact: true }));
      await expect.element(page.getByText("Edited Draft")).toBeVisible();

      // 1-click insert current file link when 0 checkboxes selected
      await userEvent.click(page.getByRole("button", { name: "带入当前链接" }));
      expect(insertedLinks).toEqual([["AGENTS.md"]]);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
