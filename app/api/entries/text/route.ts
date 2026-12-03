import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { extractObservations } from "@/lib/extract";
import { getTemplateForPatient } from "@/lib/templates";
import { getPublishedProtocolContext } from "@/lib/protocols";
import { ENTRY_PATIENT_COLUMNS, storeExtractedEntry } from "@/lib/store-entry";
import { entryTimes } from "@/lib/late-dictation";
import { getWardPack } from "@/lib/ward";

/**
 * Typed note in, stored observations out — the voice route with the speech step removed.
 *
 * Everything downstream is shared with speech, including the check that every value's quote
 * is a verbatim span of the source. Against typed text that check is if anything stricter,
 * since there is no transcription error to absorb. Typing is a different input, not a
 * different set of rules.
 */
export async function POST(request: Request) {
  const supabase = await createClient();

  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  const body = await request.json().catch(() => null);
  const patientId = String(body?.patient_id ?? "");
  const text = String(body?.text ?? "").trim();
  const times = entryTimes(body?.recorded_at);

  if (!patientId) return NextResponse.json({ error: "No patient." }, { status: 400 });
  if (!text) return NextResponse.json({ error: "Nothing was typed." }, { status: 400 });
  if (text.length > 5000) {
    return NextResponse.json({ error: "That note is too long." }, { status: 413 });
  }

  const { data: patient } = await supabase
    .from("current_patients")
    .select(ENTRY_PATIENT_COLUMNS)
    .eq("id", patientId)
    .maybeSingle();

  if (!patient) return NextResponse.json({ error: "Patient not found." }, { status: 404 });

  // Independent reads, sent together.
  const [pack, template, protocols] = await Promise.all([
    getWardPack(patient.ward_id),
    getTemplateForPatient(patient),
    getPublishedProtocolContext(),
  ]);
  const expectedLabels = template?.items.map((i) => i.label) ?? [];

  let extraction;
  try {
    extraction = await extractObservations(text, expectedLabels, protocols, pack.key, { name: patient.display_name, bed: patient.bed });
  } catch (e) {
    // Keep the note even when structuring fails — the words are the evidence.
    const { data: entry } = await supabase
      .from("entries")
      .insert({
        patient_id: patientId,
        author_id: user.id,
        source: "manual",
        transcript: text,
        extraction_error: e instanceof Error ? e.message : String(e),
        ...times,
      })
      .select("id")
      .single();

    return NextResponse.json({
      entry_id: entry?.id ?? null,
      observations: [],
      error: "Saved your note, but could not structure it.",
    });
  }

  const entryId = await storeExtractedEntry(supabase, {
    patientId,
    authorId: user.id,
    patient,
    pack,
    extraction,
    row: {
      source: "manual",
      transcript: text,
      extraction_model: extraction.model,
      matched_protocol_ids: extraction.matchedProtocolIds,
      ...times,
    },
    observationOpts: { verb: "wrote" },
  });
  if (entryId instanceof Response) return entryId;

  return NextResponse.json({
    entry_id: entryId,
    observations: extraction.observations,
    discarded: extraction.rejected.length,
  });
}
