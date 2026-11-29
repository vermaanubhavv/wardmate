/**
 * Which of a patient's summaries a screen or a save means — one summary per doctor
 * (docs/offline-discharge.md). Synthetic ids only.
 */
import { describe, expect, it } from "vitest";
import { MINE, pickSummary } from "@/lib/discharge-data";

// Newest-worked-on first, as the queries order them.
const rows = [
  { id: "s-b", created_by: "doctor-b" },
  { id: "s-a", created_by: "doctor-a" },
  { id: "s-old", created_by: null },
];

describe("pickSummary", () => {
  it("opens a doctor's own summary by default", () => {
    expect(pickSummary(rows, "doctor-a", undefined)?.id).toBe("s-a");
  });
  it("opens the latest one for a doctor who has none, as when there was only one", () => {
    expect(pickSummary(rows, "doctor-c", undefined)?.id).toBe("s-b");
  });
  it("opens the named summary, whoever started it", () => {
    expect(pickSummary(rows, "doctor-a", "s-b")?.id).toBe("s-b");
  });
  it("never lands 'my own' on someone else's summary", () => {
    expect(pickSummary(rows, "doctor-c", MINE)).toBeNull();
    expect(pickSummary(rows, "doctor-b", MINE)?.id).toBe("s-b");
  });
  it("does not treat a row with no recorded author as anyone's own", () => {
    expect(pickSummary([rows[2]], null, MINE)).toBeNull();
  });
  it("is nothing when the named summary is gone", () => {
    expect(pickSummary(rows, "doctor-a", "s-deleted")).toBeNull();
  });
});
