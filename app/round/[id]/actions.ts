"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient, type Supa } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { istDayKey } from "@/lib/patient-state";
import type { DraftSegment } from "@/lib/round-draft";
import { applyProcedureDone } from "@/lib/apply-procedure-done";
import { getWardPack } from "@/lib/ward";
import { pinnedBedRoundEnabled } from "@/lib/bed-marks";
import { entryTimes } from "@/lib/late-dictation";

/**
 * Writes the segments the resident approved, and only those.
 *
 * An unchecked segment sends no patient, so it is skipped without any write at all. A segment
 * whose bed the resident re-pointed sends the patient they chose — the spoken bed is a
 * suggestion until somebody agrees with it.
 */
export async function applyRound(formData: FormData) {
  const dictationId = String(formData.get("dictation_id") ?? "");
  if (!dictationId) return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  const { data: dictation } = await supabase
    .from("round_dictations")
    // "*" so recorded_at (patch 0122) is read where it exists without failing where it does not.
    .select("*")
    .eq("id", dictationId)
    .maybeSingle();

  if (!dictation || dictation.status !== "draft") return;

  // Filed at when the round was seen — the "Seen" chip, else when it was recorded — never at
  // the moment this review was saved; that moment is kept beside it as processed_at.
  const times = entryTimes(dictation.recorded_at ?? dictation.created_at);

  const segments = ((dictation.raw as { segments?: DraftSegment[] } | null)?.segments ??
    []) as DraftSegment[];

  const [pack, { data: unit }] = await Promise.all([
    getWardPack(dictation.ward_id),
    supabase.from("wards").select("join_code").eq("id", dictation.ward_id).maybeSingle(),
  ]);
  const confirmHere = pinnedBedRoundEnabled(unit?.join_code);

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];

    if (segment.intent === "new_patient") {
      await admitPatient(formData, i, segment, dictation.ward_id, user.id, supabase);
      continue;
    }

    const patientId = String(formData.get(`patient_${i}`) ?? "");
    if (!patientId || patientId === "skip") continue;

    const { data: entry } = await supabase
      .from("entries")
      .insert({
        patient_id: patientId,
        author_id: user.id,
        source: "voice",
        // The segment, not the whole dictation: what lands on this patient's record is what
        // was said about this patient, never the sentences about the bed next door.
        transcript: segment.text,
        audio_path: dictation.audio_path,
        // Flags the entry on the patient page, where "Save and re-read" runs extraction again.
        extraction_error: segment.extraction_failed
          ? "Values could not be read when this round was dictated. Re-read to try again."
          : null,
        ...times,
      })
      .select("id")
      .single();

    if (!entry) continue;

    const now = new Date().toISOString();
    const ticked = (k: number) => confirmHere && formData.get(`confirm_${i}_${k}`) === "yes";
    const rows = segment.observations.map((o, k) => ({
      entry_id: entry.id,
      patient_id: patientId,
      kind: o.kind,
      label: o.label,
      value_text: o.value_text,
      value_num: o.value_num,
      unit: o.unit,
      source_quote: o.source_quote,
      // Dictated ABOUT a bed rather than AT one, so every value carries the extra doubt of
      // having been routed: the resident was not standing in front of this patient. The one
      // exception is a value the resident ticked Confirm on, with its quote in front of them,
      // on the review screen (pinned-bed trial only).
      ...(ticked(k)
        ? { needs_confirmation: false, confirmed_at: now, confirmed_by: user.id }
        : { needs_confirmation: true }),
      urgency: o.urgency,
      task_open: o.task_open ?? null,
      task_category: o.task_category ?? null,
      conflict_note: segment.uncertain
        ? "Dictated for the whole round and flagged as unclear — check this is the right patient."
        : null,
      recorded_at: times.recorded_at,
    }));

    if (rows.length > 0) await supabase.from("observations").insert(rows);

    const { data: patient } = await supabase
      .from("patients")
      .select("surgery_date, template_family, template_variant, procedure_text")
      .eq("id", patientId)
      .maybeSingle();
    if (patient) await applyProcedureDone(supabase, patientId, patient, segment.observations, pack);

    revalidatePath(`/patients/${patientId}`);
  }

  // No bed was recognised: the whole transcript goes to the one patient the resident chose,
  // word for word. Nothing is structured out of it, so there are no values to confirm.
  const wholePatient = segments.length === 0 ? String(formData.get("whole_patient") ?? "") : "";
  if (segments.length === 0 && !wholePatient) return;
  if (wholePatient) {
    await supabase.from("entries").insert({
      patient_id: wholePatient,
      author_id: user.id,
      source: "voice",
      transcript: dictation.transcript,
      audio_path: dictation.audio_path,
      ...times,
    });
    revalidatePath(`/patients/${wholePatient}`);
  }

  await supabase
    .from("round_dictations")
    .update({ status: "applied", applied_at: new Date().toISOString() })
    .eq("id", dictationId);

  // Not "/": applying a round dictation inserts observations across patients already on the
  // ward, never moves one, so the home screen's location counts stay exactly right without it.
  revalidatePath("/ward");
  revalidatePath("/todo");
  revalidatePath("/handover");
  redirect("/ward");
}

/**
 * Admit somebody dictated into a free bed.
 *
 * Every field comes from the form rather than the draft, because the review screen shows them
 * as editable boxes — a name heard across a noisy ward is exactly the thing to correct before
 * it becomes a patient. Only bed and name are required; an age nobody said stays empty.
 */
async function admitPatient(
  formData: FormData,
  i: number,
  segment: DraftSegment,
  wardId: string,
  userId: string,
  supabase: Supa
) {
  if (String(formData.get(`admit_${i}`) ?? "") !== "yes") return;

  const bed = String(formData.get(`bed_${i}`) ?? "").trim();
  const name = String(formData.get(`name_${i}`) ?? "").trim();
  if (!bed || !name) return;

  const ageRaw = String(formData.get(`age_${i}`) ?? "").trim();
  const age = ageRaw ? Number(ageRaw) : null;
  const sex = String(formData.get(`sex_${i}`) ?? "").trim();
  const diagnosis = String(formData.get(`diagnosis_${i}`) ?? "").trim();

  // Admitted today: the app is being told about them now, and no admission date was spoken.
  const today = istDayKey(new Date().toISOString());

  const { data: patient } = await supabase
    .from("patients")
    .insert({
      ward_id: wardId,
      bed,
      display_name: name,
      age_years: age !== null && Number.isInteger(age) && age >= 0 && age <= 120 ? age : null,
      sex: ["M", "F", "other"].includes(sex) ? sex : null,
      primary_diagnosis: diagnosis || null,
      admitted_on: today,
      created_by: userId,
    })
    .select("id")
    .single();

  if (!patient) return;

  // The words that admitted them, kept from the start, so the first thing on the chart is the
  // sentence it all came from.
  await supabase.from("entries").insert({
    patient_id: patient.id,
    author_id: userId,
    source: "voice",
    transcript: segment.text,
  });
}

export async function discardRound(formData: FormData) {
  const dictationId = String(formData.get("dictation_id") ?? "");
  if (!dictationId) return;

  const supabase = await createClient();
  await supabase.from("round_dictations").update({ status: "discarded" }).eq("id", dictationId);

  redirect("/ward");
}
