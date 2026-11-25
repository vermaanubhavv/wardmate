import { describe, expect, it } from "vitest";
import { fromIstInput, toIstInput } from "@/lib/format-date";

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
