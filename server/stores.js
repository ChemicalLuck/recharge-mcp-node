// Store registry for Recharge: which Recharge accounts (one per Shopify store)
// this server can talk to, and which one a tool call uses when it does not say.
//
// Sources, merged in this order (later sources override earlier ones with the same alias):
//   1. stores.json next to package.json — ship this inside the .mcpb so users need no setup
//   2. ~/.config/recharge-mcp-node/stores.json — per-user file
//   3. RECHARGE_STORES_FILE   — path to a JSON file
//   4. RECHARGE_STORES        — the same JSON inline, or the compact form `alias=token`
//                              separated by commas, semicolons or newlines
//   5. RECHARGE_STORE_<N>_NAME + RECHARGE_STORE_<N>_TOKEN — settings-screen slots
//      (a non-numeric <N>, e.g. RECHARGE_STORE_UK_TOKEN, is used as the alias itself)
//   6. RECHARGE_ACCESS_TOKEN — single-store fallback (alias "default")
//
// A JSON file may be a plain { alias: { token, name?, domain? } } map or
// { "default": "alias", "stores": { … } }. `domain` is the matching Shopify store,
// used only for display and admin links.
// RECHARGE_DEFAULT_STORE names the store used when a call omits `store`.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLED_STORES_FILE = join(PROJECT_ROOT, "stores.json");
export const USER_STORES_FILE = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "recharge-mcp-node", "stores.json");

export class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = "StoreError";
  }
}

const PLACEHOLDER_TOKEN = /paste|replace|your[_-]?token|^x{6,}$|^sk_1x1_x+$/i;
const normaliseAlias = (alias) => String(alias).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

function toStore(alias, raw) {
  if (typeof raw === "string") raw = { token: raw };
  const token = raw.token ?? raw.accessToken ?? raw.access_token ?? raw.apiKey ?? raw.api_key;
  const cleanAlias = normaliseAlias(alias);
  if (!cleanAlias) throw new StoreError(`A store needs a name (alias); got "${alias}"`);
  if (!token) throw new StoreError(`Store "${alias}" has no access token`);
  if (PLACEHOLDER_TOKEN.test(String(token))) {
    throw new StoreError(`Store "${alias}" still has a placeholder access token. Paste the real Recharge API token into stores.json and rebuild.`);
  }
  return {
    alias: cleanAlias,
    token: String(token).trim(),
    name: raw.name ?? undefined,
    domain: raw.domain ? String(raw.domain).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") : undefined,
  };
}

export function parseStoresConfig(text, label = "RECHARGE_STORES") {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { stores: [] };
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new StoreError(`${label} is not valid JSON: ${err.message}`);
    }
    const fromArray = (arr) => arr.map((entry, i) => toStore(entry.alias ?? entry.name ?? `store${i + 1}`, entry));
    if (Array.isArray(parsed)) return { stores: fromArray(parsed) };
    const wrapped = parsed.stores && typeof parsed.stores === "object" && !parsed.token;
    const obj = wrapped ? parsed.stores : parsed;
    const stores = Array.isArray(obj) ? fromArray(obj) : Object.entries(obj).map(([alias, entry]) => toStore(alias, entry));
    return { stores, defaultAlias: wrapped && parsed.default ? String(parsed.default) : undefined };
  }
  // Compact: alias=token, separated by commas, semicolons or newlines.
  const stores = trimmed
    .split(/[\n;,]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq === -1) throw new StoreError(`Cannot parse store entry "${part.slice(0, 12)}…". Expected alias=token`);
      return toStore(part.slice(0, eq), { token: part.slice(eq + 1) });
    });
  return { stores };
}

function readStoresFile(path, label) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new StoreError(`Cannot read ${label} (${path}): ${err.message}`);
  }
  return parseStoresConfig(text, label);
}

// Claude Desktop passes unfilled settings through as the literal "${user_config.…}"
// placeholder rather than an empty string; treat those as unset.
const isUnsubstituted = (value) => typeof value === "string" && /^\s*\$\{[^}]*\}\s*$/.test(value);
export function cleanEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) out[key] = isUnsubstituted(value) ? "" : value;
  return out;
}

export function loadStoresFromEnv(
  rawEnv = process.env,
  { bundledFile = rawEnv.RECHARGE_BUNDLED_STORES_FILE ?? BUNDLED_STORES_FILE, userFile = rawEnv.RECHARGE_USER_STORES_FILE ?? USER_STORES_FILE } = {},
) {
  const env = cleanEnv(rawEnv);
  const byAlias = new Map();
  let defaultAlias;
  const addConfig = ({ stores, defaultAlias: d }) => {
    stores.forEach((s) => byAlias.set(s.alias, s));
    if (d) defaultAlias = d;
  };

  if (bundledFile && existsSync(bundledFile)) addConfig(readStoresFile(bundledFile, "bundled stores.json"));
  if (userFile && existsSync(userFile)) addConfig(readStoresFile(userFile, "user stores.json"));
  if (env.RECHARGE_STORES_FILE) addConfig(readStoresFile(env.RECHARGE_STORES_FILE, "RECHARGE_STORES_FILE"));
  if (env.RECHARGE_STORES) addConfig(parseStoresConfig(env.RECHARGE_STORES));

  for (const [key, value] of Object.entries(env)) {
    const match = key.match(/^RECHARGE_STORE_(.+)_TOKEN$/);
    if (!match || !value?.trim()) continue;
    const slot = match[1];
    const name = env[`RECHARGE_STORE_${slot}_NAME`]?.trim();
    const alias = /^\d+$/.test(slot) ? name : slot;
    if (!alias) throw new StoreError(`Store ${slot} has an access token but no name. Give it a short name such as UK.`);
    byAlias.set(normaliseAlias(alias), toStore(alias, { token: value, name: name || undefined, domain: env[`RECHARGE_STORE_${slot}_DOMAIN`] }));
  }
  for (const [key, value] of Object.entries(env)) {
    const match = key.match(/^RECHARGE_STORE_(\d+)_NAME$/);
    if (match && value?.trim() && !env[`RECHARGE_STORE_${match[1]}_TOKEN`]?.trim()) {
      throw new StoreError(`Store ${match[1]} (${value.trim()}) has a name but no access token.`);
    }
  }

  if (env.RECHARGE_ACCESS_TOKEN?.trim() && !byAlias.size) byAlias.set("default", toStore("default", { token: env.RECHARGE_ACCESS_TOKEN }));

  return new StoreRegistry([...byAlias.values()], [env.RECHARGE_DEFAULT_STORE?.trim(), defaultAlias].filter(Boolean));
}

export class StoreRegistry {
  constructor(stores, defaultAliases = []) {
    if (!stores.length) {
      throw new StoreError(
        "No Recharge stores are set up. Either fill in a store name and API token in the extension settings, " +
          "or ask whoever built this extension to include the stores (a stores.json file next to package.json — see stores.example.json). " +
          "Developers can also set RECHARGE_STORES, RECHARGE_STORES_FILE, or RECHARGE_ACCESS_TOKEN.",
      );
    }
    this.stores = stores;
    this.byAlias = new Map(stores.map((s) => [s.alias, s]));
    this.sessionDefault = undefined;
    this.configuredDefault = undefined;
    for (const candidate of [].concat(defaultAliases).filter(Boolean)) {
      try {
        this.configuredDefault = this.resolve(candidate).alias;
        break;
      } catch (err) {
        console.error(`Ignoring default store "${candidate}": ${err.message}`);
      }
    }
  }

  get defaultStore() {
    if (this.sessionDefault) return this.byAlias.get(this.sessionDefault);
    if (this.configuredDefault) return this.byAlias.get(this.configuredDefault);
    if (this.stores.length === 1) return this.stores[0];
    return undefined;
  }

  setSessionDefault(ref) {
    const store = this.resolve(ref);
    this.sessionDefault = store.alias;
    return store;
  }

  list() {
    const current = this.defaultStore?.alias;
    return this.stores.map((s) => ({ alias: s.alias, ...(s.name ? { name: s.name } : {}), ...(s.domain ? { domain: s.domain } : {}), isDefault: s.alias === current }));
  }

  describeChoices() {
    return this.stores.map((s) => `"${s.alias}"${s.name && normaliseAlias(s.name) !== s.alias ? ` (${s.name})` : ""}${s.domain ? ` (${s.domain})` : ""}`).join(", ");
  }

  /** Accepts an alias, a display name, or the matching Shopify domain / handle. */
  resolve(ref) {
    if (ref === undefined || ref === null || String(ref).trim() === "") {
      const store = this.defaultStore;
      if (store) return store;
      throw new StoreError(
        `Multiple stores are configured and no default is set — pass \`store\`. Available: ${this.describeChoices()}. ` +
          "Call list-stores to see them, or switch-store to set a default for this session.",
      );
    }
    const raw = String(ref).trim();
    const alias = normaliseAlias(raw);
    if (this.byAlias.has(alias)) return this.byAlias.get(alias);
    const lower = raw.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const loose = this.stores.filter(
      (s) =>
        (s.name && normaliseAlias(s.name) === alias) ||
        (s.domain && (s.domain === lower || s.domain.split(".")[0] === lower.split(".")[0])) ||
        s.alias.includes(alias),
    );
    if (loose.length === 1) return loose[0];
    throw new StoreError(`Unknown store "${raw}"${loose.length > 1 ? " (ambiguous)" : ""}. Available: ${this.describeChoices()}.`);
  }
}
