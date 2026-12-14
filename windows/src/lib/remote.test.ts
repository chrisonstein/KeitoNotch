import { describe, expect, it } from "vitest";
import { decodeRequest, parseDate, parseDuration, runRemote, type RemoteRequest, type RemoteStore } from "./remote";
import type { EntryInput } from "./store";
import type { Project, TaskItem, TimeEntry } from "./models";
import type { CustomerMatch, TicketSuggestion } from "./ticketRules";

const ID = "3f2a9c1e-0b4d-4e8f-9a6b-1c2d3e4f5a6b";
const b64 = (o: unknown) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("decodeRequest", () => {
  it("reads base64url JSON, also with non-ASCII notes", () => {
    const d = decodeRequest(b64({ id: ID, verb: "log", ticket: "CSD-1", duration: "30m", notes: "Één printer – kapot" }));
    expect(d).toEqual({ ok: true, request: { id: ID, verb: "log", ticket: "CSD-1", duration: "30m", notes: "Één printer – kapot" } });
  });
  it("no valid id → nobody to answer", () => {
    expect(decodeRequest("%%%")).toMatchObject({ ok: false, id: null });
    expect(decodeRequest(b64({ id: "nul", verb: "status" }))).toMatchObject({ ok: false, id: null });
    expect(decodeRequest(b64({ id: "../x", verb: "status" }))).toMatchObject({ ok: false, id: null });
  });
  it("valid id but a bad command or field → answered with the reason", () => {
    expect(decodeRequest(b64({ id: ID, verb: "delete" }))).toMatchObject({ ok: false, id: ID });
    expect(decodeRequest(b64({ id: ID, verb: "log", notes: 5 }))).toMatchObject({ ok: false, id: ID, error: "invalid notes" });
  });
  it("edit carries the entry id", () => {
    expect(decodeRequest(b64({ id: ID, verb: "edit", entry: "123", duration: "8h" })))
      .toEqual({ ok: true, request: { id: ID, verb: "edit", entry: "123", duration: "8h" } });
  });
});

describe("parseDuration", () => {
  it.each([
    ["30m", 0.5], ["45 min", 0.75], ["1h", 1], ["1,5h", 1.5], ["1.5 uur", 1.5], ["1h30", 1.5], ["2u15m", 2.25], ["1:30", 1.5],
  ])("%s → %s h", (s, h) => expect(parseDuration(s)).toBeCloseTo(h as number));
  it.each(["90", "", "0m", "25h", "1h75", "abc", "-1h"])("%s → refused", (s) => expect(parseDuration(s)).toBeNull());
});

describe("parseDate", () => {
  const now = new Date(2026, 10, 26, 14, 0);
  it("today, yesterday and real calendar days", () => {
    expect(parseDate(undefined, now)).toEqual(new Date(2026, 10, 26));
    expect(parseDate("yesterday", now)).toEqual(new Date(2026, 10, 25));
    expect(parseDate("2026-11-02", now)).toEqual(new Date(2026, 10, 2));
  });
  it("no rolling over: 2026-02-30 is not 2 March", () => {
    expect(parseDate("2026-02-30", now)).toBeNull();
    expect(parseDate("26-11-2026", now)).toBeNull();
  });
});

// MARK: runRemote against a fake store

const serviceDesk: Project = { id: "sd", name: "Service Desk", client: { id: "c", name: "Customer support" }, is_billable: true };
const rollout: Project = { id: "ro", name: "Rollout", client: { id: "a", name: "Acme" } };
const sdTasks: TaskItem[] = [{ id: "t-acme", name: "Acme" }, { id: "t-globex", name: "Globex" }];
const roTasks: TaskItem[] = [{ id: "t-dev", name: "Development", billable: false }];

function fakeStore(over: Partial<RemoteStore> & { suggestions?: Record<string, TicketSuggestion>; orgTask?: TaskItem; match?: Partial<CustomerMatch> } = {}) {
  const submitted: EntryInput[] = [];
  let stops = 0;
  const s = {
    user: { id: "u" },
    lastError: null,
    running: null as TimeEntry | null,
    elapsed: 0,
    today: [] as TimeEntry[],
    todaySeconds: 0,
    projects: [serviceDesk, rollout],
    requireNotes: false,
    projectName: (e: TimeEntry) => e.project?.name ?? "?",
    clientName: (e: TimeEntry) => e.client?.name,
    refreshRunning: async () => undefined,
    ensureTicketHistory: async () => undefined,
    ticketSuggestion: (key: string) => over.suggestions?.[key],
    organizationTask: async () => ({ task: over.orgTask, orgs: over.orgTask ? ["Customer"] : [], candidates: [], remembered: false, ...over.match }),
    ticketIssue: async (key: string) => ({ key, summary: `Title of ${key}` }),
    tasksFor: async (p: Project) => (p.id === "sd" ? sdTasks : roTasks),
    submit: async (i: EntryInput) => {
      submitted.push(i);
      return true;
    },
    stopRunning: async () => {
      stops++;
      return true;
    },
    ...over,
  } as unknown as RemoteStore;
  return { s, submitted, stops: () => stops };
}

const req = (r: Omit<RemoteRequest, "id">): RemoteRequest => ({ id: ID, ...r });
const now = new Date(2026, 10, 26, 14, 0);

describe("runRemote: start and log follow the ticket rules", () => {
  it("CSD → Service Desk with the customer from Jira, the ticket attached, its title as notes", async () => {
    const { s, submitted } = fakeStore({
      suggestions: { "CSD-7": { project: serviceDesk, fixed: true, customerTask: true, reason: "CSD → Service Desk" } },
      orgTask: sdTasks[1],
    });
    const r = await runRemote(req({ verb: "start", ticket: "csd-7" }), s, now);
    expect(r.ok).toBe(true);
    expect(submitted[0]).toMatchObject({
      project: { id: "sd" }, task: { id: "t-globex" }, timing: { kind: "timer" }, jira: { key: "CSD-7" }, notes: "Title of CSD-7",
    });
  });

  it("log: duration and date, billable from the task", async () => {
    const { s, submitted } = fakeStore({
      suggestions: { "ABC-12": { project: rollout, fixed: false, customerTask: false, reason: "Like earlier ABC tickets" } },
    });
    const r = await runRemote(req({ verb: "log", ticket: "ABC-12", duration: "1h30", date: "yesterday", notes: "Review" }), s, now);
    expect(r).toMatchObject({ ok: true, project: "Rollout", task: "Development", ticket: "ABC-12" });
    expect(submitted[0]).toMatchObject({ timing: { kind: "duration", hours: 1.5 }, date: new Date(2026, 10, 25), billable: false, notes: "Review" });
  });

  it("a CSD ticket whose customer isn't clear is refused, with the options", async () => {
    const { s, submitted } = fakeStore({ suggestions: { "CSD-8": { project: serviceDesk, fixed: true, customerTask: true, reason: "CSD → Service Desk" } } });
    const r = await runRemote(req({ verb: "start", ticket: "CSD-8" }), s, now);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Jira names no customer for CSD-8 .*Which task on Service Desk\? Pass -Task "<name>"\. Options: Acme, Globex$/);
    expect(submitted).toHaveLength(0);
  });

  it("Jira's customer without a single match: its name, the look-alikes, every option, and that a pick is remembered", async () => {
    const many: TaskItem[] = Array.from({ length: 14 }, (_, i) => ({ id: `t${i}`, name: `Customer ${i}` }));
    const { s } = fakeStore({
      suggestions: { "CSD-9": { project: serviceDesk, fixed: true, customerTask: true, reason: "CSD → Service Desk" } },
      tasksFor: async () => many,
      match: { orgs: ["Initrode-europe"], candidates: [many[3]] },
    });
    const r = await runRemote(req({ verb: "start", ticket: "CSD-9" }), s, now);
    expect(r.ok).toBe(false);
    expect(r.message).toContain(`Jira's customer for CSD-9 is "Initrode-europe"; no single task matches it (closest: Customer 3).`);
    expect(r.message).toContain(`the app remembers it for "Initrode-europe"`);
    expect(r.message).toContain("Customer 13"); // no cut-off at 10
  });

  it("-Task on a ruled ticket still looks up the customer, and says the next ticket follows", async () => {
    let looked = 0;
    const { s, submitted } = fakeStore({
      suggestions: { "CSD-10": { project: serviceDesk, fixed: true, customerTask: true, reason: "CSD → Service Desk" } },
      organizationTask: async () => {
        looked++;
        return { orgs: ["Initrode"], candidates: [], remembered: false };
      },
    });
    const r = await runRemote(req({ verb: "start", ticket: "CSD-10", task: "globex" }), s, now);
    expect(looked).toBe(1);
    expect(r).toMatchObject({ ok: true, task: "Globex", customer: ["Initrode"] });
    expect(r.message).toContain(`Next tickets of "Initrode" go to Globex too.`);
    expect(submitted[0]).toMatchObject({ task: { id: "t-globex" } });
  });

  it("start says which running timer it stopped", async () => {
    const { s } = fakeStore({
      suggestions: { "CSD-7": { project: serviceDesk, fixed: true, customerTask: true, reason: "CSD → Service Desk" } },
      orgTask: sdTasks[0],
      running: { id: "r1", project: { id: "ro", name: "Rollout" } } as TimeEntry,
    });
    const r = await runRemote(req({ verb: "start", ticket: "CSD-7" }), s, now);
    expect(r.message).toContain("Stopped Rollout.");
  });

  it("a -Task that matches nothing lists every task", async () => {
    const { s } = fakeStore({ suggestions: { "CSD-7": { project: serviceDesk, fixed: true, customerTask: true, reason: "CSD → Service Desk" } } });
    const r = await runRemote(req({ verb: "start", ticket: "CSD-7", task: "hooli" }), s, now);
    expect(r.message).toBe(`No task on Service Desk matches "hooli". Options: Acme, Globex`);
  });

  it("an unknown ticket is refused, never guessed", async () => {
    const { s, submitted } = fakeStore();
    const r = await runRemote(req({ verb: "log", ticket: "XYZ-1", duration: "30m" }), s, now);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/No project known for XYZ-1/) });
    expect(submitted).toHaveLength(0);
  });

  it("-Project and -Task by name win over the rules", async () => {
    const { s, submitted } = fakeStore();
    const r = await runRemote(req({ verb: "log", ticket: "XYZ-1", duration: "15m", project: "acme rollout", task: "dev" }), s, now);
    expect(r.ok).toBe(true);
    expect(submitted[0]).toMatchObject({ project: { id: "ro" }, task: { id: "t-dev" } });
  });

  it("bad input is refused before anything is booked", async () => {
    const { s, submitted } = fakeStore();
    expect((await runRemote(req({ verb: "log", ticket: "ABC-1" }), s, now)).ok).toBe(false);
    expect((await runRemote(req({ verb: "log", ticket: "ABC-1", duration: "90" }), s, now)).ok).toBe(false);
    expect((await runRemote(req({ verb: "log", ticket: "ABC-1", duration: "1h", date: "2026-02-30" }), s, now)).ok).toBe(false);
    expect((await runRemote(req({ verb: "start", ticket: "not a ticket" }), s, now)).ok).toBe(false);
    expect(submitted).toHaveLength(0);
  });

  it("required notes: the ticket title counts, nothing at all is refused", async () => {
    const { s } = fakeStore({ requireNotes: true, ticketIssue: async () => null });
    const r = await runRemote(req({ verb: "log", duration: "1h", project: "Rollout" }), s, now);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/requires notes/) });
  });

  it("Keito refusing the entry is a failure with Keito's reason", async () => {
    const { s } = fakeStore({ submit: async () => false, lastError: "Project is archived" } as Partial<RemoteStore>);
    const r = await runRemote(req({ verb: "log", duration: "1h", project: "Rollout" }), s, now);
    expect(r).toEqual({ id: ID, ok: false, message: "Project is archived" });
  });
});

describe("runRemote: status and stop", () => {
  const running: TimeEntry = {
    id: "e1", spent_date: "2026-11-26", is_running: true, project: { id: "sd", name: "Service Desk" },
    task: { id: "t-acme", name: "Acme" }, external_reference: { id: "CSD-7" },
  };
  it("status: the running timer and today's entries in minutes", async () => {
    const done: TimeEntry = { id: "e0", hours: 0.5, project: { id: "ro", name: "Rollout" }, task: { id: "t-dev", name: "Development" } };
    const { s } = fakeStore({ running, elapsed: 1500, today: [done, running], todaySeconds: 3300 });
    const r = await runRemote(req({ verb: "status" }), s, now);
    expect(r).toMatchObject({
      ok: true,
      running: { ticket: "CSD-7", project: "Service Desk", task: "Acme", minutes: 25, running: true },
      today: { minutes: 55, entries: [{ project: "Rollout", minutes: 30, running: false }, { ticket: "CSD-7", running: true }] },
    });
  });
  it("stop: only a real stop is ok", async () => {
    const a = fakeStore({ running, elapsed: 600 });
    expect(await runRemote(req({ verb: "stop" }), a.s, now)).toMatchObject({ ok: true, message: expect.stringMatching(/Stopped Service Desk at 10 min/) });
    const b = fakeStore();
    expect(await runRemote(req({ verb: "stop" }), b.s, now)).toMatchObject({ ok: false, message: "No timer running" });
    expect(b.stops()).toBe(0);
    const c = fakeStore({ running, stopRunning: async () => false, lastError: "Keito is down" } as Partial<RemoteStore>);
    expect(await runRemote(req({ verb: "stop" }), c.s, now)).toMatchObject({ ok: false, message: "Keito is down" });
  });
  it("status and stop name the entry id, so a wrong duration can be fixed with edit", async () => {
    const done: TimeEntry = { id: "e0", hours: 0.5, project: { id: "ro", name: "Rollout" } };
    const a = fakeStore({ running, elapsed: 1500, today: [done, running] });
    expect(await runRemote(req({ verb: "status" }), a.s, now)).toMatchObject({
      running: { id: "e1" }, today: { entries: [{ id: "e0" }, { id: "e1" }] },
    });
    const b = fakeStore({ running, elapsed: 600 });
    expect(await runRemote(req({ verb: "stop" }), b.s, now)).toMatchObject({ ok: true, entry: "e1" });
  });
  it("not connected: says so instead of acting", async () => {
    const { s } = fakeStore({ user: null });
    expect(await runRemote(req({ verb: "status" }), s, now)).toMatchObject({ ok: false, message: expect.stringMatching(/isn't connected/) });
  });
});

describe("runRemote: edit changes the duration of one entry, by the form's rules", () => {
  // The case that started it: a timer ran on overnight and stop booked all 17 hours.
  const overnight: TimeEntry = {
    id: "e17", spent_date: "2026-11-25", hours: 17, notes: "Rollout prep",
    project: { id: "ro", name: "Rollout" }, task: { id: "t-dev", name: "Development" },
  };
  function editStore(over: Partial<RemoteStore> = {}) {
    const calls: { entry: TimeEntry; hours: number }[] = [];
    const f = fakeStore({
      recent: [overnight],
      weekEntries: [],
      setDuration: async (entry: TimeEntry, hours: number) => {
        calls.push({ entry, hours });
        return true;
      },
      ...over,
    } as Partial<RemoteStore>);
    return { ...f, calls };
  }

  it("17 h → 8 h: only the duration, with before and after", async () => {
    const { s, calls } = editStore();
    const r = await runRemote(req({ verb: "edit", entry: "e17", duration: "8h" }), s, now);
    expect(calls).toEqual([{ entry: overnight, hours: 8 }]);
    expect(r).toMatchObject({
      ok: true,
      entry: "e17",
      date: "2026-11-25",
      project: "Rollout",
      before: { minutes: 1020, duration: "17:00" },
      after: { minutes: 480, duration: "8:00" },
    });
    expect(r.message).toBe("Changed Rollout / Development (2026-11-25) from 17:00 to 8:00. Undo in the notch.");
  });

  it("finds the entry in today, the week and the recent entries", async () => {
    for (const where of ["today", "weekEntries", "recent"] as const) {
      const { s, calls } = editStore({ recent: [], [where]: [overnight] } as Partial<RemoteStore>);
      expect((await runRemote(req({ verb: "edit", entry: "e17", duration: "1h" }), s, now)).ok).toBe(true);
      expect(calls).toHaveLength(1);
    }
  });

  it("like the form: more than 0 and less than 24 hours, to the hundredth of an hour", async () => {
    const { s, calls } = editStore();
    expect((await runRemote(req({ verb: "edit", entry: "e17", duration: "20m" }), s, now)).ok).toBe(true);
    expect(calls[0].hours).toBe(0.33);
    for (const bad of ["24h", "0m", "90", "abc"]) {
      const r = await runRemote(req({ verb: "edit", entry: "e17", duration: bad }), s, now);
      expect(r.ok, bad).toBe(false);
    }
    expect(calls).toHaveLength(1);
  });

  it("like the form: a running timer's time can't be changed", async () => {
    const live: TimeEntry = { ...overnight, is_running: true };
    const { s, calls } = editStore({ recent: [live], running: live });
    const r = await runRemote(req({ verb: "edit", entry: "e17", duration: "8h" }), s, now);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/Stop the timer/) });
    expect(calls).toHaveLength(0);
  });

  it("like the form: approved or invoiced entries can't be changed", async () => {
    const { s, calls } = editStore({ recent: [{ ...overnight, is_locked: true }] });
    const r = await runRemote(req({ verb: "edit", entry: "e17", duration: "8h" }), s, now);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/approved or invoiced/i) });
    expect(calls).toHaveLength(0);
  });

  it("like the form: required notes missing → refused (add them in the app)", async () => {
    const { s, calls } = editStore({ requireNotes: true, recent: [{ ...overnight, notes: null }] });
    const r = await runRemote(req({ verb: "edit", entry: "e17", duration: "8h" }), s, now);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/requires notes/) });
    expect(calls).toHaveLength(0);
  });

  it("only the duration: any other field is refused, nothing changes", async () => {
    const { s, calls } = editStore();
    for (const extra of [{ notes: "x" }, { project: "Rollout" }, { task: "Development" }, { date: "today" }, { ticket: "CSD-1" }]) {
      const r = await runRemote(req({ verb: "edit", entry: "e17", duration: "8h", ...extra }), s, now);
      expect(r, JSON.stringify(extra)).toMatchObject({ ok: false, message: expect.stringMatching(/only the duration/) });
    }
    expect(calls).toHaveLength(0);
  });

  it("an id it can't find, or none, or no duration → refused", async () => {
    const { s, calls } = editStore();
    expect(await runRemote(req({ verb: "edit", entry: "nope", duration: "8h" }), s, now))
      .toMatchObject({ ok: false, message: expect.stringMatching(/No entry nope/) });
    expect((await runRemote(req({ verb: "edit", duration: "8h" }), s, now)).ok).toBe(false);
    expect((await runRemote(req({ verb: "edit", entry: "e17" }), s, now)).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("Keito refusing the change is a failure with Keito's reason", async () => {
    const { s } = editStore({ setDuration: async () => false, lastError: "Entry is locked" } as Partial<RemoteStore>);
    expect(await runRemote(req({ verb: "edit", entry: "e17", duration: "8h" }), s, now))
      .toEqual({ id: ID, ok: false, message: "Entry is locked" });
  });
});
