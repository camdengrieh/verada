import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { bodyLimit } from "hono/body-limit";
import { clientIp, RateLimiter } from "./security.js";

/**
 * Zama relayer proxy for the browser. Zama's mainnet relayer requires an API key that a static site
 * cannot hold, so the web app points `@zama-fhe/sdk` at `<publisher>/api/zama-relayer` and this
 * route adds the key. Only what the browser SDK calls for encrypted inputs and user decryption is
 * forwarded; public decryption (the keeper's) is not.
 *
 * The SDK appends `v2/...` to its `relayerUrl`, so the upstream is the relayer base
 * (`https://relayer.mainnet.zama.org`, or `ZAMA_RELAYER_URL`). The FHE public key and CRS that
 * `v2/keyurl` points at are public object-store files the browser fetches directly, without a key.
 *
 * Nothing identifying is forwarded (no IP, origin or cookies) and requests are never logged with
 * bodies, job ids or IPs. The API key is never logged or echoed.
 */
export const ZAMA_RELAYER_PREFIX = "/api/zama-relayer";
export const DEFAULT_ZAMA_RELAYER_URL = "https://relayer.mainnet.zama.org";

const JOB = "[A-Za-z0-9_-]{1,128}";
/** Operations that are queued as jobs: `POST <op>` then `GET <op>/<jobId>` until done. */
const JOB_OPS = ["v2/input-proof", "v2/user-decrypt", "v3/user-decrypt"] as const;
const ROUTES: { method: "GET" | "POST"; pattern: RegExp }[] = [
  { method: "GET", pattern: /^v2\/keyurl$/ },
  ...JOB_OPS.map((op) => ({ method: "POST" as const, pattern: new RegExp(`^${op}$`) })),
  ...JOB_OPS.map((op) => ({ method: "GET" as const, pattern: new RegExp(`^${op}/${JOB}$`) })),
];

/** SDK headers passed upstream (values are bounded). Everything else from the browser is dropped. */
const FORWARDED_HEADERS = ["content-type", "accept", "zama-sdk-version", "zama-sdk-name"] as const;
const PASSED_BACK_HEADERS = ["content-type", "retry-after"] as const;

export interface ZamaRelayerProxyDeps {
  /** Relayer base URL without `/v2`; defaults to Zama's mainnet relayer. */
  upstreamUrl?: string;
  /** Without it every proxied route answers 503. */
  apiKey?: string;
  maxBodyBytes: number;
  limiter: RateLimiter;
  rateBurst: number;
  trustProxyHops: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  log: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

/** A body in the relayer's own error shape, so the SDK reads `error.message` from it. */
function relayerError(c: Context, status: 404 | 405 | 413 | 415 | 429 | 502 | 503, label: string, message: string) {
  c.header("Cache-Control", "no-store");
  return c.json({ status: "failed", requestId: "", error: { label, message } }, status);
}

export function mountZamaRelayer(app: Hono, deps: ZamaRelayerProxyDeps): void {
  const upstream = (deps.upstreamUrl ?? DEFAULT_ZAMA_RELAYER_URL).replace(/\/+$/, "");
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;

  app.use(
    `${ZAMA_RELAYER_PREFIX}/*`,
    bodyLimit({
      maxSize: deps.maxBodyBytes,
      onError: (c) => relayerError(c, 413, "payload_too_large", "Request body too large for the relayer proxy"),
    }),
  );

  app.all(`${ZAMA_RELAYER_PREFIX}/*`, async (c) => {
    const path = c.req.path.slice(ZAMA_RELAYER_PREFIX.length + 1);
    const matching = ROUTES.filter((r) => r.pattern.test(path));
    if (matching.length === 0) return relayerError(c, 404, "not_found", "Not a proxied relayer endpoint");
    const method = c.req.method;
    if (!matching.some((r) => r.method === method)) {
      c.header("Allow", [...new Set(matching.map((r) => r.method))].join(", "));
      return relayerError(c, 405, "method_not_allowed", "Method not allowed on this relayer endpoint");
    }
    if (!deps.apiKey) {
      return relayerError(c, 503, "relayer_not_configured", "The Zama relayer proxy has no API key configured; encrypted voting is unavailable on this server");
    }

    const r = deps.limiter.take(clientIp(c, deps.trustProxyHops));
    c.header("X-RateLimit-Limit", String(deps.rateBurst));
    c.header("X-RateLimit-Remaining", String(r.remaining));
    if (!r.ok) {
      c.header("Retry-After", String(r.retryAfterSeconds));
      return relayerError(c, 429, "rate_limited", "Too many relayer requests; retry shortly");
    }

    const headers: Record<string, string> = {};
    for (const name of FORWARDED_HEADERS) {
      const v = c.req.header(name);
      if (v && v.length <= 256) headers[name] = v;
    }
    let body: ArrayBuffer | undefined;
    if (method === "POST") {
      if (!/^application\/json\b/i.test(headers["content-type"] ?? "")) {
        return relayerError(c, 415, "unsupported_media_type", "Send application/json");
      }
      body = await c.req.arrayBuffer();
    }
    headers["x-api-key"] = deps.apiKey;

    let res: Response;
    try {
      res = await doFetch(`${upstream}/${path}`, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      deps.log("warn", "zama relayer unreachable", {
        op: path.split("/").slice(0, 2).join("/"),
        error: err instanceof Error ? err.name : "unknown",
      });
      return relayerError(c, 502, "relayer_unreachable", "The Zama relayer could not be reached");
    }
    if (res.status === 401 || res.status === 403) {
      // A rejected key is an operator problem; say so without echoing anything about the key.
      deps.log("error", "zama relayer rejected the proxy's API key", { status: res.status });
    }
    c.header("Cache-Control", "no-store");
    for (const name of PASSED_BACK_HEADERS) {
      const v = res.headers.get(name);
      if (v) c.header(name, v);
    }
    const bytes = await res.arrayBuffer();
    const status = res.status >= 200 && res.status <= 599 ? res.status : 502;
    if (status === 204 || status === 304) return c.body(null, status);
    return c.body(bytes, status as ContentfulStatusCode);
  });
}
