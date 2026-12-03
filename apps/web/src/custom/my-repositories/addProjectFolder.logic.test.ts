import { describe, expect, it } from "vite-plus/test";

import {
  defaultProjectFolderCloneDestination,
  isAutoDiscoveredProjectSubrepo,
  isPathInsideWorkspaceRoot,
  matchIntranetGitLabSshUrl,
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
});
