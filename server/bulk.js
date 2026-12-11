// Bulk execution helpers, independent of MCP so they can be unit-tested.
//
// runBulk     — apply one call to many inputs with a concurrency cap, retries on
//               rate limiting, and a per-item outcome list instead of one thrown error.
// collectPages — walk a single-page list call until it runs out or a cap is hit.
// runAsyncBatch / waitForBatch — Recharge's own server-side batches, driven end to end.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const httpStatus = (err) => (err && err.response && typeof err.response.status === "number" ? err.response.status : undefined);

/** True for errors that are worth retrying: rate limits, server errors, the library's own retry give-up. */
export function isTransient(err) {
  const status = httpStatus(err);
  if (status === 429 || (status !== undefined && status >= 500)) return true;
  return /Max retries reached|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(err?.message ?? "");
}

function retryDelay(err, attempt, base) {
  const header = err?.response?.headers?.get?.("retry-after");
  const secs = header ? Number(header) : NaN;
  if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 30000);
  return Math.min(base * 2 ** attempt, 15000);
}

/** Call `fn` again on transient failures, backing off between attempts. */
export async function withRetry(fn, { retries = 3, baseDelay = 1000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !isTransient(err)) throw err;
      await sleep(retryDelay(err, attempt, baseDelay));
    }
  }
}

/**
 * Run `fn(item, index)` for every item with at most `concurrency` in flight.
 * Never throws for an item: each outcome is recorded as ok/failed. With
 * `stopOnError`, no new items start after the first failure and the rest are
 * reported as skipped. `describe(err)` turns an error into text.
 */
export async function runBulk(items, fn, { concurrency = 3, retries = 3, stopOnError = false, describe = (e) => e?.message ?? String(e), baseDelay = 1000 } = {}) {
  const results = new Array(items.length);
  let next = 0;
  let halted = false;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      if (halted) {
        results[index] = { index, status: "skipped" };
        continue;
      }
      const item = items[index];
      try {
        const result = await withRetry(() => fn(item, index), { retries, baseDelay });
        results[index] = { index, status: "ok", result };
      } catch (err) {
        results[index] = { index, status: "failed", error: await describe(err), http_status: httpStatus(err) };
        if (stopOnError) halted = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, worker));
  const count = (s) => results.filter((r) => r.status === s).length;
  return { total: items.length, succeeded: count("ok"), failed: count("failed"), skipped: count("skipped"), halted, results };
}

/** Query key that continues a single-page list result, and its value. */
export function nextPageParam(page) {
  if (page?.next_cursor) return ["cursor", page.next_cursor];
  if (page?.next_page_info) return ["page_info", page.next_page_info];
  if (page?.next_page) return ["page", String(page.next_page)];
  return undefined;
}

/**
 * Walk a single-page list call (`list(query)` returning `{ [key]: items, next_* }`)
 * until it is exhausted or `maxItems` is reached. Returns the merged page plus
 * `pages_fetched` and `truncated`.
 */
export async function collectPages(list, query = {}, { maxItems = 5000, maxPages = 200 } = {}) {
  let page = await list(query);
  const key = Object.keys(page).find((k) => Array.isArray(page[k])) ?? "items";
  const items = [...(page[key] ?? [])];
  let pages = 1;
  let cont = nextPageParam(page);
  while (cont && items.length < maxItems && pages < maxPages) {
    const { [cont[0] === "cursor" ? "page" : "cursor"]: _drop, ...rest } = query;
    // Recharge rejects cursor requests that carry filters other than limit.
    const nextQuery = cont[0] === "cursor" ? { ...(rest.limit ? { limit: rest.limit } : {}), cursor: cont[1] } : { ...rest, [cont[0]]: cont[1] };
    page = await list(nextQuery);
    items.push(...(page[key] ?? []));
    pages++;
    cont = nextPageParam(page);
  }
  const truncated = Boolean(cont) && items.length >= maxItems;
  const out = { [key]: truncated ? items.slice(0, maxItems) : items, count: Math.min(items.length, maxItems), pages_fetched: pages };
  if (truncated || (cont && pages >= maxPages)) {
    out.truncated = true;
    out.next_cursor = page.next_cursor;
    out.next_page_info = page.next_page_info;
    out.next_page = page.next_page;
    out.page_note = `Stopped after ${out.count} items; more exist. Narrow the query, or raise max_items.`;
  } else {
    out.page_note = pages > 1 ? `Complete result set across ${pages} pages.` : "This is the complete result set.";
  }
  return out;
}

const getPath = (obj, path) => path.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);

/** Keep only `fields` (dotted paths allowed) of each record; `id` is always kept. */
export function pickFields(items, fields) {
  if (!fields?.length) return items;
  const wanted = fields.includes("id") ? fields : ["id", ...fields];
  return items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const out = {};
    for (const f of wanted) {
      const v = getPath(item, f);
      if (v !== undefined) out[f] = v;
    }
    return out;
  });
}

export const BATCH_TASK_CHUNK = 1000;
export const BATCH_MAX_TASKS = 10000;
export const BATCH_DONE = new Set(["completed", "failed"]);

const batchOf = (res) => res?.async_batch ?? res;

/**
 * Poll a Recharge async batch until it finishes or `timeoutMs` passes.
 * `client` is a library asyncBatch resource with get(id) and listTasks(id, query).
 */
export async function waitForBatch(client, batchId, { timeoutMs = 120000, pollMs = 2000, sleepFn = sleep } = {}) {
  const started = Date.now();
  let batch = batchOf(await client.get(batchId));
  while (!BATCH_DONE.has(batch?.status) && Date.now() - started < timeoutMs) {
    await sleepFn(pollMs);
    batch = batchOf(await client.get(batchId));
  }
  return { batch, timed_out: !BATCH_DONE.has(batch?.status) };
}

/** Fetch every task of a batch (walking pages) and return the failed ones. */
export async function failedTasks(client, batchId, { maxTasks = BATCH_MAX_TASKS } = {}) {
  const all = await collectPages((q) => client.listTasks(batchId, q), { limit: "250" }, { maxItems: maxTasks });
  const tasks = all.tasks ?? [];
  return tasks.filter((t) => t.status === "failed" || t.status === "error");
}

/**
 * Create a batch, add every task in chunks of 1000, optionally submit it for
 * processing and wait for it to finish. Returns the final batch record plus
 * the failed tasks when the batch reached a terminal state.
 */
export async function runAsyncBatch(client, { batch_type, tasks, process = true, wait = true, timeoutMs = 120000, pollMs = 2000, sleepFn = sleep }) {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error("tasks must be a non-empty array of task bodies");
  if (tasks.length > BATCH_MAX_TASKS) throw new Error(`A batch may hold at most ${BATCH_MAX_TASKS} tasks (got ${tasks.length}); split the work into several batches`);
  const created = batchOf(await client.create({ batch_type }));
  const batchId = created.id;
  let added = 0;
  for (let i = 0; i < tasks.length; i += BATCH_TASK_CHUNK) {
    const chunk = tasks.slice(i, i + BATCH_TASK_CHUNK).map((body) => (body && typeof body === "object" && "body" in body && Object.keys(body).length === 1 ? body : { body }));
    await withRetry(() => client.createTask(batchId, { tasks: chunk }));
    added += chunk.length;
  }
  const out = { batch_id: batchId, batch_type, tasks_added: added, processed: false };
  if (!process) {
    out.batch = batchOf(await client.get(batchId));
    out.note = `Batch ${batchId} holds ${added} tasks and has NOT been submitted. Call async_batch_status with process: true, or v${created.version === "2021-11" ? 2 : 1}_async_batch_process, to run it.`;
    return out;
  }
  await withRetry(() => client.process(batchId));
  out.processed = true;
  if (!wait) {
    out.batch = batchOf(await client.get(batchId));
    out.note = `Batch ${batchId} is processing. Call async_batch_status with batch_id ${batchId} to check progress and failures.`;
    return out;
  }
  const { batch, timed_out } = await waitForBatch(client, batchId, { timeoutMs, pollMs, sleepFn });
  out.batch = batch;
  out.timed_out = timed_out;
  if (timed_out) {
    out.note = `Batch ${batchId} was still ${batch?.status} after ${Math.round(timeoutMs / 1000)}s. Call async_batch_status with batch_id ${batchId} later.`;
  } else if (batch?.fail_task_count > 0) {
    out.failed_tasks = await failedTasks(client, batchId);
  }
  return out;
}

const ID_CHUNK = 100;

/**
 * Resolve the subscriptions a bulk action targets, either by explicit ids
 * (looked up in chunks through the list endpoint's `ids` filter, so their
 * current status is known) or by list filters. `list(query)` returns one page.
 * Returns the records found plus any requested ids that no longer exist.
 */
export async function selectSubscriptions(list, { ids, query }, { maxItems = 5000 } = {}) {
  if (ids?.length) {
    const wanted = [...new Set(ids.map(Number))];
    const found = [];
    for (let i = 0; i < wanted.length; i += ID_CHUNK) {
      const chunk = wanted.slice(i, i + ID_CHUNK);
      const page = await withRetry(() => collectPages(list, { ids: chunk.join(","), limit: "250" }, { maxItems: chunk.length }));
      found.push(...(page.subscriptions ?? []));
    }
    const got = new Set(found.map((s) => Number(s.id)));
    return { subscriptions: found, missing: wanted.filter((n) => !got.has(n)), truncated: false };
  }
  if (query && Object.keys(query).length) {
    const page = await collectPages(list, { limit: "250", ...query }, { maxItems });
    return { subscriptions: page.subscriptions ?? [], missing: [], truncated: Boolean(page.truncated) };
  }
  throw new Error("Give subscription_ids, or a query with filters such as customer_id, address_id or status, to choose which subscriptions to act on.");
}

/** Compact, widget-friendly summary of a subscription. */
export const summarizeSubscription = (s) => ({
  id: s.id,
  status: s.status,
  product_title: s.product_title,
  variant_title: s.variant_title,
  quantity: s.quantity,
  next_charge_scheduled_at: s.next_charge_scheduled_at,
  customer_id: s.customer_id,
  address_id: s.address_id,
  ...(s.cancelled_at ? { cancelled_at: s.cancelled_at } : {}),
});

/** Group subscriptions into v1 bulk task bodies, one per address (the v1 bulk endpoints are address-scoped). */
export function tasksByAddress(subscriptions, itemFields = () => ({})) {
  const byAddress = new Map();
  for (const s of subscriptions) {
    if (!byAddress.has(s.address_id)) byAddress.set(s.address_id, []);
    byAddress.get(s.address_id).push({ id: s.id, ...itemFields(s) });
  }
  return [...byAddress].map(([address_id, subs]) => ({ address_id, subscriptions: subs }));
}
