/**
 * Google Cloud, for one question: is this leaked Google API key one of the owner's? (ADR-021,
 * addendum.) A service account the owner gave the API Keys Viewer role signs in for a short-lived
 * read-only token, then asks `keys:lookupKey`, Google's own "which project holds this key". The key
 * is sent to its issuer and nowhere else, is never used to call anything, and never appears in the
 * request log or a message.
 *
 * Google answers in one of three ways, each its own verdict: the project the key is in (the owner's,
 * since the account can only look in projects it was given), that the value does not decode as a
 * Google key at all (an example or made-up value), or that the key is in a project this account
 * cannot see.
 */
import { createSign } from "node:crypto";
import { createReadOnlyClient, readBody } from "../http.mjs";

export const googleTokenUrl = "https://oauth2.googleapis.com/token";
export const googleApiKeysOrigin = "https://apikeys.googleapis.com";
export const googleReadScope = "https://www.googleapis.com/auth/cloud-platform.read-only";
export const googleServiceAccountsPage = "https://console.cloud.google.com/iam-admin/serviceaccounts";
export const googleIamPage = "https://console.cloud.google.com/iam-admin/iam";
export const googleReadRole = "API Keys Viewer (roles/serviceusage.apiKeysViewer)";
/** At most this many keys are looked up in one run, so a repository full of alerts cannot spend the quota. */
export const googleLookupLimit = 100;

const emailPattern = /^[a-z0-9-]{1,63}@[a-z0-9-]{1,63}\.iam\.gserviceaccount\.com$/;

/**
 * A service account's JSON key, checked for the fields the sign-in needs. Throws a message a person
 * can act on; never echoes the key.
 * @param {string} text
 */
export function parseServiceAccount(text) {
  let data;
  try { data = JSON.parse(String(text ?? "")); } catch { throw new Error("That is not a JSON key file: make one on the service account's Keys tab (Add key, Create new key, JSON)."); }
  if (data?.type !== "service_account") throw new Error("That JSON is not a service account key (its type should be service_account).");
  const clientEmail = typeof data.client_email === "string" ? data.client_email.toLowerCase() : "";
  if (!emailPattern.test(clientEmail)) throw new Error("The key file has no service account email.");
  const privateKey = typeof data.private_key === "string" ? data.private_key : "";
  if (!privateKey.includes("-----BEGIN PRIVATE KEY-----")) throw new Error("The key file has no private key.");
  return {
    clientEmail,
    privateKey,
    privateKeyId: typeof data.private_key_id === "string" ? data.private_key_id.slice(0, 80) : null,
    projectId: typeof data.project_id === "string" ? data.project_id.slice(0, 100) : null,
  };
}

const base64url = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

/**
 * Trade the service account's signed assertion for a read-only access token. The one POST in this
 * package: to Google's fixed token address, carrying a signed claim and no data of the owner's.
 * @param {ReturnType<typeof parseServiceAccount>} account
 * @param {{ fetcher?: typeof fetch, now?: () => Date, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, token?: string, message?: string }>}
 */
export async function googleAccessToken(account, { fetcher = fetch, now = () => new Date(), timeoutMs = 15_000 } = {}) {
  const issued = Math.floor(now().getTime() / 1000);
  const head = base64url({ alg: "RS256", typ: "JWT", ...(account.privateKeyId ? { kid: account.privateKeyId } : {}) });
  const claims = base64url({ iss: account.clientEmail, scope: googleReadScope, aud: googleTokenUrl, iat: issued, exp: issued + 3600 });
  let signature;
  try {
    signature = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(account.privateKey).toString("base64url");
  } catch {
    return { ok: false, message: "The key file's private key could not sign: make a new key file." };
  }
  let response;
  try {
    response = await fetcher(googleTokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${signature}` }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, message: `Could not reach Google: ${error?.cause?.code ?? error?.name ?? "network error"}` };
  }
  let data = null;
  try { data = JSON.parse(await readBody(response, 64 * 1024)); } catch { data = null; }
  if (response.ok && typeof data?.access_token === "string" && data.access_token.length >= 20) return { ok: true, token: data.access_token };
  // Google's reasons ("invalid_grant: Invalid JWT Signature.") name no secret.
  const why = typeof data?.error_description === "string" ? data.error_description : typeof data?.error === "string" ? data.error : `HTTP ${response.status}`;
  return { ok: false, message: `Google did not sign the service account in: ${why.slice(0, 160)}. A deleted or disabled key file does this; make a new one.` };
}

const reasonsOf = (body) => (Array.isArray(body?.error?.details) ? body.error.details : []).map((detail) => String(detail?.reason ?? "")).filter(Boolean);

/** What Google's answer to a lookup means. */
function verdictOf(response, body) {
  if (response.ok && typeof body?.parent === "string") {
    const project = /^projects\/([^/]+)\//.exec(body.parent)?.[1] ?? null;
    return { ok: true, result: { answer: "yours", project } };
  }
  const reasons = reasonsOf(body);
  const message = String(body?.error?.message ?? "");
  if (reasons.includes("SHARED_API_KEYS_DECODE_FAILURE") || /error decoding key/i.test(message)) return { ok: true, result: { answer: "not-a-key" } };
  if (response.status === 404) return { ok: true, result: { answer: "not-found" } };
  if (response.status === 403 && /apikeys\.keys\.lookup/.test(message) && !/has not been used|is disabled/i.test(message)) return { ok: true, result: { answer: "other-project" } };
  if (response.status === 403 && /has not been used|is disabled|SERVICE_DISABLED/i.test(`${message} ${reasons.join(" ")}`)) return { ok: false, message: "The API Keys API is off in the service account's own project: turn it on (APIs & Services, Library, API Keys API)." };
  return { ok: false, message: message.slice(0, 200) || `Google answered HTTP ${response.status}` };
}

/**
 * Sign in and return a checker. Every value looked up is remembered for the run, so the caller can
 * prove none of them reached the results.
 * @param {{ account: ReturnType<typeof parseServiceAccount>, fetcher?: typeof fetch, now?: () => Date, sleep?: (ms: number) => Promise<void> }} options
 */
export async function createGoogleKeyChecker({ account, fetcher = fetch, now = () => new Date(), sleep }) {
  const signedIn = await googleAccessToken(account, { fetcher, now });
  if (!signedIn.ok) return { ok: false, message: signedIn.message, account: account.clientEmail };
  const client = createReadOnlyClient({ origin: googleApiKeysOrigin, allow: [/^\/v2\/keys:lookupKey$/], token: String(signedIn.token), fetcher, sleep, name: "Google Cloud" });
  /** @type {Set<string>} */
  const seen = new Set();
  let looked = 0;
  /** @param {string} value @returns {Promise<{ answer: "yours" | "not-a-key" | "not-found" | "other-project" | "unknown", project?: string | null, message?: string }>} */
  async function lookup(value) {
    if (typeof value !== "string" || value.length < 20 || value.length > 200 || /\s/.test(value)) return { answer: "unknown", message: "GitHub gave no usable value for this alert" };
    if (looked >= googleLookupLimit) return { answer: "unknown", message: `Only ${googleLookupLimit} keys are looked up a run` };
    looked += 1;
    seen.add(value);
    const answer = await client.get("/v2/keys:lookupKey", { query: { keyString: value }, hide: ["keyString"], interpret: verdictOf });
    return answer.ok ? answer.result : { answer: "unknown", message: answer.message };
  }
  return { ok: true, account: account.clientEmail, lookup, seen, requests: client.requests, looked: () => looked };
}
