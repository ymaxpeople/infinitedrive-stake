/**
 * Same-origin CometBFT JSON-RPC relay for the Infinite Drive stake page.
 * Used by worker/index.js (Cloudflare Workers). Works as a Pages Function too: onRequest = relay.
 *
 * Why: public Infinite Drive Comet RPCs send no Access-Control-Allow-Origin
 * (comet-rpc.infinitedrive.xyz, comet-rpc.infinitepanda.xyz) or only allow localhost
 * (comet-rpc-infinite.mschihuahua.org), so the browser page must go through this relay.
 *
 * Behaviour:
 *  - /comet-rpc[/<route>][?query]  ->  <upstream>/<route>[?query]   ("/" when no route)
 *  - GET and POST only (HEAD/others -> 405). POST body max 2 MiB (-> 413).
 *  - Upstreams tried in fixed order, 20 s timeout each.
 *    2xx/3xx -> returned as-is; 4xx -> passed through (JSON-RPC errors), no fallback;
 *    5xx / network error / timeout -> next upstream; all failed -> 502 JSON with details.
 *  - Response headers: Content-Type (from upstream), X-Upstream, Cache-Control: no-store.
 * Hardening (not an open proxy): upstream host is never taken from the request; only the
 * three hard-coded origins below are contacted, and the route must be a single CometBFT
 * route name ([A-Za-z0-9_]), so no path traversal / host injection is possible.
 */
export const PREFIX = "/comet-rpc";
export const UPSTREAMS = [
  "https://comet-rpc.infinitedrive.xyz",
  "https://comet-rpc-infinite.mschihuahua.org",
  "https://comet-rpc.infinitepanda.xyz",
];
const MAX_BODY = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const ROUTE_RE = /^\/[A-Za-z0-9_]*$/;
const BLOCKED_ROUTES = new Set(["/websocket"]);

function json(status, obj, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

export async function relay({ request }) {
  const method = request.method;
  if (method !== "GET" && method !== "POST") {
    return json(405, { error: `${method} not supported` }, { Allow: "GET, POST" });
  }

  const url = new URL(request.url);
  let rest = url.pathname.slice(PREFIX.length) || "/";
  if (!rest.startsWith("/")) rest = "/" + rest;
  if (rest.length > 1 && rest.endsWith("/")) rest = rest.slice(0, -1);
  if (!ROUTE_RE.test(rest) || BLOCKED_ROUTES.has(rest)) {
    return json(400, { error: "unsupported Comet RPC route", route: rest });
  }
  const target = rest + url.search;

  let body = null;
  if (method === "POST") {
    const declared = Number(request.headers.get("Content-Length") || 0);
    if (declared > MAX_BODY) return json(413, { error: "body too large" });
    body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY) return json(413, { error: "body too large" });
  }

  const errors = [];
  for (const up of UPSTREAMS) {
    let r;
    try {
      r = await fetch(up + target, {
        method,
        body,
        headers: { "Content-Type": "application/json", "User-Agent": "infinitedrive-delegate-relay" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "follow",
      });
    } catch (e) {
      // network / timeout -> next upstream
      errors.push(`${up}: ${e && e.name === "TimeoutError" ? `timeout ${TIMEOUT_MS / 1000}s` : String(e)}`);
      continue;
    }
    if (r.status >= 500) {
      errors.push(`${up}: HTTP ${r.status}`);
      try { await r.body?.cancel(); } catch {}
      continue;
    }
    let data;
    try {
      data = await r.arrayBuffer();
    } catch (e) {
      errors.push(`${up}: ${String(e)}`);
      continue;
    }
    const is4xx = r.status >= 400;
    return new Response(data, {
      status: r.status,
      headers: {
        "Content-Type": is4xx ? "application/json" : r.headers.get("Content-Type") || "application/json",
        "X-Upstream": up,
        "Cache-Control": "no-store",
      },
    });
  }
  return json(502, { error: "all upstream Comet RPCs failed", details: errors });
}
