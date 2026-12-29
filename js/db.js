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
//   users/{uid}                    { name, email, role: 'admin'|'cashier', active, createdAt }
//   days/{YYYY-MM-DD}              { status, openedAt, openedBy, openingFloat,
//                                    closedAt, closedBy, countedCash, expectedCash, variance,
//                                    totals: { salesCash, salesCliq, salesOtherMethods, salesTotal, salesUnpaid,
//                                              expensesTillCash, expensesOutside, expensesTotal, expensesUnpaid,
//                                              byCategory: {catId: amount}, bySubCategory: {subId: amount},
//                                              bySupplier: {supId: amount}, byItem: {itemId: {name, amount}},
//                                              byPaymentMethod: {pmId: {name, amount}} } }
//   dayOrders/{YYYY-MM-DD}/{orderId}    { items: [{itemId,itemName,qty,unitPrice,amount}], amount,
//                                         customerName, description, fulfillment: 'delivery'|'pickup',
//                                         paymentMethodId, paymentMethodName, paid, createdBy, createdAt }
//   dayExpenses/{YYYY-MM-DD}/{expId}    { categoryId, categoryName, subCategoryId, subCategoryName,
//                                         supplierId, supplierName, quantity, description, amount,
//                                         paymentMethodId, paymentMethodName, paid, invoiced, createdBy, createdAt }
//
// Orders/expenses are kept OUT of days/{id} (separate top-level trees) so
// that pulling a range of days for reports never has to download every line
// item — only the small per-day totals object.
//
//   inventoryItems/{id}            { categoryId, subCategoryId, nameEn, nameAr, unit, minQty,
//                                    availableQty, supplierIds: [...] (into suppliers/ above), active }
//   inventoryCountLog/{id}         append-only audit trail of stock-count
//                                  adjustments (see updateInventoryCount)

import {
  db, ref, get, set, update, remove, push,
  query, orderByChild, orderByKey, startAt, endAt,
  serverTimestamp, runTransaction
} from "./firebase.js";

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

// { nameEn, nameAr, price, active, categoryId, subCategoryId } — sale items on
// the menu. categoryId/subCategoryId point at ItemCategories/ItemSubCategories
// below, NOT at the shared Categories/SubCategories (those are for what you
// buy — supplies — this is for what you sell — the menu).
export const Items = collectionHelpers("items");
// One shared category / sub-category tree, used by BOTH expense tracking and
// inventory — a sack of rice is "Pantry & dry goods" whether you're logging
// what you spent on it or how much is left on the shelf, so there is no
// reason to keep two parallel lists in sync by hand.
export const Categories = collectionHelpers("categories");
export const SubCategories = collectionHelpers("subCategories"); // { categoryId, nameEn, nameAr, active }
export const Suppliers = collectionHelpers("suppliers"); // used for BOTH expense billing and inventory sourcing
export const PaymentMethods = collectionHelpers("paymentMethods");
export const PackagingMethods = collectionHelpers("packagingMethods");
// Menu categories / sub-categories for sale Items — a separate tree from the
// shared Categories/SubCategories above, since the menu (Breakfast, Hot
// drinks, Clay pot dishes...) has nothing to do with supply categories
// (Cleaning supplies, Pantry & dry goods...).
export const ItemCategories = collectionHelpers("itemCategories");
export const ItemSubCategories = collectionHelpers("itemSubCategories"); // { categoryId, nameEn, nameAr, active }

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

// ---------- days ----------

const emptyTotals = () => ({
  salesCash: 0, salesCliq: 0, salesOtherMethods: 0, salesTotal: 0, salesUnpaid: 0,
  expensesTillCash: 0, expensesOutside: 0, expensesTotal: 0, expensesUnpaid: 0,
  byCategory: {}, bySubCategory: {}, bySupplier: {}, byItem: {}, byPaymentMethod: {}
});

export async function getDay(dayId) {
  const snap = await get(ref(db, `days/${dayId}`));
  return snap.exists() ? { id: dayId, ...snap.val() } : null;
}

export async function openDay(dayId, { openingFloat, uid }) {
  await set(ref(db, `days/${dayId}`), {
    status: "open",
    openedAt: serverTimestamp(),
    openedBy: uid,
    openingFloat: Number(openingFloat) || 0,
    totals: emptyTotals()
  });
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

function orderEffect(order) {
  const amount = (order.items || []).reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
  const paid = order.paid !== false;
  const pmKey = safeKey(order.paymentMethodId || order.paymentMethodName || "other");
  const byItem = {};
  (order.items || []).forEach((l) => {
    const key = safeKey(l.itemId || l.itemName || "item");
    const existing = byItem[key] || { name: l.itemName || "", amount: 0 };
    existing.amount += Number(l.amount) || 0;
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
    byPaymentMethod: paid ? { [pmKey]: { name: order.paymentMethodName || "", amount } } : {},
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

export async function listOrders(dayId) {
  const snap = await get(query(ref(db, `dayOrders/${dayId}`), orderByChild("createdAt")));
  return snapToArray(snap).reverse(); // newest first
}

function normalizeOrder(order) {
  const items = (order.items || []).map((l) => ({
    itemId: l.itemId || null,
    itemName: l.itemName || "",
    qty: Number(l.qty) || 0,
    unitPrice: Number(l.unitPrice) || 0,
    amount: Number(l.amount) || 0
  }));
  return {
    items,
    amount: items.reduce((sum, l) => sum + l.amount, 0),
    customerName: order.customerName || "",
    description: order.description || "",
    fulfillment: order.fulfillment || "pickup",
    deliveryTime: order.deliveryTime || null,
    packagingMethodId: order.packagingMethodId || null,
    packagingMethodName: order.packagingMethodName || "",
    paymentMethodId: order.paymentMethodId || null,
    paymentMethodName: order.paymentMethodName || "",
    paymentMethodKind: order.paymentMethodKind || "other",
    paid: order.paid !== false
  };
}

export async function addOrder(dayId, order) {
  const statusSnap = await get(ref(db, `days/${dayId}/status`));
  if (statusSnap.val() !== "open") throw new Error("day-not-open");

  const normalized = normalizeOrder(order);
  const orderRef = push(ref(db, `dayOrders/${dayId}`));
  await set(orderRef, {
    ...normalized,
    createdBy: order.createdBy || null,
    createdAt: serverTimestamp()
  });

  const effect = orderEffect(normalized);
  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    applyOrderEffect(totals, effect, 1);
    return totals;
  });

  return orderRef.key;
}

export async function updateOrder(dayId, orderId, patch) {
  const orderRef = ref(db, `dayOrders/${dayId}/${orderId}`);
  const snap = await get(orderRef);
  if (!snap.exists()) throw new Error("order-not-found");
  const old = snap.val();
  const updated = normalizeOrder(patch);

  await update(orderRef, { ...updated, updatedAt: serverTimestamp() });

  const oldEffect = orderEffect(old);
  const newEffect = orderEffect(updated);
  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    applyOrderEffect(totals, oldEffect, -1);
    applyOrderEffect(totals, newEffect, 1);
    return totals;
  });
}

export async function removeOrder(dayId, orderId) {
  const orderRef = ref(db, `dayOrders/${dayId}/${orderId}`);
  const snap = await get(orderRef);
  if (!snap.exists()) return;
  const old = snap.val();
  await remove(orderRef);

  const effect = orderEffect(old);
  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    applyOrderEffect(totals, effect, -1);
    return totals;
  });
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
  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    applyExpenseEffect(totals, effect, 1);
    return totals;
  });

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
  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    applyExpenseEffect(totals, oldEffect, -1);
    applyExpenseEffect(totals, newEffect, 1);
    return totals;
  });
}

export async function removeExpense(dayId, expId) {
  const expRef = ref(db, `dayExpenses/${dayId}/${expId}`);
  const snap = await get(expRef);
  if (!snap.exists()) return;
  const old = snap.val();
  await remove(expRef);

  const effect = expenseEffect(old);
  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    applyExpenseEffect(totals, effect, -1);
    return totals;
  });
}

// ---------- reporting ----------

export async function getDaysInRange(startId, endId) {
  const snap = await get(query(ref(db, "days"), orderByKey(), startAt(startId), endAt(endId)));
  const rows = [];
  snap.forEach((child) => {
    rows.push({ id: child.key, ...child.val() });
  });
  return rows;
}

export function aggregateDays(days) {
  const agg = {
    salesTotal: 0, expensesTotal: 0, salesCash: 0, salesCliq: 0, salesUnpaid: 0, expensesUnpaid: 0,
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
      const existing = agg.byItem[k] || { name: v.name, amount: 0 };
      existing.amount += v.amount;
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

// Quick stock count / availability update. Writes ONLY availableQty +
// bookkeeping fields (never category/name/minQty/suppliers), so the
// database rules can grant this to any active user while the rest of the
// item stays admin-only — this is what lets kitchen staff do a physical
// count without needing admin rights. Also appends an audit-log entry.
export async function updateInventoryCount(id, newQty, { uid, note = "" } = {}) {
  const snap = await get(ref(db, `inventoryItems/${id}`));
  const item = snap.exists() ? snap.val() : null;
  const previousQty = item ? (item.availableQty || 0) : 0;
  await update(ref(db, `inventoryItems/${id}`), {
    availableQty: newQty,
    updatedAt: serverTimestamp(),
    updatedBy: uid
  });
  const logRef = push(ref(db, "inventoryCountLog"));
  await set(logRef, {
    itemId: id,
    itemName: item ? (item.nameAr || item.nameEn || "") : "",
    previousQty,
    newQty,
    delta: newQty - previousQty,
    countedBy: uid,
    countedAt: serverTimestamp(),
    note
  });
}

export async function listInventoryCountLog(itemId = null, limitCount = 50) {
  const snap = await get(ref(db, "inventoryCountLog"));
  let rows = snapToArray(snap);
  if (itemId) rows = rows.filter((r) => r.itemId === itemId);
  rows.sort((a, b) => (b.countedAt || 0) - (a.countedAt || 0));
  return rows.slice(0, limitCount);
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

// Imports a menu catalog bundle ({categories, subCategories, items}, same
// shape as the inventory seed) into ItemCategories/ItemSubCategories/Items.
// Unlike the inventory import, this NEVER discards real data: an existing
// Item is matched by Arabic name (only once each) and just gets its
// categoryId/subCategoryId filled in, keeping its existing price and active
// state. Only items with no matching existing name get created fresh, with
// price left at 0 for the admin to fill in. Safe to run more than once.
export async function importItemCatalog(bundle, uid) {
  const existingCats = await ItemCategories.list(true);
  const existingSubcats = await ItemSubCategories.list(true);
  const existingItems = await Items.list(true);
  const usedExistingItemIds = new Set();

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

  const subcatIdByBundleId = {};
  for (const s of bundle.subCategories || []) {
    const parentId = catIdByBundleId[s.categoryId] || null;
    const match = existingSubcats.find((e) => e.nameAr === s.nameAr && e.categoryId === parentId);
    if (match) { subcatIdByBundleId[s.id] = match.id; continue; }
    const newId = push(ref(db, "itemSubCategories")).key;
    updates[`itemSubCategories/${newId}`] = {
      nameEn: s.nameEn || "", nameAr: s.nameAr, categoryId: parentId, active: true, createdAt: serverTimestamp()
    };
    subcatIdByBundleId[s.id] = newId;
  }

  let linked = 0, created = 0;
  for (const it of bundle.items) {
    const catId = catIdByBundleId[it.categoryId] || null;
    const subId = it.subCategoryId ? (subcatIdByBundleId[it.subCategoryId] || null) : null;
    const match = existingItems.find((e) =>
      !usedExistingItemIds.has(e.id) && e.nameAr === it.nameAr && !e.categoryId
    );
    if (match) {
      usedExistingItemIds.add(match.id);
      updates[`items/${match.id}/categoryId`] = catId;
      updates[`items/${match.id}/subCategoryId`] = subId;
      linked++;
    } else {
      const newId = push(ref(db, "items")).key;
      updates[`items/${newId}`] = {
        nameEn: it.nameEn || "",
        nameAr: it.nameAr,
        price: 0,
        active: true,
        categoryId: catId,
        subCategoryId: subId,
        createdBy: uid,
        createdAt: serverTimestamp()
      };
      created++;
    }
  }

  if (Object.keys(updates).length) {
    await update(ref(db), updates);
  }
  return { linked, created, categories: bundle.categories.length, subCategories: (bundle.subCategories || []).length };
}
