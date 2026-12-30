/**
 * The one way this package reaches an outside API: GET, to one fixed origin, on a path that one of
 * the caller's patterns allows. There is no other method and no body, so a change to the account
 * cannot be built from here even by a caller that wants one; the narrow token is the second lock.
 *
 * A failed read is an answer with `ok: false`, never an empty result: "not observed" must not read
 * as "nothing there" (the rules turn it into an `unknown` check, never a pass).
 */

export const readLimits = Object.freeze({
  timeoutMs: 15_000,
  bodyBytes: 8 * 1024 * 1024,
  retries: 3,
  retryWaitMs: 2_000,
  retryWaitCapMs: 30_000,
});

/** Read at most `maxBytes` of a body; a larger one is an error, not a truncation. */
export async function readBody(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) return typeof response.text === "function" ? (await response.text()).slice(0, maxBytes) : "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error(`the answer was larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text + decoder.decode();
}

/**
 * Whether a website answers at all: its status and nothing of its page. No token goes with it, and a
 * redirect is an answer that is not followed. 0 when no connection was made.
 * @param {string} hostname @param {{ fetcher?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function statusAt(hostname, { fetcher = fetch, timeoutMs = readLimits.timeoutMs } = {}) {
  try {
    const response = await fetcher(`https://${hostname}/`, { method: "GET", redirect: "manual", headers: { "User-Agent": "boxpilot-updates" }, signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel?.().catch(() => {});
    return response.status;
  } catch { return 0; }
}

const retryAfterMs = (value, attempt) => {
  const seconds = Number(value);
  const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : readLimits.retryWaitMs * 2 ** attempt;
  return Math.min(wait, readLimits.retryWaitCapMs);
};

/**
 * @param {{
 *   origin: string,
 *   basePath?: string,
 *   allow: readonly RegExp[],
 *   token: string,
 *   authorization?: (token: string) => string,
 *   headers?: Record<string, string>,
 *   fetcher?: typeof fetch,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   name?: string,
 * }} options
 */
export function createReadOnlyClient({ origin, basePath = "", allow, token, authorization = (value) => `Bearer ${value}`, headers = {}, fetcher = fetch, timeoutMs = readLimits.timeoutMs, maxBytes = readLimits.bodyBytes, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), name = "the API" }) {
  if (typeof token !== "string" || token.length < 8 || /\s/.test(token)) throw new Error(`No usable token for ${name}`);
  if (!Array.isArray(allow) || !allow.length) throw new Error("A read-only client needs the paths it may read");
  const fixedOrigin = new URL(origin).origin;
  const scrub = (text) => String(text ?? "").split(token).join("[token]").slice(0, 400);
  /** Every path asked, for the run's record: method and path only, never a header. */
  const requests = [];

  function urlFor(path, query) {
    if (typeof path !== "string" || !path.startsWith("/") || path.includes("..") || path.includes("//")) throw new Error(`Refused to read ${scrub(path)}: not a plain API path`);
    if (!allow.some((pattern) => pattern.test(path))) throw new Error(`Refused to read ${scrub(path)}: not one of the paths this audit reads`);
    const url = new URL(`${fixedOrigin}${basePath}${path}`);
    if (url.origin !== fixedOrigin) throw new Error("Refused: not the fixed API origin");
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value));
    return url;
  }

  async function once(url) {
    let response;
    try {
      response = await fetcher(url.toString(), {
        method: "GET",
        headers: { ...headers, Authorization: authorization(token), Accept: headers.Accept ?? "application/json" },
        // The token rides in a header: a redirect to another host must never carry it there.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const why = error?.name === "TimeoutError" || error?.name === "AbortError" ? `no answer within ${Math.round(timeoutMs / 1000)} s` : error?.cause?.code ?? error?.message ?? "network error";
      return { ok: false, status: 0, denied: false, missing: false, message: scrub(`Could not reach ${name}: ${why}`) };
    }
    let raw = "";
    try {
      raw = await readBody(response, maxBytes);
    } catch (error) {
      return { ok: false, status: response.status, denied: false, missing: false, message: scrub(`${name}: ${error.message}`) };
    }
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    return { response, data };
  }

  /**
   * One read. 429 and 503 are waited out a few times within a cap; anything else is returned as it
   * came. `interpret` turns the parsed body into `{ ok, result, message }` for one API's envelope.
   */
  /**
   * @param {string} path
   * `hide` names query fields whose values must stay out of the request log and every message (a
   * leaked key sent to its issuer to look up).
   * @param {{ query?: Record<string, any>, interpret?: (response: Response, body: any) => any, hide?: string[] }} [options]
   */
  async function get(path, { query = {}, interpret, hide = [] } = {}) {
    const url = urlFor(path, query);
    const hidden = hide.map((field) => String(query?.[field] ?? "")).filter((value) => value.length >= 8);
    const logged = new URL(url);
    for (const field of hide) if (logged.searchParams.has(field)) logged.searchParams.set(field, "[hidden]");
    requests.push(`GET ${logged.pathname}${logged.search.replace(/%5Bhidden%5D/g, "[hidden]")}`);
    const quiet = (answer) => (hidden.length && typeof answer?.message === "string" ? { ...answer, message: hidden.reduce((text, value) => text.split(value).join("[hidden]"), answer.message) } : answer);
    return quiet(await readOnce(url, interpret));
  }

  async function readOnce(url, interpret) {
    for (let attempt = 0; ; attempt += 1) {
      const answer = await once(url);
      if (!answer.response) return answer;
      const { response, data } = answer;
      if ((response.status === 429 || response.status === 503) && attempt < readLimits.retries) {
        await sleep(retryAfterMs(response.headers?.get?.("retry-after"), attempt));
        continue;
      }
      const read = interpret(response, data);
      if (read.ok) return { ok: true, status: response.status, result: read.result, info: read.info ?? null, headers: response.headers };
      // GitHub answers a spent rate limit with 403 as well: that is "later", not a permission to add.
      const limited = response.status === 429 || (response.status === 403 && (response.headers?.get?.("x-ratelimit-remaining") === "0" || Boolean(response.headers?.get?.("retry-after")) || /rate limit/i.test(String(read.message ?? ""))));
      return {
        ok: false,
        status: response.status,
        denied: !limited && (response.status === 401 || response.status === 403),
        missing: response.status === 404,
        // The API said the feature is turned off for this subject: an answer, not a refusal.
        off: read.off === true,
        message: scrub(read.message ?? `${name} answered HTTP ${response.status}`),
        headers: response.headers,
      };
    }
  }

  return { get, requests, scrub };
}
