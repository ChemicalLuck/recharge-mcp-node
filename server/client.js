// One Recharge client pair per configured store.
//
// The API library's `list` methods walk every page and return one flat array,
// which on a real store can mean tens of thousands of records. `page` is a
// client whose pagination is replaced by a single-page fetch that reports the
// next cursor (v2) or page number (v1); `all` keeps the original behaviour for
// callers that pass `all_pages: true`.
import { Recharge } from "@chemicalluck/recharge-api-node";

const V2 = "2021-11";
const cache = new Map();

export function clientsFor(store) {
  if (!cache.has(store.alias)) {
    cache.set(store.alias, { all: fixBulkPaths(fixVersionHeader(new Recharge(store.token))), page: singlePage(fixBulkPaths(fixVersionHeader(new Recharge(store.token)))) });
  }
  return cache.get(store.alias);
}

/**
 * The library's bulk endpoints point at paths Recharge does not serve. The real
 * ones (per developer.rechargepayments.com) are scoped to a parent record:
 *   v1 subscriptions bulk  → /addresses/{address_id}/subscriptions-bulk
 *   v2 plans bulk          → /products/{external_product_id}/plans-bulk
 *   v2 async batches       → /async_batches (the library uses /batch)
 */
export function fixBulkPaths(recharge) {
  const sub = recharge.v1.subscription;
  const subUrl = (addressId) => `${sub.baseUrl}/addresses/${addressId}/subscriptions-bulk`;
  sub.bulkCreate = (addressId, body) => sub._post(subUrl(addressId), body);
  sub.bulkUpdate = (addressId, body) => sub._put(subUrl(addressId), body);
  sub.bulkDelete = (addressId, body) => sub._delete(subUrl(addressId), body);

  const plan = recharge.v2.plan;
  const planUrl = (productId) => `${plan.baseUrl}/products/${productId}/plans-bulk`;
  plan.bulkCreate = (productId, body) => plan._post(planUrl(productId), body);
  plan.bulkUpdate = (productId, body) => plan._put(planUrl(productId), body);
  plan.bulkDelete = (productId, body) => plan._delete(planUrl(productId), body);

  recharge.v2.asyncBatch.resource = "async_batches";
  return recharge;
}

/**
 * The library sets the API version in an `X-Recharge-API-Version` header, which
 * Recharge ignores — every request is then served as 2021-01, so v2 endpoints
 * 404 and v2 responses lose their cursors. The real header is `X-Recharge-Version`.
 */
export function fixVersionHeader(recharge) {
  const client = recharge.client;
  client._setVersion = function setVersion(version) {
    this._headers["X-Recharge-Version"] = version;
    this._headers["X-Recharge-API-Version"] = version;
  };
  client._setVersion(client._headers["X-Recharge-API-Version"] ?? "2021-01");
  return recharge;
}

/** v1 paginates with a Link header; Recharge now puts a `page_info` cursor in it (older accounts used `page`). */
function nextFromLink(response) {
  const link = response.headers?.get?.("link") ?? "";
  const match = link.match(/<([^>]+)>;\s*rel="next"/);
  if (!match) return {};
  try {
    const params = new URL(match[1]).searchParams;
    if (params.get("page_info")) return { next_page_info: params.get("page_info") };
    if (params.get("page")) return { next_page: Number(params.get("page")) };
  } catch {
    /* ignore malformed link */
  }
  return {};
}

function singlePage(recharge) {
  const client = recharge.client;
  client.paginate = async function paginateOnePage(url, version, key, query) {
    this._setVersion(version);
    const params = query && Object.keys(query).length ? query : undefined;
    const response = await this._request("GET", url, params);
    const data = await this._extractData(response);
    const items = data[key] ?? [];
    const out = { [key]: items, count: items.length };
    if (version === V2) {
      if (data.next_cursor) out.next_cursor = data.next_cursor;
      if (data.previous_cursor) out.previous_cursor = data.previous_cursor;
    } else {
      Object.assign(out, nextFromLink(response));
    }
    const nextKey = out.next_cursor ? "cursor" : out.next_page_info ? "page_info" : out.next_page ? "page" : undefined;
    out.page_note = nextKey
      ? `More results exist. Pass query.${nextKey} = ${JSON.stringify(out.next_cursor ?? out.next_page_info ?? String(out.next_page))} (with the same limit) for the next page, or all_pages: true to fetch everything.`
      : "This is the complete result set.";
    return out;
  };
  return recharge;
}

/** Human-readable error text; reads the API's JSON error body when there is one. */
export async function describeError(err, storeAlias) {
  const where = storeAlias ? ` (${storeAlias})` : "";
  if (err && err.response && typeof err.response.status === "number") {
    let detail = "";
    try {
      const text = await err.response.text();
      try {
        const json = JSON.parse(text);
        detail = json.errors ? JSON.stringify(json.errors) : json.error ?? text;
      } catch {
        detail = text;
      }
    } catch {
      /* body already consumed */
    }
    const status = err.response.status;
    const hint = status === 401 ? " The API token was rejected; check stores.json." : status === 429 ? " Rate limited; try again shortly." : "";
    return `Recharge API error${where} HTTP ${status}${detail ? `: ${String(detail).slice(0, 800)}` : ""}${hint}`;
  }
  return `${err?.name === "StoreError" ? "" : `Error${where}: `}${err?.message ?? String(err)}`;
}

const portals = new Map();
/**
 * Origin of the store's merchant portal (e.g. https://frictionfreeshaving-sp.admin.rechargeapps.com),
 * from the v2 store record, fetched once per store so widgets can link into the right admin.
 */
export function portalFor(store) {
  if (!portals.has(store.alias)) {
    const promise = clientsFor(store).page.v2.store
      .get()
      .then((data) => {
        const url = data?.store?.merchant_portal_base_url;
        return url ? new URL(url).origin : undefined;
      })
      .catch(() => undefined);
    portals.set(store.alias, promise);
  }
  return portals.get(store.alias);
}
