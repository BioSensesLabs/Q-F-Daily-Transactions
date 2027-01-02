// Realtime Database data layer. Everything the UI needs lives behind these
// functions so pages don't touch Database calls directly.
//
// Tree shape:
//   config/general                 { nameEn, nameAr, currencySymbol, timezone, dayStartHour }
//   items/{itemId}                 { nameEn, nameAr, price, active }
//   categories/{catId}             { nameEn, nameAr, active } — shared by expenses AND inventory
//   subCategories/{subId}          { categoryId, nameEn, nameAr, active } — shared by expenses AND inventory
//   suppliers/{supplierId}         { nameEn, nameAr, phone, categoryIds: [...], active } — shared by expenses AND inventory
//   paymentMethods/{methodId}      { nameEn, nameAr, active, affectsDrawer }
//   users/{uid}                    { name, email, role: 'admin'|'cashier'|'kitchen', active, createdAt }
//   days/{YYYY-MM-DD}              { status, openedAt, openedBy, openingFloat,
//                                    closedAt, closedBy, countedCash, expectedCash, variance,
//                                    totals: { salesCash, salesCliq, salesOtherMethods, salesTotal, salesUnpaid,
//                                              expensesTillCash, expensesOutside, expensesTotal, expensesUnpaid,
//                                              byCategory: {catId: amount}, bySubCategory: {subId: amount},
//                                              bySupplier: {supId: amount}, byItem: {itemId: {name, amount}},
//                                              byPaymentMethod: {pmId: {name, amount}} } }
//   dayOrders/{YYYY-MM-DD}/{orderId}    { items: [{itemId,itemName,qty,unitPrice,amount,size?,note?,packagingId?,packagingName?}], amount,
//                                         customerName, description, fulfillment: 'delivery'|'pickup'|'dinein',
//                                         packagingMethodId/Name (only on orders saved before packaging moved to the items),
//                                         paymentMethodId, paymentMethodName, paid, createdBy, createdAt }
//   dayExpenses/{YYYY-MM-DD}/{expId}    { categoryId, categoryName, subCategoryId, subCategoryName,
//                                         supplierId, supplierName, quantity, description, amount,
//                                         paymentMethodId, paymentMethodName, paid, invoiced, createdBy, createdAt }
//
//   customers/{key}                { name, phone, address, mapLink, notes, lastOrderDay }  key = "p"+local phone digits (or "n"+name when no phone)
//   customerOrders/{key}/{dayId}_{orderId}   compact copy of each order a customer placed (for the expandable history)
//   futureOrders/{targetDayId}/{id}          booked orders for a later day; NOT counted in totals until the cashier keeps them
//   debits/{id}                    { direction:'owe'|'owed', categoryId/Name, subCategoryId/Name, party, partyPhone, quantity,
//                                    amount, date, dueDate, paidAmount, description, payments:{pid:{amount,date,note}} }
//
// Orders/expenses are kept OUT of days/{id} (separate top-level trees) so
// that pulling a range of days for reports never has to download every line
// item — only the small per-day totals object.
//
//   recipes/{menuItemId}/{base|small|medium|large}/{inventoryItemId}: qty   ingredients per ONE sold unit
//   orderLog/{dayId}/{id}          audit trail: { type:'void'|'refund'|'discount'|'delete', orderId, summary, amount, reason, byName, at }
//   Orders also carry: discount {type,value,reason}, discountAmount, subtotal, status ('active'|'voided'),
//                      refunds {id:{amount,reason,byName,at}}, per-line note/cost, stockUsed {invId:qty}, cost,
//                      kitchenStatus ('pending'|'in_progress'|'completed'|'delivered'), kitchenStatusAt, kitchenStatusByName.
//                      kitchenStatus is only about preparation; `status` above is what decides whether the order counts as a sale.
//   inventoryItems/{id}            { unitCost (optional), categoryId, subCategoryId, nameEn, nameAr, unit, minQty,
//                                    availableQty, supplierIds: [...] (into suppliers/ above), active }
//   inventoryCountLog/{id}         append-only audit trail of every stock change (see applyStockChanges)
//   supplyOrders/{id}              orders to suppliers; supplyOrderSeq holds the last number used

import {
  db, ref, get, set, update, remove, push,
  query, orderByChild, orderByKey, startAt, endAt,
  serverTimestamp, runTransaction
} from "./firebase.js?v=20270102f";

// ---------- dates ----------

export function todayId(date = new Date()) {
  // Restaurant operates in Asia/Amman; format using that timezone so the
  // "business day" lines up with the till, not the viewer's own clock.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Amman", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  return `${map.year}-${map.month}-${map.day}`;
}

export function idToDate(id) {
  const [y, m, d] = id.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function startOfWeekId(id) {
  const date = idToDate(id);
  const day = date.getUTCDay(); // 0 = Sunday
  date.setUTCDate(date.getUTCDate() - day);
  return todayId(date);
}

export function startOfMonthId(id) {
  const [y, m] = id.split("-");
  return `${y}-${m}-01`;
}

export function startOfYearId(id) {
  const [y] = id.split("-");
  return `${y}-01-01`;
}

export function endOfMonthId(id) {
  const [y, m] = id.split("-").map(Number);
  // Date.UTC's month arg is 0-indexed, so passing the 1-indexed target month
  // number here means "day 0 of the month after" — i.e. the last day of
  // the target month itself.
  return todayId(new Date(Date.UTC(y, m, 0)));
}

export function shiftDays(id, n) {
  const date = idToDate(id);
  date.setUTCDate(date.getUTCDate() + n);
  return todayId(date);
}

export function daySpan(startId, endId) {
  return Math.round((idToDate(endId) - idToDate(startId)) / 86400000) + 1;
}

// ---------- helpers ----------

// Realtime Database keys can't contain . # $ [ ] /  — sanitize anything
// used as a map key that didn't come from push() (e.g. a name fallback).
function safeKey(s) {
  return String(s).replace(/[.#$\[\]/]/g, "_");
}

function snapToArray(snap) {
  const rows = [];
  snap.forEach((child) => {
    rows.push({ id: child.key, ...child.val() });
  });
  return rows;
}

// ---------- config: general ----------

export async function getGeneralConfig() {
  const snap = await get(ref(db, "config/general"));
  return snap.exists() ? snap.val() : {
    nameEn: "Qidra wu Fakhara", nameAr: "قدرة و فخارة",
    currencySymbol: "JD", timezone: "Asia/Amman", dayStartHour: 8
  };
}

export async function saveGeneralConfig(data) {
  await update(ref(db, "config/general"), data);
}

// ---------- config: receipt (what is printed on customer receipts) ----------

export const DEFAULT_RECEIPT = {
  nameEn: "Qidra wu Fakhara", nameAr: "قدرة و فخارة", address: "", phone: "", taxNo: "",
  footer: "Thank you for your visit · شكراً لزيارتكم", showLogo: true, showCashier: true, showCustomer: true
};

export async function getReceiptConfig() {
  const snap = await get(ref(db, "config/receipt"));
  return { ...DEFAULT_RECEIPT, ...(snap.exists() ? snap.val() : {}) };
}

export async function saveReceiptConfig(data) {
  await update(ref(db, "config/receipt"), data);
}

// ---------- config: items / categories / sub-categories / suppliers / payment methods ----------

function collectionHelpers(name) {
  return {
    async list(includeInactive = true) {
      const snap = await get(ref(db, name));
      const rows = snapToArray(snap);
      return includeInactive ? rows : rows.filter((r) => r.active !== false);
    },
    async add(data) {
      const newRef = push(ref(db, name));
      await set(newRef, { active: true, ...data, createdAt: serverTimestamp() });
      return newRef.key;
    },
    async update(id, data) {
      await update(ref(db, `${name}/${id}`), data);
    },
    async remove(id) {
      await remove(ref(db, `${name}/${id}`));
    }
  };
}

// One shared category / sub-category tree, used by BOTH expense tracking and
// inventory — a sack of rice is "Pantry & dry goods" whether you're logging
// what you spent on it or how much is left on the shelf, so there is no
// reason to keep two parallel lists in sync by hand.
export const Categories = collectionHelpers("categories");
export const SubCategories = collectionHelpers("subCategories"); // { categoryId, nameEn, nameAr, active }
export const Suppliers = collectionHelpers("suppliers"); // used for BOTH expense billing and inventory sourcing
export const PaymentMethods = collectionHelpers("paymentMethods");
export const PackagingMethods = collectionHelpers("packagingMethods");
// Menu categories / sub-categories — a separate tree from the shared
// Categories/SubCategories above, since the menu (Breakfast, Hot drinks, Clay
// pot dishes...) has nothing to do with supply categories (Cleaning
// supplies, Pantry & dry goods...). There is no separate "sale items"
// collection: each sub-category here IS the sellable thing, with its own
// price. The order screen picks a menu category, then a priced sub-category.
export const ItemCategories = collectionHelpers("itemCategories");
export const ItemSubCategories = collectionHelpers("itemSubCategories"); // { categoryId, nameEn, nameAr, price, active }

// ---------- admin: reset data ----------

// Counts what a reset would remove (days, or one day's orders/expenses).
export async function resetPreview(dayId) {
  if (dayId) {
    const [o, e] = await Promise.all([get(ref(db, `dayOrders/${dayId}`)), get(ref(db, `dayExpenses/${dayId}`))]);
    let orders = 0, expenses = 0;
    o.forEach(() => { orders++; }); e.forEach(() => { expenses++; });
    const day = await get(ref(db, `days/${dayId}`));
    return { days: day.exists() ? 1 : 0, orders, expenses };
  }
  const days = await get(ref(db, "days"));
  let n = 0, first = null, last = null;
  days.forEach((c) => { n++; if (!first || c.key < first) first = c.key; if (!last || c.key > last) last = c.key; });
  return { days: n, first, last };
}

// Admin only (see database.rules.json). Stock levels are NOT touched.
//   all-days:  days (opening/closing), orders, expenses, customers' order history  (+ optional extras)
//   one day:   that day's opening/closing, orders, expenses, activity log, customers' history entries
export async function resetData({ dayId = null, activityLog = true, booked = false, customers = false, debits = false } = {}) {
  if (dayId) {
    const nulls = {
      [`days/${dayId}`]: null, [`dayOrders/${dayId}`]: null, [`dayExpenses/${dayId}`]: null, [`orderLog/${dayId}`]: null,
      ...(booked ? { [`futureOrders/${dayId}`]: null } : {})
    };
    const co = await get(ref(db, "customerOrders"));
    co.forEach((cust) => { cust.forEach((row) => { if (row.key.startsWith(dayId + "_")) nulls[`customerOrders/${cust.key}/${row.key}`] = null; }); });
    await update(ref(db), nulls);
    return;
  }
  const nodes = ["days", "dayOrders", "dayExpenses", "customerOrders"];
  if (activityLog) nodes.push("orderLog");
  if (booked) nodes.push("futureOrders");
  if (customers) nodes.push("customers");
  if (debits) nodes.push("debits");
  for (const n of nodes) await remove(ref(db, n));
}

// ---------- users ----------

export async function listUsers() {
  const snap = await get(ref(db, "users"));
  return snapToArray(snap);
}

export async function getUser(uid) {
  const snap = await get(ref(db, `users/${uid}`));
  return snap.exists() ? { id: uid, ...snap.val() } : null;
}

export async function createUserDoc(uid, data) {
  await set(ref(db, `users/${uid}`), { active: true, createdAt: serverTimestamp(), ...data });
}

export async function updateUserDoc(uid, data) {
  await update(ref(db, `users/${uid}`), data);
}

// Username -> sign-in address. Readable without signing in (one name at a time), written by admins only.
export async function getUsernameEntry(username) {
  const snap = await get(ref(db, `usernames/${username}`));
  return snap.exists() ? snap.val() : null;
}
export async function setUsernameEntry(username, entry) {
  await set(ref(db, `usernames/${username}`), entry);
}

// ---------- days ----------

const emptyTotals = () => ({
  salesCash: 0, salesCliq: 0, salesOtherMethods: 0, salesTotal: 0, salesUnpaid: 0,
  expensesTillCash: 0, expensesOutside: 0, expensesTotal: 0, expensesUnpaid: 0,
  byCategory: {}, bySubCategory: {}, bySupplier: {}, byItem: {}, byPaymentMethod: {}
});

// Transactions (unlike plain writes) are rejected when the connection drops halfway, even
// if the server had already applied them. Callers must make `fn` safe to apply again.
async function transactUntilDone(path, fn) {
  for (let wait = 500; ; wait = Math.min(wait * 2, 15000)) {
    try { return await runTransaction(ref(db, path), fn); }
    catch (err) {
      if (/permission/i.test(`${err && err.code} ${err && err.message}`)) throw err;
      console.warn("retrying:", path, err);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// Adds a change to the day's totals exactly once. The record itself is already stored when
// this runs, so a failure must not reach the screen as "try again": that made people save
// the same order twice. totals/applied remembers the latest changes, so a retry can't count twice.
const APPLIED_KEPT = 50;
async function applyTotals(dayId, change, key = push(ref(db, `days/${dayId}/totals/applied`)).key) {
  try {
    await transactUntilDone(`days/${dayId}/totals`, (totals) => {
      totals = totals || emptyTotals();
      const applied = totals.applied || {};
      if (applied[key]) return totals;
      change(totals);
      totals.applied = Object.fromEntries([...Object.entries(applied).sort((a, b) => a[1] - b[1]).slice(1 - APPLIED_KEPT), [key, Date.now()]]);
      return totals;
    });
  } catch (err) { console.error("day totals not updated:", err); }
}

export async function getDay(dayId) {
  const snap = await get(ref(db, `days/${dayId}`));
  return snap.exists() ? { id: dayId, ...snap.val() } : null;
}

// Never restarts a day that exists (that would reset its totals): false when it was already started.
export async function openDay(dayId, { openingFloat, uid }) {
  const res = await transactUntilDone(`days/${dayId}`, (day) => (day && day.status ? undefined : {
    status: "open",
    openedAt: serverTimestamp(),
    openedBy: uid,
    openingFloat: Number(openingFloat) || 0,
    totals: emptyTotals()
  }));
  return res.committed;
}

export async function closeDay(dayId, { countedCash, uid }) {
  const snap = await get(ref(db, `days/${dayId}`));
  const data = snap.val() || {};
  const totals = data.totals || emptyTotals();
  const expected = (data.openingFloat || 0) + (totals.salesCash || 0) - (totals.expensesTillCash || 0);
  const counted = Number(countedCash) || 0;
  await update(ref(db, `days/${dayId}`), {
    status: "closed",
    closedAt: serverTimestamp(),
    closedBy: uid,
    countedCash: counted,
    expectedCash: expected,
    variance: counted - expected
  });
}

export async function reopenDay(dayId) {
  await update(ref(db, `days/${dayId}`), { status: "open" });
}

// ---------- totals delta helpers (shared by create/update/delete) ----------
// Each "effect" describes what an order/expense contributes to days/{id}/totals.
// Applying it with sign=+1 adds that contribution; sign=-1 removes it — so
// editing or deleting an entry is just "subtract its old effect, add its new
// one" inside a single transaction, instead of three separate code paths.

const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

export function orderSubtotal(o) {
  return round3((o.items || []).reduce((sum, l) => sum + (Number(l.amount) || 0), 0));
}
export function discountAmountFor(subtotal, discount) {
  if (!discount || !(Number(discount.value) > 0)) return 0;
  const raw = discount.type === "percent" ? subtotal * Number(discount.value) / 100 : Number(discount.value);
  return round3(Math.min(Math.max(raw, 0), subtotal));
}
export function refundedTotal(o) {
  return round3(Object.values(o.refunds || {}).reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
}
// What the customer is charged after any discount (before refunds).
export function orderNet(o) {
  const sub = orderSubtotal(o);
  return round3(sub - discountAmountFor(sub, o.discount));
}
// What the till actually keeps: net minus refunds; nothing for a voided order.
export function orderKept(o) {
  if (o.status === "voided") return 0;
  return round3(Math.max(0, orderNet(o) - refundedTotal(o)));
}

function orderEffect(order) {
  const voided = order.status === "voided";
  const subtotal = orderSubtotal(order);
  const discountAmount = voided ? 0 : discountAmountFor(subtotal, order.discount);
  const refunds = voided ? 0 : refundedTotal(order);
  const amount = voided ? 0 : orderKept(order);
  const paid = order.paid !== false;
  const pmKey = safeKey(order.paymentMethodId || order.paymentMethodName || "other");
  const byItem = {};
  (voided ? [] : (order.items || [])).forEach((l) => {
    const key = safeKey((l.itemId || l.itemName || "item") + (l.size ? "_" + l.size : ""));
    const existing = byItem[key] || { name: l.itemName || "", amount: 0, qty: 0, cost: 0 };
    existing.amount += Number(l.amount) || 0;
    existing.qty = (existing.qty || 0) + (Number(l.qty) || 0);
    existing.cost = (existing.cost || 0) + (Number(l.cost) || 0);
    existing.name = l.itemName || existing.name;
    byItem[key] = existing;
  });
  const kind = order.paymentMethodKind || "other";
  return {
    salesTotal: amount,
    salesCash: paid && kind === "cash" ? amount : 0,
    salesCliq: paid && kind === "cliq" ? amount : 0,
    salesOtherMethods: paid && kind !== "cash" && kind !== "cliq" ? amount : 0,
    salesUnpaid: paid ? 0 : amount,
    discountsTotal: discountAmount,
    refundsTotal: refunds,
    cogsTotal: voided ? 0 : (Number(order.cost) || 0),
    byPaymentMethod: paid && amount ? { [pmKey]: { name: order.paymentMethodName || "", amount } } : {},
    byItem
  };
}

function expenseEffect(expense) {
  const amount = Number(expense.amount) || 0;
  const paid = expense.paid !== false;
  const catKey = safeKey(expense.categoryId || expense.categoryName || "other");
  const bySubCategory = {};
  if (expense.subCategoryId || expense.subCategoryName) {
    bySubCategory[safeKey(expense.subCategoryId || expense.subCategoryName)] = amount;
  }
  const bySupplier = {};
  if (expense.supplierId || expense.supplierName) {
    bySupplier[safeKey(expense.supplierId || expense.supplierName)] = amount;
  }
  const kind = expense.paymentMethodKind || "other";
  return {
    expensesTotal: amount,
    expensesTillCash: paid && kind === "cash" ? amount : 0,
    expensesOutside: paid && kind !== "cash" ? amount : 0,
    expensesUnpaid: paid ? 0 : amount,
    byCategory: { [catKey]: amount },
    bySubCategory,
    bySupplier
  };
}

function applyScalar(totals, key, delta, sign) {
  totals[key] = (totals[key] || 0) + sign * delta;
}

function applyAmountMap(totals, mapKey, entries, sign) {
  if (!totals[mapKey]) totals[mapKey] = {};
  Object.entries(entries).forEach(([key, v]) => {
    const amount = typeof v === "object" ? v.amount : v;
    const name = typeof v === "object" ? v.name : undefined;
    if (typeof v === "object") {
      const existing = totals[mapKey][key] || { name: name || "", amount: 0 };
      existing.amount += sign * amount;
      if (v.qty != null) existing.qty = (existing.qty || 0) + sign * v.qty;
      if (v.cost != null) existing.cost = (existing.cost || 0) + sign * v.cost;
      existing.name = name || existing.name;
      totals[mapKey][key] = existing;
    } else {
      totals[mapKey][key] = (totals[mapKey][key] || 0) + sign * amount;
    }
  });
}

function applyOrderEffect(totals, effect, sign) {
  applyScalar(totals, "salesTotal", effect.salesTotal, sign);
  applyScalar(totals, "salesCash", effect.salesCash, sign);
  applyScalar(totals, "salesCliq", effect.salesCliq, sign);
  applyScalar(totals, "salesOtherMethods", effect.salesOtherMethods, sign);
  applyScalar(totals, "salesUnpaid", effect.salesUnpaid, sign);
  applyScalar(totals, "discountsTotal", effect.discountsTotal || 0, sign);
  applyScalar(totals, "refundsTotal", effect.refundsTotal || 0, sign);
  applyScalar(totals, "cogsTotal", effect.cogsTotal || 0, sign);
  applyAmountMap(totals, "byPaymentMethod", effect.byPaymentMethod, sign);
  applyAmountMap(totals, "byItem", effect.byItem, sign);
}

function applyExpenseEffect(totals, effect, sign) {
  applyScalar(totals, "expensesTotal", effect.expensesTotal, sign);
  applyScalar(totals, "expensesTillCash", effect.expensesTillCash, sign);
  applyScalar(totals, "expensesOutside", effect.expensesOutside, sign);
  applyScalar(totals, "expensesUnpaid", effect.expensesUnpaid, sign);
  applyAmountMap(totals, "byCategory", effect.byCategory, sign);
  applyAmountMap(totals, "bySubCategory", effect.bySubCategory, sign);
  applyAmountMap(totals, "bySupplier", effect.bySupplier, sign);
}

// ---------- orders (replaces the old single-line "sales") ----------

export async function getOrder(dayId, orderId) {
  const snap = await get(ref(db, `dayOrders/${dayId}/${orderId}`));
  return snap.exists() ? { id: orderId, ...snap.val() } : null;
}

export async function listOrders(dayId) {
  const snap = await get(query(ref(db, `dayOrders/${dayId}`), orderByChild("createdAt")));
  const rows = snapToArray(snap); // oldest first
  // Orders saved before numbering existed get a number from their position in the day.
  let n = 0;
  rows.forEach((o) => { if (!o.orderNo) o.orderNo = ++n; else n = Math.max(n, Number(o.orderNo) || n); });
  return rows.reverse(); // newest first
}

// ---------- kitchen progress ----------
// Set on the Kitchen screen, shown on the order everywhere else.
export const KITCHEN_STATUSES = ["pending", "in_progress", "completed", "delivered"];
// Orders saved before this existed have no value and count as pending.
export function kitchenStatusOf(o) {
  return KITCHEN_STATUSES.includes(o && o.kitchenStatus) ? o.kitchenStatus : "pending";
}
export async function setKitchenStatus(dayId, orderId, status, { uid, userName } = {}) {
  if (!KITCHEN_STATUSES.includes(status)) throw new Error("bad-kitchen-status");
  const orderRef = ref(db, `dayOrders/${dayId}/${orderId}`);
  const [daySnap, snap] = await Promise.all([get(ref(db, `days/${dayId}/status`)), get(orderRef)]);
  if (daySnap.val() !== "open") throw new Error("day-not-open");
  if (!snap.exists()) throw new Error("order-not-found"); // writing anyway would recreate a deleted order
  if (snap.val().status === "voided") throw new Error("order-voided");
  await update(orderRef, { kitchenStatus: status, kitchenStatusAt: serverTimestamp(), kitchenStatusBy: uid || null, kitchenStatusByName: userName || "" });
}

function normalizeOrder(order) {
  const items = (order.items || []).map((l) => ({
    itemId: l.itemId || null,
    itemName: l.itemName || "",
    qty: Number(l.qty) || 0,
    unitPrice: Number(l.unitPrice) || 0,
    amount: Number(l.amount) || 0,
    ...(l.size ? { size: l.size } : {}),
    ...(l.note ? { note: String(l.note).slice(0, 200) } : {}),
    ...(l.packagingId ? { packagingId: l.packagingId, packagingName: l.packagingName || "" } : {}),
    ...(l.cost ? { cost: round3(l.cost) } : {})
  }));
  const subtotal = round3(items.reduce((sum, l) => sum + l.amount, 0));
  const discount = order.discount && Number(order.discount.value) > 0
    ? { type: order.discount.type === "percent" ? "percent" : "amount", value: Number(order.discount.value), reason: String(order.discount.reason || "").slice(0, 200) }
    : null;
  const discountAmount = discountAmountFor(subtotal, discount);
  const out = {
    items,
    subtotal,
    discount,
    discountAmount,
    amount: round3(subtotal - discountAmount),
    customerName: order.customerName || "",
    customerPhone: normalizePhone(order.customerPhone),
    deliveryAddress: order.deliveryAddress || "",
    deliveryMapLink: order.deliveryMapLink || "",
    description: String(order.description || "").slice(0, 500),
    fulfillment: order.fulfillment || "pickup",
    deliveryTime: order.deliveryTime || null,
    packagingMethodId: order.packagingMethodId || null,
    packagingMethodName: order.packagingMethodName || "",
    paymentMethodId: order.paymentMethodId || null,
    paymentMethodName: order.paymentMethodName || "",
    paymentMethodKind: order.paymentMethodKind || "other",
    paid: order.paid !== false,
    status: order.status === "voided" ? "voided" : "active"
  };
  if (order.refunds) out.refunds = order.refunds;
  return out;
}

// ---------- recipes, food cost and automatic stock deduction ----------
// recipes/{menuItemId}/{base|small|medium|large}/{inventoryItemId}: qty — the
// ingredients used by ONE sold unit, in each inventory item's own unit. When a
// sized item has no recipe for the chosen size, its "base" recipe is used.

export async function listRecipes() {
  const snap = await get(ref(db, "recipes"));
  return snap.exists() ? snap.val() : {};
}
export async function saveRecipe(menuItemId, recipe) {
  const clean = {};
  Object.entries(recipe || {}).forEach(([size, ing]) => {
    const m = {};
    Object.entries(ing || {}).forEach(([invId, q]) => { if (Number(q) > 0) m[invId] = Number(q); });
    if (Object.keys(m).length) clean[size] = m;
  });
  if (Object.keys(clean).length) await set(ref(db, `recipes/${menuItemId}`), clean);
  else await remove(ref(db, `recipes/${menuItemId}`));
}
export function recipeFor(recipes, itemId, size) {
  const r = recipes && recipes[itemId];
  if (!r) return null;
  return (size && r[size]) || r.base || null;
}
export function recipeCost(recipe, invMap) {
  return round3(Object.entries(recipe || {}).reduce((sum, [id, q]) => sum + (Number(q) || 0) * (Number(invMap[id] && invMap[id].unitCost) || 0), 0));
}

// Adds food cost to each line and returns what the order consumes from stock.
// Best-effort: if recipes/inventory can't be read the order simply has no costing.
async function costOrderLines(items) {
  const out = { items, stockUsed: {}, cost: 0 };
  try {
    const [recipes, invList] = await Promise.all([listRecipes(), listInventoryItems(true)]);
    const invMap = {};
    invList.forEach((i) => { invMap[i.id] = i; });
    out.items = items.map((l) => {
      const rec = recipeFor(recipes, l.itemId, l.size);
      if (!rec) { const { cost, ...rest } = l; return rest; }
      Object.entries(rec).forEach(([id, q]) => {
        if (invMap[id]) out.stockUsed[id] = round3((out.stockUsed[id] || 0) + q * l.qty);
      });
      return { ...l, cost: round3(recipeCost(rec, invMap) * l.qty) };
    });
    out.cost = round3(out.items.reduce((sum, l) => sum + (Number(l.cost) || 0), 0));
  } catch (err) {
    console.warn("costing skipped:", err);
  }
  return out;
}

// Applies a stock movement: positive qty in `used` deducts, negative restores.
async function adjustStock(used) {
  try {
    const ids = Object.keys(used || {}).filter((id) => used[id]);
    if (!ids.length) return;
    const inv = await listInventoryItems(true);
    const known = new Set(inv.map((i) => i.id));
    for (const id of ids) {
      if (!known.has(id)) continue;
      await runTransaction(ref(db, `inventoryItems/${id}/availableQty`), (v) => round3((Number(v) || 0) - used[id]));
    }
  } catch (err) {
    console.warn("stock update skipped:", err);
  }
}
function stockDelta(oldUsed, newUsed) {
  const d = {};
  new Set([...Object.keys(oldUsed || {}), ...Object.keys(newUsed || {})]).forEach((id) => {
    const diff = round3((Number(newUsed && newUsed[id]) || 0) - (Number(oldUsed && oldUsed[id]) || 0));
    if (diff) d[id] = diff;
  });
  return d;
}

// ---------- audit log of voids, refunds, discounts and deletions ----------
// The number shown for an order: stored orderNo, or its position in the day for older orders.
async function orderNoFor(dayId, orderId) {
  const snap = await get(ref(db, `dayOrders/${dayId}`));
  const rows = [];
  snap.forEach((c) => { rows.push({ id: c.key, ...c.val() }); });
  rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  let n = 0, found = null;
  rows.forEach((o) => { if (!o.orderNo) o.orderNo = ++n; else n = Math.max(n, Number(o.orderNo) || n); if (o.id === orderId) found = o.orderNo; });
  return found;
}

async function logOrderEvent(dayId, entry) {
  try {
    let orderNo = entry.orderNo || null;
    if (!orderNo && entry.orderId) { try { orderNo = await orderNoFor(dayId, entry.orderId); } catch (_) { /* optional */ } }
    const r = push(ref(db, `orderLog/${dayId}`));
    await set(r, { ...entry, ...(orderNo ? { orderNo } : {}), dayId, at: serverTimestamp() });
  } catch (err) {
    console.warn("order log skipped:", err);
  }
}
export async function listOrderLog(startId, endId) {
  const snap = await get(query(ref(db, "orderLog"), orderByKey(), startAt(startId), endAt(endId)));
  const rows = [];
  snap.forEach((dayNode) => { dayNode.forEach((e) => { rows.push({ id: e.key, ...e.val() }); }); });
  rows.sort((a, b) => (b.at || 0) - (a.at || 0));
  return rows;
}
function orderSummary(o) {
  return (o.items || []).map((l) => `${l.qty}× ${l.itemName}`).join(", ");
}

// id: optional fixed key for the new order (a booking keeps its own).
export async function addOrder(dayId, order, id = null) {
  const statusSnap = await get(ref(db, `days/${dayId}/status`));
  if (statusSnap.val() !== "open") throw new Error("day-not-open");

  let normalized = normalizeOrder(order);
  const costing = await costOrderLines(normalized.items);
  normalized = { ...normalized, items: costing.items, cost: costing.cost, stockUsed: costing.stockUsed };
  const orderRef = id ? ref(db, `dayOrders/${dayId}/${id}`) : push(ref(db, `dayOrders/${dayId}`));
  // Running order number for the day (1, 2, 3 …), printed on receipts and kitchen tickets.
  let orderNo = null;
  try {
    // Continue after orders that were saved before numbering existed.
    const hasSeq = (await get(ref(db, `days/${dayId}/orderSeq`))).exists();
    let base = 0;
    if (!hasSeq) { const all = await get(ref(db, `dayOrders/${dayId}`)); all.forEach(() => { base++; }); }
    const seq = await runTransaction(ref(db, `days/${dayId}/orderSeq`), (v) => (v == null ? base : Number(v) || 0) + 1);
    orderNo = seq && seq.snapshot ? Number(seq.snapshot.val()) || null : null;
  } catch (_) { /* numbering is optional */ }
  await set(orderRef, {
    ...normalized,
    ...(orderNo ? { orderNo } : {}),
    kitchenStatus: "pending",
    createdBy: order.createdBy || null,
    createdAt: serverTimestamp()
  });

  const effect = orderEffect(normalized);
  await applyTotals(dayId, (totals) => {
    applyOrderEffect(totals, effect, 1);
  }, orderRef.key);

  await adjustStock(costing.stockUsed);
  await syncCustomerForOrder(dayId, orderRef.key, null, normalized);
  if (normalized.discountAmount > 0) {
    await logOrderEvent(dayId, { type: "discount", orderId: orderRef.key, summary: orderSummary(normalized), amount: normalized.discountAmount,
      reason: normalized.discount.reason, by: order.createdBy || null, byName: order.createdByName || "" });
  }
  return orderRef.key;
}

export async function updateOrder(dayId, orderId, patch) {
  const orderRef = ref(db, `dayOrders/${dayId}/${orderId}`);
  const snap = await get(orderRef);
  if (!snap.exists()) throw new Error("order-not-found");
  const old = snap.val();
  if (old.status === "voided") throw new Error("order-voided");
  let updated = normalizeOrder({ ...patch, refunds: old.refunds, status: old.status });
  const costing = await costOrderLines(updated.items);
  updated = { ...updated, items: costing.items, cost: costing.cost, stockUsed: costing.stockUsed };

  await update(orderRef, { ...updated, updatedAt: serverTimestamp() });
  await adjustStock(stockDelta(old.stockUsed, costing.stockUsed));
  if (updated.discountAmount > 0 && (updated.discountAmount !== (old.discountAmount || 0))) {
    await logOrderEvent(dayId, { type: "discount", orderId, summary: orderSummary(updated), amount: updated.discountAmount,
      reason: updated.discount.reason, by: patch.updatedBy || null, byName: patch.updatedByName || "" });
  }

  const oldEffect = orderEffect(old);
  const newEffect = orderEffect(updated);
  await applyTotals(dayId, (totals) => {
    applyOrderEffect(totals, oldEffect, -1);
    applyOrderEffect(totals, newEffect, 1);
  });
  await syncCustomerForOrder(dayId, orderId, old, updated);
}

// Delete = take the order off the day completely (admins only, see database.rules.json).
// Unlike a void nothing stays in the list; only the activity log remembers it.
export async function removeOrder(dayId, orderId, { orderNo, uid, userName } = {}) {
  const orderRef = ref(db, `dayOrders/${dayId}/${orderId}`);
  const [daySnap, snap] = await Promise.all([get(ref(db, `days/${dayId}/status`)), get(orderRef)]);
  if (daySnap.val() !== "open") throw new Error("day-not-open");
  if (!snap.exists()) throw new Error("order-not-found");
  const old = snap.val();
  const voided = old.status === "voided";
  await remove(orderRef);

  const effect = orderEffect(old);
  // Fixed key: two people deleting the same order can't take it off the totals twice.
  await applyTotals(dayId, (totals) => {
    applyOrderEffect(totals, effect, -1);
  }, `del_${orderId}`);
  // Voiding already put the ingredients back in stock, so don't add them a second time.
  if (!voided) await adjustStock(stockDelta(old.stockUsed, {}));
  await syncCustomerForOrder(dayId, orderId, old, null);
  await logOrderEvent(dayId, { type: "delete", orderId, orderNo: old.orderNo || orderNo || null, summary: orderSummary(old),
    amount: voided ? orderNet(old) : orderKept(old), ...(voided ? { wasVoided: true } : {}),
    by: uid || null, byName: userName || "", customerName: old.customerName || "" });
}

// Void = cancel the whole order but keep it on record (with who and why).
// Sales/stock are reversed; the entry stays visible, greyed out.
export async function voidOrder(dayId, orderId, { reason, uid, userName }) {
  const orderRef = ref(db, `dayOrders/${dayId}/${orderId}`);
  const snap = await get(orderRef);
  if (!snap.exists()) throw new Error("order-not-found");
  const old = snap.val();
  if (old.status === "voided") return;
  const voided = { ...old, status: "voided" };
  await update(orderRef, { status: "voided", voidReason: reason || "", voidedBy: uid || null, voidedByName: userName || "", voidedAt: serverTimestamp() });
  const oldEffect = orderEffect(old);
  const newEffect = orderEffect(voided);
  await applyTotals(dayId, (totals) => {
    applyOrderEffect(totals, oldEffect, -1);
    applyOrderEffect(totals, newEffect, 1);
  });
  await adjustStock(stockDelta(old.stockUsed, {}));
  await syncCustomerForOrder(dayId, orderId, old, null);
  await logOrderEvent(dayId, { type: "void", orderId, summary: orderSummary(old), amount: orderKept(old), reason: reason || "", by: uid || null, byName: userName || "", customerName: old.customerName || "" });
}

// Refund = give money back on an order that was paid (whole or part).
export async function refundOrder(dayId, orderId, { amount, reason, uid, userName }) {
  const orderRef = ref(db, `dayOrders/${dayId}/${orderId}`);
  const snap = await get(orderRef);
  if (!snap.exists()) throw new Error("order-not-found");
  const old = snap.val();
  if (old.status === "voided") throw new Error("order-voided");
  const kept = orderKept(old);
  const value = round3(Math.min(Number(amount) || 0, kept));
  if (!(value > 0)) throw new Error("nothing-to-refund");
  const rid = push(ref(db, `dayOrders/${dayId}/${orderId}/refunds`)).key;
  const entry = { amount: value, reason: reason || "", by: uid || null, byName: userName || "", at: Date.now() };
  await set(ref(db, `dayOrders/${dayId}/${orderId}/refunds/${rid}`), entry);
  const updated = { ...old, refunds: { ...(old.refunds || {}), [rid]: entry } };
  const oldEffect = orderEffect(old);
  const newEffect = orderEffect(updated);
  await applyTotals(dayId, (totals) => {
    applyOrderEffect(totals, oldEffect, -1);
    applyOrderEffect(totals, newEffect, 1);
  });
  await logOrderEvent(dayId, { type: "refund", orderId, summary: orderSummary(old), amount: value, reason: reason || "", by: uid || null, byName: userName || "", customerName: old.customerName || "" });
  return value;
}

// ---------- customers ----------
// A customer is identified by phone number (so the same person is never
// duplicated); orders with only a name fall back to a name-based key. The
// customers/ record holds contact details; customerOrders/ holds a compact
// copy of each of their orders so the Customers page can expand a customer
// without scanning every day. All of this is best-effort: if it fails (e.g.
// rules not yet published) the order itself still saves.

// Canonical local Jordanian format: 07XXXXXXXX. Other numbers keep their digits.
export function normalizePhone(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("962")) d = "0" + d.slice(3);
  else if (/^7\d{8}$/.test(d)) d = "0" + d;
  return d;
}

export function customerKeyFor(order) {
  const phone = normalizePhone(order.customerPhone);
  if (phone) return "p" + phone;
  const name = String(order.customerName || "").trim().toLowerCase();
  return name ? "n" + safeKey(name) : null;
}

function orderIndexEntry(dayId, orderId, o) {
  return {
    dayId, orderId,
    amount: orderNet(o),
    itemsText: (o.items || []).map((l) => `${l.qty}× ${l.itemName}`).join(", "),
    fulfillment: o.fulfillment || "pickup",
    deliveryAddress: o.deliveryAddress || "",
    paid: o.paid !== false,
    paymentMethodName: o.paymentMethodName || ""
  };
}

// old/new are normalized-or-stored orders (null when absent).
async function syncCustomerForOrder(dayId, orderId, oldOrder, newOrder) {
  try {
    const entryId = `${dayId}_${orderId}`;
    const oldKey = oldOrder ? customerKeyFor(oldOrder) : null;
    const newKey = newOrder ? customerKeyFor(newOrder) : null;
    if (oldKey && oldKey !== newKey) await remove(ref(db, `customerOrders/${oldKey}/${entryId}`));
    if (newKey) {
      await set(ref(db, `customerOrders/${newKey}/${entryId}`), orderIndexEntry(dayId, orderId, newOrder));
      const patch = { lastOrderDay: dayId, updatedAt: serverTimestamp() };
      if (newOrder.customerName) patch.name = newOrder.customerName;
      if (newOrder.customerPhone) patch.phone = normalizePhone(newOrder.customerPhone);
      if (newOrder.deliveryAddress) patch.address = newOrder.deliveryAddress;
      if (newOrder.deliveryMapLink) patch.mapLink = newOrder.deliveryMapLink;
      const cRef = ref(db, `customers/${newKey}`);
      const existing = await get(cRef);
      if (!existing.exists()) patch.createdAt = serverTimestamp();
      await update(cRef, patch);
    }
  } catch (err) {
    console.warn("customer sync skipped:", err);
  }
}

export async function listCustomers() {
  const snap = await get(ref(db, "customers"));
  return snapToArray(snap);
}

export async function updateCustomer(key, data) {
  await update(ref(db, `customers/${key}`), { ...data, updatedAt: serverTimestamp() });
}

export async function removeCustomer(key) {
  await remove(ref(db, `customers/${key}`));
  await remove(ref(db, `customerOrders/${key}`));
}

// All customers' order indexes at once: { key: [entries] } (newest first).
export async function listAllCustomerOrders() {
  const snap = await get(ref(db, "customerOrders"));
  const out = {};
  snap.forEach((c) => {
    const rows = [];
    c.forEach((e) => { rows.push({ id: e.key, ...e.val() }); });
    rows.sort((a, b) => (b.id || "").localeCompare(a.id || ""));
    out[c.key] = rows;
  });
  return out;
}

// ---------- future orders (bookings) ----------
// Booked for a later day. They live outside dayOrders/ and never touch the
// day's totals; when that day is open the cashier keeps, edits or removes each
// one, and "keep" turns it into a normal order via addOrder.

export async function listFutureOrders(dayId) {
  const snap = await get(ref(db, `futureOrders/${dayId}`));
  return snapToArray(snap).sort((a, b) => (a.deliveryTime || "99:99").localeCompare(b.deliveryTime || "99:99"));
}

// Every booking from fromDayId onward: [{ dayId, ...order }]
export async function listUpcomingBookings(fromDayId) {
  const snap = await get(query(ref(db, "futureOrders"), orderByKey(), startAt(fromDayId)));
  const rows = [];
  snap.forEach((dayNode) => {
    dayNode.forEach((o) => { rows.push({ id: o.key, dayId: dayNode.key, ...o.val() }); });
  });
  return rows;
}

export async function addFutureOrder(targetDayId, order) {
  const normalized = normalizeOrder(order);
  const bRef = push(ref(db, `futureOrders/${targetDayId}`));
  await set(bRef, { ...normalized, createdBy: order.createdBy || null, createdAt: serverTimestamp() });
  return bRef.key;
}

// Saves changes to a booking; moves it if the target day changed.
export async function updateFutureOrder(oldDayId, id, newDayId, order) {
  const normalized = normalizeOrder(order);
  if (oldDayId === newDayId) {
    await update(ref(db, `futureOrders/${oldDayId}/${id}`), { ...normalized, updatedAt: serverTimestamp() });
    return id;
  }
  const snap = await get(ref(db, `futureOrders/${oldDayId}/${id}`));
  const createdBy = snap.exists() ? snap.val().createdBy || null : null;
  const nRef = push(ref(db, `futureOrders/${newDayId}`));
  await set(nRef, { ...normalized, createdBy, createdAt: serverTimestamp() });
  await remove(ref(db, `futureOrders/${oldDayId}/${id}`));
  return nRef.key;
}

export async function removeFutureOrder(dayId, id) {
  await remove(ref(db, `futureOrders/${dayId}/${id}`));
}

// Cashier "keep": becomes a real order on that (open) day, then the booking goes away.
export async function confirmFutureOrder(dayId, id, orderOverride) {
  // The order takes the booking's id, so one booking can never become two orders.
  if ((await get(ref(db, `dayOrders/${dayId}/${id}`))).exists()) {
    await remove(ref(db, `futureOrders/${dayId}/${id}`));
    throw new Error("booking-already-kept");
  }
  let data = orderOverride;
  if (!data) {
    const snap = await get(ref(db, `futureOrders/${dayId}/${id}`));
    if (!snap.exists()) return null;
    data = snap.val();
  }
  const newId = await addOrder(dayId, data, id);
  await remove(ref(db, `futureOrders/${dayId}/${id}`));
  return newId;
}

// ---------- debits ----------
// Money we owe ('owe') or money owed to us ('owed'). Status is derived from
// how much has been paid so it can never disagree with the numbers.

export function debitStatus(d) {
  const amount = Number(d.amount) || 0;
  const paid = Number(d.paidAmount) || 0;
  if (paid <= 0) return "pending";
  return paid >= amount ? "paid" : "partial";
}

function normalizeDebit(d) {
  return {
    direction: d.direction === "owed" ? "owed" : "owe",
    categoryId: d.categoryId || null,
    categoryName: d.categoryName || "",
    subCategoryId: d.subCategoryId || null,
    subCategoryName: d.subCategoryName || "",
    party: d.party || "",
    partyPhone: d.partyPhone || "",
    quantity: d.quantity != null && d.quantity !== "" ? Number(d.quantity) : null,
    amount: Number(d.amount) || 0,
    date: d.date || todayId(),
    dueDate: d.dueDate || null,
    description: d.description || ""
  };
}

export async function listDebits() {
  const snap = await get(ref(db, "debits"));
  return snapToArray(snap).map((d) => ({ ...d, paidAmount: Number(d.paidAmount) || 0, status: debitStatus(d) }));
}

export async function addDebit(d) {
  const dRef = push(ref(db, "debits"));
  const initialPaid = Number(d.paidAmount) || 0;
  const record = { ...normalizeDebit(d), paidAmount: initialPaid, createdBy: d.createdBy || null, createdAt: serverTimestamp() };
  if (initialPaid > 0) {
    record.payments = { first: { amount: initialPaid, date: record.date, note: d.firstPaymentNote || "", by: d.createdBy || null } };
  }
  await set(dRef, record);
  return dRef.key;
}

// Edits the details; payments are changed only through addDebitPayment / removeDebitPayment.
export async function updateDebit(id, d) {
  await update(ref(db, `debits/${id}`), { ...normalizeDebit(d), updatedAt: serverTimestamp() });
}

export async function removeDebit(id) {
  await remove(ref(db, `debits/${id}`));
}

export async function addDebitPayment(id, { amount, date, note, by }) {
  const amt = Number(amount) || 0;
  if (amt <= 0) throw new Error("bad-amount");
  const key = push(ref(db, `debits/${id}/payments`)).key;
  await changeDebit(id, (d) => {
    if (d.payments && d.payments[key]) return; // already applied
    d.payments = { ...(d.payments || {}), [key]: { amount: amt, date: date || todayId(), note: note || "", by: by || null } };
    d.paidAmount = (Number(d.paidAmount) || 0) + amt;
  });
}

export async function removeDebitPayment(id, paymentId, amount) {
  await changeDebit(id, (d) => {
    if (!d.payments || !d.payments[paymentId]) return; // already removed
    delete d.payments[paymentId];
    d.paidAmount = Math.max(0, (Number(d.paidAmount) || 0) - (Number(amount) || 0));
  });
}

// The payment and the paid amount change together, so they can't disagree after a lost connection.
async function changeDebit(id, change) {
  const res = await transactUntilDone(`debits/${id}`, (d) => { if (d) change(d); return d; });
  if (!res.snapshot.exists()) throw new Error("debit-not-found");
}

// ---------- expenses ----------

export async function listExpenses(dayId) {
  const snap = await get(query(ref(db, `dayExpenses/${dayId}`), orderByChild("createdAt")));
  return snapToArray(snap).reverse(); // newest first
}

function normalizeExpense(expense) {
  return {
    categoryId: expense.categoryId || null,
    categoryName: expense.categoryName || "",
    subCategoryId: expense.subCategoryId || null,
    subCategoryName: expense.subCategoryName || "",
    supplierId: expense.supplierId || null,
    supplierName: expense.supplierName || "",
    quantity: expense.quantity != null && expense.quantity !== "" ? Number(expense.quantity) : null,
    description: expense.description || "",
    amount: Number(expense.amount) || 0,
    paymentMethodId: expense.paymentMethodId || null,
    paymentMethodName: expense.paymentMethodName || "",
    paymentMethodKind: expense.paymentMethodKind || "other",
    paid: expense.paid !== false,
    invoiced: !!expense.invoiced
  };
}

export async function addExpense(dayId, expense) {
  const statusSnap = await get(ref(db, `days/${dayId}/status`));
  if (statusSnap.val() !== "open") throw new Error("day-not-open");

  const normalized = normalizeExpense(expense);
  const expRef = push(ref(db, `dayExpenses/${dayId}`));
  await set(expRef, {
    ...normalized,
    createdBy: expense.createdBy || null,
    createdAt: serverTimestamp()
  });

  const effect = expenseEffect(normalized);
  await applyTotals(dayId, (totals) => {
    applyExpenseEffect(totals, effect, 1);
  }, expRef.key);

  return expRef.key;
}

export async function updateExpense(dayId, expId, patch) {
  const expRef = ref(db, `dayExpenses/${dayId}/${expId}`);
  const snap = await get(expRef);
  if (!snap.exists()) throw new Error("expense-not-found");
  const old = snap.val();
  const updated = normalizeExpense(patch);

  await update(expRef, { ...updated, updatedAt: serverTimestamp() });

  const oldEffect = expenseEffect(old);
  const newEffect = expenseEffect(updated);
  await applyTotals(dayId, (totals) => {
    applyExpenseEffect(totals, oldEffect, -1);
    applyExpenseEffect(totals, newEffect, 1);
  });
}

export async function removeExpense(dayId, expId) {
  const expRef = ref(db, `dayExpenses/${dayId}/${expId}`);
  const snap = await get(expRef);
  if (!snap.exists()) return;
  const old = snap.val();
  await remove(expRef);

  const effect = expenseEffect(old);
  await applyTotals(dayId, (totals) => {
    applyExpenseEffect(totals, effect, -1);
  });
}

// ---------- reporting ----------

// Each order and expense keeps the kind (cash / cliq / other) its payment method had when it
// was saved. If an admin corrects a method's "Counts toward" later, this moves what is already
// saved on an OPEN day to the corrected kind, so the drawer is right. Closed days never change.
export async function syncPaymentKinds(dayId) {
  try {
    if ((await get(ref(db, `days/${dayId}/status`))).val() !== "open") return;
    const [methods, orders, expenses] = await Promise.all([PaymentMethods.list(true), listOrders(dayId), listExpenses(dayId)]);
    const kindOf = Object.fromEntries(methods.map((m) => [m.id, m.kind || "other"]));
    const fix = async (tree, row, effectOf, applyEffect) => {
      const from = row.paymentMethodKind, to = kindOf[row.paymentMethodId];
      if (!from || !to || from === to) return;
      // Only the device whose transaction really changes the kind moves the totals.
      let changed = false;
      const res = await runTransaction(ref(db, `${tree}/${dayId}/${row.id}`), (v) => {
        changed = !!v && v.paymentMethodKind === from;
        return changed ? { ...v, paymentMethodKind: to } : v;
      });
      if (!res.committed || !changed) return;
      const now = res.snapshot.val();
      const oldEffect = effectOf({ ...now, paymentMethodKind: from }), newEffect = effectOf(now);
      await applyTotals(dayId, (totals) => { applyEffect(totals, oldEffect, -1); applyEffect(totals, newEffect, 1); });
    };
    for (const o of orders) await fix("dayOrders", o, orderEffect, applyOrderEffect);
    for (const e of expenses) await fix("dayExpenses", e, expenseEffect, applyExpenseEffect);
  } catch (err) { console.warn("payment kinds not checked:", err); }
}

export async function getDaysInRange(startId, endId) {
  const snap = await get(query(ref(db, "days"), orderByKey(), startAt(startId), endAt(endId)));
  const rows = [];
  snap.forEach((child) => {
    rows.push({ id: child.key, ...child.val() });
  });
  return rows;
}

// Every order in a date range, flattened: [{ dayId, ...order }]. Used by the
// report insights (hour/weekday patterns, customers, size mix) that the small
// per-day totals can't answer.
export async function getOrdersInRange(startId, endId) {
  const snap = await get(query(ref(db, "dayOrders"), orderByKey(), startAt(startId), endAt(endId)));
  const rows = [];
  snap.forEach((dayNode) => {
    dayNode.forEach((o) => { rows.push({ id: o.key, dayId: dayNode.key, ...o.val() }); });
  });
  return rows;
}

export function aggregateDays(days) {
  const agg = {
    salesTotal: 0, expensesTotal: 0, salesCash: 0, salesCliq: 0, salesUnpaid: 0, expensesUnpaid: 0,
    discountsTotal: 0, refundsTotal: 0, cogsTotal: 0,
    byCategory: {}, bySubCategory: {}, bySupplier: {}, byItem: {}, byPaymentMethod: {}, byDay: []
  };
  days.forEach((d) => {
    const t = d.totals || emptyTotals();
    agg.salesTotal += t.salesTotal || 0;
    agg.expensesTotal += t.expensesTotal || 0;
    agg.salesCash += t.salesCash || 0;
    agg.salesCliq += t.salesCliq || 0;
    agg.salesUnpaid += t.salesUnpaid || 0;
    agg.expensesUnpaid += t.expensesUnpaid || 0;
    agg.discountsTotal += t.discountsTotal || 0;
    agg.refundsTotal += t.refundsTotal || 0;
    agg.cogsTotal += t.cogsTotal || 0;
    Object.entries(t.byCategory || {}).forEach(([k, v]) => {
      agg.byCategory[k] = (agg.byCategory[k] || 0) + v;
    });
    Object.entries(t.bySubCategory || {}).forEach(([k, v]) => {
      agg.bySubCategory[k] = (agg.bySubCategory[k] || 0) + v;
    });
    Object.entries(t.bySupplier || {}).forEach(([k, v]) => {
      agg.bySupplier[k] = (agg.bySupplier[k] || 0) + v;
    });
    Object.entries(t.byItem || {}).forEach(([k, v]) => {
      const existing = agg.byItem[k] || { name: v.name, amount: 0, qty: 0, cost: 0 };
      existing.cost = (existing.cost || 0) + (v.cost || 0);
      existing.amount += v.amount;
      existing.qty += v.qty || 0;
      existing.name = v.name;
      agg.byItem[k] = existing;
    });
    Object.entries(t.byPaymentMethod || {}).forEach(([k, v]) => {
      const existing = agg.byPaymentMethod[k] || { name: v.name, amount: 0 };
      existing.amount += v.amount;
      existing.name = v.name;
      agg.byPaymentMethod[k] = existing;
    });
    agg.byDay.push({ id: d.id, sales: t.salesTotal || 0, expenses: t.expensesTotal || 0 });
  });
  return agg;
}

// ---------- inventory: items ----------
// inventoryItems/{id} { categoryId, subCategoryId, nameEn, nameAr, unit,
//                       minQty, availableQty, supplierIds: [...] (into the
//                       shared suppliers/ collection), active,
//                       updatedAt, updatedBy }
// inventoryCountLog/{id} (append-only audit trail) { itemId, itemName,
//                       previousQty, newQty, delta, countedBy, countedAt, note }

export async function listInventoryItems(includeInactive = true) {
  const snap = await get(ref(db, "inventoryItems"));
  const rows = snapToArray(snap);
  return includeInactive ? rows : rows.filter((r) => r.active !== false);
}

export async function addInventoryItem(data) {
  const newRef = push(ref(db, "inventoryItems"));
  await set(newRef, {
    active: true,
    availableQty: 0,
    supplierIds: [],
    ...data,
    createdAt: serverTimestamp()
  });
  return newRef.key;
}

// Full edit (category, name, unit, min, suppliers, active) — admin-only by
// rule. Kept separate from updateInventoryCount below so count updates can
// be permitted for any active staff member without opening up the rest of
// the record to non-admin writes.
export async function updateInventoryItem(id, data) {
  await update(ref(db, `inventoryItems/${id}`), data);
}

export async function removeInventoryItem(id) {
  await remove(ref(db, `inventoryItems/${id}`));
}

// ---------- stock changes ----------
// Every change is written as a difference (+/-) together with its history entry, in one
// atomic update, so a sale saved at the same moment is never lost.
// Only availableQty + bookkeeping fields are touched, so the database rules can allow
// this to every active user while the rest of the item stays admin-only.
// reasons: "count" | "received" | "waste" | "correction" | "order" (a supply order delivery)
export const STOCK_REASONS = ["count", "received", "waste", "correction"];
const addQty = (n) => ({ ".sv": { increment: n } }); // same as the SDK's increment()

function stockChangeUpdates(updates, { itemId, itemName, previousQty, delta, reason, note = "", orderId = null, orderNo = null }, who) {
  const key = push(ref(db, "inventoryCountLog")).key;
  updates[`inventoryItems/${itemId}/availableQty`] = addQty(delta);
  updates[`inventoryItems/${itemId}/updatedAt`] = serverTimestamp();
  updates[`inventoryItems/${itemId}/updatedBy`] = who.uid;
  updates[`inventoryCountLog/${key}`] = {
    itemId, itemName: itemName || "", previousQty, newQty: round3(previousQty + delta), delta, reason,
    countedBy: who.uid, countedByName: who.userName || "", countedAt: serverTimestamp(), note,
    ...(orderId ? { orderId, orderNo } : {})
  };
}

export async function getStockQty(id) {
  const snap = await get(ref(db, `inventoryItems/${id}/availableQty`));
  return Number(snap.val()) || 0;
}

// changes: [{ itemId, itemName, delta, reason, note, minQty? }]; minQty only from an admin.
export async function applyStockChanges(changes, who) {
  const fresh = {};
  (await listInventoryItems(true)).forEach((i) => { fresh[i.id] = i; });
  const updates = {};
  const missing = [];
  changes.forEach((c) => {
    if (!fresh[c.itemId]) { missing.push(c.itemId); return; }
    if (c.minQty !== undefined) updates[`inventoryItems/${c.itemId}/minQty`] = c.minQty;
    const delta = round3(c.delta || 0);
    if (delta || c.reason === "count") stockChangeUpdates(updates, { ...c, delta, previousQty: round3(Number(fresh[c.itemId].availableQty) || 0) }, who);
  });
  if (Object.keys(updates).length) await update(ref(db), updates);
  return { missing };
}

// Quick count of one item from the Overview tab.
export async function updateInventoryCount(id, newQty, { uid, userName = "", note = "" } = {}) {
  const snap = await get(ref(db, `inventoryItems/${id}`));
  const item = snap.exists() ? snap.val() : {};
  await applyStockChanges([{ itemId: id, itemName: item.nameAr || item.nameEn || "", delta: newQty - (Number(item.availableQty) || 0), reason: "count", note }], { uid, userName });
}

export async function listInventoryCountLog(itemId = null, limitCount = 50) {
  let snap;
  try {
    snap = itemId
      ? await get(query(ref(db, "inventoryCountLog"), orderByChild("itemId"), startAt(itemId), endAt(itemId)))
      : await get(ref(db, "inventoryCountLog"));
  } catch (err) {
    if (!itemId) throw err;
    snap = await get(ref(db, "inventoryCountLog")); // rules without the itemId index
  }
  let rows = snapToArray(snap);
  if (itemId) rows = rows.filter((r) => r.itemId === itemId);
  rows.sort((a, b) => (b.countedAt || 0) - (a.countedAt || 0));
  return rows.slice(0, limitCount);
}

// ---------- supply orders ----------
// supplyOrders/{id} { orderNo, status, supplierId, supplierName, neededBy, note,
//                     items: { itemId: { nameEn, nameAr, unit, qty, receivedQty } },
//                     cancelReason, createdBy, createdByName, createdAt, updatedAt,
//                     expenseId, history: { key: { type, at, by, byName, note } } }
// The allowed status steps are also enforced by database.rules.json.
export const SUPPLY_STATUSES = ["pending", "submitted", "in_progress", "delivered", "cancelled"];
export const SUPPLY_OPEN = ["pending", "submitted", "in_progress"];
export const supplyOrderNo = (o) => "SO-" + String(o.orderNo || 0).padStart(4, "0");

function supplyHistory(type, who, note = "") {
  return { type, at: serverTimestamp(), by: who.uid, byName: who.userName || "", ...(note ? { note } : {}) };
}
const historyKey = (id) => push(ref(db, `supplyOrders/${id}/history`)).key;

export async function listSupplyOrders() {
  const rows = snapToArray(await get(ref(db, "supplyOrders")));
  rows.sort((a, b) => (b.orderNo || 0) - (a.orderNo || 0));
  return rows;
}
async function freshSupplyOrder(id, allowed) {
  const snap = await get(ref(db, `supplyOrders/${id}`));
  if (!snap.exists()) throw new Error("supply-order-not-found");
  if (!allowed.includes(snap.val().status)) throw new Error("supply-order-changed"); // someone else moved it on
  return { id, ...snap.val() };
}
function supplyFields(o) {
  const items = {};
  (o.lines || []).forEach((l) => {
    items[l.itemId] = { nameEn: l.nameEn || "", nameAr: l.nameAr || "", unit: l.unit || "", qty: round3(Number(l.qty) || 0) };
  });
  if (!Object.keys(items).length || Object.values(items).some((l) => !(l.qty > 0))) throw new Error("bad-quantity");
  return { supplierId: o.supplierId || null, supplierName: o.supplierName || "", neededBy: o.neededBy || null, note: o.note || "", items };
}

export async function addSupplyOrder(order, status, who) {
  const fields = supplyFields(order);
  const seq = await runTransaction(ref(db, "supplyOrderSeq"), (v) => (Number(v) || 0) + 1);
  const orderRef = push(ref(db, "supplyOrders"));
  const history = { [historyKey(orderRef.key)]: supplyHistory("pending", who) };
  if (status === "submitted") history[historyKey(orderRef.key)] = supplyHistory("submitted", who);
  const row = { ...fields, orderNo: Number(seq.snapshot.val()), status, createdBy: who.uid, createdByName: who.userName || "", createdAt: serverTimestamp(), history };
  await set(orderRef, row);
  return { id: orderRef.key, orderNo: row.orderNo };
}

export async function updateSupplyOrder(id, order, status, who) {
  await freshSupplyOrder(id, ["pending"]);
  const patch = { ...supplyFields(order), status, updatedAt: serverTimestamp(), [`history/${historyKey(id)}`]: supplyHistory(status === "submitted" ? "submitted" : "edited", who) };
  await update(ref(db, `supplyOrders/${id}`), patch);
}

// pending -> submitted -> in_progress, or cancelled (with a reason) from any open status.
export async function setSupplyStatus(id, status, who, reason = "") {
  const from = { submitted: ["pending"], in_progress: ["submitted"], cancelled: SUPPLY_OPEN }[status];
  if (!from) throw new Error("bad-supply-status");
  await freshSupplyOrder(id, from);
  await update(ref(db, `supplyOrders/${id}`), {
    status, updatedAt: serverTimestamp(), [`history/${historyKey(id)}`]: supplyHistory(status, who, reason),
    ...(status === "cancelled" ? { cancelReason: reason } : {})
  });
}

// Marks the order delivered and adds what arrived to stock in ONE atomic update: the
// rules only accept in_progress -> delivered, so receiving twice changes nothing.
export async function receiveSupplyOrder(id, received, who) {
  const [o, inv] = await Promise.all([freshSupplyOrder(id, ["in_progress"]), listInventoryItems(true)]);
  const base = `supplyOrders/${id}`;
  const updates = {
    [`${base}/status`]: "delivered", [`${base}/deliveredAt`]: serverTimestamp(), [`${base}/updatedAt`]: serverTimestamp(),
    [`${base}/history/${historyKey(id)}`]: supplyHistory("delivered", who)
  };
  Object.entries(o.items).forEach(([itemId, l]) => {
    const qty = round3(Number(received[itemId]) || 0);
    updates[`${base}/items/${itemId}/receivedQty`] = qty;
    const item = inv.find((i) => i.id === itemId);
    if (item && qty > 0) {
      stockChangeUpdates(updates, { itemId, itemName: l.nameAr || l.nameEn, previousQty: round3(Number(item.availableQty) || 0), delta: qty, reason: "order", orderId: id, orderNo: o.orderNo }, who);
    }
  });
  await update(ref(db), updates);
}

// Records the cost in today's expenses, once per order.
export async function addSupplyExpense(id, expense) {
  const o = await freshSupplyOrder(id, ["delivered"]);
  if (o.expenseId) throw new Error("supply-order-changed");
  const expenseId = await addExpense(todayId(), expense);
  await update(ref(db, `supplyOrders/${id}`), { expenseId });
}

// Status helper shared by the Inventory page and the reports dashboard.
export function inventoryStatus(item) {
  const available = item.availableQty || 0;
  const min = item.minQty;
  if (available <= 0) return "out";
  if (min != null && available <= min) return "low";
  return "ok";
}

// One-time import of the starter catalog bundled with the app
// (data/inventory-seed.json) — run manually by an admin from the Inventory
// page. Writes into the SHARED categories/subCategories collections (also
// used by expense tracking), never a separate inventory-only list. Skips
// categories/sub-categories/items that already exist by Arabic name match,
// so it's safe to run again. The bundle carries no real supplier/vendor
// data (the source sheets never had it) — items import with an empty
// supplierIds; map real suppliers afterwards from the existing Suppliers list.
// Builds and writes everything in ONE multi-path update() call instead of
// hundreds of sequential add() round-trips (one per category/sub-category/
// item). A bundle this size (a dozen categories, ~200 sub-categories, ~200
// items) used to mean 400+ separate network requests awaited one at a time —
// slow enough that a flaky connection or a closed tab could cut the import
// off partway through, leaving only the first few categories populated.
// A single batched update() is one request and applies atomically.
export async function importInventorySeed(bundle, uid) {
  const existingCats = await Categories.list(true);
  const existingSubcats = await SubCategories.list(true);
  const existingItems = await listInventoryItems(true);

  const updates = {};

  const catIdByBundleId = {};
  for (const c of bundle.categories) {
    const match = existingCats.find((e) => e.nameAr === c.nameAr);
    if (match) { catIdByBundleId[c.id] = match.id; continue; }
    const newId = push(ref(db, "categories")).key;
    updates[`categories/${newId}`] = {
      nameEn: c.nameEn || "", nameAr: c.nameAr, active: true, createdAt: serverTimestamp()
    };
    catIdByBundleId[c.id] = newId;
  }

  const subcatIdByBundleId = {};
  for (const s of bundle.subCategories || []) {
    const parentId = catIdByBundleId[s.categoryId] || null;
    const match = existingSubcats.find((e) => e.nameAr === s.nameAr && e.categoryId === parentId);
    if (match) { subcatIdByBundleId[s.id] = match.id; continue; }
    const newId = push(ref(db, "subCategories")).key;
    updates[`subCategories/${newId}`] = {
      nameEn: s.nameEn || "", nameAr: s.nameAr, categoryId: parentId, active: true, createdAt: serverTimestamp()
    };
    subcatIdByBundleId[s.id] = newId;
  }

  let imported = 0, skipped = 0;
  for (const it of bundle.items) {
    const already = existingItems.find((e) => e.nameAr === it.nameAr && e.categoryId === catIdByBundleId[it.categoryId]);
    if (already) { skipped++; continue; }
    const newId = push(ref(db, "inventoryItems")).key;
    updates[`inventoryItems/${newId}`] = {
      categoryId: catIdByBundleId[it.categoryId] || null,
      subCategoryId: it.subCategoryId ? (subcatIdByBundleId[it.subCategoryId] || null) : null,
      nameEn: it.nameEn || "",
      nameAr: it.nameAr,
      unit: it.unit || null,
      minQty: it.minQty,
      availableQty: 0,
      supplierIds: [],
      active: true,
      createdBy: uid,
      createdAt: serverTimestamp()
    };
    imported++;
  }

  if (Object.keys(updates).length) {
    await update(ref(db), updates);
  }
  return { imported, skipped, categories: bundle.categories.length, subCategories: (bundle.subCategories || []).length };
}

// Danger-zone admin action: wipes all current inventory items plus the
// shared categories/sub-categories, then re-imports a clean copy from the
// bundle. Use this to recover from a messy state (e.g. a duplicated import
// caused by double-clicking before the Import button disabled itself) —
// never called automatically. Existing Suppliers are left untouched, since
// those are shared with expense tracking and may carry real data already.
export async function resetAndReimportInventory(bundle, uid) {
  const [cats, subcats, invItems] = await Promise.all([
    Categories.list(true), SubCategories.list(true), listInventoryItems(true)
  ]);
  const deletes = {};
  invItems.forEach((it) => { deletes[`inventoryItems/${it.id}`] = null; });
  subcats.forEach((s) => { deletes[`subCategories/${s.id}`] = null; });
  cats.forEach((c) => { deletes[`categories/${c.id}`] = null; });
  if (Object.keys(deletes).length) {
    await update(ref(db), deletes);
  }
  return importInventorySeed(bundle, uid);
}

// Imports a menu catalog bundle ({categories, subCategories}, same shape as
// the inventory seed) into ItemCategories/ItemSubCategories. There is no
// separate "items" collection for sales — each sub-category IS the sellable
// thing. This NEVER discards real data: an existing category/sub-category is
// matched by Arabic name and left alone (keeping its price); only ones with
// no matching existing name get created fresh, with price left at 0 for the
// admin to fill in here. Safe to run more than once.
export async function importItemCatalog(bundle, uid) {
  const existingCats = await ItemCategories.list(true);
  const existingSubcats = await ItemSubCategories.list(true);

  const updates = {};

  const catIdByBundleId = {};
  for (const c of bundle.categories) {
    const match = existingCats.find((e) => e.nameAr === c.nameAr);
    if (match) { catIdByBundleId[c.id] = match.id; continue; }
    const newId = push(ref(db, "itemCategories")).key;
    updates[`itemCategories/${newId}`] = {
      nameEn: c.nameEn || "", nameAr: c.nameAr, active: true, createdAt: serverTimestamp()
    };
    catIdByBundleId[c.id] = newId;
  }

  let linked = 0, created = 0;
  for (const s of bundle.subCategories || []) {
    const parentId = catIdByBundleId[s.categoryId] || null;
    const match = existingSubcats.find((e) => e.nameAr === s.nameAr && e.categoryId === parentId);
    if (match) { linked++; continue; }
    const newId = push(ref(db, "itemSubCategories")).key;
    updates[`itemSubCategories/${newId}`] = {
      nameEn: s.nameEn || "", nameAr: s.nameAr, categoryId: parentId,
      price: 0, active: true, createdBy: uid, createdAt: serverTimestamp()
    };
    created++;
  }

  if (Object.keys(updates).length) {
    await update(ref(db), updates);
  }
  return { linked, created, categories: bundle.categories.length };
}
