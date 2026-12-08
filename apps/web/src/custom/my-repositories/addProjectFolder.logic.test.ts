import { describe, expect, it, vi } from "vite-plus/test";

import {
  defaultProjectFolderCloneDestination,
  finalizeClonedProjectFolder,
  isAutoDiscoveredProjectSubrepo,
  isPathInsideWorkspaceRoot,
  matchIntranetGitLabSshUrl,
  serverFoldersContainPath,
  validateNewGitHubRepoName,
} from "./addProjectFolder.logic";

describe("addProjectFolder.logic", () => {
  it("clones inside workspaceRoot when project root is a plain container directory", () => {
    expect(
      defaultProjectFolderCloneDestination({
        workspaceRoot: "/home/ubuntu/projects/team-demo",
        workspaceRootIsGit: false,
        repositoryOrRemoteUrl: "https://github.com/acme/demo-api.git",
      }),
    ).toBe("/home/ubuntu/projects/team-demo/demo-api");
  });

  it("clones beside workspaceRoot when project root itself is a git repository", () => {
    expect(
      defaultProjectFolderCloneDestination({
        workspaceRoot: "/home/ubuntu/codexhost-workbench",
        workspaceRootIsGit: true,
        repositoryOrRemoteUrl: "git@gitlab.xianghuanji.com:group/demo-web.git",
      }),
    ).toBe("/home/ubuntu/demo-web");
  });

  it("matches T3 auto-discovery depth (1-2 non-hidden levels inside workspaceRoot)", () => {
    const root = "/home/ubuntu/projects/team-demo";
    expect(isAutoDiscoveredProjectSubrepo(`${root}/demo-api`, root)).toBe(true);
    expect(isAutoDiscoveredProjectSubrepo(`${root}/packages/demo-web`, root)).toBe(true);
    expect(isAutoDiscoveredProjectSubrepo(`${root}/a/b/c`, root)).toBe(false);
    expect(isAutoDiscoveredProjectSubrepo(`${root}/.hidden/repo`, root)).toBe(false);
    expect(isAutoDiscoveredProjectSubrepo(`${root}/node_modules/pkg`, root)).toBe(false);
    expect(isAutoDiscoveredProjectSubrepo("/home/ubuntu/other-repo", root)).toBe(false);
    expect(isPathInsideWorkspaceRoot(`${root}/a/b/c`, root)).toBe(true);
    expect(isPathInsideWorkspaceRoot("/home/ubuntu/other-repo", root)).toBe(false);
  });

  it("detects and normalizes intranet GitLab URLs for Mac SSH cloning", () => {
    expect(
      matchIntranetGitLabSshUrl(
        "https://gitlab.xianghuanji.com/team/sub/demo-api",
        "gitlab.xianghuanji.com",
      ),
    ).toBe("git@gitlab.xianghuanji.com:team/sub/demo-api.git");
    expect(
      matchIntranetGitLabSshUrl(
        "git@gitlab.xianghuanji.com:team/demo-web.git",
        "gitlab.xianghuanji.com",
      ),
    ).toBe("git@gitlab.xianghuanji.com:team/demo-web.git");
    expect(
      matchIntranetGitLabSshUrl("https://github.com/acme/demo-api.git", "gitlab.xianghuanji.com"),
    ).toBeNull();
  });

  it("verifies cloned folder against live server list and falls back to explicit tracking when not auto-discovered", async () => {
    expect(
      serverFoldersContainPath(
        [{ path: "/home/ubuntu/workspace/sub-repo/" }],
        "/home/ubuntu/workspace/sub-repo",
      ),
    ).toBe(true);

    // 1. Server confirms auto-discovery -> does NOT call trackFolder
    const trackNotCalled = vi.fn(async () => true);
    const confirmed = await finalizeClonedProjectFolder({
      cloned: {
        path: "/home/ubuntu/workspace/sub-repo",
        name: "sub-repo",
        autoDiscovered: true,
      },
      canReadFiles: true,
      refreshServerFolders: async () => ({
        ok: true,
        folders: [
          { path: "/home/ubuntu/workspace/other" },
          { path: "/home/ubuntu/workspace/sub-repo/" },
        ],
      }),
      trackFolder: trackNotCalled,
    });
    expect(confirmed).toEqual({ status: "auto-discovered", folderCount: 2 });
    expect(trackNotCalled).not.toHaveBeenCalled();

    // 2. Heuristic guessed autoDiscovered=true, but t3.json ignored it / nested under git repo -> server omits it -> falls back to trackFolder
    const trackFallback = vi.fn(async () => true);
    const tracked = await finalizeClonedProjectFolder({
      cloned: {
        path: "/home/ubuntu/workspace/ignored-dir/nested-repo",
        name: "nested-repo",
        autoDiscovered: true,
      },
      canReadFiles: true,
      refreshServerFolders: async () => ({
        ok: true,
        folders: [{ path: "/home/ubuntu/workspace/existing-repo" }],
      }),
      trackFolder: trackFallback,
    });
    expect(tracked).toEqual({ status: "tracked" });
    expect(trackFallback).toHaveBeenCalledExactlyOnceWith({
      path: "/home/ubuntu/workspace/ignored-dir/nested-repo",
      name: "nested-repo",
    });

    // 3. Explicit tracking fails -> returns failed so caller keeps dialog open
    const trackFailed = vi.fn(async () => false);
    const failed = await finalizeClonedProjectFolder({
      cloned: {
        path: "/home/ubuntu/workspace/ignored-dir/nested-repo",
        name: "nested-repo",
        autoDiscovered: true,
      },
      canReadFiles: true,
      refreshServerFolders: async () => ({ ok: false }),
      trackFolder: trackFailed,
    });
    expect(failed).toEqual({ status: "failed" });
    expect(trackFailed).toHaveBeenCalledOnce();
  });

  it("validates new GitHub repository names strictly", () => {
    expect(validateNewGitHubRepoName("my-new-project")).toBeNull();
    expect(validateNewGitHubRepoName("  app_v2.0-beta  ")).toBeNull();
    expect(validateNewGitHubRepoName("a".repeat(100))).toBeNull();

    expect(validateNewGitHubRepoName("")).toBe("请输入仓库名称");
    expect(validateNewGitHubRepoName("   ")).toBe("请输入仓库名称");
    expect(validateNewGitHubRepoName("a".repeat(101))).toMatch(/100/u);
    expect(validateNewGitHubRepoName(".")).toMatch(/\. 或 \.\./u);
    expect(validateNewGitHubRepoName("..")).toMatch(/\. 或 \.\./u);
    expect(validateNewGitHubRepoName("demo.git")).toMatch(/\.git/u);
    expect(validateNewGitHubRepoName("demo.GIT")).toMatch(/\.git/u);
    expect(validateNewGitHubRepoName("owner/repo")).not.toBeNull();
    expect(validateNewGitHubRepoName("bad\\repo")).not.toBeNull();
    expect(validateNewGitHubRepoName("my repo")).not.toBeNull();
  });
});
