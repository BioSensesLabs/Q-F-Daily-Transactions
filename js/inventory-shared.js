// Shared by the three Inventory tabs: stock-update.html, supply-orders.html and inventory.html.
import { t, pickLocalized } from "./i18n.js?v=20270102d";
import { Categories, SubCategories, Suppliers, listInventoryItems } from "./db.js?v=20270102d";
import { esc } from "./ticket.js?v=20270102d";

export { esc };
export const nameOf = (o) => pickLocalized(o, "name");
export const byName = (a, b) => nameOf(a).localeCompare(nameOf(b));

export function fmtQty(n) {
  if (n == null || n === "") return "—";
  return String(Math.round(Number(n) * 1000) / 1000);
}
export const qtyUnit = (n, unit) => `<bdi class="qty" dir="ltr">${fmtQty(n)}${unit && n != null ? " " + esc(unit) : ""}</bdi>`;
export const statusLabel = (s) => t(s === "low" ? "inventory_status_low" : s === "out" ? "inventory_status_out" : "inventory_status_ok");

// Empty or invalid -> null; otherwise a number with at most 3 decimals.
export function readQty(raw) {
  if (raw === "" || raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

export async function loadStock() {
  const [categories, subCategories, suppliers, items] = await Promise.all([
    Categories.list(false), SubCategories.list(false), Suppliers.list(false), listInventoryItems(false)
  ]);
  [categories, subCategories, suppliers, items].forEach((l) => l.sort(byName));
  return { categories, subCategories, suppliers, items };
}

export const options = (rows, selected = "", first = null) =>
  (first == null ? "" : `<option value="">${esc(first)}</option>`) +
  rows.map((r) => `<option value="${esc(r.id)}"${r.id === selected ? " selected" : ""}>${esc(nameOf(r))}</option>`).join("");

// Fills a category + sub-category pair; the second follows the first.
export function wireCategoryFilters(catEl, subEl, data, onChange) {
  const subs = () => {
    subEl.innerHTML = options(data().subCategories.filter((s) => s.categoryId === catEl.value), subEl.value, t("su_all_subs"));
    subEl.disabled = !catEl.value;
  };
  catEl.addEventListener("change", () => { subEl.value = ""; subs(); onChange(); });
  subEl.addEventListener("change", onChange);
  return () => { catEl.innerHTML = options(data().categories, catEl.value, t("inventory_filter_all_categories")); subs(); };
}

export function matchesSearch(item, search) {
  const q = search.trim().toLowerCase();
  return !q || [item.nameEn, item.nameAr].some((n) => String(n || "").toLowerCase().includes(q));
}

export function when(ms) {
  if (!ms) return "—";
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Amman", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
  return `<bdi dir="ltr">${p.replace(",", "")}</bdi>`;
}

export const openModal = (id) => { document.getElementById(id).style.display = "flex"; };
export const closeModal = (id) => { document.getElementById(id).style.display = "none"; };
document.addEventListener("click", (e) => { const b = e.target.closest("[data-close]"); if (b) b.closest(".modal-overlay").style.display = "none"; });
