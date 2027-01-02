// Small shared UI helpers: toast, confirm dialog, smooth collapsible groups,
// and money formatting. Kept dependency-light (only icons.js).

import { icon } from "./icons.js?v=20270102f";
import { t } from "./i18n.js?v=20270102f";

// All dates are shown as DD/MM/YYYY (Latin digits, no month names), in both
// languages. Accepts a "YYYY-MM-DD" day id, a Date, or a timestamp.
export function formatDate(v) {
  if (!v) return "—";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) { const [y, m, d] = v.slice(0, 10).split("-"); return `${d}/${m}/${y}`; }
  const dt = v && v.toDate ? v.toDate() : new Date(v);
  if (isNaN(dt)) return "—";
  return `${String(dt.getDate()).padStart(2, "0")}/${String(dt.getMonth() + 1).padStart(2, "0")}/${dt.getFullYear()}`;
}
// Weekday name (localized) followed by the DD/MM/YYYY date.
export function formatDateWithWeekday(id, locale) {
  const [y, m, d] = id.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(locale || "en-US", { weekday: "long", timeZone: "UTC" });
  return `${wd} · ${formatDate(id)}`;
}

export function formatMoney(n) {
  const num = Number(n) || 0;
  return num.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

const TOAST_KIND = {
  success: { icon: "checkCircle", color: "var(--primary)" },
  warning: { icon: "alertTriangle", color: "var(--accent)" },
  danger: { icon: "alertTriangle", color: "var(--danger)" },
  neutral: { icon: "info", color: "var(--ink-soft)" }
};

// showToast(message, kind?, ms?) — kind is "success" (default), "warning",
// "danger" or "neutral". Replaces the old plain-text bottom toast with a
// small icon + message card, styled consistently across every page.
export function showToast(message, kind = "success", ms = 2600) {
  let el = document.getElementById("qf-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "qf-toast";
    el.className = "toast";
    el.innerHTML = '<span class="toast-icon"></span><span class="toast-msg"></span>';
    document.body.appendChild(el);
  }
  const k = TOAST_KIND[kind] || TOAST_KIND.success;
  el.querySelector(".toast-icon").innerHTML = icon(k.icon, { size: 17, strokeWidth: 2.2, className: "" });
  el.querySelector(".toast-icon").style.color = k.color;
  el.querySelector(".toast-msg").textContent = message;
  // Restart the entrance animation even if a toast is already showing.
  el.classList.remove("show");
  void el.offsetWidth;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), ms);
}

// confirmDialog(message, opts?) — Promise<boolean> replacement for the
// browser's native confirm(), styled like the rest of the app instead of
// looking like an OS dialog. opts: { title, okLabel, cancelLabel, danger }
export function confirmDialog(message, opts = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    const okClass = opts.danger ? "btn btn-danger" : "btn btn-primary";
    overlay.innerHTML = `
      <div class="modal" role="alertdialog" aria-modal="true">
        ${opts.title ? `<h3>${opts.title}</h3>` : ""}
        <p class="modal-sub" style="margin-bottom:0;">${message}</p>
        <div class="modal-actions">
          <button type="button" class="btn btn-outline" data-act="cancel">${opts.cancelLabel || "Cancel"}</button>
          <button type="button" class="${okClass}" data-act="ok">${opts.okLabel || "Confirm"}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const finish = (val) => { overlay.remove(); resolve(val); };
    overlay.querySelector('[data-act="cancel"]').addEventListener("click", () => finish(false));
    overlay.querySelector('[data-act="ok"]').addEventListener("click", () => finish(true));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(false); });
    const onKey = (e) => {
      if (e.key === "Escape") { finish(false); document.removeEventListener("keydown", onKey); }
    };
    document.addEventListener("keydown", onKey);
  });
}

// saveOnce(btn, fn, onError?) — runs a save exactly once, however often it is tapped.
// EVERY button that writes to the database goes through this. While fn runs:
//  - no other save can start on the page (also covers buttons redrawn meanwhile)
//  - the button is disabled and shows a spinner, and its pop-up can't be edited or closed
// Resolves true when fn finished, false when it failed, returned false, or was ignored
// because a save was already running. Validate and ask for confirmation BEFORE calling it.
const SLOW_SAVE_MS = 8000;
let saveRunning = false;
export async function saveOnce(btn, fn, onError) {
  if (saveRunning) { showToast(t("common_saving_wait"), "neutral"); return false; }
  saveRunning = true;
  const modal = btn && btn.closest(".modal-overlay .modal");
  if (btn) { btn.disabled = true; btn.classList.add("is-saving"); btn.setAttribute("aria-busy", "true"); }
  if (modal) { modal.inert = true; modal.parentElement.dataset.saving = "1"; }
  const slow = setTimeout(() => showToast(t("common_saving_slow"), "warning", 8000), SLOW_SAVE_MS);
  try {
    return (await fn()) !== false;
  } catch (err) {
    if (onError) await onError(err);
    else { console.error(err); showToast(t("common_error"), "danger"); }
    return false;
  } finally {
    clearTimeout(slow);
    saveRunning = false;
    if (btn) { btn.disabled = false; btn.classList.remove("is-saving"); btn.removeAttribute("aria-busy"); }
    if (modal) { modal.inert = false; delete modal.parentElement.dataset.saving; }
  }
}

// alertDialog(message, opts?) — Promise<void> replacement for the browser's
// native alert(), for longer messages (e.g. error details) that don't fit a
// toast. opts: { title, okLabel }
export function alertDialog(message, opts = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal" role="alertdialog" aria-modal="true">
        ${opts.title ? `<h3>${opts.title}</h3>` : ""}
        <p class="modal-sub" style="margin-bottom:0; white-space:pre-line;">${message}</p>
        <div class="modal-actions">
          <button type="button" class="btn btn-primary" data-act="ok">${opts.okLabel || "OK"}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const finish = () => { overlay.remove(); resolve(); };
    overlay.querySelector('[data-act="ok"]').addEventListener("click", finish);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(); });
  });
}

// wireSmoothDetails(root) — finds every <details class="group-details"> under
// root and makes its open/close animate (grid/height-based) instead of the
// native instant snap. Safe to call again after a re-render: already-wired
// elements are skipped via a data attribute guard.
export function wireSmoothDetails(root = document) {
  root.querySelectorAll("details.group-details").forEach((details) => {
    if (details.dataset.smoothWired) return;
    details.dataset.smoothWired = "1";
    const summary = details.querySelector(":scope > summary");
    const body = details.querySelector(":scope > .group-body");
    if (!summary || !body) return;
    summary.addEventListener("click", (e) => {
      e.preventDefault();
      if (details.open) {
        // Closing: fix current height, then animate to 0.
        const h = body.getBoundingClientRect().height;
        body.style.height = h + "px";
        void body.offsetHeight;
        body.style.height = "0px";
        body.addEventListener("transitionend", function onEnd() {
          body.removeEventListener("transitionend", onEnd);
          details.open = false;
          body.style.height = "";
        }, { once: true });
      } else {
        details.open = true;
        const h = body.getBoundingClientRect().height;
        body.style.height = "0px";
        void body.offsetHeight;
        body.style.height = h + "px";
        body.addEventListener("transitionend", function onEnd() {
          body.removeEventListener("transitionend", onEnd);
          body.style.height = "";
        }, { once: true });
      }
    });
  });
}

export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}


// ---------- app shell: offline cache + keep-awake ----------

// Registers the service worker (fast start, opens offline). Skipped on 127.0.0.1 unless ?sw=1, to keep local testing predictable.
if ("serviceWorker" in navigator && (location.hostname !== "127.0.0.1" || /[?&]sw=1/.test(location.search))) {
  window.addEventListener("load", () => {
    try { navigator.serviceWorker.register(new URL("../sw.js", import.meta.url)).catch(() => {}); } catch (_) { /* optional */ }
  });
}

// Stops the iPad from dimming/locking while a screen that must stay live is open (iPadOS 16.4+).
export function keepAwake() {
  if (!("wakeLock" in navigator)) return;
  let lock = null;
  const grab = async () => { try { lock = await navigator.wakeLock.request("screen"); } catch (_) { /* needs a visible, secure page */ } };
  grab();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") grab(); });
  document.addEventListener("pointerdown", () => { if (!lock || lock.released) grab(); }, { passive: true });
}

// ---------- how an order is served, and what each item is packed in ----------
// Anything unknown (or missing on old orders) counts as pick-up.
export const FULFILLMENTS = ["pickup", "delivery", "dinein"];
export function fulfillmentOf(o) { return FULFILLMENTS.includes(o && o.fulfillment) ? o.fulfillment : "pickup"; }
export function fulfillmentLabel(o) { return t("fulfillment_" + fulfillmentOf(o)); }
export function fulfillmentIcon(o) { return { delivery: "truck", dinein: "utensils", pickup: "bag" }[fulfillmentOf(o)]; }

// "2× Mansaf [Pottery], 1× Salad" as safe HTML. Orders saved before packaging
// moved to the items have one method for the whole order (order.packagingMethodName).
export function orderItemsHtml(o) {
  return ((o && o.items) || []).map((l) => `${l.qty}× ${escapeHtml(l.itemName)}${l.packagingName ? ` <span class="line-pack">${icon("box", { size: 11 })}${escapeHtml(l.packagingName)}</span>` : ""}`).join(", ") || "—";
}
