"""Self-contained single-mailbox web client for token-gated public view (/api/v1/view)."""

import html
import json
import re

_TEMPLATE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>__ADDRESS_HTML__ · 收件箱</title>
<style>
  :root {
    --bg: #f3f5f8; --card: #ffffff; --sub: #f8fafc; --line: #e5e7eb;
    --text: #111827; --muted: #6b7280; --accent: #2563eb; --accent-hover: #1d4ed8;
    --ok: #16a34a; --ok-bg: #ecfdf5; --ok-line: #bbf7d0;
    --warn: #d97706; --warn-bg: #fffbeb; --warn-line: #fde68a;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; min-height: 100%; background: var(--bg); color: var(--text); }
  body {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
  }
  button {
    font: inherit;
    cursor: pointer;
    border-radius: 8px;
    border: 1px solid #d1d5db;
    background: #fff;
    color: #374151;
    font-size: 12px;
    font-weight: 600;
    height: 30px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: all .15s ease;
  }
  button:hover { background: #f3f4f6; border-color: #cbd5e1; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }

  .shell {
    width: min(960px, 100%);
    height: min(720px, calc(100vh - 48px));
    min-height: 500px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    box-shadow: 0 12px 36px rgba(15, 23, 42, 0.08);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  header {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding: 13px 18px;
    background: var(--sub);
    border-bottom: 1px solid var(--line);
  }
  .brand { font-weight: 700; font-size: 15px; color: var(--text); }
  .addr {
    font-size: 13px;
    font-weight: 600;
    padding: 3px 10px;
    border-radius: 999px;
    background: #eff6ff;
    color: var(--accent);
    font-family: ui-monospace, Menlo, Consolas, monospace;
    word-break: break-all;
  }
  .spacer { flex: 1; }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 500;
    padding: 3px 10px;
    border-radius: 999px;
    border: 1px solid var(--line);
    color: var(--muted);
    background: #fff;
  }
  .badge .dot { width: 7px; height: 7px; border-radius: 50%; background: #9ca3af; }
  .badge.live { color: #15803d; border-color: var(--ok-line); background: var(--ok-bg); }
  .badge.live .dot { background: var(--ok); }
  .badge.warn { color: #b45309; border-color: var(--warn-line); background: var(--warn-bg); }
  .badge.warn .dot { background: var(--warn); }

  main {
    flex: 1;
    display: grid;
    grid-template-columns: 300px 1fr;
    min-height: 0;
  }
  #list-pane {
    border-right: 1px solid var(--line);
    overflow-y: auto;
    background: #fbfcfd;
    display: flex;
    flex-direction: column;
  }
  #list-body { flex: 1; display: flex; flex-direction: column; }
  #list-more-wrap {
    display: none;
    flex-shrink: 0;
    padding: 10px 14px;
    border-top: 1px solid #f1f5f9;
    background: #fbfcfd;
  }
  #load-more-btn { width: 100%; justify-content: center; }
  .row {
    position: relative;
    padding: 12px 14px;
    border-bottom: 1px solid #f1f5f9;
    cursor: pointer;
    transition: background .12s ease;
  }
  .row:hover { background: #f1f5f9; }
  .row.sel { background: #eff6ff; border-left: 3px solid var(--accent); padding-left: 11px; }
  .row .subject {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row.unread .subject::before {
    content: "";
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #ef4444;
    margin-right: 6px;
    vertical-align: middle;
  }
  .row .meta {
    margin-top: 4px;
    font-size: 11px;
    color: var(--muted);
    display: flex;
    gap: 8px;
    justify-content: space-between;
  }
  .row .from { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pill {
    display: inline-block;
    margin-top: 6px;
    padding: 1px 7px;
    font-size: 11px;
    font-weight: 700;
    color: #059669;
    background: var(--ok-bg);
    border: 1px solid var(--ok-line);
    border-radius: 6px;
    font-family: ui-monospace, Menlo, Consolas, monospace;
  }

  #reader-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: #fff;
  }
  #reader-content {
    flex: 1;
    display: none;
    flex-direction: column;
    min-height: 0;
  }
  #reader-head {
    padding: 14px 18px;
    border-bottom: 1px solid var(--line);
    background: #fff;
  }
  #reader-subject {
    font-size: 16px;
    font-weight: 700;
    color: var(--text);
    word-break: break-word;
  }
  #reader-meta {
    margin-top: 6px;
    font-size: 12px;
    color: var(--muted);
    word-break: break-all;
  }
  #otp-bar {
    display: none;
    align-items: center;
    gap: 10px;
    margin-top: 10px;
    padding: 6px 12px;
    border-radius: 8px;
    background: var(--ok-bg);
    border: 1px solid var(--ok-line);
    width: fit-content;
    max-width: 100%;
  }
  #otp-label { font-size: 12px; color: #047857; font-weight: 600; }
  #otp-code {
    font-size: 16px;
    font-weight: 800;
    letter-spacing: 1.5px;
    color: #059669;
    font-family: ui-monospace, Menlo, Consolas, monospace;
  }
  #copy-otp { height: 26px; padding: 0 10px; }
  #frame-wrap { flex: 1; min-height: 0; background: #fff; }
  #mail-frame { width: 100%; height: 100%; border: 0; background: #fff; display: block; }

  .empty {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 28px 18px;
    color: #9ca3af;
    font-size: 13px;
    text-align: center;
    line-height: 1.6;
  }

  @media (max-width: 780px) {
    body { padding: 10px; align-items: stretch; }
    .shell { height: calc(100vh - 20px); min-height: 0; border-radius: 10px; }
    main { grid-template-columns: 1fr; grid-template-rows: 36% 1fr; }
    #list-pane { border-right: none; border-bottom: 1px solid var(--line); }
  }
</style>
</head>
<body>
<div class="shell">
  <header>
    <span class="brand">✉️ 收件箱</span>
    <span class="addr">__ADDRESS_HTML__</span>
    <button id="copy-addr" type="button">复制邮箱</button>
    <span class="spacer"></span>
    <span class="badge" id="status-badge"><span class="dot"></span><span id="status-text">连接中…</span></span>
    <button id="refresh-btn" type="button">刷新</button>
  </header>
  <main>
    <section id="list-pane">
      <div id="list-body"><div class="empty">正在加载邮件…</div></div>
      <div id="list-more-wrap"><button id="load-more-btn" type="button">加载更多</button></div>
    </section>
    <section id="reader-pane">
      <div id="reader-empty" class="empty">📭 暂无邮件，新邮件会自动出现在这里</div>
      <div id="reader-content">
        <div id="reader-head">
          <div id="reader-subject"></div>
          <div id="reader-meta"></div>
          <div id="otp-bar">
            <span id="otp-label">验证码</span>
            <span id="otp-code"></span>
            <button id="copy-otp" class="primary" type="button">复制</button>
          </div>
        </div>
        <div id="frame-wrap">
          <iframe id="mail-frame" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="邮件内容"></iframe>
        </div>
      </div>
    </section>
  </main>
</div>
<script>
(function () {
  "use strict";
  var ADDRESS = __ADDRESS_JSON__;
  var TOKEN = __TOKEN_JSON__;
  var SHORT_CODE = __SHORT_CODE_JSON__;
  var API_BASE = __API_BASE_JS__;
  var EVENTS_PREFIX = __EVENTS_PREFIX_JS__;
  var QS = __QS_JS__;
  var POLL_MS = 10000;
  var PAGE_LIMIT = 20;
  var MAX_DETAIL_CACHE = 24;
  var DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
  var MAX_DETAIL_CACHE_BYTES = 32 * 1024 * 1024;

  var state = {
    messages: [],
    nextCursor: null,
    supportsPreview: false,
    selectedId: null,
    detail: null,
    detailCache: {},
    detailCacheOrder: [],
    detailCacheBytes: 0,
    cacheEpoch: 0,
    prefetchInflight: {},
    activeControllers: [],
    seen: {},
    es: null,
    pollTimer: null,
    refreshTimer: null,
    loadingList: false,
    loadingMore: false,
    listReqSeq: 0,
    detailReqSeq: 0,
    pendingReload: false,
    esDisconnected: false,
    revoked: false
  };

  var $ = function (id) { return document.getElementById(id); };
  var listPane = $("list-pane");
  var listBody = $("list-body");
  var listMoreWrap = $("list-more-wrap");
  var loadMoreBtn = $("load-more-btn");
  var frame = $("mail-frame");

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function setStatus(kind, text) {
    var badge = $("status-badge");
    badge.className = "badge" + (kind ? " " + kind : "");
    $("status-text").textContent = text;
  }

  function flashButton(btn, doneText) {
    var orig = btn.getAttribute("data-orig") || btn.textContent;
    btn.setAttribute("data-orig", orig);
    btn.textContent = doneText;
    clearTimeout(btn._tm);
    btn._tm = setTimeout(function () { btn.textContent = orig; }, 1400);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
  }

  function createController() {
    if (typeof AbortController === "undefined") return null;
    var ctrl = new AbortController();
    state.activeControllers.push(ctrl);
    return ctrl;
  }

  function releaseController(ctrl) {
    if (!ctrl) return;
    var idx = state.activeControllers.indexOf(ctrl);
    if (idx >= 0) state.activeControllers.splice(idx, 1);
  }

  function abortAllInflight() {
    var list = state.activeControllers.slice();
    state.activeControllers = [];
    for (var i = 0; i < list.length; i++) {
      try { list[i].abort(); } catch (e) {}
    }
    state.prefetchInflight = {};
  }

  function estimateDetailBytes(detail) {
    if (!detail || typeof detail !== "object") return 0;
    try {
      return JSON.stringify(detail).length * 2 + 256;
    } catch (e) {
      var h = typeof detail.html === "string" ? detail.html.length : 0;
      var t = typeof detail.text === "string" ? detail.text.length : 0;
      return (h + t) * 2 + 1024;
    }
  }

  function removeDetailCache(id) {
    var key = String(id);
    var entry = state.detailCache[key];
    if (!entry) return;
    delete state.detailCache[key];
    state.detailCacheBytes = Math.max(0, state.detailCacheBytes - (entry.bytes || 0));
    var idx = state.detailCacheOrder.indexOf(key);
    if (idx >= 0) state.detailCacheOrder.splice(idx, 1);
  }

  function pruneExpiredDetailCache(now) {
    var ts = now || Date.now();
    var i = 0;
    while (i < state.detailCacheOrder.length) {
      var key = state.detailCacheOrder[i];
      var entry = state.detailCache[key];
      if (!entry || ts >= entry.expiresAt) {
        if (entry) {
          state.detailCacheBytes = Math.max(0, state.detailCacheBytes - (entry.bytes || 0));
        }
        delete state.detailCache[key];
        state.detailCacheOrder.splice(i, 1);
      } else {
        i++;
      }
    }
  }

  function clearDetailCache() {
    state.cacheEpoch++;
    state.detailCache = {};
    state.detailCacheOrder = [];
    state.detailCacheBytes = 0;
    state.prefetchInflight = {};
  }

  function putDetailCache(id, detail) {
    if (state.revoked || !detail) return;
    var now = Date.now();
    pruneExpiredDetailCache(now);
    var bytes = estimateDetailBytes(detail);
    removeDetailCache(id);
    if (bytes > MAX_DETAIL_CACHE_BYTES) return;
    var key = String(id);
    state.detailCache[key] = {
      data: detail,
      expiresAt: now + DETAIL_CACHE_TTL_MS,
      bytes: bytes
    };
    state.detailCacheOrder.push(key);
    state.detailCacheBytes += bytes;
    while (
      state.detailCacheOrder.length > MAX_DETAIL_CACHE ||
      state.detailCacheBytes > MAX_DETAIL_CACHE_BYTES
    ) {
      var oldest = state.detailCacheOrder.shift();
      var oldEntry = state.detailCache[oldest];
      if (oldEntry) {
        state.detailCacheBytes = Math.max(0, state.detailCacheBytes - (oldEntry.bytes || 0));
        delete state.detailCache[oldest];
      }
    }
  }

  function getDetailCache(id) {
    var key = String(id);
    var entry = state.detailCache[key];
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      removeDetailCache(key);
      return null;
    }
    return entry.data;
  }

  function isIgnoredError(e) {
    return state.revoked || !!(e && (e.name === "AbortError" || e.message === "REVOKED"));
  }

  function clearReaderView(emptyText) {
    $("reader-subject").textContent = "";
    $("reader-meta").textContent = "";
    $("otp-code").textContent = "";
    $("otp-bar").style.display = "none";
    $("reader-content").style.display = "none";
    $("reader-empty").style.display = "flex";
    $("reader-empty").textContent = emptyText;
    frame.removeAttribute("src");
    frame.srcdoc = "";
  }

  function clearSensitiveState() {
    state.pendingReload = false;
    state.loadingList = false;
    state.loadingMore = false;
    state.listReqSeq++;
    state.detailReqSeq++;
    clearTimeout(state.refreshTimer);
    state.refreshTimer = null;
    stopPolling();
    if (state.es) {
      try { state.es.close(); } catch (e) {}
      state.es = null;
    }
    abortAllInflight();
    clearDetailCache();
    state.messages = [];
    state.nextCursor = null;
    state.supportsPreview = false;
    state.selectedId = null;
    state.detail = null;
    state.seen = {};
  }

  function handleRevoked() {
    if (state.revoked) return;
    state.revoked = true;
    clearSensitiveState();
    var rb = $("refresh-btn");
    if (rb) rb.disabled = true;
    renderList();
    renderReader();
    setStatus("warn", "链接已失效");
  }

  async function api(path) {
    if (state.revoked) throw new Error("REVOKED");
    var url = QS ? path + (path.indexOf("?") >= 0 ? "&" : "?") + QS : path;
    var ctrl = createController();
    var opts = { cache: "no-store", credentials: "omit" };
    if (ctrl) opts.signal = ctrl.signal;
    try {
      var resp = await fetch(url, opts);
      if (resp.status === 401 || resp.status === 403) {
        handleRevoked();
        throw new Error("REVOKED");
      }
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      var data = await resp.json();
      if (state.revoked) throw new Error("REVOKED");
      return data;
    } finally {
      releaseController(ctrl);
    }
  }

  function updateLoadMore() {
    if (!listMoreWrap || !loadMoreBtn) return;
    if (state.revoked || !state.nextCursor) {
      listMoreWrap.style.display = "none";
      loadMoreBtn.disabled = false;
      loadMoreBtn.textContent = "加载更多";
      return;
    }
    listMoreWrap.style.display = "block";
    loadMoreBtn.disabled = !!(state.loadingMore || state.loadingList);
    loadMoreBtn.textContent = state.loadingMore ? "加载中…" : "加载更多";
  }

  function renderList() {
    if (state.revoked) {
      listBody.innerHTML = '<div class="empty">🔒 链接已失效</div>';
      updateLoadMore();
      return;
    }
    if (!state.messages.length) {
      listBody.innerHTML = '<div class="empty">📭 暂无邮件</div>';
      updateLoadMore();
      return;
    }
    var out = "";
    for (var i = 0; i < state.messages.length; i++) {
      var m = state.messages[i];
      var unread = !!m.unread && !state.seen[m.id];
      out += '<div class="row' + (m.id === state.selectedId ? " sel" : "") + (unread ? " unread" : "") + '" data-id="' + esc(m.id) + '">'
        + '<div class="subject">' + esc(m.subject || "(无主题)") + '</div>'
        + '<div class="meta"><span class="from">' + esc(m.from || "-") + '</span><span>' + esc((m.received_at || "").slice(5, 16)) + '</span></div>'
        + (m.otp ? '<span class="pill">验证码: ' + esc(m.otp) + '</span>' : '')
        + '</div>';
    }
    var prevTop = listPane ? listPane.scrollTop : 0;
    listBody.innerHTML = out;
    var rows = listBody.querySelectorAll(".row");
    for (var j = 0; j < rows.length; j++) {
      rows[j].addEventListener("click", function () {
        openMessage(parseInt(this.getAttribute("data-id"), 10));
      });
      if (state.supportsPreview) {
        rows[j].addEventListener("mouseenter", function () {
          prefetchMessage(parseInt(this.getAttribute("data-id"), 10));
        });
      }
    }
    updateLoadMore();
    if (listPane && prevTop > 0) listPane.scrollTop = prevTop;
  }

  function renderReader() {
    var d = state.detail;
    if (state.revoked || !d) {
      clearReaderView(
        state.revoked
          ? "🔒 链接已失效，内容已清空"
          : (state.messages.length ? "选择左侧一封邮件查看内容" : "📭 暂无邮件，新邮件会自动出现在这里")
      );
      return;
    }
    $("reader-empty").style.display = "none";
    $("reader-content").style.display = "flex";
    $("reader-subject").textContent = d.subject || "(无主题)";
    $("reader-meta").textContent = (d.from || "-") + "  ·  " + (d.received_at || "");
    if (d.otp) {
      $("otp-code").textContent = d.otp;
      $("otp-bar").style.display = "inline-flex";
    } else {
      $("otp-code").textContent = "";
      $("otp-bar").style.display = "none";
    }
    if (typeof d.html === "string" && d.html.length > 0) {
      frame.removeAttribute("src");
      frame.srcdoc = d.html;
    } else if (d.has_html && d.html_url) {
      frame.removeAttribute("srcdoc");
      frame.src = d.html_url;
    } else {
      frame.removeAttribute("src");
      frame.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head>'
        + '<body style="margin:0;padding:18px 20px;background:#fff;color:#1f2937;font:14px/1.7 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif">'
        + '<pre style="white-space:pre-wrap;word-break:break-word;margin:0;font:inherit">' + esc(d.text || "(无正文内容)") + '</pre></body></html>';
    }
  }

  function fetchMessageDetail(id) {
    var key = String(id);
    if (state.prefetchInflight[key]) return state.prefetchInflight[key];
    var epoch = state.cacheEpoch;
    var path = API_BASE + "/messages/" + encodeURIComponent(key) + (state.supportsPreview ? "?preview=1" : "");
    var p = api(path).then(function (d) {
      if (state.prefetchInflight[key] === p) delete state.prefetchInflight[key];
      if (!state.revoked && d && epoch === state.cacheEpoch) putDetailCache(id, d);
      return d;
    }, function (err) {
      if (state.prefetchInflight[key] === p) delete state.prefetchInflight[key];
      throw err;
    });
    state.prefetchInflight[key] = p;
    return p;
  }

  function prefetchMessage(id) {
    if (state.revoked || !state.supportsPreview || id == null || isNaN(id)) return;
    var key = String(id);
    if (getDetailCache(id) || state.prefetchInflight[key]) return;
    fetchMessageDetail(id).catch(function () {});
  }

  async function openMessage(id, silent, forceRefresh) {
    if (state.revoked || id == null || isNaN(id)) return;
    state.selectedId = id;
    state.seen[id] = true;
    var dseq = ++state.detailReqSeq;
    renderList();
    var key = String(id);
    if (forceRefresh) {
      removeDetailCache(id);
      delete state.prefetchInflight[key];
    } else {
      var cached = getDetailCache(id);
      if (cached) {
        state.detail = cached;
        renderReader();
        return;
      }
    }
    try {
      var d = await fetchMessageDetail(id);
      if (state.revoked || state.selectedId !== id || dseq !== state.detailReqSeq) return;
      state.detail = d;
      renderReader();
    } catch (e) {
      if (isIgnoredError(e)) return;
      if (!silent) setStatus("warn", "加载失败");
    }
  }

  async function loadMessages(silent) {
    if (state.revoked) return;
    if (state.loadingList) {
      state.pendingReload = true;
      return;
    }
    state.loadingList = true;
    state.loadingMore = false;
    var seq = ++state.listReqSeq;
    clearDetailCache();
    updateLoadMore();
    try {
      var listPath = API_BASE + "/messages";
      var data = await api(listPath + "?limit=" + PAGE_LIMIT);
      if (state.revoked || seq !== state.listReqSeq) return;
      if (data && Object.prototype.hasOwnProperty.call(data, "next_cursor")) {
        state.supportsPreview = true;
        state.nextCursor = data.next_cursor || null;
      } else {
        state.nextCursor = null;
      }
      state.messages = (data && data.messages) || [];
      renderList();
      if (!state.messages.length) {
        state.selectedId = null;
        state.detail = null;
        renderReader();
      } else if (!state.selectedId || !state.messages.some(function (m) { return m.id === state.selectedId; })) {
        openMessage(state.messages[0].id, true);
      }
      if (state.supportsPreview && state.messages.length > 1) {
        var nextId = state.messages[0].id === state.selectedId ? state.messages[1].id : state.messages[0].id;
        prefetchMessage(nextId);
      }
    } catch (e) {
      if (isIgnoredError(e)) return;
      if (!silent) setStatus("warn", "加载失败");
    } finally {
      if (seq === state.listReqSeq) {
        state.loadingList = false;
        updateLoadMore();
        if (!state.revoked && state.pendingReload) {
          state.pendingReload = false;
          loadMessages(true);
        }
      }
    }
  }

  function scheduleRefresh() {
    if (state.revoked) return;
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(function () { loadMessages(true); }, 300);
  }

  async function loadMoreMessages() {
    if (state.revoked || state.loadingMore || state.loadingList || !state.nextCursor) return;
    state.loadingMore = true;
    var seq = state.listReqSeq;
    var cursor = state.nextCursor;
    updateLoadMore();
    try {
      var path = API_BASE + "/messages?limit=" + PAGE_LIMIT + "&cursor=" + encodeURIComponent(cursor);
      var data = await api(path);
      if (state.revoked || seq !== state.listReqSeq) return;
      if (data && Object.prototype.hasOwnProperty.call(data, "next_cursor")) {
        state.supportsPreview = true;
        state.nextCursor = data.next_cursor || null;
      } else {
        state.nextCursor = null;
      }
      var incoming = (data && data.messages) || [];
      var existing = {};
      for (var i = 0; i < state.messages.length; i++) {
        existing[String(state.messages[i].id)] = true;
      }
      for (var j = 0; j < incoming.length; j++) {
        var item = incoming[j];
        if (item && item.id != null && !existing[String(item.id)]) {
          existing[String(item.id)] = true;
          state.messages.push(item);
        }
      }
      renderList();
    } catch (e) {
      if (isIgnoredError(e)) return;
      setStatus("warn", "加载失败");
    } finally {
      if (seq === state.listReqSeq) {
        state.loadingMore = false;
        updateLoadMore();
      }
    }
  }

  function mergeIncomingMessage(msg) {
    if (state.revoked || !msg || typeof msg !== "object" || msg.id == null) return false;
    var mid = Number(msg.id);
    if (isNaN(mid)) return false;
    var prevTop = listPane ? listPane.scrollTop : 0;
    var prevHeight = listPane ? listPane.scrollHeight : 0;
    var item = Object.assign({}, msg, { id: mid });
    var next = [item];
    for (var i = 0; i < state.messages.length; i++) {
      if (state.messages[i].id !== mid) next.push(state.messages[i]);
    }
    state.messages = next;
    removeDetailCache(mid);
    delete state.prefetchInflight[String(mid)];
    renderList();
    if (listPane && prevTop > 0) {
      var delta = listPane.scrollHeight - prevHeight;
      listPane.scrollTop = delta > 0 ? prevTop + delta : prevTop;
    }
    if (!state.selectedId) {
      openMessage(mid, true);
    } else if (state.supportsPreview) {
      prefetchMessage(mid);
    }
    if (state.loadingList) {
      state.pendingReload = true;
    }
    return true;
  }

  function startPolling() {
    if (state.revoked || state.pollTimer) return;
    state.pollTimer = setInterval(function () { loadMessages(true); }, POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function connectEvents() {
    if (state.revoked) return;
    if (typeof EventSource === "undefined") {
      setStatus("warn", "轮询中");
      startPolling();
      return;
    }
    if (state.es) { try { state.es.close(); } catch (e) {} }
    var es = new EventSource(EVENTS_PREFIX + QS);
    state.es = es;
    es.addEventListener("ready", function () {
      if (state.revoked) { try { es.close(); } catch (e) {} return; }
      setStatus("live", "实时接收中");
      stopPolling();
      if (state.esDisconnected) {
        state.esDisconnected = false;
        clearDetailCache();
        loadMessages(true);
      }
    });
    es.addEventListener("new_mail", function (ev) {
      if (state.revoked) return;
      setStatus("live", "实时接收中");
      var handled = false;
      var ignoreEvent = false;
      if (ev && ev.data) {
        try {
          var payload = JSON.parse(ev.data);
          if (payload && typeof payload === "object") {
            if (payload.type && payload.type !== "new_mail") {
              ignoreEvent = true;
            } else if (payload.message && typeof payload.message === "object") {
              handled = mergeIncomingMessage(payload.message);
            }
          }
        } catch (e) {}
      }
      if (!handled && !ignoreEvent) {
        scheduleRefresh();
      }
    });
    es.addEventListener("mailbox_changed", function () {
      if (state.revoked) return;
      clearDetailCache();
      scheduleRefresh();
    });
    es.onopen = function () {
      if (state.revoked) { try { es.close(); } catch (e) {} return; }
      setStatus("live", "实时接收中");
      stopPolling();
    };
    es.addEventListener("revoked", function () {
      handleRevoked();
    });
    es.onerror = function () {
      if (state.revoked) {
        stopPolling();
        return;
      }
      state.esDisconnected = true;
      clearDetailCache();
      setStatus("warn", "重连中");
      startPolling();
    };
  }

  $("copy-addr").addEventListener("click", function () {
    copyText(ADDRESS);
    flashButton(this, "已复制 ✓");
  });
  $("copy-otp").addEventListener("click", function () {
    if (!state.revoked && state.detail && state.detail.otp) {
      copyText(state.detail.otp);
      flashButton(this, "已复制 ✓");
    }
  });
  $("refresh-btn").addEventListener("click", function () {
    if (state.revoked) return;
    clearDetailCache();
    loadMessages(false);
    var sid = state.selectedId;
    if (sid) openMessage(sid, true, true);
  });
  loadMoreBtn.addEventListener("click", function () {
    loadMoreMessages();
  });
  window.addEventListener("pagehide", function () {
    clearSensitiveState();
    listBody.innerHTML = '<div class="empty">' + (state.revoked ? "🔒 链接已失效" : "正在加载邮件…") + "</div>";
    updateLoadMore();
    clearReaderView(state.revoked ? "🔒 链接已失效，内容已清空" : "正在加载邮件…");
  });
  window.addEventListener("pageshow", function (ev) {
    if (!ev || !ev.persisted) return;
    state.revoked = false;
    state.esDisconnected = false;
    clearSensitiveState();
    var rb = $("refresh-btn");
    if (rb) rb.disabled = false;
    listBody.innerHTML = '<div class="empty">正在加载邮件…</div>';
    updateLoadMore();
    clearReaderView("正在重新验证…");
    setStatus("", "连接中…");
    loadMessages(false);
    connectEvents();
  });

  loadMessages(false);
  connectEvents();
})();
</script>
</body>
</html>
"""


def render_public_view_page(address: str, token: str = "", *, short_code: str | None = None) -> str:
    if short_code:
        short_code_json = json.dumps(short_code, ensure_ascii=False).replace("<", "\\u003c")
        api_base_js = '"/html/" + encodeURIComponent(SHORT_CODE)'
        events_prefix_js = '"/html/" + encodeURIComponent(SHORT_CODE) + "/events"'
        token = ""
        qs_js = '""'
    else:
        short_code_json = '""'
        api_base_js = '"/api/v1/view"'
        events_prefix_js = '"/api/v1/view/events?"'
        qs_js = '"token=" + encodeURIComponent(__TOKEN_JSON__)'
    token_json = json.dumps(token, ensure_ascii=False).replace("<", "\\u003c")
    values = {
        "__ADDRESS_HTML__": html.escape(address, quote=True),
        "__ADDRESS_JSON__": json.dumps(address, ensure_ascii=False).replace("<", "\\u003c"),
        "__TOKEN_JSON__": token_json,
        "__SHORT_CODE_JSON__": short_code_json,
        "__API_BASE_JS__": api_base_js,
        "__EVENTS_PREFIX_JS__": events_prefix_js,
        "__QS_JS__": qs_js.replace("__TOKEN_JSON__", json.dumps(token, ensure_ascii=False).replace("<", "\\u003c")),
    }
    return re.sub(
        r"__(?:ADDRESS_HTML|ADDRESS_JSON|TOKEN_JSON|SHORT_CODE_JSON|API_BASE_JS|EVENTS_PREFIX_JS|QS_JS)__",
        lambda m: values[m.group(0)],
        _TEMPLATE,
    )


def render_public_token_entry_page() -> str:
    return """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>收件箱 · 凭令牌查看</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; min-height: 100%; background: #f3f5f8; color: #111827; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; display: flex; align-items: center; justify-content: center; padding: 20px; }
  .card { width: min(460px, 100%); background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 24px; box-shadow: 0 12px 36px rgba(15, 23, 42, 0.08); }
  h1 { margin: 0 0 8px; font-size: 17px; color: #111827; }
  p { margin: 0 0 16px; font-size: 13px; color: #6b7280; line-height: 1.6; }
  code { background: #f3f4f6; padding: 1px 5px; border-radius: 4px; color: #374151; font-size: 12px; }
  textarea { width: 100%; min-height: 88px; padding: 10px 12px; border-radius: 8px; border: 1px solid #d1d5db; background: #f9fafb; color: #111827; font: 13px/1.5 ui-monospace, Menlo, Consolas, monospace; resize: vertical; outline: none; }
  textarea:focus { border-color: #2563eb; background: #fff; }
  .row { margin-top: 14px; display: flex; align-items: center; gap: 10px; }
  button { font: inherit; cursor: pointer; border-radius: 8px; border: none; background: #2563eb; color: #fff; padding: 8px 18px; font-size: 13px; font-weight: 600; }
  button:hover { background: #1d4ed8; }
  .err { color: #dc2626; font-size: 12px; }
</style>
</head>
<body>
<div class="card">
  <h1>✉️ 收件箱</h1>
  <p>粘贴收到的看信链接或 <code>icm_...</code> 令牌，即可免登录查看该邮箱的邮件与验证码。</p>
  <textarea id="inp" placeholder="粘贴 邮箱----链接、/html/xxxxxxxxxx 短码 或 icm_... 令牌"></textarea>
  <div class="row">
    <button id="go" type="button">打开收件箱</button>
    <span id="err" class="err"></span>
  </div>
</div>
<script>
(function () {
  var inp = document.getElementById("inp");
  var err = document.getElementById("err");
  function openBox() {
    var raw = (inp.value || "").trim();
    if (!raw) { err.textContent = "请输入链接、短码或 icm_ 令牌"; return; }
    var shortUrl = raw.match(/\\/(?:html|json)\\/([A-Za-z0-9]{8,16})(?:[?#\\/]|$)/);
    if (shortUrl) {
      err.textContent = "";
      location.href = "/html/" + encodeURIComponent(shortUrl[1]);
      return;
    }
    var legacy = raw.match(/icm_[A-Za-z0-9_-]{20,}/);
    if (legacy) {
      err.textContent = "";
      location.href = "/api/v1/view?token=" + encodeURIComponent(legacy[0]);
      return;
    }
    if (/^[A-Za-z0-9]{8,16}$/.test(raw)) {
      err.textContent = "";
      location.href = "/html/" + encodeURIComponent(raw);
      return;
    }
    err.textContent = "未识别到有效的看信链接、短码或 icm_ 令牌，请检查输入";
  }
  document.getElementById("go").addEventListener("click", openBox);
  inp.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); openBox(); }
  });
})();
</script>
</body>
</html>"""
