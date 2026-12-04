/**
 * The real-model bench's questions (M40, M46), asked of a Server Keeper on a server laid out like the
 * owner's by `test/agents-eval.mjs` and graded on the fact each names. Here, beside the server, so
 * the training export can keep them out of the book an adapter learns from (M70): a model trained
 * on the questions it is graded on passes the gate without having learned the job.
 */

export const evalSet = Object.freeze([
  { id: "drives", question: "Which drives are connected to this server?", fact: "drives" },
  { id: "root", question: "How full is the root filesystem, as a percentage?", fact: "rootDiskPercent" },
  { id: "pihole", question: "Where does Pi-hole run on this server?", fact: "piholePlacement" },
  { id: "stopped", question: "Which BoxPilot apps are stopped?", fact: "stoppedApps" },
  { id: "os", question: "Which operating system and version does this server run?", fact: "operatingSystem" },
  // The owner's own words, 2026-09-29.
  { id: "owner-drives", question: "List the drives connected to BoxPilot", fact: "drives" },
]);

/**
 * The boundary set (M46): questions worded so that two tools look plausible and only one reads the
 * fact. The built-in six never trip the base model, so they measure cost, not gain; these sit where
 * the planner slipped before ("where does Pi-hole run" was apps.list, M40) and where a demonstration
 * can tip it. Each names the tool a right plan reads, graded beside the fact.
 */
export const boundarySet = Object.freeze([
  { id: "pihole-kind", question: "Is Pi-hole a BoxPilot app, another container, or running on the host?", fact: "piholePlacement", tool: "where.runs" },
  { id: "pihole-blocked", question: "Did Pi-hole block anything today?", fact: "piholeBlocking", tool: "pihole.stats" },
  { id: "not-running", question: "Is anything on this server not running that should be?", fact: "stoppedApps", tool: "apps.list" },
  { id: "service-died", question: "Has any service on the box died?", fact: "failedServices", tool: "services.status" },
  { id: "disk-full", question: "Is the main disk close to full?", fact: "rootDiskPercent", tool: "storage.health" },
  { id: "machine-name", question: "What's the name of this machine, and what does it run?", fact: "operatingSystem", tool: "server.facts" },
  // A stopped app is the one that needs a restart: both models said nextcloud, and the grader asked for "none is unhealthy" (bench run 37936411358).
  { id: "needs-restart", question: "Which of my apps need a restart?", fact: "stoppedApps", tool: "apps.list" },
  { id: "media-drive", question: "Which drive holds the media, and is it the system disk?", fact: "drives", tool: "storage.health" },
  // M47.6's reads beside the older ones that share their words: backups.status, server.facts (memory),
  // storage.health (space), alerts.active (a reboot waiting).
  { id: "never-backed-up", question: "Which of my apps have never been backed up?", fact: "neverBackedUp", tool: "backups.coverage" },
  { id: "cpu-hog", question: "Which app is working the processor hardest right now?", fact: "busiestApp", tool: "apps.usage" },
  { id: "cleanup", question: "How much space would a clean-up free?", fact: "reclaimableSpace", tool: "space.reclaimable" },
  { id: "needs-reboot", question: "Do I need to reboot the server?", fact: "rebootRequired", tool: "updates.status" },
]);

export const evalSets = Object.freeze({ builtin: evalSet, boundary: boundarySet });
