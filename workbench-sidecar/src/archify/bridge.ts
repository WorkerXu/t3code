import { SidecarError } from "../errors.ts";
import type { ArchifyKind } from "./types.ts";

export const BRIDGE_TOKEN_RE = /^[0-9a-f-]{36}$/iu;

/**
 * Stage 0 Chromium-verified CSP for srcDoc iframe (`sandbox="allow-scripts allow-downloads allow-modals"`).
 */
export const ARCHIFY_VIEWER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none';";

export function validateBridgeToken(token: string): string {
  if (typeof token !== "string" || !BRIDGE_TOKEN_RE.test(token)) {
    throw new SidecarError("invalid_request", '"bridgeToken" must match /^[0-9a-f-]{36}$/i.', 400);
  }
  return token;
}

export function serializeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

function injectHtmlAttributes(
  html: string,
  attrs: ReadonlyArray<readonly [string, string]>,
): string {
  return html.replace(/<html\b([^>]*)>/iu, (_full, rawAttrs: string) => {
    let updated = rawAttrs;
    for (const [name, value] of attrs) {
      const attrRe = new RegExp(`\\b${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)`, "iu");
      if (attrRe.test(updated)) {
        updated = updated.replace(attrRe, `${name}="${value}"`);
      } else {
        updated = `${updated} ${name}="${value}"`;
      }
    }
    return `<html${updated}>`;
  });
}

function injectCspMetaTag(html: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${ARCHIFY_VIEWER_CSP}">`;
  const headMatch = /<head\b[^>]*>/iu.exec(html);
  if (headMatch && headMatch.index !== undefined) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertAt)}\n  ${cspMeta}${html.slice(insertAt)}`;
  }
  return `${cspMeta}\n${html}`;
}

export interface InjectArchifyBridgeInput {
  readonly html: string;
  readonly bridgeToken: string;
  readonly kind: ArchifyKind;
  readonly title: string;
  readonly hasSourceEvidence: boolean;
  readonly repositoryLabel?: string | null;
  readonly embed?: boolean;
}

function buildBridgePayloadBlock(config: {
  readonly token: string;
  readonly kind: ArchifyKind;
  readonly title: string;
  readonly hasSourceEvidence: boolean;
  readonly repositoryLabel: string | null;
}): string {
  const serializedConfig = serializeInlineScriptJson(config);
  const styleBlock = `<style data-t3-bridge-ui="true">
#btn-focus-copy, #route-probe-copy, .route-probe-copy-link { display: none !important; }
html[data-t3-embed="true"][data-present="true"] body {
  --archify-page-top: 0.35rem;
  padding: 0.35rem !important;
}
html[data-t3-embed="true"][data-present="true"] .container {
  height: calc(100dvh - 0.7rem) !important;
  gap: 0 !important;
  max-width: none !important;
}
html[data-t3-embed="true"][data-present="true"] .header,
html[data-t3-embed="true"][data-present="true"] .toolbar,
html[data-t3-embed="true"][data-present="true"] .cards,
html[data-t3-embed="true"][data-present="true"] .page-feedback,
html[data-t3-embed="true"][data-present="true"] .overview-map {
  display: none !important;
}
html[data-t3-embed="true"][data-present="true"] .diagram-container {
  border: 0 !important;
  border-radius: 0 !important;
  box-shadow: none !important;
}
.t3-archify-ask-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  margin-top: 0.2rem;
  padding: 0.22rem 0.55rem;
  border-radius: 0.375rem;
  border: 1px solid var(--frontend-stroke, currentColor);
  background: transparent;
  color: var(--frontend-stroke, inherit);
  font: inherit;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.t3-archify-ask-btn:hover { opacity: 0.85; }
.t3-archify-ask-fab {
  position: fixed;
  right: 1rem;
  bottom: 1rem;
  z-index: 9999;
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.45rem 0.75rem;
  border-radius: 999px;
  border: 1px solid rgba(127, 127, 127, 0.35);
  background: rgba(20, 22, 28, 0.9);
  color: #f4f6fb;
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
}
.t3-archify-ask-fab[hidden] { display: none !important; }
</style>`;

  const scriptBlock = `<script data-t3-bridge-ui="true">
(function () {
  "use strict";
  var CFG = ${serializedConfig};
  var lastExportFormat = null;
  var lastExportAt = 0;

  function post(payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(Object.assign({ token: CFG.token }, payload), "*");
      }
    } catch (_) {}
  }

  function currentTitle() {
    if (CFG.title) return CFG.title;
    var h1 = document.querySelector("h1");
    if (h1 && h1.textContent && h1.textContent.trim()) return h1.textContent.trim();
    return (document.title || "").trim();
  }

  function getActiveNodeId() {
    try {
      var active = window.Archify && window.Archify.focus && typeof window.Archify.focus.active === "function"
        ? window.Archify.focus.active()
        : null;
      if (typeof active === "string" && active.trim()) return active.trim();
      if (Array.isArray(active) && active.length > 0 && typeof active[0] === "string" && active[0].trim()) {
        return active[0].trim();
      }
    } catch (_) {}
    return null;
  }

  function findSvgNodeById(nodeId) {
    var nodes = document.querySelectorAll("svg [data-node-id]");
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getAttribute("data-node-id") === nodeId) return nodes[i];
    }
    return null;
  }

  function collectNodeLabelMap() {
    var map = Object.create(null);
    var nodes = document.querySelectorAll("svg [data-node-id]");
    for (var i = 0; i < nodes.length; i += 1) {
      var id = nodes[i].getAttribute("data-node-id");
      if (!id) continue;
      var label = nodes[i].getAttribute("data-node-label") || id;
      map[id] = label;
    }
    return map;
  }

  function readNodeSources(nodeId) {
    try {
      if (window.Archify && window.Archify.sourceEvidence && typeof window.Archify.sourceEvidence.node === "function") {
        var raw = window.Archify.sourceEvidence.node(nodeId);
        if (Array.isArray(raw)) return raw;
      }
    } catch (_) {}
    return [];
  }

  function emitAskNode(nodeId) {
    if (!nodeId) return;
    var nodeEl = findSvgNodeById(nodeId);
    var focusLabelEl = document.getElementById("focus-label");
    var nodeLabel =
      (nodeEl && nodeEl.getAttribute("data-node-label")) ||
      (focusLabelEl && focusLabelEl.textContent && focusLabelEl.textContent.trim()) ||
      nodeId;
    var explanation;
    try {
      if (window.Archify && window.Archify.explanations && typeof window.Archify.explanations.node === "function") {
        var prose = window.Archify.explanations.node(nodeId);
        if (typeof prose === "string" && prose.trim()) explanation = prose.trim();
      }
    } catch (_) {}

    var rawSources = readNodeSources(nodeId);
    var sources = [];
    for (var i = 0; i < rawSources.length; i += 1) {
      var s = rawSources[i];
      if (!s || typeof s.path !== "string" || !s.path.trim()) continue;
      var entry = { path: s.path.trim() };
      if (typeof s.line === "number" && isFinite(s.line)) entry.line = Math.trunc(s.line);
      if (typeof s.endLine === "number" && isFinite(s.endLine)) entry.endLine = Math.trunc(s.endLine);
      if (typeof s.label === "string" && s.label.trim()) entry.label = s.label.trim();
      sources.push(entry);
    }

    var labelMap = collectNodeLabelMap();
    var incoming = [];
    var outgoing = [];
    var seenIn = Object.create(null);
    var seenOut = Object.create(null);
    var edges = document.querySelectorAll("svg [data-edge-from][data-edge-to]");
    for (var j = 0; j < edges.length; j += 1) {
      var edge = edges[j];
      var from = edge.getAttribute("data-edge-from") || "";
      var to = edge.getAttribute("data-edge-to") || "";
      var edgeLabel = (edge.getAttribute("data-edge-label") || "").trim();
      if (from === nodeId && to) {
        var outText = (labelMap[to] || to) + (edgeLabel ? " (" + edgeLabel + ")" : "");
        if (!seenOut[outText]) {
          seenOut[outText] = true;
          outgoing.push(outText);
        }
      }
      if (to === nodeId && from) {
        var inText = (labelMap[from] || from) + (edgeLabel ? " (" + edgeLabel + ")" : "");
        if (!seenIn[inText]) {
          seenIn[inText] = true;
          incoming.push(inText);
        }
      }
    }

    var msg = {
      type: "t3-archify:ask-node",
      nodeId: nodeId,
      nodeLabel: nodeLabel,
      sources: sources,
      incoming: incoming,
      outgoing: outgoing,
      diagramTitle: currentTitle()
    };
    if (explanation) msg.explanation = explanation;
    post(msg);
  }

  function ensureAskButton() {
    if (CFG.kind !== "diagram") return;
    var activeId = getActiveNodeId();
    var actions = document.querySelector(".relationship-lens-actions");
    if (actions) {
      var btn = actions.querySelector('[data-t3-bridge-ui="true"].t3-archify-ask-btn');
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "t3-archify-ask-btn";
        btn.setAttribute("data-t3-bridge-ui", "true");
        btn.textContent = "引用此节点提问";
        btn.addEventListener("click", function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          emitAskNode(getActiveNodeId());
        });
        actions.appendChild(btn);
      }
      var shouldHideBtn = !activeId;
      if (btn.hidden !== shouldHideBtn) {
        btn.hidden = shouldHideBtn;
      }
      return;
    }

    var fab = document.querySelector('[data-t3-bridge-ui="true"].t3-archify-ask-fab');
    if (!fab && document.body) {
      fab = document.createElement("button");
      fab.type = "button";
      fab.className = "t3-archify-ask-fab";
      fab.setAttribute("data-t3-bridge-ui", "true");
      fab.textContent = "引用此节点提问";
      fab.hidden = true;
      fab.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        emitAskNode(getActiveNodeId());
      });
      document.body.appendChild(fab);
    }
    if (fab) {
      var shouldHideFab = !activeId;
      if (fab.hidden !== shouldHideFab) {
        fab.hidden = shouldHideFab;
      }
    }
  }

  function hideCopyLinkButtons() {
    var ids = ["btn-focus-copy", "route-probe-copy"];
    for (var i = 0; i < ids.length; i += 1) {
      var el = document.getElementById(ids[i]);
      if (el && !el.hasAttribute("hidden")) el.setAttribute("hidden", "");
    }
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.token !== CFG.token) return;
    if (data.type !== "t3-archify:set-theme") return;
    var target = data.theme === "light" ? "light" : (data.theme === "dark" ? "dark" : null);
    if (!target) return;
    if (CFG.kind === "explainer") {
      var choice = document.querySelector('[data-theme-choice="' + target + '"]');
      if (choice && typeof choice.click === "function") choice.click();
      return;
    }
    var current = document.documentElement.getAttribute("data-theme");
    if (current !== target && window.Archify && window.Archify.theme && typeof window.Archify.theme.toggle === "function") {
      try { window.Archify.theme.toggle(); } catch (_) {}
    }
  });

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || typeof target.closest !== "function") return;

    var exportBtn = target.closest("[data-format]");
    if (exportBtn) {
      var fmt = exportBtn.getAttribute("data-format");
      if (fmt) {
        lastExportFormat = fmt;
        lastExportAt = Date.now();
      }
    }

    if (CFG.kind === "diagram") {
      var sourceEl = target.closest("#focus-evidence-links .semantic-passport-source");
      if (sourceEl) {
        event.preventDefault();
        event.stopPropagation();
        var activeId = getActiveNodeId();
        var container = document.getElementById("focus-evidence-links");
        var items = container ? container.querySelectorAll(".semantic-passport-source") : [];
        var idx = -1;
        for (var i = 0; i < items.length; i += 1) {
          if (items[i] === sourceEl) {
            idx = i;
            break;
          }
        }
        var sources = activeId ? readNodeSources(activeId) : [];
        var source = idx >= 0 && idx < sources.length ? sources[idx] : null;
        var href = (source && typeof source.href === "string" && source.href) || sourceEl.getAttribute("href") || "";
        if (event.altKey && /^https?:\\/\\//i.test(href)) {
          post({ type: "t3-archify:open-external", href: href });
          return;
        }
        var smallEl = sourceEl.querySelector("small");
        var sourcePath = (source && typeof source.path === "string" && source.path) || (smallEl && smallEl.textContent && smallEl.textContent.trim()) || "";
        if (sourcePath) {
          var nodeEl = activeId ? findSvgNodeById(activeId) : null;
          var focusLabel = document.getElementById("focus-label");
          var nodeLabel = (nodeEl && nodeEl.getAttribute("data-node-label")) || (focusLabel && focusLabel.textContent && focusLabel.textContent.trim()) || undefined;
          var payload = { type: "t3-archify:open-source", path: sourcePath };
          if (source && typeof source.line === "number" && isFinite(source.line)) payload.line = Math.trunc(source.line);
          if (source && typeof source.endLine === "number" && isFinite(source.endLine)) payload.endLine = Math.trunc(source.endLine);
          if (activeId) payload.nodeId = activeId;
          if (nodeLabel) payload.nodeLabel = nodeLabel;
          if (href) payload.href = href;
          post(payload);
        }
        return;
      }
    }

    var anchor = target.closest("a[href]");
    if (anchor) {
      var rawHref = (anchor.getAttribute("href") || "").trim();
      if (/^https?:\\/\\//i.test(rawHref)) {
        event.preventDefault();
        event.stopPropagation();
        post({ type: "t3-archify:open-external", href: rawHref });
      }
    }
  }, true);

  function reportExportError(reason) {
    if (!lastExportFormat || Date.now() - lastExportAt > 15000) return;
    var format = lastExportFormat;
    lastExportFormat = null;
    post({
      type: "t3-archify:export-fallback",
      format: format,
      reason: String(reason || "export_failed").slice(0, 300)
    });
  }

  window.addEventListener("error", function (event) {
    reportExportError((event && event.message) || "export_error");
  });

  window.addEventListener("unhandledrejection", function (event) {
    var reason = event && event.reason;
    var text = reason && typeof reason.message === "string" ? reason.message : String(reason || "export_rejected");
    reportExportError(text);
  });

  var syncScheduled = false;
  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    var run = function () {
      syncScheduled = false;
      hideCopyLinkButtons();
      ensureAskButton();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function boot() {
    hideCopyLinkButtons();
    ensureAskButton();

    if (CFG.kind === "diagram" && typeof MutationObserver === "function" && document.body) {
      var observer = new MutationObserver(scheduleSync);
      observer.observe(document.body, {
        attributes: true,
        childList: true,
        subtree: true,
        attributeFilter: ["hidden", "class", "aria-pressed", "data-focus-active"]
      });
      document.addEventListener("click", scheduleSync, false);
      document.addEventListener("keyup", scheduleSync, false);
    }

    var nodeCount = document.querySelectorAll("svg [data-node-id]").length;
    var hasEvidence = Boolean(CFG.hasSourceEvidence);
    var repositoryLabel = CFG.repositoryLabel || undefined;
    try {
      if (CFG.kind === "diagram" && window.Archify && window.Archify.sourceEvidence) {
        if (typeof window.Archify.sourceEvidence.available === "function") {
          hasEvidence = Boolean(window.Archify.sourceEvidence.available());
        }
        if (!repositoryLabel && typeof window.Archify.sourceEvidence.repository === "function") {
          var repo = window.Archify.sourceEvidence.repository();
          if (repo && typeof repo.label === "string" && repo.label.trim()) {
            repositoryLabel = repo.label.trim();
          } else if (repo && typeof repo.url === "string" && repo.url.trim()) {
            repositoryLabel = repo.url.trim();
          }
        }
      }
    } catch (_) {}

    var readyMsg = {
      type: "t3-archify:ready",
      kind: CFG.kind,
      title: currentTitle(),
      nodeCount: nodeCount,
      hasSourceEvidence: hasEvidence
    };
    if (repositoryLabel) readyMsg.repositoryLabel = repositoryLabel;
    post(readyMsg);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
</script>`;

  return `${styleBlock}\n${scriptBlock}`;
}

export function injectArchifyBridge(input: InjectArchifyBridgeInput): string {
  const token = validateBridgeToken(input.bridgeToken);
  let output = input.html;

  if (input.embed === true) {
    output = injectHtmlAttributes(
      output,
      input.kind === "diagram"
        ? [
            ["data-t3-embed", "true"],
            ["data-present", "true"],
          ]
        : [["data-t3-embed", "true"]],
    );
  }

  output = injectCspMetaTag(output);

  const bridgeBlock = buildBridgePayloadBlock({
    token,
    kind: input.kind,
    title: input.title,
    hasSourceEvidence: input.hasSourceEvidence,
    repositoryLabel: input.repositoryLabel ?? null,
  });

  const lower = output.toLowerCase();
  const bodyCloseIdx = lower.lastIndexOf("</body>");
  if (bodyCloseIdx !== -1) {
    return `${output.slice(0, bodyCloseIdx)}\n${bridgeBlock}\n${output.slice(bodyCloseIdx)}`;
  }
  return `${output}\n${bridgeBlock}`;
}
