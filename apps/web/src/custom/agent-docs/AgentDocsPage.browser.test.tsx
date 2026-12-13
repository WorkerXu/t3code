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

const mockState = vi.hoisted(() => ({
  localEnvId: "env-local" as string | null,
  pathname: "/agent-docs",
  navigateCalls: [] as unknown[],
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
    useProjects: () => [],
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

vi.mock("../mcp-tools/useToolDescriptionTranslations", () => ({
  useToolDescriptionTranslations: () => ({
    hasTranslatableItems: false,
    showTranslated: false,
    translating: false,
    setShowTranslated: () => undefined,
    resolveText: (_id: string, fallback: string) => fallback,
  }),
}));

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

    // Deduplicates while preserving remembered order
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
    await expect.element(page.getByText("文档与技能管理仅支持在本机工作台环境使用")).toBeVisible();

    mockState.localEnvId = LOCAL_ENV_ID;
    mockState.pathname = "/linked/env-remote/thread-1";
    await screen.rerender(
      <SidebarProvider>
        <AgentDocsPage />
      </SidebarProvider>,
    );
    await expect.element(page.getByText("文档与技能管理仅支持在本机工作台环境使用")).toBeVisible();
  });

  it("supports unified docs editing, non-destructive translation, create, delete, hard check, doctor fix, project rules tab, and Magpie toggle", async () => {
    using _cleanup = createTestCleanup();
    await page.viewport(1280, 800);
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
    let magpieAgents = ["agy", "codex"];
    const putMagpieCalls: Array<{ name: string; agents: string[] }> = [];
    const putFileCalls: Array<{ path: string; content: string; expectedMtimeMs?: number }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, "http://127.0.0.1");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.pathname === "/api/workbench/agent-docs/overview") {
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
          repoDir: "/home/ubuntu/agent/agent-docs",
          defaultRepoDir: "/home/ubuntu/agent/agent-docs",
          exists: true,
          isWorktree: false,
          branch: "main",
          dirty: false,
          dirtyCount: 0,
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

      if (url.pathname === "/api/workbench/instruction-files/inspect") {
        return makeJsonResponse({
          scope: "global",
          dir: null,
          resolvedDir: null,
          files: [
            {
              name: "AGENTS.md",
              path: "/home/ubuntu/.codex/AGENTS.md",
              exists: true,
              kind: "symlink",
              symlinkTarget: "/home/ubuntu/agent/agent-docs/AGENTS.md",
              resolvedPath: "/home/ubuntu/agent/agent-docs/AGENTS.md",
              symlinksToAgents: false,
              includesAgentsDirective: false,
              content: "# Global Codex Entry\n",
              sizeBytes: 21,
              mtimeMs: 1000,
              targetMtimeMs: 1000,
              tooLarge: false,
              error: null,
            },
            {
              name: "CLAUDE.md",
              path: "/home/ubuntu/.claude/CLAUDE.md",
              exists: true,
              kind: "file",
              symlinkTarget: null,
              resolvedPath: null,
              symlinksToAgents: false,
              includesAgentsDirective: false,
              content: "# Claude Entry\n",
              sizeBytes: 15,
              mtimeMs: 1000,
              targetMtimeMs: null,
              tooLarge: false,
              error: null,
            },
            {
              name: "GEMINI.md",
              path: "/home/ubuntu/.gemini/GEMINI.md",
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
      }

      if (url.pathname === "/api/workbench/agent-docs/magpie/overview") {
        return makeJsonResponse({
          available: true,
          reason: null,
          sharedSkills: true,
          skillRouter: false,
          knownAgents: ["agy", "codex", "claude"],
          knownAgentItems: [
            { id: "agy", name: "Antigravity", primary: true },
            { id: "codex", name: "Codex", primary: true },
            { id: "claude", name: "Claude", primary: true },
          ],
          groups: ["Browser"],
          skills: [
            {
              name: "playwright-cli",
              description: "Automate browser checks",
              group: "Browser",
              source: "example/playwright",
              sourceUrl: "https://github.com/example/playwright",
              manual: false,
              kind: null,
              agents: magpieAgents,
              path: "/home/ubuntu/magpie/skills/playwright-cli",
              skillMdPath: "/home/ubuntu/magpie/skills/playwright-cli/SKILL.md",
            },
          ],
        });
      }

      if (url.pathname === "/api/workbench/agent-docs/magpie/skill-agents" && method === "PUT") {
        const name = String(body.name);
        const agents = Array.isArray(body.agents) ? (body.agents as string[]) : [];
        putMagpieCalls.push({ name, agents });
        magpieAgents = agents;
        return makeJsonResponse({
          name,
          agents,
          skill: {
            name,
            description: "Automate browser checks",
            group: "Browser",
            source: "example/playwright",
            sourceUrl: "https://github.com/example/playwright",
            manual: false,
            kind: null,
            agents,
            path: "/home/ubuntu/magpie/skills/playwright-cli",
            skillMdPath: "/home/ubuntu/magpie/skills/playwright-cli/SKILL.md",
          },
          overview: {
            available: true,
            reason: null,
            sharedSkills: true,
            skillRouter: false,
            knownAgents: ["agy", "codex", "claude"],
            knownAgentItems: [
              { id: "agy", name: "Antigravity", primary: true },
              { id: "codex", name: "Codex", primary: true },
              { id: "claude", name: "Claude", primary: true },
            ],
            groups: ["Browser"],
            skills: [
              {
                name,
                description: "Automate browser checks",
                group: "Browser",
                source: "example/playwright",
                sourceUrl: "https://github.com/example/playwright",
                manual: false,
                kind: null,
                agents,
                path: "/home/ubuntu/magpie/skills/playwright-cli",
                skillMdPath: "/home/ubuntu/magpie/skills/playwright-cli/SKILL.md",
              },
            ],
          },
        });
      }

      return makeJsonResponse({ error: "not found" }, 404);
    });

    await using _screen = await renderPage({ returnTo: "/env-local/thread-1" });

    // Return button appears when returnTo is present
    await expect.element(page.getByRole("button", { name: "返回对话" })).toBeVisible();
    await expect.element(page.getByText("测试规范")).toBeVisible();

    // Edit AGENTS.md draft -> toggle translation -> returning keeps unsaved draft!
    const editor = page.getByLabelText("文档 Markdown 内容");
    await expect.element(editor).toBeVisible();
    await userEvent.fill(editor, "# Global Entry\n\nUpdated local draft.\n");
    await expect.element(page.getByText("未保存")).toBeVisible();

    await userEvent.click(document.querySelector('[data-agent-docs-translate-btn="true"]')!);
    await expect.element(page.getByText("保持指令精简。")).toBeVisible();
    await userEvent.click(document.querySelector('[data-agent-docs-translate-btn="true"]')!);
    await expect.element(editor).toHaveValue("# Global Entry\n\nUpdated local draft.\n");

    // Save edited AGENTS.md
    await userEvent.click(document.querySelector('[data-agent-docs-save-btn="true"]')!);
    await vi.waitFor(() => expect(putFileCalls).toHaveLength(1));
    expect(putFileCalls[0]?.path).toBe("AGENTS.md");
    expect(putFileCalls[0]?.expectedMtimeMs).toBe(1000);

    // Run hard check -> error appears and clicking jumps to docs/eng/testing.md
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

    // Create a new doc via CreateDocDialog
    await userEvent.click(document.querySelector('[data-agent-docs-new-btn="true"]')!);
    await expect.element(page.getByLabelText("相对路径")).toBeVisible();
    await userEvent.fill(page.getByLabelText("相对路径"), "docs/ops/deploy.md");
    await userEvent.fill(page.getByLabelText("标题"), "部署规范");
    await userEvent.click(document.querySelector('[data-agent-docs-create-submit="true"]')!);
    await expect.element(page.getByText("部署规范")).toBeVisible();

    // Delete the newly created doc
    await userEvent.click(document.querySelector('[data-agent-docs-delete-btn="true"]')!);
    await userEvent.click(document.querySelector('[data-agent-docs-delete-confirm-btn="true"]')!);
    await vi.waitFor(() => expect(docsContent.has("docs/ops/deploy.md")).toBe(false));

    // Open Doctor dialog and fix symlinks
    await userEvent.click(document.querySelector('[data-agent-docs-doctor-btn="true"]')!);
    await expect.element(page.getByText("当前为普通文件")).toBeVisible();
    await userEvent.click(document.querySelector('[data-doctor-fix-symlinks="true"]')!);
    await expect.element(page.getByText("全部正常")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // Switch to Tab 2: 项目规则文件
    await userEvent.click(document.querySelector('[data-agent-docs-tab="rules"]')!);
    await expect.element(page.getByLabelText("规则文件内容")).toHaveValue("# Global Codex Entry\n");

    // Switch to Tab 3: 第三方技能 (Magpie) and toggle Antigravity switch
    await userEvent.click(document.querySelector('[data-agent-docs-tab="magpie"]')!);
    await expect.element(page.getByText("playwright-cli")).toBeVisible();
    const agySwitch = document.querySelector<HTMLElement>(
      '[data-magpie-toggle="playwright-cli:agy"]',
    );
    expect(agySwitch).not.toBeNull();
    await userEvent.click(agySwitch!);
    await vi.waitFor(() => expect(putMagpieCalls).toHaveLength(1));
    expect(putMagpieCalls[0]).toEqual({ name: "playwright-cli", agents: ["codex"] });
  });
});
