# recharge-mcp-node

An MCP server for the [Recharge](https://rechargepayments.com/) subscription commerce API that works across **any number of stores**. It exposes both v1 (2021-01) and v2 (2021-11) Recharge endpoints as tools, so Claude Desktop or any MCP client can manage subscriptions, charges, customers, addresses, discounts and more from chat, and every call says which store it is for.

Built on [`@chemicalluck/recharge-api-node`](https://www.npmjs.com/package/@chemicalluck/recharge-api-node), packaged as an `.mcpb` bundle, and structured the same way as the sibling [`shopify-mcp-node`](../shopify) server.

## Installation

### For your team: one bundle, no setup

1. Copy `stores.example.json` to `stores.json` and paste each store's Recharge API token (Recharge admin → **Apps → API tokens**). Optionally add the matching Shopify `domain` (used for display and to let people say "the UK store") and name the everyday store as `default`.
2. Run `npm run build`. The `stores.json` is packed into `recharge-mcp-node.mcpb`.
3. Send people the `.mcpb`. They open it with Claude Desktop, click Install, and leave every setting blank.

`stores.json` is git-ignored because it holds live tokens. Everyone who installs that bundle gets the access those tokens grant, so scope the tokens accordingly and rebuild to rotate. The server refuses to start while a token is still the example placeholder.

### Self-serve: fill in the settings screen

If the bundle was built without `stores.json`, Claude Desktop shows a short form on install: a name and a Recharge API token for each store, up to four. Fill in only the stores you have.

### Hosted on Vercel: one URL for everyone

The same tools can run as a remote MCP server on Vercel, so nobody installs anything and it also works in Claude on the web and mobile.

1. Import this repository as a Vercel project (no build step; `api/mcp.js` is the function).
2. Add environment variables (Project → Settings → Environment Variables):
   - `MCP_API_TOKEN`: a long random secret (e.g. `openssl rand -hex 32`). Comma-separate several to give people their own token or to rotate without downtime. **With no token set, the server refuses every request.**
   - Per store: `RECHARGE_STORE_<ALIAS>_TOKEN` (Sensitive), plus optional `RECHARGE_STORE_<ALIAS>_NAME` and `RECHARGE_STORE_<ALIAS>_DOMAIN` (the matching Shopify domain, for display and resolving by domain). `RECHARGE_DEFAULT_STORE` if one store is the everyday one.
3. Deploy. Under **Settings → Deployment Protection**, limit Vercel Authentication to preview deployments, otherwise Claude cannot reach production. The API token still guards it.
4. In Claude, add a custom connector with `https://<project>.vercel.app/mcp?key=<token>` (or the plain URL with an `Authorization: Bearer <token>` header where the client supports headers). Leave the OAuth fields blank. Without the token Claude reports that it could not reach the server.

Things that differ from the desktop bundle:

- **Anyone with a valid token has the Recharge API tokens' full access to every configured store.** Treat the token, and any URL containing it, like an API token.
- The server is stateless: `switch-store` cannot change the default store between calls, so Claude is told to pass `store` on each call. `RECHARGE_DEFAULT_STORE` still applies.
- Credentials come from environment variables only. `.vercelignore` keeps a local `stores.json` out of CLI deploys.
- The function is allowed 300 seconds (`vercel.json`); `async_batch_run` waits up to 180 seconds for Recharge.

### Manual / development

```bash
npm install
export RECHARGE_STORES='uk=sk_1x1_…, eu=sk_1x1_…'
node server/index.js
```

Or in `claude_desktop_config.json` / `.mcp.json`:

```json
{
  "mcpServers": {
    "recharge": {
      "command": "node",
      "args": ["/absolute/path/to/recharge-mcp-node/server/index.js"],
      "env": { "RECHARGE_STORES_FILE": "/absolute/path/to/stores.json" }
    }
  }
}
```

## Configuration reference

Stores are merged from these sources in order; a later source overrides an earlier one with the same alias.

| Source | Purpose |
| --- | --- |
| `stores.json` next to `package.json` | Shipped inside the `.mcpb`. Either `{ "alias": { "token", "name"?, "domain"? } }` or `{ "default": "alias", "stores": { … } }`. |
| `~/.config/recharge-mcp-node/stores.json` | Same format, per user. |
| `RECHARGE_STORES_FILE` | Path to a file in the same format. |
| `RECHARGE_STORES` | The same JSON inline, **or** the compact form `alias=token` separated by commas, semicolons or newlines. |
| `RECHARGE_STORE_<N>_NAME` / `RECHARGE_STORE_<N>_TOKEN` / `RECHARGE_STORE_<N>_DOMAIN` | The settings-screen slots. A non-numeric `<N>` (e.g. `UK`) is used as the alias. |
| `RECHARGE_ACCESS_TOKEN` | Single-store fallback (alias `default`), as in version 1.0. |
| `RECHARGE_DEFAULT_STORE` | Alias used when a call omits `store`; overrides a `default` in a stores file. |
| `MCP_API_TOKEN` | Hosted (Vercel) only: comma-separated API tokens accepted by `/mcp`. Required there; unset means every request is refused. |

## Working with several stores

- Every tool has an optional `store` argument that takes an alias, a display name, or the matching Shopify domain.
- `list-stores` shows what is configured and which store is the default; `switch-store` sets the default for the rest of the session.
- With one store, or a default set, `store` can be omitted. With several stores and no default, a call without `store` fails and lists the choices.
- Every result carries a `_store` field naming the store that answered.

## Tools

Tools are namespaced by API version and resource, e.g. `v1_address_get`, `v2_subscription_list`, `v2_charge_skip`. Each resource generally supports create, get, update, delete, list and count where the underlying API does, plus resource-specific actions (skip, refund, cancel, activate, process …). Query and body fields are passed through to Recharge as documented at <https://developer.rechargepayments.com/>.

### Pagination

List tools return **one page** (Recharge's default 50, up to 250 via `query.limit`) and report `next_cursor` (v2) or `next_page` (v1). Pass `query.cursor` or `query.page` for the next page, or `all_pages: true` to walk every page (capped by `max_items`, default 5,000; the result says if it stopped early). `fields` keeps only the named fields on each record (`id` is always kept, dotted paths like `address.zip` work), which keeps a big list small enough to feed into a bulk action.

### Bulk operations

Three tools cover "do this to many records" without a call per record:

| Tool | Use it for |
| --- | --- |
| `bulk_run` | Apply **any** tool to a list of inputs: `{ tool: "v2_charge_skip", items: [{ charge_id: 1, body: {…} }, …] }`. `defaults` is merged into every item (its `body` field by field). Items are validated first and nothing runs if one is invalid; calls run a few at a time (`concurrency`, default 3), are retried on rate limits and 5xx, and a failure never aborts the rest: the result lists every item as ok / failed (with the reason) / skipped. `dry_run: true` validates and counts without touching Recharge; `stop_on_error` halts after the first failure. |
| `async_batch_run` | Recharge's own [async batches](https://developer.rechargepayments.com/2021-11/async_batch_endpoints) for the batch types they support (discounts, onetimes, products, plans, v1 subscription create/update/delete, `subscription_cancel`, `change_next_charge_date`): creates the batch, adds the tasks in requests of 1,000 (up to 10,000 per batch), submits it, waits for it to finish and returns the counts plus the failed tasks. `process: false` leaves it unsubmitted; `wait: false` returns as soon as it is submitted. |
| `async_batch_status` | Check a batch later: status, counts and failed tasks; can submit an unsubmitted batch and wait for it. |
| `subscription_bulk_cancel` | Cancel many subscriptions chosen by `subscription_ids` or by a `query` (`customer_id`, `address_id`, `status`, `external_product_id`, …) with one `cancellation_reason`. The subscriptions are looked up first; only active ones are cancelled and the rest are reported as skipped. **Without `confirm: true` it is a preview** that returns the list and changes nothing. `method: "async_batch"` uses a Recharge `subscription_cancel` batch for large sets. |
| `subscription_bulk_delete` | Same selection and preview-then-confirm flow, but permanently deletes the subscriptions (any status). `method: "async_batch"` groups them by address into a `bulk_subscriptions_delete` batch. |

Both subscription tools look the ids up on the chosen store first. Ids that store does not know are listed as `missing_ids`, and because each Shopify store has its own Recharge account, the tool also checks the other configured stores and says which one has them (`missing_found_on_other_stores`), so a wrong or defaulted `store` is caught in the preview rather than reported as "not found".

The per-endpoint bulk tools are still there and now point at the paths Recharge actually serves: `v1_subscription_bulk_*` take an `address_id` (`/addresses/{id}/subscriptions-bulk`) and `v2_plan_bulk_*` take an `external_product_id` (`/products/{id}/plans-bulk`). The v2 async batch tools now call `/async_batches` (the library used `/batch`).

All three bulk tools render an inline widget with the counts and a per-item table, failures first.

### Inline widgets (MCP Apps)

Tools are registered as [MCP Apps](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/), so in Claude Desktop their results render inline: subscription, charge, order and customer tables with status chips, detail cards for a subscription, charge/order (with line items, totals and any payment error) and customer, a store card, and generic table and record cards for every other list and get tool. Every widget names the store it came from. Lists have a "Load more" button that fetches the next page. Hosts without MCP Apps support just see the JSON text.

Widgets live in `server/ui/views/*.html` as plain HTML, CSS and JavaScript; the server inlines the MCP Apps browser SDK and shared helpers at startup, so there is no build step. `npm test` compiles every view.

### Resources

**v1:** Address, Async Batch, Charge, Checkout, Customer, Discount, Metafield, Notification, Onetime, Order, Product, Shop, Subscription, Token, Webhook.

**v2:** Account, Address, Async Batch, Bundle Selection, Charge, Checkout, Collection, Credit, Customer, Discount, Event, Metafield, Notification, Onetime, Order, Payment Method, Plan, Product, Store, Subscription, Token, Webhook.

## Testing

```bash
npm test
```

Compiles every widget view, unit-tests the bulk engine (concurrency, retries, page walking, async batch flow) with fake clients, checks the store registry and the single-page pagination wrapper, checks the hosted HTTP entry (API-token auth, tools over HTTP, no state shared between requests), then boots the server over stdio with fake stores and checks tool registration, MCP Apps resources, store resolution and error attribution. Set `SMOKE_NETWORK=0` to skip the one call that reaches Recharge.

## Building

```bash
npm run build                # bumps the patch version, then mcpb pack
npm run bump -- 1.2.0        # set a specific version instead
npm run build:same-version   # pack without bumping (for local testing only)
```

Claude Desktop refuses to install a bundle unless its version is higher than the one already installed, so every `npm run build` bumps the version in `package.json`, `manifest.json` and the server's version strings before packing `recharge-mcp-node.mcpb`.

If a `stores.json` is present it is packed in, tokens included; that is the point of the team bundle, but check the archive before sharing it more widely.

## License

MIT
