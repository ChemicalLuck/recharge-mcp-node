// Unit tests for server/bulk.js with fake clients: no network. Run by `npm test`.
import assert from "node:assert/strict";
import { runBulk, withRetry, isTransient, collectPages, pickFields, runAsyncBatch, waitForBatch, failedTasks, nextPageParam, selectSubscriptions, tasksByAddress, summarizeSubscription } from "../server/bulk.js";

const http = (status, headers = {}) => Object.assign(new Error(`HTTP Error Response: ${status}`), { response: { status, headers: new Map(Object.entries(headers)) } });
const tick = () => new Promise((r) => setImmediate(r));

// ─── runBulk ─────────────────────────────────────────────────────────────────
{
  let inFlight = 0; let peak = 0;
  const seen = [];
  const run = await runBulk([1, 2, 3, 4, 5, 6, 7], async (n) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await tick(); await tick();
    inFlight--; seen.push(n);
    if (n === 4) throw new Error("boom");
    return n * 10;
  }, { concurrency: 3 });
  assert.equal(peak, 3, "at most `concurrency` calls in flight");
  assert.deepEqual(run.results.map((r) => r.status), ["ok", "ok", "ok", "failed", "ok", "ok", "ok"]);
  assert.equal(run.results[3].error, "boom");
  assert.equal(run.results[6].result, 70);
  assert.deepEqual([run.total, run.succeeded, run.failed, run.skipped, run.halted], [7, 6, 1, 0, false]);
  assert.equal(seen.length, 7, "a plain error is not retried");
  console.log("✓ runBulk: concurrency cap, ordered per-item outcomes, non-transient errors not retried");
}
{
  let calls = 0;
  const run = await runBulk(["a"], async () => { calls++; if (calls < 3) throw http(429, { "retry-after": "0" }); return "done"; }, { baseDelay: 1 });
  assert.equal(run.succeeded, 1); assert.equal(calls, 3, "429 is retried");
  calls = 0;
  const gaveUp = await runBulk(["a"], async () => { calls++; throw http(503); }, { retries: 2, baseDelay: 1 });
  assert.equal(gaveUp.failed, 1); assert.equal(calls, 3, "retries + 1 attempts, then reported as failed");
  assert.equal(gaveUp.results[0].http_status, 503);
  assert.ok(isTransient(new Error("Recharge API Error: Max retries reached")), "library give-up counts as transient");
  assert.ok(!isTransient(http(404)));
  await assert.rejects(withRetry(() => { throw http(422); }, { baseDelay: 1 }), /422/);
  console.log("✓ runBulk: retries on 429/5xx with backoff, gives up cleanly");
}
{
  const run = await runBulk([1, 2, 3, 4], async (n) => { if (n === 2) throw new Error("no"); return n; }, { concurrency: 1, stopOnError: true });
  assert.deepEqual(run.results.map((r) => r.status), ["ok", "failed", "skipped", "skipped"]);
  assert.deepEqual([run.succeeded, run.failed, run.skipped, run.halted], [1, 1, 2, true]);
  const none = await runBulk([], async () => 1);
  assert.equal(none.total, 0);
  console.log("✓ runBulk: stop_on_error skips the rest; empty input is fine");
}

// ─── collectPages / pickFields ───────────────────────────────────────────────
{
  const queries = [];
  const pages = { start: { subscriptions: [{ id: 1 }, { id: 2 }], next_cursor: "c2" }, c2: { subscriptions: [{ id: 3 }, { id: 4 }], next_cursor: "c3" }, c3: { subscriptions: [{ id: 5 }] } };
  const list = async (q) => { queries.push(q); return pages[q.cursor ?? "start"]; };
  const all = await collectPages(list, { status: "active", limit: "2" });
  assert.deepEqual(all.subscriptions.map((s) => s.id), [1, 2, 3, 4, 5]);
  assert.equal(all.pages_fetched, 3); assert.ok(!all.truncated); assert.match(all.page_note, /3 pages/);
  assert.deepEqual(queries[1], { limit: "2", cursor: "c2" }, "cursor pages carry only limit + cursor");
  const capped = await collectPages(list, { limit: "2" }, { maxItems: 3 });
  assert.deepEqual(capped.subscriptions.map((s) => s.id), [1, 2, 3]);
  assert.ok(capped.truncated); assert.equal(capped.next_cursor, "c3"); assert.match(capped.page_note, /more exist/);
  const v1 = async (q) => (q.page_info ? { charges: [{ id: 9 }] } : { charges: [{ id: 8 }], next_page_info: "p2" });
  const v1all = await collectPages(v1, { status: "queued" });
  assert.deepEqual(v1all.charges.map((c) => c.id), [8, 9]);
  assert.deepEqual(nextPageParam({ next_page: 3 }), ["page", "3"]);
  assert.deepEqual(pickFields([{ id: 1, status: "active", address: { zip: "SW1", city: "London" }, extra: 1 }], ["status", "address.zip", "missing"]), [{ id: 1, status: "active", "address.zip": "SW1" }]);
  assert.deepEqual(pickFields([{ id: 1 }], []), [{ id: 1 }]);
  console.log("✓ collectPages walks v2 cursors and v1 page_info with a cap; pickFields projects dotted paths");
}

// ─── Async batches ───────────────────────────────────────────────────────────
function fakeBatchClient({ statuses = ["processing", "completed"], failed = 0, tasks = [] } = {}) {
  const log = { created: [], added: [], processed: [], gets: 0 };
  let i = 0;
  return {
    log,
    create: async (body) => { log.created.push(body); return { async_batch: { id: 77, batch_type: body.batch_type, status: "not_started", version: "2021-01" } }; },
    createTask: async (id, body) => { log.added.push(body.tasks.length); return { count: body.tasks.length }; },
    process: async (id) => { log.processed.push(id); return {}; },
    get: async (id) => { log.gets++; const status = statuses[Math.min(i++, statuses.length - 1)]; return { async_batch: { id, status, total_task_count: tasks.length, fail_task_count: failed, success_task_count: tasks.length - failed } }; },
    listTasks: async (id, q) => ({ tasks, count: tasks.length }),
  };
}
{
  const tasks = Array.from({ length: 2500 }, (_, n) => ({ subscription_id: n }));
  const client = fakeBatchClient({ statuses: ["processing", "processing", "completed"], failed: 1, tasks: [{ id: 1, status: "success", body: {} }, { id: 2, status: "failed", body: { subscription_id: 9 }, result: "Not found" }] });
  const out = await runAsyncBatch(client, { batch_type: "subscription_cancel", tasks, sleepFn: async () => {} });
  assert.deepEqual(client.log.created, [{ batch_type: "subscription_cancel" }]);
  assert.deepEqual(client.log.added, [1000, 1000, 500], "tasks added in chunks of 1,000");
  assert.deepEqual(client.log.processed, [77]);
  assert.equal(out.batch_id, 77); assert.equal(out.tasks_added, 2500); assert.equal(out.processed, true); assert.equal(out.timed_out, false);
  assert.equal(out.batch.status, "completed");
  assert.deepEqual(out.failed_tasks.map((t) => t.id), [2], "only failed tasks are returned");
  console.log("✓ runAsyncBatch: create → chunked tasks → process → poll → failed tasks");
}
{
  const client = fakeBatchClient();
  const out = await runAsyncBatch(client, { batch_type: "discount_create", tasks: [{ body: { code: "X" } }, { code: "Y" }], process: false });
  assert.equal(client.log.processed.length, 0); assert.equal(out.processed, false); assert.match(out.note, /NOT been submitted/);
  const noWait = await runAsyncBatch(fakeBatchClient(), { batch_type: "discount_create", tasks: [{ code: "Y" }], wait: false });
  assert.equal(noWait.processed, true); assert.match(noWait.note, /async_batch_status/);
  await assert.rejects(runAsyncBatch(client, { batch_type: "x", tasks: [] }), /non-empty/);
  await assert.rejects(runAsyncBatch(client, { batch_type: "x", tasks: new Array(10001).fill({}) }), /at most 10000/);
  const stuck = fakeBatchClient({ statuses: ["processing"] });
  const w = await waitForBatch(stuck, 77, { timeoutMs: 20, pollMs: 1 });
  assert.equal(w.timed_out, true); assert.ok(stuck.log.gets > 1);
  const once = await waitForBatch(stuck, 77, { timeoutMs: 0 });
  assert.equal(once.batch.status, "processing");
  assert.deepEqual(await failedTasks(fakeBatchClient({ tasks: [{ id: 1, status: "failed" }, { id: 2, status: "success" }] }), 77), [{ id: 1, status: "failed" }]);
  console.log("✓ runAsyncBatch: process/wait flags, size guards, poll timeout");
}
// ─── Subscription selection ──────────────────────────────────────────────────
{
  const db = { 1: { id: 1, status: "active", address_id: 10, product_title: "Razor", customer_id: 5 }, 2: { id: 2, status: "cancelled", address_id: 10 }, 3: { id: 3, status: "active", address_id: 11 } };
  const queries = [];
  const list = async (q) => {
    queries.push(q);
    if (q.ids) return { subscriptions: q.ids.split(",").map((i) => db[i]).filter(Boolean) };
    return q.cursor ? { subscriptions: [db[3]] } : { subscriptions: [db[1], db[2]], next_cursor: "n" };
  };
  const byIds = await selectSubscriptions(list, { ids: [1, 2, 99, 1] });
  assert.deepEqual(byIds.subscriptions.map((s) => s.id), [1, 2]); assert.deepEqual(byIds.missing, [99]);
  assert.equal(queries[0].ids, "1,2,99", "ids are de-duplicated and looked up via the ids filter");
  const many = await selectSubscriptions(list, { ids: Array.from({ length: 250 }, (_, i) => i + 1000) });
  assert.equal(queries.filter((q) => q.ids).length, 1 + 3, "ids are looked up 100 at a time"); assert.equal(many.missing.length, 250);
  const byQuery = await selectSubscriptions(list, { query: { customer_id: "5" } });
  assert.deepEqual(byQuery.subscriptions.map((s) => s.id), [1, 2, 3]); assert.equal(byQuery.truncated, false);
  assert.equal(queries.at(-2).limit, "250", "query selection asks for full pages");
  const capped = await selectSubscriptions(list, { query: { customer_id: "5" } }, { maxItems: 2 });
  assert.equal(capped.subscriptions.length, 2); assert.equal(capped.truncated, true);
  await assert.rejects(selectSubscriptions(list, {}), /subscription_ids, or a query/);
  await assert.rejects(selectSubscriptions(list, { query: {} }), /subscription_ids, or a query/);
  assert.deepEqual(tasksByAddress([db[1], db[2], db[3]], () => ({ send_email: false })), [
    { address_id: 10, subscriptions: [{ id: 1, send_email: false }, { id: 2, send_email: false }] },
    { address_id: 11, subscriptions: [{ id: 3, send_email: false }] },
  ]);
  assert.deepEqual(Object.keys(summarizeSubscription({ id: 1, status: "cancelled", cancelled_at: "2026-01-01", secret: 1 })).includes("secret"), false);
  console.log("✓ selectSubscriptions by ids (chunked, missing reported) and by query (capped); tasksByAddress groups for v1 bulk");
}
console.log("\nbulk checks passed");
