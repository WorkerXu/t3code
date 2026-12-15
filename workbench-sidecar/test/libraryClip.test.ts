import assert from "node:assert/strict";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { LocalEnvironmentResolver, SessionAuthenticator } from "../src/auth.ts";
import type { SidecarConfig } from "../src/config.ts";
import { SidecarError } from "../src/errors.ts";
import {
  FirecrawlService,
  resolveFirecrawlExecutable,
  type FirecrawlCliOutput,
} from "../src/firecrawl/service.ts";
import {
  LibraryClipService,
  MAX_CLIP_HTML_BYTES,
  normalizeClipUrl,
  stripSiteSuffixForFileName,
} from "../src/library/clipService.ts";
import { LibraryClipTokenStore } from "../src/library/clipToken.ts";
import { LibraryCrawlService } from "../src/library/crawlService.ts";
import { buildLibraryClipperUserscript } from "../src/library/userscriptTemplate.ts";
import { Logger } from "../src/shared/logger.ts";
import { SecretStore } from "../src/shared/secrets.ts";
import { WorkbenchSettingsStore } from "../src/shared/settingsStore.ts";
import {
  MAX_CLIP_MARKDOWN_BYTES,
  convertHtmlToMarkdown,
  extractHtmlTitleFallback,
  preprocessClipHtml,
  sanitizeClipMarkdown,
  stripInvisibleWatermarkChars,
  type FirecrawlHtmlCliInput,
} from "../src/library/firecrawlHtml.ts";
import { HindsightLibraryEngine } from "../src/library/hindsightLibraryEngine.ts";
import { LibraryMentionService } from "../src/library/mentions.ts";
import { LibraryStorage } from "../src/library/storage.ts";
import { HindsightClient } from "../src/memory/hindsightClient.ts";
import { createServer } from "../src/server.ts";
import type { Installer } from "../src/skills/installer.ts";
import type { SkillsShService } from "../src/skills/skills-sh.ts";
import type { ThreadLaunchRelationReader } from "../src/state/ThreadLaunchRelations.ts";
import { jsonResponse, recordingFetch } from "./helpers.ts";

function makeConfig(overrides: Partial<SidecarConfig> = {}): SidecarConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    t3ServerOrigin: "http://127.0.0.1:5733",
    t3StateDir: "/nonexistent",
    t3DatabasePath: "/nonexistent/statev2.sqlite",
    workbenchDataDir: "/nonexistent-workbench",
    homeDir: "/home/tester",
    magpieBaseUrl: "http://127.0.0.1:3881",
    magpieWebKey: null,
    magpieConfigDir: "/nonexistent-magpie",
    magpieLibraryDir: "/nonexistent-magpie",
    allowedOrigins: [],
    trustedProxyProto: false,
    githubToken: null,
    geminiTestOrigin: null,
    fetchTimeoutMs: 5000,
    ...overrides,
  };
}

function makeFirecrawlJsonOutput(
  markdown: string,
  title = "Clipped Title",
  links: readonly string[] = [],
): FirecrawlCliOutput {
  return {
    stdout: JSON.stringify({
      success: true,
      data: {
        markdown,
        links,
        metadata: {
          title,
          statusCode: 200,
          contentType: "text/html; charset=utf-8",
          engine: "local-fetch",
        },
      },
      source: "local",
    }),
    stderr: "",
    exitCode: 0,
    signal: null,
    timedOut: false,
  };
}

describe("Library clip HTML preprocessing, loopback firecrawl-local & Markdown sanitization", () => {
  test("strips dangerous tags & meta refresh, rewrites Discourse aside quote/onebox, and merges base href", () => {
    const rawHtml = `
      <html>
        <head>
          <meta http-equiv="Refresh" content="0;url=https://evil.example/steal">
          <meta content="1;url=https://evil2.example" http-equiv=' refresh '>
          <base href="/docs/v2/">
          <style>.hidden { display: none; }</style>
          <script>alert("xss")</script>
        </head>
        <body>
          <noscript>enable js</noscript>
          <iframe src="https://evil.example/frame"></iframe>
          <object data="x.swf"></object>
          <embed src="y.swf">
          <aside class="quote no-group" data-username="alice">
            <p>Quoted paragraph</p>
          </aside>
          <aside class="onebox allowlistedgeneric">
            <a href="guide.html">Guide Card</a>
          </aside>
        </body>
      </html>
    `;

    const processed = preprocessClipHtml(rawHtml, "https://linux.do/t/demo/123");

    assert.doesNotMatch(processed, /<script/iu);
    assert.doesNotMatch(processed, /<noscript/iu);
    assert.doesNotMatch(processed, /<iframe/iu);
    assert.doesNotMatch(processed, /<object/iu);
    assert.doesNotMatch(processed, /<embed/iu);
    assert.doesNotMatch(processed, /<style/iu);
    assert.doesNotMatch(processed, /http-equiv\s*=\s*['"]?\s*refresh/iu);

    // Original <base href="/docs/v2/"> resolved against sourceUrl and deduplicated to exactly 1 <base>
    const baseMatches = processed.match(/<base\b[^>]*>/giu) ?? [];
    assert.equal(baseMatches.length, 1);
    assert.ok(baseMatches[0]!.includes('href="https://linux.do/docs/v2/"'));

    // Discourse quote & onebox conversions
    assert.match(processed, /<blockquote\s+data-username="alice">/u);
    assert.match(processed, /<strong>alice<\/strong>:/u);
    assert.match(processed, /<div class="onebox-preserved">/u);
    assert.doesNotMatch(processed, /<aside\b/iu);

    // Fragment without <head> gets wrapped with standard HTML skeleton and <base href>
    const fragment = preprocessClipHtml(
      "<p>Hello <a href='/a'>A</a></p>",
      "https://example.com/p/1",
    );
    assert.match(
      fragment,
      /<!doctype html><html><head><meta charset="utf-8"><base href="https:\/\/example\.com\/p\/1"><\/head><body>/u,
    );

    // Credentialed sourceUrl must not be injected into <base>
    const credHtml = preprocessClipHtml("<p>Hi</p>", "https://user:pass@example.com/secret");
    assert.doesNotMatch(credHtml, /<base\b/iu);
  });

  test("serves HTML on one-shot loopback, forces FIRECRAWL_CLOUD=off + --browser never, scrubs loopback URLs, and degrades cleanly on CLI failure", async () => {
    const cliCalls: FirecrawlHtmlCliInput[] = [];
    let firstFetchStatus = 0;
    let firstFetchBody = "";
    let secondFetchFailedOr404 = false;

    const result = await convertHtmlToMarkdown({
      html: '<article><h1>测试文章</h1><p>内容 <a href="/doc">文档</a></p></article>',
      sourceUrl: "https://docs.example.com/start",
      mode: "full",
      executable: "/fake/firecrawl-local",
      runCli: async (input) => {
        cliCalls.push(input);
        const loopbackUrl = input.args.at(-1)!;
        const parsed = new URL(loopbackUrl);
        assert.equal(parsed.hostname, "127.0.0.1");
        assert.match(parsed.pathname, /^\/[0-9a-f]{32}\.html$/u);

        // First GET succeeds and receives preprocessed HTML with <base href>
        const res1 = await fetch(loopbackUrl);
        firstFetchStatus = res1.status;
        firstFetchBody = await res1.text();

        // Second GET must be rejected (404 or closed server connection refused)
        try {
          const res2 = await fetch(loopbackUrl);
          secondFetchFailedOr404 = res2.status === 404;
        } catch {
          secondFetchFailedOr404 = true;
        }

        return makeFirecrawlJsonOutput(
          `# 测试文章\n\n安全链接 [文档](https://docs.example.com/doc) 与泄露 [内部](${parsed.origin}/leak.html) 和 ![图](${parsed.origin}/pic.png) 及 ${parsed.origin}/raw`,
          "测试文章",
          ["https://docs.example.com/doc", `${parsed.origin}/leak.html`],
        );
      },
    });

    assert.equal(cliCalls.length, 1);
    assert.equal(cliCalls[0]!.executable, "/fake/firecrawl-local");
    assert.equal(cliCalls[0]!.env.FIRECRAWL_CLOUD, "off");
    assert.deepEqual(cliCalls[0]!.args.slice(0, 6), [
      "scrape",
      "--browser",
      "never",
      "--format",
      "markdown,links",
      "--full-page",
    ]);
    assert.ok(!cliCalls[0]!.args.includes("--public-only"));
    assert.equal(firstFetchStatus, 200);
    assert.ok(firstFetchBody.includes('<base href="https://docs.example.com/start">'));
    assert.equal(secondFetchFailedOr404, true);

    assert.equal(result.degraded, false);
    assert.equal(result.warning, null);
    assert.ok(result.markdown.includes("[文档](https://docs.example.com/doc)"));
    assert.ok(result.markdown.includes("内部"));
    assert.doesNotMatch(result.markdown, /127\.0\.0\.1/u);
    assert.deepEqual(result.links, ["https://docs.example.com/doc"]);

    // Degradation test when firecrawl-local binary is missing (ENOENT)
    const degraded = await convertHtmlToMarkdown({
      html: "<h1>降级标题</h1><p>正文段落内容</p>",
      mode: "main",
      executable: "/fake/missing-firecrawl",
      runCli: async () => {
        const err = new Error("spawn ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    assert.equal(degraded.degraded, true);
    assert.ok(degraded.warning && degraded.warning.includes("firecrawl-local"));
    assert.ok(degraded.markdown.includes("# 降级标题"));
    assert.ok(degraded.markdown.includes("正文段落内容"));
  });

  test("sanitizes dangerous tags, javascript/vbscript/data:text/html links, and enforces 2 MiB cap", () => {
    const dirty = [
      "# 标题",
      "",
      "<script>alert(1)</script><iframe src='https://x'></iframe><style>body{}</style><embed src='x'>",
      "危险链接：[点我](javascript:alert(1))、[VB](vbscript:msgbox(1))、[HTML](data:text/html;base64,PHNjcmlwdD4=)",
      "混淆链接：[绕过](java\tscript:alert(2)) 和 <javascript:evil()> 和 ![图](javascript:bad())",
      "保留链接：[官方文档](https://example.com/docs_(v1))",
      "",
      "[badref]: javascript:alert(3)",
      "[goodref]: https://example.com/safe",
    ].join("\n");

    const { markdown, truncated } = sanitizeClipMarkdown(dirty);
    assert.equal(truncated, false);
    assert.doesNotMatch(markdown, /<script|<iframe|<style|<embed/iu);
    assert.doesNotMatch(markdown, /javascript:|vbscript:|data:text\/html/iu);
    assert.ok(markdown.includes("点我"));
    assert.ok(markdown.includes("VB"));
    assert.ok(markdown.includes("HTML"));
    assert.ok(markdown.includes("绕过"));
    assert.ok(markdown.includes("[官方文档](https://example.com/docs_(v1))"));
    assert.ok(markdown.includes("[goodref]: https://example.com/safe"));
    assert.ok(!markdown.includes("[badref]:"));

    // 2 MiB output cap
    const huge = "A".repeat(MAX_CLIP_MARKDOWN_BYTES + 2_048);
    const capped = sanitizeClipMarkdown(huge);
    assert.equal(capped.truncated, true);
    assert.ok(Buffer.byteLength(capped.markdown, "utf8") <= MAX_CLIP_MARKDOWN_BYTES);
  });

  test("strips invisible watermark characters from titles and markdown while preserving compound ZWJ emojis", async () => {
    const watermarkPool = [
      "\u200B",
      "\u200C",
      "\u200D",
      "\u200E",
      "\u200F",
      "\u202A",
      "\u202B",
      "\u202C",
      "\u202D",
      "\u202E",
      "\u2060",
      "\u2061",
      "\u2062",
      "\u2063",
      "\u2064",
      "\uFEFF",
    ];
    let seventyWatermarks = "";
    for (let i = 0; i < 70; i += 1) {
      seventyWatermarks += watermarkPool[i % watermarkPool.length]!;
    }
    assert.equal(seventyWatermarks.length, 70);

    const watermarkedTitle = `架构${seventyWatermarks.slice(0, 35)}设计方案 👨‍💻${seventyWatermarks.slice(35)} - 钉钉文档`;
    assert.equal(stripInvisibleWatermarkChars(watermarkedTitle), "架构设计方案 👨‍💻 - 钉钉文档");
    assert.equal(
      stripInvisibleWatermarkChars("复合表情：👨‍💻 👩‍❤️‍👨 🏳️‍🌈 🧑🏻‍💻 与孤立\u200D零宽\u200B字符"),
      "复合表情：👨‍💻 👩‍❤️‍👨 🏳️‍🌈 🧑🏻‍💻 与孤立零宽字符",
    );

    // extractHtmlTitleFallback cleans watermark chars (including HTML entities) before truncating.
    const fallbackTitle = extractHtmlTitleFallback(
      `<html><head><title>${watermarkedTitle}</title></head><body><h1>忽略</h1></body></html>`,
    );
    assert.equal(fallbackTitle, "架构设计方案 👨‍💻 - 钉钉文档");

    // sanitizeClipMarkdown strips BOM (\uFEFF) around links and watermarks in body while keeping 👨‍💻.
    const dirtyMd = [
      `# 研发\u200B手册 👨‍💻`,
      "",
      `参考 \uFEFF[接口规范](https://docs.example.com/api)\uFEFF 与\u200D隐形\u2060水印。`,
    ].join("\n");
    const sanitized = sanitizeClipMarkdown(dirtyMd);
    assert.equal(
      sanitized.markdown,
      "# 研发手册 👨‍💻\n\n参考 [接口规范](https://docs.example.com/api) 与隐形水印。",
    );

    // stripSiteSuffixForFileName strips "钉钉文档" suffix even when watermarks were present.
    assert.equal(
      stripSiteSuffixForFileName(watermarkedTitle, new URL("https://alidocs.example.com/r/1")),
      "架构设计方案 👨‍💻",
    );

    // LibraryClipService.capture normalizes watermarked title + markdown end-to-end.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-clip-watermark-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      const clip = new LibraryClipService({
        storage,
        runner: {
          triggerIndex: async () => ({ started: true, waited: false }),
        },
        runHtmlCli: async () =>
          makeFirecrawlJsonOutput(
            `正文 \uFEFF[链接](https://docs.example.com/spec)\uFEFF 👨‍💻\u200B`,
            watermarkedTitle,
          ),
      });
      const preview = await clip.capture({
        source: "userscript",
        url: "https://alidocs.example.com/r/doc-1",
        title: watermarkedTitle,
        html: "<article><p>内容</p></article>",
      });
      assert.equal(preview.title, "架构设计方案 👨‍💻 - 钉钉文档");
      assert.equal(preview.fileName, "架构设计方案-👨‍💻.md");
      assert.equal(preview.markdown, "正文 [链接](https://docs.example.com/spec) 👨‍💻");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("runs real firecrawl-local conversion on Discourse HTML when binary is installed on host", async () => {
    const resolved = await resolveFirecrawlExecutable();
    let binaryExists = false;
    if (path.isAbsolute(resolved)) {
      try {
        await fs.access(resolved, fsConstants.X_OK);
        binaryExists = true;
      } catch {
        binaryExists = false;
      }
    }
    if (!binaryExists) {
      return;
    }

    const sampleHtml = `
      <!doctype html>
      <html>
        <head><title>本地资料库剪藏实测 - LINUX DO</title></head>
        <body>
          <article>
            <h1>本地资料库剪藏实测</h1>
            <aside class="quote" data-username="bob"><p>引用楼层内容</p></aside>
            <aside class="onebox"><a href="/t/other/456">关联帖子</a></aside>
            <p>查看 <a href="/t/guide/789">教程</a> 和 <img src="/uploads/demo.png" alt="示意图">。</p>
          </article>
        </body>
      </html>
    `;
    const result = await convertHtmlToMarkdown({
      html: sampleHtml,
      sourceUrl: "https://linux.do/t/demo/123/5",
      mode: "main",
      executable: resolved,
    });
    assert.equal(result.degraded, false);
    assert.ok(result.markdown.includes("引用楼层内容"));
    assert.ok(result.markdown.includes("bob"));
    assert.ok(result.markdown.includes("https://linux.do/t/guide/789"));
    assert.ok(result.markdown.includes("https://linux.do/uploads/demo.png"));
    assert.doesNotMatch(result.markdown, /127\.0\.0\.1/u);
  });
});

describe("LibraryClipService capture, dedup, conflict strategies, TTL & HTTP routes", () => {
  test("normalizes URLs (tracking params + Discourse floor) and strips site suffixes for filenames", () => {
    const discourse = normalizeClipUrl(
      "https://linux.do/t/some-topic/98765/42?utm_source=share&fbclid=xyz&page=2#post_42",
    );
    assert.equal(
      discourse.capturedUrl,
      "https://linux.do/t/some-topic/98765/42?utm_source=share&fbclid=xyz&page=2#post_42",
    );
    assert.equal(discourse.sourceUrl, "https://linux.do/t/some-topic/98765?page=2");

    assert.equal(
      stripSiteSuffixForFileName("如何优雅配置本地知识库 - LINUX DO", discourse.parsed),
      "如何优雅配置本地知识库",
    );
    assert.equal(
      stripSiteSuffixForFileName("HTTP/2 - 性能优化实战", new URL("https://example.com/post")),
      "HTTP/2 - 性能优化实战",
    );
  });

  test("handles plain-text fallback without firecrawl-local and rejects bare URL or empty input with 400", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-clip-plain-"));
    try {
      const storage = new LibraryStorage({ libraryDir: path.join(tmp, "library") });
      let cliCallCount = 0;
      let indexCallCount = 0;
      const clip = new LibraryClipService({
        storage,
        runner: {
          triggerIndex: async () => {
            indexCallCount += 1;
            return { started: true, waited: false };
          },
        },
        runHtmlCli: async () => {
          cliCallCount += 1;
          return makeFirecrawlJsonOutput("# Should not run");
        },
      });

      // Plain text -> no firecrawl-local invoked
      const plainPreview = await clip.capture({
        source: "paste",
        text: "第一段内容\r\n\r\n\r\n第二段内容  ",
      });
      assert.equal(cliCallCount, 0);
      assert.equal(plainPreview.markdown, "第一段内容\n\n第二段内容");
      assert.equal(plainPreview.folder, "");
      assert.equal(plainPreview.title, "网页剪藏");

      const saved = await clip.commit({ captureId: plainPreview.captureId, title: "随手剪藏" });
      assert.equal(saved.ok, true);
      assert.equal(saved.skipped, false);
      assert.equal(saved.indexTriggered, true);
      assert.equal(indexCallCount, 1);

      // Bare URL in plain text -> 400 clip_url_only
      await assert.rejects(
        () => clip.capture({ source: "paste", text: "https://linux.do/t/topic/123" }),
        (err: unknown) =>
          err instanceof SidecarError &&
          err.status === 400 &&
          err.code === "clip_url_only" &&
          err.message.includes("抓取入库"),
      );

      // Bare URL wrapped in HTML link -> 400 clip_url_only
      await assert.rejects(
        () =>
          clip.capture({
            source: "paste",
            html: '<a href="https://linux.do/t/topic/123">https://linux.do/t/topic/123</a>',
          }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 400 && err.code === "clip_url_only",
      );

      // Empty payload -> 400 clip_empty
      await assert.rejects(
        () => clip.capture({ source: "paste", text: "   " }),
        (err: unknown) =>
          err instanceof SidecarError && err.status === 400 && err.code === "clip_empty",
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("detects duplicate source conflicts (sameContent skip / overwrite / save_as_new), enforces TTL, and protects overwriteTextFile against symlinks", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-clip-conflict-"));
    try {
      const libraryDir = path.join(tmp, "library");
      const storage = new LibraryStorage({ libraryDir });
      let nowMs = 1_760_000_000_000;
      let indexTriggers = 0;

      const clip = new LibraryClipService({
        storage,
        runner: {
          triggerIndex: async () => {
            indexTriggers += 1;
            return { started: true, waited: false };
          },
        },
        now: () => nowMs,
        previewTtlMs: 60_000,
        maxPreviewEntries: 3,
        runHtmlCli: async (input) => {
          const res = await fetch(input.args.at(-1)!);
          const html = await res.text();
          const bodyMatch = /<p>([^<]+)<\/p>/u.exec(html);
          const body = bodyMatch?.[1] ?? "默认正文";
          return makeFirecrawlJsonOutput(`# 剪藏测试帖\n\n${body}`, "剪藏测试帖 - LINUX DO");
        },
      });

      // 1. Initial capture & commit
      const first = await clip.capture({
        source: "bookmarklet",
        url: "https://linux.do/t/clip-test/123/1?utm_source=wechat",
        html: "<article><p>第一版正文内容</p></article>",
        postsCaptured: 8,
      });
      assert.equal(first.sourceUrl, "https://linux.do/t/clip-test/123");
      assert.equal(first.capturedUrl, "https://linux.do/t/clip-test/123/1?utm_source=wechat");
      assert.equal(first.folder, "web/linux-do");
      assert.equal(first.fileName, "剪藏测试帖.md");
      assert.equal(first.conflict, null);
      assert.equal(first.postsCaptured, 8);

      const firstCommit = await clip.commit({ captureId: first.captureId });
      assert.equal(firstCommit.entry.path, "web/linux-do/剪藏测试帖.md");
      assert.equal(firstCommit.skipped, false);
      assert.equal(firstCommit.overwritten, false);
      assert.equal(firstCommit.indexTriggered, true);
      assert.equal(indexTriggers, 1);

      const diskFirst = await storage.readFileText(firstCommit.entry.path);
      assert.match(diskFirst.text, /source_url: "https:\/\/linux\.do\/t\/clip-test\/123"/u);
      assert.match(
        diskFirst.text,
        /captured_url: "https:\/\/linux\.do\/t\/clip-test\/123\/1\?utm_source=wechat"/u,
      );
      assert.match(diskFirst.text, /capture_method: "bookmarklet"/u);
      assert.match(diskFirst.text, /trust: web-untrusted/u);
      assert.match(diskFirst.text, /posts_captured: 8/u);

      // 2. Re-capture identical content from a different floor number -> sameContent: true -> skipped
      nowMs += 5_000;
      const sameCap = await clip.capture({
        source: "bookmarklet",
        url: "https://linux.do/t/clip-test/123/29",
        html: "<article><p>第一版正文内容</p></article>",
      });
      assert.deepEqual(sameCap.conflict, {
        existingPath: "web/linux-do/剪藏测试帖.md",
        existingTitle: "剪藏测试帖 - LINUX DO",
        sameContent: true,
      });

      const skippedCommit = await clip.commit({ captureId: sameCap.captureId });
      assert.equal(skippedCommit.skipped, true);
      assert.equal(skippedCommit.overwritten, false);
      assert.equal(skippedCommit.indexTriggered, false);
      assert.equal(skippedCommit.entry.path, "web/linux-do/剪藏测试帖.md");
      assert.equal(indexTriggers, 1);

      // 3. Re-capture updated content -> conflict sameContent: false -> overwrite updates file in place
      nowMs += 5_000;
      const updatedCap = await clip.capture({
        source: "bookmarklet",
        url: "https://linux.do/t/clip-test/123/45",
        html: "<article><p>第二版新增回复内容</p></article>",
        postsCaptured: 15,
      });
      assert.equal(updatedCap.conflict?.existingPath, "web/linux-do/剪藏测试帖.md");
      assert.equal(updatedCap.conflict?.sameContent, false);

      const overwriteCommit = await clip.commit({
        captureId: updatedCap.captureId,
        onConflict: "overwrite",
      });
      assert.equal(overwriteCommit.overwritten, true);
      assert.equal(overwriteCommit.skipped, false);
      assert.equal(overwriteCommit.indexTriggered, true);
      assert.equal(overwriteCommit.entry.path, "web/linux-do/剪藏测试帖.md");
      assert.equal(indexTriggers, 2);

      const diskUpdated = await storage.readFileText("web/linux-do/剪藏测试帖.md");
      assert.ok(diskUpdated.text.includes("第二版新增回复内容"));
      assert.match(diskUpdated.text, /posts_captured: 15/u);

      // 4. Re-capture with updated content -> save_as_new creates deduplicated -2.md
      nowMs += 5_000;
      const saveNewCap = await clip.capture({
        source: "paste",
        url: "https://linux.do/t/clip-test/123",
        html: "<article><p>第三版另存副本</p></article>",
      });
      const saveNewCommit = await clip.commit({
        captureId: saveNewCap.captureId,
        onConflict: "save_as_new",
      });
      assert.equal(saveNewCommit.overwritten, false);
      assert.equal(saveNewCommit.skipped, false);
      assert.equal(saveNewCommit.entry.path, "web/linux-do/剪藏测试帖-2.md");
      assert.equal(indexTriggers, 3);

      // 5. Expired captureId returns clip_expired
      const expCap = await clip.capture({ source: "paste", text: "即将过期的剪藏正文" });
      nowMs += 61_000;
      await assert.rejects(
        () => clip.commit({ captureId: expCap.captureId }),
        (err: unknown) =>
          err instanceof SidecarError && err.code === "clip_expired" && err.status === 404,
      );

      // 6. Capacity eviction (maxPreviewEntries = 3) evicts oldest preview
      const c1 = await clip.capture({ source: "paste", text: "缓存条目一" });
      await clip.capture({ source: "paste", text: "缓存条目二" });
      await clip.capture({ source: "paste", text: "缓存条目三" });
      await clip.capture({ source: "paste", text: "缓存条目四" });
      await assert.rejects(
        () => clip.commit({ captureId: c1.captureId }),
        (err: unknown) => err instanceof SidecarError && err.code === "clip_expired",
      );

      // 7. overwriteTextFile refuses symlinks
      const outside = path.join(tmp, "outside.md");
      await fs.writeFile(outside, "secret", "utf8");
      await fs.symlink(outside, path.join(libraryDir, "link.md"));
      await assert.rejects(
        () => storage.overwriteTextFile("link.md", "hijack"),
        (err: unknown) => err instanceof SidecarError && err.code === "invalid_path",
      );
      assert.equal(await fs.readFile(outside, "utf8"), "secret");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("HTTP /library/capture & /library/capture/commit enforce auth, local env, and 5 MiB vs 64 KiB body limits", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-clip-http-"));
    const wbDir = path.join(tmp, "wb");
    const libraryDir = path.join(wbDir, "library");

    let currentPermissions = ["orchestration:read", "orchestration:operate"];
    const config = makeConfig({ workbenchDataDir: wbDir, libraryDir, homeDir: tmp });
    const localEnvironment = new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() => jsonResponse({ environmentId: "env-local" })).fetch,
      cacheTtlMs: 10,
    });
    const auth = new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch((req) => {
        if (!req.headers.cookie?.includes("t3_session=ok")) {
          return jsonResponse({ authenticated: false }, 401);
        }
        return jsonResponse({
          authenticated: true,
          permissions: currentPermissions,
        });
      }).fetch,
    });

    const storage = new LibraryStorage({ libraryDir });
    const hindsight = new HindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      homeDir: tmp,
      fetchImpl: recordingFetch((req) => {
        if (req.url.endsWith("/documents") || req.url.includes("/documents?")) {
          return jsonResponse({ documents: [], total: 0 });
        }
        if (req.url.includes("/ingest")) {
          return jsonResponse({
            document_ids: [],
            operation_ids: [],
            unchanged_document_ids: [],
          });
        }
        return jsonResponse({
          bank_id: "workbench-library",
          document_count: 0,
          passage_count: 0,
          ready_count: 0,
          pending_count: 0,
          failed_count: 0,
          documents_by_media_type: {},
          last_document_at: null,
        });
      }).fetch,
    });
    const runner = new HindsightLibraryEngine({
      storage,
      hindsight,
    });
    const firecrawl = new FirecrawlService({ executable: "/fake/firecrawl-local" });
    const crawl = new LibraryCrawlService({ storage, runner, firecrawl });
    const mentions = new LibraryMentionService({ storage });
    const clip = new LibraryClipService({
      storage,
      runner,
      firecrawl,
      runHtmlCli: async () =>
        makeFirecrawlJsonOutput("# 路由剪藏\n\n通过接口剪藏的正文内容。", "路由剪藏"),
    });

    const server = createServer({
      config,
      skills: { search: async () => ({ query: "", items: [] }) } as unknown as SkillsShService,
      installer: {} as unknown as Installer,
      auth,
      localEnvironment,
      threadLaunchRelations: {
        listForThread: async () => ({ launched: [], launchedBy: null }),
      } as unknown as ThreadLaunchRelationReader,
      firecrawl,
      library: { storage, runner, crawl, mentions, clip },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;
    const authedHeaders = {
      cookie: "t3_session=ok",
      origin: baseUrl,
      "content-type": "application/json",
    };

    try {
      // 1. Unauthenticated -> 401
      const unauthRes = await fetch(`${baseUrl}/api/workbench/library/capture`, {
        method: "POST",
        headers: { origin: baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ environmentId: "env-local", source: "paste", text: "正文" }),
      });
      assert.equal(unauthRes.status, 401);

      // 2. Missing operate permission -> 403
      currentPermissions = ["orchestration:read"];
      const readOnlyRes = await fetch(`${baseUrl}/api/workbench/library/capture`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ environmentId: "env-local", source: "paste", text: "正文" }),
      });
      assert.equal(readOnlyRes.status, 403);
      currentPermissions = ["orchestration:read", "orchestration:operate"];

      // 3. Non-local environmentId -> 400 not_local_environment
      const remoteEnvRes = await fetch(`${baseUrl}/api/workbench/library/capture`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ environmentId: "env-remote", source: "paste", text: "正文" }),
      });
      assert.equal(remoteEnvRes.status, 400);
      const remoteEnvBody = (await remoteEnvRes.json()) as { error?: { code?: string } };
      assert.equal(remoteEnvBody.error?.code, "not_local_environment");

      // 4. Large HTML (> 64 KiB, < 4 MiB) is accepted on /library/capture
      const largeHtml = `<article><h1>大文档</h1><p>${"测试内容".repeat(25_000)}</p></article>`;
      assert.ok(Buffer.byteLength(largeHtml, "utf8") > 100 * 1024);
      const captureRes = await fetch(`${baseUrl}/api/workbench/library/capture`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "paste",
          url: "https://example.com/large",
          html: largeHtml,
        }),
      });
      assert.equal(captureRes.status, 200);
      const captureBody = (await captureRes.json()) as {
        captureId: string;
        title: string;
        folder: string;
        markdown: string;
      };
      assert.equal(captureBody.title, "路由剪藏");
      assert.equal(captureBody.folder, "web/example-com");

      // 5. Commit saves file and returns serialized entry
      const commitRes = await fetch(`${baseUrl}/api/workbench/library/capture/commit`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          captureId: captureBody.captureId,
          folder: "clips",
          title: "HTTP 剪藏文档",
        }),
      });
      assert.equal(commitRes.status, 200);
      const commitBody = (await commitRes.json()) as {
        ok: boolean;
        entry: { path: string; name: string; folder: string };
        skipped: boolean;
        overwritten: boolean;
        indexTriggered: boolean;
      };
      assert.equal(commitBody.ok, true);
      assert.equal(commitBody.entry.path, "clips/HTTP-剪藏文档.md");
      assert.equal(commitBody.skipped, false);
      assert.equal(commitBody.overwritten, false);
      assert.equal(commitBody.indexTriggered, true);

      // 6. HTML > 4 MiB rejected with 413 payload_too_large
      const overHtmlRes = await fetch(`${baseUrl}/api/workbench/library/capture`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "paste",
          html: "x".repeat(MAX_CLIP_HTML_BYTES + 1024),
        }),
      });
      assert.equal(overHtmlRes.status, 413);

      // 7. Total JSON body > 5 MiB rejected with 413 body_too_large
      const overBodyRes = await fetch(`${baseUrl}/api/workbench/library/capture`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          source: "paste",
          html: "a".repeat(5 * 1024 * 1024 + 2048),
        }),
      });
      assert.equal(overBodyRes.status, 413);

      // 8. /library/capture/commit still keeps the 64 KiB JSON limit
      const overCommitRes = await fetch(`${baseUrl}/api/workbench/library/capture/commit`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          environmentId: "env-local",
          captureId: "x",
          title: "b".repeat(70 * 1024),
        }),
      });
      assert.equal(overCommitRes.status, 413);
    } finally {
      crawl.dispose();
      runner.dispose();
      await runner.waitForIdle();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Library clip token store, userscript generator, and scoped external routes", () => {
  test("LibraryClipTokenStore rotates, caches, clears, verifies constant-time Bearer headers, and registers secrets with Logger", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-clip-token-"));
    try {
      const secrets = new SecretStore(tmp);
      const logger = new Logger(tmp);
      const store = new LibraryClipTokenStore({ secrets, logger });

      assert.deepEqual(await store.getStatus(), { configured: false, masked: null });
      assert.equal(await store.readToken(), null);
      assert.equal(await store.verifyBearerHeader("Bearer t3clip_anything"), false);

      const rotated1 = await store.rotate();
      assert.equal(rotated1.configured, true);
      assert.ok(rotated1.masked && rotated1.masked.startsWith("••••"));

      const token1 = await store.readToken();
      assert.ok(token1 && token1.startsWith("t3clip_"));
      assert.equal(await store.verifyBearerHeader(`Bearer ${token1}`), true);
      assert.equal(await store.verifyBearerHeader(`bearer ${token1}`), true);
      assert.equal(await store.verifyBearerHeader(`Bearer ${token1}x`), false);
      assert.equal(await store.verifyBearerHeader(token1), false);
      assert.equal(await store.verifyBearerHeader(undefined), false);

      // Secret file stored with 0600 permissions inside secrets/
      const secretFile = path.join(tmp, "secrets", "library-clip-token.secret");
      const stat = await fs.stat(secretFile);
      assert.equal(stat.mode & 0o777, 0o600);

      // Logger redacts the registered clip token
      await logger.info("clip_token_probe", { raw: `leaked ${token1}` });
      await logger.close();
      const logContent = await fs.readFile(path.join(tmp, "logs", "workbench.log"), "utf8");
      assert.ok(!logContent.includes(token1));

      // Rotate replaces cached token and invalidates the previous one
      const rotated2 = await store.rotate();
      assert.equal(rotated2.configured, true);
      const token2 = await store.readToken();
      assert.ok(token2 && token2 !== token1);
      assert.equal(await store.verifyBearerHeader(`Bearer ${token1}`), false);
      assert.equal(await store.verifyBearerHeader(`Bearer ${token2}`), true);

      // Fresh instance loads persisted token from disk
      const freshStore = new LibraryClipTokenStore({ secrets });
      assert.equal(await freshStore.verifyBearerHeader(`Bearer ${token2}`), true);

      // Clear removes secret and invalidates verification
      const cleared = await store.clear();
      assert.deepEqual(cleared, { configured: false, masked: null });
      assert.equal(await store.readToken(), null);
      assert.equal(await store.verifyBearerHeader(`Bearer ${token2}`), false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("buildLibraryClipperUserscript emits valid metadata, closed Shadow DOM, zero innerHTML, and parses as valid JS", () => {
    const script = buildLibraryClipperUserscript({
      origin: "https://t3.example.com/",
      token: "t3clip_test_token_0123456789abcdef",
    });

    assert.match(script, /^\/\/ ==UserScript==/u);
    assert.match(script, /\/\/ @name\s+T3 资料库网页剪藏/u);
    assert.match(script, /\/\/ @namespace\s+https:\/\/t3\.example\.com\//u);
    assert.match(script, /\/\/ @version\s+1\.3\.1/u);
    assert.match(script, /\/\/ @match\s+http:\/\/\*\/\*/u);
    assert.match(script, /\/\/ @match\s+https:\/\/\*\/\*/u);
    assert.match(script, /\/\/ @exclude\s+https:\/\/t3\.example\.com\/\*/u);
    assert.match(script, /\/\/ @grant\s+GM_xmlhttpRequest/u);
    assert.match(script, /\/\/ @grant\s+GM\.xmlHttpRequest/u);
    assert.match(script, /\/\/ @grant\s+GM_registerMenuCommand/u);
    assert.match(script, /\/\/ @grant\s+GM\.registerMenuCommand/u);
    assert.match(script, /\/\/ @grant\s+GM_getValue/u);
    assert.match(script, /\/\/ @grant\s+GM\.getValue/u);
    assert.match(script, /\/\/ @grant\s+GM_setValue/u);
    assert.match(script, /\/\/ @grant\s+GM\.setValue/u);
    assert.match(script, /\/\/ @connect\s+t3\.example\.com/u);
    assert.match(script, /\/\/ @run-at\s+document-idle/u);
    assert.match(script, /\/\/ @noframes/u);

    assert.ok(script.includes('attachShadow({ mode: "closed" })'));
    assert.ok(!script.includes("innerHTML"));
    assert.ok(script.includes("/api/workbench/library/ext/capture"));
    assert.ok(script.includes("/api/workbench/library/ext/folders"));
    assert.ok(script.includes("/api/workbench/library/ext/commit"));
    assert.ok(script.includes("t3_clip_hide_fab"));
    assert.ok(script.includes("function stripInvisibleWatermarkChars(value)"));
    assert.ok(script.includes("function collectAccessibleDocuments(rootDoc, maxDepth)"));
    assert.ok(script.includes("function pickContentRootInDoc(doc)"));
    assert.ok(script.includes("function findScrollContainer(targetEl, targetDoc)"));
    assert.ok(script.includes("function findBlockListRoot(targetEl, scrollContainer)"));
    assert.ok(script.includes("function resolveSnapshotForMode(targetMode)"));
    assert.ok(script.includes("重选区域"));
    assert.ok(script.includes("滚动采全"));
    assert.ok(script.includes("点选内容区"));
    assert.ok(script.includes("扩大一层"));
    assert.ok(script.includes("缩小一层"));
    assert.ok(!script.includes("加入选区"));
    assert.ok(!script.includes("移出选区"));
    assert.ok(script.includes("清空"));
    assert.ok(script.includes("t3-picker-selected"));
    assert.ok(script.includes("data-t3-picked-block"));
    assert.ok(script.includes("已选区域"));
    assert.ok(script.includes("个模块"));
    assert.ok(script.includes("停止并预览"));

    // Syntax check via JS parser
    const parsed = new Function(script);
    assert.equal(typeof parsed, "function");

    // Rejects invalid origins & tokens
    assert.throws(
      () =>
        buildLibraryClipperUserscript({
          origin: "javascript:alert(1)",
          token: "t3clip_test_token_0123456789abcdef",
        }),
      (err: unknown) => err instanceof SidecarError && err.status === 400,
    );
    assert.throws(
      () =>
        buildLibraryClipperUserscript({
          origin: "https://t3.example.com/subpath",
          token: "t3clip_test_token_0123456789abcdef",
        }),
      (err: unknown) => err instanceof SidecarError && err.status === 400,
    );
    assert.throws(
      () =>
        buildLibraryClipperUserscript({
          origin: "https://t3.example.com",
          token: "short",
        }),
      (err: unknown) => err instanceof SidecarError && err.status === 400,
    );
  });

  test("session token/userscript routes and bearer /ext/* routes enforce strict auth, origin trust, and scope isolation", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-clip-ext-"));
    const wbDir = path.join(tmp, "wb");
    const libraryDir = path.join(wbDir, "library");

    let currentPermissions = ["orchestration:read", "orchestration:operate"];
    const config = makeConfig({
      workbenchDataDir: wbDir,
      libraryDir,
      homeDir: tmp,
      allowedOrigins: ["https://t3.example.com"],
      trustedProxyProto: true,
    });
    const localEnvironment = new LocalEnvironmentResolver({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch(() => jsonResponse({ environmentId: "env-local" })).fetch,
      cacheTtlMs: 10,
    });
    const auth = new SessionAuthenticator({
      origin: config.t3ServerOrigin,
      fetchImpl: recordingFetch((req) => {
        if (!req.headers.cookie?.includes("t3_session=ok")) {
          return jsonResponse({ authenticated: false }, 401);
        }
        return jsonResponse({
          authenticated: true,
          permissions: currentPermissions,
        });
      }).fetch,
    });

    const secrets = new SecretStore(wbDir);
    const logger = new Logger(wbDir);
    const settingsStore = new WorkbenchSettingsStore(wbDir);
    const clipToken = new LibraryClipTokenStore({ secrets, logger });
    const storage = new LibraryStorage({ libraryDir });
    await storage.createFolder("guides");
    await storage.createFolder("web/linux-do");
    const hindsight = new HindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      homeDir: tmp,
      fetchImpl: recordingFetch((req) => {
        if (req.url.endsWith("/documents") || req.url.includes("/documents?")) {
          return jsonResponse({ documents: [], total: 0 });
        }
        if (req.url.includes("/ingest")) {
          return jsonResponse({
            document_ids: [],
            operation_ids: [],
            unchanged_document_ids: [],
          });
        }
        return jsonResponse({
          bank_id: "workbench-library",
          document_count: 0,
          passage_count: 0,
          ready_count: 0,
          pending_count: 0,
          failed_count: 0,
          documents_by_media_type: {},
          last_document_at: null,
        });
      }).fetch,
    });
    const runner = new HindsightLibraryEngine({
      storage,
      hindsight,
    });
    const firecrawl = new FirecrawlService({ executable: "/fake/firecrawl-local" });
    const crawl = new LibraryCrawlService({ storage, runner, firecrawl });
    const mentions = new LibraryMentionService({ storage });
    const clip = new LibraryClipService({
      storage,
      runner,
      firecrawl,
      runHtmlCli: async () =>
        makeFirecrawlJsonOutput("# 脚本剪藏实测\n\n从外部网页提交的正文。", "脚本剪藏实测"),
    });

    const server = createServer({
      config,
      skills: { search: async () => ({ query: "", items: [] }) } as unknown as SkillsShService,
      installer: {} as unknown as Installer,
      auth,
      localEnvironment,
      settingsStore,
      threadLaunchRelations: {
        listForThread: async () => ({ launched: [], launchedBy: null }),
      } as unknown as ThreadLaunchRelationReader,
      firecrawl,
      library: { storage, runner, crawl, mentions, clip, clipToken },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;
    const authedJsonHeaders = {
      cookie: "t3_session=ok",
      origin: baseUrl,
      "content-type": "application/json",
    };

    try {
      // 1. Initial status is unconfigured; script endpoints return 409 clip_token_not_configured
      const statusRes0 = await fetch(
        `${baseUrl}/api/workbench/library/clip-token?environmentId=env-local`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(statusRes0.status, 200);
      assert.equal(statusRes0.headers.get("cache-control"), "no-store");
      assert.deepEqual(await statusRes0.json(), { ok: true, configured: false, masked: null });

      const unconfScriptRes = await fetch(`${baseUrl}/api/workbench/library/clipper-script`, {
        method: "POST",
        headers: authedJsonHeaders,
        body: JSON.stringify({ environmentId: "env-local" }),
      });
      assert.equal(unconfScriptRes.status, 409);
      assert.equal(
        ((await unconfScriptRes.json()) as { error?: { code?: string } }).error?.code,
        "clip_token_not_configured",
      );

      const unconfUserJsRes = await fetch(
        `${baseUrl}/api/workbench/library/clipper.user.js?environmentId=env-local`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(unconfUserJsRes.status, 409);

      // 2. Read-only permission cannot read/rotate clip token or fetch userscript
      currentPermissions = ["orchestration:read"];
      const readOnlyTokenRes = await fetch(
        `${baseUrl}/api/workbench/library/clip-token?environmentId=env-local`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(readOnlyTokenRes.status, 403);
      currentPermissions = ["orchestration:read", "orchestration:operate"];

      // 3. Rotate generates token
      const rotateRes = await fetch(`${baseUrl}/api/workbench/library/clip-token/rotate`, {
        method: "POST",
        headers: authedJsonHeaders,
        body: JSON.stringify({ environmentId: "env-local" }),
      });
      assert.equal(rotateRes.status, 200);
      assert.equal(rotateRes.headers.get("cache-control"), "no-store");
      const rotateBody = (await rotateRes.json()) as {
        ok: boolean;
        configured: boolean;
        masked: string | null;
      };
      assert.equal(rotateBody.ok, true);
      assert.equal(rotateBody.configured, true);
      assert.ok(rotateBody.masked && rotateBody.masked.startsWith("••••"));

      const rawToken = await clipToken.readToken();
      assert.ok(rawToken && rawToken.startsWith("t3clip_"));

      // 4. POST /clipper-script returns script bound to trusted origin and refuses untrusted origin
      const scriptRes = await fetch(`${baseUrl}/api/workbench/library/clipper-script`, {
        method: "POST",
        headers: {
          cookie: "t3_session=ok",
          origin: "https://t3.example.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ environmentId: "env-local" }),
      });
      assert.equal(scriptRes.status, 200);
      assert.equal(scriptRes.headers.get("cache-control"), "no-store");
      const scriptBody = (await scriptRes.json()) as {
        ok: boolean;
        filename: string;
        script: string;
        masked: string | null;
      };
      assert.equal(scriptBody.filename, "t3-library-clipper.user.js");
      assert.ok(scriptBody.script.includes("@connect      t3.example.com"));
      assert.ok(scriptBody.script.includes(rawToken));
      assert.equal(typeof new Function(scriptBody.script), "function");

      const evilOriginScriptRes = await fetch(`${baseUrl}/api/workbench/library/clipper-script`, {
        method: "POST",
        headers: authedJsonHeaders,
        body: JSON.stringify({ environmentId: "env-local", origin: "https://evil.example" }),
      });
      assert.equal(evilOriginScriptRes.status, 403);

      // 5. GET /clipper.user.js enforces cookie, origin/sec-fetch-site, derives trusted proxy origin, and sets no-store
      const noCookieUserJs = await fetch(
        `${baseUrl}/api/workbench/library/clipper.user.js?environmentId=env-local`,
      );
      assert.equal(noCookieUserJs.status, 401);

      const crossSiteUserJs = await fetch(
        `${baseUrl}/api/workbench/library/clipper.user.js?environmentId=env-local`,
        {
          headers: {
            cookie: "t3_session=ok",
            "sec-fetch-site": "cross-site",
          },
        },
      );
      assert.equal(crossSiteUserJs.status, 403);

      const proxyUserJs = await fetch(
        `${baseUrl}/api/workbench/library/clipper.user.js?environmentId=env-local`,
        {
          headers: {
            cookie: "t3_session=ok",
            "x-forwarded-host": "t3.example.com",
            "x-forwarded-proto": "https",
          },
        },
      );
      assert.equal(proxyUserJs.status, 200);
      assert.equal(
        proxyUserJs.headers.get("content-type"),
        "application/javascript; charset=utf-8",
      );
      assert.equal(proxyUserJs.headers.get("cache-control"), "no-store");
      assert.equal(proxyUserJs.headers.get("x-content-type-options"), "nosniff");
      assert.equal(
        proxyUserJs.headers.get("content-disposition"),
        'inline; filename="t3-library-clipper.user.js"',
      );
      const proxyJsText = await proxyUserJs.text();
      assert.ok(proxyJsText.includes("// @exclude      https://t3.example.com/*"));
      assert.ok(proxyJsText.includes("// @connect      t3.example.com"));

      const downloadUserJs = await fetch(
        `${baseUrl}/api/workbench/library/clipper.user.js?environmentId=env-local&download=1`,
        { headers: { cookie: "t3_session=ok" } },
      );
      assert.equal(downloadUserJs.status, 200);
      assert.equal(
        downloadUserJs.headers.get("content-disposition"),
        'attachment; filename="t3-library-clipper.user.js"',
      );

      // 6. External Bearer routes reject missing token, invalid token, AND cookie-only requests!
      const extNoAuth = await fetch(`${baseUrl}/api/workbench/library/ext/folders`);
      assert.equal(extNoAuth.status, 401);
      assert.equal(extNoAuth.headers.get("cache-control"), "no-store");

      const extCookieOnly = await fetch(`${baseUrl}/api/workbench/library/ext/folders`, {
        headers: { cookie: "t3_session=ok", origin: baseUrl },
      });
      assert.equal(extCookieOnly.status, 401);
      assert.equal(
        ((await extCookieOnly.json()) as { error?: { code?: string } }).error?.code,
        "clip_token_invalid",
      );

      const extBadBearer = await fetch(`${baseUrl}/api/workbench/library/ext/folders`, {
        headers: { authorization: "Bearer t3clip_wrong_token" },
      });
      assert.equal(extBadBearer.status, 401);

      // 7. External Bearer routes SUCCEED with valid Bearer token without Cookie/Origin and even with cross-site Origin
      const extFoldersRes = await fetch(`${baseUrl}/api/workbench/library/ext/folders`, {
        headers: {
          authorization: `Bearer ${rawToken}`,
          origin: "https://linux.do",
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(extFoldersRes.status, 200);
      assert.equal(extFoldersRes.headers.get("cache-control"), "no-store");
      const extFoldersBody = (await extFoldersRes.json()) as {
        ok: boolean;
        folders: Array<{ path: string; name: string; fileCount: number }>;
      };
      assert.equal(extFoldersBody.ok, true);
      assert.ok(extFoldersBody.folders.some((f) => f.path === "guides"));
      assert.ok(extFoldersBody.folders.some((f) => f.path === "web/linux-do"));

      const extCaptureRes = await fetch(`${baseUrl}/api/workbench/library/ext/capture`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "userscript",
          url: "https://linux.do/t/userscript-demo/888",
          title: "脚本剪藏实测",
          html: "<article><h1>脚本剪藏实测</h1><p>从外部网页提交的正文。</p></article>",
          mode: "main",
        }),
      });
      assert.equal(extCaptureRes.status, 200);
      const extCaptureBody = (await extCaptureRes.json()) as {
        captureId: string;
        title: string;
        folder: string;
      };
      assert.equal(extCaptureBody.title, "脚本剪藏实测");
      assert.equal(extCaptureBody.folder, "web/linux-do");

      const extCommitRes = await fetch(`${baseUrl}/api/workbench/library/ext/commit`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          captureId: extCaptureBody.captureId,
          folder: "guides",
          title: "脚本剪藏入库文档",
        }),
      });
      assert.equal(extCommitRes.status, 200);
      const extCommitBody = (await extCommitRes.json()) as {
        ok: boolean;
        entry: { path: string };
        indexTriggered: boolean;
      };
      assert.equal(extCommitBody.ok, true);
      assert.equal(extCommitBody.entry.path, "guides/脚本剪藏入库文档.md");
      assert.equal(extCommitBody.indexTriggered, true);

      const savedDoc = await storage.readFileText("guides/脚本剪藏入库文档.md");
      assert.match(savedDoc.text, /capture_method: "userscript"/u);

      // 8. Scope isolation: valid clip Bearer token is REJECTED on non-/ext/ library and settings routes
      const bearerOnTree = await fetch(
        `${baseUrl}/api/workbench/library/tree?environmentId=env-local`,
        { headers: { authorization: `Bearer ${rawToken}` } },
      );
      assert.equal(bearerOnTree.status, 401);

      const bearerOnDeleteFile = await fetch(
        `${baseUrl}/api/workbench/library/file?environmentId=env-local&path=${encodeURIComponent("guides/脚本剪藏入库文档.md")}`,
        { method: "DELETE", headers: { authorization: `Bearer ${rawToken}`, origin: baseUrl } },
      );
      assert.equal(bearerOnDeleteFile.status, 401);

      const bearerOnSettings = await fetch(
        `${baseUrl}/api/workbench/settings?environmentId=env-local`,
        { headers: { authorization: `Bearer ${rawToken}` } },
      );
      assert.equal(bearerOnSettings.status, 401);

      const bearerOnClipToken = await fetch(
        `${baseUrl}/api/workbench/library/clip-token?environmentId=env-local`,
        { headers: { authorization: `Bearer ${rawToken}` } },
      );
      assert.equal(bearerOnClipToken.status, 401);

      // 9. DELETE /clip-token revokes token immediately
      const revokeRes = await fetch(
        `${baseUrl}/api/workbench/library/clip-token?environmentId=env-local`,
        { method: "DELETE", headers: { cookie: "t3_session=ok", origin: baseUrl } },
      );
      assert.equal(revokeRes.status, 200);
      assert.deepEqual(await revokeRes.json(), { ok: true, configured: false, masked: null });

      const extAfterRevoke = await fetch(`${baseUrl}/api/workbench/library/ext/folders`, {
        headers: { authorization: `Bearer ${rawToken}` },
      });
      assert.equal(extAfterRevoke.status, 401);
    } finally {
      crawl.dispose();
      runner.dispose();
      await runner.waitForIdle();
      await logger.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
