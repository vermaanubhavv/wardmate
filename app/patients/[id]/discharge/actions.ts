"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { searchFormulary } from "@/lib/formulary";
import type { DischargeSectionId } from "@/lib/discharge-entities";
import {
  writeDischargeSection,
  writeDischargeNotRecorded,
  approveDischargeSection,
  finaliseDischargeSummary,
  reopenDischargeSummary,
  resetDischargeSummary,
  proofreadDischarge,
} from "@/lib/discharge-store";
import type { DischargeCheck } from "@/lib/discharge-checks";

/**
 * Save one reviewed section of the discharge summary.
 *
 * The value is already in the section's own shape (see lib/discharge-entities.ts) — the client
 * holds the whole draft and sends back the section the resident just changed. Nothing here
 * interprets it; storage is exactly what the workspace showed.
 *
 * `revalidate` is false for the autosave while the resident types: any revalidatePath makes
 * Next re-render the current page (the whole discharge context) into the action's response,
 * and the workspace keeps its own draft and ignores it. The workspace revalidates once on the
 * way out instead (revalidateDischargeAction), so other pages and a return visit read fresh.
 */
export async function saveDischargeSection(
  patientId: string,
  sectionId: DischargeSectionId,
  value: unknown,
  revalidate = true,
  summary?: string
): Promise<{ ok: boolean; error?: string }> {
  const result = await writeDischargeSection(patientId, sectionId, value, summary);
  if (result.ok && revalidate) revalidatePath(`/patients/${patientId}/discharge`);
  return result;
}

/** Mark a section as positively having nothing to list (or clear it) — patch 0113. */
export async function setDischargeNotRecordedAction(
  patientId: string,
  sections: DischargeSectionId[],
  summary?: string
): Promise<{ ok: boolean; error?: string }> {
  return writeDischargeNotRecorded(patientId, sections, summary);
}

/** The workspace's one revalidation after quiet autosaves — see saveDischargeSection. */
export async function revalidateDischargeAction(patientId: string): Promise<void> {
  revalidatePath(`/patients/${patientId}/discharge`);
}

/** Approve an AI-written section — it cannot be part of a finalised summary until this happens. */
export async function approveDischargeSectionAction(
  patientId: string,
  sectionId: "clinicalCourse" | "indication" | "relevantInvestigations",
  summary?: string
): Promise<{ ok: boolean; error?: string }> {
  const result = await approveDischargeSection(patientId, sectionId, summary);
  if (result.ok) revalidatePath(`/patients/${patientId}/discharge`);
  return result;
}

/** Finalise. Refuses — with the blocking list — while any high-priority check is unmet. */
export async function finaliseDischargeAction(
  patientId: string,
  summary?: string
): Promise<{ ok: boolean; blocking?: DischargeCheck[]; error?: string }> {
  const result = await finaliseDischargeSummary(patientId, summary);
  if (result.ok) revalidatePath(`/patients/${patientId}/discharge`);
  return result;
}

/** Sonnet's proofread, run when the print sheet opens — lib/discharge-store.ts proofreadDischarge. */
export async function proofreadDischargeAction(patientId: string, summary?: string): Promise<{ changed: boolean }> {
  const result = await proofreadDischarge(patientId, summary);
  if (result.changed) revalidatePath(`/patients/${patientId}/discharge`);
  return result;
}

export async function reopenDischargeAction(patientId: string, summary?: string): Promise<{ ok: boolean; error?: string }> {
  const result = await reopenDischargeSummary(patientId, summary);
  if (result.ok) revalidatePath(`/patients/${patientId}/discharge`);
  return result;
}

export async function resetDischargeAction(patientId: string, summary?: string): Promise<{ ok: boolean; error?: string }> {
  const result = await resetDischargeSummary(patientId, summary);
  if (result.ok) revalidatePath(`/patients/${patientId}/discharge`);
  return result;
}

/**
 * Look up candidate formulary entries for a drug, for a clinician to choose between.
 *
 * Returns candidates and nothing else — no "best" one, no auto-selection, not even a
 * highlighted suggestion. See lib/formulary.ts for the measured reason: on this hospital's real
 * formulary, nearest-text matching picks a combination product over the plain drug most of the
 * time, and the wrong one reads perfectly plausibly on a discharge summary.
 */
export async function findFormularyOptions(wardId: string, query: string): Promise<string[]> {
  if (!wardId || !query.trim()) return [];
  return searchFormulary(wardId, query);
}

/**
 * Remember that this drug means this formulary entry, for this ward.
 *
 * Written only from a clinician's own tap on a named entry. Upserted on (ward, drug) so
 * correcting a mapping later replaces it rather than leaving two.
 */
export async function confirmFormularyMapping(formData: FormData) {
  const supabase = await createClient();
  const user = await getUser();
  if (!user) return;

  const wardId = String(formData.get("ward_id") ?? "");
  const patientId = String(formData.get("patient_id") ?? "");
  const key = String(formData.get("drug_key") ?? "").trim();
  const itemText = String(formData.get("item_text") ?? "").trim();
  if (!wardId || !key || !itemText) return;

  await supabase
    .from("medication_formulary_map")
    .upsert(
      { ward_id: wardId, drug_key: key, item_text: itemText, confirmed_by: user.id, confirmed_at: new Date().toISOString() },
      { onConflict: "ward_id,drug_key" }
    );

  if (patientId) revalidatePath(`/patients/${patientId}/discharge`);
}

/** Undo a mapping — whoever spots that a drug is linked to the wrong entry can clear it,
 *  not only whoever first confirmed it. */
export async function clearFormularyMapping(formData: FormData) {
  const supabase = await createClient();
  const wardId = String(formData.get("ward_id") ?? "");
  const patientId = String(formData.get("patient_id") ?? "");
  const key = String(formData.get("drug_key") ?? "").trim();
  if (!wardId || !key) return;

  await supabase
    .from("medication_formulary_map")
    .delete()
    .eq("ward_id", wardId)
    .eq("drug_key", key);

  if (patientId) revalidatePath(`/patients/${patientId}/discharge`);
}
