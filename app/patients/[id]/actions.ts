"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { revalidatePatient } from "@/lib/revalidate";
import { effectiveUrgency, type Urgency } from "@/lib/urgency";
import { sendPushTo } from "@/lib/push";
import { assignedRedJob } from "@/lib/push-digest";
import { istDayKey } from "@/lib/patient-state";
import { SEEN_MAX_DAYS } from "@/lib/late-dictation";
import { extractObservations } from "@/lib/extract";
import { getWardSpecialtyStored } from "@/lib/ward";
import { getSpecialtyPack } from "@/lib/specialty";
import { shorthandPair } from "@/lib/shorthand";
import { editedObservationPatch } from "@/lib/observation-edit";
import { getTemplateForPatient, matchTemplate } from "@/lib/templates";

const CONCERNING_RE =
  /\b(deteriorat|worsen|unwell|septic|sepsis|shock|re-?explor|re-?sutur|resutur|burst|dehisc|icu|hdu|critical|peritonit|collapse|arrest)\b/i;

/**
 * The resident has read what was heard and stands behind it.
 *
 * Accepting the words confirms the values that came out of them in the same act, because it
 * is the same claim: these words, and therefore these numbers. Confirming them one by one
 * afterwards would be asking twice about one decision.
 */
export async function acceptEntry(formData: FormData) {
  const entryId = String(formData.get("entry_id") ?? "");
  const patientId = String(formData.get("patient_id") ?? "");
  if (!entryId) return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  const now = new Date().toISOString();

  await supabase
    .from("entries")
    .update({ accepted_at: now, accepted_by: user.id })
    .eq("id", entryId);

  await supabase
    .from("observations")
    .update({ confirmed_at: now, confirmed_by: user.id })
    .eq("entry_id", entryId)
    .is("confirmed_at", null);

  revalidateEverywhere(patientId);
}

/**
 * The words were misheard. Correct them, and work the values out again from the corrected
 * words.
 *
 * Nothing is patched by hand. The corrected transcript goes back through the same extraction,
 * with the same check that every value's quote appears verbatim in the text — so a value can
 * never reach the record without a sentence containing it, however it was arrived at. That is
 * why this replaces the entry's observations rather than editing them.
 *
 * What the engine originally heard is kept, so an edited entry can still be held against the
 * audio it came from.
 */
export async function editEntry(formData: FormData) {
  const entryId = String(formData.get("entry_id") ?? "");
  const patientId = String(formData.get("patient_id") ?? "");
  const corrected = String(formData.get("transcript") ?? "").trim();
  if (!entryId || !patientId || !corrected) return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  const { data: entry } = await supabase
    .from("entries")
    .select("id, transcript, original_transcript")
    .eq("id", entryId)
    .maybeSingle();
  if (!entry) return;

  const { data: patient } = await supabase
    .from("current_patients")
    .select("id, ward_id, display_name, bed, surgery_date, post_op_day, admission_day, template_family, template_variant")
    .eq("id", patientId)
    .maybeSingle();
  if (!patient) return;

  // The unit's department, for the dictation prompt. Null — and so general surgery — on any
  // database without patch 0060.
  const specialty = getWardSpecialtyStored(patient.ward_id);

  const template = await getTemplateForPatient(patient);
  const expectedLabels = template?.items.map((i) => i.label) ?? [];

  let extraction;
  try {
    extraction = await extractObservations(corrected, expectedLabels, [], await specialty, { name: patient.display_name, bed: patient.bed });
  } catch {
    // Keep the correction even when structuring fails. The words are the evidence, and a
    // resident who has just fixed a mis-hearing should not lose the fix as well.
    await supabase
      .from("entries")
      .update({
        transcript: corrected,
        original_transcript: entry.original_transcript ?? entry.transcript,
        edited_at: new Date().toISOString(),
        edited_by: user.id,
      })
      .eq("id", entryId);
    revalidateEverywhere(patientId);
    return;
  }

  await supabase.from("observations").delete().eq("entry_id", entryId);

  await supabase
    .from("entries")
    .update({
      transcript: corrected,
      original_transcript: entry.original_transcript ?? entry.transcript,
      edited_at: new Date().toISOString(),
      edited_by: user.id,
      // A corrected entry is one the resident has just read word by word, so it is accepted
      // by the act of correcting it.
      accepted_at: new Date().toISOString(),
      accepted_by: user.id,
      extraction_model: extraction.model,
      extraction_raw: extraction.raw as never,
      extraction_error: null,
    })
    .eq("id", entryId);

  const rows = extraction.observations.map((o) => ({
    entry_id: entryId,
    patient_id: patientId,
    kind: o.kind,
    label: o.label,
    value_text: o.value_text,
    value_num: o.value_num,
    unit: o.unit,
    source_quote: o.source_quote,
    // Typed out by the resident just now, so the mis-hearing this exists to catch has
    // already been caught.
    needs_confirmation: false,
    confirmed_at: new Date().toISOString(),
    confirmed_by: user.id,
    urgency: o.urgency,
    task_open: o.task_open ?? null,
    task_category: o.task_category ?? null,
  }));

  if (rows.length > 0) await supabase.from("observations").insert(rows);

  revalidateEverywhere(patientId);
}

/**
 * It should not have been recorded at all — the wrong patient, a false start, a conversation
 * caught by an open microphone. Takes the entry's observations with it. Since patch 0111 the
 * DELETE is turned into a soft delete at the database (deleted_at), so the rows stay for the
 * trail and merely stop being readable.
 */
export async function deleteEntry(formData: FormData) {
  const entryId = String(formData.get("entry_id") ?? "");
  const patientId = String(formData.get("patient_id") ?? "");
  if (!entryId) return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  await supabase.from("entries").delete().eq("id", entryId);

  revalidateEverywhere(patientId);
}

const revalidateEverywhere = (patientId: string) => revalidatePatient(patientId);

/**
 * Correct one value by hand, where it is shown.
 *
 * The source quote is deliberately left alone. It records what was SAID, and that does not
 * change because the resident has corrected what it was taken to mean — so an edited value
 * sits beside the original words, and the (i) panel shows both. A quote rewritten to match
 * would destroy the only evidence that the two ever differed.
 *
 * Editing does NOT confirm. A number, drug or dose typed by hand is still a number typed by
 * hand, so it goes back to amber and is confirmed in a separate act — see
 * lib/observation-edit.ts. The old value is kept by the observation_history trigger (patch
 * 0111), and the (i) panel shows it.
 */
export async function updateObservation(formData: FormData) {
  const id = String(formData.get("observation_id") ?? "");
  const patientId = String(formData.get("patient_id") ?? "");
  const value = String(formData.get("value_text") ?? "").trim();
  // Set only by the structured medication editor, where changing the drug changes the label.
  const label = String(formData.get("label") ?? "").trim();
  if (!id || !patientId) return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  // An emptied value deletes the observation rather than storing a blank: a value the
  // resident has cleared is one the app should never have recorded, and a row reading
  // "temperature:" with nothing after it is worse than no row.
  if (!value && !label) {
    await supabase.from("observations").delete().eq("id", id).eq("patient_id", patientId);
  } else {
    // Read before the write: an edit into a shorter form ("pain in the right iliac fossa" →
    // "pain RIF") is ward shorthand the display table may not have yet.
    const [{ data: before }, { data: owner }] = await Promise.all([
      supabase.from("observations").select("value_text, value_num, needs_confirmation").eq("id", id).maybeSingle(),
      supabase.from("patients").select("ward_id").eq("id", patientId).maybeSingle(),
    ]);
    if (!before) return;
    await supabase
      .from("observations")
      .update({
        value_text: value || null,
        ...(label ? { label } : {}),
        ...editedObservationPatch(before, value),
      })
      .eq("id", id)
      .eq("patient_id", patientId);
    if (!label && before?.value_text && owner?.ward_id) {
      const specialty = getSpecialtyPack(await getWardSpecialtyStored(owner.ward_id)).key;
      const pair = shorthandPair(before.value_text, value, specialty);
      // A suggestion for an admin (supabase/patches/0109), never applied from here. Best effort:
      // the edit is saved whether or not this lands.
      if (pair) await supabase.rpc("flag_shorthand_suggestion", { spec: specialty, long_text: pair.long, short_text: pair.short });
    }
  }

  revalidateEverywhere(patientId);
}

/** Confirm the ones that were ticked. Nothing ticked writes nothing. */
export async function confirmChecked(formData: FormData) {
  const ids = formData.getAll("observation_ids").map(String).filter(Boolean);
  const patientId = String(formData.get("patient_id") ?? "");
  if (ids.length === 0) return;

  await confirmIds(ids, patientId);
}

/**
 * Confirm everything outstanding on this patient.
 *
 * Reads the ids from the database rather than the form, so it means "everything outstanding
 * now" — including anything that arrived while the screen was open, and unaffected by which
 * boxes happen to be ticked.
 */
export async function confirmAll(formData: FormData) {
  const patientId = String(formData.get("patient_id") ?? "");
  if (!patientId) return;

  const supabase = await createClient();
  const { data: pending } = await supabase
    .from("observations")
    .select("id")
    .eq("patient_id", patientId)
    .eq("needs_confirmation", true)
    .is("confirmed_at", null);

  const ids = (pending ?? []).map((o) => o.id);
  if (ids.length === 0) return;

  await confirmIds(ids, patientId);
}

async function confirmIds(ids: string[], patientId: string) {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  // Scoped to the patient as well as the ids: a tampered form cannot reach a confirmation on
  // somebody else's record. Row security would refuse a patient outside this doctor's wards
  // anyway, but this keeps one screen's Accept to one patient.
  await supabase
    .from("observations")
    .update({ confirmed_at: new Date().toISOString(), confirmed_by: user.id })
    .in("id", ids)
    .eq("patient_id", patientId);

  revalidatePath(`/patients/${patientId}`);
  revalidatePath("/todo");
  revalidatePath("/handover");
  revalidatePath("/ward"); // unconfirmed_count on the ward list changed
}

/**
 * Grade a job by hand: Now, Soon, Has time, or back to not graded (null). Records that a person
 * set it, so the grade a doctor stands behind is distinguishable from the one read out of a
 * sentence. The value is checked here, not trusted from the page.
 */
export async function setUrgency(id: string, patientId: string, value: Urgency): Promise<void> {
  if (!id) return;
  if (value !== null && value !== "red" && value !== "yellow" && value !== "green") return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  await supabase
    .from("observations")
    .update({
      urgency: value,
      graded_by: user.id,
      graded_at: new Date().toISOString(),
    })
    .eq("id", id);

  revalidatePath(`/patients/${patientId}`);
  revalidatePath("/todo"); // sorts and colours by urgency
  revalidatePath("/handover"); // shows the same colour, via effectiveUrgency
  // Neither "/" nor "/ward": ward_screen() counts unconfirmed and open-task observations,
  // not their urgency — the ward list has never shown this colour, so a grade change here
  // has nothing on that screen to make stale.
}

/** Hand a job to a member of the unit, or back to anyone (null). */
export async function assignTask(id: string, patientId: string, userId: string | null): Promise<void> {
  if (!id) return;
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  await supabase
    .from("observations")
    .update(
      userId
        ? { assigned_to: userId, assigned_by: user.id, assigned_at: new Date().toISOString() }
        : { assigned_to: null, assigned_by: null, assigned_at: null }
    )
    .eq("id", id)
    .eq("kind", "plan");

  // A red job handed to somebody else reaches their phone now (lib/push.ts). Not your own —
  // you are looking at it — and not a Soon or Has-time: those wait for the handover digest.
  if (userId && userId !== user.id) {
    const { data: job } = await supabase.from("observations").select("label, value_text, urgency, graded_at, recorded_at").eq("id", id).maybeSingle();
    if (job && effectiveUrgency(job).urgency === "red") {
      await sendPushTo([userId], assignedRedJob(job.value_text ?? job.label, patientId));
    }
  }

  revalidatePath(`/patients/${patientId}`);
  revalidatePath("/todo");
  revalidatePath("/handover");
}

/** Tick a job off. The plan itself is kept — only its done state changes. */
export async function completeTask(formData: FormData) {
  await setTaskDone(formData, true);
}

/** Put it back on the list, for when something was ticked in error. */
export async function reopenTask(formData: FormData) {
  await setTaskDone(formData, false);
}

/**
 * One tap on a routine round.
 *
 * Fills every un-covered core checklist item with its "normal" wording (0056_normal_phrase)
 * as a confirmed observation, and — when nothing on today's record reads as concerning — a
 * plain "No fresh complaints" and "Satisfactory" assessment. The resident is asserting these
 * deliberately, the same standing as ticking a box, and the note screen shows exactly what
 * was written. Anything already recorded today is left untouched; anything with no "normal"
 * phrase (post-op day, plan, a diagnosis) is skipped.
 */
const ROUTINE_OBS_KINDS = new Set(["vital", "exam", "drain", "intake_output", "lab", "note"]);
const ROUTINE_SKIP_KINDS = new Set([
  "plan",
  "diagnosis",
  "day_number",
  "medication",
  "pac_status",
  "procedure_done",
  "planned_procedure",
]);

export async function markRoutineRound(
  patientId: string
): Promise<{ ok: boolean; filled: number; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, filled: 0, error: "Not signed in." };

  const { data: patient } = await supabase
    .from("current_patients")
    .select("id, post_op_day, admission_day, surgery_date, admitted_on, template_family, template_variant")
    .eq("id", patientId)
    .maybeSingle();
  if (!patient) return { ok: false, filled: 0, error: "Patient not found." };

  const template = await getTemplateForPatient(patient);
  if (!template) {
    return { ok: false, filled: 0, error: "This patient has no checklist to fill from." };
  }

  const { data: obsRows } = await supabase
    .from("observations")
    .select("kind, label, value_text, recorded_at, urgency")
    .eq("patient_id", patientId)
    .order("recorded_at", { ascending: false });
  const observations = (obsRows ?? []) as {
    kind: string;
    label: string;
    value_text: string | null;
    recorded_at: string;
    urgency: string | null;
  }[];

  const knownDay = patient.post_op_day ?? patient.admission_day ?? null;
  const matched = matchTemplate(template, observations, {
    knownDay,
    surgeryDate: patient.surgery_date,
    admittedOn: patient.admitted_on,
  });

  const toFill = matched.filter(
    (m) =>
      m.item.normal_phrase &&
      (m.missing || m.pertinentNegative) &&
      !ROUTINE_SKIP_KINDS.has(m.item.kind)
  );

  const today = istDayKey(new Date().toISOString());
  const recordedTodayLabels = new Set(
    observations
      .filter((o) => istDayKey(o.recorded_at) === today)
      .map((o) => o.label.toLowerCase().trim())
  );
  const concerning = observations.some(
    (o) => o.urgency === "red" || CONCERNING_RE.test(`${o.label} ${o.value_text ?? ""}`)
  );

  const now = new Date().toISOString();
  const rows: {
    entry_id: string;
    patient_id: string;
    kind: string;
    label: string;
    value_text: string;
    source_quote: string;
    needs_confirmation: boolean;
    confirmed_at: string;
    confirmed_by: string;
  }[] = [];

  const { data: entry } = await supabase
    .from("entries")
    .insert({ patient_id: patientId, author_id: user.id, source: "manual", transcript: "Routine round" })
    .select("id")
    .single();
  if (!entry) return { ok: false, filled: 0, error: "Could not open today's round." };

  const push = (kind: string, label: string, text: string) =>
    rows.push({
      entry_id: entry.id,
      patient_id: patientId,
      kind,
      label,
      value_text: text,
      source_quote: "Routine round",
      needs_confirmation: false,
      confirmed_at: now,
      confirmed_by: user.id,
    });

  for (const m of toFill) {
    const kind = ROUTINE_OBS_KINDS.has(m.item.kind)
      ? m.item.kind
      : m.item.soap_section === "subjective"
        ? "note"
        : "exam";
    push(kind, m.item.label, m.item.normal_phrase as string);
  }

  if (!concerning) {
    if (!recordedTodayLabels.has("complaints")) push("note", "complaints", "No fresh complaints");
    if (!recordedTodayLabels.has("assessment")) push("note", "assessment", "Satisfactory");
  }

  if (rows.length === 0) {
    await supabase.from("entries").delete().eq("id", entry.id);
    return { ok: true, filled: 0 };
  }

  const { error } = await supabase.from("observations").insert(rows);
  if (error) {
    await supabase.from("entries").delete().eq("id", entry.id);
    return { ok: false, filled: 0, error: error.message };
  }

  revalidateEverywhere(patientId);
  return { ok: true, filled: rows.length };
}

async function setTaskDone(formData: FormData, done: boolean) {
  const id = String(formData.get("observation_id") ?? "");
  const patientId = String(formData.get("patient_id") ?? "");
  if (!id) return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  await supabase
    .from("observations")
    .update(
      done
        ? { done_at: new Date().toISOString(), done_by: user.id }
        : { done_at: null, done_by: null }
    )
    .eq("id", id);

  revalidatePath(`/patients/${patientId}`);
  revalidatePath("/todo");
  revalidatePath("/handover"); // handover's open/done split reads done_at the same way
  revalidatePath("/ward"); // open_task_count on the ward list
  // Not "/": task completion never changes a patient's location or count.
}

/**
 * The PAC dropdown. One tap is the resident saying the verdict, so it is stored the same way a
 * spoken one is — a manual entry whose transcript is the words, and a confirmed pac_status row
 * quoting them. Unfit or not done puts one "Get PAC" job on the to-do list (never a second while
 * one is open); fit ticks that job off.
 */
const PAC_CHOICES = {
  fit: { word: "Fit", verdict: "fit" },
  unfit: { word: "Unfit", verdict: "unfit" },
  not_done: { word: "Not done", verdict: "pending" },
} as const;

export async function setPacVerdict(patientId: string, choice: keyof typeof PAC_CHOICES) {
  const pick = PAC_CHOICES[choice];
  if (!pick) return;

  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  const transcript = `PAC ${pick.word}`;
  const now = new Date().toISOString();
  const { data: entry } = await supabase
    .from("entries")
    .insert({ patient_id: patientId, author_id: user.id, source: "manual", transcript })
    .select("id")
    .single();
  if (!entry) return;

  const confirmed = { needs_confirmation: false, confirmed_at: now, confirmed_by: user.id };
  const rows: Record<string, unknown>[] = [
    {
      entry_id: entry.id,
      patient_id: patientId,
      kind: "pac_status",
      label: "PAC",
      value_text: pick.word,
      pac_verdict: pick.verdict,
      source_quote: transcript,
      ...confirmed,
    },
  ];

  const { data: openGetPac } = await supabase
    .from("observations")
    .select("id")
    .eq("patient_id", patientId)
    .eq("kind", "plan")
    .eq("label", "Get PAC")
    .is("done_at", null);

  if (choice === "fit") {
    if (openGetPac?.length) {
      await supabase
        .from("observations")
        .update({ done_at: now, done_by: user.id })
        .in("id", openGetPac.map((o) => o.id));
    }
  } else if (!openGetPac?.length) {
    rows.push({
      entry_id: entry.id,
      patient_id: patientId,
      kind: "plan",
      label: "Get PAC",
      value_text: "Get PAC",
      task_open: true,
      source_quote: transcript,
      ...confirmed,
    });
  }

  await supabase.from("observations").insert(rows);
  revalidateEverywhere(patientId);
}

/** Swipe-to-delete on a to-do. Every id of the job (its repeats too), plans only. */
export async function deleteTasks(patientId: string, ids: string[]) {
  if (ids.length === 0) return;
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  await supabase.from("observations").delete().eq("patient_id", patientId).eq("kind", "plan").in("id", ids);
  revalidateEverywhere(patientId);
}

/**
 * Change when an entry was seen — the "Seen" chip on the timeline and the case history. Moves
 * the entry and every value from it to that time (so they land on that day's note and day
 * count), and keeps when it was really entered: processed_at is filled with the original time
 * the first time it is moved, and never overwritten after.
 */
export async function setEntrySeenAt(entryId: string, seenAt: string): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in." };

  const t = Date.parse(seenAt);
  const now = Date.now();
  if (!Number.isFinite(t)) return { ok: false, error: "That isn't a date and time." };
  if (t > now + 60_000) return { ok: false, error: "That time hasn't happened yet." };
  if (t < now - SEEN_MAX_DAYS * 864e5) return { ok: false, error: `Pick a time in the last ${SEEN_MAX_DAYS} days.` };
  const recorded_at = new Date(t).toISOString();

  const { data: entry } = await supabase
    .from("entries")
    .select("id, patient_id, recorded_at, processed_at")
    .eq("id", entryId)
    .maybeSingle();
  if (!entry) return { ok: false, error: "Entry not found." };

  const { error } = await supabase
    .from("entries")
    .update({ recorded_at, processed_at: entry.processed_at ?? entry.recorded_at })
    .eq("id", entryId);
  if (error) return { ok: false, error: "Couldn't change the time. Try again." };
  const { error: obsError } = await supabase.from("observations").update({ recorded_at }).eq("entry_id", entryId);
  if (obsError) return { ok: false, error: "Moved the entry, but not all its values. Try again." };

  revalidatePatient(entry.patient_id as string, `/patients/${entry.patient_id}/note`, `/patients/${entry.patient_id}/case-history`);
  return { ok: true };
}
