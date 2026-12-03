import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import { AddProjectFolderDialog } from "./AddProjectFolderDialog";
import {
  cancelGitLabCloneJob,
  fetchGitLabCloneJobStatus,
  startGitLabCloneJob,
  type RepositoryEntryData,
  type RepositorySearchResultData,
} from "./api";
import { GitLabConfigPanel } from "./GitLabConfigPanel";
import {
  buildMyRepositoriesSourceItem,
  buildMyRepositoryResultGroups,
  describeCustomCloneTransport,
} from "./myRepositoriesItems";
import { MyRepositoriesToolbar } from "./MyRepositoriesToolbar";

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, error: null, isPending: false }),
}));
vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../mac-picker/MacFilePicker", () => ({
  MacFilePicker: () => <div data-testid="mock-mac-picker" />,
}));
vi.mock("../mac-picker/MacFilePickerDialog", () => ({
  MacFilePickerDialog: () => null,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeRepo(
  overrides: Partial<RepositoryEntryData> & { id: string; fullName: string; name: string },
): RepositoryEntryData {
  const source = overrides.source ?? "github";
  const host = overrides.host ?? (source === "github" ? "github.com" : "gitlab.xianghuanji.com");
  return {
    source,
    host,
    owner: overrides.fullName.split("/").slice(0, -1).join("/"),
    description: "",
    visibility: "private",
    archived: false,
    defaultBranch: "main",
    webUrl: `https://${host}/${overrides.fullName}`,
    cloneUrl:
      source === "github"
        ? `https://${host}/${overrides.fullName}.git`
        : `git@${host}:${overrides.fullName}.git`,
    sshUrl: `git@${host}:${overrides.fullName}.git`,
    httpUrl: `https://${host}/${overrides.fullName}.git`,
    updatedAt: "2026-12-01T08:00:00Z",
    cloneTransport: source === "github" ? "native" : "mac-ssh",
    ...overrides,
  };
}

describe("My Repositories UI", () => {
  it("builds source entry and result items with Mac SSH transport labels", async () => {
    const onOpen = vi.fn();
    const envId = EnvironmentId.make("env-local");
    const sourceItem = buildMyRepositoriesSourceItem({ environmentId: envId, onSelect: onOpen });
    expect(sourceItem.title).toBe("我的仓库");
    await sourceItem.run();
    expect(onOpen).toHaveBeenCalledTimes(1);

    const gitlabRepo = makeRepo({
      id: "gitlab:1",
      source: "gitlab",
      fullName: "SaaS/service.pay",
      name: "service.pay",
      description: "支付核心服务",
      visibility: "internal",
    });
    const onSelectRepo = vi.fn();
    const groups = buildMyRepositoryResultGroups({
      items: [gitlabRepo],
      totalMatched: 1,
      query: "pay",
      onSelect: onSelectRepo,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.items[0]?.title).toBe("SaaS/service.pay");
    expect(groups[0]?.items[0]?.description).toContain("经 Mac SSH");
    expect(describeCustomCloneTransport(gitlabRepo)).toContain("经 Mac SSH");
    const firstItem = groups[0]?.items[0];
    expect(firstItem?.kind).toBe("action");
    if (firstItem?.kind === "action") {
      await firstItem.run();
    }
    expect(onSelectRepo).toHaveBeenCalledWith(gitlabRepo);
  });

  it("renders toolbar counts, source tabs, and GitLab unconfigured banner", async () => {
    const onSourceFilterChange = vi.fn();
    const onRefresh = vi.fn();
    const onOpenGitLabConfig = vi.fn();
    const data: RepositorySearchResultData = {
      items: [],
      totalMatched: 10,
      sources: {
        github: {
          source: "github",
          host: "github.com",
          status: "ready",
          account: "WorkerXu",
          totalCached: 10,
          errorCode: null,
          errorMessage: null,
        },
        gitlab: {
          source: "gitlab",
          host: "gitlab.xianghuanji.com",
          status: "unconfigured",
          account: null,
          totalCached: 0,
          errorCode: "gitlab_token_missing",
          errorMessage: "尚未配置内网 GitLab 只读 Token。",
          needsToken: true,
        },
      },
      fetchedAt: "2026-12-01T09:00:00Z",
    };

    await using _screen = await render(
      <MyRepositoriesToolbar
        sourceFilter="all"
        onSourceFilterChange={onSourceFilterChange}
        data={data}
        isLoading={false}
        isRefreshing={false}
        error={null}
        onRefresh={onRefresh}
        onOpenGitLabConfig={onOpenGitLabConfig}
      />,
    );

    await expect.element(page.getByText(/gitlab\.xianghuanji\.com/)).toBeVisible();
    await page.getByRole("tab", { name: /^GitHub/ }).click();
    expect(onSourceFilterChange).toHaveBeenCalledWith("github");
    await page.getByRole("button", { name: "配置", exact: true }).click();
    expect(onOpenGitLabConfig).toHaveBeenCalledTimes(1);
    await page.getByRole("button", { name: "刷新仓库列表" }).click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("supports Mac SSH read_api token minting and connection test in GitLabConfigPanel", async () => {
    const calls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/api/workbench/repos/gitlab/status")) {
        return jsonResponse({
          baseUrl: "https://gitlab.xianghuanji.com",
          host: "gitlab.xianghuanji.com",
          sshHost: "mac",
          token: { configured: false, masked: null },
        });
      }
      if (url.includes("/api/workbench/repos/gitlab/token/ssh-mint")) {
        return jsonResponse({
          token: { configured: true, masked: "glpa••••1234" },
          username: "tao.xu",
          expiresNote: "已生成只读 Token（read_api，有效期 365 天）",
        });
      }
      if (url.includes("/api/workbench/repos/gitlab/test")) {
        return jsonResponse({
          ok: true,
          sshOk: true,
          apiOk: true,
          username: "tao.xu",
          message: "连接正常：API 与 Mac SSH 均已就绪（@tao.xu）。",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    try {
      const onBack = vi.fn();
      const onChanged = vi.fn();
      await using _screen = await render(
        <GitLabConfigPanel environmentId="env-local" onBack={onBack} onChanged={onChanged} />,
      );

      await expect.element(page.getByText("Token 未配置")).toBeVisible();
      await page.getByRole("button", { name: "一键生成" }).click();
      await expect.element(page.getByText(/已生成只读 Token/)).toBeVisible();
      await expect.element(page.getByText(/Token 已配置/)).toBeVisible();
      expect(onChanged).toHaveBeenCalledTimes(1);

      await page.getByRole("button", { name: "测试 SSH 与 API" }).click();
      await expect.element(page.getByText(/API 与 Mac SSH 均已就绪/)).toBeVisible();
      expect(
        calls.some((c) => c.startsWith("POST /api/workbench/repos/gitlab/token/ssh-mint")),
      ).toBe(true);
      expect(calls.some((c) => c.startsWith("POST /api/workbench/repos/gitlab/test"))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("requires confirmation before clearing token, syncs save-and-test, clears stale test results, and avoids hardcoded defaults", async () => {
    const calls: Array<{ method: string; url: string; body: string | null }> = [];
    let currentBaseUrl = "https://gitlab.internal.test";
    let currentSshHost = "mac";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: typeof init?.body === "string" ? init.body : null });
      if (url.includes("/api/workbench/repos/gitlab/status")) {
        return jsonResponse({
          baseUrl: currentBaseUrl,
          host: new URL(currentBaseUrl).hostname,
          sshHost: currentSshHost,
          token: { configured: true, masked: "glpa••••9999" },
        });
      }
      if (url.includes("/api/workbench/repos/gitlab/config") && method === "PUT") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          baseUrl?: string;
          sshHost?: string;
        };
        if (parsed.baseUrl) currentBaseUrl = parsed.baseUrl;
        if (parsed.sshHost) currentSshHost = parsed.sshHost;
        return jsonResponse({
          baseUrl: currentBaseUrl,
          host: new URL(currentBaseUrl).hostname,
          sshHost: currentSshHost,
          token: { configured: true, masked: "glpa••••9999" },
        });
      }
      if (url.includes("/api/workbench/repos/gitlab/test") && method === "POST") {
        return jsonResponse({
          ok: true,
          sshOk: true,
          apiOk: true,
          username: "dev",
          message: `连接正常（${currentSshHost}）`,
        });
      }
      if (url.includes("/api/workbench/repos/gitlab/token") && method === "DELETE") {
        return jsonResponse({ token: { configured: false, masked: null } });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    try {
      const onChanged = vi.fn();
      await using _screen = await render(
        <GitLabConfigPanel environmentId="env-local" onBack={vi.fn()} onChanged={onChanged} />,
      );

      // Save config button is disabled while pristine.
      await expect.element(page.getByRole("button", { name: "保存连接参数" })).toBeDisabled();

      // Run test while pristine -> shows result.
      await page.getByRole("button", { name: "测试 SSH 与 API" }).click();
      await expect.element(page.getByText("连接正常（mac）")).toBeVisible();

      // Editing SSH alias enables save, switches test button to "保存并测试", and clears stale test result.
      const sshInput = page.getByLabelText("Mac SSH 别名");
      await sshInput.fill("mac-office");
      await expect.element(page.getByRole("button", { name: "保存连接参数" })).toBeEnabled();
      await expect.element(page.getByText("连接正常（mac）")).not.toBeInTheDocument();
      await page.getByRole("button", { name: "保存并测试" }).click();
      await expect.element(page.getByText("连接正常（mac-office）")).toBeVisible();

      const putIndex = calls.findIndex(
        (c) => c.method === "PUT" && c.url.includes("/gitlab/config"),
      );
      const lastTestIndex = calls.findLastIndex(
        (c) => c.method === "POST" && c.url.includes("/gitlab/test"),
      );
      expect(putIndex).toBeGreaterThan(-1);
      expect(lastTestIndex).toBeGreaterThan(putIndex);

      // Clicking "清除" opens AlertDialog; cancelling does NOT call DELETE.
      await page.getByRole("button", { name: "清除已保存 Token" }).click();
      await expect.element(page.getByText("清除 GitLab Token")).toBeVisible();
      await page.getByRole("button", { name: "取消" }).click();
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);

      // Confirming clears token and drops stale test result.
      await page.getByRole("button", { name: "清除已保存 Token" }).click();
      await page.getByRole("button", { name: "确认清除" }).click();
      await expect.element(page.getByText("Token 未配置")).toBeVisible();
      await expect.element(page.getByText("连接正常（mac-office）")).not.toBeInTheDocument();
      expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/gitlab/token"))).toBe(
        true,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("hides inner back button when GitLabConfigPanel is embedded inside AddProjectFolderDialog", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/repos/gitlab/status")) {
        return jsonResponse({
          baseUrl: "https://gitlab.internal.test",
          host: "gitlab.internal.test",
          sshHost: "mac",
          token: { configured: false, masked: null },
        });
      }
      if (url.includes("/api/workbench/repos/search")) {
        return jsonResponse({
          items: [],
          totalMatched: 0,
          sources: {
            github: {
              source: "github",
              host: "github.com",
              status: "ready",
              account: "dev",
              totalCached: 0,
              errorCode: null,
              errorMessage: null,
            },
            gitlab: {
              source: "gitlab",
              host: "gitlab.internal.test",
              status: "unconfigured",
              account: null,
              totalCached: 0,
              errorCode: "gitlab_token_missing",
              errorMessage: "未配置",
              needsToken: true,
            },
          },
          fetchedAt: "2026-12-03T05:00:00Z",
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    try {
      const onClose = vi.fn();
      await using _screen = await render(
        <AddProjectFolderDialog
          environmentId={EnvironmentId.make("env-local")}
          isLocalEnvironment
          workspaceRoot="/home/ubuntu/agent"
          workspaceRootIsGit={false}
          platform="linux"
          canBrowse
          busy={false}
          onAddLocal={vi.fn()}
          onCloned={vi.fn()}
          onClose={onClose}
        />,
      );

      await page.getByRole("tab", { name: "我的仓库" }).click();
      await page.getByRole("button", { name: "配置", exact: true }).click();
      await expect.element(page.getByText("内网 GitLab 配置")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "返回我的仓库" }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "返回仓库列表" }).click();
      await expect.element(page.getByText("内网 GitLab 配置")).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("polls async clone progress in AddProjectFolderDialog and calls onCloned on completion", async () => {
    const gitlabRepo = makeRepo({
      id: "gitlab:42",
      source: "gitlab",
      fullName: "SaaS/service.stock.java",
      name: "service.stock.java",
      description: "库存核心服务",
      visibility: "internal",
    });

    const calls: string[] = [];
    let statusPollCount = 0;
    const secondPoll = Promise.withResolvers<void>();

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);

      if (url.includes("/api/workbench/repos/gitlab/status")) {
        return jsonResponse({
          baseUrl: "https://gitlab.xianghuanji.com",
          host: "gitlab.xianghuanji.com",
          sshHost: "mac",
          token: { configured: true, masked: "glpa••••1234" },
        });
      }
      if (url.includes("/api/workbench/repos/search")) {
        return jsonResponse({
          items: [gitlabRepo],
          totalMatched: 1,
          sources: {
            github: {
              source: "github",
              host: "github.com",
              status: "ready",
              account: "WorkerXu",
              totalCached: 0,
              errorCode: null,
              errorMessage: null,
            },
            gitlab: {
              source: "gitlab",
              host: "gitlab.xianghuanji.com",
              status: "ready",
              account: "tao.xu",
              totalCached: 1,
              errorCode: null,
              errorMessage: null,
            },
          },
          fetchedAt: "2026-12-03T05:00:00Z",
        });
      }
      if (url.includes("/api/workbench/repos/clone/start")) {
        return jsonResponse(
          {
            jobId: "job-progress-1",
            state: "running",
            destinationPath: "/home/ubuntu/agent/service.stock.java",
            progress: {
              stage: "connecting",
              stageLabel: "连接仓库",
              stagePercent: null,
              overallPercent: 0,
              transferred: null,
              speed: null,
              elapsedMs: 0,
            },
          },
          202,
        );
      }
      if (url.includes("/api/workbench/repos/clone/status")) {
        statusPollCount += 1;
        if (statusPollCount === 1) {
          return jsonResponse({
            jobId: "job-progress-1",
            state: "running",
            destinationPath: "/home/ubuntu/agent/service.stock.java",
            progress: {
              stage: "receiving",
              stageLabel: "下载对象",
              stagePercent: 74,
              overallPercent: 68,
              transferred: "153.20 MiB",
              speed: "1.85 MiB/s",
              elapsedMs: 1200,
            },
          });
        }
        await secondPoll.promise;
        return jsonResponse({
          jobId: "job-progress-1",
          state: "done",
          destinationPath: "/home/ubuntu/agent/service.stock.java",
          progress: {
            stage: "done",
            stageLabel: "克隆完成",
            stagePercent: 100,
            overallPercent: 100,
            transferred: "210.00 MiB",
            speed: null,
            elapsedMs: 2400,
          },
          result: {
            path: "/home/ubuntu/agent/service.stock.java",
            remoteUrl: "git@gitlab.xianghuanji.com:SaaS/service.stock.java.git",
            source: "gitlab",
            sshHost: "mac",
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    try {
      const onCloned = vi.fn();
      const onClose = vi.fn();
      await using _screen = await render(
        <AddProjectFolderDialog
          environmentId={EnvironmentId.make("env-local")}
          isLocalEnvironment
          workspaceRoot="/home/ubuntu/agent"
          workspaceRootIsGit={false}
          platform="linux"
          canBrowse
          busy={false}
          onAddLocal={vi.fn()}
          onCloned={onCloned}
          onClose={onClose}
        />,
      );

      await page.getByRole("tab", { name: "我的仓库" }).click();
      await page.getByText("SaaS/service.stock.java").click();
      await page.getByRole("button", { name: "克隆并添加" }).click();

      await expect.element(page.getByRole("progressbar", { name: "下载对象" })).toBeVisible();
      await expect.element(page.getByText("68% · 153.20 MiB · 1.85 MiB/s")).toBeVisible();
      await expect.element(page.getByRole("button", { name: /正在克隆… 68%/ })).toBeVisible();

      secondPoll.resolve();
      await expect.poll(() => onCloned.mock.calls.length).toBe(1);
      expect(onCloned).toHaveBeenCalledWith({
        path: "/home/ubuntu/agent/service.stock.java",
        name: "service.stock.java",
        autoDiscovered: true,
        seedAfterClone: true,
      });
      expect(calls.some((c) => c.startsWith("POST /api/workbench/repos/clone/start"))).toBe(true);
      expect(calls.some((c) => c.startsWith("GET /api/workbench/repos/clone/status"))).toBe(true);
    } finally {
      secondPoll.resolve();
      fetchSpy.mockRestore();
    }
  });

  it("cancels an in-flight Mac SSH clone in AddProjectFolderDialog and restores editable state", async () => {
    const gitlabRepo = makeRepo({
      id: "gitlab:99",
      source: "gitlab",
      fullName: "SaaS/service.order.java",
      name: "service.order.java",
      visibility: "private",
    });

    const cancelPayloads: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/repos/gitlab/status")) {
        return jsonResponse({
          baseUrl: "https://gitlab.xianghuanji.com",
          host: "gitlab.xianghuanji.com",
          sshHost: "mac",
          token: { configured: true, masked: "glpa••••1234" },
        });
      }
      if (url.includes("/api/workbench/repos/search")) {
        return jsonResponse({
          items: [gitlabRepo],
          totalMatched: 1,
          sources: {
            github: {
              source: "github",
              host: "github.com",
              status: "ready",
              account: "WorkerXu",
              totalCached: 0,
              errorCode: null,
              errorMessage: null,
            },
            gitlab: {
              source: "gitlab",
              host: "gitlab.xianghuanji.com",
              status: "ready",
              account: "tao.xu",
              totalCached: 1,
              errorCode: null,
              errorMessage: null,
            },
          },
          fetchedAt: "2026-12-03T05:00:00Z",
        });
      }
      if (url.includes("/api/workbench/repos/clone/start")) {
        return jsonResponse(
          {
            jobId: "job-cancel-1",
            state: "running",
            destinationPath: "/home/ubuntu/agent/service.order.java",
            progress: {
              stage: "receiving",
              stageLabel: "下载对象",
              stagePercent: 40,
              overallPercent: 46,
              transferred: "42.00 MiB",
              speed: "1.20 MiB/s",
              elapsedMs: 500,
            },
          },
          202,
        );
      }
      if (url.includes("/api/workbench/repos/clone/status")) {
        return jsonResponse({
          jobId: "job-cancel-1",
          state: "running",
          destinationPath: "/home/ubuntu/agent/service.order.java",
          progress: {
            stage: "receiving",
            stageLabel: "下载对象",
            stagePercent: 45,
            overallPercent: 49,
            transferred: "48.00 MiB",
            speed: "1.20 MiB/s",
            elapsedMs: 1300,
          },
        });
      }
      if (url.includes("/api/workbench/repos/clone/cancel")) {
        if (typeof init?.body === "string") {
          cancelPayloads.push(JSON.parse(init.body));
        }
        return jsonResponse({
          jobId: "job-cancel-1",
          state: "cancelled",
          destinationPath: "/home/ubuntu/agent/service.order.java",
          progress: {
            stage: "receiving",
            stageLabel: "下载对象",
            stagePercent: 45,
            overallPercent: 49,
            transferred: "48.00 MiB",
            speed: "1.20 MiB/s",
            elapsedMs: 1400,
          },
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    try {
      const onCloned = vi.fn();
      await using _screen = await render(
        <AddProjectFolderDialog
          environmentId={EnvironmentId.make("env-local")}
          isLocalEnvironment
          workspaceRoot="/home/ubuntu/agent"
          workspaceRootIsGit={false}
          platform="linux"
          canBrowse
          busy={false}
          onAddLocal={vi.fn()}
          onCloned={onCloned}
          onClose={vi.fn()}
        />,
      );

      await page.getByRole("tab", { name: "我的仓库" }).click();
      await page.getByText("SaaS/service.order.java").click();
      await page.getByRole("button", { name: "克隆并添加" }).click();

      await expect.element(page.getByRole("progressbar", { name: "下载对象" })).toBeVisible();
      await page.getByRole("button", { name: "取消", exact: true }).first().click();

      await expect.poll(() => cancelPayloads.length).toBe(1);
      expect(cancelPayloads[0]).toEqual({
        environmentId: "env-local",
        jobId: "job-cancel-1",
      });
      await expect.element(page.getByRole("button", { name: "克隆并添加" })).toBeEnabled();
      expect(onCloned).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("calls clone job API helpers directly with expected endpoints and payloads", async () => {
    const requests: Array<{ method: string; url: string; body: string | null }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({
        method: init?.method ?? "GET",
        url,
        body: typeof init?.body === "string" ? init.body : null,
      });
      return jsonResponse({
        jobId: "job-direct",
        state: "running",
        destinationPath: "/home/ubuntu/agent/demo",
        progress: {
          stage: "connecting",
          stageLabel: "连接仓库",
          stagePercent: null,
          overallPercent: 0,
          transferred: null,
          speed: null,
          elapsedMs: 0,
        },
      });
    });

    try {
      const started = await startGitLabCloneJob({
        environmentId: "env-local",
        sshUrl: "git@gitlab.xianghuanji.com:SaaS/demo.git",
        destinationPath: "/home/ubuntu/agent/demo",
      });
      expect(started.jobId).toBe("job-direct");

      await fetchGitLabCloneJobStatus({ environmentId: "env-local", jobId: "job-direct" });
      await cancelGitLabCloneJob({ environmentId: "env-local", jobId: "job-direct" });

      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST /api/workbench/repos/clone/start",
        "GET /api/workbench/repos/clone/status?environmentId=env-local&jobId=job-direct",
        "POST /api/workbench/repos/clone/cancel",
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("filters locally by Chinese displayName instantaneously, enriches non-blockingly via remote=1, and refreshes with refresh=1", async () => {
    const androidLocal = makeRepo({
      id: "gitlab:801",
      source: "gitlab",
      fullName: "mobile/android-client",
      name: "android-client",
      displayName: "安卓客户端",
      description: "移动端主工程",
      visibility: "private",
    });
    const payLocal = makeRepo({
      id: "gitlab:802",
      source: "gitlab",
      fullName: "SaaS/service.pay",
      name: "service.pay",
      description: "支付核心服务",
      visibility: "internal",
    });
    const androidRemote = makeRepo({
      id: "gitlab:803",
      source: "gitlab",
      fullName: "mobile/android-sdk",
      name: "android-sdk",
      displayName: "安卓基础库",
      description: "公共基础组件",
      visibility: "internal",
    });
    const refreshedRepo = makeRepo({
      id: "gitlab:804",
      source: "gitlab",
      fullName: "mobile/ios-client",
      name: "ios-client",
      displayName: "苹果客户端",
      visibility: "private",
    });

    // Verify displayName appears in buildMyRepositoryResultGroups too
    const paletteGroups = buildMyRepositoryResultGroups({
      items: [androidLocal],
      totalMatched: 1,
      query: "安卓",
      onSelect: vi.fn(),
    });
    expect(paletteGroups[0]?.items[0]?.title).toBe("mobile/android-client · 安卓客户端");

    const searchUrls: string[] = [];
    const remoteSearchDeferred = Promise.withResolvers<Response>();

    const makeSearchPayload = (items: readonly RepositoryEntryData[]) => ({
      items,
      totalMatched: items.length,
      sources: {
        github: {
          source: "github" as const,
          host: "github.com",
          status: "ready" as const,
          account: "WorkerXu",
          totalCached: 0,
          errorCode: null,
          errorMessage: null,
        },
        gitlab: {
          source: "gitlab" as const,
          host: "gitlab.xianghuanji.com",
          status: "ready" as const,
          account: "tao.xu",
          totalCached: items.length,
          errorCode: null,
          errorMessage: null,
        },
      },
      fetchedAt: "2026-12-03T06:00:00Z",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/workbench/repos/gitlab/status")) {
        return jsonResponse({
          baseUrl: "https://gitlab.xianghuanji.com",
          host: "gitlab.xianghuanji.com",
          sshHost: "mac",
          token: { configured: true, masked: "glpa••••1234" },
        });
      }
      if (url.includes("/api/workbench/repos/search")) {
        searchUrls.push(url);
        if (url.includes("remote=1")) {
          return await remoteSearchDeferred.promise;
        }
        if (url.includes("refresh=1")) {
          return jsonResponse(makeSearchPayload([androidLocal, refreshedRepo]));
        }
        return jsonResponse(makeSearchPayload([androidLocal, payLocal]));
      }
      return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
    });

    try {
      await using _screen = await render(
        <AddProjectFolderDialog
          environmentId={EnvironmentId.make("env-local-search-test")}
          isLocalEnvironment
          workspaceRoot="/home/ubuntu/agent"
          workspaceRootIsGit={false}
          platform="linux"
          canBrowse
          busy={false}
          onAddLocal={vi.fn()}
          onCloned={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      await page.getByRole("tab", { name: "我的仓库" }).click();
      await expect.element(page.getByText("mobile/android-client")).toBeVisible();
      await expect.element(page.getByText("安卓客户端")).toBeVisible();
      await expect.element(page.getByText("SaaS/service.pay")).toBeVisible();

      // Typing Chinese displayName filters locally immediately without hiding local match while remote=1 runs in background
      const searchInput = page.getByLabelText("搜索 GitHub / GitLab 仓库");
      await searchInput.fill("安卓");

      await expect.element(page.getByText("mobile/android-client")).toBeVisible();
      await expect.element(page.getByText("SaaS/service.pay")).not.toBeInTheDocument();

      // Debounced background remote=1 triggers and shows subtle non-blocking status while local match stays visible
      await expect.element(page.getByText("远端搜索中")).toBeVisible();
      await expect.element(page.getByText("mobile/android-client")).toBeVisible();

      // Resolving remote search merges extra hit seamlessly
      remoteSearchDeferred.resolve(jsonResponse(makeSearchPayload([androidRemote])));
      await expect.element(page.getByText("mobile/android-sdk")).toBeVisible();
      await expect.element(page.getByText("安卓基础库")).toBeVisible();
      await expect.element(page.getByText("远端搜索中")).not.toBeInTheDocument();

      // Manual refresh sends refresh=1 and reloads catalog
      await searchInput.fill("");
      await page.getByRole("button", { name: "刷新仓库列表" }).click();
      await expect.element(page.getByText("mobile/ios-client")).toBeVisible();
      await expect.element(page.getByText("苹果客户端")).toBeVisible();
      expect(searchUrls.some((url) => url.includes("remote=1"))).toBe(true);
      expect(searchUrls.some((url) => url.includes("refresh=1"))).toBe(true);
    } finally {
      remoteSearchDeferred.resolve(jsonResponse(makeSearchPayload([])));
      fetchSpy.mockRestore();
    }
  });
});
