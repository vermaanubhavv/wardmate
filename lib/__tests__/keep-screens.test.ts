import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepScreens, KEEP_HEADER } from "../keep-screens";

/** Keeping the ward on the phone: what is fetched, what is skipped, and when it stops. */

const now = Date.parse("2026-11-29T10:00:00Z");
const fetchMock = vi.fn();
let saved: Record<string, number>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  saved = {};
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("caches", {
    match: async (url: string) =>
      url in saved ? { headers: new Headers({ date: new Date(saved[url]).toUTCString() }) } : undefined,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ok = { ok: true, redirected: false };
const MIN = 60_000;

describe("keepScreens", () => {
  it("fetches what the phone lacks or holds an old copy of, and skips a recent one", async () => {
    saved = { "/patients/a": now - 5 * MIN, "/patients/b": now - 45 * MIN };
    fetchMock.mockResolvedValue(ok);
    const r = await keepScreens(["/patients/a", "/patients/b", "/patients/c"], { maxAgeMs: 30 * MIN });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["/patients/b", "/patients/c"]);
    expect(r).toEqual({ kept: 3, total: 3, oldest: now - 5 * MIN });
  });

  it("marks each fetch so it is saved without counting as a view", async () => {
    fetchMock.mockResolvedValue(ok);
    await keepScreens(["/patients/a"], { maxAgeMs: 30 * MIN });
    expect(fetchMock.mock.calls[0][1].headers[KEEP_HEADER]).toBe("1");
  });

  it("stops at the first fetch that fails: the signal has gone", async () => {
    fetchMock.mockResolvedValueOnce(ok).mockRejectedValueOnce(new TypeError("offline"));
    const r = await keepScreens(["/1", "/2", "/3"], { maxAgeMs: 30 * MIN });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r.kept).toBe(1);
  });

  it("does not count a sign-in redirect or a missing patient as kept, and carries on", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, redirected: true })
      .mockResolvedValueOnce({ ok: false, redirected: false })
      .mockResolvedValueOnce(ok);
    const r = await keepScreens(["/1", "/2", "/3"], { maxAgeMs: 30 * MIN });
    expect(r.kept).toBe(1);
  });

  it("stops when the resident moves on", async () => {
    const stop = new AbortController();
    fetchMock.mockImplementation(async () => {
      stop.abort();
      return ok;
    });
    await keepScreens(["/1", "/2", "/3"], { maxAgeMs: 30 * MIN, signal: stop.signal });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
