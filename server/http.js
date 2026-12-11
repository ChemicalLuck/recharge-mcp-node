// Hosted entry: serves the MCP server over Streamable HTTP (e.g. as a Vercel function).
//
// Every request must carry one of the API tokens in MCP_API_TOKEN (comma-separated, so
// tokens can be rotated or given out per person), either as `Authorization: Bearer <token>`
// or as `?key=<token>` for clients that can only be given a URL. With no MCP_API_TOKEN set,
// every request is refused.
import { createHash, timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { loadStoresFromEnv, StoreError } from "./stores.js";
import { createServer } from "./app.js";

const digest = (value) => createHash("sha256").update(value).digest();

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function presentedToken(request) {
  const auth = request.headers.get("authorization") ?? "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  return new URL(request.url).searchParams.get("key")?.trim() || undefined;
}

/** Returns `(request: Request) => Promise<Response>`. `env` defaults to process.env. */
export function createHttpHandler(env = process.env) {
  const allowed = String(env.MCP_API_TOKEN ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .map(digest);

  // Built on the first authenticated request and reused while the instance stays warm.
  let mcp;
  const init = () => {
    if (mcp) return mcp;
    const registry = loadStoresFromEnv(env);
    mcp = createMcpHandler(
      // Fresh server per request over a per-request view of the registry, so nothing one caller does leaks to another.
      () => createServer({ registry: Object.create(registry), hosted: true }),
      { onerror: (err) => console.error(err) },
    );
    return mcp;
  };

  return async (request) => {
    if (!allowed.length) {
      return json(503, { error: "This server has no API token configured. Set MCP_API_TOKEN to enable it." });
    }
    const token = presentedToken(request);
    const ok = token !== undefined && allowed.some((d) => timingSafeEqual(d, digest(token)));
    if (!ok) return json(401, { error: "Missing or invalid API token." }, { "www-authenticate": 'Bearer realm="recharge-mcp"' });

    let handler;
    try {
      handler = init();
    } catch (err) {
      return json(500, { error: err instanceof StoreError ? err.message : `Server failed to start: ${err.message}` });
    }
    return handler.fetch(request);
  };
}
