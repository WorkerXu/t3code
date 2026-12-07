import { useAtomValue } from "@effect/atom-react";
import { suggestedTrackedFolders } from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  PROJECT_TRACKED_FOLDERS_MAX,
  type ProjectTrackedFolder,
  type WorkspaceFolderState,
} from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { useId, useState } from "react";

import { notifyProjectMemoryChanged } from "../../custom/hindsight-project/api";
import {
  AddProjectFolderDialog,
  type ClonedProjectFolderResult,
} from "../../custom/my-repositories/AddProjectFolderDialog";
import { finalizeClonedProjectFolder } from "../../custom/my-repositories/addProjectFolder.logic";
import {
  DeleteProjectFolderDialog,
  DeleteProjectFolderTriggerButton,
  type DeleteProjectFolderTarget,
} from "../../custom/my-repositories/DeleteProjectFolderDialog";
import {
  PROJECT_FOLDERS_DEFAULT_VISIBLE,
  ProjectFoldersOverflowToggle,
} from "../../custom/my-repositories/ProjectFoldersOverflowToggle";
import { checkProjectAccess, reportProjectFailure } from "../../hooks/useProjectGroupUpdate";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../../state/filesystem";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { getEnvironmentBrowsePlatform } from "../CommandPalette.logic";
import { trackedFolderDisplayPath } from "./trackedFolders.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const NO_TRACKED_FOLDERS: ReadonlyArray<ProjectTrackedFolder> = [];

const FOLDER_STATE_LABELS: Record<WorkspaceFolderState, string | Msg> = {
  git: msg("Git repository"),
  plain: msg({ context: "a plain folder that is not a Git repository" })`Folder`,
  missing: msg({ context: "folder state: not found on disk" })`Missing`,
};

/** Tracked folder paths belong to one checkout's machine, so each checkout has its own list. */
export function ProjectRepositoriesSettings({
  members,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const checkouts = members.filter((member) => !member.isScratch);
  const gt = useGT();
  if (checkouts.length === 0) return null;
  return (
    <SettingsSection id="project-repositories" title={gt`Repositories`}>
      {checkouts.map((member) => (
        <CheckoutRepositories key={member.physicalProjectKey} member={member} />
      ))}
    </SettingsSection>
  );
}

function CheckoutRepositories({ member }: { member: SidebarProjectGroupMember }) {
  const environmentId = member.environmentId;
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const isLocalEnvironment = localEnvironmentId !== null && environmentId === localEnvironmentId;
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const isConnected = environment?.connection.phase === "connected";
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const access = useFilesystemReadAccess(environmentId);
  const tracked = member.trackedFolders ?? NO_TRACKED_FOLDERS;
  // Read from disk: the project's own copy of the list can be a moment behind a clone.
  const listQuery = useEnvironmentQuery(
    access.canReadFiles
      ? filesystemEnvironment.listFolders({ environmentId, input: { projectId: member.id } })
      : null,
  );
  const waitList = useAtomQueryRunner(filesystemEnvironment.listFolders, {
    reportFailure: false,
    refresh: true,
  });
  const folders: ReadonlyArray<ProjectTrackedFolder & { state?: WorkspaceFolderState }> =
    listQuery.data?.folders ?? tracked;
  // Only a workspace file's folders are offered: the rest is found without asking.
  const scanQuery = useEnvironmentQuery(
    access.canReadFiles
      ? filesystemEnvironment.scanFolders({
          environmentId,
          input: { workspaceRoot: member.workspaceRoot },
        })
      : null,
  );
  const suggested = suggestedTrackedFolders(folders, scanQuery.data?.folders ?? []);
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const folderListId = useId();
  const [isSaving, setIsSaving] = useState(false);
  const [isAddingFolder, setIsAddingFolder] = useState(false);
  const [deletingFolder, setDeletingFolder] = useState<DeleteProjectFolderTarget | null>(null);
  const [expanded, setExpanded] = useState(false);
  const hasOverflow = folders.length > PROJECT_FOLDERS_DEFAULT_VISIBLE;
  const showAll = hasOverflow && expanded;
  const visibleFolders = showAll ? folders : folders.slice(0, PROJECT_FOLDERS_DEFAULT_VISIBLE);
  const hiddenCount = folders.length - visibleFolders.length;
  // A save builds on the listed folders, so it waits for the list that follows the last one.
  const disabled = !canEdit || !isConnected || isSaving || listQuery.isPending;
  const gt = useGT();
  const m = useMessages();

  // One folder in or out: the server applies it to its own list, which another client may have
  // changed since this one was read.
  const save = async (
    change: { readonly track: ProjectTrackedFolder } | { readonly untrack: string },
    failureTitle: string,
  ) => {
    if (checkProjectAccess([member], failureTitle)) return false;
    setIsSaving(true);
    const result = await updateProject({
      environmentId,
      input: {
        projectId: member.id,
        ...("track" in change
          ? { trackFolders: [{ path: change.track.path, name: change.track.name }] }
          : { untrackFolders: [change.untrack] }),
      },
    });
    setIsSaving(false);
    if (result._tag === "Failure") {
      reportProjectFailure(failureTitle, result);
      return false;
    }
    if ("track" in change && folders.length + 1 > PROJECT_FOLDERS_DEFAULT_VISIBLE) {
      setExpanded(true);
    } else if ("untrack" in change && folders.length - 1 <= PROJECT_FOLDERS_DEFAULT_VISIBLE) {
      setExpanded(false);
    }
    listQuery.refresh();
    notifyProjectMemoryChanged(member.workspaceRoot);
    return true;
  };

  const addFolder = async (folder: ProjectTrackedFolder) => {
    if (!(await save({ track: folder }, gt`Failed to add folder`))) return;
    // Wait for save's refresh so Add folder is enabled when the dialog returns focus.
    if (access.canReadFiles) await waitList({ environmentId, input: { projectId: member.id } });
    setIsAddingFolder(false);
  };

  const handleClonedFolder = async (cloned: ClonedProjectFolderResult) => {
    const outcome = await finalizeClonedProjectFolder({
      cloned,
      canReadFiles: access.canReadFiles,
      refreshServerFolders: async () => {
        listQuery.refresh();
        const refreshed = await waitList({ environmentId, input: { projectId: member.id } });
        return refreshed._tag === "Success"
          ? { ok: true, folders: refreshed.value.folders }
          : { ok: false };
      },
      trackFolder: (folder) => save({ track: folder }, gt`Failed to add folder`),
    });
    if (outcome.status === "failed") return;
    if (outcome.status === "auto-discovered") {
      if (outcome.folderCount > PROJECT_FOLDERS_DEFAULT_VISIBLE) {
        setExpanded(true);
      }
      notifyProjectMemoryChanged(member.workspaceRoot);
    } else if (access.canReadFiles) {
      await waitList({ environmentId, input: { projectId: member.id } });
    }
    setIsAddingFolder(false);
  };

  return (
    <>
      <SettingsRow
        title={
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate">{member.environmentLabel ?? gt`Environment`}</span>
            {folders.length > 0 ? (
              <span
                data-project-folders-count="true"
                className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground"
              >
                {folders.length}
              </span>
            ) : null}
          </span>
        }
        description={member.workspaceRoot}
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={disabled || folders.length >= PROJECT_TRACKED_FOLDERS_MAX}
            onClick={() => setIsAddingFolder(true)}
          >
            <PlusIcon className="size-3.5" />
            <T>Add folder</T>
          </Button>
        }
      />
      {folders.length === 0 ? (
        <p className="px-3 py-2 text-base text-muted-foreground sm:px-4 sm:text-sm">
          <T>
            Repositories inside this folder are part of the project as soon as they are there. Add a
            folder to bring in one from somewhere else.
          </T>
        </p>
      ) : (
        <>
          <div
            id={folderListId}
            data-project-folders-list="true"
            className="*:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none"
          >
            {visibleFolders.map((folder) => (
              <SettingsRow
                key={folder.path}
                className="py-2"
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate">{folder.name}</span>
                    {folder.state ? (
                      <Badge size="sm" variant={folder.state === "missing" ? "warning" : "outline"}>
                        {m(FOLDER_STATE_LABELS[folder.state])}
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  <code className="block max-w-full truncate font-mono">
                    {trackedFolderDisplayPath(folder.path, member.workspaceRoot)}
                  </code>
                }
                control={
                  // A repository inside the project folder is there for as long as it is on disk.
                  folder.discovered === true ? (
                    isLocalEnvironment && folder.state !== "missing" ? (
                      <DeleteProjectFolderTriggerButton
                        folderName={folder.name}
                        disabled={disabled}
                        onClick={() => setDeletingFolder({ path: folder.path, name: folder.name })}
                      />
                    ) : null
                  ) : (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={disabled}
                      aria-label={gt`Remove ${{ name: folder.name }} from the project`}
                      onClick={() =>
                        void save({ untrack: folder.path }, gt`Failed to remove folder`)
                      }
                    >
                      <T>Remove</T>
                    </Button>
                  )
                }
              />
            ))}
          </div>
          {hasOverflow ? (
            <ProjectFoldersOverflowToggle
              expanded={showAll}
              hiddenCount={hiddenCount}
              controlsId={folderListId}
              onToggle={() => setExpanded(!showAll)}
            />
          ) : null}
        </>
      )}
      {suggested.map((folder) => (
        <SettingsRow
          key={folder.path}
          className="py-2"
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate text-muted-foreground">{folder.name}</span>
              <Badge size="sm" variant="outline">
                <T>In workspace file</T>
              </Badge>
            </span>
          }
          description={
            <code className="block max-w-full truncate font-mono">
              {trackedFolderDisplayPath(folder.path, member.workspaceRoot)}
            </code>
          }
          control={
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              aria-label={gt`Add ${{ name: folder.name }} to the project`}
              onClick={() => void save({ track: folder }, gt`Failed to add folder`)}
            >
              <T>Add</T>
            </Button>
          }
        />
      ))}
      {listQuery.error ? (
        <p role="alert" className="px-3 py-2 text-xs text-warning-foreground sm:px-4">
          {listQuery.error}
        </p>
      ) : null}
      {isAddingFolder ? (
        <AddProjectFolderDialog
          environmentId={environmentId}
          isLocalEnvironment={isLocalEnvironment}
          workspaceRoot={member.workspaceRoot}
          workspaceRootIsGit={scanQuery.data?.isGitRepository ?? false}
          platform={getEnvironmentBrowsePlatform(
            environment?.serverConfig?.environment.platform.os,
          )}
          canBrowse={access.canReadFiles}
          busy={isSaving || listQuery.isPending}
          onAddLocal={(folder) => void addFolder(folder)}
          onCloned={handleClonedFolder}
          onClose={() => setIsAddingFolder(false)}
        />
      ) : null}
      {isLocalEnvironment ? (
        <DeleteProjectFolderDialog
          environmentId={environmentId}
          workspaceRoot={member.workspaceRoot}
          target={deletingFolder}
          onOpenChange={(open) => {
            if (!open) setDeletingFolder(null);
          }}
          onDeleted={() => {
            if (folders.length - 1 <= PROJECT_FOLDERS_DEFAULT_VISIBLE) {
              setExpanded(false);
            }
            listQuery.refresh();
            scanQuery.refresh();
            notifyProjectMemoryChanged(member.workspaceRoot);
          }}
        />
      ) : null}
    </>
  );
}
