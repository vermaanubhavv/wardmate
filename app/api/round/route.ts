import { NextResponse } from "next/server";
import { plainAiError } from "@/lib/ai-error";
import { createClient } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { STT_MODEL, STT_PROVIDER, transcribe } from "@/lib/stt";
import { deriveWardDictationContext } from "@/lib/transcription/patient-context";
import { getDeepgramKeyterms } from "@/lib/transcription/selectMedicalKeyterms";
import { correctTranscript } from "@/lib/glossary";
import { buildRoundDraft } from "@/lib/round-draft";
import { insertBedMarks, parseBedMarks } from "@/lib/bed-marks";
import { getCurrentWard, getActivePatients, getWardPack } from "@/lib/ward";
import { readReceipt, saveReceipt } from "@/lib/dictation-receipt";
import { tagRequest, log } from "@/lib/observability";
import { entryTimes } from "@/lib/late-dictation";

/**
 * A whole round, dictated in one go. Produces a DRAFT and writes nothing to any patient.
 *
 * The split into beds happens here so the review screen has something to show, but no entry,
 * no observation and no patient exists until the resident has seen which patient each
 * instruction landed on and approved it.
 */
export async function POST(request: Request) {
  const supabase = await createClient();

  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  const { ward } = await getCurrentWard();
  if (!ward) return NextResponse.json({ error: "No ward found." }, { status: 404 });

  tagRequest({ "wardmate.route": "round", "ward.id": ward.id });

  const form = await request.formData();
  const audio = form.get("audio");
  const typed = String(form.get("text") ?? "").trim();
  const clientUuid = String(form.get("client_uuid") ?? "") || null;

  if (!(audio instanceof Blob) || audio.size === 0) {
    if (!typed) return NextResponse.json({ error: "Nothing was recorded." }, { status: 400 });
  }

  // Already split this exact recording into a draft (a retry, or a duplicate from the offline
  // queue): hand back the same draft rather than paying to build a second one.
  const prior = await readReceipt(supabase, clientUuid, user.id);
  if (prior) return NextResponse.json(prior);

  // 1. Speech to text, unless it was typed.
  // The ward's active patients — needed now for the Deepgram keyterms (every bed's diagnosis
  // and operation), and again below to split the transcript by bed.
  const [{ patients }, pack] = await Promise.all([getActivePatients(ward.id), getWardPack(ward.id)]);

  let transcript = typed;
  let spoken = false;

  if (!transcript && audio instanceof Blob) {
    try {
      const keyterms = getDeepgramKeyterms(
        deriveWardDictationContext(patients, pack.lexiconSpecialty)
      );
      const result = await transcribe(audio, keyterms);
      spoken = true;
      // The beds the resident pinned while speaking, written in as "Bed 12." at each tap so the
      // split below treats them as if they had been said. No marks, or no word timings: the
      // transcript is exactly what the engine returned, as before.
      const marks = parseBedMarks(form.get("bed_marks"), new Set(patients.map((p) => p.bed)));
      const heard =
        marks.length > 0 && result.words?.length ? insertBedMarks(result.words, marks) : result.text;
      // Only what the engine heard. `typed` above is the resident's own writing and is left
      // exactly as they wrote it — this fixes mishearings, not people.
      transcript = (await correctTranscript(heard, pack)).text;
    } catch (e) {
      return NextResponse.json(
        { error: plainAiError(e) },
        { status: 502 }
      );
    }
  }

  if (!transcript.trim()) {
    return NextResponse.json(
      { error: "Nothing was heard. Tap to record, speak, then tap again to stop." },
      { status: 422 }
    );
  }

  // 2. Split it by bed. The ward's own bed labels go along so "bed 1" is recognised the way
  // this unit writes beds — never so a bed nobody mentioned can acquire instructions.
  let read;
  try {
    read = await buildRoundDraft(transcript, patients, pack);
  } catch (e) {
    return NextResponse.json(
      { error: plainAiError(e) },
      { status: 502 }
    );
  }

  // No bed recognised is NOT a failure to throw away: a 4xx makes the client delete the audio,
  // and this used to lose whole rounds to a bed said the "wrong" way (or a ward with no
  // patients yet). The draft is kept with no segments; the review screen shows the words and
  // lets the resident file them to one patient or discard them.

  // 3. Keep the audio, so a disputed segment can be listened to again.
  let audioPath: string | null = null;
  if (audio instanceof Blob && audio.size > 0) {
    const path = `round/${ward.id}/${crypto.randomUUID()}.webm`;
    const { error: uploadError } = await supabase.storage
      .from("evidence")
      .upload(path, audio, { contentType: audio.type || "audio/webm" });
    if (!uploadError) audioPath = path;
  }

  const draftRow = {
    ward_id: ward.id,
    author_id: user.id,
    transcript,
    audio_path: audioPath,
    stt_provider: spoken ? STT_PROVIDER : null,
    stt_model: spoken ? STT_MODEL : null,
    raw: read.raw as never,
    model: read.model,
  };
  // When the round was seen (the "Seen" chip). A database without 0122 still saves the draft,
  // filed later at the moment it was recorded instead.
  const seen = { recorded_at: entryTimes(form.get("recorded_at")).recorded_at };
  let ins = await supabase.from("round_dictations").insert({ ...draftRow, ...seen }).select("id").single();
  if (ins.error && /recorded_at/.test(ins.error.message))
    ins = await supabase.from("round_dictations").insert(draftRow).select("id").single();
  const { data: dictation, error } = ins;

  if (error || !dictation) {
    return NextResponse.json(
      { error: `Could not save: ${error?.message ?? "unknown error"}` },
      { status: 500 }
    );
  }

  const body = { dictation_id: dictation.id, segments: read.segments.length };
  await saveReceipt(supabase, clientUuid, user.id, "round", body);
  log.info("round draft built", {
    segments: read.segments.length,
    "stt.provider": spoken ? STT_PROVIDER : "typed",
    "transcript.chars": transcript.length,
    patients: patients.length,
  });
  return NextResponse.json(body);
}
