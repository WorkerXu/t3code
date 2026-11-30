import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SidecarError } from "../errors.ts";
import {
  ThreadLaunchRelations,
  type ThreadLaunchRelationReader,
  type ThreadLaunchRelationsResult,
} from "./ThreadLaunchRelations.ts";

type Request = Parameters<ThreadLaunchRelationReader["listForThread"]>[0] & { id: number };
type Reply = { id: number } & ({ result: ThreadLaunchRelationsResult } | { error: string });

function unavailable(code = "state_unavailable") {
  return new SidecarError(code, "The local thread relationship index is unavailable.", 503);
}

export function serveReadOnlyWorker(databasePath: string) {
  const reader = new ThreadLaunchRelations({ databasePath });
  process.on("message", async (request: Request) => {
    let reply: Reply;
    try {
      reply = { id: request.id, result: await reader.listForThread(request) };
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
      reader.close();
      resolve();
    }),
  );
}

export class ReadOnlyRelationWorker implements ThreadLaunchRelationReader {
  readonly #databasePath: string;
  readonly #pending = new Map<
    number,
    { resolve: (result: ThreadLaunchRelationsResult) => void; reject: (error: Error) => void }
  >();
  #child: ChildProcess | null = null;
  #nextId = 0;
  #closed = false;

  constructor(databasePath: string) {
    this.#databasePath = databasePath;
  }

  async listForThread(input: Omit<Request, "id">): Promise<ThreadLaunchRelationsResult> {
    if (this.#closed) throw unavailable();
    const child = this.#child ?? this.#start();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      child.send({ ...input, id }, (error) => {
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
