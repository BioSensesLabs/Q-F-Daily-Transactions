// Receipt / kitchen-ticket / end-of-day printing for 58mm or 80mm thermal printers.
// Prints through the device's own print system (AirPrint on iPad, installed printers on Windows/Mac).
// Per-device options live in localStorage; the receipt header/footer is shared in config/receipt.

import { getGeneralConfig, getReceiptConfig } from "./db.js?v=20270102f";
import { esc, doc, receiptBody, kitchenBody, reportBody, supplyBody, supplyA4, repeat, DEMO_ORDER } from "./ticket.js?v=20270102f";

const KEY = "qf_print_settings";
const DEFAULTS = { width: 80, autoReceipt: false, autoKitchen: false, kitchenScreenAuto: false, copiesReceipt: 1, copiesKitchen: 1 };

export function getPrintSettings() {
  try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY)) || {}) }; } catch (_) { return { ...DEFAULTS }; }
}
export function savePrintSettings(patch) {
  const next = { ...getPrintSettings(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch (_) { /* private mode */ }
  return next;
}

let queue = Promise.resolve();
function printHtml(html) {
  queue = queue.then(() => new Promise((resolve) => {
    const f = document.createElement("iframe");
    f.setAttribute("aria-hidden", "true");
    f.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
    document.body.appendChild(f);
    const d = f.contentDocument;
    d.open(); d.write(html); d.close();
    const finish = () => { setTimeout(() => { try { f.remove(); } catch (_) { /* gone */ } resolve(); }, 1500); };
    const imgs = [...d.images];
    Promise.all(imgs.map((i) => (i.complete ? 1 : new Promise((r) => { i.onload = i.onerror = r; })))).then(() => {
      setTimeout(() => {
        try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) { console.warn("print failed", e); }
        finish();
      }, 200);
    });
  }));
  return queue;
}

async function ctx() {
  const [general, receipt] = await Promise.all([getGeneralConfig().catch(() => ({})), getReceiptConfig().catch(() => ({}))]);
  return { cur: general.currencySymbol || "JD", receipt, settings: getPrintSettings(), logo: new URL("assets/logo.jpg", location.href).href };
}

export async function printReceipt(order) {
  const c = await ctx(), s = c.settings;
  return printHtml(doc(s.width, repeat(s.copiesReceipt, receiptBody(order, c))));
}
export async function printKitchenTicket(order) {
  const c = await ctx(), s = c.settings;
  return printHtml(doc(s.width, repeat(s.copiesKitchen, kitchenBody(order, c))));
}

// What auto-print does right after an order is saved on this device.
export async function autoPrintOrder(order) {
  const s = getPrintSettings();
  if (!order) return;
  if (s.autoReceipt) await printReceipt(order);
  if (s.autoKitchen) await printKitchenTicket(order);
}

export async function printDayReport(day, dayId, extra = {}) {
  const c = await ctx(), s = c.settings;
  return printHtml(doc(s.width, reportBody(day, dayId, c, extra)));
}

// paper: "a4" or "roll" (the receipt printer)
export async function printSupplyOrder(order, paper) {
  const c = await ctx();
  return printHtml(paper === "a4" ? supplyA4(order, c) : doc(c.settings.width, supplyBody(order, c)));
}

// A short test ticket so the cashier can check paper width, Arabic and the connection.
export async function printTest() {
  const c = await ctx(), s = c.settings;
  const demo = { ...DEMO_ORDER, createdAt: Date.now() };
  return printHtml(doc(s.width, receiptBody(demo, c) + kitchenBody(demo, c)));
}
