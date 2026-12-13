import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render, stubGlobal } from "../../../test/render";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { ToastProvider } from "../../components/ui/toast";
import { SidebarProvider } from "../../components/ui/sidebar";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { RulebookCaptureButton } from "./RulebookCaptureButton";
import { RulebooksPage } from "./RulebooksPage";
import type { InboxItem } from "./rulebooksPhase2Api";

const local = EnvironmentId.make("local");
const threadRef = { environmentId: local, threadId: ThreadId.make("thread-1") };
const openDraft = vi.hoisted(() => vi.fn(async (_path: string, _prompt: string) => null));
vi.mock(import("../../hooks/useOpenLocalWorkspace"), () => ({
  useOpenLocalWorkspace: () => ({ ready: false, openLocalDraft: openDraft, open: vi.fn() }),
}));
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom ? (local as never) : actual.useAtomValue(atom as never),
  };
});
const overview = {
  repoDir: "/rules",
  groups: [],
  packs: [],
  availableRepos: [{ name: "t3code", id: "t3code", path: "/main/t3code" }],
  initialized: true,
  repoBindings: {},
  projectBindings: {},
};
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

it("hides capture for remote and linked threads without any Sidecar request", async () => {
  const fetch = vi.fn<typeof window.fetch>();
  using _stub = stubGlobal("fetch", fetch);
  await using remote = await render(
    <RulebookCaptureButton
      threadRef={{ ...threadRef, environmentId: EnvironmentId.make("remote") }}
      messageId="m"
      role="assistant"
      text="text"
    />,
  );
  expect(remote.container.querySelector("button")).toBeNull();
  await using linked = await render(
    <RulebookCaptureButton threadRef={threadRef} messageId="m" role="user" text="text" />,
    { router: "/linked/env/thread" },
  );
  expect(linked.container.querySelector("button")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("opens a portal, dismisses on Escape and saves an edited message with its source", async () => {
  let saved: unknown;
  using _stub = stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes("/overview?")) return json(overview);
    saved = JSON.parse(String(init?.body));
    return json({});
  });
  await using screen = await render(
    <ToastProvider>
      <SharedTooltipProvider>
        <RulebookCaptureButton
          threadRef={threadRef}
          messageId="m42"
          role="assistant"
          text="助手的原话"
        />
      </SharedTooltipProvider>
    </ToastProvider>,
  );
  const capture = screen.getByRole("button", { name: "沉淀为规范" });
  await capture.click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  expect(screen.container.querySelector('[role="dialog"]')).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await capture.click();
  await page.getByRole("textbox", { name: "引用正文", exact: true }).fill("编辑后的引用");
  await page.getByLabelText("规范要点 / 备注").fill("清晰的约定");
  await page.getByRole("button", { name: "t3code", exact: true }).click();
  await page.getByRole("button", { name: "收入规范收件箱" }).click();
  await vi.waitFor(() =>
    expect(saved).toMatchObject({
      quote: "编辑后的引用",
      note: "清晰的约定",
      sourceMessageId: "m42",
      sourceThreadId: "thread-1",
      sourceRole: "assistant",
      repoNames: ["t3code"],
      environmentId: "local",
    }),
  );
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("captures manual notes, filters their status, and hands off inbox evidence with a copy fallback", async () => {
  const items: InboxItem[] = [];
  let handoff: unknown;
  using _stub = stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url).split("?")[0];
    const data = init?.body ? JSON.parse(String(init.body)) : {};
    if (path?.endsWith("/overview")) return json(overview);
    if (path?.endsWith("/hindsight-banks"))
      return json({ available: false, reason: "记忆库离线", banks: [], suggestedBankId: null });
    if (path?.endsWith("/prepare-handoff")) {
      handoff = data;
      return json({
        repoDir: "/rules",
        prompt: "维护指定规范并审阅",
        handoffFilePath: "/rules/inbox/_handoffs/h.md",
      });
    }
    if (path?.endsWith("/inbox/item")) {
      items[0]!.status = data.status;
      return json(items[0]);
    }
    if (init?.method === "POST") {
      items.push({ ...data, id: "i1", status: "open", createdAt: "2026-12-13" });
      return json(items[0]);
    }
    return json({
      items,
      openCount: items.filter((i) => i.status === "open").length,
      processedCount: 0,
      archivedCount: 0,
    });
  });
  await using screen = await render(
    <ToastProvider>
      <SharedTooltipProvider>
        <SidebarProvider>
          <RulebooksPage />
        </SidebarProvider>
      </SharedTooltipProvider>
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: /沉淀与提炼/u }).click();
  await screen.getByRole("button", { name: "手动记一条" }).click();
  await screen.getByLabelText("引用正文").fill("手动补充的规则");
  await screen.getByRole("button", { name: "收入规范收件箱" }).click();
  await expect.element(screen.getByRole("button", { name: /沉淀与提炼 1/u })).toBeVisible();
  await screen.getByRole("checkbox", { name: "选择 手动补充的规则" }).click();
  await screen.getByLabelText("新规范包标题").fill("工程约定");
  await screen.getByLabelText("规范包 ID").fill("engineering-rules");
  await expect.element(screen.getByText(/记忆库离线/u)).toBeVisible();
  await screen.getByRole("button", { name: "生成交接单并新开维护对话" }).click();
  await vi.waitFor(() => expect(openDraft).toHaveBeenCalledWith("/rules", "维护指定规范并审阅"));
  expect(handoff).toMatchObject({
    environmentId: local,
    inboxIds: ["i1"],
    newPackId: "engineering-rules",
    evidence: null,
  });
  await expect.element(screen.getByRole("button", { name: "复制维护提示词" })).toBeVisible();
  await expect.element(screen.getByLabelText("维护提示词")).toHaveValue("维护指定规范并审阅");
  await screen.getByRole("button", { name: "标记已处理" }).click();
  await screen.getByRole("button", { name: "已处理", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "重新打开" })).toBeVisible();
});

it("keeps pending reflection distinct from empty results and drops evidence on bank change", async () => {
  const reflection = Promise.withResolvers<Response>();
  let request: unknown;
  using _stub = stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes("/overview?")) return json(overview);
    if (String(url).includes("/hindsight-banks?"))
      return json({
        available: true,
        banks: [
          { id: "other", name: "其他" },
          { id: "main", name: "工作区" },
        ],
        suggestedBankId: "main",
      });
    if (String(url).endsWith("/harvest-evidence")) {
      request = JSON.parse(String(init?.body));
      return reflection.promise;
    }
    return json({ items: [], openCount: 0, processedCount: 0, archivedCount: 0 });
  });
  await using screen = await render(
    <ToastProvider>
      <SharedTooltipProvider>
        <SidebarProvider>
          <RulebooksPage />
        </SidebarProvider>
      </SharedTooltipProvider>
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: /沉淀与提炼/u }).click();
  await expect
    .element(screen.getByRole("combobox", { name: "记忆库", exact: true }))
    .toHaveValue("main");
  await screen.getByRole("button", { name: "t3code", exact: true }).click();
  await screen.getByRole("button", { name: "捞取 Hindsight 证据" }).click();
  await expect.element(screen.getByText("正在捞取证据…")).toBeVisible();
  expect(screen.container.textContent).not.toContain("此次反思未返回");
  expect(request).toMatchObject({ bankId: "main", repoNames: ["t3code"], budget: "mid" });
  reflection.resolve(
    json({
      bankId: "main",
      synthesis: "综合证据",
      memories: [
        {
          id: "f1",
          documentId: "doc1",
          text: "工程规范原文",
          occurredStart: "2026-12-10",
          resolvedRepos: ["t3code"],
          matchedTargetRepos: ["t3code"],
        },
      ],
    }),
  );
  await expect.element(screen.getByText("工程规范原文")).toBeVisible();
  await expect.element(screen.getByText("2026-12-10 · doc1")).toBeVisible();
  await screen.getByRole("combobox", { name: "记忆库", exact: true }).selectOptions("other");
  await expect.element(screen.getByText("工程规范原文")).not.toBeInTheDocument();
});
