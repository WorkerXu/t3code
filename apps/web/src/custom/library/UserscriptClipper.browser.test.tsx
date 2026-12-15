import { describe, expect, it, vi } from "vite-plus/test";

import userscriptTemplateSource from "../../../../../workbench-sidecar/src/library/userscriptTemplate.ts?raw";

const TEST_ORIGIN = "https://t3.clip.test";
const TEST_TOKEN = "t3clip_browser_test_token_0123456789abcdef";

interface CaptureRequestRecord {
  readonly url: string;
  readonly method: string;
  readonly body: {
    readonly source?: string;
    readonly url?: string;
    readonly title?: string;
    readonly html?: string;
    readonly text?: string;
    readonly mode?: "main" | "full";
    readonly selectionOnly?: boolean;
  };
}

interface GmRequestOptions {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly data?: string;
  readonly onload?: (res: { status: number; responseText: string }) => void;
  readonly onerror?: () => void;
}

interface UserscriptWindowGlobals {
  __T3_LIBRARY_CLIPPER_LOADED__?: boolean;
  GM_xmlhttpRequest?: (options: GmRequestOptions) => void;
  GM_getValue?: (key: string, defaultValue: unknown) => unknown;
  GM_setValue?: (key: string, value: unknown) => void;
  GM_registerMenuCommand?: (label: string, fn: () => void) => void;
}

function buildRealUserscriptFromTemplate(origin: string, token: string): string {
  const startMarker = "const USERSCRIPT_TEMPLATE = `";
  const startIdx = userscriptTemplateSource.indexOf(startMarker);
  if (startIdx === -1) {
    throw new Error("Could not locate USERSCRIPT_TEMPLATE in userscriptTemplate.ts");
  }
  const literalStart = startIdx + "const USERSCRIPT_TEMPLATE = ".length;
  const endMarker = "\n`;\n";
  const endIdx = userscriptTemplateSource.indexOf(endMarker, literalStart);
  if (endIdx === -1) {
    throw new Error("Could not locate end of USERSCRIPT_TEMPLATE literal");
  }
  const literalExpr = userscriptTemplateSource.slice(literalStart, endIdx + 2);
  const templateText = new Function(`return ${literalExpr};`)() as string;
  const connectHost = new URL(origin).hostname.replace(/^\[|\]$/gu, "");
  const script = templateText
    .replaceAll("__T3_ORIGIN__", () => origin)
    .replaceAll("__T3_CONNECT_HOST__", () => connectHost)
    .replaceAll("__T3_ORIGIN_LITERAL__", () => JSON.stringify(origin))
    .replaceAll("__T3_CLIP_TOKEN_LITERAL__", () => JSON.stringify(token));

  if (
    script.includes("__T3_ORIGIN__") ||
    script.includes("__T3_CONNECT_HOST__") ||
    script.includes("__T3_ORIGIN_LITERAL__") ||
    script.includes("__T3_CLIP_TOKEN_LITERAL__")
  ) {
    throw new Error("Unreplaced template placeholder found in generated userscript");
  }
  return script;
}

interface UserscriptHarness extends Disposable {
  readonly stage: HTMLDivElement;
  readonly shadow: ShadowRoot;
  readonly captureRequests: CaptureRequestRecord[];
  readonly clickFab: () => void;
  readonly queryButtonByText: (label: string) => HTMLButtonElement | null;
  readonly getBadgeTexts: () => string[];
}

function mountUserscriptHarness(
  setupStage: (stage: HTMLDivElement) => void | Promise<void>,
): Promise<UserscriptHarness> {
  return (async () => {
    const globals = window as unknown as UserscriptWindowGlobals;
    const origTitle = document.title;
    const origAttachShadow = Element.prototype.attachShadow;
    const origWinAdd = window.addEventListener.bind(window);
    const trackedWinListeners: Array<{
      readonly type: string;
      readonly listener: EventListenerOrEventListenerObject;
      readonly options: boolean | AddEventListenerOptions | undefined;
    }> = [];

    const stage = document.createElement("div");
    stage.setAttribute("data-testid", "clipper-browser-stage");
    document.body.appendChild(stage);
    await setupStage(stage);

    const captureRequests: CaptureRequestRecord[] = [];
    let captureSeq = 0;

    globals.GM_getValue = (_key, defaultValue) => defaultValue;
    globals.GM_setValue = () => undefined;
    globals.GM_registerMenuCommand = () => undefined;
    globals.GM_xmlhttpRequest = (opts) => {
      const method = (opts.method ?? "GET").toUpperCase();
      if (opts.url.endsWith("/api/workbench/library/ext/folders")) {
        opts.onload?.({
          status: 200,
          responseText: JSON.stringify({
            ok: true,
            folders: [{ path: "web/test", name: "test", fileCount: 1 }],
          }),
        });
        return;
      }
      if (opts.url.endsWith("/api/workbench/library/ext/capture")) {
        captureSeq += 1;
        const parsed = opts.data ? (JSON.parse(opts.data) as CaptureRequestRecord["body"]) : {};
        captureRequests.push({ url: opts.url, method, body: parsed });
        const previewText = (parsed.text ?? "").trim() || "preview";
        opts.onload?.({
          status: 200,
          responseText: JSON.stringify({
            captureId: `cap-${String(captureSeq)}`,
            title: parsed.title || "Untitled",
            sourceUrl: parsed.url ?? window.location.href,
            capturedUrl: parsed.url ?? window.location.href,
            folder: "web/test",
            fileName: "preview.md",
            markdown: `# ${parsed.title || "Untitled"}\n\n${previewText.slice(0, 500)}`,
            charCount: previewText.length,
            mode: parsed.mode ?? "main",
            selectionOnly: parsed.selectionOnly === true,
            postsCaptured: null,
            conflict: null,
            warning: null,
          }),
        });
        return;
      }
      opts.onload?.({
        status: 404,
        responseText: JSON.stringify({ error: { code: "not_found", message: "Not Found" } }),
      });
    };

    let capturedShadow: ShadowRoot | null = null;
    Element.prototype.attachShadow = function (init: ShadowRootInit): ShadowRoot {
      const root = origAttachShadow.call(this, init);
      if (this.getAttribute("data-t3-library-clipper-host") === "1") {
        capturedShadow = root;
      }
      return root;
    };

    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      trackedWinListeners.push({ type, listener, options });
      return origWinAdd(type, listener, options);
    }) as typeof window.addEventListener;

    delete globals.__T3_LIBRARY_CLIPPER_LOADED__;
    const rawScript = buildRealUserscriptFromTemplate(TEST_ORIGIN, TEST_TOKEN);
    const topFrameGuard = "if (window.top !== window.self) return;";
    if (!rawScript.includes(topFrameGuard)) {
      throw new Error("Expected top-frame guard in generated userscript");
    }
    // Vitest browser mode executes tests inside a runner iframe, so bypass only the @noframes top-frame guard here.
    const runnableScript = rawScript.replace(topFrameGuard, "");
    new Function(runnableScript)();

    Element.prototype.attachShadow = origAttachShadow;
    window.addEventListener = origWinAdd;

    if (!capturedShadow) {
      throw new Error("Userscript failed to attach closed Shadow DOM host");
    }
    const shadow: ShadowRoot = capturedShadow;

    const queryButtonByText = (label: string): HTMLButtonElement | null => {
      const buttons = shadow.querySelectorAll("button");
      for (const btn of buttons) {
        if ((btn.textContent ?? "").trim() === label) {
          return btn;
        }
      }
      return null;
    };

    const getBadgeTexts = (): string[] =>
      Array.from(shadow.querySelectorAll(".t3-badge")).map((node) =>
        (node.textContent ?? "").trim(),
      );

    const dispose = () => {
      const closeBtn = shadow.querySelector<HTMLButtonElement>(".t3-close");
      if (closeBtn) closeBtn.click();
      for (const entry of trackedWinListeners) {
        window.removeEventListener(entry.type, entry.listener, entry.options);
      }
      document.querySelectorAll("[data-t3-library-clipper-host]").forEach((node) => node.remove());
      stage.remove();
      document.title = origTitle;
      delete globals.__T3_LIBRARY_CLIPPER_LOADED__;
      delete globals.GM_xmlhttpRequest;
      delete globals.GM_getValue;
      delete globals.GM_setValue;
      delete globals.GM_registerMenuCommand;
    };

    return {
      stage,
      shadow,
      captureRequests,
      clickFab: () => {
        const fab = shadow.querySelector<HTMLButtonElement>(".t3-fab-btn");
        if (!fab) throw new Error("Floating clip button not found");
        fab.click();
      },
      queryButtonByText,
      getBadgeTexts,
      [Symbol.dispose]: dispose,
    };
  })();
}

async function mountSameOriginIframe(
  parent: HTMLElement,
  srcdoc: string,
  styleText = "width: 720px; height: 480px; border: 2px solid #999; display: block;",
): Promise<HTMLIFrameElement> {
  const iframe = document.createElement("iframe");
  iframe.style.cssText = styleText;
  const loaded = new Promise<void>((resolve) => {
    iframe.addEventListener("load", () => resolve(), { once: true });
  });
  iframe.srcdoc = srcdoc;
  parent.appendChild(iframe);
  await loaded;
  return iframe;
}

describe("UserscriptClipper v1.3.1 in Chromium", () => {
  it("pierces same-origin iframe, strips title watermarks, resolves relative URLs, and keeps iframe doc on full mode", async () => {
    const baseHref = `${window.location.origin}/frames/nested/`;

    using harness = await mountUserscriptHarness(async (stage) => {
      document.title = "";
      const sidebar = document.createElement("aside");
      sidebar.id = "top-sidebar";
      sidebar.textContent = "项目导航目录与工具栏设置入口页";
      stage.appendChild(sidebar);

      const watermarkedIframeTitle = "嵌\u200B\u200C\uFEFF套\u200D文\u200E\u2060档标题 👨‍💻";
      await mountSameOriginIframe(
        stage,
        `<!doctype html>
        <html>
          <head>
            <base href="${baseHref}">
            <title>${watermarkedIframeTitle}</title>
          </head>
          <body>
            <div id="iframe-extra">iframe 额外目录附录说明</div>
            <article>
              <h1>同源子文档核心标题</h1>
              <p>这是一段位于同源子框架内部的正文内容，用于验证剪藏脚本会自动穿透顶层极简侧栏并抓取真实子文档内容。</p>
              <table>
                <thead><tr><th>能力</th><th>结果</th></tr></thead>
                <tbody><tr><td>同源穿透</td><td>通过</td></tr></tbody>
              </table>
              <img src="./diagram.png" alt="架构图">
              <div data-src="./lazy-figure.webp" data-placeholder="true"></div>
              <a href="appendix.html">查看附录</a>
            </article>
          </body>
        </html>`,
      );
    });

    harness.clickFab();

    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(1);
    });

    const mainReq = harness.captureRequests[0]!.body;
    expect(mainReq.mode).toBe("main");
    expect(mainReq.url).toBe(window.location.href);
    expect(mainReq.title).toBe("嵌套文档标题 👨‍💻");
    expect(mainReq.html).toContain("同源子文档核心标题");
    expect(mainReq.html).toContain("<table>");
    expect(mainReq.html).toContain("同源穿透");
    expect(mainReq.html).toContain(`${baseHref}diagram.png`);
    expect(mainReq.html).toContain(`${baseHref}lazy-figure.webp`);
    expect(mainReq.html).toContain(`${baseHref}appendix.html`);
    expect(mainReq.html).not.toContain("项目导航目录与工具栏设置入口页");

    // Switching to full mode must extract iframe body, never falling back to top-level sidebar.
    await vi.waitFor(() => {
      expect(harness.queryButtonByText("保留全页")).not.toBeNull();
    });
    harness.queryButtonByText("保留全页")!.click();

    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(2);
    });

    const fullReq = harness.captureRequests[1]!.body;
    expect(fullReq.mode).toBe("full");
    expect(fullReq.html).toContain("同源子文档核心标题");
    expect(fullReq.html).toContain("iframe 额外目录附录说明");
    expect(fullReq.html).not.toContain("项目导航目录与工具栏设置入口页");
  });

  it("supports visual region picking across same-origin iframes with expand, shrink, confirm, cancel, and clean listener teardown", async () => {
    let iframeLinkClickCount = 0;
    let iframeEl: HTMLIFrameElement | null = null;

    using harness = await mountUserscriptHarness(async (stage) => {
      document.title = "可视化选区实测页";
      const topShell = document.createElement("div");
      topShell.textContent = "外层极简壳";
      stage.appendChild(topShell);

      iframeEl = await mountSameOriginIframe(
        stage,
        `<!doctype html>
        <html>
          <head><title>子页</title></head>
          <body style="margin:0;padding:12px;">
            <section id="outer-section" style="padding:10px;">
              <h2>外层区块标题</h2>
              <div id="inner-box" style="padding:8px;">
                <p id="target-para">这是目标段落文本，用来验证穿透同源 iframe 选区与层级微调能力。</p>
                <a id="trapped-link" href="#blocked">阻止误触链接</a>
              </div>
              <p id="sibling-para">外层区块的补充段落内容，扩大一层后会一起选中。</p>
            </section>
          </body>
        </html>`,
      );
      const link = iframeEl.contentDocument!.getElementById("trapped-link")!;
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        iframeLinkClickCount += 1;
      });
    });

    const frameDoc = iframeEl!.contentDocument!;

    harness.clickFab();
    await vi.waitFor(() => {
      expect(harness.queryButtonByText("重选区域")).not.toBeNull();
    });

    // Enter visual picker mode.
    harness.queryButtonByText("重选区域")!.click();

    await vi.waitFor(() => {
      expect(harness.shadow.querySelector(".t3-picker-bar")).not.toBeNull();
    });
    expect(harness.shadow.querySelector<HTMLElement>(".t3-backdrop")?.style.display).toBe("none");
    expect(harness.shadow.querySelector(".t3-picker-status")?.textContent).toBe("点选内容区");
    expect(harness.queryButtonByText("加入选区")).toBeNull();
    expect(harness.queryButtonByText("移出选区")).toBeNull();

    // Click inside iframe on trapped link: page handler must NOT fire, picker immediately selects it;
    // clicking it again immediately deselects it.
    const trappedLink = frameDoc.getElementById("trapped-link")!;
    trappedLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(iframeLinkClickCount).toBe(0);
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(1);
    trappedLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(iframeLinkClickCount).toBe(0);
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(0);

    // Hover and click on target paragraph inside iframe to immediately add it as #1.
    const targetPara = frameDoc.getElementById("target-para")!;
    targetPara.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const highlightEl = harness.shadow.querySelector<HTMLElement>(".t3-picker-highlight")!;
    expect(highlightEl.style.display).toBe("block");

    targetPara.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    const statusEl = harness.shadow.querySelector(".t3-picker-status")!;
    expect(statusEl.textContent).toMatch(/^已选 1 块 · p · \d+ 字$/u);
    expect(highlightEl.style.display).toBe("none");

    // Selected green box must map iframe coordinates into top-level viewport coordinates.
    const selectedBox = harness.shadow.querySelector<HTMLElement>(".t3-picker-selected")!;
    expect(selectedBox.style.display).toBe("block");
    const frameRect = iframeEl!.getBoundingClientRect();
    const paraRect = targetPara.getBoundingClientRect();
    const expectedLeft = Math.round(frameRect.left + 2 + paraRect.left);
    const expectedTop = Math.round(frameRect.top + 2 + paraRect.top);
    expect(Math.abs(Number.parseFloat(selectedBox.style.left) - expectedLeft)).toBeLessThanOrEqual(
      4,
    );
    expect(Math.abs(Number.parseFloat(selectedBox.style.top) - expectedTop)).toBeLessThanOrEqual(4);

    // Expand #1 in-place up to #inner-box (div), then #outer-section (section), then shrink back to #inner-box.
    const expandBtn = harness.queryButtonByText("扩大一层")!;
    const shrinkBtn = harness.queryButtonByText("缩小一层")!;
    expect(shrinkBtn.disabled).toBe(true);

    expandBtn.click();
    expect(statusEl.textContent).toMatch(/^已选 1 块 · div · \d+ 字$/u);
    expect(shrinkBtn.disabled).toBe(false);

    expandBtn.click();
    expect(statusEl.textContent).toMatch(/^已选 1 块 · section · \d+ 字$/u);

    shrinkBtn.click();
    expect(statusEl.textContent).toMatch(/^已选 1 块 · div · \d+ 字$/u);

    // Confirm selection -> re-captures only #inner-box and displays "已选区域" badge.
    harness.queryButtonByText("确认 (1 块)")!.click();

    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(2);
    });
    expect(harness.shadow.querySelector(".t3-picker-bar")).toBeNull();
    expect(harness.shadow.querySelector<HTMLElement>(".t3-backdrop")?.style.display).toBe("");

    const pickedReq = harness.captureRequests[1]!.body;
    expect(pickedReq.html).toContain("这是目标段落文本");
    expect(pickedReq.html).not.toContain("外层区块标题");
    expect(pickedReq.html).not.toContain("外层区块的补充段落内容");
    await vi.waitFor(() => {
      expect(harness.getBadgeTexts()).toContain("已选区域");
    });

    // Switching to full mode after manual pick must preserve the picked HTML instead of falling back to body.
    harness.queryButtonByText("保留全页")!.click();
    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(3);
    });
    expect(harness.captureRequests[2]!.body.mode).toBe("full");
    expect(harness.captureRequests[2]!.body.html).toContain("这是目标段落文本");
    expect(harness.captureRequests[2]!.body.html).not.toContain("外层区块标题");

    // Re-enter picker and cancel via Escape key -> restores modal cleanly without closing it.
    await vi.waitFor(() => {
      expect(harness.queryButtonByText("重选区域")).not.toBeNull();
    });
    harness.queryButtonByText("重选区域")!.click();
    await vi.waitFor(() => {
      expect(harness.shadow.querySelector(".t3-picker-bar")).not.toBeNull();
    });
    frameDoc.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      expect(harness.shadow.querySelector(".t3-picker-bar")).toBeNull();
    });
    expect(harness.shadow.querySelector<HTMLElement>(".t3-backdrop")?.style.display).toBe("");
    expect(harness.queryButtonByText("重选区域")).not.toBeNull();

    // Verify all capture-phase listeners on the iframe were torn down: clicking link now triggers page handler.
    trappedLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(iframeLinkClickCount).toBe(1);
  });

  it("collects all virtualized blocks in order on scroll-collect without duplicates and restores scrollTop", async () => {
    const TOTAL_BLOCKS = 9;
    const BLOCK_HEIGHT = 240;
    const INITIAL_SCROLL_TOP = 480;
    let scrollerEl: HTMLDivElement | null = null;

    using harness = await mountUserscriptHarness((stage) => {
      document.title = "虚拟滚动文档测试";
      const scroller = document.createElement("div");
      scroller.id = "virtual-scroller";
      scroller.style.cssText =
        "width: 680px; height: 320px; overflow-y: auto; border: 1px solid #cbd5e1; background: #fff;";

      const header = document.createElement("header");
      header.className = "doc-static-header";
      header.style.cssText = "height: 60px; padding: 8px 12px;";
      const h1 = document.createElement("h1");
      h1.textContent = "虚拟长文档总标题";
      header.appendChild(h1);
      scroller.appendChild(header);

      const list = document.createElement("div");
      list.id = "virtual-list";
      list.style.cssText = `position: relative; height: ${String(TOTAL_BLOCKS * BLOCK_HEIGHT)}px;`;
      scroller.appendChild(list);

      const renderWindow = () => {
        const scrollTop = scroller.scrollTop;
        const viewportBottom = scrollTop + scroller.clientHeight;
        while (list.firstChild) {
          list.removeChild(list.firstChild);
        }

        // Include an empty virtual placeholder node to verify it is skipped.
        const spacer = document.createElement("div");
        spacer.setAttribute("data-virtual-placeholder", "true");
        spacer.style.cssText = "height: 1px;";
        list.appendChild(spacer);

        for (let idx = 0; idx < TOTAL_BLOCKS; idx += 1) {
          const blockTop = 60 + idx * BLOCK_HEIGHT;
          const blockBottom = blockTop + BLOCK_HEIGHT;
          if (blockBottom < scrollTop - 120 || blockTop > viewportBottom + 120) {
            continue;
          }
          const block = document.createElement("div");
          block.setAttribute("data-block-id", `block-${String(idx + 1)}`);
          block.style.cssText = `position: absolute; left: 0; right: 0; top: ${String(idx * BLOCK_HEIGHT)}px; height: ${String(BLOCK_HEIGHT - 8)}px; padding: 8px;`;
          const para = document.createElement("p");
          para.textContent = `VIRTUAL_BLOCK_${String(idx + 1)}：这是第 ${String(idx + 1)} 屏的虚拟滚动内容块，只有滚入视口才会挂载。`;
          block.appendChild(para);
          list.appendChild(block);
        }
      };

      scroller.addEventListener("scroll", renderWindow);
      stage.appendChild(scroller);
      scroller.scrollTop = INITIAL_SCROLL_TOP;
      renderWindow();
      scrollerEl = scroller;
    });

    const scroller = scrollerEl!;

    // Confirm real virtualization: top block 1 and bottom block 9 are not mounted simultaneously.
    expect(scroller.querySelector('[data-block-id="block-1"]')).toBeNull();
    expect(scroller.querySelector('[data-block-id="block-9"]')).toBeNull();
    expect(scroller.scrollTop).toBe(INITIAL_SCROLL_TOP);

    harness.clickFab();
    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(1);
    });
    expect(harness.captureRequests[0]!.body.html).not.toContain("VIRTUAL_BLOCK_1");
    expect(harness.captureRequests[0]!.body.html).not.toContain("VIRTUAL_BLOCK_9");

    // Click "滚动采全" to sweep from top to bottom and deduplicate every block.
    await vi.waitFor(() => {
      expect(harness.queryButtonByText("滚动采全")).not.toBeNull();
    });
    harness.queryButtonByText("滚动采全")!.click();

    await vi.waitFor(
      () => {
        expect(harness.captureRequests.length).toBe(2);
      },
      { timeout: 10_000 },
    );

    const collectedHtml = harness.captureRequests[1]!.body.html ?? "";
    expect(collectedHtml).toContain("虚拟长文档总标题");
    expect(collectedHtml).not.toContain("data-virtual-placeholder");

    let prevIndex = -1;
    for (let idx = 1; idx <= TOTAL_BLOCKS; idx += 1) {
      const marker = `VIRTUAL_BLOCK_${String(idx)}：`;
      const firstPos = collectedHtml.indexOf(marker);
      const lastPos = collectedHtml.lastIndexOf(marker);
      expect(firstPos).toBeGreaterThan(prevIndex);
      expect(lastPos).toBe(firstPos);
      prevIndex = firstPos;
    }

    // Preview badge reports collected block count and original scrollTop is restored.
    expect(harness.getBadgeTexts()).toContain(`滚动采全 · ${String(TOTAL_BLOCKS)} 块`);
    expect(scroller.scrollTop).toBe(INITIAL_SCROLL_TOP);

    // Switching to full mode keeps the scroll-collected blocks intact.
    harness.queryButtonByText("保留全页")!.click();
    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(3);
    });
    expect(harness.captureRequests[2]!.body.mode).toBe("full");
    expect(harness.captureRequests[2]!.body.html).toContain("VIRTUAL_BLOCK_1：");
    expect(harness.captureRequests[2]!.body.html).toContain("VIRTUAL_BLOCK_9：");
  });

  it("supports direct click-to-add multi-module region picking in order with numbered boxes, live hover, scroll sync, and ignores unclicked hover", async () => {
    let scrollerEl: HTMLDivElement | null = null;
    let blockA: HTMLElement | null = null;
    let blockB: HTMLElement | null = null;
    let blockC: HTMLElement | null = null;
    let noiseBlock: HTMLElement | null = null;

    using harness = await mountUserscriptHarness((stage) => {
      document.title = "多模块选区测试页";
      const scroller = document.createElement("div");
      scroller.id = "multi-scroller";
      scroller.style.cssText =
        "width: 640px; height: 260px; overflow-y: auto; padding: 12px; border: 1px solid #cbd5e1;";

      const makeSection = (id: string, heading: string, body: string) => {
        const sec = document.createElement("section");
        sec.id = id;
        sec.style.cssText = "padding: 16px; margin-bottom: 16px; min-height: 90px;";
        const h2 = document.createElement("h2");
        h2.textContent = heading;
        const p = document.createElement("p");
        p.textContent = body;
        sec.appendChild(h2);
        sec.appendChild(p);
        scroller.appendChild(sec);
        return sec;
      };

      blockA = makeSection("block-a", "模块甲标题", "MODULE_A_BODY：第一块需要剪藏的核心正文。");
      noiseBlock = makeSection("block-noise", "广告噪音区", "NOISE_BLOCK_BODY：绝不应该被误选。");
      blockB = makeSection("block-b", "模块乙标题", "MODULE_B_BODY：第二块备选模块正文。");
      blockC = makeSection("block-c", "模块丙标题", "MODULE_C_BODY：第三块需要合并的核心正文。");

      stage.appendChild(scroller);
      scrollerEl = scroller;
    });

    harness.clickFab();
    await vi.waitFor(() => {
      expect(harness.queryButtonByText("重选区域")).not.toBeNull();
    });

    harness.queryButtonByText("重选区域")!.click();
    await vi.waitFor(() => {
      expect(harness.shadow.querySelector(".t3-picker-bar")).not.toBeNull();
    });

    // No redundant "加入选区" / "移出选区" button; initial disabled states before clicking anything
    expect(harness.queryButtonByText("加入选区")).toBeNull();
    expect(harness.queryButtonByText("移出选区")).toBeNull();
    expect(harness.queryButtonByText("扩大一层")?.disabled).toBe(true);
    expect(harness.queryButtonByText("缩小一层")?.disabled).toBe(true);
    expect(harness.queryButtonByText("清空")?.disabled).toBe(true);
    expect(harness.queryButtonByText("确认")?.disabled).toBe(true);
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(0);

    // 1. Single click blockA -> immediately added as #1 without needing any extra button
    blockA!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    const selectedBoxes1 = harness.shadow.querySelectorAll<HTMLElement>(".t3-picker-selected");
    expect(selectedBoxes1).toHaveLength(1);
    expect(selectedBoxes1[0]!.querySelector(".t3-picker-selected-badge")?.textContent?.trim()).toBe(
      "#1 ×",
    );
    expect(harness.shadow.querySelector(".t3-picker-status")?.textContent).toMatch(
      /^已选 1 块 · section · \d+ 字$/u,
    );
    expect(harness.queryButtonByText("确认 (1 块)")?.disabled).toBe(false);
    expect(harness.queryButtonByText("清空")?.disabled).toBe(false);

    // Hover remains live continuously so user can aim at next block immediately
    noiseBlock!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const hoverHighlight = harness.shadow.querySelector<HTMLElement>(".t3-picker-highlight")!;
    expect(hoverHighlight.style.display).toBe("block");

    // Verify scroll event updates #1 selected box top position
    const topBeforeScroll = Number.parseFloat(selectedBoxes1[0]!.style.top);
    scrollerEl!.scrollTop = 60;
    scrollerEl!.dispatchEvent(new Event("scroll", { bubbles: false }));
    const topAfterScroll = Number.parseFloat(selectedBoxes1[0]!.style.top);
    expect(topAfterScroll).toBeLessThan(topBeforeScroll);

    // 2. Single click blockC -> immediately added as #2, confirm shows "确认 (2 块)"
    blockC!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    const selectedBoxes2 = harness.shadow.querySelectorAll<HTMLElement>(".t3-picker-selected");
    expect(selectedBoxes2).toHaveLength(2);
    expect(
      Array.from(selectedBoxes2).map((box) =>
        box.querySelector(".t3-picker-selected-badge")?.textContent?.trim(),
      ),
    ).toEqual(["#1 ×", "#2 ×"]);
    expect(harness.shadow.querySelector(".t3-picker-status")?.textContent).toMatch(
      /^已选 2 块 · #2 section · \d+ 字$/u,
    );
    const confirmTwoBtn = harness.queryButtonByText("确认 (2 块)");
    expect(confirmTwoBtn).not.toBeNull();

    // Hovering over noiseBlock without clicking must NOT be included when confirming
    noiseBlock!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    confirmTwoBtn!.click();

    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(2);
    });

    const mergedReq = harness.captureRequests[1]!.body;
    const mergedHtml = mergedReq.html ?? "";
    const mergedText = mergedReq.text ?? "";
    expect(mergedHtml).toContain('<section data-t3-picked-block="1">');
    expect(mergedHtml).toContain("\n<hr />\n");
    expect(mergedHtml.indexOf("MODULE_A_BODY")).toBeGreaterThan(-1);
    expect(mergedHtml.indexOf("MODULE_C_BODY")).toBeGreaterThan(
      mergedHtml.indexOf("MODULE_A_BODY"),
    );
    expect(mergedHtml).not.toContain("NOISE_BLOCK_BODY");
    expect(mergedHtml).not.toContain("MODULE_B_BODY");

    expect(mergedText.indexOf("MODULE_A_BODY")).toBeGreaterThan(-1);
    expect(mergedText.indexOf("MODULE_C_BODY")).toBeGreaterThan(
      mergedText.indexOf("MODULE_A_BODY"),
    );
    expect(mergedText).toContain("\n\n");
    expect(mergedText).not.toContain("NOISE_BLOCK_BODY");

    await vi.waitFor(() => {
      expect(harness.getBadgeTexts()).toContain("已选 2 个模块");
    });

    // Ensure unused reference warning doesn't happen and blockB is still intact in DOM
    expect(blockB!.textContent).toContain("MODULE_B_BODY");
  });

  it("deduplicates nested selections on in-place expand, supports click-again toggle, badge remove, clear, and single-block confirm", async () => {
    let parentBox: HTMLElement | null = null;
    let childA: HTMLElement | null = null;
    let childB: HTMLElement | null = null;
    let siblingBox: HTMLElement | null = null;

    using harness = await mountUserscriptHarness((stage) => {
      document.title = "嵌套去重与移出清空测试";
      const wrap = document.createElement("div");
      wrap.style.cssText = "padding: 12px;";

      parentBox = document.createElement("div");
      parentBox.id = "nested-parent";
      parentBox.style.cssText = "padding: 12px; margin-bottom: 12px;";
      const heading = document.createElement("h3");
      heading.textContent = "NESTED_PARENT_HEADER";
      childA = document.createElement("p");
      childA.id = "nested-child-a";
      childA.textContent = "NESTED_CHILD_A_UNIQUE";
      childB = document.createElement("p");
      childB.id = "nested-child-b";
      childB.textContent = "NESTED_CHILD_B_UNIQUE";
      parentBox.appendChild(heading);
      parentBox.appendChild(childA);
      parentBox.appendChild(childB);

      siblingBox = document.createElement("article");
      siblingBox.id = "independent-sibling";
      siblingBox.style.cssText = "padding: 12px;";
      siblingBox.textContent = "INDEPENDENT_SIBLING_UNIQUE";

      wrap.appendChild(parentBox);
      wrap.appendChild(siblingBox);
      stage.appendChild(wrap);
    });

    harness.clickFab();
    await vi.waitFor(() => {
      expect(harness.queryButtonByText("重选区域")).not.toBeNull();
    });

    // Part 1: Select childA (#1) and childB (#2), then expand #2 in-place to parentBox -> absorbs childA into 1 block
    harness.queryButtonByText("重选区域")!.click();
    await vi.waitFor(() => {
      expect(harness.shadow.querySelector(".t3-picker-bar")).not.toBeNull();
    });

    childA!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    childB!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(2);

    harness.queryButtonByText("扩大一层")!.click();
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(1);
    expect(harness.queryButtonByText("确认 (1 块)")).not.toBeNull();

    // Clicking childB (now inside #1 parentBox) does not add a duplicate and shows a helpful hint
    childB!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(1);
    expect(harness.shadow.querySelector(".t3-picker-status")?.textContent).toContain("已包含在 #1");

    // Click independent siblingBox -> immediately adds #2
    siblingBox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(2);

    harness.queryButtonByText("确认 (2 块)")!.click();
    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(2);
    });

    const dedupedHtml = harness.captureRequests[1]!.body.html ?? "";
    expect(dedupedHtml.split("NESTED_CHILD_A_UNIQUE").length - 1).toBe(1);
    expect(dedupedHtml.split("NESTED_CHILD_B_UNIQUE").length - 1).toBe(1);
    expect(dedupedHtml.split("INDEPENDENT_SIBLING_UNIQUE").length - 1).toBe(1);
    await vi.waitFor(() => {
      expect(harness.getBadgeTexts()).toContain("已选 2 个模块");
    });

    // Part 2: Re-enter picker -> test badge "#1 ×" removal, click-again toggle off, "清空", and single-block confirm
    await vi.waitFor(() => {
      expect(harness.queryButtonByText("重选区域")).not.toBeNull();
    });
    harness.queryButtonByText("重选区域")!.click();
    await vi.waitFor(() => {
      expect(harness.shadow.querySelector(".t3-picker-bar")).not.toBeNull();
    });

    parentBox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    siblingBox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(2);

    // Click "#1 ×" badge directly -> removes parentBox, siblingBox renumbers to "#1 ×"
    const firstBadge = harness.shadow.querySelector<HTMLElement>(
      '.t3-picker-selected[data-t3-selected-index="1"] .t3-picker-selected-badge',
    )!;
    expect(firstBadge.textContent?.trim()).toBe("#1 ×");
    firstBadge.click();

    const remainingBoxes = harness.shadow.querySelectorAll<HTMLElement>(".t3-picker-selected");
    expect(remainingBoxes).toHaveLength(1);
    expect(remainingBoxes[0]!.querySelector(".t3-picker-selected-badge")?.textContent?.trim()).toBe(
      "#1 ×",
    );
    expect(harness.queryButtonByText("确认 (1 块)")).not.toBeNull();

    // Add parentBox again, then click parentBox on the page again to toggle it off in 1 click
    parentBox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(2);
    parentBox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(1);

    // Click "清空" -> clears all selected blocks, disables "清空" and "确认"
    const clearBtn = harness.queryButtonByText("清空")!;
    expect(clearBtn.disabled).toBe(false);
    clearBtn.click();

    expect(harness.shadow.querySelectorAll(".t3-picker-selected")).toHaveLength(0);
    expect(harness.queryButtonByText("清空")?.disabled).toBe(true);
    expect(harness.queryButtonByText("确认")?.disabled).toBe(true);

    // Single-block selection: click siblingBox once and directly click "确认 (1 块)"
    siblingBox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const singleConfirmBtn = harness.queryButtonByText("确认 (1 块)");
    expect(singleConfirmBtn).not.toBeNull();
    expect(singleConfirmBtn?.disabled).toBe(false);
    singleConfirmBtn!.click();

    await vi.waitFor(() => {
      expect(harness.captureRequests.length).toBe(3);
    });
    const singleHtml = harness.captureRequests[2]!.body.html ?? "";
    expect(singleHtml).toContain("INDEPENDENT_SIBLING_UNIQUE");
    expect(singleHtml).not.toContain("NESTED_PARENT_HEADER");
    expect(singleHtml).not.toContain("<hr />");
    await vi.waitFor(() => {
      expect(harness.getBadgeTexts()).toContain("已选区域");
    });
  });
});
