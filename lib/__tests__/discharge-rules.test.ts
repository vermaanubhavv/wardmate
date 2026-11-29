/**
 * The rule-built drafts of the three sections the model otherwise writes. Synthetic record
 * only. Pins the promise of the file: every word is on the record or is a fixed joining phrase.
 */
import { describe, expect, it } from "vitest";
import { compileDischargeDraft } from "@/lib/discharge-compile";
import { ruleClinicalCourse, ruleIndication, ruleRelevantInvestigations } from "@/lib/discharge-rules";
import { generalSurgeryPack } from "@/lib/specialty/general-surgery";
import type { DischargeContext } from "@/lib/discharge-data";

const obs = (o: Record<string, unknown>) => ({
  id: String(o.id),
  kind: o.kind,
  label: o.label,
  value_text: o.value_text ?? null,
  value_num: null,
  unit: o.unit ?? null,
  source_quote: o.value_text ?? o.label,
  needs_confirmation: o.needs_confirmation ?? false,
  confirmed_at: null,
  conflict_note: null,
  done_at: null,
  urgency: null,
  graded_at: null,
  recorded_at: (o.recorded_at as string) ?? "2026-08-28T04:00:00.000Z",
  ref_low: o.ref_low ?? null,
  ref_high: o.ref_high ?? null,
  ref_text: null,
});

const admission = [
  obs({ id: "c1", kind: "note", label: "chief complaints", value_text: "pain right upper abdomen for 3 days.", recorded_at: "2026-08-26T05:00:00.000Z" }),
];

// Newest first, as the context holds them.
const progress = [
  obs({ id: "l3", kind: "lab", label: "USG abdomen", value_text: "multiple calculi in the gall bladder", recorded_at: "2026-08-26T08:00:00.000Z" }),
  obs({ id: "e2", kind: "exam", label: "wound", value_text: "healthy, dry", recorded_at: "2026-08-30T04:00:00.000Z" }),
  obs({ id: "l2", kind: "lab", label: "TLC", value_text: "8900", recorded_at: "2026-08-30T04:00:00.000Z", ref_low: 4000, ref_high: 11000 }),
  obs({ id: "n1", kind: "note", label: "post-op", value_text: "tolerating liquids", recorded_at: "2026-08-29T04:00:00.000Z", needs_confirmation: true }),
  obs({ id: "v1", kind: "vital", label: "pulse", value_text: "88", recorded_at: "2026-08-29T04:00:00.000Z" }),
  obs({ id: "p1", kind: "plan", label: "plan", value_text: "remove drain tomorrow", recorded_at: "2026-08-29T04:00:00.000Z" }),
  obs({ id: "d1", kind: "diagnosis", label: "diagnosis", value_text: "Acute calculous cholecystitis", recorded_at: "2026-08-26T05:00:00.000Z" }),
  obs({ id: "l4", kind: "lab", label: "Sodium", value_text: "138", recorded_at: "2026-08-26T06:00:00.000Z", ref_low: 135, ref_high: 145 }),
  obs({ id: "l1", kind: "lab", label: "TLC", value_text: "16400", recorded_at: "2026-08-26T06:00:00.000Z", ref_low: 4000, ref_high: 11000 }),
];

const context = {
  pack: generalSurgeryPack,
  patient: {
    id: "pt1", ward_id: "w1", display_name: "Test Patient", age_years: 45, sex: "F", bed: "SW-3",
    mrd_no: null, uhid_ip_no: null, primary_diagnosis: null, admitted_on: "2026-08-26",
    surgery_date: "2026-08-28", post_op_day: 2, admission_day: 5, management: null,
    template_family: "lap_chole", template_variant: null, procedure_text: "Laparoscopic cholecystectomy",
  },
  wardId: "w1", wardName: "Unit 1", wardConsultant: null, letterhead: null, logoUrl: null,
  isEsicFaridabad: false,
  doctor: { display_name: "Dr Test", designation: "SR", department: "General Surgery" },
  observations: [...progress, ...admission],
  admissionObservations: admission,
  patientState: { matched: [], missing: [], extra: [], latest: progress, openTasks: [], doneTasks: [], pending: [], pac: [] },
  procedure: "Laparoscopic cholecystectomy",
  medications: [],
  formularyMappings: new Map(),
  formularySize: 0,
  row: null,
  aiDraftStale: false,
} as unknown as DischargeContext;

const draft = compileDischargeDraft(context);
const recorded = context.observations.map((o) => (o.value_text ?? "").replace(/\.$/, ""));

describe("ruleIndication", () => {
  it("joins the recorded complaint to the operation on the record", () => {
    expect(ruleIndication(context, draft)).toBe(
      "Patient was admitted with pain right upper abdomen for 3 days for Laparoscopic cholecystectomy."
    );
  });
  it("stays empty when no complaint was taken", () => {
    expect(ruleIndication({ ...context, admissionObservations: [] }, draft)).toBe("");
  });
});

describe("ruleClinicalCourse", () => {
  const course = ruleClinicalCourse(context, draft);
  const lines = course.text.split("\n");

  it("opens on the admission and the diagnosis", () => {
    expect(lines[0]).toBe("Admitted on 26 Aug with pain right upper abdomen for 3 days.");
    expect(lines[1]).toBe("Diagnosis: Acute calculous cholecystitis.");
  });
  it("names the operation with its date", () => {
    expect(course.text).toContain("Laparoscopic cholecystectomy on 28 Aug");
  });
  it("gives each day what was recorded that day, counted from the operation", () => {
    expect(course.text).toContain("POD 1 (29 Aug): Post-op: tolerating liquids.");
    expect(course.text).toContain("POD 2 (30 Aug): Wound: healthy, dry.");
  });
  it("leaves vitals, jobs and results to their own sections", () => {
    expect(course.text).not.toContain("88");
    expect(course.text).not.toContain("remove drain");
    expect(course.text).not.toContain("16400");
  });
  it("lists a value nobody has confirmed", () => {
    expect(course.uncertainPoints).toEqual(["Not yet confirmed: Post-op tolerating liquids (29 Aug)."]);
  });
  it("is the same text every time", () => {
    expect(ruleClinicalCourse(context, draft)).toEqual(course);
  });
});

describe("ruleRelevantInvestigations", () => {
  const items = ruleRelevantInvestigations(context);
  const tlc = items.find((i) => i.text.startsWith("TLC"));
  const sodium = items.find((i) => /^(Na|Sodium)/.test(i.text));
  const usg = items.find((i) => i.group === "Imaging");

  it("gives a test's first and latest result on one line", () => {
    expect(tlc?.text).toBe("TLC 16,400 on 26 Aug, 8900 on 30 Aug.");
    expect(tlc?.sourceObservationIds).toEqual(["l1", "l2"]);
  });
  it("says which result was out of range, against the printed range, and that it came back", () => {
    expect(tlc?.interpretation).toBe(
      "High on 26 Aug (range printed on the report 4000–11000); Within range on 30 Aug."
    );
    expect(tlc?.accepted).toBe(true);
  });
  it("lists a result inside its range without ticking it to print", () => {
    expect(sodium?.accepted).toBe(false);
    expect(sodium?.interpretation).toBeNull();
  });
  it("carries an imaging report as written", () => {
    expect(usg?.text).toBe("USG abdomen (26 Aug): multiple calculi in the gall bladder.");
    expect(usg?.accepted).toBe(true);
  });
  it("uses no clinical words that are not on the record", () => {
    const fixed = /Low|High|Within range|Recorded as abnormal|range printed on the report|typical adult range|this unit's usual range|on \d+ \w{3}|\(\d+ \w{3}\)|\d[\d,.–]*/g;
    for (const i of items) {
      let rest = `${i.text} ${i.interpretation ?? ""}`.replace(fixed, " ");
      for (const r of recorded) if (r) rest = rest.replace(r, " ");
      rest = rest.replace(/\b(TLC|Na|Sodium|USG abdomen)\b/g, " ").replace(/[\s.,;:()]+/g, "");
      expect(rest, `${i.text} | ${i.interpretation}`).toBe("");
    }
  });
});
