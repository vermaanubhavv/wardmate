import { stripPatientHonorific } from "@/lib/patients";
import { classifyVital, matchVitalLabel, type VitalKey } from "@/lib/vital-ranges";
import { dedupeTasks } from "@/lib/dedupe-tasks";
import { classifyLab, canonicalLabName, type SuppliedRange } from "@/lib/lab-ranges";
import { flagRadiology } from "@/lib/radiology-flags";
import type { WardRanges } from "@/lib/exam-summary";
import { antibioticDay, antibioticKey, isCourse, withDay, type AntibioticDayPosition } from "@/lib/antibiotics";
import type { Observation } from "@/lib/patient-state";
import { istDate } from "@/lib/urgency";
import { DEFAULT_PROGRESS_NOTE_CONFIG, openSpaceHeadings, type ProgressNoteConfig } from "@/lib/progress-note-config";

/** What the app cannot know and must not invent: a label and a blank to write on — the same
 *  convention lib/discharge.ts uses, so a printed page never looks like it is missing a field
 *  by accident. */
const BLANK = "________________";

export type ProgressNotePatient = {
  display_name: string;
  age_years: number | null;
  sex: string | null;
  bed: string;
  uhid_ip_no: string | null;
  mrd_no: string | null;
  admitted_on: string;
};

export type ProgressNote = {
  header: {
    name: string;
    ageSex: string;
    /** Split out from ageSex, for a form whose "Age" and "Sex" are separate boxes. */
    age: string;
    sex: string;
    /** Never recorded anywhere in this app — patients are held by age, not date of birth — so
     *  this is always the blank placeholder. Exists purely for a form (SOAP) whose own printed
     *  box asks for one, the same "the label prints, the value doesn't" rule as everything else
     *  here that was never said. */
    dob: string;
    uhid: string | null;
    doa: string;
    unit: string | null;
    bed: string;
    ipd: string | null;
  };
  /** "Case seen by {department} {unit} team" — the note's own heading, spanning the full page
   *  above the Observation/Investigation split rather than sitting inside either column. */
  caseSeenBy: string;
  /** The signed-in doctor's own name, for a form that asks the practitioner to print it next to
   *  their signature. Blank when their profile has none — never guessed. */
  practitionerName: string | null;
  dateTime: string;
  diagnosis: string | null;
  /** The Observation column — items 1 through 8 of the fixed structure below. Kept exactly as
   *  before: this is what the ESIC sheet and the copy-to-clipboard text print. */
  observation: string[];
  /** The Investigation/Treatment/Management column: Plan first, then Advice. */
  plan: string[];
  /** The same facts as `observation`, split three ways for a SOAP-format sheet instead of the
   *  ESIC sheet's fixed 11-line column — patient-reported complaints, examined/measured
   *  findings, and the round's own judgement. Every heading still prints even when nothing was
   *  said today, the same rule `observation` follows; only the pure spacer blank lines (room to
   *  write more by hand on the ESIC sheet) are dropped, since a SOAP box already is that room. */
  subjective: string[];
  objective: string[];
  assessment: string[];
  /** Headings whose empty line prints with open space below — this ward's, from
   *  lib/progress-note-config.ts openSpaceHeadings(). */
  openSpace: string[];
  /** Today's values still amber — numbers, drugs and doses nobody has confirmed — as
   *  "label: value". Printed as a list under the sheet so the doctor signing it checks those
   *  against the chart before the signature makes them the record. Empty when all confirmed. */
  unconfirmed: string[];
};

const istDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
  });

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

function findLabel(observations: Observation[], aliases: string[]): Observation | undefined {
  return observations.find((o) => aliases.includes(norm(o.label)));
}

const CNS_ALIASES = ["cns", "central nervous system", "neurological examination", "neuro", "sensorium"];
const CONSCIOUS_PATTERN = /conscious|oriented|drowsy|confused|altered sensorium|unresponsive|gcs/i;
/** The charted vitals, matched the one way the whole app matches them — so a value read off a
 *  photographed obs chart, whose column was headed "Blood Pressure (mmHg)", prints here too. */
const VITAL_HEADINGS: Record<VitalKey, string> = {
  bp: "BP",
  pr: "PR",
  temp: "Temp",
  spo2: "SpO₂",
  rr: "RR",
};

function findVital(observations: Observation[], key: VitalKey): Observation | undefined {
  return observations.find((o) => matchVitalLabel(o.label) === key && o.value_text);
}
const FLATUS_ALIASES = ["flatus", "passed flatus", "wind"];
const STOOL_ALIASES = ["stool", "motion", "bowels", "bowel movement", "passed stool"];
const ASSESSMENT_ALIASES = ["assessment"];
const ASSESSMENT_PATTERN =
  /\b(satisfactory|stable|unstable|improving|improved|better|worsening|worsened|worse|deteriorat|same as|unchanged|no change)\b/i;

/**
 * The morning progress sheet, in a fixed 11-line structure — non-negotiable, the resident's own
 * words. EVERY line prints its heading whether or not there is anything recorded against it:
 * a heading with a blank after it is filled by hand; a heading is never omitted because nobody
 * has spoken yet this morning. That is the one rule this file exists to keep — see the blank
 * lines below rather than a shorter list whenever something was not said.
 *
 * The exceptions to "today only": caseSeenBy (who is rounding — now the note's own heading, not
 * a numbered line, see ProgressNote.caseSeenBy), the standing diagnosis/day/operation line, and
 * current medications are standing facts about the admission, not something dictated fresh each
 * round — medications especially, since a photographed drug chart taken once at clerking should
 * keep appearing every day until the resident records a change, not vanish the day after it was
 * photographed.
 */
export function buildProgressNote(
  patient: ProgressNotePatient,
  allObservations: Observation[],
  todaysObservations: Observation[],
  diagnosis: string | null,
  options?: {
    wardName?: string | null;
    /** The signed-in doctor's own department, for line 1. Blank, never guessed, when nobody
     *  has set one on their profile. */
    department?: string | null;
    /** "Pre-op" / "Post Op Day (3)" / "Conservative" / "Workup" — computed by the caller from
     *  the resident's own choice (patient.management) and the operative date, exactly the rule
     *  lib/patients.ts managementLabel() already uses (post-op the moment surgery_date exists,
     *  overriding whatever was chosen before), so this file never re-derives it. */
    status?: string | null;
    /** The recorded operation, via lib/templates.ts procedureFor() — same reasoning. */
    procedure?: string | null;
    /** This ward's own accumulated lab ranges — see lib/lab-ranges.ts. Absent falls back to the
     *  built-in table for anything without a report range of its own. */
    wardRanges?: WardRanges;
    /** Clinical-score line(s) — e.g. "BISAP – 2/5" — computed by lib/scoring from recorded
     *  values only. Empty / omitted when no scoring pathway is active. Printed as its own
     *  item just above Issues; never invented, marked "so far" while inputs are missing. */
    scoreLines?: string[];
    /** The signed-in doctor's own name, for the SOAP sheet's "Practitioner's name" line. Blank,
     *  never guessed, when nobody has set one on their profile. */
    practitionerName?: string | null;
    /** This department's exam lines — see lib/progress-note-config.ts. Absent is the
     *  general-surgery sheet (P/Abdomen, Chest, Flatus / Stool), exactly as before. */
    noteConfig?: ProgressNoteConfig;
    /** Each antibiotic's course start (lib/antibiotic-starts.ts), and where its "Day N" goes on
     *  the drug line — the resident's choice on the print page. Absent: no days. */
    antibioticStarts?: Record<string, string>;
    antibioticDay?: AntibioticDayPosition;
    /** When the round was actually seen, as the resident set it before printing (patch 0121).
     *  Absent: the sheet shows the moment it was printed, as before. */
    seenAt?: string | null;
  }
): ProgressNote {
  const noteConfig = options?.noteConfig ?? DEFAULT_PROGRESS_NOTE_CONFIG;
  const now = new Date();

  // Case seen by (department)(unit) team — the note's own heading, not a line inside it. It
  // names who is rounding, which applies to everything below it rather than to any one column,
  // so it sits above the Observation/Investigation split as a full-width banner rather than
  // being confined to whichever column it happened to be written in. See note.caseSeenBy below.
  const caseSeenBy = `Case seen by ${options?.department || BLANK} ${options?.wardName || BLANK} team`;

  // 1. Diagnosis, marked with Δ, then the phase of care and the operation. "Δ" rather than
  // "Dx" — the resident's own shorthand for it, the same reason PICCLE and P/A are written the
  // way they are elsewhere in this app rather than spelled out. The operation sits right after
  // the phase (Pre-op / Post Op Day) rather than after the diagnosis, because it answers "what
  // operation, at what stage" — one thought, not two separate facts glued together.
  const line2 = `Δ - ${diagnosis || BLANK}    ${options?.status || BLANK}${
    options?.procedure ? ` - ${options.procedure}` : ""
  }`;

  // 3. C/O (complaints) — whatever was said fresh today, verbatim. Excludes labels that have their
  // own line elsewhere on the sheet (comorbidities and assessment belong to the admission
  // clerking note or the assessment line, and CNS/sensorium is On Examination's) — a finding
  // occasionally extracted with kind "note" instead of "exam" must not print twice just
  // because it matches two lines' filters at once.
  const complaintLines = todaysObservations
    .filter(
      (o) =>
        o.kind === "note" &&
        // "not placed": a line dictated with no signal that is waiting in To check, not a complaint.
        !/comorbid|assessment|not placed/i.test(o.label) &&
        !CNS_ALIASES.includes(norm(o.label))
    )
    .map((o) => o.value_text ?? o.label);
  const line3 = `C/O -${complaintLines.length > 0 ? ` ${complaintLines.join("; ")}` : ""}`;

  // 3b. Pure blank space — the diagnosis-driven symptom checklist that used to print here
  // ("Pain / Vomiting / Fever - No episodes") is gone by request; this room stays reserved so
  // the resident still has a line to write on right after Complaints, same position as before.
  const line3b = "";

  // 4. OE (on examination) — consciousness/sensorium. "Conscious Oriented" prints as the DEFAULT
  // starting value when nothing was said today — the one deliberate exception to this file's
  // usual "never invent" rule, and only because the resident explicitly asked for it as an
  // editable starting point on a form they review and correct before signing, not a value
  // written into the patient's record. Whatever was actually said today, if anything,
  // overrides the default rather than sitting alongside it.
  const cns =
    findLabel(todaysObservations, CNS_ALIASES) ??
    todaysObservations.find((o) => CONSCIOUS_PATTERN.test(o.value_text ?? ""));
  const line4 = `OE - ${cns ? (cns.value_text ?? cns.label) : "Conscious Oriented"}`;

  // 5. Vitals — BP and PR, bare, each its own line. No "Vitals -" label and no underscore
  // placeholder when unrecorded: a blank after two short abbreviations already reads as "not
  // yet taken" without a run of dashes to make the point. Still flagged when deranged, the same
  // classifyVital every other vitals display in the app uses.
  const bpObs = findVital(todaysObservations, "bp");
  const prObs = findVital(todaysObservations, "pr");
  const bpText = bpObs ? renderVital(classifyVital(bpObs.label, bpObs.value_text)) : "";
  const prText = prObs ? renderVital(classifyVital(prObs.label, prObs.value_text)) : "";
  const line5 = `BP: ${bpText}`;
  const line5b = `PR: ${prText}`;

  // 5c. The rest of the chart — temperature, saturation, respiratory rate — on one line, and
  // only when something was actually recorded. These were being dropped from the printed sheet
  // entirely: the ward charts four or five vitals and photographs the chart, the app read every
  // one of them, and then the note printed two. A spiking temperature is the single most
  // consequential number on a post-operative round and it was not reaching the page anyone
  // signs. No empty heading when none were recorded — an unwritten line here is not a field
  // waiting to be filled by hand, it is a chart that was never taken.
  const otherVitals = (["temp", "spo2", "rr"] as const)
    .map((key) => {
      const obs = findVital(todaysObservations, key);
      if (!obs) return null;
      const text = renderVital(classifyVital(obs.label, obs.value_text));
      return text ? `${VITAL_HEADINGS[key]}: ${text}` : null;
    })
    .filter((line): line is string => line !== null);
  // ICU / organ support, if the Vitals card recorded it — a standing fact about how sick the
  // patient is, printed with the rest of the chart rather than buried.
  const icuObs = todaysObservations.find((o) => o.kind === "vital" && norm(o.label) === "icu");
  const icuLine = icuObs?.value_text?.trim() ? `ICU: ${icuObs.value_text.trim()}` : null;
  // GCS and urine output — the medicine Vitals card's extra fields — print the same way, and
  // only when recorded.
  const extraLines = (["GCS", "Urine output"] as const).map((label) => {
    const obs = todaysObservations.find((o) => o.kind === "vital" && norm(o.label) === norm(label));
    return obs?.value_text?.trim() ? `${label}: ${obs.value_text.trim()}` : null;
  });
  const line5c = [...otherVitals, icuLine, ...extraLines].filter(Boolean).join("   ");

  // 6–7. The department's exam lines — P/Abdomen and Chest on a surgical ward, the local eye
  // examination on an eye ward, and so on (lib/progress-note-config.ts). Each is said today and
  // printed exactly as recorded, never normalised to "NAD" wording that was not actually said.
  // No trailing BLANK when empty: unlike a single-word field (a name, a date), an exam finding
  // is written as a sentence, and a row of underscores after the heading reads as clutter rather
  // than an invitation to fill it in. Each is followed by one ruled line of extra room, whether
  // or not something was said — the same "floor, not a ceiling" reasoning Issues already uses.
  const examLines = noteConfig.examSections.map((section) => {
    const found = findLabel(todaysObservations, section.aliases);
    return `${section.printLabel} -${found ? ` ${found.value_text ?? found.label}` : ""}`;
  });

  // 7b. Flatus / Stool, said today — a tick-or-write line either way. If today's round already
  // said whether flatus or stool passed, that wording prints; where it did not, the heading
  // alone is a bare checklist the resident ticks or fills by hand on the printed sheet, the
  // same as any other empty heading on this file, not the app deciding either happened.
  const flatusObs = findLabel(todaysObservations, FLATUS_ALIASES);
  const stoolObs = findLabel(todaysObservations, STOOL_ALIASES);
  const flatusText = flatusObs ? (flatusObs.value_text ?? flatusObs.label) : "";
  const stoolText = stoolObs ? (stoolObs.value_text ?? stoolObs.label) : "";
  const line7c = noteConfig.bowelLine
    ? `Flatus / Stool -${flatusText || stoolText ? ` Flatus: ${flatusText || "—"}   Stool: ${stoolText || "—"}` : ""}`
    : null;

  // 9. Assessment — only the resident's own stated judgement (labelled "assessment", or a
  // sentence using a plain stable/worse/same word). Never computed by the app: there is no
  // formula here that decides "satisfactory" from a set of vitals, because that is exactly the
  // kind of invented clinical judgement this app has refused to make everywhere else. Bare
  // heading when empty, same reasoning as P/Abdomen and Chest findings above — one line of
  // room to write, not a row of underscores.
  const assessmentObs =
    findLabel(todaysObservations, ASSESSMENT_ALIASES) ??
    todaysObservations.find((o) => o.kind === "note" && ASSESSMENT_PATTERN.test(o.value_text ?? ""));
  const line8 = `Assessment -${assessmentObs ? ` ${assessmentObs.value_text ?? assessmentObs.label}` : ""}`;

  // 10. Issues — deranged blood investigations and flagged radiology, said today. Two different
  // kinds of "deranged" and neither is invented here:
  //
  // Bloods are judged against a range — the report's own printed one, then this ward's learned
  // one, then a built-in fallback — exactly as lib/lab-ranges.ts does everywhere else in the
  // app. A number is either outside that range or it is not; that is a fact, not a judgement.
  //
  // Radiology has no such number to check, so lib/radiology-flags.ts only surfaces a report
  // when the resident's OWN word for it says abnormal ("USG deranged", "CT abnormal"). A report
  // that only describes what was seen, however concerning it might read, stays out of this line
  // — reading clinical significance into a description is exactly the judgement this app has
  // refused to make anywhere else, and Issues is not the place to start.
  const derangedLabs = todaysObservations
    .filter((o) => o.kind === "lab")
    .map((o) => {
      const supplied: SuppliedRange | null =
        o.ref_low != null || o.ref_high != null
          ? { low: o.ref_low ?? null, high: o.ref_high ?? null, text: o.ref_text, source: "report" }
          : (() => {
              const w = options?.wardRanges?.get(canonicalLabName(o.label));
              return w && (w.low !== null || w.high !== null) ? { ...w, source: "ward" as const } : null;
            })();
      return classifyLab(o.label, o.value_text, patient.sex, supplied);
    })
    .filter((r): r is NonNullable<typeof r> => Boolean(r?.flag))
    .map((r) => `${r.label} ${r.value}${r.range ? ` (${r.range})` : ""}`);

  const radiologyIssues = todaysObservations
    .map((o) => flagRadiology(o.label, o.value_text))
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .map((r) => `${r.label}: ${r.value}`);

  const issues = [...derangedLabs, ...radiologyIssues];
  const line9 = `Issues -${issues.length > 0 ? ` ${issues.join("; ")}` : ""}`;

  // Issues gets more room than a single line on purpose — an app that only ever surfaces
  // exactly what it found would read as complete when it is a floor, not a ceiling, so blank
  // ruled space follows for the resident to add to it by hand. Up to three lines of issues,
  // total: however many this file found, topped up with blank room rather than trimmed down.
  const ISSUE_ROOM = 3;
  const issueBlankLines = Array.from({ length: Math.max(0, ISSUE_ROOM - issues.length) }, () => "");

  // Genuinely last: Assessment and Issues are the wrap-up of the round, and everything else on
  // the sheet is written before the resident gets to them, never after.
  const scoreLines = options?.scoreLines ?? [];

  const observation = [
    line2, line3, line3b, line4, line5, line5b,
    // Omitted rather than printed empty — see line5c above.
    ...(line5c ? [line5c] : []),
    ...examLines.flatMap((line) => [line, ""]),
    ...(line7c !== null ? [line7c] : []),
    line8, ...scoreLines, line9, ...issueBlankLines,
  ];

  // 11. Advice and medications — the CURRENT list, not just today's. A drug chart photographed
  // once at clerking is still the patient's medications a week later; scoping this to today
  // would make it vanish the day after it was recorded. Newest first in, so the first sighting
  // of each drug name kept here is the latest one.
  const seenDrugs = new Set<string>();
  const currentMeds = allObservations.filter((o) => {
    if (o.kind !== "medication") return false;
    const key = norm(o.label);
    if (seenDrugs.has(key)) return false;
    seenDrugs.add(key);
    return true;
  });
  const today = new Date().toISOString();
  const medLines = currentMeds.map((m) => {
    const text = m.value_text ?? m.label;
    const start = isCourse(text) ? options?.antibioticStarts?.[antibioticKey(text)] : undefined;
    return start ? withDay(text, antibioticDay(start, istDate(today)), options?.antibioticDay ?? "off") : text;
  });

  // 12. Plan — today's jobs and orders, one each. Investigations to send, medication changes,
  // and an interdepartmental referral are all just "plan" observations the same way any other
  // job is; a referral is flagged distinctly below (see referralHint) so it does not slip past
  // as an ordinary line item, without this file generating a second document for it.
  //
  // Repeats are folded the same way the on-screen to-do list folds them, and for the same
  // reason: a round that says "continue antibiotics" at the bedside and again while writing up
  // is one order, and printing it twice on a sheet a nurse works from is how a dose gets given
  // twice. The newest wording is the one that prints — observations arrive newest-first, which
  // is what dedupeTasks relies on.
  const planLines = dedupeTasks(todaysObservations.filter((o) => o.kind === "plan")).map(
    ({ task }) => task.value_text ?? task.label
  );

  // Right column, in the order the physical sheet wants it: Plan at the top, then Advice below
  // it as a numbered list of whatever the patient is CURRENTLY on — everything the resident has
  // recorded or uploaded on this patient's own page, not only what was said today. A drug chart
  // photographed once at clerking is still the patient's medication a week later. No reserved
  // blank room under either heading — just what was actually said, with the CSS margin on the
  // heading line giving the visual gap instead of a run of empty lines.
  const plan: string[] = [];
  plan.push("Plan:");
  plan.push(...(planLines.length > 0 ? planLines : [""]));
  plan.push("Advice:");
  plan.push(...(medLines.length > 0 ? medLines.map((m, i) => `${i + 1}. ${m}`) : [""]));

  // The same facts as `observation`, regrouped for a SOAP-format sheet — see ProgressNote.
  // subjective/objective/assessment above. Every substantive heading from `observation` lands in
  // exactly one bucket; only the pure "" spacer lines (blank room to write more on the ESIC
  // sheet) are dropped, since a SOAP box is already that room.
  const subjective = [line3];
  const objective = [
    line4, line5, line5b,
    ...(line5c ? [line5c] : []),
    ...examLines,
    ...(line7c !== null ? [line7c] : []),
    line9,
  ];
  const assessment = [line2, line8, ...scoreLines];

  return {
    header: {
      name: stripPatientHonorific(patient.display_name).toUpperCase(),
      ageSex:
        [patient.age_years !== null ? `${patient.age_years}` : null, sexWord(patient.sex)]
          .filter(Boolean)
          .join(" / ") || "",
      age: patient.age_years !== null ? `${patient.age_years}` : "",
      sex: sexWord(patient.sex),
      dob: BLANK,
      uhid: patient.uhid_ip_no,
      doa: istDay(patient.admitted_on),
      unit: options?.wardName ?? null,
      bed: patient.bed,
      ipd: patient.mrd_no,
    },
    caseSeenBy,
    practitionerName: options?.practitionerName?.trim() || null,
    dateTime: new Date(options?.seenAt ?? now).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "2-digit",
      year: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }),
    diagnosis,
    observation,
    plan,
    subjective,
    objective,
    assessment,
    openSpace: openSpaceHeadings(noteConfig),
    unconfirmed: todaysObservations
      .filter((o) => o.needs_confirmation && !o.confirmed_at && o.value_text?.trim())
      .map((o) => `${o.label}: ${o.value_text!.trim()}`),
  };
}

function renderVital(components: ReturnType<typeof classifyVital>): string {
  if (components.length === 0) return "";
  return components
    .map((c) => `${c.value}${c.flag === "high" ? " ↑" : c.flag === "low" ? " ↓" : ""}`)
    .join("/");
}

function sexWord(sex: string | null): string {
  if (!sex) return "";
  const s = sex.toLowerCase();
  return s === "male" || s === "m" ? "M" : s === "female" || s === "f" ? "F" : sex;
}

/** The plain-text version, for pasting into WhatsApp or an EMR field that only takes text. */
export function formatProgressNoteText(note: ProgressNote): string {
  const out: string[] = [];
  out.push(`${note.header.name}  ${note.header.ageSex}${note.header.bed ? `  Bed ${note.header.bed}` : ""}`);
  if (note.header.uhid) out.push(`IP No: ${note.header.uhid}`);
  // Plain text has no bold or underline, so it gets the closest a monospace medium has: its
  // own line, in caps, set off by blank lines either side — still unmistakably the heading.
  out.push("");
  out.push(note.caseSeenBy.toUpperCase());
  out.push("");
  out.push(`${note.dateTime}`);
  out.push("");
  out.push(...note.observation);
  out.push("");
  out.push(...note.plan);
  out.push("");
  if (note.unconfirmed.length > 0) {
    out.push("Unconfirmed — check before signing: " + note.unconfirmed.join("; "));
    out.push("");
  }
  out.push("Signature: " + BLANK);
  out.push("");
  out.push(
    "* This note is generated from what was recorded in WardMate. It is not valid until signed by the treating doctor."
  );
  return out.join("\n");
}

export { BLANK };
