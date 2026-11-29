import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, listWaiting, queueItem } from "../outbox";
import { applySection, withLocalEdits } from "../discharge-local";
import type { DischargeDraft } from "../discharge-entities";

/**
 * A discharge summary worked on with no signal (docs/offline-discharge.md): each section waits
 * on the phone as one row, is sent in the order it was saved, and is laid back over a page the
 * phone redraws from its saved copy. Synthetic text only.
 */

beforeEach(() => {
  vi.stubGlobal("window", { dispatchEvent: () => true });
  indexedDB = new IDBFactory();
});
afterEach(() => vi.unstubAllGlobals());

const section = (name: string, text: string) => ({
  kind: "action" as const,
  url: "",
  action: "dischargeSection",
  label: "Discharge summary",
  args: ["p1", name, { text }, "mine"],
  key: `discharge:p1:mine:${name}`,
});

describe("the queue", () => {
  it("keeps only the newest copy of a section typed over and over with no signal", async () => {
    await queueItem(section("clinicalCourse", "first"));
    await queueItem(section("clinicalCourse", "second"));
    await queueItem(section("indication", "why"));
    await queueItem(section("clinicalCourse", "third"));
    const waiting = await listWaiting();
    expect(waiting.map((w) => (w.args?.[2] as { text: string }).text)).toEqual(["why", "third"]);
  });

  it("sends an approval after the section it approves, and a later edit after that", async () => {
    await queueItem(section("clinicalCourse", "read and approved"));
    await queueItem({ kind: "action", url: "", action: "dischargeApprove", label: "Discharge approval", args: ["p1", "clinicalCourse", "mine"] });
    await queueItem(section("indication", "why"));
    const sent: string[] = [];
    const result = await flush({
      actions: {
        dischargeSection: (async (_p: string, name: string) => void sent.push(`save ${name}`)) as never,
        dischargeApprove: (async (_p: string, name: string) => void sent.push(`approve ${name}`)) as never,
      },
    });
    expect(sent).toEqual(["save clinicalCourse", "approve clinicalCourse", "save indication"]);
    expect(result.sent).toBe(3);
    expect(await listWaiting()).toEqual([]);
  });

  it("keeps a section the server refused, rather than losing it", async () => {
    await queueItem(section("clinicalCourse", "typed offline"));
    await flush({ actions: { dischargeSection: (async () => ({ ok: false, error: "finalised" })) as never } });
    expect(await listWaiting()).toHaveLength(1);
  });
});

describe("a page redrawn from the phone's saved copy", () => {
  const draft = {
    clinicalCourse: { text: "as the server had it", source: "compiled", uncertainPoints: [] },
    indicationForAdmission: { text: "server indication", source: "compiled" },
  } as unknown as DischargeDraft;
  const rendered = 1_000;

  it("shows a section saved on the phone after the page was built", () => {
    const next = withLocalEdits(draft, rendered, { clinicalCourse: { at: 2_000, value: { text: "typed since" } } }, []);
    expect(next.clinicalCourse.text).toBe("typed since");
    expect(next.indicationForAdmission.text).toBe("server indication");
  });

  it("leaves a fresh page alone: the server already has an older save", () => {
    const next = withLocalEdits(draft, rendered, { clinicalCourse: { at: 500, value: { text: "old save" } } }, []);
    expect(next.clinicalCourse.text).toBe("as the server had it");
  });

  it("shows a section still waiting to be sent, even on a fresh page", () => {
    const saved = { clinicalCourse: { at: 500, value: { text: "approved offline", approvedAt: "t" } } };
    const next = withLocalEdits(draft, rendered, saved, [{ section: "clinicalCourse", value: { text: "approved offline" } }]);
    expect(next.clinicalCourse).toEqual({ text: "approved offline", approvedAt: "t" });
  });

  it("stores the indication under its draft name", () => {
    expect(applySection(draft, "indication", { text: "x" }).indicationForAdmission).toEqual({ text: "x" });
  });
});
