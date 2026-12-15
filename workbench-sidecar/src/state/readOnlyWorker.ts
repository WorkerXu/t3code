import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SidecarError } from "../errors.ts";
import {
  ProjectWorkspacesReader,
  type ProjectWorkspacesReaderLike,
  type ProjectWorkspacesSnapshot,
  type ThreadWorkspaceRootsSnapshot,
  type ThreadWorktreeSnapshot,
} from "./ProjectWorkspacesReader.ts";
import {
  ThreadLaunchRelations,
  type ThreadLaunchRelationReader,
  type ThreadLaunchRelationsResult,
} from "./ThreadLaunchRelations.ts";
import {
  ThreadProgressReader,
  type ThreadProgressReaderLike,
  type ThreadProgressSnapshot,
} from "./ThreadProgressReader.ts";

type LaunchRequest = Parameters<ThreadLaunchRelationReader["listForThread"]>[0] & {
  id: number;
  kind?: "thread_launches";
};
type ProgressRequest = {
  id: number;
  kind: "thread_progress";
  threadId: string;
  runId?: string | null;
};
type ProjectWorkspacesRequest = {
  id: number;
  kind: "project_workspaces";
  projectId: string;
};
type ThreadWorktreeRequest = {
  id: number;
  kind: "thread_worktree";
  projectId: string;
  threadId: string;
};
type ThreadWorkspaceRootsRequest = {
  id: number;
  kind: "thread_workspace_roots";
  threadId: string;
};
type Request =
  | LaunchRequest
  | ProgressRequest
  | ProjectWorkspacesRequest
  | ThreadWorktreeRequest
  | ThreadWorkspaceRootsRequest;
type Reply =
  | {
      id: number;
      result:
        | ThreadLaunchRelationsResult
        | ThreadProgressSnapshot
        | ProjectWorkspacesSnapshot
        | ThreadWorktreeSnapshot
        | ThreadWorkspaceRootsSnapshot;
    }
  | { id: number; error: string };

function unavailable(code = "state_unavailable") {
  return new SidecarError(code, "The local thread relationship index is unavailable.", 503);
}

export function serveReadOnlyWorker(databasePath: string) {
  const relationsReader = new ThreadLaunchRelations({ databasePath });
  const progressReader = new ThreadProgressReader(databasePath);
  const projectWorkspacesReader = new ProjectWorkspacesReader(databasePath);
  process.on("message", async (request: Request) => {
    let reply: Reply;
    try {
      if (request.kind === "thread_progress") {
        reply = {
          id: request.id,
          result: await progressReader.readThreadProgress({
            threadId: request.threadId,
            runId: request.runId ?? null,
          }),
        };
      } else if (request.kind === "project_workspaces") {
        reply = {
          id: request.id,
          result: await projectWorkspacesReader.readProjectWorkspaces({
            projectId: request.projectId,
          }),
        };
      } else if (request.kind === "thread_worktree") {
        reply = {
          id: request.id,
          result: await projectWorkspacesReader.readThreadWorktree({
            projectId: request.projectId,
            threadId: request.threadId,
          }),
        };
      } else if (request.kind === "thread_workspace_roots") {
        reply = {
          id: request.id,
          result: await projectWorkspacesReader.readThreadWorkspaceByThreadId({
            threadId: request.threadId,
          }),
        };
      } else {
        reply = {
          id: request.id,
          result: await relationsReader.listForThread({
            threadId: request.threadId,
            localEnvironmentId: request.localEnvironmentId,
            ...(request.threadEnvironmentId !== undefined
              ? { threadEnvironmentId: request.threadEnvironmentId }
              : {}),
          }),
        };
      }
    } catch (error) {
      reply = {
        id: request.id,
        error: error instanceof SidecarError ? error.code : "state_unavailable",
      };
    }
    if (process.connected) process.send?.(reply, () => {});
  });
  return new Promise<void>((resolve) =>
    process.once("disconnect", () => {
      relationsReader.close();
      resolve();
    }),
  );
}

export class ReadOnlyRelationWorker
  implements ThreadLaunchRelationReader, ThreadProgressReaderLike, ProjectWorkspacesReaderLike
{
  readonly #databasePath: string;
  readonly #pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  #child: ChildProcess | null = null;
  #nextId = 0;
  #closed = false;

  constructor(databasePath: string) {
    this.#databasePath = databasePath;
  }

  async listForThread(
    input: Parameters<ThreadLaunchRelationReader["listForThread"]>[0],
  ): Promise<ThreadLaunchRelationsResult> {
    return (await this.#call({ ...input, kind: "thread_launches" })) as ThreadLaunchRelationsResult;
  }

  async readThreadProgress(input: {
    readonly threadId: string;
    readonly runId?: string | null;
  }): Promise<ThreadProgressSnapshot> {
    return (await this.#call({
      kind: "thread_progress",
      threadId: input.threadId,
      runId: input.runId ?? null,
    })) as ThreadProgressSnapshot;
  }

  async readProjectWorkspaces(input: {
    readonly projectId: string;
  }): Promise<ProjectWorkspacesSnapshot> {
    return (await this.#call({
      kind: "project_workspaces",
      projectId: input.projectId,
    })) as ProjectWorkspacesSnapshot;
  }

  async readThreadWorktree(input: {
    readonly projectId: string;
    readonly threadId: string;
  }): Promise<ThreadWorktreeSnapshot> {
    return (await this.#call({
      kind: "thread_worktree",
      projectId: input.projectId,
      threadId: input.threadId,
    })) as ThreadWorktreeSnapshot;
  }

  async readThreadWorkspaceByThreadId(input: {
    readonly threadId: string;
  }): Promise<ThreadWorkspaceRootsSnapshot> {
    return (await this.#call({
      kind: "thread_workspace_roots",
      threadId: input.threadId,
    })) as ThreadWorkspaceRootsSnapshot;
  }

  #call(
    payload:
      | Omit<LaunchRequest, "id">
      | Omit<ProgressRequest, "id">
      | Omit<ProjectWorkspacesRequest, "id">
      | Omit<ThreadWorktreeRequest, "id">
      | Omit<ThreadWorkspaceRootsRequest, "id">,
  ): Promise<unknown> {
    if (this.#closed) return Promise.reject(unavailable());
    const child = this.#child ?? this.#start();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      child.send({ ...payload, id }, (error) => {
        if (error && this.#pending.delete(id)) reject(unavailable());
      });
    });
  }

  #start() {
    const entry = import.meta.url.endsWith(".ts")
      ? new URL("../index.ts", import.meta.url)
      : new URL(import.meta.url);
    const child = spawn(
      "bwrap",
      [
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--",
        process.execPath,
        fileURLToPath(entry),
        "--read-thread-launches",
        this.#databasePath,
      ],
      {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { PATH: process.env.PATH },
      },
    );
    this.#child = child;
    const stopped = () => {
      if (this.#child !== child) return;
      this.#child = null;
      for (const pending of this.#pending.values()) pending.reject(unavailable());
      this.#pending.clear();
    };
    child.once("error", stopped);
    child.once("disconnect", stopped);
    child.once("exit", stopped);
    child.on("message", (reply: Reply) => {
      const pending = this.#pending.get(reply.id);
      if (!pending) return;
      this.#pending.delete(reply.id);
      if ("error" in reply) pending.reject(unavailable(reply.error));
      else pending.resolve(reply.result);
    });
    return child;
  }

  async close() {
    this.#closed = true;
    const child = this.#child;
    if (child?.connected) {
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.once("error", () => resolve());
      });
      child.disconnect();
      await exited;
    }
  }
}
