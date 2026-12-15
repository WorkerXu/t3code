import "~/index.css";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useLayoutEffect, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { SkillSearchDialog } from "./SkillSearchDialog";

const api = vi.hoisted(() => ({
  targets: vi.fn(),
  search: vi.fn(),
  preview: vi.fn(),
  translate: vi.fn(),
  conflict: vi.fn(),
  install: vi.fn(),
}));

vi.mock(import("./api"), async (original) => ({
  ...(await original()),
  fetchWorkbenchTargets: api.targets,
  searchWorkbenchSkills: api.search,
  previewWorkbenchSkill: api.preview,
  translateWorkbenchSkillFile: api.translate,
  checkWorkbenchConflict: api.conflict,
  installWorkbenchSkill: api.install,
}));

const environmentId = EnvironmentId.make("env-local");
const instanceId = ProviderInstanceId.make("codex");

const items = [
  { id: "a", source: "acme/skills", skillId: "alpha", name: "Alpha", installs: 3 },
  { id: "b", source: "acme/skills", skillId: "beta", name: "Beta", installs: 2 },
];

function previewFor(name: string, commitSha: string) {
  return {
    name,
    source: "acme/skills",
    description: `${name} description`,
    contentPreview: `${name} body`,
    repoUrl: "https://github.com/acme/skills",
    commitSha,
    archiveUrl: `https://codeload.github.com/acme/skills/tar.gz/${commitSha}`,
    skillPath: name.toLowerCase(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function buttonsWithText(text: string): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].filter((button) =>
    button.textContent?.includes(text),
  );
}

it("does not apply an install that finishes after the dialog changes context", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/synthetic/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset().mockResolvedValue({ conflict: false });
  const pending = deferred<unknown>();
  api.install.mockReset().mockReturnValue(pending.promise);
  const onInstalled = vi.fn();
  const dialog = (cwd: string) => (
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      cwd={cwd}
      onClose={() => {}}
      onInstalled={onInstalled}
    />
  );
  await using screen = await render(dialog("/one"));
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
  const install = () =>
    buttonsWithText("安装").find((button) => button.textContent?.trim() === "安装")!;
  await act(async () => install().click());
  await vi.waitFor(() => expect(api.install).toHaveBeenCalledOnce());
  await screen.rerender(dialog("/two"));
  expect(install().disabled).toBe(false);
  await act(async () => pending.resolve({ status: "installed", skillName: "Alpha" }));
  expect(onInstalled).not.toHaveBeenCalled();
});

it("searches the $query it opened with and freezes the previewed skill on install", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  const alphaPreview = deferred<ReturnType<typeof previewFor>>();
  const betaPreview = deferred<ReturnType<typeof previewFor>>();
  api.preview
    .mockReset()
    .mockImplementation(async ({ skillId }: { skillId: string }) =>
      skillId === "alpha" ? alphaPreview.promise : betaPreview.promise,
    );
  api.conflict.mockReset().mockResolvedValue({
    conflict: false,
    skillName: "beta",
    targetPath: "/home/tester/.codex/skills/beta",
    canOverwrite: true,
  });
  const onInstalled = vi.fn();
  api.install.mockReset().mockResolvedValue({
    status: "installed",
    skillName: "Beta",
    targetPath: "/home/tester/.codex/skills/Beta",
    targetMode: "agent",
    commitSha: "b".repeat(40),
  });

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={onInstalled}
    />,
  );

  // The dialog starts from `$pdf` instead of an empty box.
  await vi.waitFor(() => expect(api.search).toHaveBeenCalled());
  expect(api.search.mock.calls[0]?.[0]).toMatchObject({ query: "pdf" });
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));

  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await act(async () => buttonsWithText("Beta")[0]!.click());
  // Beta answers first, then the stale Alpha preview arrives.
  await act(async () => betaPreview.resolve(previewFor("Beta", "b".repeat(40))));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Beta description"));
  await act(async () => alphaPreview.resolve(previewFor("Alpha", "a".repeat(40))));
  await act(async () => {});
  expect(document.body.textContent).not.toContain("Alpha description");

  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  );
  expect(installButton).toBeDefined();
  await act(async () => installButton!.click());
  await vi.waitFor(() => expect(api.install).toHaveBeenCalledOnce());
  expect(api.install.mock.calls[0]?.[0]).toMatchObject({
    source: "acme/skills",
    skillId: "beta",
    commitSha: "b".repeat(40),
    targetMode: "agent",
  });
  expect(onInstalled).toHaveBeenCalledOnce();
});

it("drops a conflict confirmation when the active provider instance changes", async () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  api.targets.mockReset().mockImplementation(async ({ instanceId }: { instanceId: string }) => ({
    isLocal: true,
    driver: instanceId === claude ? "claudeAgent" : "codex",
    agentSkillsDir:
      instanceId === claude ? "/home/tester/.claude/skills" : "/home/tester/.codex/skills",
    magpie: { available: false },
  }));
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset().mockResolvedValue({
    conflict: true,
    skillName: "alpha",
    targetPath: "/home/tester/.codex/skills/alpha",
    sourceMatches: false,
    canOverwrite: true,
  });
  api.install.mockReset().mockResolvedValue({
    status: "overwritten",
    skillName: "Alpha",
    targetPath: "/home/tester/.codex/skills/alpha",
    targetMode: "agent",
    commitSha: "a".repeat(40),
  });

  await using screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  );
  await act(async () => installButton!.click());
  await vi.waitFor(() => expect(buttonsWithText("覆盖安装")).toHaveLength(1));
  expect(api.conflict.mock.calls[0]?.[0]).toMatchObject({
    environmentId,
    instanceId,
  });

  await screen.rerender(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={claude}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  await vi.waitFor(() => expect(buttonsWithText("覆盖安装")).toHaveLength(0));
  expect(api.install).not.toHaveBeenCalled();
});

it("drops a conflict confirmation when only the cwd changes", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset().mockResolvedValue({
    conflict: true,
    skillName: "alpha",
    targetPath: "/home/tester/.codex/skills/alpha",
    sourceMatches: false,
    canOverwrite: true,
  });
  api.install.mockReset();

  await using screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      cwd="/repo/one"
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  );
  await act(async () => installButton!.click());
  await vi.waitFor(() => expect(buttonsWithText("覆盖安装")).toHaveLength(1));

  await screen.rerender(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      cwd="/repo/two"
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  await vi.waitFor(() => expect(buttonsWithText("覆盖安装")).toHaveLength(0));
  expect(api.install).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("当前智能体实例已切换");
});

it("hides the previous provider's targets and blocks install while the new ones load", async () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const claudeTargets = deferred<{
    isLocal: boolean;
    driver: string;
    agentSkillsDir: string;
    magpie: { available: boolean };
  }>();
  api.targets.mockReset().mockImplementation(async ({ instanceId }: { instanceId: string }) =>
    instanceId === claude
      ? claudeTargets.promise
      : {
          isLocal: true,
          driver: "codex",
          agentSkillsDir: "/home/tester/.codex/skills",
          magpie: { available: false },
        },
  );
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset();
  api.install.mockReset();

  await using screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  await vi.waitFor(() => expect(document.body.textContent).toContain("/home/tester/.codex/skills"));
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));

  await screen.rerender(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={claude}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  await vi.waitFor(() =>
    expect(document.body.textContent).not.toContain("/home/tester/.codex/skills"),
  );
  expect(document.body.textContent).toContain("正在读取…");
  const pendingInstallButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  );
  expect(pendingInstallButton?.disabled).toBe(true);
  await act(async () => pendingInstallButton!.click());
  expect(api.conflict).not.toHaveBeenCalled();
  expect(api.install).not.toHaveBeenCalled();

  await act(async () =>
    claudeTargets.resolve({
      isLocal: true,
      driver: "claudeAgent",
      agentSkillsDir: "/home/tester/.claude/skills",
      magpie: { available: false },
    }),
  );
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("/home/tester/.claude/skills"),
  );
  expect(
    buttonsWithText("安装").find((button) => button.textContent?.trim() === "安装")?.disabled,
  ).toBe(false);
});

it("ignores a conflict check that resolves after the cwd changes", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  const conflictCheck = deferred<{
    conflict: boolean;
    skillName: string;
    targetPath: string;
    canOverwrite: boolean;
  }>();
  api.conflict.mockReset().mockReturnValue(conflictCheck.promise);
  api.install.mockReset();

  await using screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      cwd="/repo/one"
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  );
  expect(installButton?.disabled).toBe(false);
  await act(async () => installButton!.click());
  await vi.waitFor(() => expect(api.conflict).toHaveBeenCalledOnce());
  expect(api.install).not.toHaveBeenCalled();

  await screen.rerender(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      cwd="/repo/two"
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  await vi.waitFor(() => expect(document.body.textContent).toContain("当前智能体实例已切换"));

  // The stale answer must not open a conflict dialog or install anything.
  await act(async () =>
    conflictCheck.resolve({
      conflict: false,
      skillName: "Alpha",
      targetPath: "/home/tester/.codex/skills/alpha",
      canOverwrite: true,
    }),
  );
  await act(async () => {});
  expect(buttonsWithText("覆盖安装")).toHaveLength(0);
  expect(api.install).not.toHaveBeenCalled();
});

it("does not install when the conflict check resolves between the cwd commit and its effects", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  const conflictCheck = deferred<{
    conflict: boolean;
    skillName: string;
    targetPath: string;
    canOverwrite: boolean;
  }>();
  api.conflict.mockReset().mockReturnValue(conflictCheck.promise);
  api.install.mockReset();

  let changeCwd: ((cwd: string) => void) | null = null;
  let committedNewCwd = false;
  const noticeCwdCommit = (cwd: string) => {
    if (cwd !== "/repo/two") return;
    // The dialog's own layout effects run first (children commit before parents),
    // so this resolution lands in the microtask checkpoint right after the cwd
    // commit and before the passive effects that commit scheduled.
    committedNewCwd = true;
    conflictCheck.resolve({
      conflict: false,
      skillName: "Alpha",
      targetPath: "/home/tester/.codex/skills/alpha",
      canOverwrite: true,
    });
  };
  function CwdHost() {
    const [cwd, setCwd] = useState("/repo/one");
    useLayoutEffect(() => {
      changeCwd = setCwd;
    }, []);
    useLayoutEffect(() => {
      noticeCwdCommit(cwd);
    }, [cwd]);
    return (
      <SkillSearchDialog
        environmentId={environmentId}
        instanceId={instanceId}
        cwd={cwd}
        initialQuery="pdf"
        onClose={() => {}}
        onInstalled={() => {}}
      />
    );
  }

  await using _screen = await render(<CwdHost />);
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  );
  expect(installButton?.disabled).toBe(false);
  await act(async () => installButton!.click());
  await vi.waitFor(() => expect(api.conflict).toHaveBeenCalledOnce());
  expect(api.install).not.toHaveBeenCalled();

  // Not wrapped in act: a normal update renders in its own task, so the answer
  // above settles in the microtask window before the passive effects that commit
  // scheduled.
  changeCwd!("/repo/two");
  await vi.waitFor(() => expect(committedNewCwd).toBe(true));
  expect(buttonsWithText("覆盖安装")).toHaveLength(0);
  expect(api.install).not.toHaveBeenCalled();
});

it("waits for the newest targets request after a Codex → Claude → Codex round trip", async () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const claudeTargets = deferred<{
    isLocal: boolean;
    driver: string;
    agentSkillsDir: string;
    magpie: { available: boolean };
  }>();
  const newestCodexTargets = deferred<{
    isLocal: boolean;
    driver: string;
    agentSkillsDir: string;
    magpie: { available: boolean };
  }>();
  let codexCalls = 0;
  api.targets.mockReset().mockImplementation(({ instanceId }: { instanceId: string }) => {
    if (instanceId === claude) return claudeTargets.promise;
    codexCalls += 1;
    return codexCalls === 1
      ? Promise.resolve({
          isLocal: true,
          driver: "codex",
          agentSkillsDir: "/home/tester/.codex/skills",
          magpie: { available: false },
        })
      : newestCodexTargets.promise;
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset();
  api.install.mockReset();

  await using screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  await vi.waitFor(() => expect(document.body.textContent).toContain("/home/tester/.codex/skills"));
  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
  const installButton = () =>
    buttonsWithText("安装").find((button) => button.textContent?.trim() === "安装");
  expect(installButton()?.disabled).toBe(false);

  await screen.rerender(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={claude}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  await vi.waitFor(() =>
    expect(document.body.textContent).not.toContain("/home/tester/.codex/skills"),
  );
  expect(document.body.textContent).toContain("正在读取…");
  expect(installButton()?.disabled).toBe(true);

  await screen.rerender(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );
  // The first Codex response belongs to an older request and must stay hidden.
  expect(document.body.textContent).not.toContain("/home/tester/.codex/skills");
  expect(document.body.textContent).toContain("正在读取…");
  expect(installButton()?.disabled).toBe(true);

  await act(async () =>
    newestCodexTargets.resolve({
      isLocal: true,
      driver: "codex",
      agentSkillsDir: "/home/tester/.codex/new-skills",
      magpie: { available: false },
    }),
  );
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("/home/tester/.codex/new-skills"),
  );
  expect(installButton()?.disabled).toBe(false);
});

it("auto-loads more search results on scroll until exhausted", async () => {
  const firstBatch = Array.from({ length: 20 }, (_, index) => ({
    id: `skill-${index + 1}`,
    source: "acme/skills",
    skillId: `skill-${index + 1}`,
    name: `Skill ${index + 1}`,
    installs: 100 - index,
  }));
  const expandedBatch = [
    ...firstBatch,
    { id: "skill-21", source: "acme/skills", skillId: "skill-21", name: "Skill 21", installs: 10 },
    { id: "skill-22", source: "acme/skills", skillId: "skill-22", name: "Skill 22", installs: 9 },
  ];
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockImplementation(async ({ limit }: { limit: number }) => ({
    query: "pdf",
    items: limit <= 20 ? firstBatch : expandedBatch,
  }));

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  await vi.waitFor(() => expect(buttonsWithText("Skill 20")).toHaveLength(1));
  expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ query: "pdf", limit: 20 }));

  const scrollBox = document.querySelector<HTMLDivElement>(".max-h-56.overflow-y-auto");
  expect(scrollBox).not.toBeNull();
  await act(async () => {
    scrollBox!.scrollTop = scrollBox!.scrollHeight;
    scrollBox!.dispatchEvent(new Event("scroll"));
  });

  await vi.waitFor(() => expect(buttonsWithText("Skill 22")).toHaveLength(1));
  expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ query: "pdf", limit: 50 }));
  expect(document.body.textContent).toContain("已加载全部 22 条结果");
});

it("keeps paginating when filtered items are fewer than requested limit but upstream hasMore is true", async () => {
  const firstBatch = Array.from({ length: 18 }, (_, index) => ({
    id: `rea-${index + 1}`,
    source: "acme/skills",
    skillId: `rea-${index + 1}`,
    name: `Rea ${index + 1}`,
    installs: 50 - index,
  }));
  const expandedBatch = [
    ...firstBatch,
    { id: "rea-19", source: "acme/skills", skillId: "rea-19", name: "Rea 19", installs: 10 },
  ];
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search
    .mockReset()
    .mockImplementation(async ({ limit }: { limit: number }) =>
      limit <= 20
        ? { query: "rea", items: firstBatch, rawCount: 20, hasMore: true }
        : { query: "rea", items: expandedBatch, rawCount: 21, hasMore: false },
    );

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="rea"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  await vi.waitFor(() => expect(buttonsWithText("Rea 18")).toHaveLength(1));
  expect(document.body.textContent).toContain("下滑或点击加载更多（已显示 18 条）");

  const scrollBox = document.querySelector<HTMLDivElement>(".max-h-56.overflow-y-auto");
  expect(scrollBox).not.toBeNull();
  await act(async () => {
    scrollBox!.scrollTop = scrollBox!.scrollHeight;
    scrollBox!.dispatchEvent(new Event("scroll"));
  });

  await vi.waitFor(() => expect(buttonsWithText("Rea 19")).toHaveLength(1));
  expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ query: "rea", limit: 50 }));
  expect(document.body.textContent).toContain("已加载全部 19 条结果");
});

it("translates both frontmatter description and markdown body when toggling Chinese translation", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockResolvedValue({
    query: "alpha",
    items: [items[0]!],
  });
  api.preview.mockReset().mockResolvedValue({
    ...previewFor("Alpha", "1".repeat(40)),
    description: "Automate release notes from git commits",
    frontmatter: [
      { key: "name", value: "alpha" },
      { key: "description", value: "Automate release notes from git commits" },
    ],
    markdown: "# Alpha\n\nGenerate changelogs automatically.",
  });
  api.translate.mockReset().mockResolvedValue({
    translated: "# Alpha 中文\n\n自动生成更新日志。",
    translatedFrontmatter: {
      description: "根据 Git 提交自动生成发布说明",
    },
    cached: false,
  });

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="alpha"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  buttonsWithText("Alpha")[0]!.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Automate release notes from git commits"),
  );

  buttonsWithText("译为中文")[0]!.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("根据 Git 提交自动生成发布说明"),
  );
  expect(document.body.textContent).toContain("自动生成更新日志。");
  expect(api.translate).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId,
      description: "Automate release notes from git commits",
      frontmatter: [
        { key: "name", value: "alpha" },
        { key: "description", value: "Automate release notes from git commits" },
      ],
    }),
  );

  buttonsWithText("查看原文")[0]!.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Automate release notes from git commits"),
  );
});

it("supports manual-only install toggle, preserves toggle across selections, shows hint for pre-configured skills, and notes manual backfill on reuse conflict", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items });
  api.preview.mockReset().mockImplementation(async ({ skillId }: { skillId: string }) =>
    skillId === "alpha"
      ? {
          ...previewFor("Alpha", "a".repeat(40)),
          frontmatter: [
            { key: "name", value: "alpha" },
            { key: "disable-model-invocation", value: "true" },
          ],
        }
      : {
          ...previewFor("Beta", "b".repeat(40)),
          frontmatter: [
            { key: "name", value: "beta" },
            { key: "description", value: "Beta description" },
          ],
        },
  );
  api.conflict.mockReset().mockResolvedValue({
    conflict: true,
    skillName: "beta",
    targetPath: "/home/tester/.codex/skills/beta",
    sourceMatches: true,
    canOverwrite: true,
  });
  const onInstalled = vi.fn();
  api.install.mockReset().mockResolvedValue({
    status: "reused",
    skillName: "Beta",
    targetPath: "/home/tester/.codex/skills/beta",
    targetMode: "agent",
    commitSha: "b".repeat(40),
    manualOnly: true,
  });

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={onInstalled}
    />,
  );

  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));

  // Default state: switch off with default hint.
  const manualSwitch = document.querySelector<HTMLElement>(
    '[data-skill-search-manual-only="true"]',
  )!;
  expect(manualSwitch).not.toBeNull();
  expect(manualSwitch.getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).toContain(
    "自动写入 SKILL.md 与 Codex openai.yaml，仅在输入 / 或 $ 时触发",
  );

  // Selecting Alpha (already disable-model-invocation: true) updates hint without flipping user's toggle.
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain(
      "原 Skill 已配置仅手动，开启后将同时补齐 Codex 配置",
    ),
  );
  expect(manualSwitch.getAttribute("aria-checked")).toBe("false");

  // User turns on manual-only switch -> stays on when selecting Beta.
  await act(async () => manualSwitch.click());
  expect(manualSwitch.getAttribute("aria-checked")).toBe("true");
  await act(async () => buttonsWithText("Beta")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Beta description"));
  expect(manualSwitch.getAttribute("aria-checked")).toBe("true");

  // Install -> hits conflict -> SkillConflictDialog shows manual-only reuse note.
  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  )!;
  await act(async () => installButton.click());
  await vi.waitFor(() =>
    expect(
      document.querySelector('[data-skill-conflict-manual-only-note="true"]')?.textContent,
    ).toContain("已开启「仅手动调用」，复用本地时仍会补齐仅手动配置。"),
  );

  // Choose 复用本地 -> forwards manualOnly: true to installWorkbenchSkill.
  const reuseButton = buttonsWithText("复用本地").find(
    (button) => button.textContent?.trim() === "复用本地",
  )!;
  await act(async () => reuseButton.click());
  await vi.waitFor(() => expect(api.install).toHaveBeenCalledOnce());
  expect(api.install.mock.calls[0]?.[0]).toMatchObject({
    source: "acme/skills",
    skillId: "beta",
    commitSha: "b".repeat(40),
    targetMode: "agent",
    resolution: "reuse",
    manualOnly: true,
  });
  expect(onInstalled).toHaveBeenCalledOnce();
});

it("keeps install errors visible above the footer even when preview content overflows", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "antigravity",
    agentSkillsDir: "/home/tester/.gemini/config/skills",
    magpie: { available: true, sharedMode: false, agentId: "agy", libraryDir: "/tmp/magpie" },
  });
  api.search.mockReset().mockResolvedValue({
    query: "impeccable",
    items: [
      {
        id: "pbakaus/impeccable/impeccable",
        source: "pbakaus/impeccable",
        skillId: "impeccable",
        name: "impeccable",
        installs: 1000,
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `extra-${idx}`,
        source: `acme/repo-${idx}`,
        skillId: `skill-${idx}`,
        name: `Skill ${idx}`,
        installs: idx,
      })),
    ],
  });
  api.preview.mockReset().mockResolvedValue({
    ...previewFor("impeccable", "c".repeat(40)),
    source: "pbakaus/impeccable",
    markdown: Array.from({ length: 40 }, (_, idx) => `## Section ${idx}\nLong preview text.`).join(
      "\n\n",
    ),
  });
  api.conflict.mockReset().mockResolvedValue({
    conflict: false,
    skillName: "impeccable",
    targetPath: "/tmp/magpie/skills/impeccable",
    canOverwrite: true,
  });
  api.install.mockReset().mockRejectedValue(new Error("Magpie 未在该仓库中识别到该 Skill"));

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="impeccable"
      onClose={() => {}}
      onInstalled={() => {}}
    />,
  );

  await vi.waitFor(() => expect(buttonsWithText("impeccable")).toHaveLength(1));
  await act(async () => buttonsWithText("impeccable")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Section 0"));

  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  )!;
  await act(async () => installButton.click());

  await vi.waitFor(() => {
    const alert = document.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toContain("Magpie 未在该仓库中识别到该 Skill");
  });

  const alert = document.querySelector<HTMLElement>('[role="alert"]')!;
  const panel = document.querySelector<HTMLElement>('[data-slot="dialog-panel"]')!;
  const footer = document.querySelector<HTMLElement>('[data-slot="dialog-footer"]')!;
  expect(panel.contains(alert)).toBe(false);
  const alertRect = alert.getBoundingClientRect();
  const footerRect = footer.getBoundingClientRect();
  expect(alertRect.height).toBeGreaterThan(0);
  expect(alertRect.top).toBeGreaterThanOrEqual(0);
  expect(alertRect.bottom).toBeLessThanOrEqual(footerRect.top + 1);
  expect(alertRect.bottom).toBeLessThanOrEqual(window.innerHeight);
});

it("defaults to Magpie library mode when available and shows synced enabled agents", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: {
      available: true,
      sharedMode: false,
      agentId: "codex",
      enabledAgents: ["agy", "claude", "codex"],
      libraryDir: "/tmp/magpie-library",
    },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items: [items[0]!] });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset().mockResolvedValue({
    conflict: false,
    skillName: "alpha",
    targetPath: "/tmp/magpie-library/skills/alpha",
    canOverwrite: true,
  });
  const onInstalled = vi.fn();
  api.install.mockReset().mockResolvedValue({
    status: "installed",
    skillName: "Alpha",
    targetPath: "/tmp/magpie-library/skills/Alpha",
    targetMode: "magpie",
    commitSha: null,
  });

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={onInstalled}
    />,
  );

  await vi.waitFor(() => expect(document.body.textContent).toContain("/tmp/magpie-library/skills"));
  const magpieSwitch = document.querySelector<HTMLElement>('[data-skill-search-magpie="true"]')!;
  expect(magpieSwitch).not.toBeNull();
  expect(magpieSwitch.getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).toContain("同步至 agy、claude、codex");

  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));

  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  )!;
  await act(async () => installButton.click());
  await vi.waitFor(() => expect(api.install).toHaveBeenCalledOnce());
  expect(api.conflict.mock.calls[0]?.[0]).toMatchObject({ targetMode: "magpie" });
  expect(api.install.mock.calls[0]?.[0]).toMatchObject({
    source: "acme/skills",
    skillId: "alpha",
    commitSha: "a".repeat(40),
    targetMode: "magpie",
  });
  expect(onInstalled).toHaveBeenCalledOnce();
});

it("submits targetMode agent when user manually turns off the Magpie switch", async () => {
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: {
      available: true,
      sharedMode: false,
      agentId: "codex",
      enabledAgents: ["agy", "claude", "codex"],
      libraryDir: "/tmp/magpie-library",
    },
  });
  api.search.mockReset().mockResolvedValue({ query: "pdf", items: [items[0]!] });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset().mockResolvedValue({
    conflict: false,
    skillName: "alpha",
    targetPath: "/home/tester/.codex/skills/alpha",
    canOverwrite: true,
  });
  const onInstalled = vi.fn();
  api.install.mockReset().mockResolvedValue({
    status: "installed",
    skillName: "Alpha",
    targetPath: "/home/tester/.codex/skills/Alpha",
    targetMode: "agent",
    commitSha: "a".repeat(40),
  });

  await using _screen = await render(
    <SkillSearchDialog
      environmentId={environmentId}
      instanceId={instanceId}
      initialQuery="pdf"
      onClose={() => {}}
      onInstalled={onInstalled}
    />,
  );

  await vi.waitFor(() => expect(document.body.textContent).toContain("/tmp/magpie-library/skills"));
  const magpieSwitch = document.querySelector<HTMLElement>('[data-skill-search-magpie="true"]')!;
  expect(magpieSwitch.getAttribute("aria-checked")).toBe("true");

  await act(async () => magpieSwitch.click());
  expect(magpieSwitch.getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).toContain("/home/tester/.codex/skills");

  await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
  await act(async () => buttonsWithText("Alpha")[0]!.click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));

  const installButton = buttonsWithText("安装").find(
    (button) => button.textContent?.trim() === "安装",
  )!;
  await act(async () => installButton.click());
  await vi.waitFor(() => expect(api.install).toHaveBeenCalledOnce());
  expect(api.conflict.mock.calls[0]?.[0]).toMatchObject({ targetMode: "agent" });
  expect(api.install.mock.calls[0]?.[0]).toMatchObject({ targetMode: "agent" });
  expect(onInstalled).toHaveBeenCalledOnce();
});

it("falls back to targetMode agent when Magpie is unavailable or in sharedMode", async () => {
  api.search.mockReset().mockResolvedValue({ query: "pdf", items: [items[0]!] });
  api.preview.mockReset().mockResolvedValue(previewFor("Alpha", "a".repeat(40)));
  api.conflict.mockReset().mockResolvedValue({
    conflict: false,
    skillName: "alpha",
    targetPath: "/home/tester/.codex/skills/alpha",
    canOverwrite: true,
  });
  api.install.mockReset().mockResolvedValue({
    status: "installed",
    skillName: "Alpha",
    targetPath: "/home/tester/.codex/skills/Alpha",
    targetMode: "agent",
    commitSha: "a".repeat(40),
  });

  // 1. Magpie unavailable -> no Magpie switch, submits targetMode: "agent"
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: { available: false },
  });
  {
    await using _screen = await render(
      <SkillSearchDialog
        environmentId={environmentId}
        instanceId={instanceId}
        initialQuery="pdf"
        onClose={() => {}}
        onInstalled={() => {}}
      />,
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("/home/tester/.codex/skills"),
    );
    expect(document.querySelector('[data-skill-search-magpie="true"]')).toBeNull();
    await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
    await act(async () => buttonsWithText("Alpha")[0]!.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
    const installButton = buttonsWithText("安装").find(
      (button) => button.textContent?.trim() === "安装",
    )!;
    await act(async () => installButton.click());
    await vi.waitFor(() => expect(api.install).toHaveBeenCalledOnce());
    expect(api.conflict.mock.calls[0]?.[0]).toMatchObject({ targetMode: "agent" });
    expect(api.install.mock.calls[0]?.[0]).toMatchObject({ targetMode: "agent" });
  }

  // 2. Magpie in sharedMode -> switch rendered unchecked & disabled, submits targetMode: "agent"
  api.conflict.mockClear();
  api.install.mockClear();
  api.targets.mockReset().mockResolvedValue({
    isLocal: true,
    driver: "codex",
    agentSkillsDir: "/home/tester/.codex/skills",
    magpie: {
      available: true,
      sharedMode: true,
      agentId: "codex",
      enabledAgents: ["agy", "claude", "codex"],
      libraryDir: "/tmp/magpie-library",
    },
  });
  {
    await using _screen = await render(
      <SkillSearchDialog
        environmentId={environmentId}
        instanceId={instanceId}
        initialQuery="pdf"
        onClose={() => {}}
        onInstalled={() => {}}
      />,
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("共享目录模式，暂不支持单独分发"),
    );
    expect(document.body.textContent).toContain("/home/tester/.codex/skills");
    const magpieSwitch = document.querySelector<HTMLElement>('[data-skill-search-magpie="true"]')!;
    expect(magpieSwitch).not.toBeNull();
    expect(magpieSwitch.getAttribute("aria-checked")).toBe("false");
    expect(
      magpieSwitch.hasAttribute("disabled") ||
        magpieSwitch.getAttribute("aria-disabled") === "true" ||
        magpieSwitch.hasAttribute("data-disabled"),
    ).toBe(true);
    await vi.waitFor(() => expect(buttonsWithText("Alpha")).toHaveLength(1));
    await act(async () => buttonsWithText("Alpha")[0]!.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Alpha description"));
    const installButton = buttonsWithText("安装").find(
      (button) => button.textContent?.trim() === "安装",
    )!;
    await act(async () => installButton.click());
    await vi.waitFor(() => expect(api.install).toHaveBeenCalledOnce());
    expect(api.conflict.mock.calls[0]?.[0]).toMatchObject({ targetMode: "agent" });
    expect(api.install.mock.calls[0]?.[0]).toMatchObject({ targetMode: "agent" });
  }
});
