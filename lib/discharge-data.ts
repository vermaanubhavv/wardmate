import { createClient } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { getWardConsultantStored, getWardSpecialtyStored, getWardIsEsicFaridabad } from "@/lib/ward";
import { getSpecialtyPack, type SpecialtyPack } from "@/lib/specialty";
import { consultantForWard } from "@/lib/unit-consultants";
import { derivePatientState, type Observation, type PatientState } from "@/lib/patient-state";
import { getTemplateForPatient, getProcedureLabels, procedureFor } from "@/lib/templates";
import { isIdentifierLabel } from "@/lib/patients";
import { getFormularyMappings, getFormularySize } from "@/lib/formulary";
import { getWardFormats } from "@/lib/formats";

/**
 * The raw materials a discharge summary is compiled and rendered from — patient, every
 * observation on the record, the derived state, the operation, the ward heading, the signed-in
 * doctor, and the discharge_summaries row if one exists.
 *
 * Fetched once and shared by everything that touches a discharge: the compiler
 * (lib/discharge-compile.ts), the AI digest (lib/discharge-ai.ts), the completeness checks
 * (lib/discharge-checks.ts), the printable document (lib/discharge-render.ts) and the Word
 * export. Keeping it in one place is why a fix to any of those cannot leave the others behind.
 */
type DischargePatient = {
  id: string;
  ward_id: string;
  display_name: string;
  age_years: number | null;
  sex: string | null;
  bed: string;
  mrd_no: string | null;
  uhid_ip_no: string | null;
  primary_diagnosis: string | null;
  admitted_on: string;
  surgery_date: string | null;
  post_op_day: number | null;
  admission_day: number;
  management: string | null;
  template_family: string | null;
  template_variant: string | null;
  procedure_text: string | null;
};

export type DischargeRow = {
  id: string;
  status: "draft" | "finalised";
  finalised_at: string | null;
  indication_for_admission: unknown;
  encounter: unknown;
  diagnoses: unknown;
  procedures: unknown;
  clinical_course: unknown;
  relevant_investigations: unknown;
  histopathology: unknown;
  medications: unknown;
  condition_at_discharge: unknown;
  primary_care_actions: unknown;
  patient_actions: unknown;
  advice: unknown;
  red_flags: unknown;
  authentication: unknown;
  final_check: unknown;
  /** Section ids marked "nothing to list" — patch 0113. */
  not_recorded: unknown;
  updated_at: string | null;
  /** Whose summary this is — the doctor who started it. Null on rows older than authorship. */
  created_by: string | null;
  created_at: string | null;
};

/** Which of a patient's summaries is meant: a row id, MINE (the signed-in doctor's own, which
 *  may not exist yet), or nothing — the doctor's own if they have one, else the one most
 *  recently worked on, which is what "the discharge summary" meant when there was only one. */
export const MINE = "mine";

/** `rows` newest-worked-on first. */
export function pickSummary<T extends { id: string; created_by: string | null }>(
  rows: T[],
  userId: string | null | undefined,
  summary: string | null | undefined
): T | null {
  const mine = rows.find((r) => userId && r.created_by === userId) ?? null;
  if (summary === MINE) return mine;
  if (summary) return rows.find((r) => r.id === summary) ?? null;
  return mine ?? rows[0] ?? null;
}

type DischargeDoctor = {
  display_name: string | null;
  designation: string | null;
  department: string | null;
};

export type DischargeContext = {
  patient: DischargePatient;
  wardId: string;
  wardName: string | null;
  /** Consultant in charge of the unit — stored on the ward, or the seeded default for its
   *  unit number. Seeds admission.consultant on a fresh discharge. */
  wardConsultant: string | null;
  letterhead: string | null;
  logoUrl: string | null;
  /** Whether this is the ESIC Medical College Faridabad pilot unit — see patch 0078 and
   *  lib/ward.ts getWardIsEsicFaridabad. buildDischargeDocument reads this to decide whether the
   *  logo and letterhead print at the top of the discharge summary at all; every other unit
   *  gets the generic document with no hospital branding, regardless of what is saved in
   *  `letterhead`/`logoUrl`. */
  isEsicFaridabad: boolean;
  doctor: DischargeDoctor | null;
  /** Every observation on the record, with identifiers (bed, name, age) already filtered out —
   *  the same filter the patient page applies before deriving anything. Newest first. */
  observations: Observation[];
  /** Everything recorded on the admission clerking, in its own right. */
  admissionObservations: Observation[];
  patientState: PatientState;
  procedure: string | null;
  /** Latest of each drug recorded, newest first. */
  medications: Observation[];
  formularyMappings: Map<string, string>;
  /** 0 when this ward has never imported its hospital formulary. */
  formularySize: number;
  /** The stored discharge_summaries row being worked on, or null when nothing has been saved
   *  yet (see pickSummary). */
  row: DischargeRow | null;
  /** Every summary started for this patient, newest-worked-on first — one per doctor. */
  rows: DischargeRow[];
  /** Nobody has worked on the stored AI draft and the record has grown since it was written
   *  (aiDraftIsStale) — its AI sections are dropped and drafted again from the whole stay. */
  aiDraftStale: boolean;
  /** The unit's specialty pack — it decides which set of discharge templates a diagnosis is
   *  matched against. Always present; general surgery when nothing else is known. */
  pack: SpecialtyPack;
};

const DISCHARGE_ROW_COLUMNS =
  "id, status, finalised_at, indication_for_admission, encounter, diagnoses, procedures, clinical_course, relevant_investigations, histopathology, medications, condition_at_discharge, primary_care_actions, patient_actions, advice, red_flags, authentication, final_check, not_recorded, updated_at, created_by, created_at";

/**
 * An AI draft only ever reflects the record at the moment it was written. A clinical history or
 * progress notes added afterwards never reached it — the workspace saw `generatedAt` and did not
 * draft again. So a draft nobody has worked on (patch 0102) that predates the latest observation
 * is stale and gets redrafted. Anything a resident edited or approved is never touched.
 */
export function aiDraftIsStale(
  updatedAt: string | null | undefined,
  workedOn: boolean | null | undefined,
  observations: { recorded_at: string }[]
): boolean {
  if (workedOn !== false || !updatedAt) return false;
  const written = Date.parse(updatedAt);
  return observations.some((o) => Date.parse(o.recorded_at) > written);
}

export async function getDischargeContext(
  patientId: string,
  summary?: string | null
): Promise<DischargeContext | null> {
  const supabase = await createClient();
  const user = await getUser();

  const { data: patient } = await supabase
    .from("current_patients")
    .select(
      "id, ward_id, display_name, age_years, sex, bed, mrd_no, uhid_ip_no, primary_diagnosis, admitted_on, surgery_date, post_op_day, admission_day, management, template_family, template_variant, procedure_text"
    )
    .eq("id", patientId)
    .maybeSingle();

  if (!patient) return null;

  const [
    { data: entriesData },
    procedures,
    { data: wardRow },
    { data: profileRow },
    template,
    formularyMappings,
    formularySize,
    wardFormats,
    { data: dischargeRows },
    isEsicFaridabad,
    { data: dischargeWorks },
    consultantStored,
    specialtyStored,
  ] = await Promise.all([
    supabase
      .from("entries")
      .select(
        "recorded_at, is_case_history, observations(id, kind, label, value_text, value_num, unit, source_quote, needs_confirmation, confirmed_at, conflict_note, done_at, urgency, graded_at, recorded_at, pac_verdict, ref_low, ref_high, ref_text)"
      )
      .eq("patient_id", patientId)
      .order("recorded_at", { ascending: false }),
    // The unit's own operations — an orthopaedic unit's "ORIF" is not in surgery's list.
    getWardSpecialtyStored(patient.ward_id).then(getProcedureLabels),
    supabase.from("wards").select("name, letterhead").eq("id", patient.ward_id).maybeSingle(),
    supabase.from("profiles").select("display_name, designation, department").eq("id", user?.id ?? "").maybeSingle(),
    getTemplateForPatient(patient),
    getFormularyMappings(patient.ward_id),
    getFormularySize(patient.ward_id),
    getWardFormats(patient.ward_id),
    supabase.from("discharge_summaries").select(DISCHARGE_ROW_COLUMNS).eq("patient_id", patientId).order("updated_at", { ascending: false }),
    getWardIsEsicFaridabad(patient.ward_id),
    // Read on its own, as the patient page does: if it fails, the draft is treated as worked
    // on and left exactly as stored.
    supabase.from("discharge_summaries").select("id, discharge_worked_on").eq("patient_id", patientId),
    // Need only the ward id, so they ride in the batch rather than two trips after it.
    getWardConsultantStored(patient.ward_id),
    getWardSpecialtyStored(patient.ward_id),
  ]);

  // Bed number and the patient's own name are properties of the patient, not clinical findings
  // — the same filter the patient page applies before deriving anything.
  const observations = (entriesData ?? [])
    .flatMap((e) => e.observations)
    .filter((o) => !isIdentifierLabel(o.label)) as Observation[];

  const patientState = derivePatientState(observations, template);
  const procedure = procedureFor(patient, procedures);

  const seenDrugs = new Set<string>();
  const medications = observations
    .filter((o) => o.kind === "medication")
    .filter((o) => {
      const key = o.label.toLowerCase().trim();
      if (seenDrugs.has(key)) return false;
      seenDrugs.add(key);
      return true;
    });

  const admissionObservations = (entriesData ?? [])
    .filter((e) => e.is_case_history)
    .flatMap((e) => e.observations)
    .filter((o) => !isIdentifierLabel(o.label)) as Observation[];

  const rows = (dischargeRows ?? []) as unknown as DischargeRow[];
  const row = pickSummary(rows, user?.id, summary);

  return {
    patient: patient as DischargePatient,
    wardId: patient.ward_id as string,
    wardName: wardRow?.name ?? null,
    wardConsultant: consultantForWard(consultantStored, wardRow?.name),
    pack: getSpecialtyPack(specialtyStored),
    letterhead: wardRow?.letterhead ?? null,
    logoUrl: wardFormats.get("logo")?.url ?? null,
    isEsicFaridabad,
    doctor: profileRow
      ? {
          display_name: profileRow.display_name ?? null,
          designation: profileRow.designation ?? null,
          department: profileRow.department ?? null,
        }
      : null,
    observations,
    admissionObservations,
    patientState,
    procedure,
    medications,
    formularyMappings,
    formularySize,
    row,
    rows,
    aiDraftStale: aiDraftIsStale(
      row?.updated_at,
      ((dischargeWorks ?? []) as { id: string; discharge_worked_on?: boolean }[]).find((w) => w.id === row?.id)
        ?.discharge_worked_on,
      observations
    ),
  };
}
