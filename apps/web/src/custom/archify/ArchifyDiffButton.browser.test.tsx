import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type ClientSettings,
  type OrchestrationGetTurnDiffResult,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ToastProvider, toastManager } from "../../components/ui/toast";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useDiffPanelSessionStore, useDiffPanelStore } from "../../diffPanelStore";
import { getWorkspaceFocusRequestVersion } from "../../lib/workspaceFocus";
import { makeThreadFixture } from "../../test-fixtures";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { buildArchifyContextRecords } from "../workbench-mentions/archifyContextRecords";
import { WorkbenchMentionChips } from "../workbench-mentions/WorkbenchMentionChips";
import { useWorkbenchMentionStore } from "../workbench-mentions/workbenchMentionStore";
import type { ArchifyDiffContextResponse } from "../workbench/api";
import { ArchifyDiffButton, resetArchifyDiffAutoPromptCache } from "./ArchifyDiffButton";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const diffPanelState = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  preview: null as unknown as ResultAtom<ReviewDiffPreviewResult>,
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  project: { workspaceRoot: "/repo", repositoryIdentity: null } as {
    workspaceRoot: string;
    repositoryIdentity: { rootPath: string } | null;
  },
  toolCallItem: null as unknown,
  config: null as unknown as Atom.Atom<null>,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
  checkpoints: [] as unknown[],
  checkpointDiff: null as Partial<OrchestrationGetTurnDiffResult> | null,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => diffPanelState.config },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: () => diffPanelState.preview,
    branchCommits: () => diffPanelState.commits,
    diffFilePatch: () => diffPanelState.patch,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: () => diffPanelState.status,
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? diffPanelState.localRefs : diffPanelState.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useQuietThreadShell: () => diffPanelState.thread,
  useProject: () => diffPanelState.project,
  useThreadCheckpointSummaries: () => diffPanelState.checkpoints,
  useQuietThreadVisibleTurnItems: () => [],
  useQuietThreadProjection: () => null,
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: { taskFolder: () => null, listFolders: () => null },
}));
vi.mock("~/hooks/useThreadRouteTarget", () => ({
  useThreadRouteRef: () => diffPanelState.threadRef,
  useThreadRouteTarget: () =>
    diffPanelState.threadRef ? { kind: "server", threadRef: diffPanelState.threadRef } : null,
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select(DEFAULT_CLIENT_SETTINGS),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: () => ({
    data: diffPanelState.checkpointDiff,
    error: null,
    isPending: false,
  }),
  useTurnItemDetail: () => ({
    data: diffPanelState.toolCallItem ? { item: diffPanelState.toolCallItem } : null,
    error: null,
    isPending: false,
  }),
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("~/editorPreferences", () => ({
  useOpenInPreferredEditor: () => async () => ({ _tag: "Success" }),
}));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("~/components/diffs/DiffCommentAnnotation", () => ({ DiffCommentAnnotation: () => null }));
vi.mock("~/components/diffs/DiffFileTree", () => ({ DiffFileTree: () => null }));
vi.mock("~/components/DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "../../components/DiffPanel";

const REPO_PATH = "/workspace/demo-repo";
const ENV_ID = EnvironmentId.make("env-local");
const THREAD_ID = ThreadId.make("thread-archify-diff");
const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);
const DRAFT_KEY = scopedThreadKey(THREAD_REF);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDiffContextResponse(
  overrides: Partial<ArchifyDiffContextResponse> = {},
): ArchifyDiffContextResponse {
  return {
    repoPath: REPO_PATH,
    repoName: "demo-repo",
    kind: "branch",
    branchName: "feat/archify-diff",
    headSha: "abcdef1234567890",
    baseRef: "origin/main",
    mergeBaseSha: "1111111222222222",
    hasOriginRemote: true,
    recommendedSkill: "archify-pr",
    totalChangedFiles: 3,
    totalAdditions: 120,
    totalDeletions: 18,
    truncated: false,
    files: [
      { path: "apps/web/src/components/DiffPanel.tsx", status: "M", additions: 24, deletions: 0 },
      {
        path: "apps/web/src/custom/archify/ArchifyDiffButton.tsx",
        status: "A",
        additions: 96,
        deletions: 18,
      },
    ],
    moduleSummary: [{ module: "apps/web", fileCount: 3 }],
    ...overrides,
  };
}

function setupTestEnv(options?: { readonly localEnvironmentId?: string | null }) {
  resetWorkbenchHealthCache();
  resetArchifyDiffAutoPromptCache();
  useWorkbenchMentionStore.setState({ byDraftKey: {} });
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useDiffPanelStore.setState({
    byThreadKey: {},
    branchBaseRefByThreadKey: {},
    gitRepositoryPathByThreadKey: {},
  });
  useDiffPanelSessionStore.setState({
    collapsedFileKeysByScopeKey: {},
    knownFileKeysByScopeKey: {},
  });

  const addedToastIds: string[] = [];
  const originalToastAdd = toastManager.add.bind(toastManager);
  const toastAddSpy = vi.spyOn(toastManager, "add").mockImplementation((options) => {
    const id = originalToastAdd(options);
    addedToastIds.push(id);
    return id;
  });

  const localEnvId =
    options && "localEnvironmentId" in options ? options.localEnvironmentId : ENV_ID;
  const diffContextRequests: Array<Record<string, unknown>> = [];
  let diffContextHandler: (body: Record<string, unknown>) => Promise<Response> | Response = (
    body,
  ) => {
    const kind =
      body.kind === "branch" ||
      body.kind === "unstaged" ||
      body.kind === "commit" ||
      body.kind === "turn"
        ? body.kind
        : "branch";
    return jsonResponse(
      makeDiffContextResponse({
        kind,
        baseRef:
          typeof body.baseRef === "string" ? body.baseRef : kind === "branch" ? "main" : null,
        headSha: typeof body.commitSha === "string" ? body.commitSha : "abcdef1234567890",
        recommendedSkill: kind === "branch" || kind === "commit" ? "archify-pr" : "archify-compare",
      }),
    );
  };

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/workbench/health")) {
      if (localEnvId === null) {
        return jsonResponse({ ok: false, pid: 0, uptimeMs: 0, localEnvironmentId: null }, 503);
      }
      return jsonResponse({
        ok: true,
        pid: 1234,
        uptimeMs: 5_000,
        localEnvironmentId: localEnvId,
      });
    }
    if (url.includes("/api/workbench/archify/diff-context")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      diffContextRequests.push(body);
      return diffContextHandler(body);
    }
    return jsonResponse({ error: { code: "not_found", message: url } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);

  return {
    fetchMock,
    diffContextRequests,
    toastAddSpy,
    setDiffContextHandler(handler: typeof diffContextHandler) {
      diffContextHandler = handler;
    },
    [Symbol.dispose]() {
      for (const id of addedToastIds) {
        toastManager.close(id);
      }
      toastAddSpy.mockRestore();
      vi.unstubAllGlobals();
      resetWorkbenchHealthCache();
      resetArchifyDiffAutoPromptCache();
      useWorkbenchMentionStore.setState({ byDraftKey: {} });
      useComposerDraftStore.setState({
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      });
      useDiffPanelStore.setState({
        byThreadKey: {},
        branchBaseRefByThreadKey: {},
        gitRepositoryPathByThreadKey: {},
      });
      useDiffPanelSessionStore.setState({
        collapsedFileKeysByScopeKey: {},
        knownFileKeysByScopeKey: {},
      });
    },
  };
}

function setupDiffPanelFixtures(options?: {
  readonly sourceKind?: "branch-range" | "working-tree" | "commit";
  readonly files?: ReadonlyArray<{
    readonly path: string;
    readonly previousPath: string | null;
    readonly additions: number;
    readonly deletions: number;
  }>;
  readonly baseRef?: string;
  readonly headRef?: string;
}) {
  const files = options?.files ?? [
    { path: "src/app.ts", previousPath: null, additions: 10, deletions: 2 },
  ];
  const previewResult: ReviewDiffPreviewResult = {
    cwd: REPO_PATH,
    generatedAt: DateTime.makeUnsafe("2026-12-15T00:00:00Z"),
    sources: [
      {
        id: "source-1",
        kind: options?.sourceKind ?? "branch-range",
        title: "Changes",
        baseRef: options?.baseRef ?? "origin/main",
        headRef: options?.headRef ?? "feat/archify-diff",
        diff: "",
        diffHash: "hash-1",
        truncated: false,
        patchesDeferred: true,
        files: [...files],
      },
    ],
  };

  diffPanelState.threadRef = THREAD_REF;
  diffPanelState.thread = makeThreadFixture({
    ...THREAD_REF,
    id: THREAD_ID,
    projectId: ProjectId.make("project-1"),
    branch: "feat/archify-diff",
    worktreePath: REPO_PATH,
  });
  diffPanelState.project = { workspaceRoot: REPO_PATH, repositoryIdentity: null };
  diffPanelState.config = Atom.make(null);
  diffPanelState.preview = Atom.make(AsyncResult.success(previewResult));
  diffPanelState.patch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
    AsyncResult.initial(),
  );
  diffPanelState.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feat/archify-diff",
      hasWorkingTreeChanges: files.length > 0,
      workingTree: { rootPath: REPO_PATH, files: [], insertions: 10, deletions: 2 },
      hasUpstream: true,
      aheadCount: 1,
      behindCount: 0,
      pr: null,
    }),
  );
  const emptyRefs: VcsListRefsResult = {
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: 0,
    refs: [],
  };
  diffPanelState.localRefs = Atom.make(AsyncResult.success(emptyRefs));
  diffPanelState.remoteRefs = Atom.make(AsyncResult.success(emptyRefs));
  diffPanelState.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));
  diffPanelState.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: "refs/t3/checkpoints/1",
      status: "ready",
      files: [{ path: "src/app.ts", kind: "modified", additions: 10, deletions: 2 }],
      assistantMessageId: null,
      completedAt: "2026-12-15T00:00:00Z",
    },
  ];
  diffPanelState.checkpointDiff = {
    diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
  };
  diffPanelState.toolCallItem = {
    type: "file_change",
    fileName: "src/app.ts",
    diffStr: "--- src/app.ts\n+++ src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
  };

  const registry = AtomRegistry.make();
  return {
    registry,
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
}

describe("ArchifyDiffButton", () => {
  it("shows button for branch, unstaged, commit, turn in DiffPanel and hides it for tool-call or empty diffs", async () => {
    using _env = setupTestEnv();

    // 1) branch scope with changes -> visible
    {
      using panel = setupDiffPanelFixtures({ sourceKind: "branch-range" });
      useDiffPanelStore.getState().selectBranchBaseRef(THREAD_REF, "origin/main");
      await using screen = await render(
        <RegistryContext.Provider value={panel.registry}>
          <ToastProvider>
            <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
              <DiffPanel composerDraftTarget={THREAD_REF} workspaceMutationId={null} visible />
            </div>
          </ToastProvider>
        </RegistryContext.Provider>,
      );
      const button = screen.getByRole("button", { name: "架构 Diff 图" });
      await expect.element(button).toBeVisible();
      await expect.element(button).toHaveAttribute("data-archify-diff-kind", "branch");
    }

    // 2) unstaged scope with changes -> visible
    {
      using panel = setupDiffPanelFixtures({ sourceKind: "working-tree" });
      useDiffPanelStore.getState().selectGitScope(THREAD_REF, "unstaged");
      await using screen = await render(
        <RegistryContext.Provider value={panel.registry}>
          <ToastProvider>
            <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
              <DiffPanel composerDraftTarget={THREAD_REF} workspaceMutationId={null} visible />
            </div>
          </ToastProvider>
        </RegistryContext.Provider>,
      );
      const button = screen.getByRole("button", { name: "架构 Diff 图" });
      await expect.element(button).toBeVisible();
      await expect.element(button).toHaveAttribute("data-archify-diff-kind", "unstaged");
    }

    // 3) commit scope with changes -> visible
    {
      using panel = setupDiffPanelFixtures({
        sourceKind: "commit",
        headRef: "deadbeef1234",
        baseRef: "origin/main",
      });
      useDiffPanelStore.getState().selectCommit(THREAD_REF, "deadbeef1234", null);
      await using screen = await render(
        <RegistryContext.Provider value={panel.registry}>
          <ToastProvider>
            <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
              <DiffPanel composerDraftTarget={THREAD_REF} workspaceMutationId={null} visible />
            </div>
          </ToastProvider>
        </RegistryContext.Provider>,
      );
      const button = screen.getByRole("button", { name: "架构 Diff 图" });
      await expect.element(button).toBeVisible();
      await expect.element(button).toHaveAttribute("data-archify-diff-kind", "commit");
    }

    // 4) turn scope with changes -> visible
    {
      using panel = setupDiffPanelFixtures({ sourceKind: "branch-range" });
      useDiffPanelStore.getState().selectTurn(THREAD_REF, RunId.make("run-1"));
      await using screen = await render(
        <RegistryContext.Provider value={panel.registry}>
          <ToastProvider>
            <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
              <DiffPanel composerDraftTarget={THREAD_REF} workspaceMutationId={null} visible />
            </div>
          </ToastProvider>
        </RegistryContext.Provider>,
      );
      const button = screen.getByRole("button", { name: "架构 Diff 图" });
      await expect.element(button).toBeVisible();
      await expect.element(button).toHaveAttribute("data-archify-diff-kind", "turn");
    }

    // 5) tool-call scope -> MUST be hidden
    {
      using panel = setupDiffPanelFixtures({ sourceKind: "branch-range" });
      useDiffPanelStore.getState().selectToolCall(THREAD_REF, {
        threadId: THREAD_ID,
        itemId: TurnItemId.make("tool-1"),
        revision: "1",
      });
      await using screen = await render(
        <RegistryContext.Provider value={panel.registry}>
          <ToastProvider>
            <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
              <DiffPanel composerDraftTarget={THREAD_REF} workspaceMutationId={null} visible />
            </div>
          </ToastProvider>
        </RegistryContext.Provider>,
      );
      await expect.element(screen.getByText("src/app.ts", { exact: true })).toBeVisible();
      expect(document.querySelector("[data-archify-diff-button]")).toBeNull();
    }

    // 6) branch scope with 0 changed files -> hidden
    {
      using panel = setupDiffPanelFixtures({ sourceKind: "branch-range", files: [] });
      useDiffPanelStore.getState().selectBranchBaseRef(THREAD_REF, "origin/main");
      await using screen = await render(
        <RegistryContext.Provider value={panel.registry}>
          <ToastProvider>
            <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
              <DiffPanel composerDraftTarget={THREAD_REF} workspaceMutationId={null} visible />
            </div>
          </ToastProvider>
        </RegistryContext.Provider>,
      );
      await expect.element(screen.getByText("No net changes in this selection.")).toBeVisible();
      expect(document.querySelector("[data-archify-diff-button]")).toBeNull();
    }
  });

  it("hides button when workbench sidecar is not reachable for the environment", async () => {
    using _env = setupTestEnv({ localEnvironmentId: "other-env" });
    await using _screen = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="branch"
          baseRef="origin/main"
        />
      </ToastProvider>,
    );
    await vi.waitFor(() => {
      expect(_env.fetchMock).toHaveBeenCalled();
    });
    expect(document.querySelector("[data-archify-diff-button]")).toBeNull();
  });

  it("fetches branch diff context, attaches archify-diff chip, prefills archify-pr prompt without GitHub push, and focuses composer", async () => {
    using env = setupTestEnv();
    const focusVersionBefore = getWorkspaceFocusRequestVersion();

    await using screen = await render(
      <ToastProvider>
        <div>
          <ArchifyDiffButton
            environmentId={ENV_ID}
            threadRef={THREAD_REF}
            composerDraftTarget={THREAD_REF}
            gitCwd={REPO_PATH}
            diffKind="branch"
            baseRef="origin/main"
          />
          <WorkbenchMentionChips draftKey={DRAFT_KEY} />
          <div data-workspace-area="composer">
            <div contentEditable suppressContentEditableWarning data-testid="composer-editor" />
          </div>
        </div>
      </ToastProvider>,
    );

    const button = screen.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await vi.waitFor(() => {
      expect(env.diffContextRequests).toHaveLength(1);
    });
    expect(env.diffContextRequests[0]).toEqual({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      repoPath: REPO_PATH,
      kind: "branch",
      baseRef: "origin/main",
    });

    await vi.waitFor(() => {
      expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)).toHaveLength(1);
    });
    const chips = useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY);
    expect(chips[0]).toMatchObject({
      sourceId: "archify-diff",
      itemId: `archify-diff:${REPO_PATH}:branch:origin/main`,
      label: "架构 Diff · demo-repo",
      sublabel: "3 个文件 (+120/-18)",
      inlineArchify: {
        kind: "diff",
        repoPath: REPO_PATH,
        repoName: "demo-repo",
        diffKind: "branch",
        baseRef: "origin/main",
        recommendedSkill: "archify-pr",
        totalChangedFiles: 3,
        totalAdditions: 120,
        totalDeletions: 18,
      },
    });

    // Verify Stage 3a context record builder expands this chip cleanly
    const contextRecords = buildArchifyContextRecords({ requestId: "req-1", chips });
    expect(contextRecords).toHaveLength(1);
    expect(contextRecords[0]?.kind).toBe("workbench-archify-diff");

    // Verify archify-pr prompt content
    const prompt = useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "";
    expect(prompt).toContain("archify-pr");
    expect(prompt).toContain("archify");
    expect(prompt).toContain(REPO_PATH);
    expect(prompt).toContain("--base origin/main");
    expect(prompt).toContain(".archify/diff-");
    expect(prompt).toContain("JSON 蓝图");
    expect(prompt).toContain("严禁自动 git push");
    expect(prompt).toContain("GitHub PR");

    // Verify composer focus requested and editor focused, plus confirmation toast (no auto-send)
    expect(getWorkspaceFocusRequestVersion()).toBeGreaterThan(focusVersionBefore);
    expect(document.activeElement).toBe(document.querySelector('[data-testid="composer-editor"]'));
    await expect
      .element(page.getByText("已填入架构 Diff 上下文与指令，确认后回车发送"))
      .toBeVisible();
    await expect.element(screen.getByText("架构 Diff · demo-repo")).toBeVisible();
  });

  it("prefills archify compare architecture prompt for unstaged scope and replaces previous archify-diff chip cleanly", async () => {
    using env = setupTestEnv();

    // First click on branch scope
    const first = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="branch"
          baseRef="main"
        />
      </ToastProvider>,
    );
    const branchBtn = first.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(branchBtn).toBeVisible();
    await userEvent.click(branchBtn);
    await vi.waitFor(() => {
      expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)).toHaveLength(1);
    });
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toContain(
      "--base main",
    );
    await first.unmount();

    // Switch to unstaged scope and click again: chip should be replaced & auto-filled prompt updated
    env.setDiffContextHandler(() =>
      jsonResponse(
        makeDiffContextResponse({
          kind: "unstaged",
          baseRef: null,
          recommendedSkill: "archify-compare",
          totalChangedFiles: 2,
          totalAdditions: 45,
          totalDeletions: 7,
        }),
      ),
    );
    await using second = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="unstaged"
        />
      </ToastProvider>,
    );
    const unstagedBtn = second.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(unstagedBtn).toBeVisible();
    await userEvent.click(unstagedBtn);

    await vi.waitFor(() => {
      const chips = useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY);
      expect(chips).toHaveLength(1);
      expect(chips[0]?.itemId).toBe(`archify-diff:${REPO_PATH}:unstaged:head`);
    });

    const chips = useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY);
    expect(chips[0]?.sublabel).toBe("2 个文件 (+45/-7)");
    expect(chips[0]?.inlineArchify).toMatchObject({
      kind: "diff",
      diffKind: "unstaged",
      recommendedSkill: "archify-compare",
    });

    const prompt = useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "";
    expect(prompt).toContain("archify compare architecture");
    expect(prompt).toContain("未提交改动");
    expect(prompt).toContain("archify-pr 无法读取工作区未提交变更");
    expect(prompt).toContain(REPO_PATH);
    expect(prompt).toContain("JSON 蓝图");
  });

  it("preserves user's custom prompt text and only attaches the archify-diff chip", async () => {
    using _env = setupTestEnv();
    const customPrompt = "请帮我重点评审鉴权中间件的改动影响，不要漏掉错误处理路径。";
    useComposerDraftStore.getState().setPrompt(THREAD_REF, customPrompt);

    await using screen = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="commit"
          commitSha="deadbeef987654"
          baseRef="origin/main"
        />
      </ToastProvider>,
    );

    const button = screen.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await vi.waitFor(() => {
      expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)).toHaveLength(1);
    });

    expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)[0]?.itemId).toBe(
      `archify-diff:${REPO_PATH}:commit:deadbeef987654`,
    );
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
      customPrompt,
    );
  });

  it("shows empty-change toast and does not write chip or prompt when totalChangedFiles is 0", async () => {
    using env = setupTestEnv();
    env.setDiffContextHandler(() =>
      jsonResponse(
        makeDiffContextResponse({
          totalChangedFiles: 0,
          totalAdditions: 0,
          totalDeletions: 0,
          files: [],
          moduleSummary: [],
        }),
      ),
    );

    await using screen = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="branch"
          baseRef="origin/main"
        />
      </ToastProvider>,
    );

    const button = screen.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect
      .element(page.getByText("当前范围暂无文件变更，无法生成架构 Diff 图"))
      .toBeVisible();
    expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)).toHaveLength(0);
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe("");
  });

  it("enforces the 4-chip limit when 4 other mentions exist, and still allows replacing an existing archify-diff chip at full capacity", async () => {
    using _env = setupTestEnv();
    useWorkbenchMentionStore.getState().setMentions(DRAFT_KEY, [
      { sourceId: "library", itemId: "doc-1", label: "Doc 1" },
      { sourceId: "library", itemId: "doc-2", label: "Doc 2" },
      { sourceId: "library", itemId: "doc-3", label: "Doc 3" },
      { sourceId: "library", itemId: "doc-4", label: "Doc 4" },
    ]);

    await using screen = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="branch"
          baseRef="origin/main"
        />
      </ToastProvider>,
    );

    const button = screen.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByText("引用数量已达上限（最多 4 项）")).toBeVisible();
    expect(
      useWorkbenchMentionStore
        .getState()
        .getMentions(DRAFT_KEY)
        .every((chip) => chip.sourceId === "library"),
    ).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe("");

    // Now leave 3 library chips + 1 old archify-diff chip -> replacing should succeed cleanly
    useWorkbenchMentionStore.getState().setMentions(DRAFT_KEY, [
      { sourceId: "library", itemId: "doc-1", label: "Doc 1" },
      { sourceId: "library", itemId: "doc-2", label: "Doc 2" },
      { sourceId: "library", itemId: "doc-3", label: "Doc 3" },
      { sourceId: "archify-diff", itemId: "archify-diff:old:unstaged:head", label: "旧 Diff" },
    ]);

    await userEvent.click(button);

    await vi.waitFor(() => {
      const chips = useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY);
      expect(chips).toHaveLength(4);
      expect(
        chips.some((chip) => chip.itemId === `archify-diff:${REPO_PATH}:branch:origin/main`),
      ).toBe(true);
      expect(chips.some((chip) => chip.itemId === "archify-diff:old:unstaged:head")).toBe(false);
    });
  });

  it("prevents duplicate requests while loading", async () => {
    using env = setupTestEnv();
    let resolveDeferred: ((value: Response) => void) | null = null;
    env.setDiffContextHandler(
      () =>
        new Promise<Response>((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    await using screen = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="branch"
          baseRef="origin/main"
        />
      </ToastProvider>,
    );

    const button = screen.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await vi.waitFor(() => {
      expect(env.diffContextRequests).toHaveLength(1);
    });
    await expect.element(button).toBeDisabled();
    await expect.element(button).toHaveAttribute("aria-busy", "true");

    resolveDeferred!(jsonResponse(makeDiffContextResponse()));
    await vi.waitFor(() => {
      expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)).toHaveLength(1);
    });
    await expect.element(button).toBeEnabled();
    expect(env.diffContextRequests).toHaveLength(1);
  });

  it("prefills commit-specific archify-pr prompt and turn-specific archify-compare prompt, without overwriting user edits to an auto-filled template", async () => {
    using env = setupTestEnv();

    // 1) commit scope -> archify-pr with explicit commit SHA and --base
    const commitScreen = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="commit"
          commitSha="cafebabe123456"
          baseRef="origin/main"
        />
      </ToastProvider>,
    );
    const commitBtn = commitScreen.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(commitBtn).toBeVisible();
    await userEvent.click(commitBtn);

    await vi.waitFor(() => {
      expect(env.diffContextRequests).toHaveLength(1);
    });
    expect(env.diffContextRequests[0]).toEqual({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      repoPath: REPO_PATH,
      kind: "commit",
      baseRef: "origin/main",
      commitSha: "cafebabe123456",
    });

    await vi.waitFor(() => {
      expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)[0]?.itemId).toBe(
        `archify-diff:${REPO_PATH}:commit:cafebabe123456`,
      );
    });
    const commitPrompt =
      useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "";
    expect(commitPrompt).toContain("archify-pr");
    expect(commitPrompt).toContain("cafebabe123456");
    expect(commitPrompt).toContain("--base origin/main");
    expect(commitPrompt).toContain(".archify/diff-commit-cafebabe12/");
    expect(commitPrompt).toContain("严禁自动 git push");
    await commitScreen.unmount();

    // 2) User edits the auto-filled template -> clicking turn scope must NOT overwrite user's edit
    const editedPrompt = `${commitPrompt}\n另外重点检查数据迁移脚本。`;
    useComposerDraftStore.getState().setPrompt(THREAD_REF, editedPrompt);

    await using turnScreen = await render(
      <ToastProvider>
        <ArchifyDiffButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          gitCwd={REPO_PATH}
          diffKind="turn"
        />
      </ToastProvider>,
    );
    const turnBtn = turnScreen.getByRole("button", { name: "架构 Diff 图" });
    await expect.element(turnBtn).toBeVisible();
    await userEvent.click(turnBtn);

    await vi.waitFor(() => {
      expect(useWorkbenchMentionStore.getState().getMentions(DRAFT_KEY)[0]?.itemId).toBe(
        `archify-diff:${REPO_PATH}:turn:head`,
      );
    });
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
      editedPrompt,
    );

    // 3) Clear prompt back to empty -> clicking turn scope fills archify compare architecture prompt
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
    await userEvent.click(turnBtn);

    await vi.waitFor(() => {
      const turnPrompt =
        useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "";
      expect(turnPrompt).toContain("archify compare architecture");
      expect(turnPrompt).toContain("本轮工作区改动（turn）");
      expect(turnPrompt).toContain("archify-pr 无法读取工作区未提交变更");
    });
  });
});
