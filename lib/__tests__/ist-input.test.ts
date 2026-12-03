import { describe, expect, it } from "vitest";
import { enteredLine, fromIstInput, seenLabel, toIstInput } from "@/lib/format-date";

describe("IST datetime-local conversion", () => {
  it("shows a UTC instant as Indian wall-clock time, crossing midnight", () => {
    expect(toIstInput("2026-11-24T20:00:00.000Z")).toBe("2026-11-25T01:30");
  });
  it("reads the input back as IST and round-trips", () => {
    expect(fromIstInput("2026-11-25T01:30")).toBe("2026-11-24T20:00:00.000Z");
    expect(toIstInput(fromIstInput("2026-03-01T09:05"))).toBe("2026-03-01T09:05");
  });
  it("treats empty or junk as no moment", () => {
    expect(toIstInput(null)).toBe("");
    expect(fromIstInput("")).toBeNull();
    expect(fromIstInput("2026-13-45T99:99")).toBeNull();
  });
});

describe("seenLabel", () => {
  const now = Date.parse("2026-12-03T04:00:00Z"); // 9:30 am IST, 3 Dec
  it("names today and yesterday by IST day, then the date", () => {
    expect(seenLabel("2026-12-03T04:00:00Z", now)).toMatch(/^Today at 9:30\sam$/i);
    expect(seenLabel("2026-12-02T14:30:00Z", now)).toMatch(/^Yesterday at 8:00\spm$/i);
    expect(seenLabel("2026-12-01T18:10:00Z", now)).toMatch(/^1 Dec at 11:40\spm$/i);
  });
  it("counts days in IST, not UTC: 2 Dec 7 pm UTC is already 3 Dec in India", () => {
    expect(seenLabel("2026-12-02T19:00:00Z", now)).toMatch(/^Today at 12:30\sam$/i);
  });
});

describe("enteredLine", () => {
  it("reads as a sentence, in IST, with Dr. added once", () => {
    expect(enteredLine("2026-12-03T05:45:00Z", "A. Sharma")).toMatch(/^Entered on 3 Dec at 11:15\sam by Dr\. A\. Sharma$/i);
    expect(enteredLine("2026-12-03T05:45:00Z", "Dr. A. Sharma")).toMatch(/by Dr\. A\. Sharma$/);
    expect(enteredLine("2026-12-03T05:45:00Z", "dr sharma")).toMatch(/by dr sharma$/);
    expect(enteredLine("2026-12-03T05:45:00Z", null)).toMatch(/^Entered on 3 Dec at 11:15\sam$/i);
  });
});
