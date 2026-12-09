import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef, ServerProvider } from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpRightIcon, CornerLeftUpIcon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../../components/chat/ThreadRelationshipIcon";
import { toastManager } from "../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { orchestrationEnvironment, threadTitlesRead } from "../../state/orchestration";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { ThreadLaunchRow } from "./launchRelations";

/**
 * A thread launched via `t3_thread_launch` on another environment (either a
 * remote child launched from the local host or the local parent of a remote
 * thread). Resolves its live shell, title, provider icon, and navigation target
 * against its own environment.
 */
export function RemoteLaunchRow(props: {
  readonly row: ThreadLaunchRow;
  readonly currentRef: ScopedThreadRef;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly anyInstanceBadge: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const { row } = props;
  const targetRef = scopeThreadRef(row.environmentId, row.threadId);
  const targetShell = useQuietThreadShell(targetRef);
  const environment = useEnvironment(row.environmentId);
  const connected = environment?.connection.phase === "connected";
  const linkedEnvironments = useLinkedEnvironments(
    environment !== null ? null : props.currentRef.environmentId,
    row.environmentId,
  );
  const label =
    environment?.label ?? linkedEnvironments.get(row.environmentId) ?? row.environmentId;
  const titles = useEnvironmentQuery(
    connected && targetShell === null
      ? orchestrationEnvironment.threadTitles({
          environmentId: targetRef.environmentId,
          input: { threadIds: [targetRef.threadId] },
        })
      : null,
  );
  const title = targetShell?.title ?? titles.data?.[targetRef.threadId] ?? row.title;
  const status =
    targetShell?.source?.activityRunStatus ??
    targetShell?.source?.status ??
    targetShell?.runtime?.status ??
    row.status;
  const failed = status === "failed" || status === "error";
  const provider = props.providers?.find(
    (entry) => entry.instanceId === targetShell?.providerInstanceId,
  );
  const RelationshipIcon = row.direction === "parent" ? CornerLeftUpIcon : ArrowUpRightIcon;

  const opener = useLinkedThreadOpener(
    props.currentRef,
    row.direction === "child"
      ? { environmentId: row.environmentId, threadId: row.threadId, label }
      : undefined,
    title,
  );
  const trigger = useSideThreadTrigger();
  const readParent = useAtomCommand(threadTitlesRead);
  const [opening, setOpening] = useState(false);

  const openParent = async () => {
    if (targetShell !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(targetRef),
      });
      return;
    }
    if (opening) return;
    setOpening(true);
    const location = router.latestLocation;
    const result = await readParent({
      environmentId: row.environmentId,
      input: { threadIds: [row.threadId] },
    });
    setOpening(false);
    if (router.latestLocation !== location) return;
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not open the parent thread` });
      return;
    }
    if (result.value[row.threadId] === undefined) {
      toastManager.add({ type: "info", title: gt`The parent thread was deleted` });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetRef),
    });
  };

  const controlProps =
    row.direction === "child"
      ? opener
        ? trigger(opener.open, { panel: opener.mode === "linked" })
        : {}
      : {
          "aria-disabled": environment === null || undefined,
          onClick: () => {
            if (environment === null) return;
            void openParent();
          },
        };

  const hint =
    row.direction === "child"
      ? opener?.mode === "linked"
        ? gt`Read the thread on ${{ label }}`
        : gt`Open on ${{ label }}`
      : environment === null
        ? label
          ? gt`Delegated from ${{ label }}. Connect to it to open the parent thread.`
          : gt`Delegated from a linked environment. Connect to it to open the parent thread.`
        : gt`Open parent agent on ${{ label: environment.label }}`;

  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={<ThreadDetailsControl size="sm" variant="ghost" part="row" {...controlProps} />}
        >
          <ThreadRelationshipIcon
            driver={provider?.driver}
            provider={provider}
            anyInstanceBadge={props.anyInstanceBadge}
            fallbackIcon={RelationshipIcon}
            status={status}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-left text-sm font-medium leading-4 text-foreground/85">
              {title}
            </span>
          </span>
          <span
            className={`flex max-w-1/2 shrink-0 gap-1 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"}`}
          >
            <span className="truncate">
              <T>
                on <Var>{label}</Var>
              </T>
            </span>
            {status !== null ? (
              <span className="shrink-0 tabular-nums">
                · {threadRelationshipStatusLabel(status, m)}
              </span>
            ) : null}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="left">
          <span className="block font-medium">{title}</span>
          <span className="block text-muted-foreground">{hint}</span>
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}
