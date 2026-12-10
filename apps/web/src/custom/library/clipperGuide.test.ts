import { describe, expect, it } from "vite-plus/test";

import { buildLibraryClipBookmarklet } from "./clipBookmarklet";
import { detectClipperGuidePlatform } from "./clipperGuide";

describe("detectClipperGuidePlatform", () => {
  it("detects iPadOS desktop-class Safari via MacIntel + maxTouchPoints > 1", () => {
    expect(
      detectClipperGuidePlatform({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe("ipad");
  });

  it("detects explicit iPad and iPhone user agents", () => {
    expect(
      detectClipperGuidePlatform({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
      }),
    ).toBe("ipad");
    expect(
      detectClipperGuidePlatform({
        userAgent: "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15",
        platform: "iPad",
        maxTouchPoints: 5,
      }),
    ).toBe("ipad");
  });

  it("detects desktop browsers when maxTouchPoints <= 1", () => {
    expect(
      detectClipperGuidePlatform({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toBe("desktop");
    expect(
      detectClipperGuidePlatform({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0.0.0 Safari/537.36",
        platform: "Win32",
        maxTouchPoints: 0,
      }),
    ).toBe("desktop");
  });
});

describe("buildLibraryClipBookmarklet popup and iframe enhancements", () => {
  it("appends clipPopup=1 and opens a centered desktop popup with mobile _blank fallback", () => {
    const href = buildLibraryClipBookmarklet("https://t3.example.com");
    expect(href.startsWith("javascript:(function(){")).toBe(true);
    expect(href).toContain("/library?clip=1&clipNonce=");
    expect(href).toContain("&clipPopup=1");
    expect(href).toContain("t3_library_clip");
    expect(href).toContain("width=");
    expect(href).toContain("height=");
    expect(href).toContain("'_blank'");
    expect(href).toContain("querySelectorAll('article')");

    // Generated script body parses cleanly as JavaScript.
    const body = href.slice("javascript:".length);
    expect(() => new Function(body)).not.toThrow();
  });

  it("includes generic same-origin iframe traversal, baseURI resolution, and watermark stripping", () => {
    const href = buildLibraryClipBookmarklet("https://t3.example.com");
    expect(href).toContain("querySelectorAll('iframe')");
    expect(href).toContain("contentDocument");
    expect(href).toContain("contentWindow");
    expect(href).toContain("defaultView");
    expect(href).toContain("baseURI");
    expect(href).toContain("getComputedStyle");
    expect(href).toContain("Extended_Pictographic");
    expect(href).toContain("\\uFEFF");
    expect(href).toContain("data-placeholder");

    const body = href.slice("javascript:".length);
    expect(() => new Function(body)).not.toThrow();
  });
});
