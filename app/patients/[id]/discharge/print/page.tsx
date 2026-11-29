import { notFound } from "next/navigation";
import { getDischargeContext, MINE } from "@/lib/discharge-data";
import { mergeDischargeDraft } from "@/lib/discharge-store";
import { buildDischargeDocument, formatDischargePlainText } from "@/lib/discharge-render";
import { buildEsicPayload } from "@/lib/esic-payload";
import { stripPatientHonorific } from "@/lib/patients";
import DischargePrintButton from "../print-button";
import CopyNoteButton from "../../note/copy-button";
import DownloadWordButton from "../download-word-button";
import CopyForEsic from "../copy-for-esic";
import DischargeSheet from "../sheet";
import PrintSections from "../print-sections";
import { BackBar } from "@/app/screen-header";

/**
 * The printable discharge summary, in the protocol's section order and generic NABH/ABDM
 * terminology — built from the same structured draft the workspace edits, so the paper and the
 * screen can never disagree. A draft prints too (with an "unapproved" marker on the AI
 * sections); a finalised one prints clean.
 */
export default async function DischargePrintPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ s?: string }>;
}) {
  const { id } = await params;
  const context = await getDischargeContext(id, (await searchParams).s);
  if (!context) notFound();
  // The one summary this page shows, named on every link and action from here on.
  const summary = context.row?.id ?? MINE;

  const draft = mergeDischargeDraft(context);
  const doc = buildDischargeDocument(draft, context);
  const plainText = formatDischargePlainText(doc);
  const esicPayload = buildEsicPayload(
    draft.medications,
    stripPatientHonorific(context.patient.display_name),
    context.patient.uhid_ip_no,
    context.formularyMappings
  );

  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col bg-background print:max-w-none print:bg-white">
      <BackBar href={`/patients/${id}/discharge?s=${summary}`} label="Discharge workspace" />
      <header className="px-4 pb-3 pt-4 print:hidden">
        <h1 className="ios-large-title">Discharge summary</h1>
        <p className="mt-1 text-subhead text-muted">
          {doc.status === "finalised"
            ? "Finalised. Tap any section heading to reopen it for editing."
            : "Draft. Tap any section heading to edit that part, then come back."}
        </p>
      </header>

      <DischargeSheet
        doc={doc}
        wardId={context.wardId}
        patientId={id}
        formularyAvailable={context.formularySize > 0}
        editBase={`/patients/${id}/discharge?s=${summary}`}
      />

      <section className="flex flex-col gap-2 px-4 pb-10 print:hidden">
        <PrintSections
          sections={[
            { id: "admission", title: "Admission Details" },
            { id: "indication", title: "Indication for Admission" },
            { id: "diagnoses", title: "Diagnoses" },
            ...(doc.procedures.length > 0 ? [{ id: "procedures", title: doc.proceduresHeading }] : []),
            { id: "clinicalCourse", title: "Clinical Course" },
            { id: "conditionAtDischarge", title: "Condition at Discharge" },
            ...(doc.investigations.length > 0
              ? [{ id: "relevantInvestigations", title: "Relevant Investigations and Results" }]
              : []),
            ...(doc.histopathology.length > 0 ? [{ id: "histopathology", title: "Histopathology" }] : []),
            { id: "medications", title: "Medications on Discharge" },
            { id: "advice", title: "Advice" },
          ]}
        />
        <DischargePrintButton patientId={id} summary={summary} />
        <DownloadWordButton patientId={id} summary={summary} />
        {context.formularySize > 0 && <CopyForEsic payload={esicPayload} />}
        <CopyNoteButton text={plainText} />
      </section>
    </div>
  );
}
