/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom multi-source add project folder dialog */
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  getCloneDestinationPath,
  getCloneDirectoryName,
  getDefaultCloneUrl,
  githubIncompleteOwnerRepositoryMessage,
  normalizePastedCloneUrl,
} from "@t3tools/client-runtime/operations/projects";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  SourceControlProviderKind,
  type EnvironmentId,
  type ProjectTrackedFolder,
  type SourceControlRepositoryInfo,
} from "@t3tools/contracts";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  BookMarkedIcon,
  CheckIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GlobeIcon,
  Link2Icon,
  LockIcon,
  SearchIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { resolveTrackedFolderInput } from "../../components/settings/trackedFolders.logic";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { m } from "../../i18n/messages";
import {
  defaultProjectFolderCloneDestination,
  isAutoDiscoveredProjectSubrepo,
  isPathInsideWorkspaceRoot,
  matchIntranetGitLabSshUrl,
  validateNewGitHubRepoName,
} from "./addProjectFolder.logic";
import {
  cloneGitLabRepository,
  createGitHubRepository,
  fetchGitLabConfigStatus,
  isGitLabCloneCancelledError,
  type CreateGitHubRepositoryInput,
  type CreateGitHubRepositoryResultData,
  type GitLabCloneProgressData,
  type RepositoryEntryData,
  type RepositorySourceFilter,
  type RepositoryVisibility,
} from "./api";
import { CloneProgressBar, INITIAL_GITLAB_CLONE_PROGRESS } from "./CloneProgressBar";
import { getDistinctRepoDisplayName } from "./fuzzy";
import { GitLabConfigPanel } from "./GitLabConfigPanel";
import { MacFilePicker } from "../mac-picker/MacFilePicker";
import { MacFilePickerDialog } from "../mac-picker/MacFilePickerDialog";
import { MyRepositoriesToolbar } from "./MyRepositoriesToolbar";
import { useMyRepositoriesSearch } from "./useMyRepositoriesSearch";
import { WorkbenchApiError } from "../workbench/api";

type FolderSourceTab = "local" | "git-url" | "github" | "my-repositories" | "create-github";

const BROWSE_SUGGESTION_LIMIT = 100;

const VISIBILITY_LABELS: Record<RepositoryVisibility, string> = {
  private: "私有",
  internal: "内部",
  public: "公开",
};

const GITHUB_PROVIDER = SourceControlProviderKind.make("github");

export interface ClonedProjectFolderResult {
  readonly path: string;
  readonly name: string;
  readonly autoDiscovered: boolean;
}

export interface AddProjectFolderDialogProps {
  readonly environmentId: EnvironmentId;
  readonly isLocalEnvironment: boolean;
  readonly workspaceRoot: string;
  readonly workspaceRootIsGit: boolean;
  readonly platform: string;
  readonly canBrowse: boolean;
  readonly busy: boolean;
  readonly onAddLocal: (folder: ProjectTrackedFolder) => void;
  readonly onCloned: (result: ClonedProjectFolderResult) => Promise<void> | void;
  readonly onClose: () => void;
}

const ROW_CLASS_NAME =
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

export function AddProjectFolderDialog(props: AddProjectFolderDialogProps) {
  const localInputId = useId();
  const gitUrlInputId = useId();
  const githubInputId = useId();
  const myRepoSearchId = useId();
  const createRepoNameInputId = useId();
  const createRepoDescInputId = useId();
  const createRepoNameErrorId = useId();
  const createRepoDescErrorId = useId();
  const destinationInputId = useId();

  const [activeTab, setActiveTab] = useState<FolderSourceTab>("local");
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [isCloning, setIsCloning] = useState(false);
  const [isCreatingRepo, setIsCreatingRepo] = useState(false);
  const [cloneProgress, setCloneProgress] = useState<GitLabCloneProgressData | null>(null);
  const [isCancellingClone, setIsCancellingClone] = useState(false);
  const cloneAbortRef = useRef<AbortController | null>(null);

  // Local folder tab state
  const [localQuery, setLocalQuery] = useState(
    () =>
      getBrowseParentPath(props.workspaceRoot) ?? ensureBrowseDirectoryPath(props.workspaceRoot),
  );

  // Git URL tab state
  const [gitUrlInput, setGitUrlInput] = useState("");
  const [gitlabHost, setGitlabHost] = useState<string | null>(null);

  // GitHub repo tab state
  const [githubInput, setGithubInput] = useState("");
  const [githubRepo, setGithubRepo] = useState<SourceControlRepositoryInfo | null>(null);
  const [githubProtocol, setGithubProtocol] = useState<"https" | "ssh">("https");
  const [isLookingUpGitHub, setIsLookingUpGitHub] = useState(false);
  const lookupGenRef = useRef(0);

  // My Repositories tab state
  const [myRepoQuery, setMyRepoQuery] = useState("");
  const [myRepoSourceFilter, setMyRepoSourceFilter] = useState<RepositorySourceFilter>("all");
  const [myRepoRefreshNonce, setMyRepoRefreshNonce] = useState(0);
  const [selectedMyRepo, setSelectedMyRepo] = useState<RepositoryEntryData | null>(null);
  const [showingGitLabConfig, setShowingGitLabConfig] = useState(false);

  // Create GitHub repository tab state
  const [createRepoName, setCreateRepoName] = useState("");
  const [createRepoVisibility, setCreateRepoVisibility] =
    useState<CreateGitHubRepositoryInput["visibility"]>("private");
  const [createRepoDescription, setCreateRepoDescription] = useState("");
  const [createRepoAddReadme, setCreateRepoAddReadme] = useState(true);

  // Shared clone destination
  const [destinationPath, setDestinationPath] = useState("");
  const [destinationEdited, setDestinationEdited] = useState(false);
  const [cloneDestPickerOpen, setCloneDestPickerOpen] = useState(false);

  const effectiveTab: FolderSourceTab =
    !props.isLocalEnvironment && (activeTab === "my-repositories" || activeTab === "create-github")
      ? "local"
      : activeTab;

  const canWriteSourceControl = useEnvironmentScope(
    props.environmentId,
    AuthSourceControlWriteScope,
  );
  const lookupRepository = useAtomQueryRunner(sourceControlEnvironment.repository, {
    reportFailure: false,
    refresh: true,
  });
  const cloneRepository = useAtomCommand(sourceControlEnvironment.cloneRepository, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight Mac SSH clone when the dialog unmounts
  useEffect(
    () => () => {
      cloneAbortRef.current?.abort();
      cloneAbortRef.current = null;
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads configured intranet GitLab host once so Git URL tab can detect Mac SSH cloning
  useEffect(() => {
    if (!props.isLocalEnvironment) return;
    const controller = new AbortController();
    void fetchGitLabConfigStatus(props.environmentId, controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) {
          setGitlabHost(status.host || null);
        }
      })
      .catch(() => {
        // Non-fatal: GitLab detection is optional for Git URL tab.
      });
    return () => {
      controller.abort();
    };
  }, [props.environmentId, props.isLocalEnvironment]);

  // Local folder browse query (used for remote environments; local uses MacFilePicker)
  const browsePath = getFilesystemBrowsePath(localQuery, props.platform, props.canBrowse);
  const browseQuery = useEnvironmentQuery(
    effectiveTab === "local" &&
      !props.isLocalEnvironment &&
      browsePath.isBrowsing &&
      browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId: props.environmentId,
          input: { partialPath: browsePath.directoryPath, cwd: props.workspaceRoot },
        })
      : null,
  );
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    browseQuery.data?.entries ?? [],
    browsePath.filterQuery,
  );
  const localFolder = resolveTrackedFolderInput({
    query: localQuery,
    listedDirectoryPath: browseQuery.data?.parentPath ?? null,
    exactEntryPath: exactEntry?.fullPath ?? null,
    platform: props.platform,
  });
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;
  const hiddenCount = Math.max(0, visibleEntries.length - BROWSE_SUGGESTION_LIMIT);

  // My Repositories search
  const myReposSearch = useMyRepositoriesSearch({
    active: effectiveTab === "my-repositories" && props.isLocalEnvironment && !showingGitLabConfig,
    environmentId: props.isLocalEnvironment ? props.environmentId : null,
    query: myRepoQuery,
    sourceFilter: myRepoSourceFilter,
    refreshNonce: myRepoRefreshNonce,
  });

  // Create GitHub repository validation
  const trimmedCreateRepoName = createRepoName.trim();
  const createRepoNameValidation = validateNewGitHubRepoName(createRepoName);
  const createRepoNameError = trimmedCreateRepoName.length > 0 ? createRepoNameValidation : null;
  const isCreateRepoNameValid = createRepoNameValidation === null;
  const trimmedCreateRepoDesc = createRepoDescription.trim();
  const createRepoDescError =
    trimmedCreateRepoDesc.length > 350 ? "仓库简介不能超过 350 个字符" : null;

  // Resolve active clone target across the 3 remote tabs
  const normalizedGitUrl = gitUrlInput.trim() ? normalizePastedCloneUrl(gitUrlInput) : "";
  const matchedGitLabSshUrl =
    effectiveTab === "git-url" && props.isLocalEnvironment
      ? matchIntranetGitLabSshUrl(gitUrlInput, gitlabHost)
      : null;

  let activeCloneTarget: {
    readonly remoteUrl: string;
    readonly repoHint: string;
    readonly transport: "native" | "mac-ssh";
    readonly provider?: SourceControlProviderKind;
    readonly repository?: string;
    readonly protocol?: "https" | "ssh";
  } | null = null;

  if (effectiveTab === "git-url" && normalizedGitUrl.length > 0) {
    activeCloneTarget = matchedGitLabSshUrl
      ? {
          remoteUrl: matchedGitLabSshUrl,
          repoHint: matchedGitLabSshUrl,
          transport: "mac-ssh",
        }
      : {
          remoteUrl: normalizedGitUrl,
          repoHint: normalizedGitUrl,
          transport: "native",
        };
  } else if (effectiveTab === "github" && githubRepo !== null) {
    activeCloneTarget = {
      remoteUrl: githubProtocol === "ssh" ? githubRepo.sshUrl : githubRepo.url,
      repoHint: githubRepo.nameWithOwner,
      transport: "native",
      provider: GITHUB_PROVIDER,
      repository: githubRepo.nameWithOwner,
      protocol: githubProtocol,
    };
  } else if (effectiveTab === "my-repositories" && selectedMyRepo !== null) {
    activeCloneTarget =
      selectedMyRepo.cloneTransport === "mac-ssh"
        ? {
            remoteUrl: selectedMyRepo.sshUrl,
            repoHint: selectedMyRepo.fullName,
            transport: "mac-ssh",
          }
        : {
            remoteUrl: selectedMyRepo.cloneUrl,
            repoHint: selectedMyRepo.fullName,
            transport: "native",
          };
  }

  const computedDefaultDest =
    effectiveTab === "create-github"
      ? isCreateRepoNameValid
        ? defaultProjectFolderCloneDestination({
            workspaceRoot: props.workspaceRoot,
            workspaceRootIsGit: props.workspaceRootIsGit,
            repositoryOrRemoteUrl: trimmedCreateRepoName,
          })
        : ""
      : activeCloneTarget !== null
        ? defaultProjectFolderCloneDestination({
            workspaceRoot: props.workspaceRoot,
            workspaceRootIsGit: props.workspaceRootIsGit,
            repositoryOrRemoteUrl: activeCloneTarget.repoHint,
          })
        : "";

  const effectiveDestination = destinationEdited ? destinationPath : computedDefaultDest;
  const resolvedDestination = effectiveDestination.trim()
    ? resolveProjectPathForDispatch(
        effectiveDestination.trim(),
        props.workspaceRoot,
        props.platform,
      )
    : "";

  const destInsideWorkspace =
    resolvedDestination.length > 0 &&
    isPathInsideWorkspaceRoot(resolvedDestination, props.workspaceRoot);

  const switchTab = (next: FolderSourceTab) => {
    setActiveTab(next);
    setCloneError(null);
    setShowingGitLabConfig(false);
    setDestinationEdited(false);
    setDestinationPath("");
  };

  const handleLookupGitHub = async () => {
    const trimmed = githubInput.trim();
    if (trimmed.length === 0 || isLookingUpGitHub) return;
    setCloneError(null);

    const incompleteMsg = githubIncompleteOwnerRepositoryMessage(GITHUB_PROVIDER, trimmed, m);
    if (incompleteMsg) {
      setCloneError(incompleteMsg);
      return;
    }

    setIsLookingUpGitHub(true);
    const generation = ++lookupGenRef.current;
    const result = await lookupRepository({
      environmentId: props.environmentId,
      input: {
        provider: GITHUB_PROVIDER,
        repository: trimmed,
      },
    });
    if (generation !== lookupGenRef.current) return;
    setIsLookingUpGitHub(false);

    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setCloneError(errorDisplayMessage(squashAtomCommandFailure(result), m));
      }
      return;
    }

    const repo = result.value;
    setGithubRepo(repo);
    const defaultUrl = getDefaultCloneUrl(repo);
    setGithubProtocol(defaultUrl === repo.sshUrl ? "ssh" : "https");
    setDestinationEdited(false);
    setDestinationPath("");
  };

  const handleCancelClone = () => {
    if (!cloneAbortRef.current) return;
    setIsCancellingClone(true);
    cloneAbortRef.current.abort();
  };

  const handleCloneSubmit = async () => {
    if (activeCloneTarget === null || isCloning || props.busy) return;
    setCloneError(null);

    const rawDest = effectiveDestination.trim();
    if (rawDest.length === 0) {
      setCloneError("请填写克隆目标目录。");
      return;
    }
    if (isUnsupportedWindowsProjectPath(rawDest, props.platform)) {
      setCloneError("当前环境不支持 Windows 路径格式。");
      return;
    }
    if (isExplicitRelativeProjectPath(rawDest) && !props.workspaceRoot) {
      setCloneError("请输入绝对路径作为目标目录。");
      return;
    }
    const targetPath = resolveProjectPathForDispatch(rawDest, props.workspaceRoot, props.platform);
    if (targetPath.length === 0) {
      setCloneError("目标目录路径无效。");
      return;
    }
    if (activeCloneTarget.transport === "native" && !canWriteSourceControl) {
      setCloneError("当前会话缺少源代码写入权限，无法执行克隆。");
      return;
    }

    setIsCloning(true);
    let clonedPath: string | null = null;
    let failureMessage: string | null = null;

    if (activeCloneTarget.transport === "mac-ssh") {
      const controller = new AbortController();
      cloneAbortRef.current = controller;
      setIsCancellingClone(false);
      setCloneProgress(INITIAL_GITLAB_CLONE_PROGRESS);
      try {
        const cloned = await cloneGitLabRepository({
          environmentId: props.environmentId,
          sshUrl: activeCloneTarget.remoteUrl,
          destinationPath: targetPath,
          signal: controller.signal,
          onProgress: (job) => {
            setCloneProgress(job.progress);
          },
        });
        clonedPath = cloned.path;
      } catch (error) {
        if (!isGitLabCloneCancelledError(error)) {
          failureMessage = error instanceof Error ? error.message : "克隆 GitLab 仓库失败。";
        }
      }
      if (cloneAbortRef.current === controller) {
        cloneAbortRef.current = null;
      }
      setIsCancellingClone(false);
      setCloneProgress(null);
    } else {
      const result = await cloneRepository({
        environmentId: props.environmentId,
        input: {
          remoteUrl: activeCloneTarget.remoteUrl,
          destinationPath: targetPath,
          ...(activeCloneTarget.provider ? { provider: activeCloneTarget.provider } : {}),
          ...(activeCloneTarget.repository ? { repository: activeCloneTarget.repository } : {}),
          ...(activeCloneTarget.protocol ? { protocol: activeCloneTarget.protocol } : {}),
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          failureMessage = errorDisplayMessage(squashAtomCommandFailure(result), m);
        }
      } else {
        clonedPath = result.value.cwd;
      }
    }

    setIsCloning(false);
    if (failureMessage !== null) {
      setCloneError(failureMessage);
      return;
    }
    if (clonedPath === null) return;

    const autoDiscovered = isAutoDiscoveredProjectSubrepo(clonedPath, props.workspaceRoot);
    await props.onCloned({
      path: clonedPath,
      name: inferProjectTitleFromPath(clonedPath),
      autoDiscovered,
    });
  };

  const handleCreateGitHubSubmit = async () => {
    if (isCloning || isCreatingRepo || props.busy || !props.isLocalEnvironment) return;
    setCloneError(null);

    const nameError = validateNewGitHubRepoName(createRepoName);
    if (nameError !== null) {
      setCloneError(nameError);
      return;
    }
    if (trimmedCreateRepoDesc.length > 350) {
      setCloneError("仓库简介不能超过 350 个字符");
      return;
    }

    const rawDest = effectiveDestination.trim();
    if (rawDest.length === 0) {
      setCloneError("请填写本地保存路径。");
      return;
    }
    if (isUnsupportedWindowsProjectPath(rawDest, props.platform)) {
      setCloneError("当前环境不支持 Windows 路径格式。");
      return;
    }
    if (isExplicitRelativeProjectPath(rawDest) && !props.workspaceRoot) {
      setCloneError("请输入绝对路径作为目标目录。");
      return;
    }
    const targetPath = resolveProjectPathForDispatch(rawDest, props.workspaceRoot, props.platform);
    if (targetPath.length === 0) {
      setCloneError("目标目录路径无效。");
      return;
    }

    setIsCreatingRepo(true);
    let created: CreateGitHubRepositoryResultData | null = null;
    let failureMessage: string | null = null;

    try {
      const payload: CreateGitHubRepositoryInput = {
        environmentId: props.environmentId,
        name: trimmedCreateRepoName,
        visibility: createRepoVisibility,
        ...(trimmedCreateRepoDesc.length > 0 ? { description: trimmedCreateRepoDesc } : {}),
        addReadme: createRepoAddReadme,
        destinationPath: targetPath,
      };
      created = await createGitHubRepository(payload);
    } catch (error) {
      if (error instanceof WorkbenchApiError && error.code === "github_created_clone_failed") {
        setMyRepoRefreshNonce((n) => n + 1);
      }
      failureMessage = error instanceof Error ? error.message : "创建 GitHub 仓库失败。";
    }

    setIsCreatingRepo(false);
    if (failureMessage !== null) {
      setCloneError(failureMessage);
      return;
    }
    if (created === null) return;

    const autoDiscovered = isAutoDiscoveredProjectSubrepo(created.path, props.workspaceRoot);
    await props.onCloned({
      path: created.path,
      name: inferProjectTitleFromPath(created.path),
      autoDiscovered,
    });
  };

  const tabs: ReadonlyArray<{
    readonly value: FolderSourceTab;
    readonly label: string;
    readonly icon: typeof FolderIcon;
  }> = [
    { value: "local", label: "本地文件夹", icon: FolderIcon },
    { value: "git-url", label: "Git URL", icon: Link2Icon },
    { value: "github", label: "GitHub 仓库", icon: GitBranchIcon },
    ...(props.isLocalEnvironment
      ? [
          { value: "my-repositories" as const, label: "我的仓库", icon: BookMarkedIcon },
          { value: "create-github" as const, label: "新建仓库", icon: FolderPlusIcon },
        ]
      : []),
  ];

  const isMutating = isCloning || isCreatingRepo;
  const isBusy = props.busy || isMutating;
  const useMacLocalPicker = props.isLocalEnvironment && effectiveTab === "local";
  const showDestinationSection =
    effectiveTab === "create-github" ||
    (effectiveTab !== "local" && !showingGitLabConfig && activeCloneTarget !== null);
  const canSubmit =
    effectiveTab === "local"
      ? localFolder !== null && !isBusy
      : effectiveTab === "create-github"
        ? isCreateRepoNameValid &&
          createRepoDescError === null &&
          resolvedDestination.length > 0 &&
          !isBusy
        : activeCloneTarget !== null && resolvedDestination.length > 0 && !isBusy;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isMutating) props.onClose();
      }}
    >
      <DialogPopup className={useMacLocalPicker ? "sm:max-w-4xl" : "sm:max-w-xl"}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (effectiveTab === "local") {
              if (!props.isLocalEnvironment && localFolder && !isBusy) {
                props.onAddLocal(localFolder);
              }
              return;
            }
            if (effectiveTab === "create-github") {
              void handleCreateGitHubSubmit();
              return;
            }
            if (effectiveTab === "github" && githubRepo === null) {
              void handleLookupGitHub();
              return;
            }
            void handleCloneSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>添加文件夹</DialogTitle>

            <div
              className="mt-1 inline-flex w-full flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/50 p-1"
              role="tablist"
              aria-label="添加文件夹来源"
            >
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const selected = effectiveTab === tab.value;
                return (
                  <button
                    key={tab.value}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    disabled={isMutating}
                    onClick={() => switchTab(tab.value)}
                    className={
                      selected
                        ? "inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md bg-background px-2 text-xs font-medium text-foreground shadow-xs ring-1 ring-border/70 outline-none transition-colors focus-visible:ring-inset focus-visible:ring-ring"
                        : "inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                    }
                  >
                    <Icon className="size-3.5 shrink-0" />
                    <span className="truncate">{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {effectiveTab === "local" && !props.isLocalEnvironment ? (
              <div className="flex flex-col gap-2 pt-2">
                <Label htmlFor={localInputId}>文件夹路径</Label>
                <Input
                  id={localInputId}
                  font="mono"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="/path/to/repository"
                  value={localQuery}
                  onChange={(event) => setLocalQuery(event.currentTarget.value)}
                />
              </div>
            ) : null}

            {effectiveTab === "git-url" ? (
              <div className="flex flex-col gap-2 pt-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={gitUrlInputId}>远程 Git URL</Label>
                  {matchedGitLabSshUrl ? (
                    <Badge size="sm" variant="outline">
                      内网 GitLab · 经 Mac SSH
                    </Badge>
                  ) : null}
                </div>
                <Input
                  id={gitUrlInputId}
                  font="mono"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://github.com/owner/repo.git 或 git@host:group/repo.git"
                  value={gitUrlInput}
                  disabled={isMutating}
                  onChange={(event) => {
                    setGitUrlInput(event.currentTarget.value);
                    setCloneError(null);
                  }}
                />
              </div>
            ) : null}

            {effectiveTab === "github" ? (
              <div className="flex flex-col gap-2 pt-2">
                <Label htmlFor={githubInputId}>GitHub 仓库（owner/repo）</Label>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Input
                      id={githubInputId}
                      font="mono"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="owner/repository"
                      value={githubInput}
                      disabled={isMutating || isLookingUpGitHub}
                      onChange={(event) => {
                        setGithubInput(event.currentTarget.value);
                        setGithubRepo(null);
                        setCloneError(null);
                      }}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={githubInput.trim().length === 0 || isLookingUpGitHub || isMutating}
                    onClick={() => void handleLookupGitHub()}
                  >
                    {isLookingUpGitHub ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <SearchIcon className="size-3.5" />
                    )}
                    查找
                  </Button>
                </div>
              </div>
            ) : null}

            {effectiveTab === "my-repositories" && !showingGitLabConfig ? (
              <div className="flex flex-col gap-2 pt-2">
                <Label htmlFor={myRepoSearchId}>搜索 GitHub / GitLab 仓库</Label>
                <Input
                  id={myRepoSearchId}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="输入仓库名、组织或关键词..."
                  value={myRepoQuery}
                  disabled={isMutating}
                  onChange={(event) => setMyRepoQuery(event.currentTarget.value)}
                />
              </div>
            ) : null}
          </DialogHeader>

          {useMacLocalPicker ? (
            <div className="px-6 pb-5">
              <MacFilePicker
                embedded
                environmentId={props.environmentId}
                mode="directory"
                initialDir={getBrowseParentPath(props.workspaceRoot) ?? props.workspaceRoot}
                projectCwd={props.workspaceRoot}
                confirmLabel="添加文件夹"
                busy={isBusy}
                onSelect={(entry) => {
                  if (!isBusy) {
                    props.onAddLocal({
                      path: entry.path,
                      name: inferProjectTitleFromPath(entry.path),
                    });
                  }
                }}
                onCancel={props.onClose}
              />
            </div>
          ) : (
            <DialogPanel>
              {effectiveTab === "local" ? (
                <div className="-mx-2 flex min-h-40 flex-col">
                  {parentPath !== null ? (
                    <button
                      type="button"
                      className={ROW_CLASS_NAME}
                      onClick={() => setLocalQuery(parentPath)}
                    >
                      <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                      ..
                    </button>
                  ) : null}
                  {visibleEntries.slice(0, BROWSE_SUGGESTION_LIMIT).map((entry) => (
                    <button
                      key={entry.fullPath}
                      type="button"
                      className={ROW_CLASS_NAME}
                      onClick={() =>
                        setLocalQuery(appendBrowsePathSegment(browsePath.directoryPath, entry.name))
                      }
                    >
                      <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate">{entry.name}</span>
                    </button>
                  ))}
                  {browseQuery.error ? (
                    <p role="alert" className="px-2 py-1.5 text-sm text-muted-foreground">
                      {browseQuery.error}
                    </p>
                  ) : browseQuery.isPending && browseQuery.data === null ? (
                    <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
                      正在加载目录…
                    </p>
                  ) : hiddenCount > 0 ? (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">
                      还有 {String(hiddenCount)} 个目录，继续输入可缩小范围。
                    </p>
                  ) : !props.canBrowse ? (
                    <p className="px-2 py-1.5 text-sm text-muted-foreground">
                      当前连接无法浏览目录，请直接输入绝对路径。
                    </p>
                  ) : null}
                </div>
              ) : null}

              {effectiveTab === "github" && githubRepo !== null ? (
                <div className="mb-3 rounded-lg border border-border bg-muted/30 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">
                          {githubRepo.nameWithOwner}
                        </span>
                        <Badge size="sm" variant="outline">
                          GitHub
                        </Badge>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                        {githubProtocol === "ssh" ? githubRepo.sshUrl : githubRepo.url}
                      </p>
                    </div>
                    <div className="inline-flex items-center gap-1 rounded-md border border-border bg-background p-0.5">
                      {(["https", "ssh"] as const).map((proto) => (
                        <button
                          key={proto}
                          type="button"
                          disabled={isCloning}
                          onClick={() => setGithubProtocol(proto)}
                          className={
                            githubProtocol === proto
                              ? "rounded px-2 py-0.5 text-xs font-medium bg-primary/12 text-primary"
                              : "rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          {proto.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : null}

              {effectiveTab === "my-repositories" ? (
                showingGitLabConfig ? (
                  <GitLabConfigPanel
                    embedded
                    environmentId={props.environmentId}
                    onBack={() => setShowingGitLabConfig(false)}
                    onChanged={() => {
                      setMyRepoRefreshNonce((n) => n + 1);
                      void fetchGitLabConfigStatus(props.environmentId)
                        .then((status) => {
                          setGitlabHost(status.host || null);
                        })
                        .catch(() => undefined);
                    }}
                  />
                ) : (
                  <div className="mb-3 overflow-hidden rounded-lg border border-border">
                    <MyRepositoriesToolbar
                      sourceFilter={myRepoSourceFilter}
                      onSourceFilterChange={setMyRepoSourceFilter}
                      data={myReposSearch.data}
                      isLoading={myReposSearch.isLoading}
                      isRefreshing={myReposSearch.isRefreshing}
                      isSearchingRemote={myReposSearch.isSearchingRemote}
                      error={myReposSearch.error}
                      onRefresh={() => setMyRepoRefreshNonce((n) => n + 1)}
                      onOpenGitLabConfig={() => setShowingGitLabConfig(true)}
                    />
                    <div className="max-h-52 overflow-y-auto p-1.5">
                      {myReposSearch.isLoading && !myReposSearch.data ? (
                        <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                          <Spinner className="size-3.5" />
                          <span>加载仓库列表中…</span>
                        </div>
                      ) : (myReposSearch.data?.items.length ?? 0) === 0 ? (
                        myReposSearch.isSearchingRemote ? (
                          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                            <Spinner className="size-3.5" />
                            <span>远端搜索中…</span>
                          </div>
                        ) : (
                          <p className="py-8 text-center text-xs text-muted-foreground">
                            {myRepoQuery.trim().length > 0 ? "没有匹配的仓库" : "暂无可用仓库"}
                          </p>
                        )
                      ) : (
                        <div className="flex flex-col gap-0.5">
                          {myReposSearch.data!.items.slice(0, 80).map((repo) => {
                            const isSelected = selectedMyRepo?.id === repo.id;
                            const distinctDisplayName = getDistinctRepoDisplayName(repo);
                            return (
                              <button
                                key={repo.id}
                                type="button"
                                disabled={isCloning}
                                onClick={() => {
                                  setSelectedMyRepo(repo);
                                  setDestinationEdited(false);
                                  setDestinationPath("");
                                  setCloneError(null);
                                }}
                                className={
                                  isSelected
                                    ? "flex w-full cursor-pointer items-start justify-between gap-2 rounded-md bg-primary/10 px-2.5 py-2 text-start text-sm ring-1 ring-primary/35"
                                    : "flex w-full cursor-pointer items-start justify-between gap-2 rounded-md px-2.5 py-2 text-start text-sm hover:bg-muted/60"
                                }
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    {isSelected ? (
                                      <CheckIcon className="size-3.5 shrink-0 text-primary" />
                                    ) : null}
                                    <span className="truncate font-medium">{repo.fullName}</span>
                                    {distinctDisplayName ? (
                                      <span className="shrink-0 truncate text-xs text-muted-foreground">
                                        {distinctDisplayName}
                                      </span>
                                    ) : null}
                                  </div>
                                  {repo.description ? (
                                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                      {repo.description}
                                    </p>
                                  ) : null}
                                </div>
                                <div className="flex shrink-0 items-center gap-1 pt-0.5">
                                  <Badge size="sm" variant="outline">
                                    {repo.source === "github" ? "GitHub" : "GitLab"}
                                  </Badge>
                                  <Badge size="sm" variant="outline">
                                    {VISIBILITY_LABELS[repo.visibility]}
                                  </Badge>
                                  {repo.cloneTransport === "mac-ssh" ? (
                                    <Badge size="sm" variant="secondary">
                                      Mac SSH
                                    </Badge>
                                  ) : null}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )
              ) : null}

              {effectiveTab === "create-github" ? (
                <div className="mb-3 flex flex-col gap-3">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={createRepoNameInputId}>仓库名称</Label>
                    <Input
                      id={createRepoNameInputId}
                      font="mono"
                      autoFocus
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="my-new-project"
                      value={createRepoName}
                      disabled={isMutating}
                      aria-invalid={createRepoNameError !== null}
                      aria-describedby={
                        createRepoNameError !== null ? createRepoNameErrorId : undefined
                      }
                      onChange={(event) => {
                        setCreateRepoName(event.currentTarget.value);
                        setCloneError(null);
                      }}
                    />
                    {createRepoNameError ? (
                      <p
                        id={createRepoNameErrorId}
                        role="alert"
                        className="text-xs text-destructive"
                      >
                        {createRepoNameError}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <Label>可见性</Label>
                    <div role="group" aria-label="仓库可见性" className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isMutating}
                        aria-pressed={createRepoVisibility === "private"}
                        onClick={() => {
                          setCreateRepoVisibility("private");
                          setCloneError(null);
                        }}
                        className={
                          createRepoVisibility === "private"
                            ? "flex cursor-pointer items-start gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2 text-start outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                            : "flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-background px-3 py-2 text-start outline-none transition-colors hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                        }
                      >
                        <LockIcon className="mt-0.5 size-3.5 shrink-0 text-foreground" />
                        <span className="min-w-0">
                          <span className="block text-xs font-medium text-foreground">私有</span>
                          <span className="block text-xs text-muted-foreground">
                            仅自己和协作者可见
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={isMutating}
                        aria-pressed={createRepoVisibility === "public"}
                        onClick={() => {
                          setCreateRepoVisibility("public");
                          setCloneError(null);
                        }}
                        className={
                          createRepoVisibility === "public"
                            ? "flex cursor-pointer items-start gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2 text-start outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                            : "flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-background px-3 py-2 text-start outline-none transition-colors hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                        }
                      >
                        <GlobeIcon className="mt-0.5 size-3.5 shrink-0 text-foreground" />
                        <span className="min-w-0">
                          <span className="block text-xs font-medium text-foreground">公有</span>
                          <span className="block text-xs text-muted-foreground">所有人可见</span>
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={createRepoDescInputId}>仓库简介（可选）</Label>
                    <Input
                      id={createRepoDescInputId}
                      autoComplete="off"
                      placeholder="简要描述仓库用途（可选）"
                      value={createRepoDescription}
                      disabled={isMutating}
                      aria-invalid={createRepoDescError !== null}
                      aria-describedby={
                        createRepoDescError !== null ? createRepoDescErrorId : undefined
                      }
                      onChange={(event) => {
                        setCreateRepoDescription(event.currentTarget.value);
                        setCloneError(null);
                      }}
                    />
                    {createRepoDescError ? (
                      <p
                        id={createRepoDescErrorId}
                        role="alert"
                        className="text-xs text-destructive"
                      >
                        {createRepoDescError}
                      </p>
                    ) : null}
                  </div>

                  <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/80 bg-muted/20 px-3 py-2.5 has-disabled:cursor-not-allowed has-disabled:opacity-64">
                    <span className="mt-0.5 flex shrink-0">
                      <Checkbox
                        checked={createRepoAddReadme}
                        disabled={isMutating}
                        onCheckedChange={(checked) => setCreateRepoAddReadme(checked === true)}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium text-foreground">
                        初始化 README（推荐）
                      </span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        生成初始提交与默认分支，便于立即创建工作树
                      </span>
                    </span>
                  </label>
                </div>
              ) : null}

              {showDestinationSection ? (
                <div className="flex flex-col gap-2.5 rounded-lg border border-border/80 bg-muted/20 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={destinationInputId}>
                      {effectiveTab === "create-github" ? "本地保存路径" : "克隆目标目录"}
                    </Label>
                    {destinationEdited && computedDefaultDest.length > 0 ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isMutating}
                        onClick={() => {
                          setDestinationEdited(false);
                          setDestinationPath("");
                        }}
                      >
                        恢复默认路径
                      </Button>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        id={destinationInputId}
                        font="mono"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="/path/to/new-repo"
                        value={effectiveDestination}
                        disabled={isMutating}
                        onChange={(event) => {
                          setDestinationEdited(true);
                          setDestinationPath(event.currentTarget.value);
                          setCloneError(null);
                        }}
                      />
                    </div>
                    {props.isLocalEnvironment ? (
                      <SharedTooltipTrigger
                        label="选择目录"
                        render={
                          <Button
                            type="button"
                            variant="outline"
                            size="icon-sm"
                            disabled={isMutating}
                            aria-label="选择目录"
                            onClick={() => setCloneDestPickerOpen(true)}
                          />
                        }
                      >
                        <FolderOpenIcon />
                      </SharedTooltipTrigger>
                    ) : null}
                  </div>
                  {props.workspaceRootIsGit && destInsideWorkspace ? (
                    <p className="flex items-start gap-1.5 text-xs text-warning-foreground">
                      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                      <span>项目根目录已是 Git 仓库，建议选上级目录避免嵌套</span>
                    </p>
                  ) : null}
                </div>
              ) : null}

              {isCloning && cloneProgress !== null ? (
                <div className="mt-3 rounded-lg border border-border/80 bg-muted/20 px-3 py-2.5">
                  <CloneProgressBar
                    progress={cloneProgress}
                    cancelling={isCancellingClone}
                    onCancel={handleCancelClone}
                  />
                </div>
              ) : null}

              {cloneError ? (
                <div
                  role="alert"
                  className="mt-3 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{cloneError}</span>
                </div>
              ) : null}
            </DialogPanel>
          )}

          {!useMacLocalPicker ? (
            <DialogFooter>
              {showingGitLabConfig ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowingGitLabConfig(false)}
                >
                  返回仓库列表
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={
                      isCreatingRepo ||
                      (isCloning ? cloneProgress === null || isCancellingClone : false)
                    }
                    onClick={
                      isCloning && cloneProgress !== null ? handleCancelClone : props.onClose
                    }
                  >
                    {isCancellingClone ? "取消中…" : "取消"}
                  </Button>
                  <Button type="submit" disabled={!canSubmit}>
                    {isMutating ? <Spinner className="size-3.5" /> : null}
                    {effectiveTab === "local"
                      ? "添加文件夹"
                      : effectiveTab === "create-github"
                        ? isCreatingRepo
                          ? "创建中…"
                          : "创建并添加"
                        : isCloning
                          ? cloneProgress !== null && cloneProgress.overallPercent > 0
                            ? `正在克隆… ${String(cloneProgress.overallPercent)}%`
                            : "正在克隆…"
                          : "克隆并添加"}
                  </Button>
                </>
              )}
            </DialogFooter>
          ) : null}
        </form>
      </DialogPopup>
      {cloneDestPickerOpen && showDestinationSection ? (
        <MacFilePickerDialog
          environmentId={props.environmentId}
          mode="directory"
          title="选择目标目录"
          confirmLabel="选择"
          initialDir={
            getBrowseParentPath(effectiveDestination) ??
            getBrowseParentPath(props.workspaceRoot) ??
            props.workspaceRoot
          }
          projectCwd={props.workspaceRoot}
          onSelect={(entry) => {
            const dirHint =
              effectiveTab === "create-github"
                ? isCreateRepoNameValid
                  ? trimmedCreateRepoName
                  : ""
                : (activeCloneTarget?.repoHint ?? "");
            const dirName = dirHint ? getCloneDirectoryName(dirHint) : "";
            setDestinationEdited(true);
            setDestinationPath(dirName ? getCloneDestinationPath(entry.path, dirName) : entry.path);
            setCloneError(null);
            setCloneDestPickerOpen(false);
          }}
          onCancel={() => setCloneDestPickerOpen(false)}
        />
      ) : null}
    </Dialog>
  );
}
