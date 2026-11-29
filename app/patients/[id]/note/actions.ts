"use server";

import { cookies } from "next/headers";
import { ANTIBIOTIC_DAY_COOKIE, antibioticKey, isCourse, readDayPosition, type AntibioticDayPosition } from "@/lib/antibiotics";
import { istDate } from "@/lib/urgency";
import { createClient, type Supa } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { revalidatePatient } from "@/lib/revalidate";
import { istDayKey } from "@/lib/patient-state";
import { getWardSpecialtyStored } from "@/lib/ward";
import { getSpecialtyPack } from "@/lib/specialty";
import { progressNoteConfigFor } from "@/lib/progress-note-config";

/**
 * Writes from the daily progress-note workspace.
 *
 * Everything lands in the same `entries` / `observations` a voice round writes to — no separate
 * draft. Each card owns its line of today's sheet: leaving a changed card rewrites that line's
 * observations for TODAY (IST), seeded from those same observations so nothing is lost. The
 * printed sheet (/note) reads today's observations unchanged.
 */

const revalidateEverywhere = (patientId: string) =>
  revalidatePatient(patientId, `/patients/${patientId}/note`, `/patients/${patientId}/note/build`);

const todayKey = () => istDayKey(new Date().toISOString());

type DeletedRow = { value_text: string | null; needs_confirmation: boolean; confirmed_at: string | null };

/** The texts among rows just deleted that were still awaiting confirmation. A card rewrites its
 *  whole line, so a value saved back word-for-word keeps its amber state — editing one field
 *  confirms what the resident typed, not the untouched values beside it. */
const stillPending = (rows: DeletedRow[] | null) =>
  new Set((rows ?? []).filter((r) => r.needs_confirmation && !r.confirmed_at).map((r) => (r.value_text ?? "").trim()));

function confirmation(pending: boolean, userId: string, now: string) {
  return pending
    ? { needs_confirmation: true, confirmed_at: null, confirmed_by: null }
    : { needs_confirmation: false, confirmed_at: now, confirmed_by: userId };
}

/** Non-case-history entry ids for this patient whose round falls on today (IST). */
async function todayEntryIds(supabase: Supa, patientId: string): Promise<string[]> {
  const since = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const { data } = await supabase
    .from("entries")
    .select("id, recorded_at, is_case_history")
    .eq("patient_id", patientId)
    .gte("recorded_at", since);
  return (data ?? [])
    .filter((e) => !e.is_case_history && istDayKey(e.recorded_at as string) === todayKey())
    .map((e) => e.id as string);
}

/** Today's own manual entry for the note workspace, created the first time it is needed. */
async function todayManualEntryId(supabase: Supa, patientId: string, userId: string): Promise<string | null> {
  const ids = await todayEntryIds(supabase, patientId);
  if (ids.length) {
    const { data: manual } = await supabase
      .from("entries")
      .select("id, source")
      .in("id", ids)
      .eq("source", "manual")
      .limit(1)
      .maybeSingle();
    if (manual?.id) return manual.id as string;
  }
  const { data: created } = await supabase
    .from("entries")
    .insert({ patient_id: patientId, author_id: userId, source: "manual", transcript: "Today's note" })
    .select("id")
    .single();
  return (created?.id as string | undefined) ?? null;
}

async function rewriteToday(
  supabase: Supa,
  patientId: string,
  userId: string,
  label: string,
  kind: string,
  lines: string[],
  /** Filled by live dictation — any number in it stays amber until confirmed. */
  dictated = false
): Promise<string | null> {
  const clean = lines.map((l) => l.trim()).filter(Boolean);
  const ids = await todayEntryIds(supabase, patientId);
  let keep = new Set<string>();
  if (ids.length) {
    const { data, error } = await supabase
      .from("observations")
      .delete()
      .eq("patient_id", patientId)
      .in("entry_id", ids)
      .ilike("label", label)
      .select("value_text, needs_confirmation, confirmed_at");
    if (error) return error.message;
    keep = stillPending(data);
  }
  if (clean.length) {
    const entryId = await todayManualEntryId(supabase, patientId, userId);
    if (!entryId) return "Could not open today's note.";
    const now = new Date().toISOString();
    const { error } = await supabase.from("observations").insert(
      clean.map((text) => ({
        entry_id: entryId,
        patient_id: patientId,
        kind,
        label,
        value_text: text,
        source_quote: text,
        ...confirmation(keep.has(text) || (dictated && /\d/.test(text)), userId, now),
      }))
    );
    if (error) return error.message;
  }
  return null;
}

/** Rewrite one line of today's sheet from what its card holds. */
export async function replaceTodayNoteSection(
  patientId: string,
  label: string,
  kind: "note" | "exam" | "vital" | "plan",
  lines: string[],
  dictated = false
): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in." };
  const err = await rewriteToday(supabase, patientId, user.id, label, kind, lines, dictated);
  if (err) return { ok: false, error: err };
  revalidateEverywhere(patientId);
  return { ok: true };
}

/** Rewrite several vitals / exam signs of today's sheet at once. */
export async function replaceTodayNoteExam(
  patientId: string,
  entries: { label: string; kind: "exam" | "vital"; value: string | null; dictated?: boolean }[]
): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in." };
  for (const e of entries) {
    const err = await rewriteToday(supabase, patientId, user.id, e.label, e.kind, e.value ? [e.value] : [], e.dictated);
    if (err) return { ok: false, error: err };
  }
  revalidateEverywhere(patientId);
  return { ok: true };
}

/**
 * The Vitals card, written as ONE insert so every field shares a `recorded_at`.
 *
 * The ward screen's "latest vitals" (ward_screen RPC) keys off an exact `max(recorded_at)` for
 * the patient's vital observations — so vitals split across even a few milliseconds would show
 * only the last field there. Deleting per label keeps the old semantics (a voice-recorded vital
 * today is still replaced by the card); only the insert is batched.
 */
export async function replaceTodayNoteVitals(
  patientId: string,
  entries: { label: string; value: string | null }[],
  /** Dictated rather than typed — every reading stays amber until confirmed. */
  dictated = false
): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in." };

  const ids = await todayEntryIds(supabase, patientId);
  const keep = new Set<string>();
  if (ids.length) {
    for (const e of entries) {
      const { data, error } = await supabase
        .from("observations")
        .delete()
        .eq("patient_id", patientId)
        .in("entry_id", ids)
        .ilike("label", e.label)
        .select("value_text, needs_confirmation, confirmed_at");
      if (error) return { ok: false, error: error.message };
      stillPending(data).forEach((t) => keep.add(`${e.label}\n${t}`));
    }
  }

  const clean = entries
    .map((e) => ({ label: e.label, value: (e.value ?? "").trim() }))
    .filter((e) => e.value);
  if (clean.length) {
    const entryId = await todayManualEntryId(supabase, patientId, user.id);
    if (!entryId) return { ok: false, error: "Could not open today's note." };
    const now = new Date().toISOString();
    const { error } = await supabase.from("observations").insert(
      clean.map((e) => ({
        entry_id: entryId,
        patient_id: patientId,
        kind: "vital",
        label: e.label,
        value_text: e.value,
        source_quote: e.value,
        ...confirmation(dictated || keep.has(`${e.label}\n${e.value}`), user.id, now),
      }))
    );
    if (error) return { ok: false, error: error.message };
  }
  revalidateEverywhere(patientId);
  return { ok: true };
}

/**
 * Replace the patient's active medication list with what the Medications card holds.
 *
 * Unlike the other lines, medications are a STANDING list — lib/progress-note.ts carries them
 * forward until a change is recorded. So the card seeds from the full current list and owns it
 * outright: every `medication` observation is cleared and the list rewritten fresh, on today's
 * entry, so the sheet always shows what the patient is actually on right now. The photographed
 * drug chart stays as evidence under "As recorded".
 */
export async function replaceActiveMedications(
  patientId: string,
  lines: string[],
  /** Lines that came from live dictation — amber until confirmed, like a preset's dose. */
  dictated: string[] = [],
  /** Antibiotic course starts set on the card (Day − / +), by antibioticKey. */
  startedOn: Record<string, string> = {}
): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in." };

  const clean = lines.map((l) => l.trim()).filter(Boolean);

  // Read the starts before the rows go: the rewrite below would otherwise reset every course to
  // Day 1. Tolerates a database without 0110 (no started_on column yet).
  const { data: prior } = await supabase
    .from("observations")
    .select("label, value_text, started_on")
    .eq("patient_id", patientId)
    .eq("kind", "medication");
  const carried = new Map<string, string>();
  for (const r of (prior ?? []) as { label: string; value_text: string | null; started_on: string | null }[])
    if (r.started_on) carried.set(antibioticKey(r.value_text ?? r.label), r.started_on);

  const { data: old, error: delErr } = await supabase
    .from("observations")
    .delete()
    .eq("patient_id", patientId)
    .eq("kind", "medication")
    .select("value_text, needs_confirmation, confirmed_at");
  if (delErr) return { ok: false, error: delErr.message };
  // Only what was dictated stays amber: a tapped preset or a typed line is the resident's own
  // entry. A line already awaiting confirmation keeps that state when saved back unchanged.
  const keep = stillPending(old);
  const today = istDate(new Date().toISOString());
  const startOf = (text: string) =>
    isCourse(text) ? (startedOn[antibioticKey(text)] ?? carried.get(antibioticKey(text)) ?? today) : null;

  if (clean.length) {
    const entryId = await todayManualEntryId(supabase, patientId, user.id);
    if (!entryId) return { ok: false, error: "Could not open today's note." };
    const now = new Date().toISOString();
    const rows = clean.map((text) => ({
      entry_id: entryId,
      patient_id: patientId,
      kind: "medication",
      // The drug name up to the first digit / comma is enough for the note's per-drug dedup.
      label: (text.split(/[,0-9]/)[0] || text).trim().slice(0, 60) || text.slice(0, 60),
      value_text: text,
      source_quote: text,
      started_on: startOf(text),
      ...confirmation(keep.has(text) || dictated.includes(text), user.id, now),
    }));
    let { error } = await supabase.from("observations").insert(rows);
    // A database without 0110: the list still saves, only without course days.
    if (error && /started_on/.test(error.message))
      ({ error } = await supabase.from("observations").insert(rows.map((r) => ({ ...r, started_on: undefined }))));
    if (error) return { ok: false, error: error.message };
  }

  revalidateEverywhere(patientId);
  return { ok: true };
}

/** Apply the AI-compiled note — rewrite the prose lines and the plan from the proposal. */
export async function applyCompiledNote(
  patientId: string,
  compiled: {
    fields: Record<string, string>;
    plan: string[];
  }
): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in." };

  // Which exam lines exist is decided here from the patient's own ward, never taken from the
  // client — a field the department does not have is simply not written.
  const { data: patient } = await supabase.from("current_patients").select("ward_id").eq("id", patientId).maybeSingle();
  if (!patient) return { ok: false, error: "Patient not found." };
  const config = progressNoteConfigFor(getSpecialtyPack(await getWardSpecialtyStored(patient.ward_id)).key);

  const field = (k: string) => String(compiled.fields[k] ?? "").trim();
  const map: [string, string, string][] = [
    ["complaints", "note", field("complaints")],
    ["sensorium", "exam", field("sensorium")],
    ...config.examSections.map((s): [string, string, string] => [s.label, "exam", field(s.id)]),
    ["assessment", "note", field("assessment")],
  ];
  // Approved wording, but AI-written: any line carrying a number (a value, a dose) saves amber,
  // the same as a "Same as yesterday" fill — numbers and doses stay unconfirmed until confirmed.
  for (const [label, kind, text] of map) {
    const err = await rewriteToday(supabase, patientId, user.id, label, kind, text ? [text] : [], true);
    if (err) return { ok: false, error: err };
  }
  const perr = await rewriteToday(supabase, patientId, user.id, "plan", "plan", compiled.plan, true);
  if (perr) return { ok: false, error: perr };

  revalidateEverywhere(patientId);
  return { ok: true };
}

/** Where an antibiotic's "Day N" goes on the drug list — remembered on this device for a year. */
export async function setAntibioticDayPosition(v: AntibioticDayPosition): Promise<void> {
  (await cookies()).set(ANTIBIOTIC_DAY_COOKIE, readDayPosition(v), { path: "/", maxAge: 31_536_000, sameSite: "lax" });
}

/** When today's round was actually seen, as the resident sets it on the print page (patch 0121).
 *  Kept on today's manual entry beside its real recorded_at; null clears it back to "print time". */
export async function setNoteSeenAt(patientId: string, seenAt: string | null): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return { ok: false, error: "Not signed in." };
  if (seenAt !== null && Number.isNaN(Date.parse(seenAt))) return { ok: false, error: "That isn't a date and time." };

  const entryId = await todayManualEntryId(supabase, patientId, user.id);
  if (!entryId) return { ok: false, error: "Could not open today's note." };
  const { error } = await supabase.from("entries").update({ note_seen_at: seenAt }).eq("id", entryId);
  if (error) return { ok: false, error: "Couldn't save the time. Try again." };

  revalidateEverywhere(patientId);
  return { ok: true };
}
