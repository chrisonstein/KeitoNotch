// AppStore.setDuration (keito.ps1 edit): Keito gets the hours and nothing else; Undo puts the old hours back.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  // Node has no localStorage; prefs.ts reads and writes it.
  const mem = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
  };
  return { request: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({})), emitTo: vi.fn(async (..._args: unknown[]) => undefined) };
});

vi.mock("./native", () => ({ http: vi.fn(), native: {}, openExternal: vi.fn(), secrets: { get: vi.fn(), set: vi.fn() } }));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: h.emitTo, listen: vi.fn(async () => () => undefined) }));
vi.mock("./keito", async (importOriginal) => {
  const real = await importOriginal<typeof import("./keito")>();
  class KeitoClient extends real.KeitoClient {}
  // Every Keito call ends in request(): record what would go over the wire.
  (KeitoClient.prototype as unknown as { request: unknown }).request = h.request;
  return { ...real, KeitoClient };
});

import { AppStore, type ToastMessage } from "./store";
import type { TimeEntry } from "./models";

const entry: TimeEntry = {
  id: "e17", spent_date: "2026-11-25", hours: 17, notes: "Rollout prep", billable: true,
  project: { id: "ro", name: "Rollout" }, task: { id: "t-dev", name: "Development" },
};

beforeEach(() => {
  h.request.mockClear();
  h.emitTo.mockClear();
});

describe("setDuration", () => {
  it("PATCHes only the hours, toasts before → after, and Undo restores the old hours", async () => {
    const s = new AppStore();
    expect(await s.setDuration(entry, 8)).toBe(true);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenLastCalledWith("PATCH", "time_entries/e17", {}, { hours: 8 });

    const calls = h.emitTo.mock.calls;
    const toast = calls[calls.length - 1][2] as ToastMessage;
    expect(toast).toMatchObject({ message: "Changed Rollout from 17:00 to 8:00", undo: true });

    await (s as unknown as { runUndo(id: number): Promise<void> }).runUndo(toast.id);
    expect(h.request).toHaveBeenLastCalledWith("PATCH", "time_entries/e17", {}, { hours: 17 });
  });

  it("Keito refusing: false, Keito's reason, no toast", async () => {
    const s = new AppStore();
    h.request.mockRejectedValueOnce(new Error("Entry is locked"));
    expect(await s.setDuration(entry, 8)).toBe(false);
    expect(s.lastError).toMatch(/locked/);
    expect(h.emitTo).not.toHaveBeenCalled();
  });
});
