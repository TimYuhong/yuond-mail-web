(() => {
  if (window.__YUOND_MAIL_EXT_LOADED__) return;
  window.__YUOND_MAIL_EXT_LOADED__ = true;

  const ADMIN_PREFIX = location.pathname.replace(/\/admin(\/.*)?$/, "/admin");
  // One-time cache refresh for updated table layout chunks (overrides browser immutable cache)
  try {
    if (localStorage.getItem("ym_layout_cache_v6") !== "1") {
      localStorage.setItem("ym_layout_cache_v6", "1");
      Promise.all([
        fetch(`${ADMIN_PREFIX}/assets/AliasesView-BT3so1yi.js`, { cache: "reload" }),
        fetch(`${ADMIN_PREFIX}/assets/AccountDetailView-D3Qt6-Ta.js`, { cache: "reload" }),
      ]).then(() => location.reload()).catch(() => {});
      return;
    }
  } catch {}
  const API_BASE = `${ADMIN_PREFIX}/api/v1/mail-box`;

  let unreadSummary = {};
  let activeModal = null;
  let activeAddress = "";
  let activeMessages = [];
  let activeMsgId = null;
  let viewMode = "html";
  let modalRefreshTimer = null;
  let modalAutoRefresh = true;
  let activeTotalCount = 0;
  let activeMaxMessageId = 0;
  let listReqSeq = 0;
  let detailReqSeq = 0;
  let copyReqSeq = 0;
  let listAbort = null;
  let detailAbort = null;
  let sseHealthy = false;
  let adminRevoked = false;
  let unreadInFlight = null;
  let vaultSummary = { total: 0, accountCounts: {}, vaultedAddresses: new Set() };
  let vaultModal = null;
  let vaultContextAccountId = null;
  let vaultScopeAccountId = null;
  let vaultQueryText = "";
  let vaultDirty = false;
  let vaultSummaryInFlight = null;
  let vaultListReqSeq = 0;
  let vaultSearchTimer = null;
  let vaultSelectedIds = new Set();
  let vaultRenderedItems = [];
  let vaultBatchDeleting = false;

  // Inject clean styles matching Element Plus UI
  const style = document.createElement("style");
  style.textContent = `
    .ym-mail-btn {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 24px;
      padding: 0 9px;
      margin: 4px 6px 4px 0;
      border-radius: 4px;
      border: 1px solid #dcdfe6;
      background: #fff;
      color: #606266;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      vertical-align: middle;
      transition: all .15s ease;
      white-space: nowrap;
      line-height: 1;
      overflow: visible;
    }
    .icon-action-row, .virtual-data-table__cell, .el-table-v2__row-cell {
      overflow: visible !important;
    }
    .icon-action-row .ym-mail-btn {
      margin: 0;
    }
    .mobile-record__actions .ym-mail-btn {
      height: 32px;
      padding: 0 12px;
      margin: 0;
      font-size: 13px;
      border-radius: 6px;
    }
    .ym-mail-btn:hover {
      color: #409eff;
      border-color: #c6e2ff;
      background: #ecf5ff;
    }
    .ym-unread-dot {
      position: absolute;
      top: -6px;
      right: -6px;
      min-width: 15px;
      height: 15px;
      padding: 0 4px;
      border-radius: 999px;
      background: #f56c6c;
      color: #fff;
      font-size: 10px;
      font-weight: 700;
      line-height: 15px;
      text-align: center;
      box-shadow: 0 0 0 1.5px #fff;
      pointer-events: none;
      z-index: 2;
    }
    .ym-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.48);
      z-index: 100000;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 18px;
    }
    .ym-modal {
      width: min(1140px, 96vw);
      height: min(82vh, 780px);
      background: #fff;
      border-radius: 14px;
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .ym-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 13px 18px;
      border-bottom: 1px solid #e5e7eb;
      background: #f8fafc;
      gap: 10px;
      flex-wrap: wrap;
    }
    .ym-title {
      font-size: 15px;
      font-weight: 700;
      color: #111827;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .ym-addr-pill {
      font-size: 12px;
      font-weight: 600;
      padding: 2px 9px;
      border-radius: 999px;
      background: #eff6ff;
      color: #2563eb;
      font-family: ui-monospace, Menlo, Consolas, monospace;
    }
    .ym-head-actions { display: flex; align-items: center; gap: 8px; }
    .ym-btn {
      height: 30px;
      padding: 0 11px;
      border-radius: 7px;
      border: 1px solid #d1d5db;
      background: #fff;
      color: #374151;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .ym-btn svg { flex-shrink: 0; }
    .ym-btn:hover { background: #f3f4f6; }
    .ym-btn-primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    .ym-btn-primary:hover { background: #1d4ed8; }
    .ym-btn-danger { color: #dc2626; border-color: #fecaca; background: #fff; }
    .ym-btn-danger:hover { background: #fef2f2; }
    .ym-auto-label {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: #4b5563;
      cursor: pointer;
      margin-right: 4px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .ym-body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .ym-list {
      width: 340px;
      min-width: 260px;
      border-right: 1px solid #e5e7eb;
      overflow-y: auto;
      background: #fbfcfd;
    }
    .ym-item {
      position: relative;
      padding: 12px 14px;
      border-bottom: 1px solid #f1f5f9;
      cursor: pointer;
      transition: background .12s ease;
    }
    .ym-item:hover { background: #f1f5f9; }
    .ym-item.active { background: #eff6ff; border-left: 3px solid #2563eb; padding-left: 11px; }
    .ym-item-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 4px;
    }
    .ym-item-subj {
      font-size: 13px;
      font-weight: 600;
      color: #111827;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .ym-item.unread .ym-item-subj::before {
      content: "";
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #f56c6c;
      margin-right: 6px;
      vertical-align: middle;
    }
    .ym-item-meta {
      font-size: 11px;
      color: #6b7280;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .ym-item-from {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .ym-otp-tag {
      display: inline-block;
      margin-top: 5px;
      font-size: 11px;
      font-weight: 700;
      padding: 1px 7px;
      border-radius: 6px;
      background: #ecfdf5;
      color: #059669;
      border: 1px solid #a7f3d0;
      font-family: ui-monospace, Menlo, Consolas, monospace;
    }
    .ym-del-mini {
      border: 0;
      background: transparent;
      color: #9ca3af;
      cursor: pointer;
      padding: 2px 4px;
      border-radius: 4px;
      font-size: 13px;
    }
    .ym-del-mini:hover { color: #dc2626; background: #fee2e2; }
    .ym-pane {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      background: #fff;
    }
    .ym-detail-head {
      padding: 14px 18px;
      border-bottom: 1px solid #e5e7eb;
      background: #fff;
    }
    .ym-detail-subj {
      font-size: 16px;
      font-weight: 700;
      color: #111827;
      margin: 0 0 8px;
      word-break: break-word;
    }
    .ym-detail-meta {
      font-size: 12px;
      color: #4b5563;
      display: flex;
      flex-wrap: wrap;
      gap: 6px 16px;
      margin-bottom: 10px;
    }
    .ym-detail-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .ym-otp-banner {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 4px 10px;
      border-radius: 8px;
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      color: #059669;
      font-weight: 700;
      font-size: 13px;
      font-family: ui-monospace, Menlo, Consolas, monospace;
    }
    .ym-iframe {
      flex: 1;
      width: 100%;
      border: 0;
      background: #fff;
    }
    .ym-text {
      flex: 1;
      margin: 0;
      padding: 16px 20px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13px;
      line-height: 1.7;
      font-family: ui-monospace, Menlo, Consolas, monospace;
      background: #fcfcfd;
    }
    .ym-empty {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #9ca3af;
      font-size: 14px;
      padding: 24px;
      text-align: center;
    }
    .ym-fav-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      height: 24px;
      padding: 0 8px;
      margin: 4px 6px 4px 0;
      border-radius: 4px;
      border: 1px solid #fbbf24;
      background: #fffbeb;
      color: #b45309;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      vertical-align: middle;
      white-space: nowrap;
      line-height: 1;
    }
    .icon-action-row .ym-fav-btn { margin: 0; }
    .ym-fav-btn:hover { background: #fef3c7; border-color: #f59e0b; }
    .mobile-record__actions .ym-fav-btn {
      height: 32px;
      padding: 0 12px;
      margin: 0;
      font-size: 13px;
      border-radius: 6px;
    }
    .ym-vault-entry-btn { position: relative; font-weight: 600; }
    .ym-vault-badge {
      display: inline-block;
      margin-left: 4px;
      padding: 0 5px;
      border-radius: 999px;
      background: #f59e0b;
      color: #fff;
      font-size: 11px;
      font-weight: 700;
      line-height: 16px;
    }
    .ym-vault-pill {
      font-size: 12px;
      font-weight: 600;
      padding: 2px 9px;
      border-radius: 999px;
      background: #fffbeb;
      color: #b45309;
      border: 1px solid #fde68a;
      white-space: nowrap;
    }
    .ym-vault-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.48);
      z-index: 99990;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 18px;
    }
    .ym-vault-modal {
      width: min(960px, 96vw);
      height: min(85vh, 820px);
      background: #fff;
      border-radius: 14px;
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .ym-vault-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 13px 18px;
      border-bottom: 1px solid #e5e7eb;
      background: #f8fafc;
    }
    .ym-vault-title {
      font-size: 15px;
      font-weight: 700;
      color: #111827;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .ym-vault-scope { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .ym-vault-scope .ym-btn.active { background: #f59e0b; border-color: #f59e0b; color: #fff; }
    .ym-vault-banner {
      padding: 8px 18px;
      background: #fffbeb;
      color: #92400e;
      border-bottom: 1px solid #fde68a;
      font-size: 12px;
      line-height: 1.5;
    }
    .ym-vault-search {
      padding: 10px 18px;
      border-bottom: 1px solid #f1f5f9;
      background: #fff;
    }
    .ym-vault-search input {
      width: 100%;
      height: 34px;
      padding: 0 10px;
      border: 1px solid #d1d5db;
      border-radius: 7px;
      font-size: 13px;
      box-sizing: border-box;
    }
    .ym-vault-bulk-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 8px 18px;
      border-bottom: 1px solid #f1f5f9;
      background: #fff;
    }
    .ym-vault-check-all {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      color: #374151;
      cursor: pointer;
      user-select: none;
    }
    .ym-vault-bulk-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .ym-vault-card-cb {
      width: 16px;
      height: 16px;
      margin: 0;
      flex: 0 0 auto;
      cursor: pointer;
      accent-color: #f59e0b;
    }
    .ym-vault-card.selected {
      border-color: #f59e0b;
      background: #fffbeb;
    }
    .ym-vault-list {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
      background: #fbfcfd;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ym-vault-card {
      background: #fff;
      border: 1px solid #e5e7eb;
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ym-vault-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .ym-vault-addr-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .ym-vault-addr {
      border: 0;
      background: transparent;
      padding: 0;
      font-size: 13px;
      font-weight: 700;
      color: #1d4ed8;
      font-family: ui-monospace, Menlo, Consolas, monospace;
      cursor: pointer;
      word-break: break-all;
      text-align: left;
    }
    .ym-vault-addr:hover { text-decoration: underline; }
    .ym-vault-acct-badge {
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 999px;
      background: #eff6ff;
      color: #1d4ed8;
      white-space: nowrap;
    }
    .ym-vault-sync-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #d1d5db;
    }
    .ym-vault-sync-dot.ok { background: #22c55e; }
    .ym-vault-sync-dot.err { background: #ef4444; }
    .ym-vault-latest { font-size: 11px; color: #6b7280; white-space: nowrap; }
    .ym-vault-note-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      color: #4b5563;
    }
    .ym-vault-note { flex: 1; min-width: 120px; word-break: break-word; }
    .ym-vault-note.empty { color: #9ca3af; }
    .ym-vault-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .ym-vault-act-btn {
      position: relative;
      height: 28px;
      padding: 0 10px;
      border-radius: 6px;
      border: 1px solid #d1d5db;
      background: #fff;
      color: #374151;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
    }
    .ym-vault-act-btn:hover { background: #f3f4f6; }
    .ym-vault-act-btn.danger { color: #dc2626; border-color: #fecaca; }
    .ym-vault-act-btn.danger:hover { background: #fef2f2; }
    @media (max-width: 780px) {
      .ym-head { padding: 10px 12px; gap: 8px; }
      .ym-head-actions { width: 100%; justify-content: flex-end; gap: 6px; }
      .ym-auto-label { margin-right: auto; }
      .ym-head-actions .ym-btn { width: 32px; height: 32px; padding: 0; }
      .ym-head-actions .ym-btn .ym-btn-txt { display: none; }
      .ym-body { flex-direction: column; }
      .ym-list { width: 100%; max-height: 38%; border-right: 0; border-bottom: 1px solid #e5e7eb; }
      .ym-vault-backdrop { padding: 8px; }
      .ym-vault-modal { width: 100%; height: 92vh; }
      .ym-vault-card { padding: 10px; }
      .ym-vault-bulk-bar { padding: 8px 12px; gap: 6px; }
      .ym-vault-actions { width: 100%; }
      .ym-vault-act-btn { flex: 1 1 auto; justify-content: center; }
    }
  `;
  document.head.appendChild(style);

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...opts });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  async function apiJsonDetailed(url, opts = {}) {
    const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...opts });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      let msg = "HTTP " + res.status;
      if (data && data.error && typeof data.error === "object" && data.error.message) {
        msg = String(data.error.message);
      } else if (data && typeof data.detail === "string" && data.detail) {
        msg = data.detail;
      }
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data || {};
  }

  const rawClipboardWrite =
    navigator.clipboard && typeof navigator.clipboard.writeText === "function"
      ? navigator.clipboard.writeText.bind(navigator.clipboard)
      : null;

  function showToast(msg, isError = false) {
    const el = document.createElement("div");
    el.textContent = msg;
    el.style.cssText =
      "position:fixed;top:20px;left:50%;transform:translateX(-50%);z-index:100100;" +
      "padding:8px 16px;border-radius:8px;font-size:13px;font-weight:600;" +
      "box-shadow:0 8px 24px rgba(15,23,42,.15);transition:opacity .2s ease;" +
      (isError
        ? "background:#fef2f2;color:#dc2626;border:1px solid #fecaca;"
        : "background:#ecfdf5;color:#15803d;border:1px solid #bbf7d0;");
    document.body.appendChild(el);
    setTimeout(() => { el.style.opacity = "0"; setTimeout(() => el.remove(), 220); }, 1800);
  }

  async function copyText(str) {
    try {
      if (rawClipboardWrite) {
        await rawClipboardWrite(str);
        return true;
      }
    } catch {}
    const ta = document.createElement("textarea");
    ta.value = str; document.body.appendChild(ta); ta.select();
    let ok = false;
    try {
      ok = Boolean(document.execCommand("copy"));
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  // ---- Self-use vault (自用收藏隔离库) ----
  function currentAccountId() {
    const m = location.pathname.match(/\/accounts\/(\d+)(?:\/|$)/);
    return m ? m[1] : null;
  }

  function setVaultBtnLabel(btn, label, count) {
    const key = `${label}|${count}`;
    if (btn.dataset.ymVaultRendered === key) return;
    btn.dataset.ymVaultRendered = key;
    btn.textContent = "";
    const txt = document.createElement("span");
    txt.textContent = label;
    btn.appendChild(txt);
    if (count > 0) {
      const badge = document.createElement("span");
      badge.className = "ym-vault-badge";
      badge.textContent = "(" + String(count) + ")";
      btn.appendChild(badge);
    }
  }

  function updateVaultEntryButtons() {
    document.querySelectorAll(".ym-vault-entry-btn").forEach((btn) => {
      const kind = btn.dataset.ymVaultKind;
      if (kind === "aliases") {
        setVaultBtnLabel(btn, "⭐ 自用收藏", vaultSummary.total);
      } else if (kind === "account") {
        const aid = btn.dataset.ymVaultAccount || "";
        const cnt = Number(vaultSummary.accountCounts[aid] || 0);
        setVaultBtnLabel(btn, cnt > 0 ? "⭐ 本主号自用" : "⭐ 自用收藏", cnt);
      }
    });
  }

  function injectVaultEntryButtons() {
    const aliasesActions = document.querySelector('section[aria-labelledby="aliases-section-title"] .section-header__actions');
    if (aliasesActions && !aliasesActions.querySelector(".ym-vault-entry-btn[data-ym-vault-kind='aliases']")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "el-button el-button--warning is-plain ym-vault-entry-btn";
      btn.dataset.ymVaultKind = "aliases";
      btn.onclick = () => openVaultModal(null);
      setVaultBtnLabel(btn, "⭐ 自用收藏", vaultSummary.total);
      aliasesActions.insertBefore(btn, aliasesActions.firstChild);
    }

    const accountId = currentAccountId();
    if (!accountId) return;
    const sec = document.querySelector('section[aria-labelledby="aliases-title"]');
    if (!sec) return;
    let actions = sec.querySelector(".section-header__actions");
    if (!actions) {
      const header = sec.querySelector(".section-header");
      if (!header) return;
      actions = document.createElement("div");
      actions.className = "section-header__actions";
      header.appendChild(actions);
    }
    let btn = actions.querySelector(".ym-vault-entry-btn[data-ym-vault-kind='account']");
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "el-button el-button--warning is-plain ym-vault-entry-btn";
      btn.dataset.ymVaultKind = "account";
      btn.dataset.ymVaultAccount = accountId;
      btn.onclick = () => openVaultModal(Number(btn.dataset.ymVaultAccount));
      actions.insertBefore(btn, actions.firstChild);
    }
    if (btn.dataset.ymVaultAccount !== accountId) {
      btn.dataset.ymVaultAccount = accountId;
    }
    const cnt = Number(vaultSummary.accountCounts[accountId] || 0);
    setVaultBtnLabel(btn, cnt > 0 ? "⭐ 本主号自用" : "⭐ 自用收藏", cnt);
  }

  function fetchVaultSummary() {
    if (vaultSummaryInFlight) return vaultSummaryInFlight;
    vaultSummaryInFlight = (async () => {
      try {
        const data = await apiJson(`${API_BASE}/vault`);
        const counts = {};
        const rawCounts = data && data.account_counts ? data.account_counts : {};
        Object.keys(rawCounts).forEach((k) => { counts[String(k)] = Number(rawCounts[k] || 0); });
        const addrs = new Set();
        const items = Array.isArray(data && data.items) ? data.items : [];
        items.forEach((it) => {
          if (it && it.address) addrs.add(String(it.address).toLowerCase());
        });
        vaultSummary = {
          total: Number((data && data.total_vault_count) || 0),
          accountCounts: counts,
          vaultedAddresses: addrs,
        };
        updateVaultEntryButtons();
        return data;
      } catch {
        return null;
      } finally {
        vaultSummaryInFlight = null;
      }
    })();
    return vaultSummaryInFlight;
  }

  function refreshUnderlyingList() {
    // Both AliasesView and AccountDetailView wire liveRefresh to window "focus"
    // for silent in-place re-fetching (no full-page reload, spinner flash, or stale recycled row styles).
    const triggerSilent = () => {
      try { window.dispatchEvent(new Event("focus")); } catch {}
    };
    triggerSilent();
    setTimeout(triggerSilent, 350);
  }

  function openVaultAddDialog(addr) {
    const bd = document.createElement("div");
    bd.className = "ym-backdrop";
    bd.addEventListener("click", (e) => { if (e.target === bd) bd.remove(); });

    const modal = document.createElement("div");
    modal.style.cssText = "width:min(460px,94vw);background:#fff;border-radius:12px;box-shadow:0 20px 50px rgba(15,23,42,.25);overflow:hidden;";
    const head = document.createElement("div");
    head.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #e5e7eb;background:#f8fafc;";
    const title = document.createElement("strong");
    title.style.cssText = "font-size:15px;color:#111827;";
    title.textContent = "⭐ 收藏为自用邮箱";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ym-btn";
    closeBtn.textContent = "✕";
    closeBtn.onclick = () => bd.remove();
    head.appendChild(title);
    head.appendChild(closeBtn);

    const body = document.createElement("div");
    body.style.cssText = "padding:18px;display:flex;flex-direction:column;gap:12px;font-size:13px;color:#374151;";
    const addrEl = document.createElement("div");
    addrEl.style.cssText = "padding:8px 10px;border-radius:8px;background:#fffbeb;border:1px solid #fde68a;color:#92400e;font-weight:700;font-family:ui-monospace,Menlo,Consolas,monospace;word-break:break-all;";
    addrEl.textContent = addr;

    const label = document.createElement("label");
    label.style.cssText = "display:flex;flex-direction:column;gap:6px;font-weight:600;";
    const labelText = document.createElement("span");
    labelText.textContent = "用途备注（可选，例如：Claude / GitHub / OpenAI）";
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 200;
    input.placeholder = "可留空，稍后也可在自用库中补充";
    input.style.cssText = "height:36px;padding:0 10px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;";
    label.appendChild(labelText);
    label.appendChild(input);

    const hint = document.createElement("div");
    hint.style.cssText = "font-size:12px;color:#6b7280;line-height:1.5;";
    hint.textContent = "移入后该邮箱将从外部列表隐藏，无法被批量删除或删主号，但仍正常实时收信。";
    const status = document.createElement("div");
    status.style.cssText = "min-height:18px;font-size:12px;color:#dc2626;";

    const foot = document.createElement("div");
    foot.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "ym-btn";
    cancelBtn.textContent = "取消";
    cancelBtn.onclick = () => bd.remove();
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "ym-btn ym-btn-primary";
    okBtn.textContent = "确认移入自用库";
    okBtn.onclick = async () => {
      okBtn.disabled = true;
      status.style.color = "#2563eb";
      status.textContent = "正在移入自用收藏…";
      try {
        await apiJsonDetailed(`${API_BASE}/vault`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: addr, note: input.value.trim() }),
        });
        bd.remove();
        showToast("已移入「自用收藏」并开启防误删保护");
        await fetchVaultSummary();
        refreshUnderlyingList(addr);
      } catch (err) {
        okBtn.disabled = false;
        status.style.color = "#dc2626";
        status.textContent = "移入失败：" + (err && err.message ? err.message : "未知错误");
      }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !okBtn.disabled) {
        e.preventDefault();
        okBtn.click();
      }
    });
    foot.appendChild(cancelBtn);
    foot.appendChild(okBtn);
    body.appendChild(addrEl);
    body.appendChild(label);
    body.appendChild(hint);
    body.appendChild(status);
    body.appendChild(foot);
    modal.appendChild(head);
    modal.appendChild(body);
    bd.appendChild(modal);
    document.body.appendChild(bd);
    input.focus();
  }

  function closeVaultModal() {
    vaultSelectedIds.clear();
    vaultRenderedItems = [];
    if (!vaultModal) return;
    vaultModal.remove();
    vaultModal = null;
    vaultListReqSeq++;
    clearTimeout(vaultSearchTimer);
    if (vaultDirty) {
      vaultDirty = false;
      fetchVaultSummary();
      refreshUnderlyingList();
    }
  }

  function openVaultModal(accountId) {
    closeVaultModal();
    vaultContextAccountId = accountId === null || accountId === undefined ? null : Number(accountId);
    vaultScopeAccountId = vaultContextAccountId;
    vaultQueryText = "";

    const backdrop = document.createElement("div");
    backdrop.className = "ym-vault-backdrop";
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) closeVaultModal(); });
    backdrop.innerHTML = `
      <div class="ym-vault-modal">
        <div class="ym-vault-head">
          <div class="ym-vault-title"><span>⭐ 自用收藏隔离库</span></div>
          <div class="ym-vault-scope" data-f="scope"></div>
          <div class="ym-head-actions">
            <button type="button" class="ym-btn" data-act="refresh" title="刷新" aria-label="刷新自用收藏">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
              <span class="ym-btn-txt">刷新</span>
            </button>
            <button type="button" class="ym-btn" data-act="close" title="关闭" aria-label="关闭自用收藏">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              <span class="ym-btn-txt">关闭</span>
            </button>
          </div>
        </div>
        <div class="ym-vault-banner">🔒 已与外部列表、全部取码、批量删除及删主号完全隔离；仅可在当前自用库内单独操作。</div>
        <div class="ym-vault-search">
          <input type="search" data-f="search" placeholder="搜索自用邮箱或用途备注…" />
        </div>
        <div class="ym-vault-bulk-bar">
          <label class="ym-vault-check-all"><input type="checkbox" data-f="check-all" /> <span data-f="sel-label">全选当前</span></label>
          <div class="ym-vault-bulk-actions">
            <button type="button" class="ym-btn" data-act="clear-sel" style="display:none;">取消选择</button>
            <button type="button" class="ym-btn ym-btn-danger" data-act="batch-del" disabled>🗑️ 批量删除</button>
          </div>
        </div>
        <div class="ym-vault-list" data-f="list"><div class="ym-empty">正在加载自用收藏…</div></div>
      </div>
    `;

    const contextId = vaultContextAccountId;
    if (contextId !== null) {
      backdrop._renderScope = (counts, total) => {
        const scopeBox = backdrop.querySelector('[data-f="scope"]');
        scopeBox.textContent = "";
        const accCount = Number((counts || {})[String(contextId)] || 0);
        const btnAcc = document.createElement("button");
        btnAcc.type = "button";
        btnAcc.className = "ym-btn" + (vaultScopeAccountId === contextId ? " active" : "");
        btnAcc.textContent = "本主号 (" + String(accCount) + ")";
        btnAcc.onclick = () => {
          if (vaultScopeAccountId === contextId) return;
          vaultScopeAccountId = contextId;
          vaultSelectedIds.clear();
          loadVaultModalList();
        };
        const btnAll = document.createElement("button");
        btnAll.type = "button";
        btnAll.className = "ym-btn" + (vaultScopeAccountId === null ? " active" : "");
        btnAll.textContent = "全部自用 (" + String(total || 0) + ")";
        btnAll.onclick = () => {
          if (vaultScopeAccountId === null) return;
          vaultScopeAccountId = null;
          vaultSelectedIds.clear();
          loadVaultModalList();
        };
        scopeBox.appendChild(btnAcc);
        scopeBox.appendChild(btnAll);
      };
      backdrop._renderScope(vaultSummary.accountCounts, vaultSummary.total);
    }

    const searchInput = backdrop.querySelector('[data-f="search"]');
    searchInput.addEventListener("input", () => {
      vaultQueryText = searchInput.value;
      clearTimeout(vaultSearchTimer);
      vaultSearchTimer = setTimeout(() => loadVaultModalList(true), 250);
    });
    backdrop.querySelector('[data-act="refresh"]').onclick = () => loadVaultModalList();
    backdrop.querySelector('[data-act="close"]').onclick = closeVaultModal;
    backdrop.querySelector('[data-f="check-all"]').onchange = (e) => {
      if (vaultBatchDeleting) return;
      const checked = Boolean(e.target.checked);
      if (checked) vaultRenderedItems.forEach((it) => vaultSelectedIds.add(it.id));
      else vaultSelectedIds.clear();
      syncVaultSelectionUi();
      updateVaultBulkBar();
    };
    backdrop.querySelector('[data-act="clear-sel"]').onclick = () => {
      if (vaultBatchDeleting) return;
      vaultSelectedIds.clear();
      syncVaultSelectionUi();
      updateVaultBulkBar();
    };
    backdrop.querySelector('[data-act="batch-del"]').onclick = () => batchDeleteSelectedVault();

    document.body.appendChild(backdrop);
    vaultModal = backdrop;
    loadVaultModalList();
  }

  async function loadVaultModalList(silent = false) {
    if (!vaultModal) return;
    const reqSeq = ++vaultListReqSeq;
    const modalAtStart = vaultModal;
    const listEl = modalAtStart.querySelector('[data-f="list"]');
    if (!silent) listEl.innerHTML = '<div class="ym-empty">正在加载自用收藏…</div>';
    const params = new URLSearchParams();
    if (vaultScopeAccountId !== null) params.set("account_id", String(vaultScopeAccountId));
    if (vaultQueryText.trim()) params.set("query", vaultQueryText.trim());
    const qs = params.toString();
    try {
      const data = await apiJson(`${API_BASE}/vault${qs ? "?" + qs : ""}`);
      if (reqSeq !== vaultListReqSeq || vaultModal !== modalAtStart) return;
      const counts = {};
      const rawCounts = data && data.account_counts ? data.account_counts : {};
      Object.keys(rawCounts).forEach((k) => { counts[String(k)] = Number(rawCounts[k] || 0); });
      const nextAddrs =
        vaultScopeAccountId === null && !vaultQueryText.trim()
          ? new Set(
              (Array.isArray(data && data.items) ? data.items : [])
                .map((it) => (it && it.address ? String(it.address).toLowerCase() : ""))
                .filter(Boolean)
            )
          : vaultSummary.vaultedAddresses;
      vaultSummary = {
        total: Number((data && data.total_vault_count) || 0),
        accountCounts: counts,
        vaultedAddresses: nextAddrs,
      };
      updateVaultEntryButtons();
      if (modalAtStart._renderScope) {
        modalAtStart._renderScope(counts, vaultSummary.total);
      }
      renderVaultList(listEl, Array.isArray(data && data.items) ? data.items : []);
    } catch (err) {
      if (reqSeq !== vaultListReqSeq || vaultModal !== modalAtStart) return;
      if (!silent) {
        listEl.textContent = "";
        const empty = document.createElement("div");
        empty.className = "ym-empty";
        empty.textContent = "加载失败：" + (err && err.message ? err.message : "未知错误");
        listEl.appendChild(empty);
      }
    }
  }

  function renderVaultList(listEl, items) {
    vaultRenderedItems = Array.isArray(items) ? items.slice() : [];
    const validIds = new Set(vaultRenderedItems.map((it) => it.id));
    for (const id of Array.from(vaultSelectedIds)) {
      if (!validIds.has(id)) vaultSelectedIds.delete(id);
    }
    listEl.textContent = "";
    if (!vaultRenderedItems.length) {
      const empty = document.createElement("div");
      empty.className = "ym-empty";
      empty.textContent = vaultQueryText.trim()
        ? "没有匹配的自用邮箱"
        : "暂无自用收藏邮箱，可在隐私邮箱列表点击 ☆ 收藏";
      listEl.appendChild(empty);
      updateVaultBulkBar();
      return;
    }
    vaultRenderedItems.forEach((item) => listEl.appendChild(buildVaultCard(item)));
    updateVaultBulkBar();
  }

  function syncVaultSelectionUi() {
    if (!vaultModal) return;
    vaultModal.querySelectorAll(".ym-vault-card").forEach((card) => {
      const id = Number(card.dataset.aliasId);
      const selected = vaultSelectedIds.has(id);
      card.classList.toggle("selected", selected);
      const cb = card.querySelector(".ym-vault-card-cb");
      if (cb) cb.checked = selected;
    });
  }

  function updateVaultBulkBar() {
    if (!vaultModal) return;
    const cb = vaultModal.querySelector('[data-f="check-all"]');
    const label = vaultModal.querySelector('[data-f="sel-label"]');
    const clearBtn = vaultModal.querySelector('[data-act="clear-sel"]');
    const delBtn = vaultModal.querySelector('[data-act="batch-del"]');
    const total = vaultRenderedItems.length;
    const selected = vaultRenderedItems.reduce(
      (n, it) => n + (vaultSelectedIds.has(it.id) ? 1 : 0),
      0
    );
    if (cb) {
      cb.disabled = vaultBatchDeleting || total === 0;
      cb.checked = total > 0 && selected === total;
      cb.indeterminate = selected > 0 && selected < total;
    }
    if (label) {
      label.textContent = total === 0 ? "全选当前" : `已选 ${selected} / 共 ${total}`;
    }
    if (clearBtn) clearBtn.style.display = selected > 0 ? "" : "none";
    if (delBtn) {
      delBtn.disabled = vaultBatchDeleting || selected === 0;
      delBtn.textContent = vaultBatchDeleting
        ? "正在删除…"
        : (selected > 0 ? `🗑️ 批量删除 (${selected})` : "🗑️ 批量删除");
    }
  }

  async function batchDeleteSelectedVault() {
    if (vaultBatchDeleting) return;
    const selectedItems = vaultRenderedItems.filter((it) => vaultSelectedIds.has(it.id));
    if (!selectedItems.length) return;
    const aliasIds = selectedItems.map((it) => it.id);
    const n = selectedItems.length;
    const preview = selectedItems.slice(0, 5).map((it) => String(it.address || "")).join("\n")
      + (n > 5 ? `\n等共 ${n} 个邮箱` : "");
    if (!confirm(`⚠️ 确定永久删除选中的 ${n} 个自用收藏邮箱吗？\n\n${preview}\n\n将同时清除这些邮箱的凭证与全部邮件记录，此操作不可恢复！`)) return;
    vaultBatchDeleting = true;
    updateVaultBulkBar();
    try {
      const CHUNK_SIZE = 200;
      let totalDeleted = 0;
      const allFailed = [];
      for (let i = 0; i < aliasIds.length; i += CHUNK_SIZE) {
        const chunk = aliasIds.slice(i, i + CHUNK_SIZE);
        const res = await apiJsonDetailed(`${API_BASE}/vault/batch-delete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ alias_ids: chunk }),
        });
        const deletedIds = Array.isArray(res && res.deleted_ids) ? res.deleted_ids : [];
        deletedIds.forEach((id) => vaultSelectedIds.delete(Number(id)));
        totalDeleted += Number((res && res.deleted_count) || deletedIds.length || 0);
        if (Array.isArray(res && res.failed)) allFailed.push(...res.failed);
      }
      vaultDirty = true;
      if (allFailed.length > 0) {
        showToast(
          `已删除 ${totalDeleted} 个，失败 ${allFailed.length} 个：` + (allFailed[0].message || ""),
          true
        );
      } else {
        showToast(`已永久删除 ${totalDeleted} 个自用邮箱`);
      }
      await fetchVaultSummary();
      await loadVaultModalList(true);
    } catch (err) {
      showToast("批量删除失败：" + (err && err.message ? err.message : "未知错误"), true);
    } finally {
      vaultBatchDeleting = false;
      updateVaultBulkBar();
    }
  }

  function buildVaultCard(item) {
    const card = document.createElement("div");
    card.className = "ym-vault-card" + (vaultSelectedIds.has(item.id) ? " selected" : "");
    card.dataset.aliasId = String(item.id);

    const top = document.createElement("div");
    top.className = "ym-vault-card-top";
    const addrWrap = document.createElement("div");
    addrWrap.className = "ym-vault-addr-wrap";
    const selectCb = document.createElement("input");
    selectCb.type = "checkbox";
    selectCb.className = "ym-vault-card-cb";
    selectCb.checked = vaultSelectedIds.has(item.id);
    selectCb.setAttribute("aria-label", "选择 " + String(item.address || ""));
    selectCb.addEventListener("click", (e) => e.stopPropagation());
    selectCb.onchange = () => {
      if (vaultBatchDeleting) {
        selectCb.checked = vaultSelectedIds.has(item.id);
        return;
      }
      if (selectCb.checked) vaultSelectedIds.add(item.id);
      else vaultSelectedIds.delete(item.id);
      card.classList.toggle("selected", vaultSelectedIds.has(item.id));
      updateVaultBulkBar();
    };
    addrWrap.appendChild(selectCb);
    const addrBtn = document.createElement("button");
    addrBtn.type = "button";
    addrBtn.className = "ym-vault-addr";
    addrBtn.title = "点击复制邮箱地址";
    addrBtn.textContent = String(item.address || "");
    addrBtn.onclick = async () => {
      const ok = await copyText(String(item.address || ""));
      showToast(ok ? "邮箱地址已复制" : "剪贴板写入被浏览器拦截，请重试", !ok);
    };
    addrWrap.appendChild(addrBtn);

    const acctBadge = document.createElement("span");
    acctBadge.className = "ym-vault-acct-badge";
    acctBadge.textContent = String(item.account_name || item.account_email || ("主号 #" + item.account_id));
    addrWrap.appendChild(acctBadge);

    const dot = document.createElement("span");
    dot.className = "ym-vault-sync-dot" + (item.last_sync_status === "ok" ? " ok" : (item.last_sync_status ? " err" : ""));
    dot.title = "同步状态：" + String(item.last_sync_status || "未知");
    addrWrap.appendChild(dot);
    top.appendChild(addrWrap);

    const latest = document.createElement("span");
    latest.className = "ym-vault-latest";
    latest.textContent = item.latest_received_at
      ? "最近收信 " + String(item.latest_received_at)
      : "暂无来信";
    top.appendChild(latest);

    const noteRow = document.createElement("div");
    noteRow.className = "ym-vault-note-row";
    const noteText = document.createElement("span");
    noteText.className = "ym-vault-note" + (item.note ? "" : " empty");
    noteText.textContent = item.note ? "🏷️ " + String(item.note) : "点击添加用途备注…";
    noteRow.appendChild(noteText);
    const editNoteBtn = document.createElement("button");
    editNoteBtn.type = "button";
    editNoteBtn.className = "ym-vault-act-btn";
    editNoteBtn.textContent = "✏️ 备注";
    editNoteBtn.onclick = async () => {
      const next = window.prompt("用途备注（最多 200 字，留空可清除）", String(item.note || ""));
      if (next === null) return;
      try {
        await apiJsonDetailed(`${API_BASE}/vault/${item.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note: next.trim().slice(0, 200) }),
        });
        showToast("备注已保存");
        await fetchVaultSummary();
        loadVaultModalList(true);
      } catch (err) {
        showToast("保存备注失败：" + (err && err.message ? err.message : "未知错误"), true);
      }
    };
    noteRow.appendChild(editNoteBtn);

    const actions = document.createElement("div");
    actions.className = "ym-vault-actions";

    const mailBtn = document.createElement("button");
    mailBtn.type = "button";
    mailBtn.className = "ym-vault-act-btn";
    mailBtn.textContent = "查看邮件";
    const unread = Number(item.unread || 0);
    if (unread > 0) {
      const badge = document.createElement("span");
      badge.className = "ym-unread-dot";
      badge.textContent = unread > 99 ? "99+" : String(unread);
      mailBtn.appendChild(badge);
    }
    mailBtn.onclick = () => openMailModal(String(item.address || ""));
    actions.appendChild(mailBtn);

    const viewBtn = document.createElement("button");
    viewBtn.type = "button";
    viewBtn.className = "ym-vault-act-btn";
    viewBtn.textContent = "📋 取信view";
    viewBtn.onclick = async () => {
      const ok = await copyText(String(item.short_view_url || ""));
      showToast(ok ? "取信view链接已复制" : "剪贴板写入被浏览器拦截，请重试", !ok);
    };
    actions.appendChild(viewBtn);

    const otpBtn = document.createElement("button");
    otpBtn.type = "button";
    otpBtn.className = "ym-vault-act-btn";
    otpBtn.textContent = "📋 取码";
    otpBtn.onclick = async () => {
      const ok = await copyText(`${item.address}----${item.short_otp_url}`);
      showToast(ok ? "取码链接已复制" : "剪贴板写入被浏览器拦截，请重试", !ok);
    };
    actions.appendChild(otpBtn);

    const unvaultBtn = document.createElement("button");
    unvaultBtn.type = "button";
    unvaultBtn.className = "ym-vault-act-btn";
    unvaultBtn.textContent = "移出收藏";
    unvaultBtn.onclick = async () => {
      if (!confirm("确定将 " + item.address + " 移出自用收藏吗？\n移出后该邮箱将重新显示在外部列表，并解除防误删保护。")) return;
      try {
        await apiJsonDetailed(`${API_BASE}/vault/${item.id}`, { method: "DELETE" });
        vaultDirty = true;
        showToast("已移出自用收藏");
        await fetchVaultSummary();
        loadVaultModalList(true);
      } catch (err) {
        showToast("移出收藏失败：" + (err && err.message ? err.message : "未知错误"), true);
      }
    };
    actions.appendChild(unvaultBtn);

    const delAliasBtn = document.createElement("button");
    delAliasBtn.type = "button";
    delAliasBtn.className = "ym-vault-act-btn danger";
    delAliasBtn.textContent = "🗑️ 删除";
    delAliasBtn.onclick = async () => {
      if (!confirm("⚠️ 确定永久删除自用邮箱 " + item.address + " 吗？\n将同时清除该邮箱的凭证与全部邮件记录，此操作不可恢复！")) return;
      delAliasBtn.disabled = true;
      try {
        await apiJsonDetailed(`${API_BASE}/vault/${item.id}/alias`, { method: "DELETE" });
        vaultDirty = true;
        showToast("自用邮箱已永久删除");
        await fetchVaultSummary();
        loadVaultModalList(true);
      } catch (err) {
        delAliasBtn.disabled = false;
        showToast("删除邮箱失败：" + (err && err.message ? err.message : "未知错误"), true);
      }
    };
    actions.appendChild(delAliasBtn);

    card.appendChild(top);
    card.appendChild(noteRow);
    card.appendChild(actions);
    return card;
  }

  // Transparently shorten batch-exported /api/v1/otp?token=icm_... lines to https://links.example.org/json/<code>
  if (rawClipboardWrite) {
    const OTP_LINE_RE = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(----)(https?:\/\/[^/\s]+\/api\/v1\/otp\?token=icm_[A-Za-z0-9_-]+)/g;
    const SHORT_LINK_CHUNK_SIZE = 500;
    const SHORT_LINK_FAIL_MSG = "短链转换失败，已取消复制（防止暴露原始长链）";
    try {
      navigator.clipboard.writeText = async function (text) {
        const s = String(text ?? "");
        if (/\/api\/v1\/otp\?token=icm_/i.test(s)) {
          const addrs = new Set();
          s.replace(OTP_LINE_RE, (_, addr) => { addrs.add(addr.toLowerCase()); return _; });
          if (addrs.size === 0) {
            showToast("检测到未转换的长链，已取消复制（防止暴露原始令牌）", true);
            throw new Error("unconverted icm_ link detected");
          }
          const items = {};
          try {
            const addrList = Array.from(addrs);
            for (let i = 0; i < addrList.length; i += SHORT_LINK_CHUNK_SIZE) {
              const chunk = addrList.slice(i, i + SHORT_LINK_CHUNK_SIZE);
              const res = await apiJson(`${API_BASE}/short-links/batch`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ addresses: chunk }),
              });
              const chunkItems = (res && res.items) || {};
              for (const [k, v] of Object.entries(chunkItems)) {
                items[String(k).toLowerCase()] = v;
              }
            }
          } catch (err) {
            showToast(SHORT_LINK_FAIL_MSG, true);
            throw err;
          }
          // Never fall back to raw icm_ links: every matched address needs a short URL.
          for (const addr of addrs) {
            const hit = items[addr];
            if (!hit || !hit.short_otp_url || !String(hit.short_otp_url).startsWith("http")) {
              showToast(SHORT_LINK_FAIL_MSG, true);
              throw new Error("short link missing for " + addr);
            }
          }
          const rewritten = s.replace(OTP_LINE_RE, (full, addr, sep) => {
            const hit = items[addr.toLowerCase()];
            return `${addr}${sep}${hit.short_otp_url}`;
          });
          if (/\/api\/v1\/otp\?token=icm_/i.test(rewritten)) {
            showToast("检测到未转换的长链，已取消复制（防止暴露原始令牌）", true);
            throw new Error("unconverted icm_ link remains");
          }
          return await rawClipboardWrite(rewritten);
        }
        return await rawClipboardWrite(s);
      };
    } catch {
      // Ignore if browser locks clipboard.writeText property
    }
  }

  function fetchUnreadSummary() {
    if (unreadInFlight) return unreadInFlight;
    unreadInFlight = (async () => {
      try {
        const data = await apiJson(`${API_BASE}/unread`);
        unreadSummary = data.summary || {};
        updateAllButtons();
        if (vaultModal) loadVaultModalList(true);
      } catch {
        // ignore if not logged in yet
      } finally {
        unreadInFlight = null;
      }
    })();
    return unreadInFlight;
  }

  function extractRowEmail(rowEl) {
    if (!rowEl) return "";
    const isOwnButton = (el) =>
      el.nodeType === 1 && el.matches && el.matches(".ym-mail-btn, .ym-view-btn, .ym-fav-btn");
    // 1. Check textContent, ignoring our own injected buttons (virtual-scroll rows get reused).
    const textOf = (node) => {
      let out = "";
      node.childNodes.forEach((child) => {
        if (child.nodeType === 3) out += child.nodeValue || "";
        else if (child.nodeType === 1 && !isOwnButton(child)) out += " " + textOf(child);
      });
      return out;
    };
    let m = textOf(rowEl).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (m) return m[0].toLowerCase();
    // 2. Check aria-label / title on descendant elements (e.g. "删除 xxx@domain.com"),
    //    never our own buttons whose title mirrors a possibly-stale address.
    const labeled = rowEl.querySelectorAll("[aria-label], [title]");
    for (const el of labeled) {
      if (isOwnButton(el)) continue;
      const s = (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "");
      m = s.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      if (m) return m[0].toLowerCase();
    }
    // 3. Fallback for el-table-v2 fixed-right pane: match row in main pane by aria-rowindex or style.top
    const v2Row = rowEl.closest && rowEl.closest(".el-table-v2__row");
    if (v2Row) {
      const table = v2Row.closest(".el-table-v2");
      if (table) {
        const idx = v2Row.getAttribute("aria-rowindex");
        const top = v2Row.style && v2Row.style.top;
        const candidates = table.querySelectorAll(".el-table-v2__main .el-table-v2__row, .el-table-v2__left .el-table-v2__row");
        for (const c of candidates) {
          if ((idx && c.getAttribute("aria-rowindex") === idx) || (top && c.style && c.style.top === top)) {
            m = (c.textContent || "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
            if (m) return m[0].toLowerCase();
          }
        }
      }
    }
    return "";
  }

  // Re-read the live row address at click time so virtual-scroll row reuse
  // cannot send a stale dataset address to the wrong mailbox.
  function resolveLiveButtonAddr(btn) {
    const container = btn && btn.closest
      ? btn.closest(".el-table-v2__row, tr, article.mobile-record")
      : null;
    if (!container) return "";
    return extractRowEmail(container);
  }

  function updateButtonBadge(btn, addr) {
    const info = unreadSummary[addr] || { total: 0, unread: 0 };
    let dot = btn.querySelector(".ym-unread-dot");
    if (info.unread > 0) {
      if (!dot) {
        dot = document.createElement("span");
        dot.className = "ym-unread-dot";
        btn.appendChild(dot);
      }
      dot.textContent = info.unread > 99 ? "99+" : String(info.unread);
      btn.title = `${addr}：${info.unread} 封未读 / 共 ${info.total} 封邮件`;
    } else {
      if (dot) dot.remove();
      btn.title = `${addr}：共 ${info.total} 封邮件（无未读）`;
    }
  }

  function updateAllButtons() {
    document.querySelectorAll(".ym-mail-btn[data-ym-addr]").forEach((btn) => {
      updateButtonBadge(btn, btn.dataset.ymAddr);
    });
  }

  function injectButtons() {
    // Find action cells containing "取码" (desktop) or "复制取码格式" (mobile card)
    const buttons = document.querySelectorAll("button");
    buttons.forEach((b) => {
      const label = (b.textContent || "").trim();
      const isMobile = label === "复制取码格式";
      if (label !== "取码" && !isMobile) return;
      const parent = b.parentElement;
      if (!parent) return;

      // Walk up to find the row/card containing the email address
      let row = parent;
      let addr = "";
      for (let i = 0; i < 10 && row; i++) {
        addr = extractRowEmail(row);
        if (addr) break;
        row = row.parentElement;
      }
      if (!addr) return;

      // Keep the native "取码" / "复制取码格式" button hooked to copy short OTP URL (email----https://links.example.org/json/<code>)
      b.dataset.ymAddr = addr;
      if (!b.dataset.ymOtpHooked) {
        b.dataset.ymOtpHooked = "1";
        b.addEventListener("click", async (e) => {
          const curAddr = resolveLiveButtonAddr(b);
          if (!curAddr) {
            e.preventDefault();
            e.stopImmediatePropagation();
            showToast("无法确认当前行邮箱，请刷新后重试", true);
            return;
          }
          e.preventDefault();
          e.stopImmediatePropagation();
          const reqId = ++copyReqSeq;
          try {
            const res = await apiJsonDetailed(`${API_BASE}/view-link?address=${encodeURIComponent(curAddr)}`);
            if (reqId !== copyReqSeq) return;
            if (String(res.address || "").toLowerCase() !== String(curAddr).toLowerCase()) {
              showToast("取码链接校验失败：返回地址不一致", true);
              return;
            }
            const shortOtp =
              res.short_otp_url && res.short_otp_url.startsWith("http")
                ? res.short_otp_url
                : `${location.origin}${res.short_otp_path || ""}`;
            if (!shortOtp || shortOtp === location.origin) {
              throw new Error("未获取到短码取码链接");
            }
            const copied = await copyText(`${curAddr}----${shortOtp}`);
            if (reqId !== copyReqSeq) return;
            if (!copied) {
              showToast("剪贴板写入被浏览器拦截，请重试", true);
              return;
            }
            showToast("取码短链已复制");
          } catch (err) {
            if (reqId !== copyReqSeq) return;
            showToast("复制取码短链失败：" + err.message, true);
          }
        }, true);
      }

      const existingMail = parent.querySelector(".ym-mail-btn:not(.ym-view-btn)");
      const existingView = parent.querySelector(".ym-view-btn");
      const existingFav = parent.querySelector(".ym-fav-btn");
      if (existingMail) {
        if (existingMail.dataset.ymAddr !== addr) {
          existingMail.dataset.ymAddr = addr;
          updateButtonBadge(existingMail, addr);
        }
        if (existingView) existingView.dataset.ymAddr = addr;
        if (existingFav) existingFav.dataset.ymAddr = addr;
        return;
      }

      const mailBtn = document.createElement("button");
      mailBtn.type = "button";
      mailBtn.className = "ym-mail-btn";
      mailBtn.dataset.ymAddr = addr;
      mailBtn.innerHTML = "<span>查看邮件</span>";
      mailBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const curAddr = resolveLiveButtonAddr(mailBtn);
        if (!curAddr) {
          showToast("无法确认当前行邮箱，请刷新后重试", true);
          return;
        }
        openMailModal(curAddr);
      });
      updateButtonBadge(mailBtn, addr);
      parent.insertBefore(mailBtn, b);

      if (!existingView) {
        const viewBtn = document.createElement("button");
        viewBtn.type = "button";
        viewBtn.className = "ym-mail-btn ym-view-btn";
        viewBtn.dataset.ymAddr = addr;
        viewBtn.title = "复制客户端免登录看信链接";
        const defaultHtml = '<svg viewBox="0 0 1024 1024" width="12" height="12" fill="currentColor" style="flex-shrink:0"><path d="M768 832a128 128 0 0 1-128 128H192A128 128 0 0 1 64 832V384a128 128 0 0 1 128-128v64a64 64 0 0 0-64 64v448a64 64 0 0 0 64 64h448a64 64 0 0 0 64-64h64z"/><path d="M384 128a64 64 0 0 0-64 64v448a64 64 0 0 0 64 64h448a64 64 0 0 0 64-64V192a64 64 0 0 0-64-64H384zm0-64h448a128 128 0 0 1 128 128v448a128 128 0 0 1-128 128H384a128 128 0 0 1-128-128V192A128 128 0 0 1 384 64z"/></svg><span>取信view</span>';
        viewBtn.innerHTML = defaultHtml;
        viewBtn.addEventListener("click", async (e) => {
          e.stopPropagation();
          const curAddr = resolveLiveButtonAddr(viewBtn);
          if (!curAddr) {
            showToast("无法确认当前行邮箱，请刷新后重试", true);
            return;
          }
          const reqId = ++copyReqSeq;
          try {
            const res = await apiJsonDetailed(`${API_BASE}/view-link?address=${encodeURIComponent(curAddr)}`);
            if (reqId !== copyReqSeq) return;
            if (String(res.address || "").toLowerCase() !== String(curAddr).toLowerCase()) {
              alert("取信view链接校验失败：返回地址与当前邮箱不一致，已取消复制");
              return;
            }
            const copied = await copyText(res.short_view_url && res.short_view_url.startsWith("http") ? res.short_view_url : `${location.origin}${res.short_view_path || res.view_path}`);
            if (reqId !== copyReqSeq) return;
            if (!copied) {
              showToast("剪贴板写入被浏览器拦截，请重试", true);
              return;
            }
            viewBtn.innerHTML = "<span>已复制 ✓</span>";
            clearTimeout(viewBtn._tm);
            viewBtn._tm = setTimeout(() => { viewBtn.innerHTML = defaultHtml; }, 1500);
          } catch (err) {
            if (reqId !== copyReqSeq) return;
            alert("获取取信view链接失败：" + err.message);
          }
        });
        parent.insertBefore(viewBtn, b.nextSibling);
      }

      if (!parent.querySelector(".ym-fav-btn")) {
        const isMobileActions = Boolean(parent.closest && parent.closest(".mobile-record__actions"));
        const favBtn = document.createElement("button");
        favBtn.type = "button";
        favBtn.className = "ym-fav-btn";
        favBtn.dataset.ymAddr = addr;
        favBtn.title = "收藏为自用邮箱（移入隔离库，防误删、不随外部导出）";
        favBtn.textContent = isMobileActions ? "☆ 收藏自用" : "☆";
        favBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const curAddr = resolveLiveButtonAddr(favBtn);
          if (!curAddr) {
            showToast("无法确认当前行邮箱，请刷新后重试", true);
            return;
          }
          openVaultAddDialog(curAddr);
        });
        const viewAnchor = parent.querySelector(".ym-view-btn");
        if (viewAnchor) parent.insertBefore(favBtn, viewAnchor.nextSibling);
        else parent.insertBefore(favBtn, b.nextSibling);
      }
    });
  }

  function stopModalTimer() {
    if (modalRefreshTimer) {
      clearInterval(modalRefreshTimer);
      modalRefreshTimer = null;
    }
  }

  function startModalTimer() {
    stopModalTimer();
    if (modalAutoRefresh && activeModal && activeAddress) {
      modalRefreshTimer = setInterval(() => {
        // SSE pushes updates while healthy; only poll when SSE is down and visible.
        if (document.hidden || sseHealthy || adminRevoked) return;
        if (activeModal && activeAddress && modalAutoRefresh) {
          loadModalMessages(false, true);
        }
      }, 5000);
    }
  }

  function closeMailModal() {
    stopModalTimer();
    listReqSeq++;
    detailReqSeq++;
    if (listAbort) { try { listAbort.abort(); } catch {} listAbort = null; }
    if (detailAbort) { try { detailAbort.abort(); } catch {} detailAbort = null; }
    if (activeModal) {
      activeModal.remove();
      activeModal = null;
    }
    activeAddress = "";
    activeMessages = [];
    activeTotalCount = 0;
    activeMaxMessageId = 0;
    activeMsgId = null;
  }

  async function openMailModal(addr) {
    closeMailModal();
    activeAddress = addr;
    viewMode = "html";
    modalAutoRefresh = true;

    const backdrop = document.createElement("div");
    backdrop.className = "ym-backdrop";
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) closeMailModal(); });

    backdrop.innerHTML = `
      <div class="ym-modal">
        <div class="ym-head">
          <div class="ym-title">
            <span>✉️ 收件箱</span>
            <span class="ym-addr-pill"></span>
          </div>
          <div class="ym-head-actions">
            <label class="ym-auto-label">
              <input type="checkbox" data-act="auto-refresh" checked />
              <span>自动刷新</span>
            </label>
            <button type="button" class="ym-btn" data-act="refresh" title="刷新" aria-label="刷新">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
              <span class="ym-btn-txt">刷新</span>
            </button>
            <button type="button" class="ym-btn" data-act="mark-all" title="全部已读" aria-label="全部已读">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/><polyline points="20 12 13 19 11 17"/></svg>
              <span class="ym-btn-txt">全部已读</span>
            </button>
            <button type="button" class="ym-btn ym-btn-danger" data-act="clear-all" title="一键清空" aria-label="一键清空">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
              <span class="ym-btn-txt">一键清空</span>
            </button>
            <button type="button" class="ym-btn" data-act="close" title="关闭" aria-label="关闭">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              <span class="ym-btn-txt">关闭</span>
            </button>
          </div>
        </div>
        <div class="ym-body">
          <div class="ym-list"><div class="ym-empty">正在加载邮件…</div></div>
          <div class="ym-pane"><div class="ym-empty">选择左侧一封邮件查看完整网页内容</div></div>
        </div>
      </div>
    `;
    const addrPill = backdrop.querySelector(".ym-addr-pill");
    addrPill.textContent = addr;
    if (vaultSummary.vaultedAddresses.has(String(addr || "").toLowerCase())) {
      const vpill = document.createElement("span");
      vpill.className = "ym-vault-pill";
      vpill.textContent = "⭐ 自用受保护";
      addrPill.parentElement.appendChild(vpill);
    }
    backdrop.querySelector('[data-act="close"]').onclick = closeMailModal;
    backdrop.querySelector('[data-act="refresh"]').onclick = () => loadModalMessages(false, false);
    const autoCb = backdrop.querySelector('[data-act="auto-refresh"]');
    autoCb.onchange = () => {
      modalAutoRefresh = autoCb.checked;
      if (modalAutoRefresh) startModalTimer();
      else stopModalTimer();
    };
    backdrop.querySelector('[data-act="mark-all"]').onclick = async () => {
      await apiJson(`${API_BASE}/mark-all-read?address=${encodeURIComponent(activeAddress)}`, { method: "POST" });
      activeMessages.forEach((m) => (m.unread = false));
      renderMessageList();
      fetchUnreadSummary();
    };
    backdrop.querySelector('[data-act="clear-all"]').onclick = async () => {
      const totalCount = Math.max(activeTotalCount, activeMessages.length);
      if (totalCount === 0) return;
      // Always range-bound the delete; never send an unbounded clear-all request.
      if (!(activeMaxMessageId > 0)) {
        showToast("缺少最大邮件 ID，已取消清空", true);
        return;
      }
      const isVaultedAddr = vaultSummary.vaultedAddresses.has(String(activeAddress || "").toLowerCase());
      const clearConfirm = isVaultedAddr
        ? `确定清空 ${activeAddress} 下的全部 ${totalCount} 封邮件吗？\n该邮箱属于「自用收藏」受保护邮箱：此操作仅清空邮件历史记录，不会删除邮箱本身。此操作不可恢复。`
        : `确定清空 ${activeAddress} 下的全部 ${totalCount} 封邮件吗？此操作不可恢复。`;
      if (!confirm(clearConfirm)) return;
      const targetAddr = activeAddress;
      const targetModal = activeModal;
      const clearSeq = ++listReqSeq;
      try {
        const delUrl = `${API_BASE}/messages?address=${encodeURIComponent(targetAddr)}&max_message_id=${activeMaxMessageId}`;
        await apiJson(delUrl, { method: "DELETE" });
        if (activeModal !== targetModal || activeAddress !== targetAddr || listReqSeq !== clearSeq) return;
        activeMessages = [];
        activeTotalCount = 0;
        activeMaxMessageId = 0;
        activeMsgId = null;
        renderMessageList();
        if (activeModal) {
          activeModal.querySelector(".ym-pane").innerHTML = `<div class="ym-empty">📭 已清空该邮箱全部邮件，正在每 5 秒自动等待新信…</div>`;
        }
        fetchUnreadSummary();
      } catch (e) {
        alert("清空失败：" + e.message);
      }
    };

    document.body.appendChild(backdrop);
    activeModal = backdrop;
    await loadModalMessages(true, false);
    startModalTimer();
  }

  async function loadModalMessages(autoSelectFirst = false, silent = false) {
    if (!activeModal || !activeAddress) return;
    const reqSeq = ++listReqSeq;
    const reqAddr = activeAddress;
    const modalAtStart = activeModal;
    if (listAbort) { try { listAbort.abort(); } catch {} }
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    listAbort = ctrl;
    const listEl = modalAtStart.querySelector(".ym-list");
    try {
      const prevTopId = activeMessages.length > 0 ? activeMessages[0].id : null;
      const hadNone = activeMessages.length === 0;
      const data = await apiJson(
        `${API_BASE}/messages?address=${encodeURIComponent(reqAddr)}`,
        ctrl ? { signal: ctrl.signal } : {}
      );
      if (reqSeq !== listReqSeq || activeAddress !== reqAddr || activeModal !== modalAtStart) return;
      activeMessages = data.messages || [];
      activeTotalCount = data.total_count ?? activeMessages.length;
      activeMaxMessageId = Number(data.max_message_id || 0) ||
        (activeMessages.length > 0 && activeTotalCount <= activeMessages.length
          ? Math.max(...activeMessages.map((m) => m.id))
          : 0);
      renderMessageList();
      if (activeMessages.length === 0) {
        activeMsgId = null;
        if (!silent || hadNone) {
          modalAtStart.querySelector(".ym-pane").innerHTML = `<div class="ym-empty">📭 暂无归档邮件，每 5 秒自动刷新等待新信…</div>`;
        }
      } else if (autoSelectFirst || !activeMessages.some((m) => m.id === activeMsgId)) {
        await selectMessage(activeMessages[0].id);
      } else if (silent && prevTopId !== null && activeMessages[0].id !== prevTopId) {
        // New email arrived while modal was open; keep current open mail or highlight new unread at top
      }
      fetchUnreadSummary();
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (reqSeq !== listReqSeq) return;
      if (!silent && activeModal === modalAtStart) listEl.innerHTML = `<div class="ym-empty">加载失败：${e.message}</div>`;
    } finally {
      if (listAbort === ctrl) listAbort = null;
    }
  }

  function renderMessageList() {
    if (!activeModal) return;
    const listEl = activeModal.querySelector(".ym-list");
    if (activeMessages.length === 0) {
      listEl.innerHTML = `<div class="ym-empty">📭 暂无邮件</div>`;
      return;
    }
    listEl.innerHTML = "";
    activeMessages.forEach((m) => {
      const item = document.createElement("div");
      item.className = "ym-item" + (m.unread ? " unread" : "") + (m.id === activeMsgId ? " active" : "");
      item.innerHTML = `
        <div class="ym-item-top">
          <div class="ym-item-subj"></div>
          <button type="button" class="ym-del-mini" title="删除此邮件">🗑️</button>
        </div>
        <div class="ym-item-meta">
          <span class="ym-item-from"></span>
          <span></span>
        </div>
      `;
      item.querySelector(".ym-item-subj").textContent = m.subject;
      item.querySelector(".ym-item-from").textContent = m.from;
      item.querySelector(".ym-item-meta span:last-child").textContent = (m.received_at || "").slice(5, 16);
      if (m.otp) {
        const otp = document.createElement("span");
        otp.className = "ym-otp-tag";
        otp.textContent = "验证码: " + m.otp;
        item.appendChild(otp);
      }
      item.addEventListener("click", () => selectMessage(m.id));
      item.querySelector(".ym-del-mini").addEventListener("click", (e) => {
        e.stopPropagation();
        deleteMessage(m.id, m.subject);
      });
      listEl.appendChild(item);
    });
  }

  async function selectMessage(msgId) {
    if (!activeModal || !activeAddress) return;
    const reqSeq = ++detailReqSeq;
    const reqAddr = activeAddress;
    const modalAtStart = activeModal;
    if (detailAbort) { try { detailAbort.abort(); } catch {} }
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    detailAbort = ctrl;
    activeMsgId = msgId;
    const found = activeMessages.find((m) => m.id === msgId);
    if (found) found.unread = false;
    renderMessageList();

    const pane = modalAtStart.querySelector(".ym-pane");
    pane.innerHTML = `<div class="ym-empty">正在读取邮件内容…</div>`;
    try {
      const d = await apiJson(
        `${API_BASE}/messages/${msgId}?address=${encodeURIComponent(reqAddr)}`,
        ctrl ? { signal: ctrl.signal } : {}
      );
      if (reqSeq !== detailReqSeq || activeAddress !== reqAddr || activeModal !== modalAtStart) return;
      renderMessageDetail(d);
      fetchUnreadSummary();
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (reqSeq !== detailReqSeq) return;
      pane.innerHTML = `<div class="ym-empty">读取失败：${e.message}</div>`;
    } finally {
      if (detailAbort === ctrl) detailAbort = null;
    }
  }

  function renderMessageDetail(d) {
    if (!activeModal) return;
    const pane = activeModal.querySelector(".ym-pane");
    pane.innerHTML = `
      <div class="ym-detail-head">
        <div class="ym-detail-subj"></div>
        <div class="ym-detail-meta">
          <span><b>发件人：</b><span data-f="from"></span></span>
          <span><b>收件人：</b><span data-f="to"></span></span>
          <span><b>时间：</b><span data-f="time"></span></span>
        </div>
        <div class="ym-detail-bar">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;" data-f="left-bar"></div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <button type="button" class="ym-btn ${viewMode === "html" ? "ym-btn-primary" : ""}" data-mode="html">🌐 网页预览</button>
            <button type="button" class="ym-btn ${viewMode === "text" ? "ym-btn-primary" : ""}" data-mode="text">📝 纯文本</button>
            <button type="button" class="ym-btn ym-btn-danger" data-act="del">🗑️ 删除邮件</button>
          </div>
        </div>
      </div>
      <iframe class="ym-iframe" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"></iframe>
      <pre class="ym-text" style="display:none;"></pre>
    `;
    pane.querySelector(".ym-detail-subj").textContent = d.subject;
    pane.querySelector('[data-f="from"]').textContent = d.from;
    pane.querySelector('[data-f="to"]').textContent = d.to;
    pane.querySelector('[data-f="time"]').textContent = d.received_at;

    const leftBar = pane.querySelector('[data-f="left-bar"]');
    if (d.otp) {
      const banner = document.createElement("span");
      banner.className = "ym-otp-banner";
      const otpSpan = document.createElement("span");
      otpSpan.textContent = "验证码：" + d.otp;
      banner.appendChild(otpSpan);
      const cbtn = document.createElement("button");
      cbtn.type = "button";
      cbtn.className = "ym-btn ym-btn-primary";
      cbtn.style.height = "24px";
      cbtn.textContent = "复制";
      cbtn.onclick = async () => {
        const copied = await copyText(d.otp);
        if (!copied) {
          showToast("剪贴板写入被浏览器拦截，请重试", true);
          return;
        }
        cbtn.textContent = "已复制 ✓";
        setTimeout(() => (cbtn.textContent = "复制"), 1500);
      };
      banner.appendChild(cbtn);
      leftBar.appendChild(banner);
    }

    const iframe = pane.querySelector(".ym-iframe");
    const pre = pane.querySelector(".ym-text");
    iframe.src = d.html_url;
    pre.textContent = d.text || "(无纯文本正文)";

    const applyPaneMode = (mode) => {
      viewMode = mode;
      iframe.style.display = mode === "html" ? "block" : "none";
      pre.style.display = mode === "text" ? "block" : "none";
      pane.querySelectorAll("[data-mode]").forEach((btn) => {
        btn.classList.toggle("ym-btn-primary", btn.dataset.mode === mode);
      });
    };
    pane.querySelectorAll("[data-mode]").forEach((btn) => {
      btn.onclick = () => applyPaneMode(btn.dataset.mode);
    });
    pane.querySelector('[data-act="del"]').onclick = () => deleteMessage(d.id, d.subject);
    applyPaneMode(viewMode);
  }

  async function deleteMessage(msgId, subject) {
    if (!confirm(`确定删除这封邮件吗？\n\n${subject || "(无主题)"}`)) return;
    try {
      await apiJson(`${API_BASE}/messages/${msgId}?address=${encodeURIComponent(activeAddress)}`, { method: "DELETE" });
      activeMessages = activeMessages.filter((m) => m.id !== msgId);
      activeTotalCount = Math.max(0, activeTotalCount - 1);
      if (activeMsgId === msgId) activeMsgId = null;
      renderMessageList();
      if (activeMessages.length > 0 && !activeMsgId) {
        await selectMessage(activeMessages[0].id);
      } else if (activeMessages.length === 0 && activeModal) {
        activeModal.querySelector(".ym-pane").innerHTML = `<div class="ym-empty">📭 暂无归档邮件</div>`;
      }
      fetchUnreadSummary();
    } catch (e) {
      alert("删除失败：" + e.message);
    }
  }

  // Observe DOM changes in SPA so buttons appear immediately on page navigation / scroll / refresh
  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      injectButtons();
      injectAddDomainButton();
      injectVaultEntryButtons();
    });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  // One-click domain onboarding button & modal on Accounts page
  const MX_STATUS_LABELS = {
    primary_ok: "主 MX 已正确指向目标主机",
    shared_priority: "与其他 MX 共享优先级",
    backup_only: "仅作为备用 MX（优先级低于其他 MX）",
    no_mx: "未检测到指向目标主机的 MX",
  };

  function deriveMxStatus(res) {
    if (res && typeof res.mx_status === "string" && MX_STATUS_LABELS[res.mx_status]) {
      return res.mx_status;
    }
    const list = Array.isArray(res && res.records) ? res.records : [];
    if (!list.length) return "no_mx";
    const norm = (s) => String(s || "").replace(/\.$/, "").toLowerCase();
    const expected = norm(res.expected);
    const matched = list.filter((r) => norm(r.exchange) === expected);
    if (!matched.length) return "no_mx";
    const bestPrio = Math.min(...list.map((r) => Number(r.priority)));
    const expBest = matched.some((r) => Number(r.priority) === bestPrio);
    const othersBest = list.some((r) => norm(r.exchange) !== expected && Number(r.priority) === bestPrio);
    if (expBest && othersBest) return "shared_priority";
    if (expBest) return "primary_ok";
    return "backup_only";
  }

  function formatMxStatus(res) {
    const status = deriveMxStatus(res);
    const expected = (res && res.expected) || "mail.example.org";
    const recs = ((res && res.records) || [])
      .map((r) => `${r.priority} ${r.exchange}`)
      .join(", ") || "无 MX 记录";
    if (status === "primary_ok") {
      return { ok: true, color: "#15803d", text: `✅ MX 主优先级正确指向 ${expected}（${recs}）` };
    }
    if (status === "shared_priority") {
      return { ok: true, color: "#b45309", text: `⚠️ ${expected} 与其他 MX 共享优先级，可能分流收信（${recs}）` };
    }
    if (status === "backup_only") {
      return { ok: false, color: "#b45309", text: `⚠️ ${expected} 仅作为备用 MX，优先级低于其他 MX（${recs}），可能漏收验证码` };
    }
    return { ok: false, color: "#dc2626", text: `❌ 未检测到指向 ${expected} 的 MX（当前：${recs}），配好 DNS 前无法收信` };
  }

  function openAddDomainModal() {
    const bd = document.createElement("div");
    bd.className = "ym-backdrop";
    bd.addEventListener("click", (e) => { if (e.target === bd) bd.remove(); });
    bd.innerHTML = `
      <div style="width:min(480px,94vw);background:#fff;border-radius:12px;box-shadow:0 20px 50px rgba(15,23,42,.25);overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
        <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #e5e7eb;background:#f8fafc;">
          <strong style="font-size:15px;color:#111827;">⚡ 一键接入自定义域名</strong>
          <button type="button" class="ym-btn" data-act="close">✕</button>
        </div>
        <div style="padding:18px;display:flex;flex-direction:column;gap:12px;font-size:13px;color:#374151;">
          <div style="font-size:12px;color:#6b7280;line-height:1.5;">
            只需输入域名，系统将自动在 Maddy 注册独立中转箱、在后台创建主号，并即时接入独立 IMAP IDLE（0.3 秒实时收信）。请确保该域名的 MX 记录指向 <code>mail.example.org</code>。
          </div>
          <label style="display:flex;flex-direction:column;gap:6px;">
            <span style="font-weight:600;">域名（必填）</span>
            <input type="text" data-field="domain" placeholder="例如：example.com" style="height:36px;padding:0 10px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;" />
          </label>
          <label style="display:flex;flex-direction:column;gap:6px;">
            <span style="font-weight:600;">主号备注（可选）</span>
            <input type="text" data-field="name" placeholder="留空默认使用域名本身" style="height:36px;padding:0 10px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;" />
          </label>
          <div data-field="status" style="min-height:20px;font-size:12px;line-height:1.5;"></div>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
            <button type="button" class="ym-btn" data-act="check-mx">🔍 检测 MX</button>
            <button type="button" class="ym-btn ym-btn-primary" data-act="submit">🚀 一键接入</button>
          </div>
        </div>
      </div>
    `;
    const domainInput = bd.querySelector('[data-field="domain"]');
    const nameInput = bd.querySelector('[data-field="name"]');
    const statusBox = bd.querySelector('[data-field="status"]');
    const submitBtn = bd.querySelector('[data-act="submit"]');
    const checkBtn = bd.querySelector('[data-act="check-mx"]');
    bd.querySelector('[data-act="close"]').onclick = () => bd.remove();

    checkBtn.onclick = async () => {
      const dom = domainInput.value.trim();
      if (!dom) { statusBox.style.color = "#dc2626"; statusBox.textContent = "请先输入域名"; return; }
      statusBox.style.color = "#4b5563";
      statusBox.textContent = "正在检测 MX 解析…";
      try {
        const res = await apiJson(`${API_BASE}/domains/check-mx?domain=${encodeURIComponent(dom)}`);
        const mx = formatMxStatus(res);
        statusBox.style.color = mx.color;
        statusBox.textContent = mx.text;
      } catch (e) {
        statusBox.style.color = "#dc2626";
        statusBox.textContent = "检测失败：" + e.message;
      }
    };

    submitBtn.onclick = async () => {
      const dom = domainInput.value.trim();
      if (!dom) { statusBox.style.color = "#dc2626"; statusBox.textContent = "请先输入域名"; return; }
      submitBtn.disabled = true;
      statusBox.style.color = "#2563eb";
      statusBox.textContent = "正在配置 Maddy 中转箱并自动接入主号…";
      try {
        const res = await apiJson(`${API_BASE}/domains`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ domain: dom, name: nameInput.value.trim() }),
        });
        const stages = [];
        if (res.maddy_ok !== undefined) stages.push(res.maddy_ok ? "Maddy 配置 ✓" : "Maddy 配置 ✗");
        if (res.account_ok !== undefined) stages.push(res.account_ok ? "主号创建 ✓" : "主号创建 ✗");
        if (res.idle_triggered !== undefined) {
          stages.push(res.idle_triggered ? "IDLE 实时收信已触发 ✓" : "IDLE 将在 60 秒内自动接入");
        }
        const stageFailed = res.ok === false || res.maddy_ok === false || res.account_ok === false;
        let msg = stageFailed
          ? `⚠️ 部分步骤未完成：${res.mailbox || dom}`
          : `✅ 接入成功！中转箱 ${res.mailbox}`;
        if (res.account_id) msg += `（主号 ID ${res.account_id}）`;
        if (stages.length) msg += "；" + stages.join("，");
        if (typeof res.mx_status === "string" && MX_STATUS_LABELS[res.mx_status]) {
          msg += "；MX：" + MX_STATUS_LABELS[res.mx_status];
        } else if (typeof res.mx_ok === "boolean") {
          msg += res.mx_ok ? "；MX 已就绪。" : "；请记得将 MX 记录指向 mail.example.org。";
        }
        statusBox.style.color = stageFailed ? "#b45309" : "#15803d";
        statusBox.textContent = msg;
        if (stageFailed) {
          submitBtn.disabled = false;
        } else {
          setTimeout(() => { bd.remove(); location.reload(); }, 1200);
        }
      } catch (e) {
        submitBtn.disabled = false;
        statusBox.style.color = "#dc2626";
        statusBox.textContent = "接入失败：" + e.message;
      }
    };

    document.body.appendChild(bd);
    domainInput.focus();
  }

  function injectAddDomainButton() {
    const sec = document.querySelector('section[aria-labelledby="accounts-section-title"]');
    if (!sec) return;
    const actions = sec.querySelector(".section-header__actions");
    if (!actions || actions.querySelector(".ym-add-domain-btn")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "el-button el-button--success is-plain ym-add-domain-btn";
    btn.innerHTML = "<span>⚡ 一键接入域名</span>";
    btn.onclick = openAddDomainModal;
    actions.insertBefore(btn, actions.firstChild);
  }

  // Real-time SSE push driven by Maddy IMAP IDLE
  let sseConn = null;
  function connectMailEvents() {
    if (adminRevoked) return;
    if (sseConn || typeof EventSource === "undefined") return;
    if (location.pathname.includes("/login")) return;
    try {
      const es = new EventSource(`${API_BASE}/events`);
      sseConn = es;
      es.onopen = () => { sseHealthy = true; };
      es.addEventListener("new_mail", (ev) => {
        sseHealthy = true;
        fetchUnreadSummary();
        if (!vaultModal) fetchVaultSummary();
        let payload = null;
        try { payload = ev && ev.data ? JSON.parse(ev.data) : null; } catch {}
        const addrs = payload && Array.isArray(payload.addresses)
          ? payload.addresses
          : (payload && payload.address ? [payload.address] : []);
        const relevant = addrs.length === 0
          || addrs.some((a) => String(a).toLowerCase() === String(activeAddress).toLowerCase());
        if (activeModal && activeAddress && relevant) {
          // Silent refresh only: never hijack the message the admin is reading.
          loadModalMessages(false, true);
        }
      });
      es.addEventListener("revoked", () => {
        adminRevoked = true;
        sseHealthy = false;
        stopModalTimer();
        vaultDirty = false;
        closeVaultModal();
        closeMailModal();
        vaultSummary = { total: 0, accountCounts: {}, vaultedAddresses: new Set() };
        unreadSummary = {};
        updateVaultEntryButtons();
        updateAllButtons();
        try { es.close(); } catch {}
        sseConn = null;
        showToast("管理员登录已失效，请刷新页面重新登录", true);
      });
      es.onerror = () => {
        sseHealthy = false;
        try { es.close(); } catch {}
        sseConn = null;
        if (adminRevoked) return;
        setTimeout(connectMailEvents, 5000);
      };
    } catch {
      sseHealthy = false;
    }
  }

  // Initial run + periodic unread refresh every 10s (skipped while SSE is healthy/hidden)
  setTimeout(() => { injectButtons(); injectAddDomainButton(); injectVaultEntryButtons(); fetchUnreadSummary(); fetchVaultSummary(); connectMailEvents(); }, 400);
  setInterval(() => {
    if (adminRevoked) return;
    injectButtons();
    injectVaultEntryButtons();
    if (!sseHealthy && !document.hidden) fetchUnreadSummary();
    connectMailEvents();
  }, 10000);

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (activeModal) closeMailModal();
    else if (vaultModal) closeVaultModal();
  });
})();
