import type { DischargeContext } from "@/lib/discharge-data";
import type { DischargeDraft } from "@/lib/discharge-entities";
import { NO_PROCEDURE_NAME, buildConditionProse } from "@/lib/discharge-entities";
import type { Observation } from "@/lib/patient-state";
import { istDayKey } from "@/lib/patient-state";
import { OPERATIVE_LABEL, PATHOLOGY_LABEL, POST_OP_LABEL } from "@/lib/discharge-compile";
import { RADIOLOGY_LABEL } from "@/lib/radiology-flags";
import { canonicalLabName, classifyLab, isMinorLab, labPanel, type LabReading } from "@/lib/lab-ranges";
import { caseHistorySectionOf } from "@/lib/case-history";
import { displayLabel, displayValue } from "@/lib/display-value";

/**
 * The three discharge sections the model drafts (lib/discharge-ai.ts), drafted by fixed rules
 * instead — so a summary can be opened and finished with no signal and no model.
 *
 * Every word these produce is one of two things: a line that is on the record, copied as it was
 * recorded, or one of the fixed joining phrases written in this file ("Admitted on", "Findings:",
 * "Low on"). Nothing is summarised, reworded or inferred, so the result reads plainer than the
 * model's paragraph and cannot say anything the record does not.
 *
 * The one judgement made here is whether a blood result is outside a range, and that is
 * lib/lab-ranges.ts's, which always prints the range it judged against.
 *
 * Pure: same context and draft in, same text out.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-08-29" (or an instant) as "29 Aug". */
function shortDay(isoOrDay: string): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(isoOrDay) ? isoOrDay : istDayKey(isoOrDay);
  const [, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}

const daysBetween = (fromDay: string, toDay: string) =>
  Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000);

/** One sentence: trimmed, with exactly one full stop. */
const sentence = (s: string) => s.trim().replace(/[.\s]+$/, "") + ".";

const said = (o: Observation) => (o.value_text ?? "").trim();

/** What the patient came in with, in the clerking's own words. Empty when none was taken. */
function complaints(context: DischargeContext): string {
  return [...context.admissionObservations]
    .reverse()
    .filter((o) => caseHistorySectionOf(o.label) === "chief" && said(o))
    .map((o) => said(o).replace(/[.\s]+$/, ""))
    .join("; ");
}

// --- Indication for Admission -----------------------------------------------------------

/**
 * "Patient was admitted with <the recorded complaints> for <the operation named on the record>."
 * With no complaint recorded there is nothing to build from, and the section stays empty.
 */
export function ruleIndication(context: DischargeContext, draft: DischargeDraft): string {
  const c = complaints(context);
  if (!c) return "";
  const operation = draft.procedures.find((p) => p.name.trim() && p.name !== NO_PROCEDURE_NAME)?.name.trim();
  return sentence(`Patient was admitted with ${c}${operation ? ` for ${operation}` : ""}`);
}

// --- Clinical Course --------------------------------------------------------------------

/** What happened to the patient. Vitals, intake and output, drugs, results and jobs each have
 *  their own section, or are orders rather than events. */
const COURSE_KINDS = new Set(["exam", "note", "drain"]);

export type RuleClinicalCourse = { text: string; uncertainPoints: string[] };

/**
 * A dated outline, one paragraph per step: admission, diagnosis, each operation, each day that
 * has something recorded, condition at discharge. A step with nothing recorded is left out, and
 * with no operation and no progress note at all the section stays empty — the check for an
 * empty Clinical Course still stands (lib/discharge-checks.ts).
 */
export function ruleClinicalCourse(context: DischargeContext, draft: DischargeDraft): RuleClinicalCourse {
  const { patient } = context;
  const out: string[] = [];
  const uncertainPoints: string[] = [];

  const c = complaints(context);
  out.push(sentence(`Admitted on ${shortDay(patient.admitted_on)}${c ? ` with ${c}` : ""}`));

  const primary = draft.diagnoses.find((d) => d.category === "primary" && d.text.trim());
  if (primary) out.push(sentence(`Diagnosis: ${primary.text}`));

  for (const p of draft.procedures) {
    if (!p.name.trim()) continue;
    if (p.name === NO_PROCEDURE_NAME) {
      out.push("No procedure was done during this admission.");
      continue;
    }
    const parts = [
      `${p.name.trim()}${p.date ? ` on ${shortDay(p.date)}` : ""}${p.anaesthesia?.trim() ? ` under ${p.anaesthesia.trim()}` : ""}`,
      p.findings?.trim() && `Findings: ${p.findings.trim()}`,
      p.drains?.trim() && `Drain: ${p.drains.trim()}`,
      p.complications?.trim() && `Complications: ${p.complications.trim()}`,
    ];
    out.push(parts.filter((x): x is string => Boolean(x)).map(sentence).join(" "));
  }

  // The progress notes, oldest first, a line per day. The operation note is already above.
  const historyIds = new Set(context.admissionObservations.map((o) => o.id));
  const byDay = new Map<string, Observation[]>();
  for (const o of [...context.observations].reverse()) {
    if (historyIds.has(o.id) || !COURSE_KINDS.has(o.kind) || !said(o)) continue;
    if (OPERATIVE_LABEL.test(o.label) && !POST_OP_LABEL.test(o.label)) continue;
    const day = istDayKey(o.recorded_at);
    byDay.set(day, [...(byDay.get(day) ?? []), o]);
  }
  for (const [day, obs] of byDay) {
    const pod = patient.surgery_date ? daysBetween(patient.surgery_date, day) : -1;
    const name = pod >= 0 ? `POD ${pod}` : `Day ${daysBetween(patient.admitted_on, day) + 1}`;
    const lines = obs.map((o) => `${displayLabel(o.label)}: ${said(o).replace(/[.\s]+$/, "")}`);
    out.push(sentence(`${name} (${shortDay(day)}): ${lines.join("; ")}`));
    for (const o of obs) {
      if (o.needs_confirmation && !o.confirmed_at)
        uncertainPoints.push(`Not yet confirmed: ${displayLabel(o.label)} ${said(o)} (${shortDay(day)}).`);
      if (o.conflict_note?.trim()) uncertainPoints.push(o.conflict_note.trim());
    }
  }

  // Nothing happened on the record: an admission date alone is not a course, and an empty
  // section is what the checks and the printed blank are for.
  if (byDay.size === 0 && !draft.procedures.some((p) => p.name.trim())) return { text: "", uncertainPoints: [] };

  const condition = buildConditionProse(draft.conditionAtDischarge.vars);
  if (condition) out.push(`At discharge: ${condition}`);

  return { text: out.join("\n"), uncertainPoints };
}

// --- Relevant Investigations ------------------------------------------------------------

export type RuleInvestigation = {
  group: string;
  text: string;
  interpretation: string | null;
  /** Ticked to print. A result inside its range starts unticked: listed, not printed. */
  accepted: boolean;
  sourceObservationIds: string[];
};

const PANEL_NAME: Record<string, string> = {
  cbc: "CBC",
  kft: "KFT",
  lft: "LFT",
  coag: "Coagulation",
  abg: "ABG",
  pancreatic: "Pancreatic enzymes",
  inflammatory: "Inflammatory markers",
};

const RANGE_FROM: Record<string, string> = {
  report: "range printed on the report",
  ward: "this unit's usual range",
  builtin: "typical adult range",
};

function judged(r: LabReading, day: string): string | null {
  if (!r.flag) return null;
  const word = r.flag === "high" ? "High" : r.flag === "low" ? "Low" : "Recorded as abnormal";
  const against = r.range && r.source ? ` (${RANGE_FROM[r.source]} ${r.range})` : "";
  return `${word} on ${shortDay(day)}${against}`;
}

/**
 * One line per test, oldest result and newest: "Hb 8.2 on 27 Aug, 10.4 on 30 Aug". Imaging is
 * one line per report, as written. Histopathology is left to its own section.
 *
 * What prints by default: any test with a result outside its range, any result that could not
 * be judged (no range, or not a number), and every imaging report. Missing a deranged result is
 * the dangerous mistake, so anything not known to be normal is kept.
 */
export function ruleRelevantInvestigations(context: DischargeContext): RuleInvestigation[] {
  const results = [...context.observations]
    .reverse()
    .filter((o) => o.kind === "lab" && said(o) && !PATHOLOGY_LABEL.test(o.label));

  const imaging: RuleInvestigation[] = [];
  const byTest = new Map<string, Observation[]>();
  for (const o of results) {
    if (RADIOLOGY_LABEL.test(o.label)) {
      imaging.push({
        group: "Imaging",
        text: sentence(`${displayLabel(o.label)} (${shortDay(o.recorded_at)}): ${said(o)}`),
        interpretation: null,
        accepted: true,
        sourceObservationIds: [o.id],
      });
      continue;
    }
    const key = canonicalLabName(o.label);
    byTest.set(key, [...(byTest.get(key) ?? []), o]);
  }

  const bloods: RuleInvestigation[] = [];
  for (const obs of byTest.values()) {
    const read = (o: Observation) => {
      const supplied =
        o.ref_low != null || o.ref_high != null
          ? { low: o.ref_low ?? null, high: o.ref_high ?? null, text: o.ref_text ?? null, source: "report" as const }
          : null;
      return classifyLab(o.label, said(o), context.patient.sex, supplied);
    };
    const shown = (o: Observation) => {
      const v = displayValue(said(o));
      const unit = o.unit?.trim();
      return `${unit && !v.includes(unit) ? `${v} ${unit}` : v} on ${shortDay(o.recorded_at)}`;
    };

    const first = obs[0];
    const last = obs[obs.length - 1];
    const name = read(first)?.label ?? displayLabel(first.label);
    const text = `${name} ${shown(first)}${last !== first ? `, ${shown(last)}` : ""}`;

    const readings = obs.map((o) => ({ o, r: read(o) }));
    const flagged = readings.filter((x) => x.r?.flag);
    // No reading at all, or a value with no range to judge it against: not known to be normal.
    const unjudged = readings.some((x) => !x.r || (!x.r.flag && !x.r.range));
    const notes = [...new Set(flagged.map((x) => judged(x.r as LabReading, istDayKey(x.o.recorded_at))))];
    const lastRead = readings[readings.length - 1].r;
    if (flagged.length > 0 && lastRead && !lastRead.flag && lastRead.range)
      notes.push(`Within range on ${shortDay(last.recorded_at)}`);

    bloods.push({
      group: PANEL_NAME[labPanel(first.label) ?? ""] ?? "Investigation",
      text: sentence(text),
      interpretation: notes.length ? sentence(notes.join("; ")) : null,
      accepted: unjudged || (flagged.length > 0 && !isMinorLab(first.label)),
      sourceObservationIds: obs.map((o) => o.id),
    });
  }

  return [...bloods, ...imaging];
}
