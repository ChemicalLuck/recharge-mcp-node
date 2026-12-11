// Bumps the patch version in package.json, manifest.json and the server's
// version strings. Claude Desktop refuses to install a bundle unless its
// version is higher than the one already installed, so `npm run build` runs this first.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = join(root, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const [major, minor, patch] = pkg.version.split(".").map(Number);
const next = process.argv[2] && /^\d+\.\d+\.\d+$/.test(process.argv[2]) ? process.argv[2] : `${major}.${minor}.${patch + 1}`;

pkg.version = next;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

const manifestPath = join(root, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.version = next;
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

for (const rel of ["server/index.js", "server/client.js", "server/ui/boot.js"]) {
  const file = join(root, rel);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  const updated = text.replace(/version: "\d+\.\d+\.\d+"/g, `version: "${next}"`).replace(/mcp-node\/\d+\.\d+\.\d+/g, (m) => m.replace(/\d+\.\d+\.\d+/, next));
  if (updated !== text) writeFileSync(file, updated);
}
console.log(`version ${pkg.version === next ? "" : ""}→ ${next}`);
