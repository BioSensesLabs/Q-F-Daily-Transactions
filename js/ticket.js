// Pure ticket layout (no DOM, no Firebase): used by the browser (print.js) and by the print box program.
// Produces the HTML of an 80mm / 58mm receipt, kitchen ticket or day report.

export function fmtDate(v) {
  if (!v) return "—";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) { const [y, m, d] = v.slice(0, 10).split("-"); return `${d}/${m}/${y}`; }
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Amman", day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(v));
  return p; // DD/MM/YYYY
}

export const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function stamp(ms) {
  const d = ms && typeof ms === "number" ? new Date(ms) : new Date();
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Amman", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  return `${fmtDate(d)} ${time}`;
}

export function pageCss(w, pad) {
  return `
@page { size: ${w}mm auto; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; }
body { width: ${w}mm; padding: ${pad || "3mm"} ${pad || "3mm"} 8mm; font: 12px/1.4 Tahoma, "Segoe UI", Arial, sans-serif; color: #000; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.ticket { page-break-after: always; }
.ticket:last-child { page-break-after: auto; }
.c { text-align: center; } .b { font-weight: 700; }
.row { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
.row > span:first-child { min-width: 0; }
.row > .amt { white-space: nowrap; direction: ltr; font-variant-numeric: tabular-nums; }
.lab-ar { direction: rtl; }
hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
hr.solid { border-top: 1px solid #000; }
.logo { display: block; margin: 0 auto 3px; width: 26mm; height: auto; filter: grayscale(1) contrast(1.8); }
.name { font-size: 17px; font-weight: 800; }
.sub { font-size: 11px; }
.no { font-size: 30px; font-weight: 800; line-height: 1.1; }
.item { margin: 3px 0; }
.item .nm { font-weight: 700; }
.note { font-size: 11px; padding-inline-start: 6px; }
.total { font-size: 17px; font-weight: 800; }
.tag { display: inline-block; border: 1.5px solid #000; padding: 0 6px; border-radius: 3px; font-weight: 800; }
.tag.inv { background: #000; color: #fff; }
.k-item { font-size: 17px; font-weight: 800; margin: 5px 0 1px; }
.k-note { font-size: 14px; font-weight: 700; background: #000; color: #fff; padding: 1px 5px; display: inline-block; margin: 2px 0; }
.big-time { font-size: 22px; font-weight: 800; }
.foot { font-size: 11px; margin-top: 4px; }
`;
}

export function doc(w, body, pad) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Print</title><style>${pageCss(w, pad)}</style></head><body>${body}</body></html>`;
}

export const repeat = (n, html) => Array.from({ length: Math.max(1, Math.min(5, Number(n) || 1)) }, () => html).join("");
const bi = (en, ar) => `<span class="bi">${en} · <bdi dir="rtl">${ar}</bdi></span>`;

const money = (n) => (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });

function fulfil(o) {
  return o.fulfillment === "delivery" ? ["Delivery", "توصيل"] : ["Pick-up", "استلام"];
}

export function receiptBody(o, c) {
  const r = c.receipt, cur = c.cur;
  const sub = Number(o.subtotal) || (o.items || []).reduce((x, l) => x + (Number(l.amount) || 0), 0);
  const disc = Number(o.discountAmount) || 0;
  const refunded = Object.values(o.refunds || {}).reduce((x, y) => x + (Number(y.amount) || 0), 0);
  const [fe, fa] = fulfil(o);
  const logo = r.showLogo !== false ? `<img class="logo" src="${c.logo || ""}" alt="">` : "";
  const items = (o.items || []).map((l) => `
    <div class="item">
      <div class="row"><span class="nm" dir="auto">${esc(l.qty)} × ${esc(l.itemName)}</span><span class="amt">${money(l.amount)}</span></div>
      ${l.qty > 1 ? `<div class="note">@ ${money(l.unitPrice)}</div>` : ""}
      ${l.note ? `<div class="note" dir="auto">** ${esc(l.note)}</div>` : ""}
    </div>`).join("");
  return `<div class="ticket">
    <div class="c">${logo}
      <div class="name">${esc(r.nameEn || "")}</div>
      <div class="name" dir="rtl">${esc(r.nameAr || "")}</div>
      ${r.address ? `<div class="sub" dir="auto">${esc(r.address)}</div>` : ""}
      ${r.phone ? `<div class="sub">${esc(r.phone)}</div>` : ""}
      ${r.taxNo ? `<div class="sub">Tax no. ${esc(r.taxNo)}</div>` : ""}
    </div>
    <hr>
    <div class="c"><div class="sub">Order · طلب</div><div class="no">#${esc(o.orderNo || "—")}</div></div>
    <div class="row sub"><span>${stamp(o.createdAt)}</span><span class="tag">${fe} · ${fa}</span></div>
    ${r.showCashier !== false && o.createdByName ? `<div class="sub" dir="auto">Cashier · الكاشير: ${esc(o.createdByName)}</div>` : ""}
    ${r.showCustomer !== false && (o.customerName || o.customerPhone) ? `<div class="sub" dir="auto">${esc(o.customerName || "")} ${esc(o.customerPhone || "")}</div>` : ""}
    ${o.fulfillment === "delivery" && o.deliveryAddress ? `<div class="sub" dir="auto">${esc(o.deliveryAddress)}</div>` : ""}
    <hr class="solid">
    ${items}
    <hr>
    <div class="row"><span class="lab-row">${bi("Subtotal", "المجموع")}</span><span class="amt">${money(sub)}</span></div>
    ${disc > 0 ? `<div class="row"><span>${bi("Discount", "خصم")}</span><span class="amt">-${money(disc)}</span></div>` : ""}
    ${refunded > 0 ? `<div class="row"><span>${bi("Refunded", "مسترجع")}</span><span class="amt">-${money(refunded)}</span></div>` : ""}
    <div class="row total"><span>${bi("Total", "الإجمالي")}</span><span class="amt">${cur} ${money(Number(o.amount) - refunded)}</span></div>
    <hr>
    <div class="row"><span>${bi("Payment", "الدفع")}</span><span dir="auto">${esc(o.paymentMethodName || "")}</span></div>
    <div class="c b" style="margin-top:4px">${o.paid === false ? "NOT PAID · غير مدفوع" : "PAID · مدفوع"}</div>
    ${o.description ? `<div class="sub" dir="auto" style="margin-top:4px; white-space:pre-line">** ${esc(o.description)}</div>` : ""}
    <hr>
    <div class="c foot" dir="auto">${esc(r.footer || "")}</div>
  </div>`;
}

export function kitchenBody(o, c) {
  const [fe, fa] = fulfil(o);
  const time = o.deliveryTime ? `<div class="big-time">${esc(o.deliveryTime)}</div>` : `<div class="big-time">ASAP · فوراً</div>`;
  const items = (o.items || []).map((l) => `
    <div class="k-item" dir="auto">${esc(l.qty)} × ${esc(l.itemName)}</div>
    ${l.note ? `<div class="k-note" dir="auto">${esc(l.note)}</div>` : ""}`).join("");
  return `<div class="ticket">
    <div class="c"><div class="sub b">KITCHEN · المطبخ</div><div class="no">#${esc(o.orderNo || "—")}</div>${time}
      <div style="margin-top:3px"><span class="tag inv">${fe} · ${fa}</span>${o.packagingMethodName ? ` <span class="tag">${esc(o.packagingMethodName)}</span>` : ""}</div>
    </div>
    <hr class="solid">
    ${o.customerName ? `<div class="b" dir="auto">${esc(o.customerName)}</div>` : ""}
    ${items}
    ${o.description ? `<hr><div class="sub b">WHOLE ORDER · لكل الطلب</div><div class="k-note" dir="auto" style="white-space:pre-line">${esc(o.description)}</div>` : ""}
    <hr>
    <div class="row sub"><span>${stamp(o.createdAt)}</span>${o.createdByName ? `<span dir="auto">${esc(o.createdByName)}</span>` : ""}</div>
  </div>`;
}


export function reportBody(day, dayId, c, extra = {}) {
  const t = day.totals || {};
  const opening = Number(day.openingFloat) || 0;
  const expected = opening + (t.salesCash || 0) - (t.expensesTillCash || 0);
  const line = (en, ar, v, bold) => `<div class="row${bold ? " b" : ""}"><span>${bi(en, ar)}</span><span class="amt">${money(v)}</span></div>`;
  return `<div class="ticket">
    <div class="c"><div class="name">${esc(c.receipt.nameEn || "")}</div><div class="name" dir="rtl">${esc(c.receipt.nameAr || "")}</div>
      <div class="b" style="margin-top:4px">Daily report · تقرير اليوم</div><div class="sub">${fmtDate(dayId)}</div></div>
    <hr class="solid">
    ${line("Total sales", "إجمالي المبيعات", t.salesTotal || 0, true)}
    ${line("Cash", "نقداً", t.salesCash || 0)}
    ${line("Cliq", "كليك", t.salesCliq || 0)}
    ${(t.salesOtherMethods || 0) ? line("Other methods", "طرق أخرى", t.salesOtherMethods) : ""}
    ${(t.salesUnpaid || 0) ? line("Unpaid", "غير مدفوع", t.salesUnpaid) : ""}
    ${(t.discountsTotal || 0) ? line("Discounts given", "الخصومات", t.discountsTotal) : ""}
    ${(t.refundsTotal || 0) ? line("Refunds", "المسترجعات", t.refundsTotal) : ""}
    <hr>
    ${line("Total expenses", "إجمالي المصاريف", t.expensesTotal || 0, true)}
    ${line("Paid from till", "من الصندوق", t.expensesTillCash || 0)}
    ${line("Paid outside", "من خارج الصندوق", t.expensesOutside || 0)}
    <hr>
    ${line("Net (sales - expenses)", "الصافي", (t.salesTotal || 0) - (t.expensesTotal || 0), true)}
    <hr class="solid">
    ${line("Opening float", "رصيد الافتتاح", opening)}
    ${line("Expected cash", "النقد المتوقع", expected, true)}
    ${extra.counted != null ? line("Counted cash", "النقد المعدود", extra.counted) + line("Difference", "الفرق", extra.counted - expected, true) : ""}
    <hr>
    <div class="c foot">${c.cur} · ${stamp()}</div>
  </div>`;
}

export const DEMO_ORDER = {
  orderNo: 7, createdAt: Date.now(), createdByName: "Test", fulfillment: "delivery", deliveryAddress: "Amman, Abdoun", customerName: "Sami", customerPhone: "0790000000",
  items: [{ itemName: "Fakhara · Large", qty: 2, unitPrice: 5.5, amount: 11, note: "no onions" }, { itemName: "حمص", qty: 1, unitPrice: 2.5, amount: 2.5 }],
  subtotal: 13.5, discountAmount: 1.35, amount: 12.15, paymentMethodName: "Cash", paid: true, deliveryTime: "14:30", description: "extra bread"
};
