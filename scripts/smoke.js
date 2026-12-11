// Boots the server over stdio with fake stores and checks store routing, tool
// registration and the widget wiring without touching Recharge. Run with `npm test`.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { loadStoresFromEnv, parseStoresConfig } from "../server/stores.js";
import { clientsFor } from "../server/client.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "recharge-mcp-smoke-"));
const none = { bundledFile: join(scratch, "missing.json"), userFile: join(scratch, "missing.json") };

// ─── Store registry ──────────────────────────────────────────────────────────
{
  const bundled = join(scratch, "stores.json");
  writeFileSync(bundled, JSON.stringify({ default: "eu", stores: { UK: { token: "sk_1x1_uk", domain: "frictionfreeshaving.myshopify.com" }, EU: { token: "sk_1x1_eu" } } }));
  const reg = loadStoresFromEnv({}, { bundledFile: bundled, userFile: none.userFile });
  assert.deepEqual(reg.list().map((s) => s.alias), ["uk", "eu"]);
  assert.equal(reg.defaultStore.alias, "eu");
  assert.equal(reg.resolve("frictionfreeshaving").alias, "uk", "resolves by Shopify domain handle");
  console.log("✓ bundled stores.json loads with default; domain resolves to alias");

  const slots = loadStoresFromEnv({ RECHARGE_STORE_1_NAME: "UK", RECHARGE_STORE_1_TOKEN: "t1", RECHARGE_STORE_2_NAME: "", RECHARGE_STORE_2_TOKEN: "", RECHARGE_STORE_3_NAME: "LAZYFELLA", RECHARGE_STORE_3_TOKEN: "t3", RECHARGE_DEFAULT_STORE: "UK" }, none);
  assert.deepEqual(slots.list().map((s) => `${s.alias}:${s.name}`), ["uk:UK", "lazyfella:LAZYFELLA"]);
  assert.equal(slots.defaultStore.alias, "uk");
  assert.throws(() => loadStoresFromEnv({ RECHARGE_STORE_1_TOKEN: "t1" }, none), /has an access token but no name/);
  assert.throws(() => loadStoresFromEnv({ RECHARGE_STORE_1_NAME: "UK" }, none), /has a name but no access token/);
  assert.throws(() => loadStoresFromEnv({}, none), /No Recharge stores are set up/);
  assert.throws(() => parseStoresConfig(JSON.stringify({ uk: { token: "PASTE_RECHARGE_API_TOKEN_HERE" } })), /placeholder/);
  assert.equal(loadStoresFromEnv({ RECHARGE_ACCESS_TOKEN: "legacy" }, none).defaultStore.alias, "default", "single-token fallback");
  assert.equal(parseStoresConfig("uk=abc, eu=def").stores.length, 2);
  // Claude Desktop passes blank settings through as literal "${user_config.…}" placeholders
  const placeholders = loadStoresFromEnv({ RECHARGE_STORE_1_NAME: "UK", RECHARGE_STORE_1_TOKEN: "t1", RECHARGE_STORE_2_NAME: "${user_config.store_2_name}", RECHARGE_STORE_2_TOKEN: "${user_config.store_2_token}", RECHARGE_STORES: "${user_config.stores}" }, none);
  assert.deepEqual(placeholders.list().map((s) => s.alias), ["uk"], "unsubstituted placeholders are ignored");
  console.log("✓ unfilled settings-screen placeholders are treated as blank");
  console.log("✓ settings slots, compact form, legacy token, and error messages");
}

// ─── Single-page pagination wrapper ──────────────────────────────────────────
{
  const { page, all } = clientsFor({ alias: "t", token: "sk_test" });
  const calls = [];
  page.client._request = async (method, url, query) => { calls.push({ method, url, query }); return { headers: new Map([["link", '<https://api.rechargeapps.com/charges?page_info=abc123&limit=2>; rel="next"']]) }; };
  page.client._extractData = async () => ({ subscriptions: [{ id: 1 }, { id: 2 }], next_cursor: "abc", previous_cursor: null });
  const v2 = await page.v2.subscription.list({ limit: "2" });
  assert.deepEqual(v2.subscriptions.map((s) => s.id), [1, 2]);
  assert.equal(v2.next_cursor, "abc");
  assert.equal(v2.next_page, undefined);
  assert.match(v2.page_note, /query\.cursor = "abc"/);
  page.client._extractData = async () => ({ charges: [{ id: 9 }] });
  const v1 = await page.v1.charge.list({ page: "2" });
  assert.equal(v1.next_page_info, "abc123", "v1 page_info cursor parsed from Link header");
  assert.match(v1.page_note, /query\.page_info = "abc123"/);
  assert.equal(calls.length, 2, "one request per list call");
  assert.notEqual(all.client.paginate, page.client.paginate, "all-pages client keeps the library's pagination");
  page.client._setVersion("2021-11");
  assert.equal(page.client._headers["X-Recharge-Version"], "2021-11", "real Recharge version header is sent");
  assert.equal(all.client._headers["X-Recharge-Version"], "2021-01", "clients start on v1 until a v2 resource sets the version");
  console.log("✓ list tools fetch one page and report next_cursor / next_page");
}

// ─── Server over stdio ───────────────────────────────────────────────────────
const env = { ...process.env, RECHARGE_BUNDLED_STORES_FILE: none.bundledFile, RECHARGE_USER_STORES_FILE: none.userFile, RECHARGE_STORES: "uk=sk_fake_uk, eu=sk_fake_eu", RECHARGE_STORES_FILE: "", RECHARGE_DEFAULT_STORE: "", RECHARGE_ACCESS_TOKEN: "" };
const child = spawn(process.execPath, [join(root, "server/index.js")], { env, stdio: ["pipe", "pipe", "inherit"] });
let buffer = ""; const pending = new Map(); let nextId = 1;
child.stdout.on("data", (chunk) => { buffer += chunk; let idx; while ((idx = buffer.indexOf("\n")) !== -1) { const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1); if (!line) continue; const msg = JSON.parse(line); if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } } });
const request = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
const call = async (name, args = {}) => { const res = await request("tools/call", { name, arguments: args }); if (res.error) throw new Error(`${name}: ${res.error.message}`); const text = res.result.content?.[0]?.text ?? ""; let json; try { json = JSON.parse(text); } catch {} return { isError: !!res.result.isError, text, json, structured: res.result.structuredContent }; };

try {
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  assert.equal(init.result.serverInfo.name, "recharge-mcp-node");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const tools = (await request("tools/list", {})).result.tools;
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.ok(tools.length >= 212, `tool count ${tools.length}`);
  assert.ok(tools.filter((t) => t.name.startsWith("v")).every((t) => t.inputSchema.properties.store), "every API tool has `store`");
  assert.ok(tools.filter((t) => t.name.endsWith("_list")).every((t) => t.inputSchema.properties.all_pages), "list tools have `all_pages`");
  assert.ok(!byName.v2_charge_get.inputSchema.properties.all_pages);
  assert.equal(byName.v2_subscription_list._meta.ui.resourceUri, "ui://recharge-mcp-node/subscriptions.html");
  assert.equal(byName.v2_charge_skip._meta.ui.resourceUri, "ui://recharge-mcp-node/charge.html");
  assert.equal(byName.v2_order_list._meta.ui.resourceUri, "ui://recharge-mcp-node/charges.html");
  assert.equal(byName.v1_shop_get._meta.ui.resourceUri, "ui://recharge-mcp-node/store.html");
  assert.equal(byName.v2_webhook_list._meta.ui.resourceUri, "ui://recharge-mcp-node/records.html");
  assert.equal(byName.v2_address_get._meta.ui.resourceUri, "ui://recharge-mcp-node/record.html");
  assert.ok(!byName.v1_customer_count._meta?.ui && !byName.v2_webhook_delete._meta?.ui, "count/delete tools have no widget");
  const widgets = tools.filter((t) => t._meta?.ui).length;
  const resources = (await request("resources/list", {})).result.resources.filter((r) => r.uri.startsWith("ui://recharge-mcp-node/"));
  assert.equal(resources.length, 11);
  const read = (await request("resources/read", { uri: "ui://recharge-mcp-node/subscriptions.html" })).result.contents[0];
  assert.equal(read.mimeType, "text/html;profile=mcp-app");
  assert.ok(read.text.includes("function render("));
  console.log(`✓ ${tools.length} tools (${widgets} with widgets), 11 views listed and readable`);

  assert.ok(byName.v2_subscription_list.inputSchema.properties.fields && byName.v2_subscription_list.inputSchema.properties.max_items, "list tools take fields / max_items");
  assert.ok(byName.v1_subscription_bulk_create.inputSchema.required.includes("address_id"), "v1 subscription bulk tools are address-scoped");
  assert.ok(byName.v2_plan_bulk_update.inputSchema.required.includes("external_product_id"), "v2 plan bulk tools are product-scoped");
  for (const name of ["bulk_run", "async_batch_run", "async_batch_status", "subscription_bulk_cancel", "subscription_bulk_delete"]) assert.equal(byName[name]._meta.ui.resourceUri, "ui://recharge-mcp-node/bulk.html", `${name} has the bulk widget`);
  const dry = await call("bulk_run", { store: "uk", tool: "v2_charge_skip", items: [{ charge_id: 1, body: { purchase_item_ids: [5] } }, { charge_id: 2 }], defaults: { body: { purchase_item_ids: [9] } }, dry_run: true });
  assert.equal(dry.isError, false, dry.text);
  assert.equal(dry.structured.total, 2); assert.equal(dry.structured.dry_run, true); assert.equal(dry.structured._store.alias, "uk");
  assert.deepEqual(dry.structured.results[0].input.body, { purchase_item_ids: [5] }, "item body wins over defaults");
  assert.deepEqual(dry.structured.results[1].input.body, { purchase_item_ids: [9] }, "defaults fill missing body");
  const invalid = await call("bulk_run", { store: "uk", tool: "v2_charge_skip", items: [{ charge_id: "abc" }], dry_run: true });
  assert.equal(invalid.isError, true); assert.match(invalid.text, /1 of 1 items are not valid/);
  const wrongTool = await call("bulk_run", { store: "uk", tool: "v2_subscription_list", items: [{}] });
  assert.equal(wrongTool.isError, true); assert.match(wrongTool.text, /cannot wrap/);
  const noTool = await call("bulk_run", { store: "uk", tool: "nope", items: [{}] });
  assert.equal(noTool.isError, true); assert.match(noTool.text, /Unknown tool/);
  console.log("✓ bulk_run validates tool and items, merges defaults, dry-runs without calling Recharge");
  assert.ok(byName.subscription_bulk_cancel.inputSchema.required.includes("cancellation_reason"));
  assert.ok(!(byName.subscription_bulk_delete.inputSchema.required ?? []).includes("confirm"), "confirm is optional so calls default to a preview");
  const noSel = await call("subscription_bulk_cancel", { store: "uk", cancellation_reason: "x" });
  assert.equal(noSel.isError, true); assert.match(noSel.text, /subscription_ids, or a query/);
  const noSel2 = await call("subscription_bulk_delete", { store: "uk", query: {} });
  assert.equal(noSel2.isError, true); assert.match(noSel2.text, /subscription_ids, or a query/);
  console.log("✓ subscription_bulk_cancel / _delete refuse to run without a selection");

  const stores = await call("list-stores");
  assert.deepEqual(stores.structured.stores.map((s) => s.alias), ["uk", "eu"]);
  assert.equal(stores.structured.default, null);
  const noStore = await call("v2_subscription_list", {});
  assert.equal(noStore.isError, true); assert.match(noStore.text, /pass `store`/); assert.match(noStore.text, /"uk"/);
  const unknown = await call("v2_customer_get", { store: "us", customer_id: 1 });
  assert.equal(unknown.isError, true); assert.match(unknown.text, /Unknown store "us"/);
  console.log("✓ list-stores, missing-store and unknown-store handling");

  if (process.env.SMOKE_NETWORK !== "0") {
    const bad = await call("v2_store_get", { store: "uk" });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /Recharge API error \(uk\) HTTP 401/);
    console.log("✓ fake token: error is attributed to the store with the HTTP status");
    const run = await call("bulk_run", { store: "uk", tool: "v2_subscription_get", items: [{ subscription_id: 1 }, { subscription_id: 2 }], concurrency: 2 });
    assert.equal(run.isError, false, run.text);
    assert.deepEqual([run.structured.total, run.structured.succeeded, run.structured.failed], [2, 0, 2]);
    assert.match(run.structured.results[1].error ?? "", /HTTP 401/, JSON.stringify(run.structured.results));
    assert.deepEqual(run.structured.results[1].input, { subscription_id: 2 });
    assert.equal(run.structured.results[1].http_status, 401);
    console.log("✓ bulk_run reports each failed item with its reason instead of aborting");
    const preview = await call("subscription_bulk_delete", { store: "uk", subscription_ids: [1] });
    assert.equal(preview.isError, true); assert.match(preview.text, /HTTP 401/);
    console.log("✓ subscription_bulk_delete looks the subscriptions up before doing anything");
  }
  console.log("\nsmoke test passed");
} catch (err) {
  console.error("\nsmoke test FAILED:", err); process.exitCode = 1;
} finally { child.kill(); }
