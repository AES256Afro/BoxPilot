import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runAudit } from "../src/index.mjs";
import { createGoogleKeyChecker, googleApiKeysOrigin, googleTokenUrl, parseServiceAccount } from "../src/google/client.mjs";
import { sampleCloudflare, sampleFetch, sampleGithub } from "../src/sample.mjs";

const now = new Date("2026-12-20T12:00:00Z");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const keyFile = JSON.stringify({ type: "service_account", project_id: "audit-test", private_key_id: "abc123", private_key: privateKey, client_email: "audit@audit-test.iam.gserviceaccount.com" }, null, 2);
const accessToken = "ya29.sample-access-token-0123456789";

// Values shaped like Google API keys, made up for these tests.
const keys = { mine: `AIzaSyMINE${"1".repeat(29)}`, fake: `AIzaSyFAKE${"2".repeat(29)}`, theirs: `AIzaSyTHEM${"3".repeat(29)}`, gone: `AIzaSyGONE${"4".repeat(29)}` };

/** Google as it answered on 2026-12-20: a project for a key of yours, a decode failure for a made-up value, a permission error for someone else's. */
function fakeGoogle({ log, apiOff = false, refuseSignIn = false } = {}) {
  return async (url, init = {}) => {
    const address = new URL(String(url));
    log?.push({ method: init.method ?? "GET", url: String(url), body: String(init.body ?? "") });
    if (String(url) === googleTokenUrl) {
      if (refuseSignIn) return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }), { status: 400 });
      return new Response(JSON.stringify({ access_token: accessToken, expires_in: 3599 }), { status: 200 });
    }
    if (address.origin === googleApiKeysOrigin && address.pathname === "/v2/keys:lookupKey") {
      if (init.headers?.Authorization !== `Bearer ${accessToken}`) return new Response("{}", { status: 401 });
      const value = address.searchParams.get("keyString");
      if (apiOff) return new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "API Keys API has not been used in project 1 before or it is disabled.", details: [{ reason: "SERVICE_DISABLED" }] } }), { status: 403 });
      if (value === keys.mine) return new Response(JSON.stringify({ parent: "projects/853210528746/locations/global", name: "projects/853210528746/locations/global/keys/k1" }), { status: 200 });
      if (value === keys.theirs) return new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "Permission 'apikeys.keys.lookup' denied on resource 'project'", details: [{ reason: "AUTH_PERMISSION_DENIED" }] } }), { status: 403 });
      if (value === keys.gone) return new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "not found" } }), { status: 404 });
      return new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "Error decoding key, regenerated key does not match", details: [{ reason: "SHARED_API_KEYS_DECODE_FAILURE" }] } }), { status: 403 });
    }
    return null;
  };
}

describe("a Google Cloud service account key", () => {
  it("is read for the fields the sign-in needs, with plain reasons when it is not one", () => {
    expect(parseServiceAccount(keyFile)).toMatchObject({ clientEmail: "audit@audit-test.iam.gserviceaccount.com", privateKeyId: "abc123", projectId: "audit-test" });
    expect(() => parseServiceAccount("not json")).toThrow(/not a JSON key file/);
    expect(() => parseServiceAccount(JSON.stringify({ type: "authorized_user" }))).toThrow(/not a service account key/);
    expect(() => parseServiceAccount(JSON.stringify({ type: "service_account", client_email: "audit@audit-test.iam.gserviceaccount.com" }))).toThrow(/no private key/);
  });
});

describe("asking Google whose a key is", () => {
  it("signs in read-only, then names each answer", async () => {
    const log = [];
    const checker = await createGoogleKeyChecker({ account: parseServiceAccount(keyFile), fetcher: fakeGoogle({ log }), now: () => now });
    expect(checker.ok).toBe(true);
    const assertion = new URLSearchParams(log[0].body).get("assertion");
    const claims = JSON.parse(Buffer.from(String(assertion).split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ iss: "audit@audit-test.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/cloud-platform.read-only", aud: googleTokenUrl });
    expect(await checker.lookup(keys.mine)).toEqual({ answer: "yours", project: "853210528746" });
    expect(await checker.lookup(keys.fake)).toEqual({ answer: "not-a-key" });
    expect(await checker.lookup(keys.theirs)).toEqual({ answer: "other-project" });
    expect(await checker.lookup(keys.gone)).toEqual({ answer: "not-found" });
    expect(log.slice(1).every((entry) => entry.method === "GET")).toBe(true);
  });

  it("keeps the key out of its request log, and says when the API is off", async () => {
    const checker = await createGoogleKeyChecker({ account: parseServiceAccount(keyFile), fetcher: fakeGoogle({ apiOff: true }), now: () => now });
    const answer = await checker.lookup(keys.mine);
    expect(answer.answer).toBe("unknown");
    expect(answer.message).toMatch(/API Keys API is off/);
    expect(checker.requests).toEqual(["GET /v2/keys:lookupKey?keyString=[hidden]"]);
    expect(JSON.stringify(checker.requests)).not.toContain(keys.mine);
  });

  it("reports a sign-in Google refused, without the key", async () => {
    const checker = await createGoogleKeyChecker({ account: parseServiceAccount(keyFile), fetcher: fakeGoogle({ refuseSignIn: true }), now: () => now });
    expect(checker).toMatchObject({ ok: false });
    expect(checker.message).toMatch(/Invalid JWT Signature/);
    expect(checker.message).not.toContain("PRIVATE KEY");
  });
});

describe("an audit run with the Google service account", () => {
  async function googleRun({ theirs = {}, theirsAt = "test/fixtures/maps.json" } = {}) {
    const github = sampleGithub({ now });
    const alerts = { 21: keys.mine, 22: keys.fake, 23: keys.theirs };
    github.secrets["example-org/web-shop"].push(...Object.keys(alerts).map((number) => ({ number: Number(number), secret_type: "google_api_key", secret_type_display_name: "Google API Key", validity: "unknown", ...(number === "23" ? theirs : {}), created_at: now.toISOString(), html_url: `https://github.com/example-org/web-shop/security/secret-scanning/${number}` })));
    for (const number of Object.keys(alerts)) github.secretLocations[`example-org/web-shop/${number}`] = [{ type: "commit", details: { path: number === "23" ? theirsAt : "test/fixtures/maps.json", start_line: 1, commit_sha: "0f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6" } }];
    const log = [];
    const base = sampleFetch({ cloudflare: sampleCloudflare({ now }), github, log });
    const google = fakeGoogle();
    const fetcher = async (url, init = {}) => {
      const single = /\/repos\/example-org\/web-shop\/secret-scanning\/alerts\/(\d+)$/.exec(new URL(String(url)).pathname);
      if (single && alerts[single[1]]) return new Response(JSON.stringify({ number: Number(single[1]), secret: alerts[single[1]] }), { status: 200 });
      return (await google(url, init)) ?? base(url, init);
    };
    return runAudit({ githubToken: "github_pat_sample_0123456789abcdef", googleAccount: keyFile, fetcher, now: () => now, sleep: async () => {} });
  }

  it("calls your own key critical even in a test file, and the others there probably not live", async () => {
    const run = await googleRun();
    const of = (id) => run.results.find((entry) => entry.check === "secret-alert" && entry.subject.id === id);
    expect(of("21")).toMatchObject({ severity: "critical", problem: "Your Google API key is committed to example-org/web-shop", evidence: { issuer: { issuer: "google", answer: "yours", project: "853210528746" } } });
    expect(of("21").fix.link).toBe("https://console.cloud.google.com/apis/credentials?project=853210528746");
    expect(of("22")).toMatchObject({ severity: "low", problem: "Google API Key in example-org/web-shop is not a real Google key" });
    expect(of("23")).toMatchObject({ severity: "low", problem: "Google API Key in example-org/web-shop is probably not a live key" });
    expect(run.sources.google).toMatchObject({ ok: true, inventory: { looked: 3, yours: 1, notAKey: 1, otherProject: 1 } });
  });

  it("never makes a finding milder because Google would not say whose the key is", async () => {
    const theirs = async (options) => (await googleRun(options)).results.find((entry) => entry.check === "secret-alert" && entry.subject.id === "23");
    const unsaid = await theirs({ theirsAt: "src/config.js" });
    expect(unsaid).toMatchObject({ severity: "medium", problem: "Google API Key in example-org/web-shop is real, and may be yours" });
    expect(unsaid.fix.summary).toMatch(/API Keys Viewer role in each Google Cloud project you own/);
    expect(await theirs({ theirs: { validity: "active" } })).toMatchObject({ severity: "critical", problem: "A working Google API Key is committed to example-org/web-shop" });
    expect((await theirs({ theirsAt: "src/config.js", theirs: { publicly_leaked: true } })).severity).toBe("critical");
  });

  it("keeps every looked-up key and the private key out of the run", async () => {
    const text = JSON.stringify(await googleRun());
    for (const value of Object.values(keys)) expect(text).not.toContain(value);
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain(accessToken);
  });

  it("says the GitHub token is needed when only Google is given", async () => {
    const run = await runAudit({ googleAccount: keyFile, fetcher: fakeGoogle(), now: () => now });
    expect(run.sources.google).toMatchObject({ ok: false, message: expect.stringMatching(/GitHub token/) });
  });
});
