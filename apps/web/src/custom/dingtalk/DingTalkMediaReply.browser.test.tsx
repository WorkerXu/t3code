import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { ToastProvider } from "../../components/ui/toast";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resetWorkbenchHealthCache } from "../skill-search/api";
import { DingTalkPage } from "./DingTalkPage";

let mockLocalEnvironmentId: string | null = "env-local";

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === localEnvironmentIdAtom
        ? (mockLocalEnvironmentId as never)
        : actual.useAtomValue(atom as never),
  };
});

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

function makePngFile(name: string, extraBytes = 0): File {
  const bytes = new Uint8Array(PNG_HEADER.length + extraBytes);
  bytes.set(PNG_HEADER, 0);
  return new File([bytes], name, { type: "image/png" });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface UploadCapture {
  readonly url: string;
  readonly kind: string;
  readonly conversationId: string;
  readonly contentType: string | null;
  readonly fileNameHeader: string | null;
  readonly uploadId: string;
}

interface SendCapture {
  readonly conversationId: string;
  readonly text: string;
  readonly imageUploadIds?: readonly string[];
  readonly fileUploadIds?: readonly string[];
}

function setupDingTalkMock(options?: {
  readonly onSend?: (
    payload: SendCapture,
    callIndex: number,
  ) => { readonly status?: number; readonly body: unknown };
}) {
  mockLocalEnvironmentId = "env-local";
  resetWorkbenchHealthCache();
  const uploads: UploadCapture[] = [];
  const sends: SendCapture[] = [];
  let uploadSeq = 0;

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/workbench/health")) {
      return jsonResponse({ ok: true, pid: 100, uptimeMs: 100, localEnvironmentId: "env-local" });
    }
    if (url.includes("/api/workbench/dingtalk/status")) {
      return jsonResponse({
        dws: {
          installed: true,
          managed: true,
          version: "v1.0.68",
          expectedVersion: "v1.0.68",
          executable: "/tmp/dws",
          installing: false,
          installError: null,
          downloadedBytes: 0,
          totalBytes: null,
        },
        auth: {
          installed: true,
          authenticated: true,
          userId: "u-1",
          userName: "测试用户",
          corpName: "测试企业",
          errorCode: null,
        },
        login: {
          state: "idle",
          userCode: null,
          verificationUri: null,
          expiresAt: null,
          errorCode: null,
        },
        events: { running: true, pid: 200, restarts: 0 },
      });
    }
    if (url.includes("/api/workbench/dingtalk/conversations")) {
      return jsonResponse({
        available: true,
        pending: false,
        errorCode: null,
        conversations: [
          {
            conversationId: "cid-1",
            title: "研发群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000010000,
            muted: false,
            preview: "张三：发一下截图",
          },
          {
            conversationId: "cid-2",
            title: "测试群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000005000,
            muted: false,
            preview: "李四：看看日志",
          },
        ],
      });
    }
    if (url.includes("/api/workbench/dingtalk/messages")) {
      const parsed = new URL(url, window.location.origin);
      const cid = parsed.searchParams.get("conversationId") ?? "cid-1";
      return jsonResponse({
        available: true,
        pending: false,
        errorCode: null,
        hasMore: false,
        nextCursor: null,
        conversation: {
          conversationId: cid,
          title: cid === "cid-1" ? "研发群" : "测试群",
          singleChat: false,
          unreadCount: 0,
          lastMessageAt: 1760000010000,
          muted: false,
        },
        messages: [
          {
            messageId: `m-${cid}`,
            conversationId: cid,
            senderName: cid === "cid-1" ? "张三" : "李四",
            senderId: cid === "cid-1" ? "dt-1" : "dt-2",
            createdAt: 1760000010000,
            text: cid === "cid-1" ? "发一下截图" : "看看日志",
            unsupported: false,
            mine: false,
          },
        ],
      });
    }
    if (url.includes("/api/workbench/dingtalk/upload")) {
      if (init?.method === "DELETE") {
        return jsonResponse({ ok: true, deleted: true });
      }
      const parsed = new URL(url, window.location.origin);
      const kind = parsed.searchParams.get("kind") ?? "";
      const conversationId = parsed.searchParams.get("conversationId") ?? "";
      const headers = new Headers(init?.headers);
      uploadSeq += 1;
      const uploadId = `up-${uploadSeq}`;
      const rawNameHeader = headers.get("x-workbench-filename");
      const decodedName = rawNameHeader ? decodeURIComponent(rawNameHeader) : `file-${uploadSeq}`;
      uploads.push({
        url,
        kind,
        conversationId,
        contentType: headers.get("content-type"),
        fileNameHeader: rawNameHeader,
        uploadId,
      });
      return jsonResponse({
        uploadId,
        kind,
        name: decodedName,
        mimeType: headers.get("x-workbench-mime") ?? "application/octet-stream",
        sizeBytes: init?.body instanceof Blob ? init.body.size : 16,
      });
    }
    if (url.includes("/api/workbench/dingtalk/send")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as SendCapture;
      const idx = sends.length;
      sends.push(payload);
      if (options?.onSend) {
        const res = options.onSend(payload, idx);
        return jsonResponse(res.body, res.status ?? 200);
      }
      return jsonResponse({
        ok: true,
        openTaskId: `task-${idx + 1}`,
        errorCode: null,
        textSent: payload.text.trim().length > 0,
        sentImageUploadIds: payload.imageUploadIds ?? [],
        sentFileUploadIds: payload.fileUploadIds ?? [],
        failedItems: [],
      });
    }
    if (
      url.includes("/api/workbench/dingtalk/mark-viewed") ||
      url.includes("/api/workbench/dingtalk/mark-read") ||
      url.includes("/api/workbench/dingtalk/prefetch")
    ) {
      return jsonResponse({ ok: true });
    }
    if (url.includes("/api/workbench/dingtalk/members")) {
      return jsonResponse({ available: true, errorCode: null, members: [] });
    }
    if (url.includes("/api/workbench/dingtalk/search")) {
      return jsonResponse({
        pending: false,
        available: true,
        errorCode: null,
        conversations: [
          {
            conversationId: "cid-1",
            title: "研发群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000010000,
            muted: false,
            preview: "张三：发一下截图",
          },
          {
            conversationId: "cid-2",
            title: "测试群",
            singleChat: false,
            unreadCount: 0,
            lastMessageAt: 1760000005000,
            muted: false,
            preview: "李四：看看日志",
          },
        ],
        messages: [],
      });
    }
    return jsonResponse({ error: { code: "not_found", message: url } }, 404);
  });

  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    uploads,
    sends,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
    },
  };
}

async function openConversation(title: string) {
  await vi.waitFor(() => expect(document.body.textContent).toContain(title));
  const convBtn = [...document.querySelectorAll("button")].find((btn) =>
    btn.textContent?.includes(title),
  );
  expect(convBtn).toBeDefined();
  await act(async () => {
    convBtn!.click();
  });
  await vi.waitFor(() =>
    expect(document.querySelector('textarea[aria-label="回复消息"]')).not.toBeNull(),
  );
}

function setInputFiles(input: HTMLInputElement, files: readonly File[]) {
  const dt = new DataTransfer();
  for (const file of files) dt.items.add(file);
  Object.defineProperty(input, "files", { value: dt.files, configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("DingTalkPage media & file reply", () => {
  it("pastes a screenshot into the reply textarea, previews it, and sends with empty text", async () => {
    using mock = setupDingTalkMock();
    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await openConversation("研发群");

    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="回复消息"]',
    )!;
    const sendButton = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "发送",
    ) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    const screenshot = makePngFile("screenshot.png");
    const dt = new DataTransfer();
    dt.items.add(screenshot);
    await act(async () => {
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      textarea.dispatchEvent(pasteEvent);
    });

    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="预览图片 screenshot.png"]')).not.toBeNull(),
    );
    expect(document.body.textContent).toContain("1/3");
    expect(sendButton.disabled).toBe(false);

    await act(async () => {
      sendButton.click();
    });

    await vi.waitFor(() => expect(mock.sends).toHaveLength(1));
    expect(mock.uploads).toHaveLength(1);
    expect(mock.uploads[0]).toMatchObject({
      kind: "image",
      conversationId: "cid-1",
      contentType: "application/octet-stream",
    });
    expect(mock.sends[0]).toMatchObject({
      conversationId: "cid-1",
      text: "",
      imageUploadIds: ["up-1"],
    });
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="预览图片 screenshot.png"]')).toBeNull(),
    );
  });

  it("drops a local file into the composer, shows file chip, uploads and sends it", async () => {
    using mock = setupDingTalkMock();
    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await openConversation("研发群");

    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="回复消息"]',
    )!;
    const composerZone = textarea.closest("div.relative") as HTMLDivElement;
    expect(composerZone).not.toBeNull();

    const pdfFile = new File([new Uint8Array(2048)], "需求文档.pdf", {
      type: "application/pdf",
    });
    const dt = new DataTransfer();
    dt.items.add(pdfFile);

    await act(async () => {
      composerZone.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("需求文档.pdf"));
    expect(document.body.textContent).toContain("2.0 KiB");

    const sendButton = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "发送",
    ) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);

    await act(async () => {
      sendButton.click();
    });

    await vi.waitFor(() => expect(mock.sends).toHaveLength(1));
    expect(mock.uploads).toHaveLength(1);
    expect(mock.uploads[0]).toMatchObject({
      kind: "file",
      conversationId: "cid-1",
      contentType: "application/octet-stream",
      fileNameHeader: encodeURIComponent("需求文档.pdf"),
    });
    expect(mock.sends[0]).toMatchObject({
      conversationId: "cid-1",
      text: "",
      fileUploadIds: ["up-1"],
    });
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("需求文档.pdf"));
  });

  it("caps images at 3 with toast feedback and validates size/empty file limits", async () => {
    using _mock = setupDingTalkMock();
    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await openConversation("研发群");

    const imageInput = document.querySelector<HTMLInputElement>('input[aria-label="选择图片"]')!;
    await act(async () => {
      setInputFiles(imageInput, [
        makePngFile("a.png"),
        makePngFile("b.png"),
        makePngFile("c.png"),
        makePngFile("d.png"),
      ]);
    });

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("单条消息最多发送 3 张图片，请分批发送"),
    );
    expect(document.body.textContent).toContain("3/3");
    expect(document.querySelector('button[aria-label="预览图片 d.png"]')).toBeNull();

    // Click thumbnail opens lightbox; close and remove one image via ×
    const previewBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="预览图片 a.png"]',
    )!;
    await act(async () => {
      previewBtn.click();
    });
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="关闭大图"]')).not.toBeNull(),
    );
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="关闭大图"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="移除图片 a.png"]')!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("2/3"));

    // Oversized image (> 10 MiB), empty file, and oversized file (> 50 MiB) show clear Chinese toasts
    const hugeImg = makePngFile("huge.png");
    Object.defineProperty(hugeImg, "size", { value: 11 * 1024 * 1024 });
    await act(async () => {
      setInputFiles(imageInput, [hugeImg]);
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("单张图片不能超过 10 MiB"));

    const fileInput = document.querySelector<HTMLInputElement>('input[aria-label="选择文件"]')!;
    const emptyFile = new File([], "empty.txt", { type: "text/plain" });
    const hugeFile = new File(["x"], "huge.zip", { type: "application/zip" });
    Object.defineProperty(hugeFile, "size", { value: 51 * 1024 * 1024 });
    await act(async () => {
      setInputFiles(fileInput, [emptyFile, hugeFile]);
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("不能发送空文件"));
    await vi.waitFor(() => expect(document.body.textContent).toContain("单个文件不能超过 50 MiB"));
  });

  it("isolates pending attachments when switching conversations", async () => {
    using mock = setupDingTalkMock();
    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await openConversation("研发群");

    const imageInput = document.querySelector<HTMLInputElement>('input[aria-label="选择图片"]')!;
    await act(async () => {
      setInputFiles(imageInput, [makePngFile("conv1-only.png")]);
    });
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="预览图片 conv1-only.png"]')).not.toBeNull(),
    );

    // Switch to cid-2: cid-1's image MUST NOT appear or be sent
    await openConversation("测试群");
    expect(document.querySelector('button[aria-label="预览图片 conv1-only.png"]')).toBeNull();

    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="回复消息"]',
    )!;
    await userEvent.click(textarea);
    await userEvent.type(textarea, "纯文字测试");
    const sendButton = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "发送",
    ) as HTMLButtonElement;
    await act(async () => {
      sendButton.click();
    });
    await vi.waitFor(() => expect(mock.sends).toHaveLength(1));
    expect(mock.uploads).toHaveLength(0);
    expect(mock.sends[0]).toMatchObject({
      conversationId: "cid-2",
      text: "纯文字测试",
    });
    expect(mock.sends[0]?.imageUploadIds).toBeUndefined();

    // Switch back to cid-1 via search: staged image is still preserved for cid-1
    const searchInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="搜索群聊或联系人"]',
    )!;
    await userEvent.click(searchInput);
    await userEvent.type(searchInput, "研发{Enter}");
    await openConversation("研发群");
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="预览图片 conv1-only.png"]')).not.toBeNull(),
    );
  });

  it("preserves only failed items on partial failure and retries without re-uploading", async () => {
    using mock = setupDingTalkMock({
      onSend: (payload, callIndex) => {
        if (callIndex === 0) {
          return {
            body: {
              ok: false,
              openTaskId: "task-partial",
              errorCode: "upload_timeout",
              textSent: true,
              sentImageUploadIds: payload.imageUploadIds ?? [],
              sentFileUploadIds: payload.fileUploadIds?.slice(0, 1) ?? [],
              failedItems: [
                {
                  kind: "file",
                  uploadId: payload.fileUploadIds?.[1],
                  name: "failed.pdf",
                  errorCode: "upload_timeout",
                },
              ],
            },
          };
        }
        return {
          body: {
            ok: true,
            openTaskId: "task-retry-ok",
            errorCode: null,
            textSent: false,
            sentImageUploadIds: [],
            sentFileUploadIds: payload.fileUploadIds ?? [],
            failedItems: [],
          },
        };
      },
    });
    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await openConversation("研发群");

    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="回复消息"]',
    )!;
    await userEvent.click(textarea);
    await userEvent.type(textarea, "请查收附件");

    const imageInput = document.querySelector<HTMLInputElement>('input[aria-label="选择图片"]')!;
    await act(async () => {
      setInputFiles(imageInput, [makePngFile("ok-img.png")]);
    });
    const fileInput = document.querySelector<HTMLInputElement>('input[aria-label="选择文件"]')!;
    await act(async () => {
      setInputFiles(fileInput, [
        new File(["ok"], "ok.txt", { type: "text/plain" }),
        new File(["fail"], "failed.pdf", { type: "application/pdf" }),
      ]);
    });

    await vi.waitFor(() => expect(document.body.textContent).toContain("failed.pdf"));
    expect(document.body.textContent).toContain("ok.txt");

    const sendButton = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "发送",
    ) as HTMLButtonElement;
    await act(async () => {
      sendButton.click();
    });

    // First send: uploads 1 image + 2 files, sends all; partial failure clears text, image, ok.txt, keeps failed.pdf
    await vi.waitFor(() => expect(mock.sends).toHaveLength(1));
    expect(mock.uploads).toHaveLength(3);
    await vi.waitFor(() => expect(document.body.textContent).toContain("部分内容发送失败"));
    expect(textarea.value).toBe("");
    expect(document.querySelector('button[aria-label="预览图片 ok-img.png"]')).toBeNull();
    expect(document.querySelector('button[aria-label="移除文件 ok.txt"]')).toBeNull();
    expect(document.querySelector('button[aria-label="移除文件 failed.pdf"]')).not.toBeNull();

    // Retry: sends ONLY failed.pdf with its cached uploadId (NO extra upload call!)
    await act(async () => {
      sendButton.click();
    });
    await vi.waitFor(() => expect(mock.sends).toHaveLength(2));
    expect(mock.uploads).toHaveLength(3);
    expect(mock.sends[1]).toMatchObject({
      conversationId: "cid-1",
      text: "",
      fileUploadIds: ["up-3"],
    });
    await vi.waitFor(() =>
      expect(document.querySelector('button[aria-label="移除文件 failed.pdf"]')).toBeNull(),
    );
  });

  it("opens staged image lightbox portaled to document.body and closes it on Escape", async () => {
    using _mock = setupDingTalkMock();
    await using _screen = await render(
      <ToastProvider>
        <DingTalkPage />
      </ToastProvider>,
    );
    await openConversation("研发群");

    const imageInput = document.querySelector<HTMLInputElement>('input[aria-label="选择图片"]')!;
    await act(async () => {
      setInputFiles(imageInput, [makePngFile("lightbox-check.png")]);
    });

    const previewBtn = await vi.waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="预览图片 lightbox-check.png"]',
      );
      expect(btn).not.toBeNull();
      return btn!;
    });

    await act(async () => {
      previewBtn.click();
    });

    const lightbox = document.body.querySelector<HTMLDivElement>(
      'div[role="dialog"][aria-label="大图预览"]',
    );
    expect(lightbox).not.toBeNull();
    expect(lightbox?.parentElement).toBe(document.body);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(document.body.querySelector('div[role="dialog"][aria-label="大图预览"]')).toBeNull(),
    );
  });
});
