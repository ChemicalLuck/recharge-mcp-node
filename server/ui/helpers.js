// Shared browser helpers for the views (inlined into each widget).
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "html") el.innerHTML = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  const add = (kid) => {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) kid.forEach(add);
    else el.append(kid instanceof Node ? kid : String(kid));
  };
  kids.forEach(add);
  return el;
}

let hostLocale = navigator.language || "en-GB";
let hostTimeZone;

function money(amount, currency) {
  if (amount === null || amount === undefined || amount === "") return "—";
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  try {
    return new Intl.NumberFormat(hostLocale, { style: "currency", currency: currency || "GBP" }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency ?? ""}`.trim();
  }
}
const moneyBag = (set) => (set && set.shopMoney ? money(set.shopMoney.amount, set.shopMoney.currencyCode) : "—");
const num = (n) => (n === null || n === undefined ? "—" : new Intl.NumberFormat(hostLocale).format(Number(n)));
function fmtDate(iso, opts) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat(hostLocale, opts ?? { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: hostTimeZone }).format(d);
}
const fmtDay = (iso) => fmtDate(iso, { day: "numeric", month: "short", year: "numeric" });
const numericId = (gid) => String(gid ?? "").split("/").pop();
const titleCase = (s) => String(s ?? "").toLowerCase().replace(/_/g, " ");

function tone(status) {
  const s = String(status ?? "").toUpperCase();
  if (/^(ACTIVE|PAID|FULFILLED|SUCCESS|DELIVERED|ENABLED|SUBSCRIBED|READY|VALID|PROCESSED|ONETIME)$/.test(s)) return "success";
  if (/^(DRAFT|PENDING|UNFULFILLED|AUTHORIZED|PARTIALLY_PAID|PARTIALLY_FULFILLED|SCHEDULED|ON_HOLD|IN_PROGRESS|INVITED|NOT_SUBSCRIBED|QUEUED|SKIPPED|PAUSED|RETRY|DUNNING)$/.test(s)) return "warning";
  if (/^(ARCHIVED|REFUNDED|PARTIALLY_REFUNDED|VOIDED|CANCELLED|CANCELED|FAILURE|ERROR|DISABLED|DECLINED|EXPIRED|INVALID|FAILED)$/.test(s)) return "danger";
  if (/^(UNLISTED|OPEN|RESTOCKED|IN_TRANSIT|OUT_FOR_DELIVERY|REQUEST_DECLINED|RECURRING|CHECKOUT|PREPAID)$/.test(s)) return "info";
  return "";
}
const chip = (text, t) => (text ? h("span", { class: `chip${(t ?? tone(text)) ? ` chip-${t ?? tone(text)}` : ""}` }, titleCase(text)) : null);

function img(url, alt, size, cls) {
  if (!url) return h("div", { class: `noimg ${cls ?? ""}` }, "No image");
  const sized = /cdn\.shopify\.com/.test(url) ? `${url}${url.includes("?") ? "&" : "?"}width=${size ?? 400}` : url;
  return h("img", { src: sized, alt: alt ?? "", loading: "lazy", class: cls });
}

function storeBadge(store) {
  if (!store) return null;
  return h("span", { class: "store", title: store.domain || store.name || "" }, h("b", null, store.alias), h("span", null, store.domain || store.name || "Recharge"));
}

/** Recharge wraps single records ({ subscription: {…} }); return the inner record. */
function unwrap(data, keys) {
  for (const k of [].concat(keys)) if (data && data[k] && typeof data[k] === "object") return data[k];
  const entries = Object.entries(data || {}).filter(([k, v]) => k !== "_store" && v && typeof v === "object" && !Array.isArray(v));
  return entries.length === 1 ? entries[0][1] : data;
}
/** First array in a list response, with its key. */
function firstList(data, keys) {
  for (const k of [].concat(keys || [])) if (Array.isArray(data && data[k])) return { key: k, items: data[k] };
  const entry = Object.entries(data || {}).find(([k, v]) => k !== "_store" && Array.isArray(v));
  return entry ? { key: entry[0], items: entry[1] } : { key: undefined, items: [] };
}
const rechargeAdmin = (path, store) => `${store && store.adminUrl ? store.adminUrl.replace(/\/$/, "") : "https://admin.rechargeapps.com"}/${path}`;
function head(store, title, subtitle, right) {
  return h(
    "div",
    { class: "head" },
    h("div", { class: "stack", style: { gap: "2px" } }, h("h1", null, title), subtitle ? h("p", { class: "muted small" }, subtitle) : null),
    h("div", { class: "row" }, right, storeBadge(store)),
  );
}
const empty = (msg) => h("div", { class: "empty" }, msg);
const banner = (text, t) => (text ? h("div", { class: `banner banner-${t ?? "success"}` }, text) : null);

const adminUrl = (store, path) => (store && store.adminUrl ? `${store.adminUrl}/${path}` : null);

/** Merchant-authored HTML (descriptions) with scripts and handlers stripped. */
function sanitize(html) {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
  doc.querySelectorAll("script, style, iframe, object, embed, link, meta").forEach((n) => n.remove());
  doc.querySelectorAll("*").forEach((n) => {
    for (const a of [...n.attributes]) {
      if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) n.removeAttribute(a.name);
    }
  });
  return doc.body.firstElementChild ? doc.body.firstElementChild.innerHTML : "";
}

// Host interactions (no-ops when running outside a host, e.g. in tests)
let app; // assigned by boot
let lastArgs = {};
async function openLink(url) {
  if (!url) return;
  if (app) {
    try {
      await app.openLink({ url });
      return;
    } catch {}
  }
  window.open(url, "_blank", "noopener");
}
async function ask(text) {
  if (!app) return;
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
  } catch (err) {
    console.error("sendMessage failed", err);
  }
}
async function callTool(name, args) {
  if (!app) throw new Error("Not connected to a host");
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) throw new Error((result.content ?? []).map((c) => c.text).join("\n") || "Tool call failed");
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content ?? []).find((c) => c.type === "text");
  return text ? JSON.parse(text.text) : {};
}
const linkBtn = (label, url, cls) => (url ? h("button", { class: cls ?? "btn-ghost", onclick: () => openLink(url) }, label) : null);
const askBtn = (label, text, cls) => (app ? h("button", { class: cls ?? "", onclick: () => ask(text) }, label) : null);

/**
 * Button that fetches the next page and calls onMore(newData). Recharge v2 pages
 * by `cursor`, v1 by `page`; both arrive on the result as next_cursor / next_page.
 */
function loadMoreButton(toolName, data, onMore) {
  if (!app || (!data.next_cursor && !data.next_page && !data.next_page_info)) return null;
  const btn = h("button", null, "Load more");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Loading…";
    try {
      const query = { ...(lastArgs.query || {}) };
      if (data.next_cursor) query.cursor = data.next_cursor;
      else if (data.next_page_info) query.page_info = data.next_page_info;
      else query.page = String(data.next_page);
      const more = await callTool(toolName, { ...lastArgs, store: data._store && data._store.alias, query });
      onMore(more);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = `Load more (failed: ${err.message.slice(0, 80)})`;
    }
  });
  return h("div", { class: "footer" }, btn);
}

const root = () => document.getElementById("root");
function mount(...nodes) {
  const r = root();
  r.replaceChildren();
  const add = (n) => {
    if (!n) return;
    if (Array.isArray(n)) n.forEach(add);
    else r.append(n);
  };
  nodes.forEach(add);
}
function renderError(message) {
  mount(h("div", { class: "banner banner-danger" }, message));
}
