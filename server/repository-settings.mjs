/**
 * Turns on GitHub's own security updates in a repository (ADR-025). GitHub asks for a token that may
 * administer the repository for it, which could also delete it: so the token is given for one run,
 * is never saved, and this client has these two switches and nothing else. Neither can be turned off
 * from here.
 */
import { createGithubRequests } from "./github-requests.mjs";

/** @param {{ token: string, fetcher?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => Date }} options */
export function createRepositorySettings(options) {
  const { scrub, read, change, at, whoAmI } = createGithubRequests(options);
  return {
    scrub, whoAmI,
    /** `{ enabled, paused }`; 404 where alerts are off. */
    fixes: (repository) => read(`${at(repository)}/automated-security-fixes`),
    alertsOn: (repository) => change("PUT", `${at(repository)}/vulnerability-alerts`, null),
    fixesOn: (repository) => change("PUT", `${at(repository)}/automated-security-fixes`, null),
  };
}
