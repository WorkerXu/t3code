import type { WorktreeRepositoryChoice } from "@t3tools/client-runtime/state/thread-repositories";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../../components/ui/sidebar";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { AgentDocsPage, type AgentDocsSearchParams } from "./AgentDocsPage";
import { applyDefaultAgentDocsRepository } from "./defaultWorktreeRepos";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");

interface MockProjectEntry {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly title: string;
}

const mockState = vi.hoisted(() => ({
  localEnvId: "env-local" as string | null,
  pathname: "/agent-docs",
  navigateCalls: [] as unknown[],
  projects: [] as MockProjectEntry[],
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (mockState.localEnvId as never)
        : actual.useAtomValue(atom as never),
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => async (args: unknown) => {
      mockState.navigateCalls.push(args);
    },
    useLocation: (opts?: { select?: (loc: { pathname: string; href: string }) => unknown }) => {
      const loc = { pathname: mockState.pathname, href: mockState.pathname };
      return opts?.select ? opts.select(loc) : loc;
    },
  };
});

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useProject: () => null,
    useProjects: () => mockState.projects as never,
    useQuietThreadShell: () => null,
  };
});

vi.mock("../../state/query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/query")>();
  return {
    ...actual,
    useEnvironmentQuery: () => ({ data: null, isLoading: false, error: null }),
  };
});

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderPage(search?: AgentDocsSearchParams) {
  return render(
    <SidebarProvider>
      <AgentDocsPage {...(search ? { search } : {})} />
    </SidebarProvider>,
  );
}

function createTestCleanup(): Disposable {
  return {
    [Symbol.dispose]() {
      mockState.localEnvId = LOCAL_ENV_ID;
      mockState.pathname = "/agent-docs";
      mockState.navigateCalls.length = 0;
      mockState.projects = [];
      vi.restoreAllMocks();
    },
  };
}

describe("applyDefaultAgentDocsRepository", () => {
  const choices: WorktreeRepositoryChoice[] = [
    {
      name: "t3code",
      repositoryPath: "/home/ubuntu/agent/t3code",
      relativePath: "t3code",
    },
    {
      name: "agent-docs",
      repositoryPath: "/home/ubuntu/agent/agent-docs",
      relativePath: "agent-docs",
    },
  ];

  it("auto-selects agent-docs on new draft when drafted is undefined and merges with remembered", () => {
    expect(
      applyDefaultAgentDocsRepository({
        choices,
        drafted: undefined,
        remembered: undefined,
      }),
    ).toEqual(["/home/ubuntu/agent/agent-docs"]);

    expect(
      applyDefaultAgentDocsRepository({
        choices,
        drafted: undefined,
        remembered: ["/home/ubuntu/agent/t3code"],
      }),
    ).toEqual(["/home/ubuntu/agent/t3code", "/home/ubuntu/agent/agent-docs"]);

    expect(
      applyDefaultAgentDocsRepository({
        choices,
        drafted: undefined,
        remembered: ["/home/ubuntu/agent/agent-docs", "/home/ubuntu/agent/t3code"],
      }),
    ).toEqual(["/home/ubuntu/agent/agent-docs", "/home/ubuntu/agent/t3code"]);
  });

  it("never overrides explicit draft selection including empty array when user unchecks agent-docs", () => {
    expect(
      applyDefaultAgentDocsRepository({
        choices,
        drafted: [],
        remembered: ["/home/ubuntu/agent/agent-docs"],
      }),
    ).toEqual([]);

    expect(
      applyDefaultAgentDocsRepository({
        choices,
        drafted: ["/home/ubuntu/agent/t3code"],
        remembered: undefined,
      }),
    ).toEqual(["/home/ubuntu/agent/t3code"]);
  });

  it("returns remembered unchanged when choices lack agent-docs or are empty", () => {
    expect(
      applyDefaultAgentDocsRepository({
        choices: [choices[0]!],
        drafted: undefined,
        remembered: ["/home/ubuntu/agent/t3code"],
      }),
    ).toEqual(["/home/ubuntu/agent/t3code"]);

    expect(
      applyDefaultAgentDocsRepository({
        choices: [],
        drafted: undefined,
        remembered: null,
      }),
    ).toBeUndefined();
  });
});

describe("AgentDocsPage", () => {
  it("shows degraded state on non-local environment and /linked/ read-only routes", async () => {
    using _cleanup = createTestCleanup();
    mockState.localEnvId = null;
    await using screen = await renderPage();
    await expect.element(page.getByText("文档库仅支持在本机工作台环境使用")).toBeVisible();

    mockState.localEnvId = LOCAL_ENV_ID;
    mockState.pathname = "/linked/env-remote/thread-1";
    await screen.rerender(
      <SidebarProvider>
        <AgentDocsPage />
      </SidebarProvider>,
    );
    await expect.element(page.getByText("文档库仅支持在本机工作台环境使用")).toBeVisible();
  });

  it("merges unified docs and project rules into one two-column page without top tabs or Magpie", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 800);
    mockState.projects = [
      {
        environmentId: LOCAL_ENV_ID,
        workspaceRoot: "/home/ubuntu/projects/alpha-api",
        title: "Alpha API",
      },
      {
        environmentId: LOCAL_ENV_ID,
        workspaceRoot: "/home/ubuntu/projects/beta-web",
        title: "Beta Web",
      },
      {
        environmentId: LOCAL_ENV_ID,
        workspaceRoot: "/home/ubuntu/projects/gamma-ops",
        title: "Gamma Ops",
      },
    ];

    const docsContent = new Map<
      string,
      { content: string; mtimeMs: number; scope: string | null; title: string | null }
    >([
      [
        "AGENTS.md",
        {
          content: "# Global Entry\n\nKeep instructions short.\n",
          mtimeMs: 1000,
          scope: null,
          title: null,
        },
      ],
      [
        "INDEX.md",
        {
          content: "# INDEX\n\n- docs/eng/testing.md\n",
          mtimeMs: 1000,
          scope: null,
          title: null,
        },
      ],
      [
        "docs/eng/testing.md",
        {
          content:
            "---\ntitle: 测试规范\nscope: engineering\ntriggers:\n  - vitest\n---\n\n# Testing\n",
          mtimeMs: 2000,
          scope: "engineering",
          title: "测试规范",
        },
      ],
    ]);

    let doctorHealthy = false;
    let dirtyRepo = true;
    const putFileCalls: Array<{ path: string; content: string; expectedMtimeMs?: number }> = [];
    const gitCommitCalls: Array<{ message: string; push: boolean }> = [];
    const ruleWriteCalls: Array<{
      scope: string;
      dir: string | null;
      file: string;
      content: string;
    }> = [];
    const ruleSymlinkCalls: Array<{ file: string }> = [];
    const ruleUnlinkCalls: Array<{ file: string }> = [];

    let claudeRuleKind: "file" | "symlink" = "file";
    let claudeRuleContent = "# Claude Project Rules\n";

    const buildRuleInspectResponse = (scope: string, dir: string | null) => ({
      scope,
      dir,
      resolvedDir: dir,
      files: [
        {
          name: "AGENTS.md",
          path: dir ? `${dir}/AGENTS.md` : "/home/ubuntu/.codex/AGENTS.md",
          exists: true,
          kind: scope === "global" ? "symlink" : "file",
          symlinkTarget: scope === "global" ? "/home/ubuntu/agent/agent-docs/AGENTS.md" : null,
          resolvedPath: scope === "global" ? "/home/ubuntu/agent/agent-docs/AGENTS.md" : null,
          symlinksToAgents: false,
          includesAgentsDirective: false,
          content: scope === "global" ? "# Global Codex Entry\n" : "# Project Agents Entry\n",
          sizeBytes: 24,
          mtimeMs: 1000,
          targetMtimeMs: 1000,
          tooLarge: false,
          error: null,
        },
        {
          name: "CLAUDE.md",
          path: dir ? `${dir}/CLAUDE.md` : "/home/ubuntu/.claude/CLAUDE.md",
          exists: true,
          kind: claudeRuleKind,
          symlinkTarget: claudeRuleKind === "symlink" ? "AGENTS.md" : null,
          resolvedPath:
            claudeRuleKind === "symlink"
              ? dir
                ? `${dir}/AGENTS.md`
                : "/home/ubuntu/.codex/AGENTS.md"
              : null,
          symlinksToAgents: claudeRuleKind === "symlink",
          includesAgentsDirective: false,
          content: claudeRuleContent,
          sizeBytes: claudeRuleContent.length,
          mtimeMs: 1200,
          targetMtimeMs: claudeRuleKind === "symlink" ? 1000 : null,
          tooLarge: false,
          error: null,
        },
        {
          name: "GEMINI.md",
          path: dir ? `${dir}/GEMINI.md` : "/home/ubuntu/.gemini/GEMINI.md",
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
        },
      ],
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/agent-docs/overview") {
        const requestedRepoDir = url.searchParams.get("repoDir");
        const isWorktreeProbe = requestedRepoDir === "/home/ubuntu/work/task-1/agent-docs";
        const files = [...docsContent.entries()].map(([docPath, entry]) => ({
          path: docPath,
          readOnly: docPath === "INDEX.md",
          sizeBytes: entry.content.length,
          mtimeMs: entry.mtimeMs,
          title: entry.title,
          description: null,
          triggers: docPath === "docs/eng/testing.md" ? ["vitest"] : [],
          scope: entry.scope,
        }));
        return makeJsonResponse({
          repoDir: isWorktreeProbe
            ? "/home/ubuntu/work/task-1/agent-docs"
            : "/home/ubuntu/agent/agent-docs",
          defaultRepoDir: "/home/ubuntu/agent/agent-docs",
          exists: true,
          isWorktree: isWorktreeProbe,
          branch: isWorktreeProbe ? "t3/task-1" : "main",
          dirty: dirtyRepo,
          dirtyCount: dirtyRepo ? 1 : 0,
          remoteUrl: null,
          files,
        });
      }

      if (url.pathname === "/api/workbench/agent-docs/file") {
        if (method === "GET") {
          const docPath = url.searchParams.get("path") ?? "";
          const entry = docsContent.get(docPath);
          if (!entry) return makeJsonResponse({ error: "not found" }, 404);
          return makeJsonResponse({
            path: docPath,
            content: entry.content,
            sizeBytes: entry.content.length,
            mtimeMs: entry.mtimeMs,
            readOnly: docPath === "INDEX.md",
            frontmatter: {
              title: entry.title,
              description: null,
              triggers: docPath === "docs/eng/testing.md" ? ["vitest"] : [],
              scope: entry.scope,
            },
          });
        }
        if (method === "PUT") {
          const docPath = String(body.path);
          const nextContent = String(body.content);
          putFileCalls.push({
            path: docPath,
            content: nextContent,
            ...(typeof body.expectedMtimeMs === "number"
              ? { expectedMtimeMs: body.expectedMtimeMs }
              : {}),
          });
          const prev = docsContent.get(docPath);
          const nextEntry = {
            content: nextContent,
            mtimeMs: (prev?.mtimeMs ?? 1000) + 100,
            scope: prev?.scope ?? null,
            title: prev?.title ?? null,
          };
          docsContent.set(docPath, nextEntry);
          return makeJsonResponse({
            file: {
              path: docPath,
              content: nextEntry.content,
              sizeBytes: nextEntry.content.length,
              mtimeMs: nextEntry.mtimeMs,
              readOnly: false,
              frontmatter: {
                title: nextEntry.title,
                description: null,
                triggers: [],
                scope: nextEntry.scope,
              },
            },
            checkResult: {
              ok: true,
              checkedFiles: docsContent.size,
              indexUpdated: true,
              errors: [],
              warnings: [],
            },
          });
        }
        if (method === "POST") {
          const docPath = String(body.path);
          const title = typeof body.title === "string" ? body.title : "新文档";
          const scope = typeof body.scope === "string" ? body.scope : "ops";
          const content = `---\ntitle: "${title}"\nscope: "${scope}"\n---\n\n# ${title}\n`;
          docsContent.set(docPath, { content, mtimeMs: 3000, scope, title });
          return makeJsonResponse(
            {
              file: {
                path: docPath,
                content,
                sizeBytes: content.length,
                mtimeMs: 3000,
                readOnly: false,
                frontmatter: { title, description: null, triggers: [], scope },
              },
              checkResult: {
                ok: true,
                checkedFiles: docsContent.size,
                indexUpdated: true,
                errors: [],
                warnings: [],
              },
            },
            201,
          );
        }
        if (method === "DELETE") {
          const docPath = String(body.path);
          docsContent.delete(docPath);
          return makeJsonResponse({
            deleted: true,
            path: docPath,
            checkResult: {
              ok: true,
              checkedFiles: docsContent.size,
              indexUpdated: true,
              errors: [],
              warnings: [],
            },
          });
        }
      }

      if (url.pathname === "/api/workbench/agent-docs/translate") {
        return makeJsonResponse({
          translated: "# 全局入口\n\n保持指令精简。",
          cached: false,
          alreadyChinese: false,
        });
      }

      if (url.pathname === "/api/workbench/agent-docs/check") {
        return makeJsonResponse({
          ok: false,
          checkedFiles: docsContent.size,
          indexUpdated: false,
          errors: [
            {
              file: "docs/eng/testing.md",
              rule: "missing_section",
              message: "缺少验收命令段落",
            },
          ],
          warnings: [],
        });
      }

      if (url.pathname === "/api/workbench/agent-docs/doctor") {
        return makeJsonResponse({
          ok: doctorHealthy,
          repoDir: "/home/ubuntu/agent/agent-docs",
          agentsPath: "/home/ubuntu/agent/agent-docs/AGENTS.md",
          checks: [
            {
              id: "codex",
              label: "Codex 全局入口",
              status: doctorHealthy ? "ok" : "warn",
              detail: doctorHealthy ? "软链正常" : "当前为普通文件",
              target: "~/.codex/AGENTS.md",
            },
          ],
        });
      }

      if (url.pathname === "/api/workbench/agent-docs/fix-symlinks") {
        doctorHealthy = true;
        return makeJsonResponse({
          fixed: [{ target: "/home/ubuntu/.codex/AGENTS.md", action: "backed_up_and_linked" }],
          doctor: {
            ok: true,
            repoDir: "/home/ubuntu/agent/agent-docs",
            agentsPath: "/home/ubuntu/agent/agent-docs/AGENTS.md",
            checks: [
              {
                id: "codex",
                label: "Codex 全局入口",
                status: "ok",
                detail: "软链正常",
                target: "~/.codex/AGENTS.md",
              },
            ],
          },
        });
      }

      if (url.pathname === "/api/workbench/agent-docs/git-status") {
        return makeJsonResponse({
          branch: "t3/task-1",
          isWorktree: true,
          dirtyFiles: dirtyRepo ? [{ status: "M", path: "AGENTS.md" }] : [],
          diffStat: dirtyRepo ? " AGENTS.md | 2 +-\n 1 file changed" : "",
          diffPreview: dirtyRepo ? "+Updated local draft." : "",
          commits: [
            {
              sha: "1111111111111111",
              shortSha: "1111111",
              subject: "docs: init",
              date: "2026-12-13T10:00:00Z",
              author: "dev",
            },
          ],
        });
      }

      if (url.pathname === "/api/workbench/agent-docs/git-commit" && method === "POST") {
        gitCommitCalls.push({
          message: String(body.message ?? ""),
          push: body.push === true,
        });
        dirtyRepo = false;
        return makeJsonResponse({
          committed: true,
          sha: "2222222222222222",
          shortSha: "2222222",
          pushed: false,
          checkResult: {
            ok: true,
            checkedFiles: docsContent.size,
            indexUpdated: false,
            errors: [],
            warnings: [],
          },
        });
      }

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        const scope = url.searchParams.get("scope") ?? "global";
        const dir = url.searchParams.get("dir");
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/write" && method === "PUT") {
        const scope = String(body.scope ?? "directory");
        const dir = typeof body.dir === "string" ? body.dir : null;
        const file = String(body.file ?? "CLAUDE.md");
        const content = String(body.content ?? "");
        ruleWriteCalls.push({ scope, dir, file, content });
        if (file === "CLAUDE.md") {
          claudeRuleContent = content;
        }
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/symlink" && method === "POST") {
        const scope = String(body.scope ?? "directory");
        const dir = typeof body.dir === "string" ? body.dir : null;
        const file = String(body.file ?? "CLAUDE.md");
        ruleSymlinkCalls.push({ file });
        claudeRuleKind = "symlink";
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/unlink" && method === "POST") {
        const scope = String(body.scope ?? "directory");
        const dir = typeof body.dir === "string" ? body.dir : null;
        const file = String(body.file ?? "CLAUDE.md");
        ruleUnlinkCalls.push({ file });
        claudeRuleKind = "file";
        return makeJsonResponse(buildRuleInspectResponse(scope, dir));
      }

      if (url.pathname === "/api/workbench/instruction-files/translate" && method === "POST") {
        return makeJsonResponse({
          translated: "# Claude 项目规则（中文翻译）",
          cached: false,
          alreadyChinese: false,
        });
      }

      return makeJsonResponse({ error: "not found" }, 404);
    });

    await using _screen = await renderPage({
      cwd: "/home/ubuntu/work/task-1",
      returnTo: "/env-local/thread-1",
    });

    // 1. Single-page layout: no top segmented tabs, no Magpie / 第三方技能
    await expect.element(page.getByRole("button", { name: "返回对话" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "文档库" })).toBeVisible();
    expect(document.querySelector('[role="tab"]')).toBeNull();
    expect(document.querySelector("[data-agent-docs-tab]")).toBeNull();
    await expect.element(page.getByText("第三方技能")).not.toBeInTheDocument();
    await expect.element(page.getByText("Magpie")).not.toBeInTheDocument();

    // Companion worktree switcher & branch badge appear in top header
    await expect.element(page.getByText("当前工作树")).toBeVisible();
    await expect.element(page.getByText("主文档库")).toBeVisible();

    // 2. Unified left sidebar renders BOTH 统一文档库 and 项目规则文件 simultaneously
    expect(document.querySelector('[data-agent-docs-group="unified"]')).not.toBeNull();
    expect(document.querySelector('[data-agent-docs-group="rules"]')).not.toBeNull();
    await expect.element(page.getByText("测试规范")).toBeVisible();
    await expect.element(page.getByText("当前目录根")).toBeVisible();
    await expect.element(page.getByText("全局三端")).toBeVisible();
    // Other projects start collapsed to avoid clutter
    await expect.element(page.getByText("Beta Web")).not.toBeInTheDocument();

    // Unified search filters across both sections and auto-expands matching other projects
    const searchInput = page.getByLabelText("搜索文档或规则目录");
    await userEvent.fill(searchInput, "Beta Web");
    await expect.element(page.getByText("Beta Web")).toBeVisible();
    await expect.element(page.getByText("无匹配文档")).toBeVisible();
    await userEvent.clear(searchInput);
    await expect.element(page.getByText("测试规范")).toBeVisible();

    // 3. Edit AGENTS.md draft -> toggle translation -> returning keeps unsaved draft -> save
    const editor = page.getByLabelText("文档 Markdown 内容");
    await expect.element(editor).toBeVisible();
    await userEvent.fill(editor, "# Global Entry\n\nUpdated local draft.\n");
    await expect.element(page.getByText("未保存")).toBeVisible();

    await userEvent.click(document.querySelector('[data-agent-docs-translate-btn="true"]')!);
    await expect.element(page.getByText("保持指令精简。")).toBeVisible();
    await userEvent.click(document.querySelector('[data-agent-docs-translate-btn="true"]')!);
    await expect.element(editor).toHaveValue("# Global Entry\n\nUpdated local draft.\n");

    // Cross-section unsaved draft guard: clicking a project rules target shows guard banner
    await userEvent.click(
      document.querySelector('[data-project-rules-target="dir:/home/ubuntu/work/task-1"]')!,
    );
    await expect.element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "继续编辑" }));
    await expect.element(editor).toHaveValue("# Global Entry\n\nUpdated local draft.\n");

    // Save edited AGENTS.md
    await userEvent.click(document.querySelector('[data-agent-docs-save-btn="true"]')!);
    await vi.waitFor(() => expect(putFileCalls).toHaveLength(1));
    expect(putFileCalls[0]?.path).toBe("AGENTS.md");
    expect(putFileCalls[0]?.expectedMtimeMs).toBe(1000);

    // 4. Hard check -> error banner -> click error file jumps to docs/eng/testing.md
    await userEvent.click(document.querySelector('[data-agent-docs-check-btn="true"]')!);
    await expect.element(page.getByText("缺少验收命令段落")).toBeVisible();
    const errorJumpBtn = document.querySelector<HTMLButtonElement>(
      '[data-agent-docs-check-banner="true"] button.font-mono',
    );
    expect(errorJumpBtn).not.toBeNull();
    await userEvent.click(errorJumpBtn!);
    await expect
      .element(editor)
      .toHaveValue(
        "---\ntitle: 测试规范\nscope: engineering\ntriggers:\n  - vitest\n---\n\n# Testing\n",
      );

    // 5. Create new doc and delete it
    await userEvent.click(document.querySelector('[data-agent-docs-new-btn="true"]')!);
    await expect.element(page.getByLabelText("相对路径")).toBeVisible();
    await userEvent.fill(page.getByLabelText("相对路径"), "docs/ops/deploy.md");
    await userEvent.fill(page.getByLabelText("标题"), "部署规范");
    await userEvent.click(document.querySelector('[data-agent-docs-create-submit="true"]')!);
    await expect.element(page.getByText("部署规范")).toBeVisible();

    await userEvent.click(document.querySelector('[data-agent-docs-delete-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-agent-docs-delete-confirm-btn="true"]')!);
    await vi.waitFor(() => expect(docsContent.has("docs/ops/deploy.md")).toBe(false));

    // 6. Doctor dialog & fix symlinks
    await userEvent.click(document.querySelector('[data-agent-docs-doctor-btn="true"]')!);
    await expect.element(page.getByText("当前为普通文件")).toBeVisible();
    await userEvent.click(document.querySelector('[data-doctor-fix-symlinks="true"]')!);
    await expect.element(page.getByText("全部正常")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // 7. Git history dialog & commit
    await userEvent.click(document.querySelector('[data-agent-docs-git-btn="true"]')!);
    await expect.element(page.getByText("docs: init")).toBeVisible();
    await userEvent.fill(page.getByLabelText("提交说明"), "docs: update global entry");
    await userEvent.click(document.querySelector('[data-agent-docs-git-commit-btn="true"]')!);
    await vi.waitFor(() => expect(gitCommitCalls).toHaveLength(1));
    expect(gitCommitCalls[0]?.message).toBe("docs: update global entry");
    await userEvent.keyboard("{Escape}");

    // 8. Click left sidebar project rules target -> seamless right pane switch to AGENTS/CLAUDE/GEMINI
    await userEvent.click(
      document.querySelector('[data-project-rules-target="dir:/home/ubuntu/work/task-1"]')!,
    );
    const ruleEditor = page.getByLabelText("规则文件内容");
    await expect.element(ruleEditor).toHaveValue("# Project Agents Entry\n");

    // Switch to CLAUDE.md -> edit -> translate keeps draft -> save -> symlink -> unlink
    await userEvent.click(document.querySelector('[data-project-rules-file-tab="CLAUDE.md"]')!);
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n");
    await userEvent.fill(ruleEditor, "# Claude Project Rules\n\nFollow tests.\n");
    await userEvent.click(document.querySelector('[data-project-rules-translate-btn="true"]')!);
    await expect.element(page.getByText("Claude 项目规则（中文翻译）")).toBeVisible();
    await userEvent.click(document.querySelector('[data-project-rules-translate-btn="true"]')!);
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n\nFollow tests.\n");

    // Cross-section guard in reverse: dirty rule draft -> click unified doc -> discard & switch or cancel
    await userEvent.click(document.querySelector('[data-agent-doc-item="AGENTS.md"]')!);
    await expect.element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "继续编辑" }));
    await expect.element(ruleEditor).toHaveValue("# Claude Project Rules\n\nFollow tests.\n");

    // Save CLAUDE.md, then symlink & unlink
    await userEvent.click(document.querySelector('[data-project-rules-save-btn="true"]')!);
    await vi.waitFor(() => expect(ruleWriteCalls).toHaveLength(1));
    expect(ruleWriteCalls[0]?.file).toBe("CLAUDE.md");

    await userEvent.click(document.querySelector('[data-project-rules-symlink-btn="true"]')!);
    await vi.waitFor(() => expect(ruleSymlinkCalls).toEqual([{ file: "CLAUDE.md" }]));
    await expect.element(page.getByText("软链到 AGENTS.md")).toBeVisible();

    await userEvent.click(document.querySelector('[data-project-rules-unlink-btn="true"]')!);
    await vi.waitFor(() => expect(ruleUnlinkCalls).toEqual([{ file: "CLAUDE.md" }]));

    // Edit again and test "放弃修改并切换" back to unified docs
    await userEvent.fill(ruleEditor, "# Unsaved discardable edit\n");
    await userEvent.click(document.querySelector('[data-agent-doc-item="INDEX.md"]')!);
    await expect.element(page.getByText("当前内容有未保存修改，切换将丢弃草稿。")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "放弃修改并切换" }));
    await expect.element(page.getByText("只读索引")).toBeVisible();
  });
});
