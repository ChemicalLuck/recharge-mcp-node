// Builds the MCP server (tools, widgets, instructions). Shared by the stdio entry
// (server/index.js, Claude Desktop) and the hosted HTTP entry (server/http.js, Vercel).
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { clientsFor, describeError, portalFor } from "./client.js";
import { registerViews, viewUri } from "./ui/index.js";
import { runBulk, collectPages, pickFields, runAsyncBatch, waitForBatch, failedTasks, selectSubscriptions, summarizeSubscription, tasksByAddress, BATCH_MAX_TASKS } from "./bulk.js";

const instructions = (STORE_DEFAULT_LINE) => `Manage Recharge subscriptions for one or more stores (one Recharge account per Shopify store).

STORES
- Every tool accepts an optional \`store\` argument: an alias from list-stores.
- Call list-stores first when the user has more than one store, or when it is unclear which store they mean.
${STORE_DEFAULT_LINE}
- Every result carries a \`_store\` field saying which store answered. Always tell the user which store an action affected.

TOOLS
Tools are named {version}_{resource}_{action}, e.g. v2_subscription_list, v2_charge_skip. Prefer v2 (2021-11) unless the user needs a v1-only endpoint.
List tools return ONE page (default 50, up to 250 via query.limit) plus next_cursor (v2) or next_page (v1). Pass query.cursor / query.page for the next page, or all_pages: true to fetch everything — only when the set is known to be small.
List tools also take \`fields\` (keep only these fields per record; ids are kept) and \`max_items\` (cap for all_pages, default 5000). Use fields when collecting ids for a bulk action.
Query and body fields follow the Recharge API docs at https://developer.rechargepayments.com/.

BULK
- bulk_run applies ANY tool to many inputs in one call (e.g. tool "v2_charge_skip" with one item per charge), with a concurrency cap, retries on rate limits, and a per-item ok/failed list. Use it instead of calling the same tool many times. Run it with dry_run: true first when the action is destructive (cancel, delete, refund) or touches more than a handful of records, tell the user the count, and only then run it for real.
- async_batch_run uses Recharge's server-side batches (up to 10,000 tasks) for the batch types Recharge supports (discounts, onetimes, products, plans, v1 subscriptions, subscription cancels, next charge dates); it adds the tasks, submits the batch and waits for it, returning any failed tasks. async_batch_status checks on a batch later.
- subscription_bulk_cancel and subscription_bulk_delete take subscription_ids or a query (customer_id, address_id, status …). Without confirm: true they only PREVIEW: they return the matching subscriptions and change nothing. Always preview first, show the user what will be affected and the count, get their go-ahead, then call again with confirm: true.
- Prefer async_batch_run when there is a matching batch_type and hundreds of records; bulk_run otherwise.
- Always report the succeeded / failed counts and list the failures with their reasons, and say which store was affected.`;


const SESSION_DEFAULT_LINE = "- When a call omits `store`, the session default is used (set with switch-store or RECHARGE_DEFAULT_STORE). With several stores and no default, the call fails and lists the choices.";
const HOSTED_DEFAULT_LINE =
  "- When a call omits `store`, RECHARGE_DEFAULT_STORE is used if set. This server is hosted and keeps nothing between calls, so switch-store cannot change the default: pass `store` on every call when the user works on another store.";

/**
 * @param {object} deps
 * @param {import("./stores.js").StoreRegistry} deps.registry
 * @param {boolean} [deps.hosted] stateless HTTP serving: switch-store cannot persist a default
 */
export function createServer({ registry, hosted = false }) {
  const server = new McpServer(
    { name: "recharge-mcp-node", version: "1.1.3" },
    { instructions: instructions(hosted ? HOSTED_DEFAULT_LINE : SESSION_DEFAULT_LINE) },
  );

  const id = z.number().int();
  const body = z.record(z.string(), z.unknown());
  const query = z.record(z.string(), z.string()).optional();
  const STORE = z.string().optional().describe("Which store to act on: an alias from list-stores. Optional when only one store is configured or a default has been set.");
  const ALL_PAGES = z
    .boolean()
    .optional()
    .describe("Fetch every page and return them all, up to max_items. Default false: one page, with next_cursor / next_page in the result for paging.");
  const FIELDS = z
    .array(z.string())
    .optional()
    .describe("Keep only these fields on each record (dotted paths allowed, e.g. \"address.zip\"); \"id\" is always kept. Use this to keep big lists small, e.g. when collecting ids for a bulk action.");
  const MAX_ITEMS = z.number().int().min(1).max(50000).optional().describe("With all_pages: stop after this many records (default 5000). The result says if it was truncated.");

  /** Every registered API tool, so bulk_run can validate and invoke them by name. */
  const TOOLS = new Map();

  const WIDGET_NOTE =
    "\n\nIMPORTANT: This tool already presents the primary data in a visual widget the user can see. Do not restate it in text. Use your response only for interpretation, caveats, or next steps, and say which store it came from.";

  /** Which inline widget (server/ui/views) renders a tool's result, if any. */
  function viewFor(name) {
    const m = name.match(/^v[12]_([a-z_]+?)_(list|count|get|create|update|delete|[a-z_]+)$/);
    if (!m) return undefined;
    const [, resource, action] = m;
    if (action === "count" || action === "delete") return undefined;
    const bespoke = { subscription: ["subscriptions", "subscription"], charge: ["charges", "charge"], order: ["charges", "charge"], customer: ["customers", "customer"] };
    if (bespoke[resource]) return action === "list" ? bespoke[resource][0] : bespoke[resource][1];
    if ((resource === "shop" || resource === "store") && action === "get") return "store";
    if (action === "list") return "records";
    if (["get", "create", "update"].includes(action)) return "record";
    return undefined;
  }

  const describeStore = (store, adminUrl) => ({
    alias: store.alias,
    ...(store.name ? { name: store.name } : {}),
    ...(store.domain ? { domain: store.domain } : {}),
    ...(adminUrl ? { adminUrl } : {}),
  });

  /** Attach the store to a result so the caller (and widget) always knows which shop answered. */
  async function wrap(store, result) {
    const _store = describeStore(store, await portalFor(store));
    if (Array.isArray(result)) return { _store, count: result.length, items: result };
    if (result && typeof result === "object") return { _store, ...result };
    return { _store, result: result ?? null };
  }

  /**
   * Register a tool. Every tool gets a `store` argument; list tools also get
   * `all_pages`. The callback receives (params, rc) where rc is the Recharge
   * client for the resolved store.
   */
  function makeTool(name, description, schema, callFn, ui = viewFor(name)) {
    const shape = { ...schema.shape, store: STORE };
    const isList = /_list(_tasks)?$/.test(name);
    if (isList) Object.assign(shape, { all_pages: ALL_PAGES, fields: FIELDS, max_items: MAX_ITEMS });
    const inputSchema = z.object(shape);
    TOOLS.set(name, { schema, callFn, isList, description });
    const handler = async (params = {}) => {
      const { store: ref, all_pages, fields, max_items, ...rest } = params;
      let store;
      try {
        store = registry.resolve(ref);
        const clients = clientsFor(store);
        let result = all_pages
          ? await collectPages((q) => callFn({ ...rest, query: q }, clients.page), rest.query ?? {}, { maxItems: max_items ?? 5000 })
          : await callFn(rest, clients.page);
        if (isList && fields?.length && result && typeof result === "object") {
          const key = Object.keys(result).find((k) => Array.isArray(result[k]));
          if (key) result = { ...result, [key]: pickFields(result[key], fields) };
        }
        const payload = await wrap(store, result);
        const response = { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
        if (ui) response.structuredContent = payload;
        return response;
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: await describeError(err, store?.alias) }] };
      }
    };
    const fullDescription = ui ? description + WIDGET_NOTE : description;
    if (ui) {
      registerAppTool(server, name, { description: fullDescription, inputSchema, _meta: { ui: { resourceUri: viewUri(ui) } } }, handler);
    } else {
      server.registerTool(name, { description: fullDescription, inputSchema }, handler);
    }
  }

  registerViews(server);

  // ─── Stores ──────────────────────────────────────────────────────────────────

  registerAppTool(
    server,
    "list-stores",
    {
      description:
        "List the Recharge stores this server is configured for, with their aliases and which one is the current default. Call this first when the user has more than one store or it is unclear which store they mean. Pass a store's alias as the `store` argument to any other tool." +
        WIDGET_NOTE,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: viewUri("stores") } },
    },
    async () => {
      const payload = {
        stores: registry.list(),
        default: registry.defaultStore?.alias ?? null,
        hint:
          registry.stores.length > 1 && !registry.defaultStore
            ? hosted
              ? "No default store is set — pass `store` on every call."
              : "No default store is set — pass `store` on every call, or call switch-store to set one for this session."
            : undefined,
      };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "switch-store",
    {
      description:
        "Make a different configured store the default for the rest of this session, so tools called without `store` use it. The switch is verified by fetching the store record from Recharge. To act on a store just once, pass `store` on that call instead." +
        WIDGET_NOTE,
      inputSchema: z.object({ store: z.string().describe("Alias of the store to switch to (see list-stores)") }),
      _meta: { ui: { resourceUri: viewUri("store") } },
    },
    async ({ store: ref }) => {
      let store;
      try {
        if (hosted) {
          // Each HTTP request gets a fresh server and the process is shared by every user, so a default cannot be kept.
          store = registry.resolve(ref);
          const payload = {
            _store: describeStore(store),
            switchedTo: null,
            note: `This server is hosted and cannot remember a store between calls, so the default has not changed. Pass \`store\` on each call for this store (store: "${store.alias}").`,
          };
          return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        }
        store = registry.setSessionDefault(ref);
        const result = await clientsFor(store).page.v2.store.get();
        const payload = { ...(await wrap(store, result)), switchedTo: store.alias, note: "Calls that omit `store` now use this store." };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: await describeError(err, store?.alias) }] };
      }
    },
  );

  // ─── V1: Address ────────────────────────────────────────────────────────────

  makeTool("v1_address_create", "Create an address for a customer (v1)",
    z.object({ customer_id: id, body }),
    ({ customer_id, body }, rc) => rc.v1.address.create(customer_id, body));

  makeTool("v1_address_get", "Get an address by ID (v1)",
    z.object({ address_id: id }),
    ({ address_id }, rc) => rc.v1.address.get(address_id));

  makeTool("v1_address_update", "Update an address (v1)",
    z.object({ address_id: id, body }),
    ({ address_id, body }, rc) => rc.v1.address.update(address_id, body));

  makeTool("v1_address_delete", "Delete an address (v1)",
    z.object({ address_id: id }),
    ({ address_id }, rc) => rc.v1.address.delete(address_id));

  makeTool("v1_address_list", "List addresses for a customer (v1)",
    z.object({ customer_id: id, query }),
    ({ customer_id, query }, rc) => rc.v1.address.list(customer_id, query));

  makeTool("v1_address_count", "Count addresses (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.address.count(query));

  makeTool("v1_address_validate", "Validate an address (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.address.validate(body));

  makeTool("v1_address_apply_discount", "Apply a discount to an address (v1)",
    z.object({ address_id: id, body }),
    ({ address_id, body }, rc) => rc.v1.address.applyDiscount(address_id, body));

  // ─── V1: Async Batch ─────────────────────────────────────────────────────────

  makeTool("v1_async_batch_create", "Create an async batch (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.asyncBatch.create(body));

  makeTool("v1_async_batch_get", "Get an async batch by ID (v1)",
    z.object({ batch_id: id }),
    ({ batch_id }, rc) => rc.v1.asyncBatch.get(batch_id));

  makeTool("v1_async_batch_list", "List async batches (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.asyncBatch.list(query));

  makeTool("v1_async_batch_process", "Process an async batch (v1)",
    z.object({ batch_id: id }),
    ({ batch_id }, rc) => rc.v1.asyncBatch.process(batch_id));

  makeTool("v1_async_batch_create_task", "Create a task in an async batch (v1)",
    z.object({ batch_id: id, body }),
    ({ batch_id, body }, rc) => rc.v1.asyncBatch.createTask(batch_id, body));

  makeTool("v1_async_batch_list_tasks", "List tasks in an async batch (v1)",
    z.object({ batch_id: id, query }),
    ({ batch_id, query }, rc) => rc.v1.asyncBatch.listTasks(batch_id, query));

  // ─── V1: Charge ──────────────────────────────────────────────────────────────

  makeTool("v1_charge_get", "Get a charge by ID (v1)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v1.charge.get(charge_id));

  makeTool("v1_charge_list", "List charges (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.charge.list(query));

  makeTool("v1_charge_count", "Count charges (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.charge.count(query));

  makeTool("v1_charge_change_next_charge_date", "Change the next charge date (v1)",
    z.object({ charge_id: id, body }),
    ({ charge_id, body }, rc) => rc.v1.charge.change_next_charge_date(charge_id, body));

  makeTool("v1_charge_skip", "Skip a charge (v1)",
    z.object({ charge_id: id, body: body.optional() }),
    ({ charge_id, body }, rc) => rc.v1.charge.skip(charge_id, body));

  makeTool("v1_charge_unskip", "Unskip a charge (v1)",
    z.object({ charge_id: id, body: body.optional() }),
    ({ charge_id, body }, rc) => rc.v1.charge.unskip(charge_id, body));

  makeTool("v1_charge_refund", "Refund a charge (v1)",
    z.object({ charge_id: id, body: body.optional() }),
    ({ charge_id, body }, rc) => rc.v1.charge.refund(charge_id, body));

  makeTool("v1_charge_process", "Process a charge (v1)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v1.charge.process(charge_id));

  makeTool("v1_charge_capture", "Capture a charge (v1)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v1.charge.capture(charge_id));

  makeTool("v1_charge_apply_discount", "Apply a discount to a charge (v1)",
    z.object({ charge_id: id, body }),
    ({ charge_id, body }, rc) => rc.v1.charge.apply_discount(charge_id, body));

  makeTool("v1_charge_remove_discount", "Remove a discount from a charge (v1)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v1.charge.remove_discount(charge_id));

  // ─── V1: Checkout ────────────────────────────────────────────────────────────

  makeTool("v1_checkout_create", "Create a checkout (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.checkout.create(body));

  makeTool("v1_checkout_get", "Get a checkout by token (v1)",
    z.object({ token: z.string() }),
    ({ token }, rc) => rc.v1.checkout.get(token));

  makeTool("v1_checkout_update", "Update a checkout (v1)",
    z.object({ token: z.string(), body }),
    ({ token, body }, rc) => rc.v1.checkout.update(token, body));

  makeTool("v1_checkout_get_shipping_rates", "Get shipping rates for a checkout (v1)",
    z.object({ token: z.string() }),
    ({ token }, rc) => rc.v1.checkout.get_shipping_rates(token));

  makeTool("v1_checkout_process", "Process a checkout (v1)",
    z.object({ token: z.string(), body: body.optional() }),
    ({ token, body }, rc) => rc.v1.checkout.process(token, body));

  // ─── V1: Customer ────────────────────────────────────────────────────────────

  makeTool("v1_customer_create", "Create a customer (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.customer.create(body));

  makeTool("v1_customer_get", "Get a customer by ID (v1)",
    z.object({ customer_id: id }),
    ({ customer_id }, rc) => rc.v1.customer.get(customer_id));

  makeTool("v1_customer_update", "Update a customer (v1)",
    z.object({ customer_id: id, body }),
    ({ customer_id, body }, rc) => rc.v1.customer.update(customer_id, body));

  makeTool("v1_customer_delete", "Delete a customer (v1)",
    z.object({ customer_id: id }),
    ({ customer_id }, rc) => rc.v1.customer.delete(customer_id));

  makeTool("v1_customer_list", "List customers (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.customer.list(query));

  makeTool("v1_customer_count", "Count customers (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.customer.count(query));

  makeTool("v1_customer_payment_sources", "Get payment sources for a customer (v1)",
    z.object({ customer_id: id }),
    ({ customer_id }, rc) => rc.v1.customer.payment_sources(customer_id));

  // ─── V1: Discount ────────────────────────────────────────────────────────────

  makeTool("v1_discount_create", "Create a discount (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.discount.create(body));

  makeTool("v1_discount_get", "Get a discount by ID (v1)",
    z.object({ discount_id: id }),
    ({ discount_id }, rc) => rc.v1.discount.get(discount_id));

  makeTool("v1_discount_update", "Update a discount (v1)",
    z.object({ discount_id: id, body }),
    ({ discount_id, body }, rc) => rc.v1.discount.update(discount_id, body));

  makeTool("v1_discount_delete", "Delete a discount (v1)",
    z.object({ discount_id: id }),
    ({ discount_id }, rc) => rc.v1.discount.delete(discount_id));

  makeTool("v1_discount_list", "List discounts (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.discount.list(query));

  makeTool("v1_discount_count", "Count discounts (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.discount.count(query));

  makeTool("v1_discount_apply_to_address", "Apply a discount to an address (v1)",
    z.object({ address_id: id, body }),
    ({ address_id, body }, rc) => rc.v1.discount.applyToAddress(address_id, body));

  makeTool("v1_discount_apply_to_charge", "Apply a discount to a charge (v1)",
    z.object({ charge_id: id, body }),
    ({ charge_id, body }, rc) => rc.v1.discount.applyToCharge(charge_id, body));

  makeTool("v1_discount_remove", "Remove a discount (v1)",
    z.object({ discount_id: id }),
    ({ discount_id }, rc) => rc.v1.discount.remove(discount_id));

  // ─── V1: Metafield ───────────────────────────────────────────────────────────

  makeTool("v1_metafield_create", "Create a metafield (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.metafield.create(body));

  makeTool("v1_metafield_get", "Get a metafield by ID (v1)",
    z.object({ metafield_id: id }),
    ({ metafield_id }, rc) => rc.v1.metafield.get(metafield_id));

  makeTool("v1_metafield_update", "Update a metafield (v1)",
    z.object({ metafield_id: id, body }),
    ({ metafield_id, body }, rc) => rc.v1.metafield.update(metafield_id, body));

  makeTool("v1_metafield_delete", "Delete a metafield (v1)",
    z.object({ metafield_id: id }),
    ({ metafield_id }, rc) => rc.v1.metafield.delete(metafield_id));

  makeTool("v1_metafield_list", "List metafields (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.metafield.list(query));

  makeTool("v1_metafield_count", "Count metafields (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.metafield.count(query));

  // ─── V1: Notification ────────────────────────────────────────────────────────

  makeTool("v1_notification_send", "Send a notification (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.notification.send(body));

  // ─── V1: Onetime ─────────────────────────────────────────────────────────────

  makeTool("v1_onetime_create", "Create a one-time product (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.onetime.create(body));

  makeTool("v1_onetime_get", "Get a one-time product by ID (v1)",
    z.object({ onetime_id: id }),
    ({ onetime_id }, rc) => rc.v1.onetime.get(onetime_id));

  makeTool("v1_onetime_update", "Update a one-time product (v1)",
    z.object({ onetime_id: id, body }),
    ({ onetime_id, body }, rc) => rc.v1.onetime.update(onetime_id, body));

  makeTool("v1_onetime_delete", "Delete a one-time product (v1)",
    z.object({ onetime_id: id }),
    ({ onetime_id }, rc) => rc.v1.onetime.delete(onetime_id));

  makeTool("v1_onetime_list", "List one-time products (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.onetime.list(query));

  // ─── V1: Order ───────────────────────────────────────────────────────────────

  makeTool("v1_order_get", "Get an order by ID (v1)",
    z.object({ order_id: id }),
    ({ order_id }, rc) => rc.v1.order.get(order_id));

  makeTool("v1_order_update", "Update an order (v1)",
    z.object({ order_id: id, body }),
    ({ order_id, body }, rc) => rc.v1.order.update(order_id, body));

  makeTool("v1_order_delete", "Delete an order (v1)",
    z.object({ order_id: id }),
    ({ order_id }, rc) => rc.v1.order.delete(order_id));

  makeTool("v1_order_list", "List orders (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.order.list(query));

  makeTool("v1_order_count", "Count orders (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.order.count(query));

  makeTool("v1_order_change_date", "Change the date of an order (v1)",
    z.object({ order_id: id, body }),
    ({ order_id, body }, rc) => rc.v1.order.change_date(order_id, body));

  makeTool("v1_order_change_variant", "Change the variant of an order (v1)",
    z.object({ order_id: id, body }),
    ({ order_id, body }, rc) => rc.v1.order.change_variant(order_id, body));

  makeTool("v1_order_clone", "Clone an order (v1)",
    z.object({ order_id: id, body: body.optional() }),
    ({ order_id, body }, rc) => rc.v1.order.clone(order_id, body));

  makeTool("v1_order_delay", "Delay an order (v1)",
    z.object({ order_id: id }),
    ({ order_id }, rc) => rc.v1.order.delay(order_id));

  // ─── V1: Product ─────────────────────────────────────────────────────────────

  makeTool("v1_product_create", "Create a product (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.product.create(body));

  makeTool("v1_product_get", "Get a product by ID (v1)",
    z.object({ product_id: id }),
    ({ product_id }, rc) => rc.v1.product.get(product_id));

  makeTool("v1_product_update", "Update a product (v1)",
    z.object({ product_id: id, body }),
    ({ product_id, body }, rc) => rc.v1.product.update(product_id, body));

  makeTool("v1_product_delete", "Delete a product (v1)",
    z.object({ product_id: id }),
    ({ product_id }, rc) => rc.v1.product.delete(product_id));

  makeTool("v1_product_list", "List products (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.product.list(query));

  makeTool("v1_product_count", "Count products (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.product.count(query));

  // ─── V1: Shop ────────────────────────────────────────────────────────────────

  makeTool("v1_shop_get", "Get shop information (v1)",
    z.object({}),
    (_, rc) => rc.v1.shop.get());

  makeTool("v1_shop_shipping_countries", "Get shipping countries for the shop (v1)",
    z.object({}),
    (_, rc) => rc.v1.shop.shipping_countries());

  // ─── V1: Subscription ────────────────────────────────────────────────────────

  makeTool("v1_subscription_create", "Create a subscription (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.subscription.create(body));

  makeTool("v1_subscription_get", "Get a subscription by ID (v1)",
    z.object({ subscription_id: id }),
    ({ subscription_id }, rc) => rc.v1.subscription.get(subscription_id));

  makeTool("v1_subscription_update", "Update a subscription (v1)",
    z.object({ subscription_id: id, body }),
    ({ subscription_id, body }, rc) => rc.v1.subscription.update(subscription_id, body));

  makeTool("v1_subscription_delete", "Delete a subscription (v1)",
    z.object({ subscription_id: id }),
    ({ subscription_id }, rc) => rc.v1.subscription.delete(subscription_id));

  makeTool("v1_subscription_list", "List subscriptions (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.subscription.list(query));

  makeTool("v1_subscription_count", "Count subscriptions (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.subscription.count(query));

  makeTool("v1_subscription_change_next_charge_date", "Change the next charge date for a subscription (v1)",
    z.object({ subscription_id: id, body }),
    ({ subscription_id, body }, rc) => rc.v1.subscription.changeNextChargeDate(subscription_id, body));

  makeTool("v1_subscription_change_address", "Change the address for a subscription (v1)",
    z.object({ subscription_id: id, body }),
    ({ subscription_id, body }, rc) => rc.v1.subscription.changeAddress(subscription_id, body));

  makeTool("v1_subscription_cancel", "Cancel a subscription (v1)",
    z.object({ subscription_id: id, body: body.optional() }),
    ({ subscription_id, body }, rc) => rc.v1.subscription.cancel(subscription_id, body));

  makeTool("v1_subscription_activate", "Activate a subscription (v1)",
    z.object({ subscription_id: id }),
    ({ subscription_id }, rc) => rc.v1.subscription.activate(subscription_id));

  const addressId = id.describe("The address the subscriptions belong to (POST/PUT/DELETE /addresses/{address_id}/subscriptions-bulk)");

  makeTool("v1_subscription_bulk_create", "Bulk create subscriptions on one address (v1). body: { subscriptions: [ { next_charge_scheduled_at, order_interval_frequency, order_interval_unit, quantity, shopify_variant_id, … } ] }",
    z.object({ address_id: addressId, body }),
    ({ address_id, body }, rc) => rc.v1.subscription.bulkCreate(address_id, body));

  makeTool("v1_subscription_bulk_update", "Bulk update subscriptions on one address (v1). body: { subscriptions: [ { id, …fields to change } ] }",
    z.object({ address_id: addressId, body }),
    ({ address_id, body }, rc) => rc.v1.subscription.bulkUpdate(address_id, body));

  makeTool("v1_subscription_bulk_delete", "Bulk delete subscriptions on one address (v1). body: { subscriptions: [ { id, send_email? } ] }",
    z.object({ address_id: addressId, body }),
    ({ address_id, body }, rc) => rc.v1.subscription.bulkDelete(address_id, body));

  // ─── V1: Token ───────────────────────────────────────────────────────────────

  makeTool("v1_token_information", "Get token information (v1)",
    z.object({}),
    (_, rc) => rc.v1.token.token_information());

  // ─── V1: Webhook ─────────────────────────────────────────────────────────────

  makeTool("v1_webhook_create", "Create a webhook (v1)",
    z.object({ body }),
    ({ body }, rc) => rc.v1.webhook.create(body));

  makeTool("v1_webhook_get", "Get a webhook by ID (v1)",
    z.object({ webhook_id: id }),
    ({ webhook_id }, rc) => rc.v1.webhook.get(webhook_id));

  makeTool("v1_webhook_update", "Update a webhook (v1)",
    z.object({ webhook_id: id, body }),
    ({ webhook_id, body }, rc) => rc.v1.webhook.update(webhook_id, body));

  makeTool("v1_webhook_delete", "Delete a webhook (v1)",
    z.object({ webhook_id: id }),
    ({ webhook_id }, rc) => rc.v1.webhook.delete(webhook_id));

  makeTool("v1_webhook_list", "List webhooks (v1)",
    z.object({ query }),
    ({ query }, rc) => rc.v1.webhook.list(query));

  makeTool("v1_webhook_test", "Send a test webhook (v1)",
    z.object({ body: body.optional() }),
    ({ body }, rc) => rc.v1.webhook.test(body));

  // ─── V2: Account ─────────────────────────────────────────────────────────────

  makeTool("v2_account_get", "Get an account by ID (v2)",
    z.object({ account_id: id }),
    ({ account_id }, rc) => rc.v2.account.get(account_id));

  makeTool("v2_account_list", "List accounts (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.account.list(query));

  // ─── V2: Address ─────────────────────────────────────────────────────────────

  makeTool("v2_address_create", "Create an address (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.address.create(body));

  makeTool("v2_address_get", "Get an address by ID (v2)",
    z.object({ address_id: id }),
    ({ address_id }, rc) => rc.v2.address.get(address_id));

  makeTool("v2_address_update", "Update an address (v2)",
    z.object({ address_id: id, body }),
    ({ address_id, body }, rc) => rc.v2.address.update(address_id, body));

  makeTool("v2_address_delete", "Delete an address (v2)",
    z.object({ address_id: id }),
    ({ address_id }, rc) => rc.v2.address.delete(address_id));

  makeTool("v2_address_list", "List addresses (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.address.list(query));

  makeTool("v2_address_merge", "Merge addresses (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.address.merge(body));

  makeTool("v2_address_skip_future_charge", "Skip a future charge for an address (v2)",
    z.object({ address_id: id, body }),
    ({ address_id, body }, rc) => rc.v2.address.skipFutureCharge(address_id, body));

  // ─── V2: Async Batch ─────────────────────────────────────────────────────────

  makeTool("v2_async_batch_create", "Create an async batch (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.asyncBatch.create(body));

  makeTool("v2_async_batch_get", "Get an async batch by ID (v2)",
    z.object({ batch_id: id }),
    ({ batch_id }, rc) => rc.v2.asyncBatch.get(batch_id));

  makeTool("v2_async_batch_list", "List async batches (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.asyncBatch.list(query));

  makeTool("v2_async_batch_process", "Process an async batch (v2)",
    z.object({ batch_id: id }),
    ({ batch_id }, rc) => rc.v2.asyncBatch.process(batch_id));

  makeTool("v2_async_batch_create_task", "Create a task in an async batch (v2)",
    z.object({ batch_id: id, body }),
    ({ batch_id, body }, rc) => rc.v2.asyncBatch.createTask(batch_id, body));

  makeTool("v2_async_batch_list_tasks", "List tasks in an async batch (v2)",
    z.object({ batch_id: id, query }),
    ({ batch_id, query }, rc) => rc.v2.asyncBatch.listTasks(batch_id, query));

  // ─── V2: Bundle Selection ────────────────────────────────────────────────────

  makeTool("v2_bundle_selection_create", "Create a bundle selection (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.bundleSelection.create(body));

  makeTool("v2_bundle_selection_get", "Get a bundle selection by ID (v2)",
    z.object({ bundle_selection_id: id }),
    ({ bundle_selection_id }, rc) => rc.v2.bundleSelection.get(bundle_selection_id));

  makeTool("v2_bundle_selection_update", "Update a bundle selection (v2)",
    z.object({ bundle_selection_id: id, body }),
    ({ bundle_selection_id, body }, rc) => rc.v2.bundleSelection.update(bundle_selection_id, body));

  makeTool("v2_bundle_selection_delete", "Delete a bundle selection (v2)",
    z.object({ bundle_selection_id: id }),
    ({ bundle_selection_id }, rc) => rc.v2.bundleSelection.delete(bundle_selection_id));

  makeTool("v2_bundle_selection_list", "List bundle selections (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.bundleSelection.list(query));

  // ─── V2: Charge ──────────────────────────────────────────────────────────────

  makeTool("v2_charge_get", "Get a charge by ID (v2)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v2.charge.get(charge_id));

  makeTool("v2_charge_list", "List charges (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.charge.list(query));

  makeTool("v2_charge_apply_discount", "Apply a discount to a charge (v2)",
    z.object({ charge_id: id, body }),
    ({ charge_id, body }, rc) => rc.v2.charge.applyDiscount(charge_id, body));

  makeTool("v2_charge_remove_discount", "Remove a discount from a charge (v2)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v2.charge.removeDiscount(charge_id));

  makeTool("v2_charge_skip", "Skip a charge (v2)",
    z.object({ charge_id: id, body: body.optional() }),
    ({ charge_id, body }, rc) => rc.v2.charge.skip(charge_id, body));

  makeTool("v2_charge_unskip", "Unskip a charge (v2)",
    z.object({ charge_id: id, body: body.optional() }),
    ({ charge_id, body }, rc) => rc.v2.charge.unskip(charge_id, body));

  makeTool("v2_charge_refund", "Refund a charge (v2)",
    z.object({ charge_id: id, body: body.optional() }),
    ({ charge_id, body }, rc) => rc.v2.charge.refund(charge_id, body));

  makeTool("v2_charge_process", "Process a charge (v2)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v2.charge.process(charge_id));

  makeTool("v2_charge_capture", "Capture a charge (v2)",
    z.object({ charge_id: id }),
    ({ charge_id }, rc) => rc.v2.charge.capture(charge_id));

  makeTool("v2_charge_add_free_gift", "Add a free gift to a charge (v2)",
    z.object({ charge_id: id, body }),
    ({ charge_id, body }, rc) => rc.v2.charge.addFreeGift(charge_id, body));

  makeTool("v2_charge_remove_free_gift", "Remove a free gift from a charge (v2)",
    z.object({ charge_id: id, body }),
    ({ charge_id, body }, rc) => rc.v2.charge.removeFreeGift(charge_id, body));

  // ─── V2: Checkout ────────────────────────────────────────────────────────────

  makeTool("v2_checkout_create", "Create a checkout (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.checkout.create(body));

  makeTool("v2_checkout_get", "Get a checkout by ID (v2)",
    z.object({ checkout_id: z.string() }),
    ({ checkout_id }, rc) => rc.v2.checkout.get(checkout_id));

  makeTool("v2_checkout_update", "Update a checkout (v2)",
    z.object({ checkout_id: z.string(), body }),
    ({ checkout_id, body }, rc) => rc.v2.checkout.update(checkout_id, body));

  makeTool("v2_checkout_get_shipping_rates", "Get shipping rates for a checkout (v2)",
    z.object({ checkout_id: z.string() }),
    ({ checkout_id }, rc) => rc.v2.checkout.getShippingRates(checkout_id));

  makeTool("v2_checkout_process", "Process a checkout (v2)",
    z.object({ checkout_id: z.string(), body: body.optional() }),
    ({ checkout_id, body }, rc) => rc.v2.checkout.process(checkout_id, body));

  // ─── V2: Collection ──────────────────────────────────────────────────────────

  makeTool("v2_collection_create", "Create a collection (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.collection.create(body));

  makeTool("v2_collection_get", "Get a collection by ID (v2)",
    z.object({ collection_id: id }),
    ({ collection_id }, rc) => rc.v2.collection.get(collection_id));

  makeTool("v2_collection_update", "Update a collection (v2)",
    z.object({ collection_id: id, body }),
    ({ collection_id, body }, rc) => rc.v2.collection.update(collection_id, body));

  makeTool("v2_collection_delete", "Delete a collection (v2)",
    z.object({ collection_id: id }),
    ({ collection_id }, rc) => rc.v2.collection.delete(collection_id));

  makeTool("v2_collection_list", "List collections (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.collection.list(query));

  makeTool("v2_collection_list_products", "List products in a collection (v2)",
    z.object({ collection_id: id, query }),
    ({ collection_id, query }, rc) => rc.v2.collection.listProducts(collection_id, query));

  makeTool("v2_collection_add_products", "Add products to a collection (v2)",
    z.object({ collection_id: id, body }),
    ({ collection_id, body }, rc) => rc.v2.collection.addProducts(collection_id, body));

  makeTool("v2_collection_remove_products", "Remove products from a collection (v2)",
    z.object({ collection_id: id, body }),
    ({ collection_id, body }, rc) => rc.v2.collection.removeProducts(collection_id, body));

  // ─── V2: Credit ──────────────────────────────────────────────────────────────

  makeTool("v2_credit_create", "Create a credit account (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.credit.create(body));

  makeTool("v2_credit_get", "Get a credit account by ID (v2)",
    z.object({ credit_account_id: id }),
    ({ credit_account_id }, rc) => rc.v2.credit.get(credit_account_id));

  makeTool("v2_credit_update", "Update a credit account (v2)",
    z.object({ credit_account_id: id, body }),
    ({ credit_account_id, body }, rc) => rc.v2.credit.update(credit_account_id, body));

  makeTool("v2_credit_list", "List credit accounts (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.credit.list(query));

  makeTool("v2_credit_create_adjustment", "Create a credit adjustment (v2)",
    z.object({ credit_account_id: id, body }),
    ({ credit_account_id, body }, rc) => rc.v2.credit.createAdjustment(credit_account_id, body));

  makeTool("v2_credit_list_adjustments", "List adjustments for a credit account (v2)",
    z.object({ credit_account_id: id, query }),
    ({ credit_account_id, query }, rc) => rc.v2.credit.listAdjustments(credit_account_id, query));

  makeTool("v2_credit_list_all_adjustments", "List all credit adjustments (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.credit.listAllAdjustments(query));

  // ─── V2: Customer ────────────────────────────────────────────────────────────

  makeTool("v2_customer_create", "Create a customer (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.customer.create(body));

  makeTool("v2_customer_get", "Get a customer by ID (v2)",
    z.object({ customer_id: id }),
    ({ customer_id }, rc) => rc.v2.customer.get(customer_id));

  makeTool("v2_customer_update", "Update a customer (v2)",
    z.object({ customer_id: id, body }),
    ({ customer_id, body }, rc) => rc.v2.customer.update(customer_id, body));

  makeTool("v2_customer_delete", "Delete a customer (v2)",
    z.object({ customer_id: id }),
    ({ customer_id }, rc) => rc.v2.customer.delete(customer_id));

  makeTool("v2_customer_list", "List customers (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.customer.list(query));

  makeTool("v2_customer_delivery_schedule", "Get delivery schedule for a customer (v2)",
    z.object({ customer_id: id }),
    ({ customer_id }, rc) => rc.v2.customer.deliverySchedule(customer_id));

  makeTool("v2_customer_credit_summary", "Get credit summary for a customer (v2)",
    z.object({ customer_id: id }),
    ({ customer_id }, rc) => rc.v2.customer.creditSummary(customer_id));

  // ─── V2: Discount ────────────────────────────────────────────────────────────

  makeTool("v2_discount_create", "Create a discount (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.discount.create(body));

  makeTool("v2_discount_get", "Get a discount by ID (v2)",
    z.object({ discount_id: id }),
    ({ discount_id }, rc) => rc.v2.discount.get(discount_id));

  makeTool("v2_discount_update", "Update a discount (v2)",
    z.object({ discount_id: id, body }),
    ({ discount_id, body }, rc) => rc.v2.discount.update(discount_id, body));

  makeTool("v2_discount_delete", "Delete a discount (v2)",
    z.object({ discount_id: id }),
    ({ discount_id }, rc) => rc.v2.discount.delete(discount_id));

  makeTool("v2_discount_list", "List discounts (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.discount.list(query));

  // ─── V2: Event ───────────────────────────────────────────────────────────────

  makeTool("v2_event_list", "List events (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.event.list(query));

  // ─── V2: Metafield ───────────────────────────────────────────────────────────

  makeTool("v2_metafield_create", "Create a metafield (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.metafield.create(body));

  makeTool("v2_metafield_get", "Get a metafield by ID (v2)",
    z.object({ metafield_id: id }),
    ({ metafield_id }, rc) => rc.v2.metafield.get(metafield_id));

  makeTool("v2_metafield_update", "Update a metafield (v2)",
    z.object({ metafield_id: id, body }),
    ({ metafield_id, body }, rc) => rc.v2.metafield.update(metafield_id, body));

  makeTool("v2_metafield_delete", "Delete a metafield (v2)",
    z.object({ metafield_id: id }),
    ({ metafield_id }, rc) => rc.v2.metafield.delete(metafield_id));

  makeTool("v2_metafield_list", "List metafields (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.metafield.list(query));

  // ─── V2: Notification ────────────────────────────────────────────────────────

  makeTool("v2_notification_send_email", "Send a notification email (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.notification.sendEmail(body));

  // ─── V2: Onetime ─────────────────────────────────────────────────────────────

  makeTool("v2_onetime_create", "Create a one-time product (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.onetime.create(body));

  makeTool("v2_onetime_get", "Get a one-time product by ID (v2)",
    z.object({ onetime_id: id }),
    ({ onetime_id }, rc) => rc.v2.onetime.get(onetime_id));

  makeTool("v2_onetime_update", "Update a one-time product (v2)",
    z.object({ onetime_id: id, body }),
    ({ onetime_id, body }, rc) => rc.v2.onetime.update(onetime_id, body));

  makeTool("v2_onetime_delete", "Delete a one-time product (v2)",
    z.object({ onetime_id: id }),
    ({ onetime_id }, rc) => rc.v2.onetime.delete(onetime_id));

  makeTool("v2_onetime_list", "List one-time products (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.onetime.list(query));

  // ─── V2: Order ───────────────────────────────────────────────────────────────

  makeTool("v2_order_get", "Get an order by ID (v2)",
    z.object({ order_id: id }),
    ({ order_id }, rc) => rc.v2.order.get(order_id));

  makeTool("v2_order_update", "Update an order (v2)",
    z.object({ order_id: id, body }),
    ({ order_id, body }, rc) => rc.v2.order.update(order_id, body));

  makeTool("v2_order_delete", "Delete an order (v2)",
    z.object({ order_id: id }),
    ({ order_id }, rc) => rc.v2.order.delete(order_id));

  makeTool("v2_order_list", "List orders (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.order.list(query));

  makeTool("v2_order_clone", "Clone an order (v2)",
    z.object({ order_id: id, body: body.optional() }),
    ({ order_id, body }, rc) => rc.v2.order.clone(order_id, body));

  makeTool("v2_order_delay", "Delay an order (v2)",
    z.object({ order_id: id, body: body.optional() }),
    ({ order_id, body }, rc) => rc.v2.order.delay(order_id, body));

  // ─── V2: Payment Method ──────────────────────────────────────────────────────

  makeTool("v2_payment_method_create", "Create a payment method (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.paymentMethod.create(body));

  makeTool("v2_payment_method_get", "Get a payment method by ID (v2)",
    z.object({ payment_method_id: id }),
    ({ payment_method_id }, rc) => rc.v2.paymentMethod.get(payment_method_id));

  makeTool("v2_payment_method_update", "Update a payment method (v2)",
    z.object({ payment_method_id: id, body }),
    ({ payment_method_id, body }, rc) => rc.v2.paymentMethod.update(payment_method_id, body));

  makeTool("v2_payment_method_delete", "Delete a payment method (v2)",
    z.object({ payment_method_id: id }),
    ({ payment_method_id }, rc) => rc.v2.paymentMethod.delete(payment_method_id));

  makeTool("v2_payment_method_list", "List payment methods (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.paymentMethod.list(query));

  // ─── V2: Plan ────────────────────────────────────────────────────────────────

  makeTool("v2_plan_create", "Create a plan (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.plan.create(body));

  makeTool("v2_plan_update", "Update a plan (v2)",
    z.object({ plan_id: id, body }),
    ({ plan_id, body }, rc) => rc.v2.plan.update(plan_id, body));

  makeTool("v2_plan_delete", "Delete a plan (v2)",
    z.object({ plan_id: id }),
    ({ plan_id }, rc) => rc.v2.plan.delete(plan_id));

  makeTool("v2_plan_list", "List plans (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.plan.list(query));

  const externalProductId = z.union([z.number().int(), z.string()]).describe("The product's id on the e-commerce platform (POST/PUT/DELETE /products/{external_product_id}/plans-bulk)");

  makeTool("v2_plan_bulk_create", "Bulk create plans for one product (v2). body: { plans: [ { title, type, sort_order?, discount_type?, discount_amount?, subscription_preferences: { charge_interval_frequency, order_interval_frequency, interval_unit } } ] }",
    z.object({ external_product_id: externalProductId, body }),
    ({ external_product_id, body }, rc) => rc.v2.plan.bulkCreate(external_product_id, body));

  makeTool("v2_plan_bulk_update", "Bulk update plans of one product (v2). body: { plans: [ { id, …fields to change } ] }",
    z.object({ external_product_id: externalProductId, body }),
    ({ external_product_id, body }, rc) => rc.v2.plan.bulkUpdate(external_product_id, body));

  makeTool("v2_plan_bulk_delete", "Bulk delete plans of one product (v2). body: { plans: [ { id } ] }",
    z.object({ external_product_id: externalProductId, body }),
    ({ external_product_id, body }, rc) => rc.v2.plan.bulkDelete(external_product_id, body));

  // ─── V2: Product ─────────────────────────────────────────────────────────────

  makeTool("v2_product_create", "Create a product (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.product.create(body));

  makeTool("v2_product_get", "Get a product by ID (v2)",
    z.object({ product_id: id }),
    ({ product_id }, rc) => rc.v2.product.get(product_id));

  makeTool("v2_product_update", "Update a product (v2)",
    z.object({ product_id: id, body }),
    ({ product_id, body }, rc) => rc.v2.product.update(product_id, body));

  makeTool("v2_product_delete", "Delete a product (v2)",
    z.object({ product_id: id }),
    ({ product_id }, rc) => rc.v2.product.delete(product_id));

  makeTool("v2_product_list", "List products (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.product.list(query));

  // ─── V2: Store ───────────────────────────────────────────────────────────────

  makeTool("v2_store_get", "Get store information (v2)",
    z.object({}),
    (_, rc) => rc.v2.store.get());

  // ─── V2: Subscription ────────────────────────────────────────────────────────

  makeTool("v2_subscription_create", "Create a subscription (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.subscription.create(body));

  makeTool("v2_subscription_get", "Get a subscription by ID (v2)",
    z.object({ subscription_id: id }),
    ({ subscription_id }, rc) => rc.v2.subscription.get(subscription_id));

  makeTool("v2_subscription_update", "Update a subscription (v2)",
    z.object({ subscription_id: id, body }),
    ({ subscription_id, body }, rc) => rc.v2.subscription.update(subscription_id, body));

  makeTool("v2_subscription_delete", "Delete a subscription (v2)",
    z.object({ subscription_id: id }),
    ({ subscription_id }, rc) => rc.v2.subscription.delete(subscription_id));

  makeTool("v2_subscription_list", "List subscriptions (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.subscription.list(query));

  makeTool("v2_subscription_set_next_charge_date", "Set the next charge date for a subscription (v2)",
    z.object({ subscription_id: id, body }),
    ({ subscription_id, body }, rc) => rc.v2.subscription.setNextChargeDate(subscription_id, body));

  makeTool("v2_subscription_change_address", "Change the address for a subscription (v2)",
    z.object({ subscription_id: id, body }),
    ({ subscription_id, body }, rc) => rc.v2.subscription.changeAddress(subscription_id, body));

  makeTool("v2_subscription_cancel", "Cancel a subscription (v2)",
    z.object({ subscription_id: id, body: body.optional() }),
    ({ subscription_id, body }, rc) => rc.v2.subscription.cancel(subscription_id, body));

  makeTool("v2_subscription_activate", "Activate a subscription (v2)",
    z.object({ subscription_id: id }),
    ({ subscription_id }, rc) => rc.v2.subscription.activate(subscription_id));

  // ─── V2: Token ───────────────────────────────────────────────────────────────

  makeTool("v2_token_get", "Get token information (v2)",
    z.object({}),
    (_, rc) => rc.v2.token.get());

  // ─── V2: Webhook ─────────────────────────────────────────────────────────────

  makeTool("v2_webhook_create", "Create a webhook (v2)",
    z.object({ body }),
    ({ body }, rc) => rc.v2.webhook.create(body));

  makeTool("v2_webhook_get", "Get a webhook by ID (v2)",
    z.object({ webhook_id: id }),
    ({ webhook_id }, rc) => rc.v2.webhook.get(webhook_id));

  makeTool("v2_webhook_update", "Update a webhook (v2)",
    z.object({ webhook_id: id, body }),
    ({ webhook_id, body }, rc) => rc.v2.webhook.update(webhook_id, body));

  makeTool("v2_webhook_delete", "Delete a webhook (v2)",
    z.object({ webhook_id: id }),
    ({ webhook_id }, rc) => rc.v2.webhook.delete(webhook_id));

  makeTool("v2_webhook_list", "List webhooks (v2)",
    z.object({ query }),
    ({ query }, rc) => rc.v2.webhook.list(query));

  makeTool("v2_webhook_test", "Send a test webhook (v2)",
    z.object({ webhook_id: id, body: body.optional() }),
    ({ webhook_id, body }, rc) => rc.v2.webhook.test(webhook_id, body));

  // ─── Bulk ────────────────────────────────────────────────────────────────────

  const V1_BATCH_TYPES = ["address_discount_apply", "address_discount_remove", "change_next_charge_date", "discount_create", "discount_update", "discount_delete", "product_create", "product_update", "product_delete", "onetime_create", "onetime_delete", "bulk_subscriptions_create", "bulk_subscriptions_update", "bulk_subscriptions_delete", "subscription_cancel"];
  const V2_BATCH_TYPES = ["discount_create", "discount_update", "discount_delete", "bulk_plans_create", "bulk_plans_update", "bulk_plans_delete", "onetime_create", "onetime_delete"];
  const VERSION = z.enum(["v1", "v2"]).optional().describe("Recharge API version for the batch. Default: v2 when the batch_type exists there, else v1.");
  const pickVersion = (version, batchType) => version ?? (V2_BATCH_TYPES.includes(batchType) ? "v2" : "v1");
  const batchClient = (rc, version) => (version === "v2" ? rc.v2.asyncBatch : rc.v1.asyncBatch);

  /** Register a tool that resolves the store itself and renders the bulk widget. */
  function bulkTool(name, description, inputSchema, fn) {
    const handler = async (params = {}) => {
      const { store: ref, ...rest } = params;
      let store;
      try {
        store = registry.resolve(ref);
        const payload = await wrap(store, await fn(rest, clientsFor(store).page, store));
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: await describeError(err, store?.alias) }] };
      }
    };
    registerAppTool(server, name, { description: description + WIDGET_NOTE, inputSchema, _meta: { ui: { resourceUri: viewUri("bulk") } } }, handler);
  }

  const BULK_ITEM = z.record(z.string(), z.unknown());

  bulkTool(
    "bulk_run",
    `Apply one tool to many inputs in a single call: e.g. tool "v2_charge_skip" with items [{ charge_id, body }, …], or "v2_subscription_cancel" with one item per subscription. Each item is the argument object that tool takes (without store); \`defaults\` is merged into every item (its \`body\` merges field by field), so shared fields go once. Items are validated up front; nothing runs if any item is invalid. Calls run 3 at a time by default, are retried on rate limits, and never abort the rest: the result lists every item as ok / failed (with the reason) / skipped. Use dry_run: true to validate and count without calling Recharge. Any tool from this server can be used except list, count and the bulk tools themselves.`,
    z.object({
      store: STORE,
      tool: z.string().describe("Name of the tool to apply, e.g. v2_charge_skip, v2_subscription_update, v2_subscription_cancel, v1_subscription_change_next_charge_date, v2_address_update"),
      items: z.array(BULK_ITEM).min(1).max(2000).describe("One argument object per call, e.g. [{ \"charge_id\": 123 }, { \"charge_id\": 456 }]"),
      defaults: BULK_ITEM.optional().describe("Arguments merged into every item, e.g. { \"body\": { \"cancellation_reason\": \"Customer request\" } }"),
      concurrency: z.number().int().min(1).max(8).optional().describe("Calls in flight at once (default 3). Recharge rate-limits around 2 requests/second per store, so keep this low."),
      stop_on_error: z.boolean().optional().describe("Stop starting new calls after the first failure; the rest are reported as skipped (default false)."),
      dry_run: z.boolean().optional().describe("Validate the items and report what would be called, without calling Recharge."),
      include_results: z.boolean().optional().describe("Include each call's response in the result (default true). Set false for large runs where only ok/failed matters."),
    }),
    async ({ tool, items, defaults, concurrency, stop_on_error, dry_run, include_results = true }, rc) => {
      const entry = TOOLS.get(tool);
      if (!entry) throw new Error(`Unknown tool "${tool}". Use the name of a tool from this server, e.g. v2_charge_skip.`);
      if (entry.isList || /_count$|_bulk_|^v[12]_async_batch_/.test(tool)) throw new Error(`bulk_run cannot wrap "${tool}". List and count tools already accept filters; the bulk and async batch tools are bulk already.`);
      const merged = items.map((item) => {
        const out = { ...(defaults ?? {}), ...item };
        if (defaults?.body && typeof defaults.body === "object" && item.body && typeof item.body === "object" && !Array.isArray(item.body)) out.body = { ...defaults.body, ...item.body };
        return out;
      });
      const invalid = [];
      const parsed = merged.map((args, index) => {
        const r = entry.schema.safeParse(args);
        if (!r.success) invalid.push({ index, input: args, error: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") });
        return r.success ? r.data : undefined;
      });
      if (invalid.length) throw new Error(`${invalid.length} of ${merged.length} items are not valid arguments for ${tool}; nothing was run.\n${invalid.slice(0, 10).map((v) => `#${v.index}: ${v.error}`).join("\n")}`);
      const summary = (r) => ({ ...r, tool, dry_run: Boolean(dry_run) });
      if (dry_run) {
        return summary({ total: parsed.length, succeeded: 0, failed: 0, skipped: parsed.length, halted: false, note: `Dry run: ${parsed.length} ${tool} call(s) would be made. Confirm with the user, then run again without dry_run.`, results: parsed.map((input, index) => ({ index, status: "skipped", input })) });
      }
      const run = await runBulk(parsed, (args) => entry.callFn(args, rc), { concurrency: concurrency ?? 3, stopOnError: Boolean(stop_on_error), describe: (e) => describeError(e) });
      run.results = run.results.map((r, i) => ({ ...r, input: parsed[i], ...(include_results ? {} : { result: undefined }) }));
      return summary(run);
    },
  );

  const TASK = z.record(z.string(), z.unknown());
  const TIMEOUT = z.number().int().min(5).max(600).optional().describe("How long to wait for the batch to finish, in seconds (default 120). If it is still running, the result says so and async_batch_status can be called later.");

  bulkTool(
    "async_batch_run",
    `Run a Recharge async batch end to end: create it, add all the tasks (in requests of 1,000; up to ${BATCH_MAX_TASKS} per batch), submit it for processing and wait for it to finish, then return the counts and the failed tasks with their reasons. Each task is the body that batch_type expects, e.g. for subscription_cancel { subscription_id, cancellation_reason }, for change_next_charge_date { subscription_id, date }, for discount_create the discount fields, for bulk_subscriptions_update { address_id, subscriptions: [ { id, … } ] }. Batch types — v1 (2021-01): ${V1_BATCH_TYPES.join(", ")}. v2 (2021-11): ${V2_BATCH_TYPES.join(", ")}. For actions with no batch type (skip charge, update a v2 subscription, …) use bulk_run.`,
    z.object({
      store: STORE,
      batch_type: z.string().describe("Recharge batch type, e.g. subscription_cancel, change_next_charge_date, discount_create, onetime_create, bulk_subscriptions_update"),
      version: VERSION,
      tasks: z.array(TASK).min(1).max(BATCH_MAX_TASKS).describe("One task body per record"),
      process: z.boolean().optional().describe("Submit the batch for processing once the tasks are added (default true). false leaves it unsubmitted for review."),
      wait: z.boolean().optional().describe("Wait for processing to finish and fetch failures (default true)."),
      timeout_seconds: TIMEOUT,
    }),
    async ({ batch_type, version, tasks, process = true, wait = true, timeout_seconds }, rc) => {
      const v = pickVersion(version, batch_type);
      const out = await runAsyncBatch(batchClient(rc, v), { batch_type, tasks, process, wait, timeoutMs: (timeout_seconds ?? 120) * 1000 });
      return { version: v, ...out };
    },
  );

  bulkTool(
    "async_batch_status",
    "Check on a Recharge async batch: its status and success / failure counts, plus the failed tasks with their reasons once it has finished. Optionally submit an unsubmitted batch for processing, and optionally wait for it to finish.",
    z.object({
      store: STORE,
      batch_id: id,
      version: z.enum(["v1", "v2"]).optional().describe("API version the batch was created with (default v1)"),
      process: z.boolean().optional().describe("Submit the batch for processing first, if it has not been (default false)."),
      wait: z.boolean().optional().describe("Wait until the batch finishes (default false)."),
      timeout_seconds: TIMEOUT,
    }),
    async ({ batch_id, version = "v1", process = false, wait = false, timeout_seconds }, rc) => {
      const client = batchClient(rc, version);
      let processed = false;
      if (process) {
        await client.process(batch_id);
        processed = true;
      }
      const { batch, timed_out } = await waitForBatch(client, batch_id, { timeoutMs: wait ? (timeout_seconds ?? 120) * 1000 : 0 });
      const out = { version, batch_id, processed, batch, timed_out: wait ? timed_out : undefined };
      if (batch?.status === "completed" || batch?.status === "failed") {
        if (batch.fail_task_count > 0) out.failed_tasks = await failedTasks(client, batch_id);
      } else {
        out.note = `Batch ${batch_id} is ${batch?.status ?? "unknown"}${batch?.status === "not_started" && !processed ? " and has not been submitted; call again with process: true to run it" : ""}.`;
      }
      return out;
    },
  );

  // ─── Bulk subscription actions ───────────────────────────────────────────────

  const SELECT = {
    subscription_ids: z.array(id).max(BATCH_MAX_TASKS).optional().describe("Subscriptions to act on. They are looked up first, so the preview shows their status and product."),
    query: z.record(z.string(), z.string()).optional().describe("Instead of ids: v2 subscription list filters, e.g. { \"customer_id\": \"123\" }, { \"address_id\": \"456\" }, { \"status\": \"active\", \"external_product_id\": \"789\" }. Every matching page is walked (up to max_items)."),
    max_items: z.number().int().min(1).max(BATCH_MAX_TASKS).optional().describe("Cap on subscriptions selected by query (default 5000)."),
    method: z.enum(["direct", "async_batch"]).optional().describe("direct (default): one v2 API call per subscription, a few at a time, with per-item results. async_batch: a Recharge async batch, better for many hundreds of subscriptions; the result reports the batch and any failed tasks."),
    concurrency: z.number().int().min(1).max(8).optional().describe("Calls in flight at once for the direct method (default 3)."),
    confirm: z.boolean().optional().describe("false or absent: PREVIEW ONLY, returns the subscriptions that would be affected and changes nothing. true: do it."),
  };

  /** Look up the targets, split them into eligible / skipped, and either preview or run the action. */
  /**
   * Ids that a store does not know may belong to one of the other configured
   * stores (a Recharge account per Shopify store). Look them up there so the
   * caller can be told which store to use instead of just "not found".
   */
  async function findOnOtherStores(store, ids) {
    const found = {};
    const others = registry.stores.filter((s) => s.alias !== store.alias);
    if (!ids.length || !others.length) return found;
    await Promise.all(others.map(async (other) => {
      try {
        const r = await selectSubscriptions((q) => clientsFor(other).page.v2.subscription.list(q), { ids: ids.slice(0, 200) });
        if (r.subscriptions.length) found[other.alias] = r.subscriptions.map((s) => s.id);
      } catch {
        /* a store we cannot read is simply not reported */
      }
    }));
    return found;
  }

  async function bulkSubscriptionAction(rc, store, params, { action, eligible, direct, taskFor, batchType, skipReason }) {
    const { subscription_ids, query, max_items, method = "direct", concurrency, confirm } = params;
    const done = action === "cancel" ? "cancelled" : "deleted";
    const list = (q) => rc.v2.subscription.list(q);
    const selected = await selectSubscriptions(list, { ids: subscription_ids, query }, { maxItems: max_items ?? 5000 });
    const elsewhere = selected.missing.length ? await findOnOtherStores(store, selected.missing) : {};
    const storeHint = Object.keys(elsewhere).length
      ? ` ${Object.entries(elsewhere).map(([alias, ids]) => `${ids.length} of the missing ids exist on store "${alias}"`).join("; ")}. Call again with store set to that alias for those ids.`
      : selected.missing.length && subscription_ids?.length && selected.missing.length === new Set(subscription_ids).size
        ? ` None of the ids exist on store "${store.alias}"${registry.stores.length > 1 ? " or any other configured store" : ""}. Check they are Recharge subscription ids (not Shopify contract, order or charge ids).`
        : "";
    const targets = selected.subscriptions.filter(eligible);
    const skipped = selected.subscriptions.filter((s) => !eligible(s));
    const base = {
      action,
      total_selected: selected.subscriptions.length,
      eligible: targets.length,
      skipped_count: skipped.length,
      ...(skipped.length ? { skipped: skipped.slice(0, 250).map(summarizeSubscription), skipped_reason: skipReason } : {}),
      ...(selected.missing.length ? { missing_ids: selected.missing, missing_note: `${selected.missing.length} id(s) were not found on store "${store.alias}".${storeHint}` } : {}),
      ...(Object.keys(elsewhere).length ? { missing_found_on_other_stores: elsewhere } : {}),
      ...(selected.truncated ? { truncated: true, truncated_note: "The query matched more subscriptions than max_items; only these were selected." } : {}),
    };
    if (!confirm) {
      return {
        ...base,
        preview: true,
        subscriptions: targets.slice(0, 250).map(summarizeSubscription),
        note: targets.length
          ? `PREVIEW: ${targets.length} subscription(s) would be ${done}. Nothing has changed. Show the user this list, and call again with confirm: true to proceed.`
          : `No subscriptions to ${action} on store "${store.alias}".${storeHint}`,
      };
    }
    if (!targets.length) return { ...base, note: `Nothing to ${action}: no eligible subscriptions matched on store "${store.alias}".${storeHint}` };
    if (method === "async_batch") {
      const tasks = taskFor(targets);
      const out = await runAsyncBatch(rc.v1.asyncBatch, { batch_type: batchType, tasks, process: true, wait: true, timeoutMs: 180000 });
      return { ...base, version: "v1", ...out };
    }
    const run = await runBulk(targets, (s) => direct(s), { concurrency: concurrency ?? 3, describe: async (e) => (e?.response?.status === 404 ? `Recharge answered 404 (${await describeError(e)}) although the subscription was just listed on store "${store.alias}"` : describeError(e)) });
    run.results = run.results.map((r, i) => ({ ...r, input: { subscription_id: targets[i].id, product_title: targets[i].product_title, customer_id: targets[i].customer_id } }));
    return { ...base, tool: `v2_subscription_${action}`, ...run };
  }

  bulkTool(
    "subscription_bulk_cancel",
    "Cancel many subscriptions at once, chosen by subscription_ids or by a query (customer_id, address_id, status, external_product_id …). Only active subscriptions are cancelled; already cancelled or expired ones are reported as skipped. WITHOUT confirm: true this is a preview: it returns the subscriptions that would be cancelled and changes nothing. Preview first, show the user, then call again with confirm: true. Runs one v2 cancel per subscription (direct) or a Recharge async batch (method: async_batch) for large sets.",
    z.object({
      store: STORE,
      ...SELECT,
      cancellation_reason: z.string().min(1).describe("Reason recorded on each subscription (required by Recharge), e.g. \"Customer request\""),
      cancellation_reason_comments: z.string().optional(),
      send_email: z.boolean().optional().describe("Send Recharge's cancellation email to the customer (default: the store's setting)."),
    }),
    async ({ cancellation_reason, cancellation_reason_comments, send_email, ...params }, rc, store) => {
      const body = { cancellation_reason, ...(cancellation_reason_comments !== undefined ? { cancellation_reason_comments } : {}), ...(send_email !== undefined ? { send_email } : {}) };
      return bulkSubscriptionAction(rc, store, params, {
        action: "cancel",
        eligible: (s) => s.status === "active",
        skipReason: "not active (already cancelled or expired)",
        direct: (s) => rc.v2.subscription.cancel(s.id, body),
        batchType: "subscription_cancel",
        taskFor: (targets) => targets.map((s) => ({ subscription_id: s.id, ...body })),
      });
    },
  );

  bulkTool(
    "subscription_bulk_delete",
    "Permanently delete many subscriptions at once (any status), chosen by subscription_ids or by a query (customer_id, address_id, status …). Deleting is irreversible; to stop future charges but keep history, use subscription_bulk_cancel instead. WITHOUT confirm: true this is a preview: it returns the subscriptions that would be deleted and changes nothing. Preview first, show the user, then call again with confirm: true. Runs one v2 delete per subscription (direct) or a Recharge async batch grouped by address (method: async_batch) for large sets.",
    z.object({
      store: STORE,
      ...SELECT,
      send_email: z.boolean().optional().describe("Send Recharge's subscription-deleted email to the customer (default: the store's setting)."),
    }),
    async ({ send_email, ...params }, rc, store) => {
      const body = send_email !== undefined ? { send_email } : undefined;
      const sub = rc.v2.subscription;
      return bulkSubscriptionAction(rc, store, params, {
        action: "delete",
        eligible: () => true,
        direct: (s) => sub._delete(`${sub.url}/${s.id}`, body),
        batchType: "bulk_subscriptions_delete",
        taskFor: (targets) => tasksByAddress(targets, () => (body ?? {})),
      });
    },
  );

  return server;
}
