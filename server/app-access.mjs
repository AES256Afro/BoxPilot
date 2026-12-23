/**
 * Who uses which app (M63): one rule per app, read in two places. Home draws a person's tiles from
 * it, so each person's launcher holds their apps; and "Sign in with BoxPilot" refuses an account
 * the rule leaves out, for the sign-in clients the owner tied to that app (oidc.mjs).
 *
 * The setting holds, by app id, `{ people: [account ids] | null, clients: [OIDC client ids] }`:
 * `people: null` (or no entry) is everyone with an account, as before this existed. An owner may
 * use every app, since an owner can change the rule anyway; a disabled account may use none.
 *
 * The rule cannot stop someone who reaches an app's own port and signs in with the app's own
 * account: it governs BoxPilot's sign-in and what BoxPilot shows, which the page says.
 */

export const appAccessKey = "appAccess";
const peopleLimit = 64;
const clientLimit = 16;
const appIdPattern = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** Account ids are UUIDs; OIDC client ids are a slug and twelve hex digits (oidc.mjs). */
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const ids = (value, limit) => (Array.isArray(value) ? [...new Set(value.filter((id) => typeof id === "string" && idPattern.test(id)))].slice(0, limit) : []);

/**
 * The saved rules, cleaned: an entry that says nothing (everyone, no clients) is dropped, and
 * anything malformed is read as no rule rather than trusted.
 * @returns {Record<string, { people: string[] | null, clients: string[] }>}
 */
export function accessRulesOf(raw) {
  /** @type {Record<string, { people: string[] | null, clients: string[] }>} */
  const rules = {};
  if (!isObject(raw)) return rules;
  for (const [appId, entry] of Object.entries(raw)) {
    if (!appIdPattern.test(appId) || !isObject(entry)) continue;
    const people = Array.isArray(entry.people) ? ids(entry.people, peopleLimit) : null;
    const clients = ids(entry.clients, clientLimit);
    if (people === null && clients.length === 0) continue;
    rules[appId] = { people, clients };
  }
  return rules;
}

/**
 * Whether this person may use the app. No rule is everyone; an owner always may; a disabled
 * account never may.
 * @param {Record<string, { people: string[] | null }>} rules
 * @param {string} appId
 * @param {{ id?: string, role?: string } | null | undefined} person
 */
export function mayUse(rules, appId, person) {
  if (!person?.id || person.role === "disabled") return false;
  if ((person.role ?? "owner") === "owner") return true;
  const people = Object.hasOwn(rules, appId) ? rules[appId].people : null;
  return people === null || people.includes(person.id);
}

/** The app a sign-in client was tied to, or null. */
export function appOfClient(rules, clientId) {
  if (typeof clientId !== "string") return null;
  for (const [appId, rule] of Object.entries(rules)) if (rule.clients.includes(clientId)) return appId;
  return null;
}

/**
 * Whether this person may sign in to a client: by the rule of the app it is tied to, and as before
 * (anyone with an account that may sign in) for a client tied to none.
 */
export function maySignIn(rules, clientId, person) {
  const appId = appOfClient(rules, clientId);
  if (appId === null) return Boolean(person?.id) && person.role !== "disabled";
  return mayUse(rules, appId, person);
}

/**
 * What an app's new rule gets wrong, in words, or null.
 * @param {{ appId?: unknown, people?: unknown, clients?: unknown }} change
 * @param {{ accounts: Set<string>, clients: Set<string> }} known
 */
export function appAccessProblem({ appId, people, clients }, { accounts, clients: knownClients }) {
  if (typeof appId !== "string" || !appIdPattern.test(appId)) return "Say which app, by its id.";
  if (people !== null && people !== undefined) {
    if (!Array.isArray(people)) return "Choose the people as a list, or everyone.";
    if (people.length > peopleLimit) return `Choose at most ${peopleLimit} people.`;
    if (people.some((id) => typeof id !== "string" || !accounts.has(id))) return "One of the chosen people has no account here.";
  }
  if (clients !== null && clients !== undefined) {
    if (!Array.isArray(clients)) return "Choose the sign-in clients as a list.";
    if (clients.length > clientLimit) return `Tie at most ${clientLimit} sign-in clients to one app.`;
    if (clients.some((id) => typeof id !== "string" || !knownClients.has(id))) return "One of the sign-in clients is not registered here.";
  }
  return null;
}

/**
 * @param {{
 *   store: { getSetting: (key: string, fallback: any) => any, updateSetting: (key: string, fallback: any, transform: (value: any) => { value: any, result: any }, updatedBy?: any) => any, listOwners: () => Array<{ id: unknown }>, listOidcClients: () => Array<{ id: unknown }>, recordAudit?: (action: string, details?: any) => any },
 * }} dependencies
 */
export function createAppAccess({ store }) {
  const rules = () => accessRulesOf(store.getSetting(appAccessKey, {}));

  /**
   * Set one app's rule. A client tied to this app is untied from any other first: a client is one
   * app's sign-in.
   * @param {{ appId?: unknown, people?: unknown, clients?: unknown }} change
   * @param {string} actorId
   */
  function set(change, actorId) {
    const known = { accounts: new Set(store.listOwners().map((person) => String(person.id))), clients: new Set(store.listOidcClients().map((client) => String(client.id))) };
    const problem = appAccessProblem(change, known);
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    const appId = /** @type {string} */ (change.appId);
    const chosen = Array.isArray(change.people) ? [...new Set(/** @type {string[]} */ (change.people))] : null;
    let people = chosen;
    const clients = Array.isArray(change.clients) ? [...new Set(/** @type {string[]} */ (change.clients))] : null;
    const next = store.updateSetting(appAccessKey, {}, (saved) => {
      const current = accessRulesOf(saved);
      // Left out of the change is left as it is: only null opens the app to everyone.
      people = change.people === undefined && Object.hasOwn(current, appId) ? current[appId].people : chosen;
      const keptClients = clients ?? (Object.hasOwn(current, appId) ? current[appId].clients : []);
      for (const [otherId, rule] of Object.entries(current)) if (otherId !== appId) rule.clients = rule.clients.filter((id) => !keptClients.includes(id));
      current[appId] = { people, clients: keptClients };
      const cleaned = accessRulesOf(current);
      return { value: cleaned, result: cleaned };
    }, actorId);
    store.recordAudit?.("settings.app-access.changed", { actorId, subjectId: appId, details: { people: people === null ? "everyone" : people.length, clients: Object.hasOwn(next, appId) ? next[appId].clients.length : 0 } });
    return next;
  }

  return {
    rules,
    set,
    /** @param {string} appId @param {{ id?: string, role?: string } | null | undefined} person */
    mayUse: (appId, person) => mayUse(rules(), appId, person),
    /** @param {string} clientId @param {{ id?: string, role?: string } | null | undefined} person */
    maySignIn: (clientId, person) => maySignIn(rules(), clientId, person),
  };
}
