export type ClipperGuidePlatform = "ipad" | "desktop";

export const CLIPPER_GUIDE_DISMISSED_STORAGE_KEY = "t3code:library:clipper-guide-dismissed";

export function detectClipperGuidePlatform(nav?: {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
}): ClipperGuidePlatform {
  const target = nav ?? (typeof navigator !== "undefined" ? navigator : undefined);
  if (!target) return "desktop";
  const ua = typeof target.userAgent === "string" ? target.userAgent : "";
  const platform = typeof target.platform === "string" ? target.platform : "";
  const maxTouchPoints = typeof target.maxTouchPoints === "number" ? target.maxTouchPoints : 0;

  if (/iPad|iPhone|iPod/i.test(ua)) return "ipad";
  if ((platform === "MacIntel" || /Macintosh/i.test(ua)) && maxTouchPoints > 1) {
    return "ipad";
  }
  return "desktop";
}

export function readClipperGuideDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(CLIPPER_GUIDE_DISMISSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeClipperGuideDismissed(dismissed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (dismissed) {
      window.localStorage.setItem(CLIPPER_GUIDE_DISMISSED_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(CLIPPER_GUIDE_DISMISSED_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}
