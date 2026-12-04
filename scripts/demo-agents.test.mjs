/**
 * The demo's Agents section (M43): every world offers every template, and the default world's
 * Environment Scout shows a survey a person can trust - five reads, a ranked list whose every
 * number its own check found in the tool output, two cards, and what it could not check, shared as
 * its finding; and the Server Keeper takes another agent's finding instead of running it (M44).
 * Built from the real service, runner and stand-in model, as the demo serves it; dates are the
 * demo's own, relative to whenever it runs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentTemplates } from "../server/agents/templates.mjs";
import { agentsDemo, app, scenarioNames } from "./boxpilot-demo.mjs";

let server;
let base;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterAll(async () => {
  server?.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await agentsDemo.close();
});

const get = async (path, scenario = "default") => {
  const response = await fetch(`${base}${path}`, { headers: { referer: `http://127.0.0.1/?scenario=${scenario}` } });
  return { status: response.status, body: await response.json() };
};

describe("the demo's agents", { timeout: 60_000 }, () => {
  it("offer every template in every world", async () => {
    for (const scenario of scenarioNames) {
      const { status, body } = await get("/agents/catalog", scenario);
      expect(status, scenario).toBe(200);
      expect(body.templates.map((template) => template.id), scenario).toEqual(agentTemplates.map((template) => template.id));
    }
  });

  it("show the Environment Scout's survey in the default world, checked against what its tools said", async () => {
    const { body: overview } = await get("/agents");
    const scout = overview.agents.find((agent) => agent.template === "environment-scout");
    expect(scout).toMatchObject({ name: "Environment Scout", triggers: { schedule: { every: "weekly", weekday: 0 } } });
    const { body: listed } = await get(`/agents/${scout.id}/runs`);
    const { body: run } = await get(`/agents/runs/${listed.runs[0].id}`);
    expect(run).toMatchObject({ state: "completed", outputKind: "answer", flags: { check: { mismatches: 0, unsure: false } } });
    expect(run.steps.filter((step) => step.kind === "tool").map((step) => step.name)).toEqual(["alerts.active", "storage.health", "apps.list", "backups.status", "server.facts"]);
    expect(run.answer).toMatch(/^Where to focus\n/);
    expect(run.answer).toMatch(/\nFine: /);
    expect(run.answer).toMatch(/\nNot checked: the firewall, open ports, SSH settings/);
    const { body: proposals } = await get("/agents/proposals");
    expect(proposals.proposals.filter((card) => card.agentId === scout.id).map((card) => card.steps.map((step) => step.operationId))).toEqual([["app.update"], ["app.backup.many"]]);
    // Its survey is shared with the other agents as its finding, fresh for the week (M44).
    const { body: memory } = await get(`/agents/${scout.id}/memory`);
    expect(memory.findings.shared).toEqual([expect.objectContaining({ kind: "routine", from: "Environment Scout", runId: run.id, stale: false })]);
    // The trouble world keeps its four agents: the Scout is the default world's.
    const { body: trouble } = await get("/agents", "trouble");
    expect(trouble.agents.some((agent) => agent.template === "environment-scout")).toBe(false);
  });

  it("show the Server Keeper taking the Backup Auditor's finding instead of running it, and running the Pi-hole Watcher (M44)", async () => {
    const { body: overview } = await get("/agents");
    const keeper = overview.agents.find((agent) => agent.template === "server-keeper");
    const { body: listed } = await get(`/agents/${keeper.id}/runs`);
    const asked = listed.runs.find((entry) => entry.question === "Are the backups current, and is Pi-hole healthy?" && entry.kind === "ask");
    const { body: run } = await get(`/agents/runs/${asked.id}`);
    expect(run.steps.filter((step) => step.kind === "handoff").map((step) => [step.input.agent, Boolean(step.flags.reused)])).toEqual([["Backup Auditor", true], ["Pi-hole Watcher", false]]);
    expect(run.usage.runsSaved).toBe(1);
    expect(run.tree.map((entry) => [entry.agentName, entry.kind])).toEqual([["Server Keeper", "ask"], ["Pi-hole Watcher", "handoff"], ["Server Keeper", "continue"]]);
    const { body: usage } = await get("/agents/usage");
    expect(usage.findings.runsSaved).toBeGreaterThanOrEqual(1);
  });

  // The demo stages nothing: a card told its step is the demo's job answers as it stands (sweep 3).
  // Each run is waited out before the next ask: a person may have one question waiting at a time,
  // so on a slow CI runner a run still going after a fixed number of polls made the next ask a 429.
  it("let each M69 template read the demo house from the fixtures its pages show", { timeout: 240_000 }, async () => {
    const post = async (path, body) => {
      const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", referer: "http://127.0.0.1/?scenario=default" }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const cases = [
      ["first-hour-guide", "What is the next step to set this server up?", "setup.status", /^Setup: /],
      ["vm-keeper", "How are the virtual machines?", "vms.status", /^2 virtual machines, 1 running\./],
      ["dns-resilience-watch", "Is the DNS fallback ready?", "dns.status", /\S/],
      ["media-librarian", "How big is the library?", "apps.disk", /jellyfin/i],
      ["docker-tidy", "Any stray compose projects?", "compose.projects", /\S/],
      ["shares-helper", "Are the shares working?", "shares.status", /\S/],
      ["change-narrator", "What has changed since I last looked?", "changes.since", /\S/],
    ];
    for (const [template, question, tool, output] of cases) {
      const created = await post("/agents", { template, ...(template === "media-librarian" ? { params: { app: "jellyfin", drive: "/mnt/media" } } : {}) });
      expect(created.status, `${template}: ${JSON.stringify(created.body)}`).toBe(201);
      // The busy rule counts every active run of this person's. Under a full check's load a 429 still
      // came after the last run read as finished (2026-12-04); that rule is tested in
      // server/agents/limits.test.mjs, so here the ask waits it out.
      let started = await post(`/agents/${created.body.id}/ask`, { question });
      for (const until = Date.now() + 30_000; started.status === 429 && started.body.code === "agent_busy" && Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        started = await post(`/agents/${created.body.id}/ask`, { question });
      }
      expect(started.status, `${template}: ${JSON.stringify(started.body)}`).toBe(202);
      let run;
      const deadline = Date.now() + 30_000;
      do {
        run = (await get(`/agents/runs/${started.body.id}`)).body;
        if (["completed", "failed", "cancelled"].includes(run.state)) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      expect(["completed", "failed", "cancelled"], `${template}: still ${run.state} after 30 s`).toContain(run.state);
      const step = run.steps.find((entry) => entry.kind === "tool" && entry.name === tool);
      expect(step, `${template}: ${JSON.stringify(run.steps.map((entry) => [entry.name, entry.state, entry.output?.slice(0, 80)]))}`).toBeTruthy();
      expect(step.state, `${template}: ${step.output}`).toBe("done");
      expect(step.output, template).toMatch(output);
      expect(step.output, template).not.toMatch(/could not be read|not available here|not in the demo/);
    }
  });

  it("answer a card's staged step with the card as it stands", async () => {
    const { body: proposals } = await get("/agents/proposals");
    const [card] = proposals.proposals.filter((entry) => entry.kind === "plan");
    const response = await fetch(`${base}/agents/proposals/${card.id}/steps/0/job`, { method: "POST", headers: { "Content-Type": "application/json", referer: "http://127.0.0.1/?scenario=default" }, body: JSON.stringify({ jobId: "demo-job" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: card.id, state: "open", steps: card.steps.map((step) => ({ operationId: step.operationId, status: "ready" })) });
  });
});
