import { brandDoc } from "@/app/print-font";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import { istDayKey, type Observation } from "@/lib/patient-state";
import { buildProgressNote, formatProgressNoteText } from "@/lib/progress-note";
import { syncPatientPathways } from "@/lib/scoring/store";
import { getScoreNoteLines } from "@/lib/scoring/read";
import { getWardFormats } from "@/lib/formats";
import { getWardLabRanges } from "@/lib/ward-lab-ranges";
import { getWardIsEsicFaridabad, getWardSpecialtyStored } from "@/lib/ward";
import { getSpecialtyPack } from "@/lib/specialty";
import { progressNoteConfigFor } from "@/lib/progress-note-config";
import { clockColumns, noteStatusLine } from "@/lib/specialty/clocks";
import type { DayCountPatient } from "@/lib/specialty/types";
import { getProcedureLabels, procedureFor } from "@/lib/templates";
import CopyNoteButton from "./copy-button";
import PrintButton from "./print-button";
import OverlayNote from "./overlay-note";
import SoapNote from "./soap-note";
import { renderNoteLine } from "./note-line";
import AntibioticDayToggle from "./antibiotic-day-toggle";
import SeenAtField from "./seen-at-field";
import { ANTIBIOTIC_DAY_COOKIE, readDayPosition } from "@/lib/antibiotics";
import { antibioticStarts } from "@/lib/antibiotic-starts";
import { BackBar } from "@/app/screen-header";

/**
 * Today's progress sheet, laid out the way the unit's own paper form is — see the ESIC form the
 * user photographed: letterhead, Name/UHID/Age/Sex, DOA/Unit/Bed/IPD, then Date & Time /
 * Observation / Investigation-Treatment-Management.
 *
 * Everything printed on it is either recorded fact or a blank line — the same rule
 * lib/discharge.ts follows, for the same reason. This is meant to be signed by hand and filed
 * as the day's real progress note, so the one thing worse than a blank field is a filled-in one
 * that was never actually said. The asterisk at the bottom exists because of that: an unsigned
 * printout is a draft, not a record, and it says so on the page itself.
 */
export default async function ProgressNotePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();

  const { data: patient } = await supabase
    .from("current_patients")
    .select(
      "id, ward_id, display_name, age_years, sex, bed, uhid_ip_no, mrd_no, primary_diagnosis, admitted_on, surgery_date, post_op_day, admission_day, management, procedure_text, template_family, template_variant"
    )
    .eq("id", id)
    .maybeSingle();

  if (!patient) notFound();

  // Clinical score line(s), computed by lib/scoring from recorded values only. Kept fresh
  // first, then read — the same "computed on read" pattern as the patient page. Both calls are
  // inert unless the scoring engine is enabled for this ward. Needs only the id, so it starts
  // now and runs alongside the batch below instead of after it; awaited further down, so an
  // error still reaches error.tsx (the catch only stops Node calling it unhandled meanwhile).
  const scoreLinesP = syncPatientPathways(id).then(() => getScoreNoteLines(id));
  scoreLinesP.catch(() => {});

  const specialtyP = getWardSpecialtyStored(patient.ward_id);
  const [{ data: wardRow }, { data: entriesData }, wardFormats, { data: profile }, procedures, wardRanges, isEsicFaridabad, specialty] =
    await Promise.all([
      supabase.from("wards").select("name").eq("id", patient.ward_id).maybeSingle(),
      supabase
        .from("entries")
        .select(
          "recorded_at, is_case_history, observations(id, kind, label, value_text, value_num, unit, source_quote, needs_confirmation, confirmed_at, conflict_note, done_at, urgency, graded_at, recorded_at, pac_verdict, ref_low, ref_high, ref_text)"
        )
        .eq("patient_id", id)
        // Newest first — buildProgressNote's "latest medication per drug" dedup relies on this
        // exact order, the same way derivePatientState does on the main patient page.
        .order("recorded_at", { ascending: false }),
      getWardFormats(patient.ward_id),
      // The rounding doctor's own department and name, for "Case seen by" and the SOAP sheet's
      // "Practitioner's name" line. Pinned by id: profiles_ward_read (0018) makes co-members'
      // profiles readable, so an unfiltered .maybeSingle() throws on a shared unit. getUser() is
      // request-cached.
      getUser().then((u) =>
        supabase.from("profiles").select("department, display_name").eq("id", u?.id ?? "").maybeSingle()
      ),
      // This unit's own checklist names, so an operative unit's operations print by name.
      specialtyP.then(getProcedureLabels),
      // This ward's own learned lab ranges, for judging a deranged result that has no printed
      // range of its own — see lib/ward-lab-ranges.ts, same source Current progress reads.
      getWardLabRanges(patient.ward_id),
      // Which printable layout this ward gets — see lib/ward.ts.
      getWardIsEsicFaridabad(patient.ward_id),
      // Which department's exam lines the sheet carries — see lib/progress-note-config.ts.
      specialtyP,
    ]);

  // The unit's own uploaded progress-note form, with its fields detected — see
  // lib/read-form-layout.ts. Used only when there is both an image to overlay onto AND at
  // least one box found on it; anything less falls back to the plain layout below rather than
  // printing text against a blank page with nothing found on it.
  const notesFormat = wardFormats.get("notes");
  const overlayZones = (notesFormat?.layout ?? []).filter((z) => z.role !== "signature");
  const canOverlay = Boolean(notesFormat?.url) && overlayZones.length > 0;

  const entries = (entriesData ?? []) as unknown as {
    recorded_at: string;
    is_case_history: boolean;
    observations: Observation[];
  }[];
  const todayKey = istDayKey(new Date().toISOString());

  // Diagnosis fallback the same way the patient page does: the structured field first, then
  // whatever the case history itself named.
  const caseHistoryDiagnosis = entries
    .filter((e) => e.is_case_history)
    .flatMap((e) => e.observations)
    .find((o) => o.kind === "diagnosis");
  const diagnosis = patient.primary_diagnosis ?? caseHistoryDiagnosis?.value_text ?? null;

  // Only today's round — see lib/progress-note.ts for why a day nobody rounded on this patient
  // must print empty against most of the fixed lines, rather than reaching backward for an
  // older value. Medications are the deliberate exception, drawn from allObservations instead.
  const todaysObservations = entries
    .filter((e) => !e.is_case_history && istDayKey(e.recorded_at) === todayKey)
    .flatMap((e) => e.observations);
  const allObservations = entries.flatMap((e) => e.observations);

  // The phase on the diagnosis line — lib/specialty/clocks.ts noteStatusLine(). A burns or
  // chemotherapy unit's clock columns are read in a second, tiny query only for that unit, for
  // the same reason the patient page reads them separately: naming them in the select above
  // would reject it on a database that has not had the patch.
  const pack = getSpecialtyPack(specialty);
  const extraCols = clockColumns(pack);
  const clock = extraCols
    ? ((await supabase.from("current_patients").select(extraCols).eq("id", id).maybeSingle()).data as unknown as Partial<DayCountPatient> | null)
    : null;
  const status = noteStatusLine(pack, { ...patient, ...clock });

  const scoreLines = await scoreLinesP;

  // When today's round was actually seen, if the resident set it (patch 0121). Its own small
  // query, and an error reads as "not set", so the sheet still prints on a database without it.
  const { data: seenRows } = await supabase
    .from("entries")
    .select("recorded_at, note_seen_at")
    .eq("patient_id", id)
    .not("note_seen_at", "is", null)
    .order("recorded_at", { ascending: false })
    .limit(5);
  const seenAt =
    ((seenRows ?? []) as { recorded_at: string; note_seen_at: string }[]).find((r) => istDayKey(r.recorded_at) === todayKey)
      ?.note_seen_at ?? null;

  const abxDay = readDayPosition((await cookies()).get(ANTIBIOTIC_DAY_COOKIE)?.value);
  const abxStarts = await antibioticStarts(supabase, id);

  const note = buildProgressNote(patient, allObservations, todaysObservations, diagnosis, {
    wardName: wardRow?.name ?? null,
    department: profile?.department?.trim() || null,
    status,
    procedure: procedureFor(patient, procedures),
    wardRanges,
    scoreLines,
    practitionerName: profile?.display_name ?? null,
    noteConfig: progressNoteConfigFor(pack.key),
    antibioticStarts: abxStarts,
    antibioticDay: abxDay,
    seenAt,
  });
  const noteText = formatProgressNoteText(note);

  // Assessment and Issues are the round's wrap-up, printed last in note.observation — split
  // here purely for layout, so the plain page can pin that closing pair to the bottom of the
  // Observation block (see the flex column below) instead of leaving them stranded right under
  // Chest with a page's worth of blank space beneath. Falls back to no split (everything in
  // "top") if that heading is ever missing, so a schema change here never throws.
  const assessmentIndex = note.observation.findIndex((line) => line.startsWith("Assessment -"));
  const observationTop = assessmentIndex === -1 ? note.observation : note.observation.slice(0, assessmentIndex);
  const observationTail = assessmentIndex === -1 ? [] : note.observation.slice(assessmentIndex);

  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col bg-background print:max-w-none print:bg-white">
      {/* Every progress sheet prints on A4. Without a page size the printer driver picked its
          own (Letter on some), and the sheet's width — not a fixed type size — set how large
          the text came out. */}
      <style>{`
        @page { size: A4 portrait; margin: 10mm; }
        @media print { html, body { background: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
      `}</style>
      <BackBar href={`/patients/${id}`} label="Patient" />
      <header className="px-4 pb-3 pt-4 print:hidden">
        <h1 className="ios-large-title">Print sheet</h1>
        <p className="mt-1 text-subhead text-muted">
          Everything below is what was actually recorded today. Blank lines are for what
          wasn&rsquo;t.
        </p>
        <Link
          href={`/patients/${id}/note/build`}
          className="mt-3 inline-flex items-center gap-1 rounded-[10px] border border-line px-3 py-2 text-subhead font-semibold text-accent"
        >
          Edit today&rsquo;s note ›
        </Link>
      </header>

      {canOverlay && (
        <p className="px-4 pb-2 text-footnote text-muted print:hidden">
          Printed onto your unit&rsquo;s own uploaded form. Best effort from a photograph — check
          the fields land where you expect before you print for real.
        </p>
      )}

      {/* The printable sheet itself. On screen it sits in a bordered card; in print the border
          and screen chrome disappear and this becomes the whole page. */}
      <section className="px-4 pb-4 print:px-0">
        {canOverlay && notesFormat?.url ? (
          <div className="ios-group overflow-hidden print:rounded-none print:border-0 print:shadow-none">
            <OverlayNote note={note} formatUrl={notesFormat.url} zones={overlayZones} specialty={pack.key} />
          </div>
        ) : !isEsicFaridabad ? (
          // Every ward that is not the ESIC Medical College Faridabad pilot prints the generic
          // SOAP layout instead of the sheet below — see lib/ward.ts getWardIsEsicFaridabad.
          <div className="ios-group overflow-hidden print:rounded-none print:border-0 print:shadow-none">
            <SoapNote note={note} specialty={pack.key} />
          </div>
        ) : (
          <div className={`${brandDoc} ios-group px-5 py-5 text-callout leading-relaxed text-black print:rounded-none print:border-0 print:p-0 print:shadow-none`}>
            <div className="text-center">
              <p className="text-callout font-bold uppercase">Progress Sheet</p>
            </div>

            {/* The note's own heading, not a line inside either column — it names who is
                rounding, which applies to the whole sheet below it, so it runs the full width
                on its own line rather than being confined to Observation or the Investigation
                column. */}
            <p className="mt-2 border-b-2 border-black pb-1 text-center text-subhead font-bold underline">
              {note.caseSeenBy}
            </p>

            <div className="mt-3 border-y border-dashed border-line py-2">
              <p>
                <span className="font-semibold">Name:</span> {note.header.name}
                {note.header.ageSex && <span> &nbsp;({note.header.ageSex})</span>}
              </p>
              <p>
                <span className="font-semibold">IP No:</span>{" "}
                {note.header.uhid || "________________"}
              </p>
              <p>
                <span className="font-semibold">DOA:</span> {note.header.doa}
                <span className="ml-4 font-semibold">Unit:</span> {note.header.unit || "____________"}
                <span className="ml-4 font-semibold">Bed:</span> {note.header.bed}
              </p>
            </div>

            <p className="mt-3 font-semibold tabular-nums">{note.dateTime}</p>

            <div className="mt-3 flex min-h-[520px] flex-col print:min-h-[560px]">
              <p className="text-caption font-semibold uppercase tracking-wide text-muted">
                Observation
              </p>
              {note.observation.length > 0 ? (
                <>
                  {/* Assessment and Issues are the wrap-up of the round — pinned to the bottom
                      of this block (mt-auto) rather than sitting bunched right under Chest, so
                      the page's own free space spreads out instead of piling up unused below
                      everything. */}
                  <div>{observationTop.map((line, i) => renderNoteLine(line, i, { openSpace: note.openSpace, specialty: pack.key }))}</div>
                  <div className="mt-auto">
                    {observationTail.map((line, i) => renderNoteLine(line, `tail-${i}`, { openSpace: note.openSpace, specialty: pack.key }))}
                  </div>
                </>
              ) : (
                <p className="text-muted">Nothing recorded yet today.</p>
              )}
            </div>

            <div className="mt-3">
              <p className="text-caption font-semibold uppercase tracking-wide text-muted">
                Investigation / Treatment / Management
              </p>
              {note.plan.length > 0 ? (
                note.plan.map((line, i) => renderNoteLine(line, i, { openSpace: note.openSpace, specialty: pack.key }))
              ) : (
                <p className="text-muted">Nothing ordered yet today.</p>
              )}
            </div>

            {note.unconfirmed.length > 0 && (
              <p className="mt-3 text-footnote">
                <span className="font-semibold">Unconfirmed — check before signing:</span>{" "}
                {note.unconfirmed.join("; ")}
              </p>
            )}

            <div className="mt-6 flex items-end justify-end">
              <div className="w-40 border-b border-line pb-1 text-right text-footnote text-muted">
                Signature
              </div>
            </div>
          </div>
        )}

        {/* Shown every time, whichever layout rendered above it — the one line the whole page
            exists under. */}
        <p className="mt-3 text-caption2 leading-snug text-muted">
          * This sheet is generated from what was recorded in WardMate. It is a draft, not a
          medical record, until signed by the treating doctor — do not accept or file it
          unsigned.
        </p>
      </section>

      <section className="flex flex-col gap-2 px-4 pb-10 print:hidden">
        <SeenAtField patientId={id} seenAt={seenAt} />
        <AntibioticDayToggle value={abxDay} />
        <CopyNoteButton text={noteText} />
        <PrintButton />
      </section>
    </div>
  );
}
