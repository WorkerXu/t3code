import { SidecarError } from "../errors.ts";

export interface BuildLibraryClipperUserscriptInput {
  readonly origin: string;
  readonly token: string;
}

function validateClipperOrigin(rawOrigin: string): {
  readonly origin: string;
  readonly connectHost: string;
} {
  const trimmed = rawOrigin.trim().replace(/\/+$/u, "");
  if (!trimmed || trimmed.length > 512 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new SidecarError("invalid_request", "无效的 T3 来源地址。", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SidecarError("invalid_request", "无效的 T3 来源地址。", 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SidecarError("invalid_request", "来源地址仅支持 http 或 https 协议。", 400);
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !parsed.hostname
  ) {
    throw new SidecarError("invalid_request", "来源地址必须是纯净的 http/https 站点源。", 400);
  }
  const connectHost = parsed.hostname.replace(/^\[|\]$/gu, "");
  return { origin: parsed.origin, connectHost };
}

function validateClipperToken(rawToken: string): string {
  const token = rawToken.trim();
  if (!token || token.length < 16 || token.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(token)) {
    throw new SidecarError("invalid_secret", "剪藏令牌格式无效。", 400);
  }
  return token;
}

const USERSCRIPT_TEMPLATE = `// ==UserScript==
// @name         T3 资料库网页剪藏
// @namespace    __T3_ORIGIN__/
// @version      1.3.0
// @description  在当前网页原地提取正文并转 Markdown 存入 T3 本地资料库（支持同源 iframe 穿透、可视化选区与虚拟滚动采全）
// @match        http://*/*
// @match        https://*/*
// @exclude      __T3_ORIGIN__/*
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM.registerMenuCommand
// @grant        GM_getValue
// @grant        GM.getValue
// @grant        GM_setValue
// @grant        GM.setValue
// @connect      __T3_CONNECT_HOST__
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  "use strict";

  if (window.top !== window.self) return;
  if (window.__T3_LIBRARY_CLIPPER_LOADED__) return;
  window.__T3_LIBRARY_CLIPPER_LOADED__ = true;

  var T3_ORIGIN = __T3_ORIGIN_LITERAL__;
  var CLIP_TOKEN = __T3_CLIP_TOKEN_LITERAL__;
  var HIDE_FAB_KEY = "t3_clip_hide_fab";
  var HOST_ATTR = "data-t3-library-clipper-host";

  var BLOCK_KEY_ATTRS = [
    "id",
    "data-block-id",
    "data-node-id",
    "data-node-key",
    "data-cangjie-key",
    "data-cangjie-group-key",
    "data-block-uuid",
    "data-item-id",
    "data-message-id",
    "data-post-id",
    "data-index",
    "data-key",
    "data-id",
  ];
  var DESCENDANT_BLOCK_KEY_ATTRS = [
    "data-block-id",
    "data-node-id",
    "data-cangjie-key",
    "data-block-uuid",
    "data-message-id",
  ];
  var DESCENDANT_BLOCK_KEY_SELECTOR =
    "[data-block-id],[data-node-id],[data-cangjie-key],[data-block-uuid],[data-message-id]";

  var INVISIBLE_WATERMARK_RE = /[\\u200B\\u200C\\u200E\\u200F\\u202A-\\u202E\\u2060-\\u2064\\uFEFF]+/g;
  var EMOJI_PIC_RE = null;
  try {
    EMOJI_PIC_RE = new RegExp("^\\\\p{Extended_Pictographic}$", "u");
  } catch (_err) {
    EMOJI_PIC_RE = null;
  }

  function readPrevCodePointChar(source, offset) {
    if (offset <= 0) return "";
    var lo = source.charCodeAt(offset - 1);
    if (offset >= 2 && lo >= 0xdc00 && lo <= 0xdfff) {
      var hi = source.charCodeAt(offset - 2);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        return source.slice(offset - 2, offset);
      }
    }
    return source.slice(offset - 1, offset);
  }

  function readNextCodePointChar(source, offset) {
    if (offset >= source.length) return "";
    var hi = source.charCodeAt(offset);
    if (offset + 1 < source.length && hi >= 0xd800 && hi <= 0xdbff) {
      var lo = source.charCodeAt(offset + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        return source.slice(offset, offset + 2);
      }
    }
    return source.slice(offset, offset + 1);
  }

  function isEmojiZwjPrevChar(ch) {
    if (!ch || !EMOJI_PIC_RE) return false;
    var cp = typeof ch.codePointAt === "function" ? ch.codePointAt(0) : ch.charCodeAt(0);
    if (cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff)) return true;
    return EMOJI_PIC_RE.test(ch);
  }

  function stripInvisibleWatermarkChars(value) {
    if (!value) return "";
    var cleaned = String(value).replace(INVISIBLE_WATERMARK_RE, "");
    if (cleaned.indexOf("\\u200D") === -1) return cleaned;
    if (EMOJI_PIC_RE) {
      return cleaned.replace(/\\u200D/g, function (_match, offset, source) {
        var prev = readPrevCodePointChar(source, offset);
        var next = readNextCodePointChar(source, offset + 1);
        return isEmojiZwjPrevChar(prev) && EMOJI_PIC_RE.test(next) ? "\\u200D" : "";
      });
    }
    return cleaned.replace(/\\u200D+/g, "");
  }

  function cleanTitleText(raw) {
    return stripInvisibleWatermarkChars(raw || "")
      .replace(/[\\u0000-\\u001f\\u007f]+/g, " ")
      .replace(/\\s+/g, " ")
      .trim();
  }

  function formatCount(num) {
    return String(Math.max(0, Math.floor(num || 0))).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",");
  }

  function gmGetValue(key, defaultValue) {
    try {
      if (typeof GM !== "undefined" && typeof GM.getValue === "function") {
        return Promise.resolve(GM.getValue(key, defaultValue)).catch(function () {
          return defaultValue;
        });
      }
      if (typeof GM_getValue === "function") {
        return Promise.resolve(GM_getValue(key, defaultValue));
      }
    } catch (_err) {
      // Fall back to localStorage.
    }
    try {
      var raw = window.localStorage.getItem(key);
      if (raw === null) return Promise.resolve(defaultValue);
      return Promise.resolve(JSON.parse(raw));
    } catch (_err) {
      return Promise.resolve(defaultValue);
    }
  }

  function gmSetValue(key, value) {
    try {
      if (typeof GM !== "undefined" && typeof GM.setValue === "function") {
        return Promise.resolve(GM.setValue(key, value)).catch(function () {
          return undefined;
        });
      }
      if (typeof GM_setValue === "function") {
        GM_setValue(key, value);
        return Promise.resolve(undefined);
      }
    } catch (_err) {
      // Fall back to localStorage.
    }
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (_err) {
      // Ignore storage quota / privacy mode errors.
    }
    return Promise.resolve(undefined);
  }

  function gmRegisterMenu(label, handler) {
    try {
      if (typeof GM_registerMenuCommand === "function") {
        GM_registerMenuCommand(label, handler);
        return;
      }
      if (typeof GM !== "undefined" && typeof GM.registerMenuCommand === "function") {
        GM.registerMenuCommand(label, handler);
      }
    } catch (_err) {
      // Ignore managers that do not expose menu commands.
    }
  }

  function gmRequest(options) {
    return new Promise(function (resolve, reject) {
      var xhrFn =
        typeof GM !== "undefined" && typeof GM.xmlHttpRequest === "function"
          ? GM.xmlHttpRequest
          : typeof GM_xmlhttpRequest === "function"
            ? GM_xmlhttpRequest
            : null;
      if (!xhrFn) {
        reject(new Error("当前脚本管理器不支持跨站请求 (GM_xmlhttpRequest)。"));
        return;
      }
      var settled = false;
      function doneOk(res) {
        if (settled) return;
        settled = true;
        resolve({
          status: typeof res.status === "number" ? res.status : 0,
          responseText: typeof res.responseText === "string" ? res.responseText : "",
        });
      }
      function doneErr(message) {
        if (settled) return;
        settled = true;
        reject(new Error(message));
      }
      try {
        var reqResult = xhrFn({
          method: options.method || "GET",
          url: options.url,
          headers: options.headers || {},
          data: options.data,
          timeout: options.timeout || 30000,
          anonymous: true,
          onload: doneOk,
          onerror: function () {
            doneErr("无法连接到 " + T3_ORIGIN + "，请确认 T3 服务与网络可达。");
          },
          ontimeout: function () {
            doneErr("连接 " + T3_ORIGIN + " 超时，请稍后重试。");
          },
          onabort: function () {
            doneErr("请求已取消。");
          },
        });
        if (reqResult && typeof reqResult.then === "function") {
          reqResult.then(
            function (res) {
              if (res && typeof res.status === "number") doneOk(res);
            },
            function () {
              doneErr("无法连接到 " + T3_ORIGIN + "，请确认 T3 服务与网络可达。");
            },
          );
        }
      } catch (_err) {
        doneErr("发起跨站剪藏请求失败，请检查脚本管理器权限设置。");
      }
    });
  }

  function parseJsonSafe(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (_err) {
      return null;
    }
  }

  function apiRequest(method, apiPath, body) {
    var headers = {
      Accept: "application/json",
      Authorization: "Bearer " + CLIP_TOKEN,
    };
    var data;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      data = JSON.stringify(body);
    }
    return gmRequest({
      method: method,
      url: T3_ORIGIN + apiPath,
      headers: headers,
      data: data,
      timeout: 30000,
    }).then(function (res) {
      var parsed = parseJsonSafe(res.responseText);
      if (res.status >= 200 && res.status < 300 && parsed && typeof parsed === "object") {
        return parsed;
      }
      var code =
        parsed && parsed.error && typeof parsed.error.code === "string"
          ? parsed.error.code
          : "http_" + String(res.status);
      var msg =
        parsed && parsed.error && typeof parsed.error.message === "string"
          ? parsed.error.message
          : "请求失败（HTTP " + String(res.status) + "）。";
      var err = new Error(msg);
      err.status = res.status;
      err.code = code;
      throw err;
    });
  }

  function getDocumentBaseUrl(doc) {
    var candidates = [];
    if (doc && doc.baseURI) candidates.push(doc.baseURI);
    try {
      if (doc && doc.defaultView && doc.defaultView.location && doc.defaultView.location.href) {
        candidates.push(doc.defaultView.location.href);
      }
    } catch (_err) {
      // Ignore inaccessible location.
    }
    candidates.push(window.location.href);
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (c && (c.indexOf("http://") === 0 || c.indexOf("https://") === 0)) {
        return c;
      }
    }
    return window.location.href;
  }

  function resolveAbsoluteUrl(raw, baseUrl) {
    if (!raw) return "";
    var trimmed = String(raw).trim();
    if (!trimmed) return "";
    try {
      var parsed = new URL(trimmed, baseUrl || window.location.href);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
    } catch (_err) {
      return "";
    }
  }

  function isLikelyImageUrl(url) {
    if (!url) return false;
    try {
      var parsed = new URL(url);
      var p = parsed.pathname.toLowerCase();
      if (/\\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|heic|jfif)$/.test(p)) return true;
      if (/\\.(js|mjs|css|html?|json|xml|pdf|mp4|webm|mp3|wav|zip|tar|gz)$/.test(p)) return false;
      var q = parsed.search.toLowerCase();
      if (/[?&](format|fmt|type|ext)=(png|jpe?g|gif|webp|avif|svg)\\b/.test(q)) return true;
      if (/x-oss-process=image|imageview|imagemogr/i.test(q)) return true;
      if (/\\/(images?|imgs?|photos?|pictures?|pics?|uploads?|media|avatars?|attachments?)\\//.test(p)) {
        return true;
      }
      return false;
    } catch (_err) {
      return false;
    }
  }

  function getSafeComputedStyle(win, node) {
    if (!node || node.nodeType !== 1) return null;
    try {
      var view = win || (node.ownerDocument && node.ownerDocument.defaultView) || window;
      return view && typeof view.getComputedStyle === "function" ? view.getComputedStyle(node) : null;
    } catch (_err) {
      return null;
    }
  }

  var uiHost = document.createElement("div");
  uiHost.setAttribute(HOST_ATTR, "1");

  function isHostNode(node) {
    if (!node) return false;
    if (node === uiHost) return true;
    if (node.nodeType === 1) {
      if (node.getAttribute && node.getAttribute(HOST_ATTR)) return true;
      if (uiHost.contains && uiHost.contains(node)) return true;
    }
    return false;
  }

  function collectAccessibleDocuments(rootDoc, maxDepth) {
    var limit = typeof maxDepth === "number" ? maxDepth : 3;
    var startDoc = rootDoc || document;
    var startWin = (startDoc && startDoc.defaultView) || window;
    var results = [{ doc: startDoc, win: startWin, frameChain: [], depth: 0 }];
    var seen = [startDoc];
    var queue = [results[0]];

    while (queue.length > 0) {
      var current = queue.shift();
      if (!current || current.depth >= limit || !current.doc) continue;
      var iframes = current.doc.querySelectorAll("iframe");
      for (var i = 0; i < iframes.length; i++) {
        var frame = iframes[i];
        if (isHostNode(frame)) continue;
        if (frame.closest && frame.closest("[" + HOST_ATTR + "]")) continue;
        var cs = getSafeComputedStyle(current.win, frame);
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse")) {
          continue;
        }
        var rect = null;
        try {
          rect = frame.getBoundingClientRect();
        } catch (_err) {
          rect = null;
        }
        if (!rect || rect.width < 200 || rect.height < 150) continue;

        try {
          var childDoc = frame.contentDocument;
          var childWin = frame.contentWindow;
          if (!childDoc || !childDoc.body || !childWin) continue;
          if (seen.indexOf(childDoc) !== -1) continue;
          // Accessing location confirms same-origin readability.
          void childDoc.location.href;
          seen.push(childDoc);
          var entry = {
            doc: childDoc,
            win: childWin,
            frameChain: current.frameChain.concat([frame]),
            depth: current.depth + 1,
          };
          results.push(entry);
          queue.push(entry);
        } catch (_err) {
          // Cross-origin iframe: skip silently.
        }
      }
    }
    return results;
  }

  function cleanClonedDom(srcRoot, dstRoot, fallbackDoc) {
    var ownerDoc =
      (srcRoot && srcRoot.ownerDocument) ||
      fallbackDoc ||
      (dstRoot && dstRoot.ownerDocument) ||
      document;
    var ownerWin = (ownerDoc && ownerDoc.defaultView) || window;
    var baseUrl = getDocumentBaseUrl(ownerDoc);
    var targetDoc = (dstRoot && dstRoot.ownerDocument) || document;

    var toRemoveHidden = [];
    if (srcRoot) {
      var sAll = srcRoot.querySelectorAll("*");
      var dAll = dstRoot.querySelectorAll("*");
      if (sAll.length === dAll.length) {
        for (var j = 0; j < sAll.length; j++) {
          var cs = getSafeComputedStyle(ownerWin, sAll[j]);
          if (cs && cs.display === "none") {
            toRemoveHidden.push(dAll[j]);
          }
        }
      }
    }

    var sImgs = srcRoot ? srcRoot.querySelectorAll("img") : [];
    var dImgs = dstRoot.querySelectorAll("img");
    for (var i = 0; i < dImgs.length; i++) {
      var di = dImgs[i];
      var si = sImgs[i];
      var curSrc = si && si.currentSrc ? String(si.currentSrc) : "";
      var u =
        (curSrc && (curSrc.indexOf("http://") === 0 || curSrc.indexOf("https://") === 0) ? curSrc : "") ||
        di.getAttribute("data-src") ||
        di.getAttribute("data-original") ||
        di.getAttribute("data-actualsrc") ||
        di.getAttribute("src") ||
        "";
      if (u.indexOf("data:") === 0) {
        u =
          di.getAttribute("data-src") ||
          di.getAttribute("data-original") ||
          di.getAttribute("data-actualsrc") ||
          "";
      }
      var abs = resolveAbsoluteUrl(u, baseUrl);
      if (abs) di.setAttribute("src", abs);
      di.removeAttribute("srcset");
    }

    for (var k = 0; k < toRemoveHidden.length; k++) {
      if (toRemoveHidden[k].parentNode) {
        toRemoveHidden[k].parentNode.removeChild(toRemoveHidden[k]);
      }
    }

    var dLinks = dstRoot.querySelectorAll("a[href]");
    for (var li = 0; li < dLinks.length; li++) {
      var anchor = dLinks[li];
      var rawHref = (anchor.getAttribute("href") || "").trim();
      if (
        !rawHref ||
        rawHref.indexOf("#") === 0 ||
        /^(mailto|tel|javascript|data|blob):/i.test(rawHref)
      ) {
        continue;
      }
      var absHref = resolveAbsoluteUrl(rawHref, baseUrl);
      if (absHref) anchor.setAttribute("href", absHref);
    }

    var lazyNodes = dstRoot.querySelectorAll("[data-src]");
    for (var lz = 0; lz < lazyNodes.length; lz++) {
      var placeholder = lazyNodes[lz];
      if (!placeholder.tagName || placeholder.tagName.toLowerCase() === "img") continue;
      if (placeholder.querySelector("img")) continue;
      var pText = stripInvisibleWatermarkChars(placeholder.textContent || "").trim();
      if (pText.length > 0) continue;
      var lazyRaw = placeholder.getAttribute("data-src") || "";
      var lazyAbs = resolveAbsoluteUrl(lazyRaw, baseUrl);
      if (!lazyAbs) continue;
      if (placeholder.getAttribute("data-placeholder") === "true" || isLikelyImageUrl(lazyAbs)) {
        var upgradedImg = targetDoc.createElement("img");
        upgradedImg.setAttribute("src", lazyAbs);
        var altText =
          placeholder.getAttribute("data-alt") ||
          placeholder.getAttribute("alt") ||
          placeholder.getAttribute("aria-label") ||
          "";
        if (altText) upgradedImg.setAttribute("alt", cleanTitleText(altText));
        placeholder.appendChild(upgradedImg);
      }
    }

    var det = dstRoot.querySelectorAll("details");
    for (var m = 0; m < det.length; m++) {
      det[m].setAttribute("open", "");
    }
    var bad = dstRoot.querySelectorAll(
      'script,style,noscript,iframe,object,embed,[hidden],[aria-hidden="true"],[' + HOST_ATTR + "]",
    );
    for (var n = 0; n < bad.length; n++) {
      if (bad[n].parentNode) bad[n].parentNode.removeChild(bad[n]);
    }
  }

  function normalizeDiscourseNodes(root) {
    var doc = (root && root.ownerDocument) || document;
    var quotes = root.querySelectorAll("aside.quote");
    for (var i = 0; i < quotes.length; i++) {
      var q = quotes[i];
      var bq = doc.createElement("blockquote");
      var user = q.getAttribute("data-username");
      if (user) bq.setAttribute("data-username", user);
      while (q.firstChild) bq.appendChild(q.firstChild);
      if (q.parentNode) q.parentNode.replaceChild(bq, q);
    }
    var oneboxes = root.querySelectorAll("aside.onebox");
    for (var j = 0; j < oneboxes.length; j++) {
      var ob = oneboxes[j];
      var dv = doc.createElement("div");
      dv.className = "onebox-preserved";
      while (ob.firstChild) dv.appendChild(ob.firstChild);
      if (ob.parentNode) ob.parentNode.replaceChild(dv, ob);
    }
    var noise = root.querySelectorAll(
      ".post-controls,.post-menu-area,.topic-map,.lightbox-wrapper .meta,.quote-controls,.cooked-selection-barrier",
    );
    for (var k = 0; k < noise.length; k++) {
      if (noise[k].parentNode) noise[k].parentNode.removeChild(noise[k]);
    }
  }

  function serializeDetachedElement(element) {
    if (element.tagName && element.tagName.toLowerCase() === "body") {
      var doc = element.ownerDocument || document;
      var wrapper = doc.createElement("div");
      while (element.firstChild) {
        wrapper.appendChild(element.firstChild);
      }
      return wrapper.outerHTML;
    }
    return element.outerHTML;
  }

  function textLengthOf(node) {
    if (!node) return 0;
    var raw = node.innerText || node.textContent || "";
    return stripInvisibleWatermarkChars(raw).replace(/\\s+/g, " ").trim().length;
  }

  function pickContentRootInDoc(doc) {
    if (!doc || !doc.body) return null;
    var bodyEl = doc.body;
    var mainEl = doc.querySelector("main") || doc.querySelector('[role="main"]');
    var articles = doc.querySelectorAll("article");
    var bodyLen = textLengthOf(bodyEl);
    var mainLen = textLengthOf(mainEl);
    if (articles.length === 1) {
      var artLen = textLengthOf(articles[0]);
      var refLen = mainLen > 0 ? mainLen : bodyLen;
      if (artLen > 0 && (refLen === 0 || artLen >= refLen * 0.55)) {
        return articles[0];
      }
    }
    if (mainEl && mainLen > 0 && (bodyLen === 0 || mainLen >= bodyLen * 0.45)) {
      return mainEl;
    }
    return bodyEl;
  }

  function extractElementSnapshot(root, fallbackDoc) {
    if (!root) return { html: "", text: "" };
    var cl = root.cloneNode(true);
    cleanClonedDom(root, cl, fallbackDoc);
    normalizeDiscourseNodes(cl);
    return {
      html: serializeDetachedElement(cl),
      text: stripInvisibleWatermarkChars(root.innerText || root.textContent || ""),
    };
  }

  function extractPageSnapshot() {
    var html = "";
    var text = "";
    var selOnly = false;
    var postsCount = 0;
    var fromFullBody = false;
    var activeDoc = document;
    var activeRoot = document.body;

    var docs = collectAccessibleDocuments(document, 3);

    // 1. Check text selection across top-level document and all accessible same-origin iframes.
    for (var si = 0; si < docs.length; si++) {
      var entry = docs[si];
      var sel = null;
      try {
        sel = entry.win && entry.win.getSelection ? entry.win.getSelection() : null;
      } catch (_err) {
        sel = null;
      }
      var selTxt = sel ? stripInvisibleWatermarkChars(String(sel)).trim() : "";
      if (sel && !sel.isCollapsed && sel.rangeCount > 0 && selTxt.length > 0) {
        var box = entry.doc.createElement("div");
        for (var r = 0; r < sel.rangeCount; r++) {
          box.appendChild(sel.getRangeAt(r).cloneContents());
        }
        normalizeDiscourseNodes(box);
        cleanClonedDom(null, box, entry.doc);
        html = serializeDetachedElement(box);
        text = selTxt;
        selOnly = true;
        activeDoc = entry.doc;
        activeRoot = pickContentRootInDoc(entry.doc) || entry.doc.body;
        break;
      }
    }

    if (!selOnly) {
      var posts = document.querySelectorAll("#topic .topic-post,.post-stream .topic-post");
      if (posts.length > 0) {
        var wrap = document.createElement("article");
        var h1 = document.createElement("h1");
        var tEl = document.querySelector("#topic-title h1,.fancy-title,h1");
        h1.textContent =
          cleanTitleText(tEl && tEl.textContent ? tEl.textContent : "") ||
          cleanTitleText(document.title) ||
          "";
        wrap.appendChild(h1);
        for (var pi = 0; pi < posts.length; pi++) {
          var p = posts[pi];
          var pcs = getSafeComputedStyle(window, p);
          if (pcs && pcs.display === "none") continue;
          var cooked = p.querySelector(".cooked");
          if (!cooked) continue;
          var cc = cooked.cloneNode(true);
          cleanClonedDom(cooked, cc, document);
          normalizeDiscourseNodes(cc);
          var sec = document.createElement("section");
          var art = p.querySelector("article[data-post-number]");
          var numEl = p.querySelector(".post-number");
          var num =
            (art && art.getAttribute("data-post-number")) ||
            (numEl && numEl.textContent ? numEl.textContent.trim() : "") ||
            String(postsCount + 1);
          var authEl = p.querySelector(".names .first a,.username a,.names a");
          var auth = authEl && authEl.textContent ? authEl.textContent.trim() : "";
          var dtEl = p.querySelector(".post-date span[title],.relative-date,time");
          var dt = dtEl
            ? dtEl.getAttribute("title") ||
              dtEl.getAttribute("datetime") ||
              (dtEl.textContent ? dtEl.textContent.trim() : "")
            : "";
          var hd = document.createElement("h2");
          hd.textContent = "#" + num + (auth ? " " + auth : "") + (dt ? " (" + dt + ")" : "");
          sec.appendChild(hd);
          sec.appendChild(cc);
          wrap.appendChild(sec);
          postsCount++;
        }
        html = serializeDetachedElement(wrap);
        text = stripInvisibleWatermarkChars(wrap.textContent || "");
        activeDoc = document;
        activeRoot = document.body;
      } else {
        var topRoot = pickContentRootInDoc(document);
        var topTextLen = textLengthOf(topRoot);
        var bestDoc = document;
        var bestRoot = topRoot;
        var bestTextLen = topTextLen;

        for (var di = 1; di < docs.length; di++) {
          var frameDoc = docs[di].doc;
          var frameRoot = pickContentRootInDoc(frameDoc);
          var frameTextLen = textLengthOf(frameRoot);
          var beatsTop =
            (frameTextLen >= 80 && frameTextLen > topTextLen * 1.15) ||
            (topTextLen < 600 && frameTextLen > topTextLen);
          if (beatsTop && frameTextLen > bestTextLen) {
            bestDoc = frameDoc;
            bestRoot = frameRoot;
            bestTextLen = frameTextLen;
          }
        }

        activeDoc = bestDoc;
        activeRoot = bestRoot;
        fromFullBody = Boolean(bestRoot && bestDoc && bestRoot === bestDoc.body);
        var extracted = extractElementSnapshot(bestRoot, bestDoc);
        html = extracted.html;
        text = extracted.text;
      }
    }

    var resolvedTitle =
      cleanTitleText(document.title) ||
      (activeDoc && activeDoc !== document ? cleanTitleText(activeDoc.title) : "") ||
      "";

    var payload = {
      url: window.location.href,
      title: resolvedTitle,
      html: html,
      text: text,
      selectionOnly: selOnly,
      fromFullBody: fromFullBody,
      activeDoc: activeDoc,
      activeRoot: activeRoot,
      customPicked: false,
      pickedBlockCount: 0,
      scrollCollected: false,
      scrollBlockCount: 0,
    };
    if (postsCount > 0) payload.postsCaptured = postsCount;
    return payload;
  }

  function isScrollableOverflow(cs) {
    if (!cs) return false;
    var oy = cs.overflowY || cs.overflow || "";
    return oy === "auto" || oy === "scroll" || oy === "overlay";
  }

  function findScrollContainer(targetEl, targetDoc) {
    var doc = targetDoc || (targetEl && targetEl.ownerDocument) || document;
    var win = (doc && doc.defaultView) || window;
    var fallback =
      (doc && (doc.scrollingElement || doc.documentElement || doc.body)) ||
      document.documentElement;
    if (!targetEl || targetEl.nodeType !== 1) return fallback;

    var targetRect = null;
    try {
      targetRect = targetEl.getBoundingClientRect();
    } catch (_err) {
      targetRect = null;
    }
    var targetArea = targetRect ? Math.max(1, targetRect.width * targetRect.height) : 1;

    // 1. Search inside targetEl for a large scrollable container.
    var bestInner = null;
    var bestInnerScore = 0;
    var bestInnerArea = 0;
    var descendants = targetEl.querySelectorAll("*");
    var scanLimit = Math.min(descendants.length, 2500);
    for (var i = 0; i < scanLimit; i++) {
      var node = descendants[i];
      if (isHostNode(node)) continue;
      var tag = node.tagName ? node.tagName.toLowerCase() : "";
      if (tag === "pre" || tag === "code" || tag === "textarea" || tag === "select") continue;
      var ch = node.clientHeight || 0;
      var sh = node.scrollHeight || 0;
      if (ch < 120 || sh <= ch + 80) continue;
      var cs = getSafeComputedStyle(win, node);
      if (!cs || cs.display === "none" || cs.visibility === "hidden") continue;
      if (!isScrollableOverflow(cs)) continue;
      var r = null;
      try {
        r = node.getBoundingClientRect();
      } catch (_err) {
        r = null;
      }
      if (!r || r.width < 200 || r.height < 120) continue;
      var area = r.width * r.height;
      if (area < Math.min(targetArea * 0.2, 50000)) continue;
      var score = area + (sh - ch) * 10;
      if (score > bestInnerScore) {
        bestInnerScore = score;
        bestInner = node;
        bestInnerArea = area;
      }
    }
    if (bestInner) {
      var fallbackScrollsDeeply =
        fallback &&
        fallback !== bestInner &&
        (fallback.scrollHeight || 0) > (fallback.clientHeight || 0) + 200;
      var vpArea = Math.max(1, (win.innerWidth || 1024) * (win.innerHeight || 768));
      if (!fallbackScrollsDeeply || bestInnerArea >= vpArea * 0.35) {
        return bestInner;
      }
    }

    // 2. Walk up from targetEl (including targetEl itself) to find nearest scrollable ancestor.
    var cur = targetEl;
    while (cur && cur.nodeType === 1 && cur !== doc.documentElement && cur !== doc.body) {
      var curCh = cur.clientHeight || 0;
      var curSh = cur.scrollHeight || 0;
      if (curCh >= 80 && curSh > curCh + 80) {
        var curCs = getSafeComputedStyle(win, cur);
        if (isScrollableOverflow(curCs)) {
          return cur;
        }
      }
      cur = cur.parentElement;
    }

    // 3. Fall back to document scrollingElement.
    return fallback;
  }

  function hasPlaceholderAttribute(node) {
    if (!node || !node.attributes) return false;
    for (var i = 0; i < node.attributes.length; i++) {
      if (node.attributes[i].name.toLowerCase().indexOf("placeholder") !== -1) {
        return true;
      }
    }
    return false;
  }

  function hasUpgradeableLazyImage(node, baseUrl) {
    if (!node || node.nodeType !== 1) return false;
    var candidates = [];
    if (node.hasAttribute && node.hasAttribute("data-src")) candidates.push(node);
    if (node.querySelectorAll) {
      var nested = node.querySelectorAll("[data-src]");
      for (var i = 0; i < nested.length; i++) {
        candidates.push(nested[i]);
      }
    }
    for (var j = 0; j < candidates.length; j++) {
      var c = candidates[j];
      var raw = c.getAttribute("data-src") || "";
      var abs = resolveAbsoluteUrl(raw, baseUrl);
      if (abs && (c.getAttribute("data-placeholder") === "true" || isLikelyImageUrl(abs))) {
        return true;
      }
    }
    return false;
  }

  function isEmptyOrPlaceholderBlock(node, win, baseUrl) {
    if (!node || node.nodeType !== 1) return true;
    if (isHostNode(node)) return true;
    var tag = node.tagName ? node.tagName.toLowerCase() : "";
    if (
      tag === "script" ||
      tag === "style" ||
      tag === "noscript" ||
      tag === "iframe" ||
      tag === "object" ||
      tag === "embed" ||
      tag === "template"
    ) {
      return true;
    }
    var cs = getSafeComputedStyle(win, node);
    if (cs && cs.display === "none") return true;

    var txtLen = textLengthOf(node);
    var hasRichMedia =
      tag === "img" ||
      tag === "table" ||
      tag === "pre" ||
      tag === "code" ||
      tag === "blockquote" ||
      Boolean(node.querySelector && node.querySelector("img,table,pre,code,blockquote"));
    if (txtLen === 0 && !hasRichMedia) {
      if (hasUpgradeableLazyImage(node, baseUrl)) return false;
      return true;
    }
    if (txtLen === 0 && hasPlaceholderAttribute(node) && !hasRichMedia) {
      return true;
    }
    return false;
  }

  function isAtomicBlockContainer(node) {
    if (!node || !node.tagName) return true;
    var tag = node.tagName.toLowerCase();
    return (
      tag === "table" ||
      tag === "thead" ||
      tag === "tbody" ||
      tag === "tr" ||
      tag === "svg" ||
      tag === "pre" ||
      tag === "code" ||
      tag === "blockquote" ||
      tag === "p" ||
      tag === "h1" ||
      tag === "h2" ||
      tag === "h3" ||
      tag === "h4" ||
      tag === "h5" ||
      tag === "h6"
    );
  }

  function hasBlockKey(node) {
    if (!node || node.nodeType !== 1) return false;
    for (var i = 0; i < BLOCK_KEY_ATTRS.length; i++) {
      var v = node.getAttribute(BLOCK_KEY_ATTRS[i]);
      if (v && v.trim()) return true;
    }
    return Boolean(node.querySelector && node.querySelector(DESCENDANT_BLOCK_KEY_SELECTOR));
  }

  function computeBlockKey(node) {
    if (!node || node.nodeType !== 1) return "";
    for (var i = 0; i < BLOCK_KEY_ATTRS.length; i++) {
      var attr = BLOCK_KEY_ATTRS[i];
      var val = node.getAttribute(attr);
      if (val && val.trim()) {
        return "attr:" + attr + ":" + val.trim();
      }
    }
    var keyedDesc = node.querySelector ? node.querySelector(DESCENDANT_BLOCK_KEY_SELECTOR) : null;
    if (keyedDesc) {
      for (var j = 0; j < DESCENDANT_BLOCK_KEY_ATTRS.length; j++) {
        var dAttr = DESCENDANT_BLOCK_KEY_ATTRS[j];
        var dVal = keyedDesc.getAttribute(dAttr);
        if (dVal && dVal.trim()) {
          return "desc:" + dAttr + ":" + dVal.trim();
        }
      }
    }
    var tag = node.tagName ? node.tagName.toLowerCase() : "div";
    var cleaned = stripInvisibleWatermarkChars(node.innerText || node.textContent || "")
      .replace(/\\s+/g, " ")
      .trim();
    var firstImg = node.querySelector ? node.querySelector("img") : null;
    var imgSrc = firstImg
      ? firstImg.currentSrc || firstImg.getAttribute("data-src") || firstImg.getAttribute("src") || ""
      : "";
    return "fp:" + tag + ":" + cleaned.slice(0, 120) + ":" + String(cleaned.length) + ":" + imgSrc;
  }

  function collectStaticHeadersBefore(listRoot, stopRoot, win, baseUrl) {
    var groups = [];
    var cur = listRoot;
    while (cur && cur !== stopRoot && cur.parentElement) {
      var parent = cur.parentElement;
      var beforeNodes = [];
      var sib = parent.firstElementChild;
      while (sib && sib !== cur) {
        var tag = sib.tagName ? sib.tagName.toLowerCase() : "";
        if (
          tag !== "nav" &&
          tag !== "aside" &&
          tag !== "footer" &&
          !isEmptyOrPlaceholderBlock(sib, win, baseUrl)
        ) {
          beforeNodes.push(sib);
        }
        sib = sib.nextElementSibling;
      }
      if (beforeNodes.length > 0) {
        groups.unshift(beforeNodes);
      }
      cur = parent;
    }
    var flattened = [];
    for (var i = 0; i < groups.length; i++) {
      for (var j = 0; j < groups[i].length; j++) {
        flattened.push(groups[i][j]);
      }
    }
    return flattened;
  }

  function trailingSiblingTextLen(cand, stopRoot) {
    var total = 0;
    var cur = cand;
    while (cur && cur !== stopRoot && cur.parentElement) {
      var next = cur.nextElementSibling;
      while (next) {
        if (!isHostNode(next)) {
          total += textLengthOf(next);
        }
        next = next.nextElementSibling;
      }
      cur = cur.parentElement;
    }
    return total;
  }

  function findBlockListRoot(targetEl, scrollContainer) {
    var doc = (targetEl && targetEl.ownerDocument) || document;
    var win = (doc && doc.defaultView) || window;
    var baseUrl = getDocumentBaseUrl(doc);
    if (!targetEl || targetEl.nodeType !== 1) {
      return { listRoot: doc.body, staticHeaders: [] };
    }

    var searchRoot = targetEl;
    if (
      scrollContainer &&
      scrollContainer !== targetEl &&
      scrollContainer !== doc.documentElement &&
      targetEl.contains(scrollContainer)
    ) {
      var scLen = textLengthOf(scrollContainer);
      var tLen = textLengthOf(targetEl);
      if (tLen === 0 || scLen >= tLen * 0.45) {
        searchRoot = scrollContainer;
      }
    }

    // 1. Follow single visible element-child wrapper chain.
    var unwrapped = searchRoot;
    for (var depth = 0; depth < 12; depth++) {
      if (isAtomicBlockContainer(unwrapped)) break;
      var visibleKids = [];
      for (var ci = 0; ci < unwrapped.children.length; ci++) {
        var kid = unwrapped.children[ci];
        if (isHostNode(kid)) continue;
        var kTag = kid.tagName ? kid.tagName.toLowerCase() : "";
        if (kTag === "script" || kTag === "style" || kTag === "noscript" || kTag === "template") {
          continue;
        }
        var kCs = getSafeComputedStyle(win, kid);
        if (kCs && kCs.display === "none") continue;
        visibleKids.push(kid);
      }
      if (visibleKids.length === 1 && !isAtomicBlockContainer(visibleKids[0])) {
        unwrapped = visibleKids[0];
      } else {
        break;
      }
    }

    // 2. Search within unwrapped for container with the most meaningful text-block direct children (>= 45% text share).
    var totalTextLen = textLengthOf(unwrapped);
    var bestNode = unwrapped;
    var bestScore = -1;
    var queue = [{ node: unwrapped, depth: 0 }];
    var visited = 0;

    while (queue.length > 0 && visited < 600) {
      var item = queue.shift();
      var cand = item.node;
      visited += 1;
      if (!cand || cand.nodeType !== 1 || isHostNode(cand) || isAtomicBlockContainer(cand)) {
        continue;
      }

      var candTextLen = textLengthOf(cand);
      if (totalTextLen > 0 && candTextLen < totalTextLen * 0.45) {
        continue;
      }

      var meaningfulCount = 0;
      var keyedCount = 0;
      var dominatedByListChild = false;
      for (var k = 0; k < cand.children.length; k++) {
        var child = cand.children[k];
        if (!isEmptyOrPlaceholderBlock(child, win, baseUrl)) {
          meaningfulCount += 1;
          if (hasBlockKey(child)) keyedCount += 1;
          if (!isAtomicBlockContainer(child) && candTextLen > 0) {
            var childLen = textLengthOf(child);
            if (childLen >= candTextLen * 0.7 && child.children && child.children.length > 0) {
              var grandMeaningful = 0;
              var grandKeyed = 0;
              for (var g = 0; g < child.children.length; g++) {
                if (!isEmptyOrPlaceholderBlock(child.children[g], win, baseUrl)) {
                  grandMeaningful += 1;
                  if (hasBlockKey(child.children[g])) grandKeyed += 1;
                }
              }
              if (grandMeaningful >= 2) {
                dominatedByListChild = true;
              }
            }
          }
        }
        if (item.depth < 8 && child.children && child.children.length > 0 && !isAtomicBlockContainer(child)) {
          queue.push({ node: child, depth: item.depth + 1 });
        }
      }

      var afterLen = cand === unwrapped ? 0 : trailingSiblingTextLen(cand, unwrapped);
      var losesTrailingSiblings = totalTextLen > 0 && afterLen > totalTextLen * 0.2;
      if (meaningfulCount >= 1 && (!losesTrailingSiblings || keyedCount >= 2)) {
        var score = meaningfulCount * 10 + keyedCount * 6 - item.depth - (dominatedByListChild ? 25 : 0);
        if (score > bestScore) {
          bestScore = score;
          bestNode = cand;
        }
      }
    }

    var staticHeaders = collectStaticHeadersBefore(bestNode, searchRoot, win, baseUrl);
    return {
      listRoot: bestNode,
      staticHeaders: staticHeaders,
    };
  }

  function getTopViewportRect(targetEl, frameChain) {
    if (!targetEl || typeof targetEl.getBoundingClientRect !== "function") return null;
    var rect = null;
    try {
      rect = targetEl.getBoundingClientRect();
    } catch (_err) {
      return null;
    }
    var offsetLeft = 0;
    var offsetTop = 0;
    if (frameChain && frameChain.length > 0) {
      for (var i = 0; i < frameChain.length; i++) {
        var fr = frameChain[i];
        var fRect = fr.getBoundingClientRect();
        var fWin = (fr.ownerDocument && fr.ownerDocument.defaultView) || window;
        var fCs = getSafeComputedStyle(fWin, fr);
        var bl = fCs ? parseFloat(fCs.borderLeftWidth) || 0 : 0;
        var bt = fCs ? parseFloat(fCs.borderTopWidth) || 0 : 0;
        var pl = fCs ? parseFloat(fCs.paddingLeft) || 0 : 0;
        var pt = fCs ? parseFloat(fCs.paddingTop) || 0 : 0;
        offsetLeft += fRect.left + bl + pl;
        offsetTop += fRect.top + bt + pt;
      }
    }
    return {
      left: rect.left + offsetLeft,
      top: rect.top + offsetTop,
      width: rect.width,
      height: rect.height,
    };
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  var STYLES = [
    ":host{all:initial;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Segoe UI',sans-serif;color-scheme:light dark;}",
    "*,*::before,*::after{box-sizing:border-box;}",
    ".t3-root{--bg:#ffffff;--bg-muted:#f4f4f5;--border:#e4e4e7;--fg:#18181b;--fg-muted:#71717a;--primary:#2563eb;--primary-fg:#ffffff;--primary-soft:rgba(37,99,235,0.12);--warn-bg:rgba(245,158,11,0.12);--warn-border:rgba(245,158,11,0.45);--err-bg:rgba(239,68,68,0.12);--err-border:rgba(239,68,68,0.45);--err-fg:#b91c1c;--ok-bg:rgba(34,197,94,0.12);--ok-border:rgba(34,197,94,0.45);--ok-fg:#15803d;--shadow:0 12px 32px rgba(0,0,0,0.2);font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Segoe UI',sans-serif;color:var(--fg);font-size:13px;line-height:1.5;}",
    "@media (prefers-color-scheme: dark){.t3-root{--bg:#18181b;--bg-muted:#27272a;--border:#3f3f46;--fg:#f4f4f5;--fg-muted:#a1a1aa;--primary:#3b82f6;--primary-fg:#ffffff;--primary-soft:rgba(59,130,246,0.18);--warn-bg:rgba(245,158,11,0.16);--warn-border:rgba(245,158,11,0.45);--err-bg:rgba(239,68,68,0.16);--err-border:rgba(239,68,68,0.45);--err-fg:#fca5a5;--ok-bg:rgba(34,197,94,0.16);--ok-border:rgba(34,197,94,0.45);--ok-fg:#86efac;--shadow:0 12px 36px rgba(0,0,0,0.55);}.t3-picker-selected{border-color:#22c55e;background:rgba(34,197,94,0.18);}}",
    ".t3-fab-wrap{position:fixed;right:16px;bottom:calc(18px + env(safe-area-inset-bottom,0px));z-index:2147483646;display:inline-flex;align-items:center;border-radius:999px;border:1px solid var(--border);background:var(--bg);box-shadow:var(--shadow);overflow:hidden;opacity:0.92;transition:opacity .15s ease,transform .15s ease;}",
    ".t3-fab-wrap:hover{opacity:1;}",
    ".t3-fab-wrap.hidden{display:none;}",
    ".t3-fab-btn{appearance:none;border:0;background:transparent;color:var(--fg);font:600 13px/1 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;padding:0 12px 0 14px;min-height:36px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;}",
    ".t3-fab-btn:hover{background:var(--bg-muted);}",
    ".t3-fab-dot{width:8px;height:8px;border-radius:999px;background:var(--primary);display:inline-block;flex-shrink:0;}",
    ".t3-fab-hide{appearance:none;border:0;border-left:1px solid var(--border);background:transparent;color:var(--fg-muted);font:500 14px/1 sans-serif;min-height:36px;min-width:30px;padding:0 8px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;}",
    ".t3-fab-hide:hover{background:var(--bg-muted);color:var(--fg);}",
    ".t3-backdrop{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,0.48);backdrop-filter:blur(2px);display:flex;align-items:center;justify-content:center;padding:12px;}",
    ".t3-modal{width:100%;max-width:560px;max-height:90vh;display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--border);background:var(--bg);color:var(--fg);box-shadow:var(--shadow);overflow:hidden;}",
    ".t3-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 16px;border-bottom:1px solid var(--border);flex-shrink:0;}",
    ".t3-title{font-size:14px;font-weight:600;margin:0;}",
    ".t3-close{appearance:none;border:0;background:transparent;color:var(--fg-muted);width:32px;height:32px;border-radius:8px;cursor:pointer;font-size:18px;line-height:1;display:inline-flex;align-items:center;justify-content:center;}",
    ".t3-close:hover{background:var(--bg-muted);color:var(--fg);}",
    ".t3-body{padding:14px 16px;overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:12px;-webkit-overflow-scrolling:touch;}",
    ".t3-footer{padding:12px 16px;border-top:1px solid var(--border);display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-shrink:0;}",
    ".t3-field{display:flex;flex-direction:column;gap:5px;}",
    ".t3-label{font-size:12px;font-weight:600;color:var(--fg);}",
    ".t3-input{width:100%;min-height:36px;padding:7px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font:inherit;font-size:13px;outline:none;}",
    ".t3-input:focus{border-color:var(--primary);box-shadow:inset 0 0 0 1px var(--primary);}",
    ".t3-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;}",
    ".t3-chip{appearance:none;border:1px solid var(--border);background:var(--bg-muted);color:var(--fg-muted);border-radius:6px;padding:4px 8px;font:inherit;font-size:11px;cursor:pointer;min-height:28px;}",
    ".t3-chip:hover{color:var(--fg);}",
    ".t3-chip.active{border-color:var(--primary);background:var(--primary-soft);color:var(--primary);font-weight:600;}",
    ".t3-seg{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:3px;border-radius:8px;border:1px solid var(--border);background:var(--bg-muted);}",
    ".t3-seg-btn{appearance:none;border:0;background:transparent;color:var(--fg-muted);border-radius:6px;min-height:32px;font:inherit;font-size:12px;cursor:pointer;}",
    ".t3-seg-btn.active{background:var(--bg);color:var(--fg);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,0.08);}",
    ".t3-seg-btn:disabled{opacity:0.55;cursor:not-allowed;}",
    ".t3-tools-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px;}",
    ".t3-tool-btn{appearance:none;flex:1;min-width:110px;min-height:32px;padding:0 10px;border-radius:7px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font:inherit;font-size:12px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;}",
    ".t3-tool-btn:hover:not(:disabled){background:var(--bg-muted);}",
    ".t3-tool-btn:disabled{opacity:0.55;cursor:not-allowed;}",
    ".t3-progress-box{border-radius:8px;border:1px solid var(--border);background:var(--bg-muted);padding:16px 14px;display:flex;flex-direction:column;align-items:center;gap:10px;}",
    ".t3-progress-row{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:var(--fg);}",
    ".t3-picker-selected-layer{position:fixed;inset:0;pointer-events:none;z-index:2147483645;}",
    ".t3-picker-selected{position:fixed;pointer-events:none;z-index:2147483645;border:2px solid #16a34a;background:rgba(34,197,94,0.14);border-radius:4px;display:none;}",
    ".t3-picker-selected-badge{position:absolute;top:-1px;left:-1px;pointer-events:auto;cursor:pointer;padding:1px 6px;border-radius:0 0 5px 0;background:#16a34a;color:#ffffff;font:700 11px/1.35 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;box-shadow:0 1px 3px rgba(0,0,0,0.2);white-space:nowrap;}",
    ".t3-picker-highlight{position:fixed;pointer-events:none;z-index:2147483646;border:2px solid var(--primary);background:rgba(37,99,235,0.14);border-radius:4px;display:none;}",
    ".t3-picker-bar{position:fixed;top:calc(12px + env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);z-index:2147483647;max-width:calc(100vw - 24px);display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;padding:6px 10px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--fg);box-shadow:var(--shadow);}",
    ".t3-picker-status{font-size:12px;font-weight:600;color:var(--fg);padding:0 4px;white-space:nowrap;max-width:260px;overflow:hidden;text-overflow:ellipsis;}",
    ".t3-picker-btn{appearance:none;border:1px solid var(--border);background:var(--bg);color:var(--fg);border-radius:7px;min-height:32px;padding:0 10px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;}",
    ".t3-picker-btn:hover:not(:disabled){background:var(--bg-muted);}",
    ".t3-picker-btn.accent{border-color:var(--ok-border);background:var(--ok-bg);color:var(--ok-fg);}",
    ".t3-picker-btn.accent:hover:not(:disabled){opacity:0.9;}",
    ".t3-picker-btn.danger{border-color:var(--err-border);background:var(--err-bg);color:var(--err-fg);}",
    ".t3-picker-btn.danger:hover:not(:disabled){opacity:0.9;}",
    ".t3-picker-btn.primary{border-color:var(--primary);background:var(--primary);color:var(--primary-fg);}",
    ".t3-picker-btn.primary:hover:not(:disabled){opacity:0.92;}",
    ".t3-picker-btn:disabled{opacity:0.45;cursor:not-allowed;}",
    ".t3-banner{border-radius:8px;padding:9px 11px;font-size:12px;display:flex;flex-direction:column;gap:8px;}",
    ".t3-banner.warn{border:1px solid var(--warn-border);background:var(--warn-bg);color:var(--fg);}",
    ".t3-banner.err{border:1px solid var(--err-border);background:var(--err-bg);color:var(--err-fg);}",
    ".t3-banner.ok{border:1px solid var(--ok-border);background:var(--ok-bg);color:var(--ok-fg);}",
    ".t3-check-row{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;}",
    ".t3-radio-row{display:flex;flex-wrap:wrap;gap:8px;}",
    ".t3-radio-btn{appearance:none;border:1px solid var(--border);background:var(--bg);color:var(--fg-muted);border-radius:6px;padding:5px 10px;min-height:32px;font:inherit;font-size:12px;cursor:pointer;}",
    ".t3-radio-btn.active{border-color:var(--primary);background:var(--primary-soft);color:var(--fg);font-weight:600;}",
    ".t3-preview-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;}",
    ".t3-badges{display:flex;flex-wrap:wrap;gap:5px;}",
    ".t3-badge{display:inline-flex;align-items:center;padding:2px 7px;border-radius:5px;border:1px solid var(--border);background:var(--bg-muted);color:var(--fg-muted);font-size:11px;}",
    ".t3-badge.info{border-color:var(--primary);background:var(--primary-soft);color:var(--primary);}",
    ".t3-pre{margin:0;max-height:220px;overflow-y:auto;white-space:pre-wrap;word-break:break-word;border-radius:8px;border:1px solid var(--border);background:var(--bg-muted);padding:10px 12px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;line-height:1.5;color:var(--fg);}",
    ".t3-loading{display:flex;align-items:center;justify-content:center;gap:8px;padding:32px 12px;color:var(--fg-muted);font-size:13px;}",
    ".t3-spinner{width:16px;height:16px;border-radius:999px;border:2px solid var(--border);border-top-color:var(--primary);animation:t3spin .75s linear infinite;}",
    "@keyframes t3spin{to{transform:rotate(360deg);}}",
    ".t3-btn{appearance:none;border:1px solid var(--border);background:var(--bg);color:var(--fg);border-radius:8px;min-height:36px;padding:0 14px;font:inherit;font-size:13px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;}",
    ".t3-btn:hover:not(:disabled){background:var(--bg-muted);}",
    ".t3-btn.primary{border-color:var(--primary);background:var(--primary);color:var(--primary-fg);}",
    ".t3-btn.primary:hover:not(:disabled){opacity:0.92;}",
    ".t3-btn:disabled{opacity:0.55;cursor:not-allowed;}",
    ".t3-link{color:var(--primary);text-decoration:underline;font-weight:500;}",
  ].join("");

  var shadow = uiHost.attachShadow({ mode: "closed" });
  var styleNode = document.createElement("style");
  styleNode.textContent = STYLES;
  shadow.appendChild(styleNode);

  var rootEl = el("div", "t3-root");
  shadow.appendChild(rootEl);

  var fabWrap = el("div", "t3-fab-wrap hidden");
  var fabBtn = el("button", "t3-fab-btn");
  fabBtn.type = "button";
  fabBtn.setAttribute("aria-label", "剪藏当前网页到 T3 资料库");
  fabBtn.appendChild(el("span", "t3-fab-dot"));
  fabBtn.appendChild(el("span", "", "存 T3"));

  var fabHideBtn = el("button", "t3-fab-hide", "×");
  fabHideBtn.type = "button";
  fabHideBtn.setAttribute("aria-label", "隐藏悬浮剪藏按钮");

  fabWrap.appendChild(fabBtn);
  fabWrap.appendChild(fabHideBtn);
  rootEl.appendChild(fabWrap);

  var modalMount = el("div", "");
  rootEl.appendChild(modalMount);

  var pickerMount = el("div", "");
  rootEl.appendChild(pickerMount);

  var fabHidden = false;
  var modalOpen = false;
  var pickerActive = false;
  var activePickerCleanup = null;
  var activeScrollCancel = null;
  var autoCloseTimer = null;
  var activeCaptureSeq = 0;

  function applyFabVisibility() {
    if (fabHidden || pickerActive) {
      fabWrap.classList.add("hidden");
    } else {
      fabWrap.classList.remove("hidden");
    }
  }

  function setFabHidden(next) {
    fabHidden = Boolean(next);
    applyFabVisibility();
    void gmSetValue(HIDE_FAB_KEY, fabHidden);
  }

  function mountHost() {
    var target = document.body || document.documentElement;
    if (target && !uiHost.parentNode) {
      target.appendChild(uiHost);
    }
  }

  function closeModal() {
    if (activePickerCleanup) {
      var cleanupPicker = activePickerCleanup;
      activePickerCleanup = null;
      cleanupPicker(false);
    }
    if (activeScrollCancel) {
      var cancelScroll = activeScrollCancel;
      activeScrollCancel = null;
      cancelScroll();
    }
    modalOpen = false;
    pickerActive = false;
    activeCaptureSeq += 1;
    if (autoCloseTimer !== null) {
      window.clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    clearChildren(pickerMount);
    clearChildren(modalMount);
    applyFabVisibility();
    window.removeEventListener("keydown", onModalKeyDown, true);
  }

  function onModalKeyDown(event) {
    if (pickerActive) return;
    if (event.key === "Escape" && modalOpen) {
      event.preventDefault();
      closeModal();
    }
  }

  function waitScrollStep(ms, session) {
    return new Promise(function (resolve) {
      if (session.cancelled || session.stopRequested) {
        resolve();
        return;
      }
      var timer = window.setTimeout(function () {
        session.wake = null;
        resolve();
      }, ms);
      session.wake = function () {
        window.clearTimeout(timer);
        session.wake = null;
        resolve();
      };
    });
  }

  function openClipModal(preCapturedSnapshot) {
    mountHost();
    if (modalOpen) {
      closeModal();
    }
    modalOpen = true;
    var snapshot = preCapturedSnapshot || extractPageSnapshot();
    var state = {
      mode: "main",
      loading: true,
      committing: false,
      scrolling: false,
      scrollSteps: 0,
      scrollBlocks: 0,
      capture: null,
      folders: [],
      title: snapshot.title || "",
      titleTouched: false,
      folder: "",
      folderTouched: false,
      conflictStrategy: "overwrite",
      saveDuplicateCopy: false,
      error: null,
      authError: false,
      success: null,
    };

    var backdrop = el("div", "t3-backdrop");
    var modal = el("div", "t3-modal");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "剪藏到 T3 资料库");

    var header = el("div", "t3-header");
    header.appendChild(el("h2", "t3-title", "剪藏到 T3 资料库"));
    var closeBtn = el("button", "t3-close", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "关闭");
    closeBtn.addEventListener("click", function () {
      if (!state.committing) closeModal();
    });
    header.appendChild(closeBtn);

    var bodyEl = el("div", "t3-body");
    var footerEl = el("div", "t3-footer");

    var cancelBtn = el("button", "t3-btn", "取消");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", function () {
      if (!state.committing) closeModal();
    });

    var commitBtn = el("button", "t3-btn primary", "存入资料库");
    commitBtn.type = "button";

    footerEl.appendChild(cancelBtn);
    footerEl.appendChild(commitBtn);

    modal.appendChild(header);
    modal.appendChild(bodyEl);
    modal.appendChild(footerEl);
    backdrop.appendChild(modal);
    backdrop.addEventListener("click", function (event) {
      if (event.target === backdrop && !state.committing) {
        closeModal();
      }
    });

    clearChildren(modalMount);
    modalMount.appendChild(backdrop);
    window.addEventListener("keydown", onModalKeyDown, true);

    var cachedFullBodySnapshot = null;
    var cachedFullBodyDoc = null;
    var activeScrollSession = null;
    var activeProgressLabel = null;

    function isOwnUiEvent(event) {
      if (!event) return false;
      if (isHostNode(event.target)) return true;
      if (typeof event.composedPath === "function") {
        var path = event.composedPath();
        if (path && path.indexOf(uiHost) !== -1) return true;
      }
      return false;
    }

    function startRegionPicker() {
      if (!modalOpen || state.committing || state.scrolling || pickerActive) return;
      pickerActive = true;
      backdrop.style.display = "none";
      applyFabVisibility();

      clearChildren(pickerMount);
      var selectedLayerEl = el("div", "t3-picker-selected-layer");
      var highlightEl = el("div", "t3-picker-highlight");
      var barEl = el("div", "t3-picker-bar");
      barEl.setAttribute("role", "toolbar");
      barEl.setAttribute("aria-label", "选择剪藏区域");

      var statusEl = el("span", "t3-picker-status", "点选内容区");
      var expandBtn = el("button", "t3-picker-btn", "扩大一层");
      expandBtn.type = "button";
      expandBtn.title = "扩大一层 (↑)";
      var shrinkBtn = el("button", "t3-picker-btn", "缩小一层");
      shrinkBtn.type = "button";
      shrinkBtn.title = "缩小一层 (↓)";
      var toggleSelectBtn = el("button", "t3-picker-btn", "加入选区");
      toggleSelectBtn.type = "button";
      toggleSelectBtn.title = "加入或移出选区 (Space)";
      var clearBtn = el("button", "t3-picker-btn", "清空");
      clearBtn.type = "button";
      clearBtn.title = "清空已选模块";
      var confirmBtn = el("button", "t3-picker-btn primary", "确认");
      confirmBtn.type = "button";
      var pickerCancelBtn = el("button", "t3-picker-btn", "取消");
      pickerCancelBtn.type = "button";

      barEl.appendChild(statusEl);
      barEl.appendChild(expandBtn);
      barEl.appendChild(shrinkBtn);
      barEl.appendChild(toggleSelectBtn);
      barEl.appendChild(clearBtn);
      barEl.appendChild(confirmBtn);
      barEl.appendChild(pickerCancelBtn);
      pickerMount.appendChild(selectedLayerEl);
      pickerMount.appendChild(highlightEl);
      pickerMount.appendChild(barEl);

      var locked = false;
      var currentEl = null;
      var currentDoc = null;
      var currentFrameChain = [];
      var drillStack = [];
      var selectedItems = [];
      var selectedBoxPool = [];
      var statusHint = "";
      var boundListeners = [];

      function addBound(target, type, fn, capture) {
        if (!target || typeof target.addEventListener !== "function") return;
        target.addEventListener(type, fn, capture);
        boundListeners.push({ target: target, type: type, fn: fn, capture: capture });
      }

      function normalizeTargetElement(rawTarget, doc) {
        if (!rawTarget) return null;
        var elNode = rawTarget.nodeType === 1 ? rawTarget : rawTarget.parentElement;
        if (!elNode || isHostNode(elNode)) return null;
        if (doc && elNode === doc.documentElement) {
          return doc.body || null;
        }
        return elNode;
      }

      function isSameItem(a, b) {
        return Boolean(a && b && a.el === b.el && a.doc === b.doc);
      }

      function isAncestorOfItem(ancestor, descendant) {
        if (!ancestor || !descendant || ancestor.doc !== descendant.doc) return false;
        if (!ancestor.el || !descendant.el || ancestor.el === descendant.el) return false;
        return typeof ancestor.el.contains === "function" && ancestor.el.contains(descendant.el);
      }

      function findSelectedIndex(targetEl, targetDoc) {
        if (!targetEl) return -1;
        for (var i = 0; i < selectedItems.length; i++) {
          if (selectedItems[i].el === targetEl && selectedItems[i].doc === targetDoc) {
            return i;
          }
        }
        return -1;
      }

      function findContainingSelectedIndex(targetEl, targetDoc) {
        if (!targetEl) return -1;
        for (var i = 0; i < selectedItems.length; i++) {
          var item = selectedItems[i];
          if (
            item.doc === targetDoc &&
            item.el !== targetEl &&
            typeof item.el.contains === "function" &&
            item.el.contains(targetEl)
          ) {
            return i;
          }
        }
        return -1;
      }

      function dedupeAncestorItems(items) {
        var result = [];
        for (var i = 0; i < items.length; i++) {
          var cur = items[i];
          if (!cur || !cur.el || !cur.doc) continue;
          var covered = false;
          for (var j = 0; j < items.length; j++) {
            if (i === j) continue;
            var other = items[j];
            if (!other || !other.el || !other.doc) continue;
            if (isAncestorOfItem(other, cur)) {
              covered = true;
              break;
            }
            if (j < i && isSameItem(other, cur)) {
              covered = true;
              break;
            }
          }
          if (!covered) {
            result.push(cur);
          }
        }
        return result;
      }

      function canExpandCurrent() {
        return Boolean(
          currentEl &&
            currentDoc &&
            currentEl !== currentDoc.body &&
            currentEl.parentElement &&
            currentEl.parentElement !== currentDoc.documentElement,
        );
      }

      function syncSelectedBoxes() {
        while (selectedBoxPool.length < selectedItems.length) {
          (function () {
            var box = el("div", "t3-picker-selected");
            var badge = el("span", "t3-picker-selected-badge", "");
            var rec = { box: box, badge: badge, index: selectedBoxPool.length };
            badge.addEventListener("click", function (event) {
              event.preventDefault();
              event.stopPropagation();
              var picked = selectedItems[rec.index];
              if (!picked) return;
              locked = true;
              currentEl = picked.el;
              currentDoc = picked.doc;
              currentFrameChain = picked.frameChain ? picked.frameChain.slice() : [];
              drillStack = [];
              statusHint = "";
              syncPickerUi();
            });
            box.appendChild(badge);
            selectedLayerEl.appendChild(box);
            selectedBoxPool.push(rec);
          })();
        }
        while (selectedBoxPool.length > selectedItems.length) {
          var removed = selectedBoxPool.pop();
          if (removed && removed.box.parentNode) {
            removed.box.parentNode.removeChild(removed.box);
          }
        }
        for (var i = 0; i < selectedItems.length; i++) {
          var item = selectedItems[i];
          var boxRec = selectedBoxPool[i];
          boxRec.index = i;
          boxRec.box.setAttribute("data-t3-selected-index", String(i + 1));
          boxRec.badge.textContent = "#" + String(i + 1);
          boxRec.badge.title = "点击锁定 #" + String(i + 1) + " 模块";
          var rect = getTopViewportRect(item.el, item.frameChain);
          if (rect && (rect.width > 0 || rect.height > 0)) {
            boxRec.box.style.display = "block";
            boxRec.box.style.left = String(Math.round(rect.left)) + "px";
            boxRec.box.style.top = String(Math.round(rect.top)) + "px";
            boxRec.box.style.width = String(Math.max(0, Math.round(rect.width))) + "px";
            boxRec.box.style.height = String(Math.max(0, Math.round(rect.height))) + "px";
          } else {
            boxRec.box.style.display = "none";
          }
        }
      }

      function syncPickerUi() {
        syncSelectedBoxes();

        if (currentEl) {
          var rect = getTopViewportRect(currentEl, currentFrameChain);
          if (rect && (rect.width > 0 || rect.height > 0)) {
            highlightEl.style.display = "block";
            highlightEl.style.left = String(Math.round(rect.left)) + "px";
            highlightEl.style.top = String(Math.round(rect.top)) + "px";
            highlightEl.style.width = String(Math.max(0, Math.round(rect.width))) + "px";
            highlightEl.style.height = String(Math.max(0, Math.round(rect.height))) + "px";
          } else {
            highlightEl.style.display = "none";
          }
        } else {
          highlightEl.style.display = "none";
        }

        if (selectedItems.length > 0) {
          var countLabel = "已选 " + String(selectedItems.length) + " 块";
          if (statusHint) {
            statusEl.textContent = countLabel + " · " + statusHint;
          } else if (currentEl && locked) {
            var lockedTag = (currentEl.tagName || "div").toLowerCase();
            var lockedChars = textLengthOf(currentEl);
            statusEl.textContent =
              countLabel + " · " + lockedTag + " · " + formatCount(lockedChars) + " 字";
          } else {
            statusEl.textContent = countLabel;
          }
        } else if (currentEl) {
          var tag = (currentEl.tagName || "div").toLowerCase();
          var chars = textLengthOf(currentEl);
          statusEl.textContent = tag + " · " + formatCount(chars) + " 字";
        } else {
          statusEl.textContent = "点选内容区";
        }

        expandBtn.disabled = !canExpandCurrent();
        shrinkBtn.disabled = drillStack.length === 0;

        var isCurrentSelected = Boolean(currentEl && findSelectedIndex(currentEl, currentDoc) !== -1);
        toggleSelectBtn.textContent = isCurrentSelected ? "移出选区" : "加入选区";
        toggleSelectBtn.disabled = !currentEl;
        if (isCurrentSelected) {
          toggleSelectBtn.classList.add("danger");
          toggleSelectBtn.classList.remove("accent");
        } else {
          toggleSelectBtn.classList.remove("danger");
          if (currentEl) {
            toggleSelectBtn.classList.add("accent");
          } else {
            toggleSelectBtn.classList.remove("accent");
          }
        }

        clearBtn.disabled = selectedItems.length === 0;

        if (selectedItems.length > 0) {
          confirmBtn.textContent = "确认 (" + String(selectedItems.length) + " 块)";
          confirmBtn.disabled = false;
        } else {
          confirmBtn.textContent = "确认";
          confirmBtn.disabled = !currentEl;
        }
      }

      function stopPicker(restoreModal) {
        for (var i = 0; i < boundListeners.length; i++) {
          var rec = boundListeners[i];
          try {
            rec.target.removeEventListener(rec.type, rec.fn, rec.capture);
          } catch (_err) {
            // Ignore detached iframe windows.
          }
        }
        boundListeners.length = 0;
        selectedItems = [];
        selectedBoxPool.length = 0;
        clearChildren(pickerMount);
        pickerActive = false;
        activePickerCleanup = null;
        applyFabVisibility();
        if (restoreModal && modalOpen) {
          backdrop.style.display = "";
        }
      }

      function expandLevel() {
        if (!canExpandCurrent()) return;
        locked = true;
        statusHint = "";
        drillStack.push(currentEl);
        currentEl = currentEl.parentElement;
        syncPickerUi();
      }

      function shrinkLevel() {
        if (drillStack.length === 0) return;
        locked = true;
        statusHint = "";
        currentEl = drillStack.pop();
        syncPickerUi();
      }

      function toggleCurrentInSelection() {
        if (!currentEl || !currentDoc) return;
        var existingIdx = findSelectedIndex(currentEl, currentDoc);
        if (existingIdx !== -1) {
          selectedItems.splice(existingIdx, 1);
          locked = false;
          currentEl = null;
          currentDoc = null;
          currentFrameChain = [];
          drillStack = [];
          statusHint = "";
          syncPickerUi();
          return;
        }

        var ancestorIdx = findContainingSelectedIndex(currentEl, currentDoc);
        if (ancestorIdx !== -1) {
          locked = false;
          currentEl = null;
          currentDoc = null;
          currentFrameChain = [];
          drillStack = [];
          statusHint = "已包含在 #" + String(ancestorIdx + 1) + " 中";
          syncPickerUi();
          return;
        }

        var newItem = {
          el: currentEl,
          doc: currentDoc,
          frameChain: currentFrameChain ? currentFrameChain.slice() : [],
        };
        var nextSelected = [];
        var inserted = false;
        for (var i = 0; i < selectedItems.length; i++) {
          var existing = selectedItems[i];
          if (isAncestorOfItem(newItem, existing)) {
            if (!inserted) {
              nextSelected.push(newItem);
              inserted = true;
            }
            continue;
          }
          nextSelected.push(existing);
        }
        if (!inserted) {
          nextSelected.push(newItem);
        }
        selectedItems = nextSelected;
        locked = false;
        currentEl = null;
        currentDoc = null;
        currentFrameChain = [];
        drillStack = [];
        statusHint = "";
        syncPickerUi();
      }

      function clearSelection() {
        if (selectedItems.length === 0) return;
        selectedItems = [];
        statusHint = "";
        syncPickerUi();
      }

      function confirmPick() {
        var rawItems = [];
        if (selectedItems.length === 0) {
          if (!currentEl || !currentDoc) return;
          rawItems.push({
            el: currentEl,
            doc: currentDoc,
            frameChain: currentFrameChain ? currentFrameChain.slice() : [],
          });
        } else {
          rawItems = selectedItems.slice();
          if (locked && currentEl && currentDoc) {
            var candidateItem = {
              el: currentEl,
              doc: currentDoc,
              frameChain: currentFrameChain ? currentFrameChain.slice() : [],
            };
            var overlaps = false;
            for (var si = 0; si < rawItems.length; si++) {
              if (
                isSameItem(rawItems[si], candidateItem) ||
                isAncestorOfItem(rawItems[si], candidateItem) ||
                isAncestorOfItem(candidateItem, rawItems[si])
              ) {
                overlaps = true;
                break;
              }
            }
            if (!overlaps) {
              rawItems.push(candidateItem);
            }
          }
        }

        var finalItems = dedupeAncestorItems(rawItems);
        if (finalItems.length === 0) return;
        stopPicker(true);

        var mergedHtml = "";
        var mergedText = "";
        var activeDoc = finalItems[0].doc;
        var activeRoot = finalItems[0].el;
        var fromFullBody = false;

        if (finalItems.length === 1) {
          var singleExtracted = extractElementSnapshot(activeRoot, activeDoc);
          mergedHtml = singleExtracted.html;
          mergedText = singleExtracted.text;
          fromFullBody = activeRoot === activeDoc.body;
        } else {
          var htmlParts = [];
          var textParts = [];
          for (var bi = 0; bi < finalItems.length; bi++) {
            var part = extractElementSnapshot(finalItems[bi].el, finalItems[bi].doc);
            if (part.html) {
              htmlParts.push('<section data-t3-picked-block="1">' + part.html + "</section>");
            }
            var trimmedPartText = part.text ? part.text.trim() : "";
            if (trimmedPartText) {
              textParts.push(trimmedPartText);
            }
          }
          mergedHtml = htmlParts.join("\\n<hr />\\n");
          mergedText = textParts.join("\\n\\n");
        }

        var fallbackTitle =
          snapshot.title ||
          cleanTitleText(document.title) ||
          (activeDoc !== document ? cleanTitleText(activeDoc.title) : "") ||
          "";
        snapshot = {
          url: window.location.href,
          title: fallbackTitle,
          html: mergedHtml,
          text: mergedText,
          selectionOnly: false,
          fromFullBody: fromFullBody,
          activeDoc: activeDoc,
          activeRoot: activeRoot,
          customPicked: true,
          pickedBlockCount: finalItems.length,
          scrollCollected: false,
          scrollBlockCount: 0,
        };
        cachedFullBodySnapshot = null;
        cachedFullBodyDoc = null;
        runCapture(state.mode);
      }

      expandBtn.addEventListener("click", function () {
        expandLevel();
      });
      shrinkBtn.addEventListener("click", function () {
        shrinkLevel();
      });
      toggleSelectBtn.addEventListener("click", function () {
        toggleCurrentInSelection();
      });
      clearBtn.addEventListener("click", function () {
        clearSelection();
      });
      confirmBtn.addEventListener("click", function () {
        confirmPick();
      });
      pickerCancelBtn.addEventListener("click", function () {
        stopPicker(true);
      });

      var pickerDocs = collectAccessibleDocuments(document, 3);
      var onViewportChange = function () {
        if (currentEl || selectedItems.length > 0) syncPickerUi();
      };
      addBound(window, "scroll", onViewportChange, true);
      addBound(window, "resize", onViewportChange, false);

      for (var di = 0; di < pickerDocs.length; di++) {
        (function (entry) {
          var onMouseMove = function (event) {
            if (!pickerActive || locked || isOwnUiEvent(event)) return;
            var candidate = normalizeTargetElement(event.target, entry.doc);
            if (!candidate) return;
            if (candidate !== currentEl || entry.doc !== currentDoc) {
              currentEl = candidate;
              currentDoc = entry.doc;
              currentFrameChain = entry.frameChain;
              drillStack = [];
              statusHint = "";
              syncPickerUi();
            }
          };

          var onClick = function (event) {
            if (!pickerActive || isOwnUiEvent(event)) return;
            event.preventDefault();
            event.stopPropagation();
            if (typeof event.stopImmediatePropagation === "function") {
              event.stopImmediatePropagation();
            }
            var candidate = normalizeTargetElement(event.target, entry.doc);
            if (!candidate) return;
            locked = true;
            currentEl = candidate;
            currentDoc = entry.doc;
            currentFrameChain = entry.frameChain;
            drillStack = [];
            statusHint = "";
            syncPickerUi();
          };

          var onKeyDown = function (event) {
            if (!pickerActive) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (typeof event.stopImmediatePropagation === "function") {
                event.stopImmediatePropagation();
              }
              stopPicker(true);
              return;
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              event.stopPropagation();
              if (typeof event.stopImmediatePropagation === "function") {
                event.stopImmediatePropagation();
              }
              expandLevel();
              return;
            }
            if (event.key === "ArrowDown") {
              event.preventDefault();
              event.stopPropagation();
              if (typeof event.stopImmediatePropagation === "function") {
                event.stopImmediatePropagation();
              }
              shrinkLevel();
              return;
            }
            if ((event.key === " " || event.code === "Space") && !isOwnUiEvent(event) && currentEl) {
              event.preventDefault();
              event.stopPropagation();
              if (typeof event.stopImmediatePropagation === "function") {
                event.stopImmediatePropagation();
              }
              toggleCurrentInSelection();
              return;
            }
            if (
              event.key === "Enter" &&
              !isOwnUiEvent(event) &&
              (selectedItems.length > 0 || currentEl)
            ) {
              event.preventDefault();
              event.stopPropagation();
              if (typeof event.stopImmediatePropagation === "function") {
                event.stopImmediatePropagation();
              }
              confirmPick();
            }
          };

          var onPointerBlock = function (event) {
            if (!pickerActive || isOwnUiEvent(event)) return;
            event.stopPropagation();
            if (typeof event.stopImmediatePropagation === "function") {
              event.stopImmediatePropagation();
            }
          };

          addBound(entry.doc, "mousemove", onMouseMove, true);
          addBound(entry.doc, "pointerdown", onPointerBlock, true);
          addBound(entry.doc, "mousedown", onPointerBlock, true);
          addBound(entry.doc, "mouseup", onPointerBlock, true);
          addBound(entry.doc, "click", onClick, true);
          addBound(entry.doc, "keydown", onKeyDown, true);
          if (entry.win && entry.win !== window) {
            addBound(entry.win, "scroll", onViewportChange, true);
            addBound(entry.win, "resize", onViewportChange, false);
          }
        })(pickerDocs[di]);
      }

      activePickerCleanup = stopPicker;
      syncPickerUi();
    }

    function startScrollCollect() {
      if (!modalOpen || state.loading || state.committing || state.scrolling) return;

      var targetDoc = snapshot.activeDoc || document;
      var targetWin = (targetDoc && targetDoc.defaultView) || window;
      var baseUrl = getDocumentBaseUrl(targetDoc);
      var targetEl =
        snapshot.activeRoot && targetDoc && targetDoc.contains(snapshot.activeRoot)
          ? snapshot.activeRoot
          : pickContentRootInDoc(targetDoc) || (targetDoc && targetDoc.body) || document.body;

      var scrollContainer = findScrollContainer(targetEl, targetDoc);
      var origScrollTop = scrollContainer ? scrollContainer.scrollTop || 0 : 0;

      var session = { cancelled: false, stopRequested: false, wake: null };
      activeScrollSession = session;
      activeScrollCancel = function () {
        session.cancelled = true;
        if (session.wake) session.wake();
      };

      state.scrolling = true;
      state.scrollSteps = 0;
      state.scrollBlocks = 0;
      state.error = null;
      state.authError = false;
      renderBody();

      var MAX_STEPS = 80;
      var MAX_DURATION_MS = 20000;
      var STEP_DELAY_MS = 100;
      var startedAt = Date.now();
      var blockOrder = [];
      var blockMap = Object.create(null);
      var staticHeaderClones = [];
      var staticHeaderKeys = Object.create(null);
      var listRoot = targetEl;

      function updateProgressText() {
        if (activeProgressLabel) {
          activeProgressLabel.textContent =
            "正在滚动采全… 已扫 " +
            String(state.scrollSteps) +
            " 屏 · " +
            String(state.scrollBlocks) +
            " 块";
        }
      }

      function scanVisibleBlocks() {
        if (!listRoot || !listRoot.children) return;
        for (var i = 0; i < listRoot.children.length; i++) {
          var child = listRoot.children[i];
          if (isEmptyOrPlaceholderBlock(child, targetWin, baseUrl)) continue;
          var key = computeBlockKey(child);
          if (!key || staticHeaderKeys[key]) continue;
          var clone = child.cloneNode(true);
          cleanClonedDom(child, clone, targetDoc);
          normalizeDiscourseNodes(clone);
          var newTextLen = textLengthOf(clone);
          var newImgCount = clone.querySelectorAll("img[src]").length;
          if (newTextLen === 0 && newImgCount === 0 && !clone.querySelector("table,pre,code,blockquote")) {
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(blockMap, key)) {
            var idx = blockMap[key];
            var prev = blockOrder[idx];
            if (newTextLen > prev.textLen || newImgCount > prev.imgCount) {
              blockOrder[idx] = {
                key: key,
                clone: clone,
                textLen: newTextLen,
                imgCount: newImgCount,
              };
            }
          } else {
            blockMap[key] = blockOrder.length;
            blockOrder.push({
              key: key,
              clone: clone,
              textLen: newTextLen,
              imgCount: newImgCount,
            });
          }
        }
      }

      (function runLoop() {
        var initPromise = Promise.resolve();
        if (scrollContainer && origScrollTop > 0) {
          try {
            scrollContainer.scrollTop = 0;
          } catch (_err) {
            // Ignore read-only scrollTop.
          }
          initPromise = waitScrollStep(STEP_DELAY_MS, session);
        }

        var lastBottomScrollHeight = 0;
        var stableBottomCount = 0;
        var stepIndex = 0;

        function finishCollect() {
          if (scrollContainer) {
            try {
              scrollContainer.scrollTop = origScrollTop;
            } catch (_err) {
              // Ignore restore errors.
            }
          }
          if (activeScrollSession === session) {
            activeScrollSession = null;
            activeScrollCancel = null;
          }
          if (session.cancelled || !modalOpen) return;

          state.scrolling = false;

          var articleWrap = (targetDoc || document).createElement("article");
          for (var hi = 0; hi < staticHeaderClones.length; hi++) {
            articleWrap.appendChild(staticHeaderClones[hi]);
          }
          for (var bi = 0; bi < blockOrder.length; bi++) {
            articleWrap.appendChild(blockOrder[bi].clone);
          }

          var collectedHtml = serializeDetachedElement(articleWrap);
          var collectedText = stripInvisibleWatermarkChars(articleWrap.textContent || "");

          if (blockOrder.length === 0 && collectedText.trim().length === 0) {
            state.error = "未能采集到有效内容块，可尝试先使用「重选区域」定位正文容器。";
            renderBody();
            return;
          }

          snapshot = {
            url: window.location.href,
            title: snapshot.title || cleanTitleText(document.title) || "",
            html: collectedHtml,
            text: collectedText,
            selectionOnly: false,
            fromFullBody: false,
            activeDoc: targetDoc,
            activeRoot: targetEl,
            customPicked: snapshot.customPicked,
            pickedBlockCount: snapshot.pickedBlockCount || 0,
            scrollCollected: true,
            scrollBlockCount: blockOrder.length,
          };
          cachedFullBodySnapshot = null;
          cachedFullBodyDoc = null;
          runCapture(state.mode);
        }

        function nextStep() {
          if (session.cancelled || session.stopRequested || !modalOpen) {
            finishCollect();
            return;
          }

          scanVisibleBlocks();
          stepIndex += 1;
          state.scrollSteps = stepIndex;
          state.scrollBlocks = blockOrder.length;
          updateProgressText();

          var clientH =
            (scrollContainer && scrollContainer.clientHeight) ||
            (targetWin && targetWin.innerHeight) ||
            600;
          var scrollH = (scrollContainer && scrollContainer.scrollHeight) || clientH;
          var curTop = (scrollContainer && scrollContainer.scrollTop) || 0;
          var atBottom = curTop + clientH >= scrollH - 4;

          if (atBottom) {
            if (scrollH <= lastBottomScrollHeight) {
              stableBottomCount += 1;
            } else {
              stableBottomCount = 1;
              lastBottomScrollHeight = scrollH;
            }
          } else {
            stableBottomCount = 0;
            lastBottomScrollHeight = scrollH;
          }

          if (
            stableBottomCount >= 2 ||
            stepIndex >= MAX_STEPS ||
            Date.now() - startedAt >= MAX_DURATION_MS ||
            session.stopRequested ||
            session.cancelled
          ) {
            finishCollect();
            return;
          }

          if (scrollContainer) {
            var stepPx = Math.max(120, Math.min(Math.floor(clientH * 0.7), Math.max(120, clientH - 40)));
            var maxTop = Math.max(0, scrollH - clientH);
            var nextTop = Math.min(maxTop, curTop + stepPx);
            if (nextTop > curTop) {
              try {
                scrollContainer.scrollTop = nextTop;
              } catch (_err) {
                // Ignore scrollTop errors.
              }
            }
          }

          waitScrollStep(STEP_DELAY_MS, session).then(nextStep, finishCollect);
        }

        initPromise
          .then(function () {
            if (session.cancelled || !modalOpen) {
              finishCollect();
              return;
            }
            var found = findBlockListRoot(targetEl, scrollContainer);
            listRoot = found.listRoot || targetEl;
            var headers = found.staticHeaders || [];
            for (var hi = 0; hi < headers.length; hi++) {
              var hNode = headers[hi];
              var hKey = computeBlockKey(hNode);
              if (hKey) staticHeaderKeys[hKey] = true;
              var hClone = hNode.cloneNode(true);
              cleanClonedDom(hNode, hClone, targetDoc);
              normalizeDiscourseNodes(hClone);
              staticHeaderClones.push(hClone);
            }
            nextStep();
          })
          .catch(finishCollect);
      })();
    }

    function renderErrorBanner(container) {
      if (!state.error) return;
      var box = el("div", "t3-banner err");
      box.setAttribute("role", "alert");
      if (state.authError) {
        var line = el("div", "");
        line.appendChild(document.createTextNode("剪藏令牌无效或已停用。请打开 "));
        var link = el("a", "t3-link", T3_ORIGIN + "/library");
        link.href = T3_ORIGIN + "/library";
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        line.appendChild(link);
        line.appendChild(document.createTextNode(" →「剪藏网页」→「脚本剪藏」重新安装脚本。"));
        box.appendChild(line);
      } else {
        box.appendChild(el("div", "", state.error));
      }
      container.appendChild(box);
    }

    var activeFolderChipsMount = null;
    var activeFolderInput = null;

    function renderFolderChips() {
      if (!activeFolderChipsMount) return;
      clearChildren(activeFolderChipsMount);
      if (state.folders.length === 0) {
        activeFolderChipsMount.style.display = "none";
        return;
      }
      activeFolderChipsMount.style.display = "";
      var limit = Math.min(state.folders.length, 10);
      for (var fi = 0; fi < limit; fi++) {
        (function (folderItem) {
          var chip = el(
            "button",
            "t3-chip" + (state.folder.trim() === folderItem.path ? " active" : ""),
            folderItem.path,
          );
          chip.type = "button";
          chip.disabled = state.committing || state.scrolling;
          chip.addEventListener("click", function () {
            state.folder = folderItem.path;
            state.folderTouched = true;
            if (activeFolderInput) activeFolderInput.value = folderItem.path;
            renderFolderChips();
          });
          activeFolderChipsMount.appendChild(chip);
        })(state.folders[fi]);
      }
    }

    function renderToolButtonsRow(container) {
      var toolsRow = el("div", "t3-tools-row");
      var pickBtn = el("button", "t3-tool-btn", "重选区域");
      pickBtn.type = "button";
      pickBtn.disabled = state.loading || state.committing || state.scrolling;
      pickBtn.addEventListener("click", function () {
        startRegionPicker();
      });

      var scrollBtn = el("button", "t3-tool-btn", "滚动采全");
      scrollBtn.type = "button";
      scrollBtn.disabled = state.loading || state.committing || state.scrolling;
      scrollBtn.addEventListener("click", function () {
        startScrollCollect();
      });

      toolsRow.appendChild(pickBtn);
      toolsRow.appendChild(scrollBtn);
      container.appendChild(toolsRow);
    }

    function renderBody() {
      clearChildren(bodyEl);
      activeFolderChipsMount = null;
      activeFolderInput = null;
      activeProgressLabel = null;

      if (state.success) {
        var okBox = el("div", "t3-banner ok");
        okBox.setAttribute("role", "status");
        var headline = state.success.skipped
          ? "资料库已有相同内容：" + state.success.path
          : state.success.overwritten
            ? "已覆盖更新：" + state.success.path
            : "已存入资料库：" + state.success.path;
        okBox.appendChild(el("div", "", headline));
        if (state.success.indexTriggered) {
          okBox.appendChild(el("div", "", "后台正在更新索引…"));
        }
        var openLink = el("a", "t3-link", "前往 T3 资料库查看");
        openLink.href = T3_ORIGIN + "/library";
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        okBox.appendChild(openLink);
        bodyEl.appendChild(okBox);
        cancelBtn.textContent = "关闭";
        cancelBtn.disabled = false;
        commitBtn.style.display = "none";
        return;
      }

      commitBtn.style.display = "";
      cancelBtn.textContent = "取消";
      cancelBtn.disabled = state.committing;
      commitBtn.disabled = state.loading || state.committing || state.scrolling || !state.capture;
      commitBtn.textContent = state.committing ? "保存中…" : "存入资料库";

      if (state.scrolling) {
        var progBox = el("div", "t3-progress-box");
        progBox.setAttribute("role", "status");
        var progRow = el("div", "t3-progress-row");
        progRow.appendChild(el("span", "t3-spinner"));
        var progText = el(
          "span",
          "",
          "正在滚动采全… 已扫 " +
            String(state.scrollSteps) +
            " 屏 · " +
            String(state.scrollBlocks) +
            " 块",
        );
        activeProgressLabel = progText;
        progRow.appendChild(progText);
        progBox.appendChild(progRow);

        var stopBtn = el("button", "t3-btn", "停止并预览");
        stopBtn.type = "button";
        stopBtn.addEventListener("click", function () {
          if (activeScrollSession) {
            activeScrollSession.stopRequested = true;
            if (activeScrollSession.wake) activeScrollSession.wake();
          }
        });
        progBox.appendChild(stopBtn);
        bodyEl.appendChild(progBox);
        return;
      }

      if (state.loading) {
        var loadRow = el("div", "t3-loading");
        loadRow.appendChild(el("span", "t3-spinner"));
        loadRow.appendChild(el("span", "", "正在转换 Markdown 预览…"));
        bodyEl.appendChild(loadRow);
        renderErrorBanner(bodyEl);
        return;
      }

      renderErrorBanner(bodyEl);
      if (!state.capture) {
        var retryWrap = el("div", "t3-tools-row");
        var retryBtn = el("button", "t3-btn", "重新提取");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", function () {
          runCapture(state.mode);
        });
        retryWrap.appendChild(retryBtn);
        bodyEl.appendChild(retryWrap);
        renderToolButtonsRow(bodyEl);
        return;
      }

      // Title
      var titleField = el("div", "t3-field");
      titleField.appendChild(el("label", "t3-label", "文档标题"));
      var titleInput = el("input", "t3-input");
      titleInput.type = "text";
      titleInput.value = state.title;
      titleInput.disabled = state.committing;
      titleInput.addEventListener("input", function () {
        state.title = titleInput.value;
        state.titleTouched = true;
      });
      titleField.appendChild(titleInput);
      bodyEl.appendChild(titleField);

      // Folder + chips
      var folderField = el("div", "t3-field");
      folderField.appendChild(el("label", "t3-label", "目标合集"));
      var folderInput = el("input", "t3-input");
      folderInput.type = "text";
      folderInput.placeholder = "留空按站点归类，如 web/linux-do";
      folderInput.value = state.folder;
      folderInput.disabled = state.committing;
      folderInput.addEventListener("input", function () {
        state.folder = folderInput.value;
        state.folderTouched = true;
      });
      folderField.appendChild(folderInput);

      var folderChipsMount = el("div", "t3-chips");
      folderField.appendChild(folderChipsMount);
      activeFolderChipsMount = folderChipsMount;
      activeFolderInput = folderInput;
      renderFolderChips();
      bodyEl.appendChild(folderField);

      // Mode toggle + region pick / scroll collect tools
      var modeField = el("div", "t3-field");
      modeField.appendChild(el("span", "t3-label", "提取模式"));
      var seg = el("div", "t3-seg");
      var mainBtn = el("button", "t3-seg-btn" + (state.mode === "main" ? " active" : ""), "正文提取");
      mainBtn.type = "button";
      mainBtn.setAttribute("aria-pressed", state.mode === "main" ? "true" : "false");
      mainBtn.disabled = state.loading || state.committing || state.scrolling;
      mainBtn.addEventListener("click", function () {
        if (state.mode !== "main") runCapture("main");
      });
      var fullBtn = el("button", "t3-seg-btn" + (state.mode === "full" ? " active" : ""), "保留全页");
      fullBtn.type = "button";
      fullBtn.setAttribute("aria-pressed", state.mode === "full" ? "true" : "false");
      fullBtn.disabled = state.loading || state.committing || state.scrolling;
      fullBtn.addEventListener("click", function () {
        if (state.mode !== "full") runCapture("full");
      });
      seg.appendChild(mainBtn);
      seg.appendChild(fullBtn);
      modeField.appendChild(seg);
      renderToolButtonsRow(modeField);
      bodyEl.appendChild(modeField);

      // Warning
      if (state.capture.warning) {
        var warnBox = el("div", "t3-banner warn");
        warnBox.setAttribute("role", "status");
        warnBox.appendChild(el("div", "", state.capture.warning));
        bodyEl.appendChild(warnBox);
      }

      // Conflict
      if (state.capture.conflict) {
        var cf = state.capture.conflict;
        var cfBox = el("div", "t3-banner warn");
        cfBox.setAttribute("role", "status");
        if (cf.sameContent) {
          cfBox.appendChild(el("div", "", "资料库已有完全相同内容：" + cf.existingPath));
          var dupLabel = el("label", "t3-check-row");
          var dupInput = document.createElement("input");
          dupInput.type = "checkbox";
          dupInput.checked = state.saveDuplicateCopy;
          dupInput.disabled = state.committing;
          dupInput.addEventListener("change", function () {
            state.saveDuplicateCopy = dupInput.checked;
          });
          dupLabel.appendChild(dupInput);
          dupLabel.appendChild(el("span", "", "仍另存一份"));
          cfBox.appendChild(dupLabel);
        } else {
          cfBox.appendChild(el("div", "", "已有同来源文档：" + cf.existingPath));
          var radioRow = el("div", "t3-radio-row");
          radioRow.setAttribute("role", "radiogroup");
          var ovBtn = el(
            "button",
            "t3-radio-btn" + (state.conflictStrategy === "overwrite" ? " active" : ""),
            "覆盖更新",
          );
          ovBtn.type = "button";
          ovBtn.setAttribute("role", "radio");
          ovBtn.setAttribute("aria-checked", state.conflictStrategy === "overwrite" ? "true" : "false");
          ovBtn.disabled = state.committing;
          ovBtn.addEventListener("click", function () {
            state.conflictStrategy = "overwrite";
            renderBody();
          });
          var newBtn = el(
            "button",
            "t3-radio-btn" + (state.conflictStrategy === "save_as_new" ? " active" : ""),
            "另存为新文档",
          );
          newBtn.type = "button";
          newBtn.setAttribute("role", "radio");
          newBtn.setAttribute("aria-checked", state.conflictStrategy === "save_as_new" ? "true" : "false");
          newBtn.disabled = state.committing;
          newBtn.addEventListener("click", function () {
            state.conflictStrategy = "save_as_new";
            renderBody();
          });
          radioRow.appendChild(ovBtn);
          radioRow.appendChild(newBtn);
          cfBox.appendChild(radioRow);
        }
        bodyEl.appendChild(cfBox);
      }

      // Markdown preview
      var prevField = el("div", "t3-field");
      var prevHead = el("div", "t3-preview-head");
      prevHead.appendChild(el("span", "t3-label", "Markdown 预览"));
      var badges = el("div", "t3-badges");
      badges.appendChild(el("span", "t3-badge", String(state.capture.charCount || 0) + " 字"));
      if (state.capture.fileName) {
        badges.appendChild(el("span", "t3-badge", state.capture.fileName));
      }
      if (state.capture.selectionOnly) {
        badges.appendChild(el("span", "t3-badge info", "仅选区"));
      }
      if (snapshot.customPicked) {
        badges.appendChild(
          el(
            "span",
            "t3-badge info",
            snapshot.pickedBlockCount && snapshot.pickedBlockCount > 1
              ? "已选 " + String(snapshot.pickedBlockCount) + " 个模块"
              : "已选区域",
          ),
        );
      }
      if (snapshot.scrollCollected) {
        badges.appendChild(
          el("span", "t3-badge info", "滚动采全 · " + String(snapshot.scrollBlockCount || 0) + " 块"),
        );
      }
      if (state.capture.postsCaptured && state.capture.postsCaptured > 0) {
        badges.appendChild(
          el("span", "t3-badge info", "已捕获 " + String(state.capture.postsCaptured) + " 楼"),
        );
      }
      prevHead.appendChild(badges);
      prevField.appendChild(prevHead);

      var pre = el("pre", "t3-pre", state.capture.markdown || "");
      prevField.appendChild(pre);
      bodyEl.appendChild(prevField);
    }

    function resolveSnapshotForMode(targetMode) {
      if (
        targetMode !== "full" ||
        snapshot.selectionOnly ||
        snapshot.fromFullBody ||
        snapshot.customPicked ||
        snapshot.scrollCollected
      ) {
        return { html: snapshot.html, text: snapshot.text };
      }
      var targetDoc = snapshot.activeDoc || document;
      var targetBody = targetDoc && targetDoc.body ? targetDoc.body : document.body;
      if (!cachedFullBodySnapshot || cachedFullBodyDoc !== targetDoc) {
        cachedFullBodyDoc = targetDoc;
        var bodySnap = extractElementSnapshot(targetBody, targetDoc);
        cachedFullBodySnapshot =
          bodySnap.text.trim().length > snapshot.text.trim().length
            ? bodySnap
            : { html: snapshot.html, text: snapshot.text };
      }
      return cachedFullBodySnapshot;
    }

    function runCapture(nextMode) {
      var seq = ++activeCaptureSeq;
      state.mode = nextMode;
      state.loading = true;
      state.error = null;
      state.authError = false;
      renderBody();

      var effective = resolveSnapshotForMode(nextMode);
      var reqBody = {
        source: "userscript",
        url: snapshot.url,
        title: state.titleTouched ? state.title : snapshot.title,
        html: effective.html,
        text: effective.text,
        mode: nextMode,
        selectionOnly: snapshot.selectionOnly,
      };
      if (snapshot.postsCaptured) reqBody.postsCaptured = snapshot.postsCaptured;
      if (state.folderTouched && state.folder.trim()) reqBody.folder = state.folder.trim();

      apiRequest("POST", "/api/workbench/library/ext/capture", reqBody)
        .then(function (result) {
          if (!modalOpen || seq !== activeCaptureSeq) return;
          state.loading = false;
          state.capture = result;
          if (!state.titleTouched) {
            state.title = result.title || snapshot.title || "";
          }
          if (!state.folderTouched) {
            state.folder = result.folder || "";
          }
          state.conflictStrategy = "overwrite";
          state.saveDuplicateCopy = false;
          renderBody();
        })
        .catch(function (err) {
          if (!modalOpen || seq !== activeCaptureSeq) return;
          state.loading = false;
          state.capture = null;
          state.authError = Boolean(err && (err.status === 401 || err.code === "clip_token_invalid"));
          state.error = err && err.message ? err.message : "转换剪藏预览失败。";
          renderBody();
        });
    }

    commitBtn.addEventListener("click", function () {
      if (!state.capture || state.loading || state.committing || state.scrolling) return;
      state.committing = true;
      state.error = null;
      state.authError = false;
      renderBody();

      var commitPayload = {
        captureId: state.capture.captureId,
        folder: state.folder.trim(),
        title: state.title.trim() || state.capture.title,
      };
      if (state.capture.conflict) {
        if (state.capture.conflict.sameContent) {
          if (state.saveDuplicateCopy) commitPayload.onConflict = "save_as_new";
        } else {
          commitPayload.onConflict = state.conflictStrategy;
        }
      }

      apiRequest("POST", "/api/workbench/library/ext/commit", commitPayload)
        .then(function (res) {
          if (!modalOpen) return;
          state.committing = false;
          state.success = {
            path: (res.entry && res.entry.path) || state.capture.fileName || "已保存",
            skipped: res.skipped === true,
            overwritten: res.overwritten === true,
            indexTriggered: res.indexTriggered === true,
          };
          renderBody();
          autoCloseTimer = window.setTimeout(function () {
            closeModal();
          }, 1500);
        })
        .catch(function (err) {
          if (!modalOpen) return;
          state.committing = false;
          state.authError = Boolean(err && (err.status === 401 || err.code === "clip_token_invalid"));
          state.error = err && err.message ? err.message : "存入资料库失败，请稍后重试。";
          renderBody();
        });
    });

    // Fire capture and folder list in parallel.
    runCapture("main");
    apiRequest("GET", "/api/workbench/library/ext/folders")
      .then(function (res) {
        if (!modalOpen) return;
        if (res && Array.isArray(res.folders)) {
          state.folders = res.folders;
          if (!state.loading && !state.scrolling && !state.success) {
            renderFolderChips();
          }
        }
      })
      .catch(function () {
        // Folder list is optional; ignore errors here because capture handles auth reporting.
      });
  }

  // Preserve current page selection when clicking the floating button.
  fabBtn.addEventListener("mousedown", function (event) {
    event.preventDefault();
  });
  fabBtn.addEventListener("click", function () {
    openClipModal(extractPageSnapshot());
  });
  fabHideBtn.addEventListener("click", function (event) {
    event.stopPropagation();
    setFabHidden(true);
  });

  window.addEventListener("keydown", function (event) {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
    var key = String(event.key || "").toLowerCase();
    if (event.code !== "KeyS" && key !== "s") return;
    var target = event.target;
    if (target && target.nodeType === 1) {
      var tag = target.tagName ? target.tagName.toUpperCase() : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
        return;
      }
    }
    event.preventDefault();
    openClipModal(extractPageSnapshot());
  });

  gmRegisterMenu("剪藏当前网页到 T3 资料库", function () {
    openClipModal(extractPageSnapshot());
  });
  gmRegisterMenu("显示/隐藏悬浮剪藏按钮", function () {
    setFabHidden(!fabHidden);
  });

  function init() {
    mountHost();
    gmGetValue(HIDE_FAB_KEY, false).then(function (hidden) {
      fabHidden = hidden === true;
      applyFabVisibility();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
`;

export function buildLibraryClipperUserscript(input: BuildLibraryClipperUserscriptInput): string {
  const { origin, connectHost } = validateClipperOrigin(input.origin);
  const token = validateClipperToken(input.token);

  const originLiteral = JSON.stringify(origin);
  const tokenLiteral = JSON.stringify(token);

  return USERSCRIPT_TEMPLATE.replaceAll("__T3_ORIGIN__", () => origin)
    .replaceAll("__T3_CONNECT_HOST__", () => connectHost)
    .replaceAll("__T3_ORIGIN_LITERAL__", () => originLiteral)
    .replaceAll("__T3_CLIP_TOKEN_LITERAL__", () => tokenLiteral);
}
