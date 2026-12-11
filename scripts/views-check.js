// Builds every MCP App view and syntax-checks the inlined script. Run by `npm test`.
import vm from "node:vm";
import { listViews, buildView } from "../server/ui/index.js";

let bad = 0;
for (const name of listViews()) {
  const html = buildView(name);
  const js = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  try {
    if (!js) throw new Error("no script block");
    new vm.Script(js, { filename: `${name}.html` });
    if (/\bexport\s*\{/.test(js)) throw new Error("SDK export statement left in bundle");
    if (!/function render\(/.test(js)) throw new Error("view does not define render(data)");
    console.log(`✓ view ${name} (${(html.length / 1024).toFixed(0)} KB)`);
  } catch (err) {
    bad++;
    console.log(`✗ view ${name}: ${err.message}`);
  }
}
if (bad) {
  console.error(`${bad} view(s) failed`);
  process.exit(1);
}
