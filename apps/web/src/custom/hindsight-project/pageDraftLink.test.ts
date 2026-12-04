import { describe, expect, it } from "vite-plus/test";

import { parseHindsightPageDraftLink } from "./pageDraftLink";

describe("parseHindsightPageDraftLink", () => {
  it("parses valid draft links", () => {
    expect(parseHindsightPageDraftLink("t3-hindsight-draft://draft-20261204-video")).toEqual({
      kind: "draft",
      draftId: "draft-20261204-video",
    });
    expect(parseHindsightPageDraftLink("T3-HINDSIGHT-DRAFT://A1_b-2")).toEqual({
      kind: "draft",
      draftId: "A1_b-2",
    });
  });

  it("parses valid page links with URL-encoded bankId and pageId", () => {
    expect(
      parseHindsightPageDraftLink(
        `t3-hindsight-page://${encodeURIComponent("主工作区")}/${encodeURIComponent("kp-video-1")}`,
      ),
    ).toEqual({
      kind: "page",
      bankId: "主工作区",
      pageId: "kp-video-1",
    });
    expect(
      parseHindsightPageDraftLink(
        `t3-hindsight-page://${encodeURIComponent("coding-agent::suite")}/kp-1234`,
      ),
    ).toEqual({
      kind: "page",
      bankId: "coding-agent::suite",
      pageId: "kp-1234",
    });
  });

  it("rejects path traversal and malformed draft links", () => {
    const invalid = [
      "",
      "https://example.com/draft-1234",
      "t3-thread://thread-1",
      "t3-hindsight-draft://",
      "t3-hindsight-draft://abc",
      "t3-hindsight-draft://-leading-dash",
      "t3-hindsight-draft://../etc/passwd",
      "t3-hindsight-draft://foo/bar",
      "t3-hindsight-draft://%2e%2e%2fsecret",
      "t3-hindsight-draft://draft-1234?x=1",
      "t3-hindsight-draft://draft-1234#frag",
      `t3-hindsight-draft://${"a".repeat(81)}`,
    ];
    for (const href of invalid) {
      expect(parseHindsightPageDraftLink(href)).toBeNull();
    }
  });

  it("rejects malformed or path-traversal page links", () => {
    const invalid = [
      "t3-hindsight-page://",
      "t3-hindsight-page://only-bank",
      "t3-hindsight-page://bank/",
      "t3-hindsight-page:///page-1",
      "t3-hindsight-page://bank/page/extra",
      "t3-hindsight-page://..%2Fbank/page-1",
      "t3-hindsight-page://bank/..",
      "t3-hindsight-page://bank/%2e%2e",
      "t3-hindsight-page://bank/%ZZ",
      "t3-hindsight-page://bank/page?foo=1",
      "t3-hindsight-page://bank/page#top",
    ];
    for (const href of invalid) {
      expect(parseHindsightPageDraftLink(href)).toBeNull();
    }
  });
});

describe("resolveHindsightPageDraftLinkFromAnchor", () => {
  it("recovers sanitized draft and page links from markdown source offsets", () => {
    const src =
      '点击 [预览并新建：工具（v2）](t3-hindsight-draft://draft-20261204-video "草稿") 或 <t3-hindsight-page://bank-1/kp-9>';
    const firstStart = src.indexOf("[");
    const firstEnd = src.indexOf(")") + 1;
    expect(
      parseHindsightPageDraftLink(
        undefined,
        { start: { offset: firstStart }, end: { offset: firstEnd } },
        src,
      ),
    ).toEqual({ kind: "draft", draftId: "draft-20261204-video" });

    const secondStart = src.indexOf("<");
    const secondEnd = src.indexOf(">") + 1;
    expect(
      parseHindsightPageDraftLink(
        undefined,
        { start: { offset: secondStart }, end: { offset: secondEnd } },
        src,
      ),
    ).toEqual({ kind: "page", bankId: "bank-1", pageId: "kp-9" });
  });

  it("ignores non-hindsight links even when href is absent", () => {
    const src = "[evil](javascript:alert(1))";
    expect(
      parseHindsightPageDraftLink(
        undefined,
        { start: { offset: 0 }, end: { offset: src.length } },
        src,
      ),
    ).toBeNull();
  });
});
