// MCP Apps views: single-file HTML widgets that Claude renders inline for the
// main tools. Each view is `views/<name>.html` (style + markup + a script that
// defines `render(data)`); this module inlines the MCP Apps browser SDK plus the
// shared helpers and boot code so no build step is needed.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export const VIEW_URI_PREFIX = "ui://recharge-mcp-node/";
export const viewUri = (name) => `${VIEW_URI_PREFIX}${name}.html`;

// Image hosts the widgets load from. Recharge line items carry Shopify CDN image URLs.
const RESOURCE_DOMAINS = ["https://cdn.shopify.com", "https://*.shopifycdn.com", "https://*.myshopify.com"];

/**
 * The SDK ships as an ES module bundle ending in a single `export{…}` statement.
 * Rewrite that into consts so the whole thing can live inside one classic
 * <script>, which every host (and jsdom, for tests) can run.
 */
function inlineSdk(source) {
  const start = source.lastIndexOf("export{");
  const end = source.lastIndexOf("}");
  if (start === -1 || end < start) throw new Error("Unexpected MCP Apps SDK bundle shape: no trailing export statement");
  const entries = source
    .slice(start + "export{".length, end)
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      const m = e.match(/^(\S+)\s+as\s+(\S+)$/);
      return m ? `${m[2]}:${m[1]}` : `${e}:${e}`;
    });
  // The bundle gets its own function scope so its minified identifiers cannot
  // collide with the helpers and view code that follow it.
  return `const __McpApps=(function(){\n${source.slice(0, start)}\nreturn {${entries.join(",")}};\n})();\nconst {App,applyHostStyleVariables,applyDocumentTheme,applyHostFonts}=__McpApps;\n`;
}

let sdkCache;
function sdk() {
  if (!sdkCache) sdkCache = inlineSdk(readFileSync(require.resolve("@modelcontextprotocol/ext-apps/app-with-deps"), "utf8"));
  return sdkCache;
}

const read = (rel) => readFileSync(join(here, rel), "utf8");

/** Split a view file into its markup and its script. */
function parseView(source) {
  const match = source.match(/<script>([\s\S]*?)<\/script>\s*$/);
  if (!match) throw new Error("View must end with a <script> block defining render(data)");
  return { body: source.slice(0, match.index), script: match[1] };
}

const htmlCache = new Map();
export function buildView(name) {
  if (htmlCache.has(name)) return htmlCache.get(name);
  const { body, script } = parseView(read(`views/${name}.html`));
  const title = (body.match(/<!--\s*title:\s*(.*?)\s*-->/) ?? [])[1] ?? `Shopify ${name}`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
${read("base.css")}
</style>
</head>
<body>
${body}
<script>
(function () {
"use strict";
${sdk()}
${read("helpers.js")}
${script}
${read("boot.js")}
})();
</script>
</body>
</html>`;
  htmlCache.set(name, html);
  return html;
}

export function listViews() {
  return readdirSync(join(here, "views"))
    .filter((f) => f.endsWith(".html"))
    .map((f) => basename(f, ".html"));
}

export function registerViews(server) {
  for (const name of listViews()) {
    const uri = viewUri(name);
    registerAppResource(
      server,
      `Recharge ${name} view`,
      uri,
      {
        description: `Inline widget for the ${name} tools`,
        _meta: { ui: { csp: { resourceDomains: RESOURCE_DOMAINS }, prefersBorder: true } },
      },
      async () => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: buildView(name) }] }),
    );
  }
}
