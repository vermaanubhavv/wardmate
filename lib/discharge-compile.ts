import type { DischargeContext } from "@/lib/discharge-data";
import type { Observation } from "@/lib/patient-state";
import { listedComorbidities } from "@/lib/comorbidities";
import { diagnosisFromProcedure } from "@/lib/diagnosis-from-procedure";
import { medicationFields } from "@/lib/medication-fields";
import { drugKey } from "@/lib/drug-key";
import {
  CONDITION_VARIABLES,
  buildConditionProse,
  compiledRowId,
  type ConditionAtDischarge,
  type ConditionVariableKey,
  type ConditionVariableValue,
  type Diagnosis,
  type DischargeDraft,
  type DischargeMedication,
  type HistopathologySpecimen,
  type Procedure,
  RED_FLAG_SUGGESTIONS,
} from "@/lib/discharge-entities";
import { type DischargeTemplate } from "@/lib/discharge-templates";
import { matchDischargeTemplateFor } from "@/lib/specialty/discharge";
import { hasOperationClock } from "@/lib/specialty/intake";
import { displayValue } from "@/lib/display-value";
import { ruleClinicalCourse, ruleIndication, ruleRelevantInvestigations } from "@/lib/discharge-rules";

/**
 * Compile a PROPOSED discharge draft from what is already on the record.
 *
 * This is the reuse the protocol asks for: information entered once during the admission —
 * spoken on rounds, photographed off the papers — becomes the first draft of every section it
 * can honestly fill. The resident then verifies and edits rather than re-typing.
 *
 * The two rules the whole app follows still hold here:
 *   - Nothing is invented. A section the record cannot fill is returned empty, not guessed.
 *     The sections the model can write (Indication, Clinical Course, Relevant Investigations)
 *     are drafted by fixed rules from the same record (lib/discharge-rules.ts), so the summary
 *     needs no signal and no model. lib/discharge-ai.ts rewrites them only when asked.
 *   - Absence is shown. An empty section still appears in the workspace and on the printed
 *     summary, with a blank to fill, so what is missing is visible before the summary is signed.
 *
 * Pure: same context in, same draft out. The saved-over-compiled merge is lib/discharge-store.ts.
 */

// Matched on the LABEL the extractor gave an observation — for a photographed OT note that
// comes from the headings on the page itself (see the OPERATION_SECTIONS list in the
// prepare-discharge store route).
export const OPERATIVE_LABEL = /\b(operative|operation|finding|procedure|intra[- ]?op)\b/i;
export const POST_OP_LABEL = /\bpost[- ]?op(erative)?\b/i;
const ANAESTHESIA_LABEL = /\b(an(a)?esthesia|an(a)?esthetic|\bga\b|spinal|epidural|\bla\b|local)\b/i;
/** The pathology / HPE report is prose, not a number, so it is matched by label like radiology. */
export const PATHOLOGY_LABEL = /\b(hpe|histopath\w*|biopsy|specimen)\b/i;
/** A complication the resident named as one — not a judgement this file makes from wording. */
const COMPLICATION_LABEL =
  /\b(complication|ssi|surgical site infection|wound infection|dehiscence|burst abdomen|anastomotic leak|\bleak\b|collection|abscess|atelectasis|pneumonia|\bdvt\b|pulmonary embolism|\bpe\b|ileus|re-?exploration|re-?laparotomy|sepsis|bile leak|haematoma|hemorrhage|haemorrhage|re-?admission)\b/i;
/** A job that the patient themselves has to do — an OPD visit, a suture removal. */
const PATIENT_ACTION_LABEL =
  /\b(opd|follow[\s-]?up|review in|suture removal|staple removal|stitch removal|remove sutures|remove staples|dressing|come back|revisit|report to|attend)\b/i;

/** yyyy-mm-dd from an ISO instant or date, for a date input. */
const isoDate = (v: string | null): string | null => (v ? v.slice(0, 10) : null);

/** The point of the Histopathology card for a resident is that the report gets TRACED — what
 *  specimen was sent is secondary. So a compiled row always carries this line. */
const HPE_REVIEW_PLAN = "Review the histopathology report at the Surgery OPD follow-up.";

/**
 * The specimen an operation sends for histopathology, from its name — the same fixed-table
 * approach as lib/diagnosis-from-procedure.ts. Returns "none" for operations that routinely
 * send nothing, or null when the operation is not recognised (the caller then seeds a generic
 * "operative specimen" reminder rather than nothing).
 */
const SPECIMEN_RULES: { match: RegExp; specimen: string | "none" }[] = [
  { match: /chol(e|y)cystectom/i, specimen: "Gallbladder" },
  { match: /appendic(ectom)/i, specimen: "Appendix" },
  { match: /modified radical mastectom|\bmrm\b|simple mastectom|\bmastectom/i, specimen: "Breast and axillary contents" },
  { match: /breast conservation|\bbcs\b|wide local excision|lumpectom/i, specimen: "Wide local excision specimen and sentinel / axillary node(s)" },
  { match: /hemicolectom|colectom|anterior resection|abdominoperineal|\bapr\b|hartmann|sigmoidectom/i, specimen: "Colorectal resection specimen with regional lymph nodes" },
  { match: /gastrectom/i, specimen: "Gastrectomy specimen with regional lymph nodes" },
  { match: /thyroidectom|hemithyroidectom|thyroid lobectom/i, specimen: "Thyroid specimen" },
  { match: /h(a)?emorrhoidectom/i, specimen: "Haemorrhoidal tissue" },
  { match: /fistulectom|fistulotom/i, specimen: "Fistula tract" },
  { match: /pilonidal/i, specimen: "Pilonidal sinus tissue" },
  { match: /resection anastomosis|bowel resection|small bowel resection|ileal resection|resection[- ]anastomosis/i, specimen: "Resected bowel segment" },
  { match: /graham patch|omentopexy|duodenal perforation|peptic perforation/i, specimen: "Biopsy from the ulcer edge" },
  { match: /excision biopsy|wedge biopsy|incision(al)? biopsy|tru-?cut|excision of (a )?(lipoma|sebaceous cyst|cyst|swelling|lump|lesion|sinus|ulcer|mass)|(lipoma|sebaceous cyst|swelling|lump|nodule) excision/i, specimen: "Excised specimen" },
  // Routinely sends nothing.
  { match: /hernio(plasty|rrhaphy)|mesh repair|\bhernia\b/i, specimen: "none" },
  { match: /incision and drainage|\bi\s*&?\s*d\b|drainage of (an? )?abscess/i, specimen: "none" },
  { match: /sphincterotom/i, specimen: "none" },
  { match: /varicose vein|\bevlt\b|vein stripping|sclerotherapy/i, specimen: "none" },
  { match: /hydrocelectom|eversion of (the )?sac|jaboulay|lord'?s (plication|procedure)/i, specimen: "none" },
];

function specimenForProcedure(name: string | null | undefined): string | "none" | null {
  const n = (name ?? "").trim();
  if (!n) return null;
  return SPECIMEN_RULES.find((r) => r.match.test(n))?.specimen ?? null;
}

/** A histopathology row for the specimen an operation sends — pending, with the review plan
 *  that makes it get traced. Returns null when the operation routinely sends nothing. */
function pendingHistopathologyFor(
  procedureName: string | null | undefined,
  surgeryDate: string | null
): HistopathologySpecimen | null {
  const s = specimenForProcedure(procedureName);
  if (s === "none") return null;
  return {
    id: "hpe-op",
    specimen: s ?? "Operative specimen",
    dateSent: isoDate(surgeryDate),
    status: "pending",
    result: null,
    reviewPlan: HPE_REVIEW_PLAN,
    source: "compiled",
  };
}

function latestByKinds(observations: Observation[], kinds: string[]): Observation[] {
  const seen = new Set<string>();
  const out: Observation[] = [];
  for (const o of observations) {
    if (!kinds.includes(o.kind)) continue;
    const key = `${o.kind}:${o.label.toLowerCase().trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(o);
  }
  return out;
}

export { buildConditionProse };

function compileDiagnoses(context: DischargeContext): Diagnosis[] {
  const { patient, observations } = context;
  const out: Diagnosis[] = [];

  const diagnosisObs = observations.find((o) => o.kind === "diagnosis" && o.value_text?.trim());
  const recorded = patient.primary_diagnosis?.trim() || diagnosisObs?.value_text?.trim() || null;
  const derived = recorded ? null : diagnosisFromProcedure(patient);

  if (recorded) {
    out.push({
      id: "dx-primary",
      category: "primary",
      text: recorded,
      source: "compiled",
      // The patient row's own diagnosis has no dictation behind it; only the observation does.
      sourceObservationIds: patient.primary_diagnosis?.trim() ? [] : diagnosisObs ? [diagnosisObs.id] : [],
    });
  } else if (derived) {
    out.push({
      id: "dx-primary",
      category: "primary",
      text: derived.text,
      source: "compiled",
      derivedFrom: derived.from,
    });
  }

  listedComorbidities(observations).forEach((text, i) =>
    out.push({ id: compiledRowId("dx-comorbidity", i), category: "comorbidity", text, source: "compiled" })
  );

  const comorbiditySet = new Set(out.filter((d) => d.category === "comorbidity").map((d) => d.text.toLowerCase()));
  const seenComplication = new Set<string>();
  for (const o of observations) {
    const text = `${o.label} ${o.value_text ?? ""}`;
    if (!COMPLICATION_LABEL.test(text)) continue;
    const value = (o.value_text ?? o.label).trim();
    const key = value.toLowerCase();
    if (!value || comorbiditySet.has(key) || seenComplication.has(key)) continue;
    seenComplication.add(key);
    out.push({ id: compiledRowId("dx-complication", seenComplication.size), category: "complication", text: value, source: "compiled", sourceObservationIds: [o.id] });
  }

  return out;
}

function compileProcedures(context: DischargeContext): Procedure[] {
  const { patient, observations, procedure } = context;

  const operativeObs = observations.filter((o) => o.kind === "note" && OPERATIVE_LABEL.test(o.label) && !POST_OP_LABEL.test(o.label));
  const operativeNotes = operativeObs.map((o) => (o.value_text ?? o.label).trim()).filter(Boolean);
  const postOpObs = observations.filter((o) => o.kind === "note" && POST_OP_LABEL.test(o.label));
  const postOpNotes = postOpObs.map((o) => (o.value_text ?? o.label).trim()).filter(Boolean);
  const anaesthesiaObs = observations.filter((o) => ANAESTHESIA_LABEL.test(`${o.label} ${o.value_text ?? ""}`))[0];
  const anaesthesia = anaesthesiaObs ? (anaesthesiaObs.value_text ?? anaesthesiaObs.label).trim() : null;
  const drainRows = observations.filter((o) => o.kind === "drain" || /drain/i.test(o.label));
  const drainObs = drainRows.map((o) => (o.value_text ? `${o.label}: ${displayValue(o.value_text)}` : o.label).trim());
  const procedureDoneObs = observations.find((o) => o.kind === "procedure_done");
  const procedureDone = procedureDoneObs?.value_text?.trim() ?? null;

  const name = procedure ?? procedureDone ?? "";
  const hasAny = name || patient.surgery_date || operativeNotes.length > 0;
  if (!hasAny) return [];

  const primaryDiagnosis = compileDiagnoses(context).find((d) => d.category === "primary")?.text ?? null;
  const complications = postOpNotes.filter((n) => COMPLICATION_LABEL.test(n));

  return [
    {
      id: "proc-0",
      name,
      date: isoDate(patient.surgery_date),
      indication: primaryDiagnosis,
      anaesthesia,
      findings: operativeNotes.join("; ") || null,
      drains: drainObs.join("; ") || null,
      complications: complications.join("; ") || null,
      outcome: null,
      source: "compiled",
      sourceObservationIds: [...operativeObs, ...postOpObs, ...drainRows, anaesthesiaObs, procedureDoneObs]
        .filter((o): o is Observation => !!o)
        .map((o) => o.id),
    },
  ];
}

function compileHistopathology(context: DischargeContext): HistopathologySpecimen[] {
  const out: HistopathologySpecimen[] = [];
  let i = 0;
  for (const o of context.observations) {
    // Match on the LABEL only. An operative note whose text says "specimen retrieved through
    // the epigastric port" is not a histopathology record, and neither is a procedure_done
    // observation — matching the value text pulled both in as fake specimens.
    if (!PATHOLOGY_LABEL.test(o.label)) continue;
    if (o.kind === "procedure_done" || OPERATIVE_LABEL.test(o.label) || POST_OP_LABEL.test(o.label)) continue;
    const result = (o.value_text ?? "").trim() || null;
    // A line that reads like an actual histopathology report is "final"; a bare "HPE sent" is
    // "pending". The resident sets the truth — this is only the starting point.
    const looksReported = !!result && result.length > 25 && !/awaited|pending|sent|await/i.test(result);
    out.push({
      id: compiledRowId("hpe", i++),
      specimen: o.label.replace(PATHOLOGY_LABEL, "").replace(/[:\-–]/g, "").trim() || o.label.trim(),
      dateSent: isoDate(o.recorded_at),
      status: looksReported ? "final" : "pending",
      result: looksReported ? result : null,
      reviewPlan: looksReported ? null : HPE_REVIEW_PLAN,
      source: "compiled",
      sourceObservationIds: [o.id],
    });
  }

  // Nothing on the record yet — but an operation was done. The specimen it sends is pending,
  // and the point of the row is that the report gets traced.
  if (out.length === 0) {
    const procedureName =
      context.procedure ??
      context.observations.find((o) => o.kind === "procedure_done")?.value_text ??
      null;
    if (procedureName) {
      const row = pendingHistopathologyFor(procedureName, context.patient.surgery_date);
      if (row) out.push(row);
    }
  }

  return out;
}

function compileMedications(context: DischargeContext): DischargeMedication[] {
  return context.medications.map((m, i) => {
    const fields = medicationFields(m.label, m.value_text);
    const strengthMatch = `${m.label} ${m.value_text ?? ""}`.match(/(\d+(?:\.\d+)?)\s*(mg|mcg|µg|g|gm|ml|iu|units?)\b/i);
    return {
      id: compiledRowId("med", i),
      generic: fields.drug,
      strength: strengthMatch ? `${strengthMatch[1]} ${strengthMatch[2].toLowerCase()}` : null,
      dose: fields.dose,
      route: fields.routeCode,
      frequency: fields.frequencyCode,
      duration: fields.duration,
      indication: null,
      status: "new",
      reason: null,
      drugKey: drugKey(m.label),
      source: "compiled",
      sourceObservationIds: [m.id],
    };
  });
}

function compileCondition(context: DischargeContext): ConditionAtDischarge {
  const relevant = latestByKinds(context.observations, ["vital", "exam", "drain", "intake_output"]);
  const vars = Object.fromEntries(CONDITION_VARIABLES.map((v) => [v.key, null])) as Record<
    ConditionVariableKey,
    ConditionVariableValue
  >;

  const find = (re: RegExp) =>
    relevant.find((o) => re.test(`${o.label} ${o.value_text ?? ""}`)) ?? null;

  const stable = find(/h(a)?emodynamic|vitals?\s+(stable|normal)/i);
  if (stable) vars.haemodynamic = /stable|normal|maintained/i.test(stable.value_text ?? "") ? true : (stable.value_text ?? stable.label);

  const temp = find(/\b(afebrile|febrile|temperature|temp)\b/i);
  if (temp) {
    const t = (temp.value_text ?? "").toLowerCase();
    vars.afebrile = /afebrile|normal|98|99/.test(t) && !/febrile\b(?!.*a)/.test(t) ? true : (temp.value_text ?? temp.label);
  }

  const amb = find(/ambulat|mobilis|mobiliz|walking|out of bed/i);
  if (amb) vars.ambulation = amb.value_text ?? amb.label;

  const oral = find(/oral|orally|per oral|diet|feeds?|tolerating/i);
  if (oral) vars.oralIntake = /tolerating|accepting|well/i.test(oral.value_text ?? "") ? true : (oral.value_text ?? oral.label);

  const urine = find(/urine|urin|micturition|catheter|foley|uop/i);
  if (urine) vars.urine = urine.value_text ?? urine.label;

  const bowel = find(/bowel|flatus|stool|motion|passed/i);
  if (bowel) vars.bowel = bowel.value_text ?? bowel.label;

  const pain = find(/\bpain\b/i);
  if (pain) vars.pain = /controlled|adequate|minimal|nil|no /i.test(pain.value_text ?? "") ? true : (pain.value_text ?? pain.label);

  const wound = find(/wound|incision|suture line|dressing|site healthy/i);
  if (wound) vars.wound = /healthy|clean|dry|healing/i.test(wound.value_text ?? "") ? true : (wound.value_text ?? wound.label);

  const drain = find(/drain/i);
  if (drain) {
    const d = (drain.value_text ?? "").toLowerCase();
    vars.drain = /removed|out|taken out|deroof/i.test(d) ? true : `drain in situ${drain.value_text ? ` — ${drain.value_text}` : ""}`;
  }

  const prose = buildConditionProse(vars);
  return { vars, prose, proseEdited: false, freeText: null };
}

function compilePatientActions(context: DischargeContext): string[] {
  const candidates = [
    ...context.patientState.openTasks.map((t) => (t.value_text ?? t.label).trim()),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    if (!c || !PATIENT_ACTION_LABEL.test(c)) continue;
    const key = c.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/**
 * Fold a diagnosis TEMPLATE (lib/discharge-templates.ts) into a compiled draft.
 *
 * Only ever for the one-off flow, and only into sections the record left empty. This is the
 * same class of thing as the standard-medication default: an editable scaffold a doctor signs
 * off, carrying `[ … ]` blanks for the parts only they can fill — never a clinical fact.
 * `seedAll` is true for the one-off (no record at all); a real patient's workspace takes only
 * the advice, red-flag and follow-up lists (switched on, for the resident to untick).
 */
export function applyDischargeTemplate(
  draft: DischargeDraft,
  template: DischargeTemplate,
  seedAll: boolean
): DischargeDraft {
  const s = template.scaffold;
  const next: DischargeDraft = { ...draft };

  // The diagnosis's standard advice, warnings and follow-up are the ward's own wording, not
  // clinical findings — so they arrive switched on for every patient, for the resident to
  // untick what does not apply.
  if (draft.advice.items.length === 0) {
    next.advice = { items: s.advice.map((a) => ({ ...a })), included: true };
  }
  if (draft.redFlags.items.length === 0) {
    next.redFlags = { items: [...s.redFlags], included: true };
  }
  if (draft.patientActions.length === 0) next.patientActions = [...s.patientActions];
  if (draft.primaryCareActions.length === 0) next.primaryCareActions = [...s.primaryCareActions];

  // A ward patient stops here: the record compiles their diagnosis, operation and medications,
  // and the AI writes the indication and course from the record ALONG this template
  // (lib/discharge-ai.ts) — the template's own facts are never copied in as the patient's.
  if (!seedAll) return next;

  if (!draft.indicationForAdmission.text.trim()) {
    next.indicationForAdmission = { text: s.indication, source: "resident" };
  }
  if (!draft.clinicalCourse.text.trim() && s.clinicalCourse) {
    next.clinicalCourse = { text: s.clinicalCourse, source: "resident", uncertainPoints: [] };
  }
  if (draft.medications.length === 0 && s.medications.length > 0) {
    next.medications = s.medications.map((m, i) => ({
      id: compiledRowId("med", i),
      generic: m.generic,
      strength: m.strength ?? null,
      dose: m.dose ?? null,
      route: m.route ?? null,
      frequency: m.frequency ?? null,
      duration: m.duration ?? null,
      indication: m.indication ?? null,
      status: m.status,
      reason: null,
      drugKey: drugKey(m.generic),
      source: "resident" as const,
    }));
  }
  if (!draft.diagnoses.some((d) => d.category === "primary") && s.primaryDiagnosis) {
    next.diagnoses = [
      { id: "dx-primary", category: "primary", text: s.primaryDiagnosis, source: "resident" },
      ...draft.diagnoses,
    ];
  }
  const primaryDx = next.diagnoses.find((d) => d.category === "primary")?.text ?? null;
  if (draft.procedures.length === 0) {
    next.procedures = [
      {
        id: "proc-0",
        name: s.procedure.name,
        date: null,
        indication: primaryDx,
        anaesthesia: s.procedure.anaesthesia,
        findings: s.procedure.findings,
        drains: s.procedure.drains,
        complications: s.procedure.complications,
        outcome: s.procedure.outcome,
        source: "resident",
      },
    ];
  } else if (draft.procedures.length === 1) {
    // The record already named the operation (the resident typed it). Keep that; fill only the
    // fields the template knows a standard value / prompt for and the record left blank.
    const p = draft.procedures[0];
    next.procedures = [
      {
        ...p,
        name: p.name || s.procedure.name,
        indication: p.indication || primaryDx,
        anaesthesia: p.anaesthesia || s.procedure.anaesthesia,
        findings: p.findings || s.procedure.findings,
        drains: p.drains || s.procedure.drains,
        complications: p.complications || s.procedure.complications,
        outcome: p.outcome || s.procedure.outcome,
      },
    ];
  }
  // The specimen the operation sends, pending, with the line that makes the report get traced —
  // now that the procedure name is resolved.
  if (next.histopathology.length === 0) {
    const row = pendingHistopathologyFor(next.procedures[0]?.name, next.procedures[0]?.date ?? null);
    if (row) next.histopathology = [row];
  }

  // Condition at discharge is never pre-marked from a template, even when the template calls
  // the usual case "all satisfactory": a ticked "afebrile" nobody said is an invented finding.
  // The workspace offers a one-tap "Mark the standard items satisfactory" instead — the resident
  // states it, the draft does not assume it.

  return next;
}

/** The diagnosis template a ward patient's discharge is formed along — shared by the compiler
 *  and the AI drafts so both follow the same one. */
export function templateForDischarge(
  context: DischargeContext,
  primaryDiagnosis: string | null | undefined
): DischargeTemplate | null {
  return matchDischargeTemplateFor(context.pack, {
    procedureText: context.procedure ?? context.patient.procedure_text,
    diagnosisText: primaryDiagnosis,
    templateFamily: context.patient.template_family,
  });
}

export function compileDischargeDraft(
  context: DischargeContext,
  options?: {
    template?: DischargeTemplate | null;
    seedAll?: boolean;
  }
): DischargeDraft {
  const { patient, doctor, wardName, wardConsultant } = context;

  const base: DischargeDraft = {
    patientId: patient.id,
    wardId: context.wardId,
    status: "draft",
    finalisedAt: null,

    indicationForAdmission: { text: "", source: "compiled" },
    admission: {
      admittedAt: patient.admitted_on,
      dischargedAt: null,
      department: doctor?.department ?? null,
      specialty: null,
      ward: null,
      bed: patient.bed || null,
      consultant: wardConsultant ?? null,
      unit: wardName ?? null,
      admissionType: null,
    },
    diagnoses: compileDiagnoses(context),
    procedures: compileProcedures(context),
    clinicalCourse: { text: "", source: "compiled", uncertainPoints: [] },
    relevantInvestigations: { items: [], approvedAt: null, approvedBy: null },
    histopathology: compileHistopathology(context),
    medications: compileMedications(context),
    conditionAtDischarge: compileCondition(context),
    primaryCareActions: [],
    patientActions: compilePatientActions(context),
    advice: { items: [], included: false },
    redFlags: { items: [], included: false },
    authentication: {
      doctorName: doctor?.display_name ?? null,
      designation: doctor?.designation ?? null,
      department: doctor?.department ?? null,
      completedAt: null,
      seniorReviewer: null,
    },
    notRecorded: [],
  };

  // The one-off flow passes an explicit template + seedAll. A ward patient gets the template
  // its diagnosis / operation points at, applied with seedAll=false — so only the advice and
  // red-flag cards are offered (switched off), and everything else stays compiled from the
  // record.
  // `template: null` is an explicit "no template" (the one-off's "start blank"); only an absent
  // template is matched from the record.
  const template =
    options?.template !== undefined
      ? options.template
      : templateForDischarge(context, base.diagnoses.find((d) => d.category === "primary")?.text);

  const drafted = template ? applyDischargeTemplate(base, template, options?.seedAll ?? false) : base;

  // An operated patient leaves with the "when to come back" warnings switched ON: missing them
  // on a post-op summary is the costlier mistake, and the resident can still untick any or turn
  // the section off. The template's own list when it has one, else the generic post-op list.
  // Only reaches a draft whose red-flag section was never saved — a stored choice still wins.
  // Only where the unit operates: an older medicine patient may carry an operation date from a
  // bedside procedure (before #133), and that is not a post-op discharge.
  if (patient.surgery_date && hasOperationClock(context.pack)) {
    const items = drafted.redFlags.items.length > 0 ? drafted.redFlags.items : [...RED_FLAG_SUGGESTIONS];
    return withRuleDrafts({ ...drafted, redFlags: { items, included: true } }, context);
  }
  return withRuleDrafts(drafted, context);
}

/**
 * Fill whichever of the three model-written sections is still empty from the record, by rule.
 * Last, so a one-off's template wording is never displaced. Unapproved like any draft: the
 * checks still make the resident read the Clinical Course before finalising.
 */
function withRuleDrafts(draft: DischargeDraft, context: DischargeContext): DischargeDraft {
  const next = { ...draft };
  if (!draft.indicationForAdmission.text.trim()) {
    const text = ruleIndication(context, draft);
    if (text) next.indicationForAdmission = { text, source: "compiled" };
  }
  if (!draft.clinicalCourse.text.trim()) {
    const course = ruleClinicalCourse(context, draft);
    if (course.text) next.clinicalCourse = { ...course, source: "compiled" };
  }
  if (draft.relevantInvestigations.items.length === 0) {
    const items = ruleRelevantInvestigations(context).map((it) => ({
      ...it,
      // The same id on every compile, so a tick or an edit lands on the same line.
      id: `rule-${it.sourceObservationIds[0]}`,
      source: "compiled" as const,
    }));
    if (items.length > 0) next.relevantInvestigations = { items, approvedAt: null, approvedBy: null };
  }
  return next;
}
