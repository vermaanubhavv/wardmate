import type { Supa } from "@/lib/supabase/server";
import { istDayKey } from "@/lib/patient-state";

/**
 * When today's round was seen, if the resident set it (patch 0121, on today's manual note
 * entry). Its own small query, and an error reads as "not set", so the note still works on a
 * database without the column.
 */
export async function getNoteSeenAt(supabase: Supa, patientId: string): Promise<string | null> {
  const today = istDayKey(new Date().toISOString());
  const { data } = await supabase
    .from("entries")
    .select("recorded_at, note_seen_at")
    .eq("patient_id", patientId)
    .not("note_seen_at", "is", null)
    .order("recorded_at", { ascending: false })
    .limit(5);
  return ((data ?? []) as { recorded_at: string; note_seen_at: string }[]).find((r) => istDayKey(r.recorded_at) === today)?.note_seen_at ?? null;
}
