// Hosted (Vercel) HTTP entry: API-token auth, tool access, and no state shared between requests.
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHttpHandler } from "../server/http.js";

const baseEnv = {
  RECHARGE_BUNDLED_STORES_FILE: join(tmpdir(), "nope-bundled.json"),
  RECHARGE_USER_STORES_FILE: join(tmpdir(), "nope-user.json"),
  RECHARGE_STORE_UK_TOKEN: "sk_secret_uk",
  RECHARGE_STORE_UK_DOMAIN: "frictionfreeshaving.myshopify.com",
  RECHARGE_STORE_MEN_TOKEN: "sk_secret_men",
  RECHARGE_STORE_MEN_NAME: "LAZYFELLA",
  MCP_API_TOKEN: "tok-alpha, tok-beta",
};

let id = 0;
async function rpc(handler, { method, params = {}, auth, query = "" }) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (auth) headers.authorization = auth;
  const res = await handler(
    new Request(`https://recharge-mcp.example.vercel.app/api/mcp${query}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    }),
  );
  const text = await res.text();
  // Streamable HTTP may answer as SSE; take the last data frame.
  const frames = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  let body;
  try {
    body = JSON.parse(frames.at(-1) ?? text);
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}
const callTool = (handler, name, args, auth = "Bearer tok-alpha") => rpc(handler, { method: "tools/call", params: { name, arguments: args }, auth });
const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "http-check", version: "0" } };

// ─── Auth ───────────────────────────────────────────────────────────────────
{
  const noToken = createHttpHandler({ ...baseEnv, MCP_API_TOKEN: "" });
  const res = await rpc(noToken, { method: "initialize", params: INIT, auth: "Bearer anything" });
  assert.equal(res.status, 503, "fails closed when MCP_API_TOKEN is not set");
  assert.match(res.text, /MCP_API_TOKEN/);
  console.log("✓ refuses every request when no API token is configured");

  const handler = createHttpHandler(baseEnv);
  for (const auth of [undefined, "Bearer wrong", "tok-alpha", "Basic tok-alpha"]) {
    const r = await rpc(handler, { method: "tools/list", auth });
    assert.equal(r.status, 401, `rejected: ${auth}`);
    assert.doesNotMatch(r.text, /list-stores/);
  }
  assert.equal((await rpc(handler, { method: "tools/list", query: "?key=wrong" })).status, 401);
  console.log("✓ missing or wrong token → 401, nothing served");

  const viaHeader = await rpc(handler, { method: "initialize", params: INIT, auth: "Bearer tok-alpha" });
  assert.equal(viaHeader.status, 200, viaHeader.text);
  assert.equal(viaHeader.body.result.serverInfo.name, "recharge-mcp-node");
  assert.match(viaHeader.body.result.instructions, /pass `store` on every call/, "hosted instructions say switch-store cannot persist");
  assert.equal((await rpc(handler, { method: "initialize", params: INIT, auth: "Bearer tok-beta" })).status, 200, "any of the comma-separated tokens works");
  assert.equal((await rpc(handler, { method: "initialize", params: INIT, query: "?key=tok-alpha" })).status, 200, "token accepted as ?key=");
  console.log("✓ token accepted as Bearer header or ?key=; several tokens allowed");
}

// ─── Tools over HTTP ────────────────────────────────────────────────────────
{
  const handler = createHttpHandler(baseEnv);
  const list = await rpc(handler, { method: "tools/list", auth: "Bearer tok-alpha" });
  assert.equal(list.status, 200, list.text);
  const names = list.body.result.tools.map((t) => t.name);
  for (const n of ["list-stores", "switch-store", "v2_subscription_list", "bulk_run", "subscription_bulk_cancel"]) assert.ok(names.includes(n), n);
  console.log(`✓ tools/list serves ${names.length} tools`);

  const stores = await callTool(handler, "list-stores", {});
  const payload = JSON.parse(stores.body.result.content[0].text);
  assert.deepEqual(payload.stores.map((s) => s.alias).sort(), ["men", "uk"]);
  assert.doesNotMatch(stores.text, /sk_secret/, "API tokens never returned");
  console.log("✓ list-stores reads stores from env and never returns tokens");

  // switch-store must not change the default for later requests (the process is shared by every user).
  const sw = await callTool(handler, "switch-store", { store: "uk" });
  assert.match(sw.body.result.content[0].text, /pass `store`/i, "hosted switch-store explains it cannot persist");
  const after = await callTool(handler, "v2_subscription_list", {});
  assert.equal(after.body.result.isError, true);
  assert.match(after.body.result.content[0].text, /no default is set/, "no default leaked from the earlier request");
  console.log("✓ switch-store does not leak a default into later requests");
}

// ─── Bad store config is reported, not a crash ──────────────────────────────
{
  const handler = createHttpHandler({ ...baseEnv, RECHARGE_STORE_UK_TOKEN: "PASTE_RECHARGE_API_TOKEN_HERE" });
  const r = await rpc(handler, { method: "tools/list", auth: "Bearer tok-alpha" });
  assert.equal(r.status, 500);
  assert.match(r.text, /placeholder/);
  assert.equal((await rpc(handler, { method: "tools/list" })).status, 401, "config errors are only shown to authenticated callers");
  console.log("✓ store config errors returned as 500 to authenticated callers only");
}

console.log("\nhttp check passed");
