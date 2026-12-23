import { afterEach, describe, expect, it, vi } from "vitest";
import { followJobs, type Job } from "./operations";
import { onRefresh, pageFollowsJob } from "./shell/refresh";

class FakeSource {
  static last: FakeSource | null = null;
  static opened = 0;
  listeners = new Map<string, (event: { data: string }) => void>();
  closed = false;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeSource.last = this; FakeSource.opened += 1; }
  addEventListener(name: string, handler: (event: { data: string }) => void) { this.listeners.set(name, handler); }
  emit(name: string, data: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
}
const job = { id: "job-1", title: "Back up database", state: "completed", steps: [], result: null } as unknown as Job;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); FakeSource.last = null; FakeSource.opened = 0; });

describe("Activity history transport", () => {
  it("keeps a valid stream free of polling and cleans up on removal", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    const onSnapshot = vi.fn(); const onJob = vi.fn(); const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot, onJob, onStatus });
    const source = FakeSource.last!;
    source.emit("snapshot", { jobs: [job] }); source.emit("job", { job });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled(); expect(onSnapshot).toHaveBeenCalledWith([job]); expect(onJob).toHaveBeenCalledWith(job);
    expect(onStatus).toHaveBeenLastCalledWith("live");
    stop(); expect(source.closed).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });

  it("fetches history after a buffered stream and ignores late stream snapshots", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    vi.stubGlobal("fetch", vi.fn(async () => response({ jobs: [job] })));
    const onSnapshot = vi.fn(); const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot, onJob: vi.fn(), onStatus });
    const source = FakeSource.last!;
    await vi.advanceTimersByTimeAsync(2500);
    expect(source.closed).toBe(true); expect(fetch).toHaveBeenCalledTimes(1);
    source.emit("snapshot", { jobs: [] });
    expect(onSnapshot).toHaveBeenCalledTimes(1); expect(onSnapshot).toHaveBeenLastCalledWith([job]);
    expect(onStatus).toHaveBeenLastCalledWith("polling");
    stop(); await vi.advanceTimersByTimeAsync(30_000); expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("recovers malformed or disconnected streams through bounded sequential polling", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_url, options) => new Promise((_resolve, reject) => {
      signal = options.signal; signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    })));
    const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn(), onStatus });
    const source = FakeSource.last!; source.emit("snapshot", { jobs: null }); source.onerror?.();
    await vi.advanceTimersByTimeAsync(14_999); expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(signal?.aborted).toBe(true); expect(onStatus).toHaveBeenLastCalledWith("unavailable");
    stop(); await vi.advanceTimersByTimeAsync(60_000); expect(fetch).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });

  it("works without EventSource and preserves an unavailable result instead of inventing empty history", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", undefined);
    vi.stubGlobal("fetch", vi.fn(async () => response({ jobs: [null] })));
    const onSnapshot = vi.fn(); const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot, onJob: vi.fn(), onStatus });
    await vi.advanceTimersByTimeAsync(1);
    expect(onSnapshot).not.toHaveBeenCalled(); expect(onStatus).toHaveBeenLastCalledWith("unavailable");
    stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it("stops automatic requests after session refusal and aborts an abandoned request", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", undefined);
    vi.stubGlobal("fetch", vi.fn(async () => response({ error: "Sign in again" }, 401)));
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    await vi.advanceTimersByTimeAsync(120_000); expect(fetch).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0); stop();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_url, options) => new Promise((_resolve, reject) => {
      signal = options.signal; signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    })));
    const onStatus = vi.fn();
    const stopPending = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn(), onStatus }); stopPending();
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true); expect(onStatus).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
});

describe("back to the live stream (M89)", () => {
  it("opens the stream again after it drops, without polling, and is live on its next snapshot", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    const onSnapshot = vi.fn(); const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot, onJob: vi.fn(), onStatus });
    const first = FakeSource.last!;
    first.emit("snapshot", { jobs: [job] });
    first.onerror?.();
    expect(first.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSource.opened).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSource.opened).toBe(2);
    // A restart: the next try fails too, and the one after waits longer.
    FakeSource.last!.onerror?.();
    await vi.advanceTimersByTimeAsync(1999);
    expect(FakeSource.opened).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSource.opened).toBe(3);
    // (Still running, so it is not news of a job ending: the page-refresh timer is the tab's, not this test's.)
    const started = { ...job, id: "job-2", state: "applying" } as Job;
    FakeSource.last!.emit("snapshot", { jobs: [started, job] });
    expect(onSnapshot).toHaveBeenLastCalledWith([started, job]);
    expect(onStatus).toHaveBeenLastCalledWith("live");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(FakeSource.opened).toBe(3);
    stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it("says the feed is unavailable once the stream has failed to come back three times", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn(), onStatus });
    FakeSource.last!.emit("snapshot", { jobs: [] });
    FakeSource.last!.onerror?.(); await vi.advanceTimersByTimeAsync(1000);
    FakeSource.last!.onerror?.(); await vi.advanceTimersByTimeAsync(2000);
    expect(onStatus).toHaveBeenLastCalledWith("live");
    FakeSource.last!.onerror?.();
    expect(onStatus).toHaveBeenLastCalledWith("unavailable");
    await vi.advanceTimersByTimeAsync(4000);
    FakeSource.last!.emit("snapshot", { jobs: [] });
    expect(onStatus).toHaveBeenLastCalledWith("live");
    stop();
  });

  it("polls the summary view while the stream has never worked, and stops when a later try of the stream answers", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    vi.stubGlobal("fetch", vi.fn(async () => response({ jobs: [job] })));
    const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn(), onStatus });
    await vi.advanceTimersByTimeAsync(2500);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe("/api/v1/jobs?limit=50&view=summary");
    expect(onStatus).toHaveBeenLastCalledWith("polling");
    // The stream is asked again 30 s after it was let go.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSource.opened).toBe(2);
    FakeSource.last!.emit("snapshot", { jobs: [job] });
    expect(onStatus).toHaveBeenLastCalledWith("live");
    const polls = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(polls);
    stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it("stops trying the stream once the session it worked for has been refused", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    vi.stubGlobal("fetch", vi.fn(async () => response({ bootstrapRequired: false, authenticated: false, owner: null, csrfToken: null, expiresAt: null })));
    const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn(), onStatus });
    FakeSource.last!.emit("snapshot", { jobs: [] });
    FakeSource.last!.onerror?.(); await vi.advanceTimersByTimeAsync(1000);
    FakeSource.last!.onerror?.(); await vi.advanceTimersByTimeAsync(2000);
    FakeSource.last!.onerror?.(); await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(["/api/v1/auth/status"]);
    expect(onStatus).toHaveBeenLastCalledWith("unavailable");
    const opened = FakeSource.opened;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(FakeSource.opened).toBe(opened);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("polls once a stream that worked has failed three times and the server still answers, and stops on its next snapshot", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    const running = { ...job, state: "applying" } as Job;
    vi.stubGlobal("fetch", vi.fn(async (url) => (url === "/api/v1/auth/status" ? response({ authenticated: true }) : response({ jobs: [running] }))));
    const onSnapshot = vi.fn(); const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot, onJob: vi.fn(), onStatus });
    FakeSource.last!.emit("snapshot", { jobs: [] });
    for (const wait of [1000, 2000, 0]) { FakeSource.last!.onerror?.(); await vi.advanceTimersByTimeAsync(wait); }
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(["/api/v1/auth/status", "/api/v1/jobs?limit=50&view=summary"]);
    expect(onSnapshot).toHaveBeenLastCalledWith([running]);
    expect(onStatus).toHaveBeenLastCalledWith("polling");
    // Failing again does not say the list is unavailable while the polls carry it.
    await vi.advanceTimersByTimeAsync(4000);
    FakeSource.last!.onerror?.();
    expect(onStatus).toHaveBeenLastCalledWith("polling");
    await vi.advanceTimersByTimeAsync(8000);
    FakeSource.last!.emit("snapshot", { jobs: [running] });
    expect(onStatus).toHaveBeenLastCalledWith("live");
    const calls = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(calls);
    stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps trying while the session still answers, as through a restart", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    FakeSource.last!.emit("snapshot", { jobs: [] });
    for (const wait of [1000, 2000, 4000]) { FakeSource.last!.onerror?.(); await vi.advanceTimersByTimeAsync(wait); }
    expect(FakeSource.opened).toBe(4);
    stop();
  });

  it("polls while a stream that worked before is slow to send its first snapshot again, and stops on it", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    // Still running, so it is not news of a job ending (the page-refresh timer is the tab's).
    const running = { ...job, state: "applying" } as Job;
    vi.stubGlobal("fetch", vi.fn(async () => response({ jobs: [running] })));
    const onSnapshot = vi.fn(); const onStatus = vi.fn();
    const stop = followJobs({ onSnapshot, onJob: vi.fn(), onStatus });
    FakeSource.last!.emit("snapshot", { jobs: [] });
    FakeSource.last!.onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    const reopened = FakeSource.last!;
    expect(FakeSource.opened).toBe(2);
    await vi.advanceTimersByTimeAsync(2500);
    // Not dropped: the same stream is still waited for, and the list is read meanwhile.
    expect(reopened.closed).toBe(false);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe("/api/v1/jobs?limit=50&view=summary");
    expect(onSnapshot).toHaveBeenLastCalledWith([running]);
    reopened.emit("snapshot", { jobs: [running] });
    expect(onStatus).toHaveBeenLastCalledWith("live");
    const polls = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(polls);
    stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it("tries the stream first when the tab is looked at again", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    FakeSource.last!.emit("snapshot", { jobs: [] });
    FakeSource.last!.onerror?.();
    expect(FakeSource.opened).toBe(1);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(FakeSource.opened).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
    stop(); expect(vi.getTimerCount()).toBe(0);
  });
});

describe("one job feed per tab (M50.2)", () => {
  it("opens one stream for every follower, hands a late one what is known, and closes with the last", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    const drawer = { onSnapshot: vi.fn(), onJob: vi.fn(), onStatus: vi.fn() };
    const stopDrawer = followJobs(drawer);
    const source = FakeSource.last!;
    const older = { ...job, id: "job-0", createdAt: "2026-10-18T08:00:00Z" } as Job;
    const newer = { ...job, id: "job-2", state: "applying", createdAt: "2026-10-18T09:00:00Z" } as Job;
    source.emit("snapshot", { jobs: [older] });
    source.emit("job", { job: newer });
    // Home opens later: the same stream, with the snapshot and the event since, newest first.
    const home = { onSnapshot: vi.fn(), onJob: vi.fn(), onStatus: vi.fn() };
    const stopHome = followJobs(home);
    expect(FakeSource.opened).toBe(1);
    expect(home.onSnapshot).toHaveBeenCalledWith([newer, older]);
    expect(home.onStatus).toHaveBeenLastCalledWith("live");
    const done = { ...newer, state: "completed" } as Job;
    source.emit("job", { job: done });
    expect(drawer.onJob).toHaveBeenLastCalledWith(done);
    expect(home.onJob).toHaveBeenLastCalledWith(done);
    // Leaving Home keeps the drawer's stream; the last to leave closes it, and a stop twice is harmless.
    stopHome(); stopHome();
    expect(source.closed).toBe(false);
    stopDrawer();
    expect(source.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    // The next follower starts a fresh stream, with nothing carried over.
    const again = { onSnapshot: vi.fn(), onJob: vi.fn(), onStatus: vi.fn() };
    const stopAgain = followJobs(again);
    expect(FakeSource.opened).toBe(2);
    expect(again.onSnapshot).not.toHaveBeenCalled();
    expect(again.onStatus).toHaveBeenLastCalledWith("loading");
    stopAgain();
  });

  it("starts again when someone follows a feed that has given up, as Activity's retry does", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource);
    vi.stubGlobal("fetch", vi.fn(async () => response({ error: "down" }, 503)));
    const home = { onSnapshot: vi.fn(), onJob: vi.fn(), onStatus: vi.fn() };
    const stopHome = followJobs(home);
    FakeSource.last!.onerror?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(home.onStatus).toHaveBeenLastCalledWith("unavailable");
    const retry = { onSnapshot: vi.fn(), onJob: vi.fn(), onStatus: vi.fn() };
    const stopRetry = followJobs(retry);
    expect(FakeSource.opened).toBe(2);
    expect(home.onStatus).toHaveBeenLastCalledWith("loading");
    FakeSource.last!.emit("snapshot", { jobs: [job] });
    expect(home.onSnapshot).toHaveBeenLastCalledWith([job]);
    expect(retry.onSnapshot).toHaveBeenLastCalledWith([job]);
    stopRetry(); stopHome();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a job finishing, wherever it was started", () => {
  const running = { ...job, id: "job-7", state: "applying" } as Job;

  it("asks the page in front to read again, once, and not for the history it opened with", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    await vi.advanceTimersByTimeAsync(10_000);
    const read = vi.fn();
    const stopListening = onRefresh(read);
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    const source = FakeSource.last!;
    source.emit("snapshot", { jobs: [job, running] });
    source.emit("job", { job });
    source.emit("job", { job: { ...running, state: "verifying" } });
    expect(read).not.toHaveBeenCalled();
    source.emit("job", { job: { ...running, state: "completed" } });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith("job");
    // The same job said again is not news.
    source.emit("job", { job: { ...running, state: "completed" } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(1);
    stop(); stopListening();
  });

  it("makes one read of jobs that finish together: at most one a second", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    await vi.advanceTimersByTimeAsync(20_000); // past the last test's read: the one-a-second rule is the tab's, not the test's
    const read = vi.fn();
    const stopListening = onRefresh(read);
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    const source = FakeSource.last!;
    source.emit("snapshot", { jobs: [] });
    const justNow = new Date(Date.now() - 2000).toISOString();
    source.emit("job", { job: { ...job, id: "a", state: "failed", updatedAt: justNow } });
    source.emit("job", { job: { ...job, id: "b", state: "completed", updatedAt: justNow } });
    source.emit("job", { job: { ...job, id: "c", state: "cancelled", updatedAt: justNow } });
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(2);
    stop(); stopListening();
  });

  // Dismissing a failure adds a step to a job that ended long ago, and the server says so like any
  // other change. It is not a job ending: "Dismiss all N failed" re-read the page once a second.
  it("does not take a step added to an old finished job for a job ending", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    await vi.advanceTimersByTimeAsync(30_000);
    const clock = Date.parse("2026-11-10T12:00:00Z");
    const read = vi.fn();
    const stopListening = onRefresh(read);
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn(), now: () => clock });
    const source = FakeSource.last!;
    source.emit("snapshot", { jobs: [job] });
    // From "Show older": not in the snapshot, failed last week, dismissed now.
    for (const id of ["old-1", "old-2", "old-3"]) {
      source.emit("job", { job: { ...job, id, state: "failed", updatedAt: "2026-11-03T08:00:00Z", steps: [{ name: "dismissed", state: "completed", detail: "Dismissed by sam.", createdAt: "2026-11-10T12:00:00Z" }] } });
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(read).not.toHaveBeenCalled();
    // One this tab never saw running, ended a moment ago (started and finished between two looks): news.
    source.emit("job", { job: { ...job, id: "quick", state: "completed", updatedAt: "2026-11-10T11:59:57Z" } });
    expect(read).toHaveBeenCalledTimes(1);
    // One it watched run is news whatever its record says.
    source.emit("job", { job: { ...job, id: "slow", state: "applying" } });
    source.emit("job", { job: { ...job, id: "slow", state: "failed", updatedAt: "2026-11-10T09:00:00Z" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    stop(); stopListening();
  });

  // A page's own job: its dialog hands it the finished job, and the feed does not ask for a second read.
  it("leaves a job its own page is following to that page", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    await vi.advanceTimersByTimeAsync(45_000);
    const read = vi.fn();
    const stopListening = onRefresh(read);
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    const source = FakeSource.last!;
    source.emit("snapshot", { jobs: [running] });
    const release = pageFollowsJob(running.id);
    source.emit("job", { job: { ...running, state: "completed" } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).not.toHaveBeenCalled();
    // Once the page has gone, the next job is everyone's again.
    release();
    source.emit("job", { job: { ...running, id: "job-9", state: "applying" } });
    source.emit("job", { job: { ...running, id: "job-9", state: "completed" } });
    expect(read).toHaveBeenCalledTimes(1);
    stop(); stopListening();
  });

  it("notices one that turns up finished in a later snapshot, where the stream is buffered", async () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", undefined);
    let jobs: Job[] = [running];
    vi.stubGlobal("fetch", vi.fn(async () => response({ jobs })));
    await vi.advanceTimersByTimeAsync(60_000);
    const read = vi.fn();
    const stopListening = onRefresh(read);
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    await vi.advanceTimersByTimeAsync(100);
    expect(read).not.toHaveBeenCalled();
    jobs = [{ ...running, state: "completed" } as Job, { ...job, id: "job-8", state: "failed" } as Job];
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(1);
    stop(); stopListening();
  });

  it("loads nothing again when no page listens", () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", FakeSource); vi.stubGlobal("fetch", vi.fn());
    vi.advanceTimersByTime(80_000);
    const seen = vi.fn();
    window.addEventListener("boxpilot:refresh", seen);
    const stop = followJobs({ onSnapshot: vi.fn(), onJob: vi.fn() });
    FakeSource.last!.emit("snapshot", { jobs: [] });
    FakeSource.last!.emit("job", { job: { ...job, updatedAt: new Date().toISOString() } });
    expect(seen).toHaveBeenCalledTimes(1);
    window.removeEventListener("boxpilot:refresh", seen);
    stop();
  });
});
