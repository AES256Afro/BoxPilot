/**
 * One-time changes BoxPilot makes to saved agents at startup, each once and each a version of its
 * own that says BoxPilot made it; what ran, and when, is kept under agentsMigrationsKey. Part of the
 * agents service (service.mjs), which hands it what it uses.
 *
 * A change to a shipped template needs none of these since M69: template-sync.mjs compares each
 * agent with the template it was made from and brings the change in. These are for what that
 * cannot see, such as agents made before their base was kept, or a template renamed.
 */
import { agentsMigrationsKey } from "./common.mjs";
import { budgetCeilings, normalizeSpec, previousRunSecondsDefault } from "./spec.mjs";
import { templateById } from "./templates.mjs";
import { toolById } from "./tool-catalog.mjs";

/** Text or lines as one string, so a saved line and a retired one compare whatever form either is in. */
const lines = (value) => (Array.isArray(value) ? value.join("\n") : String(value ?? ""));

/**
 * The IT Support helper's words before it became Tech Support (2026-12-03), kept as data so the
 * migration can tell BoxPilot's lines, which it replaces, from the maker's, which it keeps.
 */
const retiredItSupport = Object.freeze({
  rules: ["You help people who may not run this server: explain in plain words.", "Never tell anyone how to get around a permission."],
  steps: ["Answer how-to questions from docs.search.", "Say what state things are in from the other tools.", "Name the page to open, and who can make a change."],
  budget: { stepsPerRun: 6, tokensPerRun: 16_000, runSeconds: 300 },
  purpose: "Answers questions about how this server and BoxPilot work, for anyone signed in.",
  job: "Answer how-to questions about this server and BoxPilot in plain words.",
  successCriteria: ["Names the BoxPilot page to open.", "Says who can make a change when one is needed.", "Uses plain words, no jargon."],
  style: "Short steps a person can follow.",
});

/** Tech Support's tools and how-to rule between M110 and M68, which gave it help.where. */
const beforeM68 = Object.freeze({
  techSupportTools: ["server.facts", "apps.list", "services.status", "storage.health", "docs.search", "alerts.active", "firewall.status", "apps.usage", "jobs.recent", "backups.status", "memory.search"],
  techSupportRule: "Answer a how-to question from docs.search, and name the page it gives.",
});

/**
 * The templates' words and tools before M110 (audit function, section 10), kept as data: a line or
 * a tool set still as BoxPilot shipped it is changed; one the maker changed is theirs.
 */
const beforeM110 = Object.freeze({
  keeper: {
    rule: "Use calc, time.calc and units.convert for any number you work out.",
    step: "Hand a question about Pi-hole or about backups to that specialist with agents.handoff, and answer the rest yourself.",
  },
  scout: {
    spunDown: "A drive storage.health says was spun down to save power is normal and not a problem: BoxPilot leaves an idle disk asleep rather than wake it to read its health. List it under Fine, with its last reading.",
    numbers: "Use the numbers and dates the tools give, as they give them. Do not work out new ones.",
    backups: "backups.status lists BoxPilot's own database backups, the copies off this server and which apps' backups were test-restored, not every app's backups. Name the apps that hold data with no test restore; for which have a backup at all, point to the Backups page.",
  },
  reviewer: {
    job: "Review how this server is exposed (the firewall, fail2ban, SSH and accounts, the tunnel, the apps that listen) and rank what to tighten, most important first, with evidence and a next step.",
    numbers: "Use the numbers and names the tools give, as they give them. Do not work out new ones.",
  },
  techSupportTools: ["server.facts", "apps.list", "services.status", "storage.health", "alerts.active", "backups.status", "where.runs", "firewall.status", "updates.status", "repair.findings", "protection.status", "apps.usage", "jobs.recent", "docs.search", "document.read", "memory.search"],
  resourceWatch: {
    rule: "Keep one note titled \"Readings\": the machine's load, memory and swap and each app's share, with today's date. Your notes come with the request; compare with them, then write it again.",
    step: "Compare with your Readings note, work out what changed with calc, and write today's readings with notes.write.",
  },
  // Their run limit, too short for a plan and a call at the speed assumed before one is measured.
  runSeconds: { "pihole-watcher": 300, "spyware-watch": 300, "house-guide": 300 },
  docWriter: "Start each page with today's date from Now:. End it with a line \"Changed:\" saying what differs from that page in your notes, or \"Changed: nothing.\"",
});

/**
 * @param {{
 *   store: any, state: any, now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit,
 *   nextRunFor: (spec: any) => string | null,
 *   sharingFor: (agent: any, spec?: any) => { shareFindings: boolean, useFindings: boolean },
 *   seedAgentExamples: (agent: any) => number,
 *   logFailure?: (key: string, error: unknown) => void,
 * }} deps `logFailure`: says a migration that threw, by its key.
 */
export function createAgentMigrations({ store, state, now, audit, nextRunFor, sharingFor, seedAgentExamples, logFailure = () => {} }) {
  /** A new version of `agent` with `spec`, said to be BoxPilot's, and audited. */
  const save = (agent, spec, note, fields) => {
    const version = store.addVersion(agent.id, { spec, note, createdBy: null, nextRunAt: agent.nextRunAt ?? nextRunFor(spec) });
    if (!version) return false;
    audit("agents.updated", { subjectId: agent.id, details: { version, fields, by: "boxpilot" } });
    return true;
  };

  // An agent saved with the old default longest run (10 minutes) gets the new 15-minute default. An
  // agent the owner set to anything else keeps it, and so does one they set back to 10 minutes after.
  function runSeconds() {
    let raised = 0;
    for (const agent of store.listAgents()) {
      if (agent.spec?.budget?.runSeconds !== previousRunSecondsDefault) continue;
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, budget: { ...agent.spec.budget, runSeconds: budgetCeilings.runSeconds.default }, sharing: sharingFor(agent) }); } catch { continue; }
      if (save(agent, spec, "BoxPilot raised the time limit to the new 15-minute default", ["budget.runSeconds"])) raised += 1;
    }
    return { counts: { raised }, changed: raised };
  }

  // M44: an agent saved before findings gets its two switches as its template would give them: it
  // shares and uses findings, except Tech Support and the House Guide, which only use them.
  function sharing() {
    let added = 0;
    for (const agent of store.listAgents()) {
      if (agent.spec?.sharing) continue;
      const switches = sharingFor(agent);
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, sharing: switches }); } catch { continue; }
      if (save(agent, spec, switches.shareFindings ? "BoxPilot turned on findings: it shares what it finds with the other agents and uses theirs" : "BoxPilot turned on findings: it uses what the other agents find, and shares nothing", ["sharing"])) added += 1;
    }
    return { counts: { added }, changed: added };
  }

  // M47: agents made from a template before it had eyes on the firewall, package updates, Repair and
  // the rest get the template's new tools, once, and the Scout's rule that said it could not see them.
  function eyes() {
    const eyes = ["firewall.status", "updates.status", "repair.findings", "protection.status", "users.access", "tunnel.exposure"];
    const oldRule = "Your tools cannot see the firewall, open ports, SSH settings, waiting system package updates or Repair's findings. List them under Not checked with the page to open: Firewall, Updates, Repair.";
    let given = 0;
    for (const agent of store.listAgents()) {
      const template = agent.template ? templateById(agent.template) : null;
      if (!template) continue;
      const tools = { ...agent.spec.tools };
      const added = eyes.filter((id) => template.spec.tools[id] === "auto" && (tools[id] ?? "off") === "off");
      if (!added.length) continue;
      for (const id of added) tools[id] = "auto";
      const rules = (agent.spec.prompt?.rules ?? []).map((rule) => (rule === oldRule ? template.spec.prompt.rules.find((entry) => entry.startsWith("Asked about the firewall or Repair alone")) ?? rule : rule));
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, tools, prompt: { ...agent.spec.prompt, rules }, sharing: sharingFor(agent) }); } catch { continue; }
      if (save(agent, spec, `BoxPilot gave it eyes on ${added.map((id) => toolById(id)?.title.toLowerCase() ?? id).join(", ")}`, added.map((id) => `tools.${id}`))) given += 1;
    }
    return { counts: { given }, changed: given };
  }

  // M47.2: a Scout still on the five-read survey gets the seven-read one and the budget it needs,
  // once. The survey is known by the tools its steps name - the five reads and neither of the
  // new ones - not by their words: the owner's Scout (made in M43) worded a step differently from
  // the template of the day, and the first try matched nothing. A Scout whose maker rewrote its
  // steps around other tools keeps them. Every templated agent also gets the seeds its template
  // gained for the new tools (the examples migration ran before those tools existed).
  function surveyWide() {
    const scout = templateById("environment-scout");
    const onRequestRule = "The firewall and Repair's findings are read on request: firewall.status and repair.findings. The weekly survey does not read them: list what this run did not read under Not checked, with the page to open (Firewall, Repair).";
    const newRule = scout?.spec.prompt.rules.find((entry) => entry.startsWith("Asked about the firewall or Repair alone")) ?? null;
    const fiveReads = ["alerts.active", "storage.health", "apps.list", "backups.status", "server.facts"];
    const mentions = (steps, id) => steps.some((step) => String(step).includes(id));
    let widened = 0;
    let seeded = 0;
    for (const agent of store.listAgents()) {
      if (agent.template) seeded += seedAgentExamples(agent);
      if (agent.template !== "environment-scout" || !scout) continue;
      const steps = agent.spec.prompt?.steps ?? [];
      const fiveReadSurvey = fiveReads.every((id) => mentions(steps, id)) && !mentions(steps, "firewall.status") && !mentions(steps, "repair.findings");
      const hasOldRule = (agent.spec.prompt?.rules ?? []).includes(onRequestRule);
      if (!fiveReadSurvey && !hasOldRule) continue;
      const prompt = {
        ...agent.spec.prompt,
        steps: fiveReadSurvey ? scout.spec.prompt.steps : steps,
        rules: (agent.spec.prompt?.rules ?? []).map((rule) => (rule === onRequestRule && newRule ? newRule : rule)),
      };
      const budget = { ...agent.spec.budget };
      for (const field of ["modelSecondsPerDay", "stepsPerRun", "tokensPerRun", "runSeconds"]) if ((budget[field] ?? 0) < scout.spec.budget[field]) budget[field] = scout.spec.budget[field];
      const tools = { ...agent.spec.tools };
      for (const id of ["firewall.status", "repair.findings"]) if ((tools[id] ?? "off") === "off") tools[id] = "auto";
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, prompt, budget, tools, sharing: sharingFor(agent) }); } catch { continue; }
      if (save(agent, spec, "BoxPilot widened its weekly survey: it reads Repair's findings and the firewall too, with the steps, tokens and time that takes", ["prompt.steps", "budget"])) widened += 1;
    }
    return { counts: { widened, seeded }, changed: widened + seeded };
  }

  // M47.6: the templates said three things their tools could not see (what takes the space, how
  // many packages wait, which apps have no backup); now they can (the Scout keeps its ten: a call
  // that acts carries ten, and its survey fills them). Agents made from a template get
  // the tools it gained, once; a rule or a step of the template's old wording becomes the new one
  // (a rule or step the maker rewrote is left alone); the Backup Auditor, Storage Watch and the
  // Update Planner get the budget their longer work takes; and every templated agent gets the seeds
  // its template gained.
  function eyesMore() {
    const more = ["apps.usage", "backups.coverage", "space.reclaimable", "updates.status"];
    const reworded = new Map([
      ["Your tools cannot see what takes up the space, what Docker could free or how old the snapshots are: point to the Storage page for those.", "storage-watch"],
      ["Your tools cannot see how many system packages are waiting: say so, and point to the Updates page. Add apt.refresh and apt.upgrade only when no schedule or automation already installs them.", "update-planner"],
      ["Propose system.reboot only when alerts.active says a reboot is required, as a card of its own.", "update-planner"],
    ]);
    const newRuleFor = (template, oldRule) => {
      const starts = { "Your tools cannot see what takes up": "space.reclaimable says", "Your tools cannot see how many system packages": "updates.status says", "Propose system.reboot only when": "Propose system.reboot only when updates.status" };
      const start = Object.keys(starts).find((key) => oldRule.startsWith(key));
      return start ? template.spec.prompt.rules.find((rule) => rule.startsWith(starts[start]) && rule !== oldRule) ?? null : null;
    };
    const oldSteps = {
      "backup-auditor": "Use apps.list for the apps installed, then backups.status and jobs.recent.",
      "update-planner": "Use apps.list for apps with an update available, and alerts.active for a reboot required or news of a BoxPilot release.",
    };
    let given = 0;
    let seeded = 0;
    for (const agent of store.listAgents()) {
      const template = agent.template ? templateById(agent.template) : null;
      if (!template) continue;
      const tools = { ...agent.spec.tools };
      const added = more.filter((id) => template.spec.tools[id] === "auto" && (tools[id] ?? "off") === "off");
      for (const id of added) tools[id] = "auto";
      const rules = (agent.spec.prompt?.rules ?? []).map((rule) => (reworded.get(rule) === agent.template ? newRuleFor(template, rule) ?? rule : rule));
      // The Backup Auditor gained a rule (an app of caches needs no backup): after the one it follows in the template.
      const auditorRule = agent.template === "backup-auditor" ? template.spec.prompt.rules.find((rule) => rule.startsWith("An app backups.coverage says")) ?? null : null;
      const finding = "A backup job that failed, or an app never backed up, is a finding.";
      if (auditorRule && !rules.includes(auditorRule) && rules.includes(finding) && rules.length < 12) rules.splice(rules.indexOf(finding) + 1, 0, auditorRule);
      let steps = [...(agent.spec.prompt?.steps ?? [])];
      if (oldSteps[agent.template] && steps.includes(oldSteps[agent.template])) steps = steps.map((step) => (step === oldSteps[agent.template] ? template.spec.prompt.steps[0] : step));
      // Only a Storage Watch still on the template's old steps, word for word, gets the new one (M48.4: an edited step two or three is the maker's).
      const oldStorageSteps = template.spec.prompt.steps.filter((step) => !step.includes("space.reclaimable"));
      if (agent.template === "storage-watch" && steps.join("\n") === oldStorageSteps.join("\n")) steps = template.spec.prompt.steps;
      const budget = { ...agent.spec.budget };
      // Only a budget still at the old template's default rises to the new one: a budget the owner cut on purpose stays (M48.4).
      const formerBudgets = { "backup-auditor": { modelSecondsPerDay: 1_200, stepsPerRun: 5, tokensPerRun: 8_000, runSeconds: 400 }, "storage-watch": { modelSecondsPerDay: 1_200, stepsPerRun: 6, tokensPerRun: 8_000, runSeconds: 480 }, "update-planner": { modelSecondsPerDay: 1_200, stepsPerRun: 8, tokensPerRun: 12_000, runSeconds: 900 } };
      const former = formerBudgets[agent.template];
      if (former) for (const field of Object.keys(former)) if (budget[field] === former[field] && budget[field] < template.spec.budget[field]) budget[field] = template.spec.budget[field];
      const differs = added.length > 0 || rules.some((rule, index) => rule !== (agent.spec.prompt?.rules ?? [])[index]) || steps.join("\n") !== (agent.spec.prompt?.steps ?? []).join("\n") || Object.keys(budget).some((field) => budget[field] !== agent.spec.budget?.[field]);
      if (differs) {
        let spec;
        try { spec = normalizeSpec({ ...agent.spec, tools, prompt: { ...agent.spec.prompt, rules, steps }, budget, sharing: sharingFor(agent) }); } catch { spec = null; }
        const note = added.length ? `BoxPilot gave it eyes on ${added.map((id) => toolById(id)?.title.toLowerCase() ?? id).join(", ")}` : "BoxPilot reworded its steps for the reads it has now";
        if (spec && save(agent, spec, note, [...added.map((id) => `tools.${id}`), "prompt"])) given += 1;
      }
      seeded += seedAgentExamples(store.getAgent(agent.id) ?? agent);
    }
    return { counts: { given, seeded }, changed: given + seeded };
  }

  // M65: more room. The owner's server showed the limits, not the machine, were what stopped the
  // work (2026-11: a quarter of the memory in use, load under one, and a limit reached in one run
  // in six). An agent's steps, tokens and time a run and model time a day rise to its template's
  // new ones (a blank one's, to the new defaults) where they still stand at what the template or
  // the defaults gave before: a limit the owner set, lower or higher, stays (M48.4).
  function headroom() {
    let raised = 0;
    const fields = ["modelSecondsPerDay", "stepsPerRun", "tokensPerRun", "runSeconds"];
    const formerDefaults = { modelSecondsPerDay: 1_800, stepsPerRun: 6, tokensPerRun: 12_000, runSeconds: 900 };
    // What a template gave before its former budget: the IT Support helper's first day of model time.
    const earlier = { "it-support": { modelSecondsPerDay: [1_200] } };
    const was = (modelSecondsPerDay, stepsPerRun, tokensPerRun, runSeconds) => ({ modelSecondsPerDay, stepsPerRun, tokensPerRun, runSeconds });
    const formerBudgets = {
      "server-keeper": was(3_600, 6, 20_000, 1_200), "environment-scout": was(3_000, 12, 32_000, 1_500), "pihole-watcher": was(600, 4, 6_000, 300),
      "spyware-watch": was(900, 4, 10_000, 300), "backup-auditor": was(1_500, 7, 12_000, 600), "app-doctor": was(1_800, 8, 12_000, 900),
      "storage-watch": was(1_200, 7, 10_000, 480), "update-planner": was(1_800, 8, 12_000, 900), "it-support": was(1_800, 4, 8_000, 300),
      "security-reviewer": was(2_400, 10, 24_000, 1_200), "resource-watch": was(1_200, 6, 20_000, 600), "house-guide": was(1_800, 4, 8_000, 300),
    };
    for (const agent of store.listAgents()) {
      const template = agent.template ? templateById(agent.template) : null;
      const budget = { ...agent.spec?.budget };
      const former = formerBudgets[agent.template] ?? {};
      const raisedFields = fields.filter((field) => {
        const floor = template?.spec?.budget?.[field] ?? budgetCeilings[field].default;
        if (!((budget[field] ?? 0) < floor)) return false;
        if (budget[field] !== former[field] && budget[field] !== formerDefaults[field] && !(earlier[agent.template]?.[field] ?? []).includes(budget[field])) return false;
        budget[field] = floor;
        return true;
      });
      if (!raisedFields.length) continue;
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, budget, sharing: sharingFor(agent) }); } catch { continue; }
      if (save(agent, spec, "BoxPilot gave it more room: more steps, tokens and time for each run", raisedFields.map((field) => `budget.${field}`))) raised += 1;
    }
    return { counts: { raised }, changed: raised };
  }

  // M66: two templates' lines said things the prompt already does or the tools contradict. The
  // Keeper spent a step on memory.search for what is pasted under every question; the Scout had
  // one rule twice and said no tool sees the firewall's ports. A line still in the template's old
  // words becomes the new one; a line the maker rewrote is theirs.
  function wording() {
    const keeperOld = "Check memory.search for what you learned before; say when a note may be out of date.";
    const scoutOld = {
      "Asked about the firewall or Repair alone, read firewall.status or repair.findings for it; the weekly survey reads both.": "Asked about the firewall or Repair alone",
      "Open ports, SSH settings and waiting system package updates no tool of yours sees: name them under Not checked, with the page to open (Updates).": "firewall.status lists the ports",
    };
    // The rule said twice, in both wordings a Scout may carry: the template's until M66, and the
    // one before M47.1 gave it the firewall and Repair, which a Scout made before then still has.
    const scoutTwice = [
      "Asked about one area, read the tool for it: services.status for which services failed, jobs.recent for jobs that failed, firewall.status for the firewall, repair.findings for what Repair found.",
      "Asked about one area, read the tool for it: services.status for which services failed, jobs.recent for jobs that failed.",
    ];
    let reworded = 0;
    for (const agent of store.listAgents()) {
      const template = agent.template ? templateById(agent.template) : null;
      if (!template || !["server-keeper", "environment-scout"].includes(agent.template)) continue;
      let steps = [...(agent.spec.prompt?.steps ?? [])];
      let rules = [...(agent.spec.prompt?.rules ?? [])];
      if (agent.template === "server-keeper") {
        const newStep = template.spec.prompt.steps.find((step) => step.startsWith("Your notes and what you remember"));
        if (newStep) steps = steps.map((step) => (step === keeperOld ? newStep : step));
      } else {
        rules = rules.map((rule) => (scoutOld[rule] ? template.spec.prompt.rules.find((entry) => entry.startsWith(scoutOld[rule]) && entry !== rule) ?? rule : rule));
        // The second saying of it goes only where the first now names its tools.
        if (rules.some((rule) => rule.startsWith("Asked about the firewall or Repair alone") && rule.includes("services.status"))) rules = rules.filter((rule) => !scoutTwice.includes(rule));
      }
      if (steps.join("\n") === (agent.spec.prompt?.steps ?? []).join("\n") && rules.join("\n") === (agent.spec.prompt?.rules ?? []).join("\n")) continue;
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, prompt: { ...agent.spec.prompt, steps, rules }, sharing: sharingFor(agent) }); } catch { continue; }
      if (save(agent, spec, "BoxPilot reworded its steps and rules for what it is already shown and what its tools read", ["prompt"])) reworded += 1;
    }
    return { counts: { reworded }, changed: reworded };
  }

  // 2026-12-03: the IT Support helper became Tech Support, a troubleshooter. A helper whose steps
  // and rules are still the old template's, word for word, gets the new prompt, the three reads it
  // adds, memory on (for the Documentation Writer's pages) and its budget if still the old one; its
  // name, and a prompt its maker rewrote, stay theirs. Its new examples are seeded either way.
  function techSupport() {
    const retired = retiredItSupport;
    const template = templateById("it-support");
    // A line BoxPilot wrote is replaced only while it is still BoxPilot's words; the maker's stay.
    const keepTheirs = (current, old, next) => (lines(current) === lines(old) ? next : current);
    let rewritten = 0;
    let seeded = 0;
    for (const agent of store.listAgents()) {
      if (agent.template !== "it-support") continue;
      const prompt = agent.spec.prompt ?? {};
      if (lines(prompt.rules) === lines(retired.rules) && lines(prompt.steps) === lines(retired.steps)) {
        const tools = { ...agent.spec.tools };
        const added = ["jobs.recent", "backups.status", "protection.status", "memory.search"].filter((id) => (tools[id] ?? "off") === "off");
        for (const id of added) tools[id] = "auto";
        const budget = { ...agent.spec.budget };
        for (const field of Object.keys(retired.budget)) if (budget[field] === retired.budget[field]) budget[field] = template.spec.budget[field];
        const purpose = keepTheirs(agent.spec.purpose, retired.purpose, template.spec.purpose);
        const job = keepTheirs(agent.spec.job, retired.job, template.spec.job);
        const successCriteria = keepTheirs(agent.spec.successCriteria, retired.successCriteria, template.spec.successCriteria);
        const output = lines(prompt.output?.style) === retired.style ? template.spec.prompt.output : prompt.output;
        let spec;
        try {
          spec = normalizeSpec({
            ...agent.spec, purpose, job, successCriteria, tools, budget,
            prompt: { ...prompt, rules: template.spec.prompt.rules, steps: template.spec.prompt.steps, output },
            memory: { ...agent.spec.memory, enabled: true },
            sharing: sharingFor(agent),
          });
        } catch (error) {
          // This agent keeps its spec; the others are still rewritten.
          logFailure("techSupport", error);
          spec = null;
        }
        const fields = [
          purpose !== agent.spec.purpose && "purpose",
          job !== agent.spec.job && "job",
          successCriteria !== agent.spec.successCriteria && "successCriteria",
          "prompt", "memory.enabled", ...added.map((id) => `tools.${id}`), "budget",
        ].filter(Boolean);
        if (spec && save(agent, spec, "BoxPilot made it Tech Support: it reads what is wrong before it answers, gives steps with the page to open, and uses the Documentation Writer's pages", fields)) rewritten += 1;
      }
      seeded += seedAgentExamples(store.getAgent(agent.id) ?? agent);
    }
    return { counts: { rewritten, seeded }, changed: rewritten + seeded };
  }

  /**
   * M110: the templates now hold to their own warnings (audit function 2.1, 2.2, 10.x). An agent made
   * from one gets each change whose old words or tools it still carries exactly as BoxPilot shipped
   * them; what its maker changed stays. The Resource Watch's "Readings" note takes its new title,
   * so the next evening compares with it rather than starting again.
   */
  function templatesHold() {
    const old = beforeM110;
    const swap = (list, from, to) => list.flatMap((line) => (line === from ? (to === null ? [] : [to]) : [line]));
    const ruleOf = (template, start) => template.spec.prompt.rules.find((rule) => rule.startsWith(start)) ?? null;
    const stepOf = (template, start) => template.spec.prompt.steps.find((step) => step.startsWith(start)) ?? null;
    let changed = 0;
    let renamed = 0;
    for (const agent of store.listAgents()) {
      const template = agent.template ? templateById(agent.template) : null;
      if (!template) continue;
      const prompt = agent.spec.prompt ?? {};
      let rules = [...(prompt.rules ?? [])];
      let steps = [...(prompt.steps ?? [])];
      let job = agent.spec.job;
      const tools = { ...agent.spec.tools };
      const budget = { ...agent.spec.budget };
      if (old.runSeconds[agent.template] && budget.runSeconds === old.runSeconds[agent.template]) budget.runSeconds = template.spec.budget.runSeconds;
      if (agent.template === "server-keeper") {
        if (rules.includes(old.keeper.rule)) {
          rules = swap(rules, old.keeper.rule, null);
          // The two went with the rule that named them; with the rule rewritten, they are the maker's.
          for (const id of ["time.calc", "units.convert"]) if (tools[id] === "auto") tools[id] = "off";
        }
        steps = swap(steps, old.keeper.step, stepOf(template, "Hand a question to a specialist"));
      } else if (agent.template === "environment-scout") {
        rules = swap(swap(swap(rules, old.scout.spunDown, ruleOf(template, "A drive storage.health says")), old.scout.numbers, null), old.scout.backups, ruleOf(template, "Name the apps that hold data"));
      } else if (agent.template === "security-reviewer") {
        if (job === old.reviewer.job) job = template.spec.job;
        rules = swap(rules, old.reviewer.numbers, null);
      } else if (agent.template === "it-support") {
        const on = Object.keys(tools).filter((id) => tools[id] !== "off").sort();
        // Every tool the template names, not only the old ones: a tool added since (help.where, M68) is on.
        if (on.join(" ") === [...old.techSupportTools].sort().join(" ")) for (const id of new Set([...old.techSupportTools, ...Object.keys(template.spec.tools)])) tools[id] = template.spec.tools[id] ?? "off";
      } else if (agent.template === "resource-watch") {
        rules = swap(rules, old.resourceWatch.rule, ruleOf(template, "Keep one note titled"));
        steps = swap(steps, old.resourceWatch.step, stepOf(template, "Compare with your Resource readings"));
        if (rules.some((rule) => rule.includes("\"Resource readings\""))) {
          for (const note of store.listNotes(agent.id).filter((entry) => entry.title === "Readings")) if (store.updateNote(agent.id, note.id, { title: "Resource readings" })) renamed += 1;
        }
      } else if (agent.template === "doc-writer") {
        rules = swap(rules, old.docWriter, ruleOf(template, "Start each page with today's date"));
      }
      const longer = budget.runSeconds !== agent.spec.budget?.runSeconds;
      const same = lines(rules) === lines(prompt.rules) && lines(steps) === lines(prompt.steps) && job === agent.spec.job && JSON.stringify(tools) === JSON.stringify(agent.spec.tools) && !longer;
      if (same) continue;
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, job, tools, budget, prompt: { ...prompt, rules, steps }, sharing: sharingFor(agent) }); } catch (error) { logFailure("templatesHold", error); continue; }
      const fields = [job !== agent.spec.job && "job", (lines(rules) !== lines(prompt.rules) || lines(steps) !== lines(prompt.steps)) && "prompt", JSON.stringify(tools) !== JSON.stringify(agent.spec.tools) && "tools", longer && "budget.runSeconds"].filter(Boolean);
      if (save(agent, spec, "BoxPilot brought it in line with its template: steps, rules and tools that agree with each other", fields)) changed += 1;
    }
    return { counts: { changed, renamed }, changed: changed + renamed };
  }

  /**
   * M68: Tech Support answers "where do I..." with help.where. One whose tools are still the ones
   * BoxPilot shipped gets the template's (help.where in, the firewall out), and its how-to rule
   * names help.where while that rule is still BoxPilot's words and help.where is on.
   */
  function helpWhere() {
    const template = templateById("it-support");
    const rule = template.spec.prompt.rules.find((line) => line.includes("help.where")) ?? null;
    let changed = 0;
    for (const agent of store.listAgents()) {
      if (agent.template !== "it-support" || !rule) continue;
      const tools = { ...agent.spec.tools };
      const on = Object.keys(tools).filter((id) => tools[id] !== "off").sort();
      if (on.join(" ") === [...beforeM68.techSupportTools].sort().join(" ")) for (const id of new Set([...Object.keys(tools), ...Object.keys(template.spec.tools)])) tools[id] = template.spec.tools[id] ?? "off";
      const prompt = agent.spec.prompt ?? {};
      const rules = (prompt.rules ?? []).map((line) => (line === beforeM68.techSupportRule && tools["help.where"] === "auto" ? rule : line));
      if (JSON.stringify(tools) === JSON.stringify(agent.spec.tools) && lines(rules) === lines(prompt.rules)) continue;
      let spec;
      try { spec = normalizeSpec({ ...agent.spec, tools, prompt: { ...prompt, rules }, sharing: sharingFor(agent) }); } catch (error) { logFailure("helpWhere", error); continue; }
      const fields = [JSON.stringify(tools) !== JSON.stringify(agent.spec.tools) && "tools", lines(rules) !== lines(prompt.rules) && "prompt"].filter(Boolean);
      if (save(agent, spec, "BoxPilot brought it in line with its template: help.where for where things are in BoxPilot", fields)) changed += 1;
    }
    return { counts: { changed }, changed };
  }

  // M46: agents made before the example book get their template's examples, once.
  function examples() {
    let seeded = 0;
    for (const agent of store.listAgents()) if (agent.template) seeded += seedAgentExamples(agent);
    return { counts: { seeded }, changed: seeded };
  }

  /**
   * Once each, at startup, each a version of its own that says BoxPilot made it, in the order they
   * ran in when each was written; a key once done is never run again.
   */
  const migrations = [
    { key: "runSeconds", run: runSeconds },
    { key: "sharing", run: sharing },
    { key: "eyes", run: eyes },
    { key: "surveyWide", run: surveyWide },
    { key: "eyesMore", run: eyesMore },
    { key: "headroom", run: headroom },
    { key: "wording", run: wording },
    { key: "techSupport", run: techSupport },
    { key: "examples", run: examples },
    { key: "templatesHold", run: templatesHold },
    { key: "helpWhere", run: helpWhere },
  ];

  function migrateDefaults() {
    const done = state.getSetting?.(agentsMigrationsKey, null) ?? {};
    const next = { ...done };
    let changed = 0;
    for (const { key, run } of migrations) {
      if (done[key]) continue;
      // One that throws is said with its key and tried again at the next start; the ones after it still run.
      try {
        const result = run();
        next[key] = { at: now().toISOString(), ...result.counts };
        changed += result.changed;
      } catch (error) { logFailure(key, error); }
    }
    if (migrations.some(({ key }) => next[key] !== done[key])) state.setSetting?.(agentsMigrationsKey, next, { updatedBy: null });
    return changed;
  }

  return { migrateDefaults };
}
