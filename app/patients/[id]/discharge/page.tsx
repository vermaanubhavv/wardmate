import { notFound } from "next/navigation";
import { getDischargeContext, MINE } from "@/lib/discharge-data";
import { mergeDischargeDraft } from "@/lib/discharge-store";
import { buildCheckContext } from "@/lib/discharge-checks";
import { stripPatientHonorific } from "@/lib/patients";
import type { FinalFix } from "@/lib/final-check";
import { dischargeProfileFor } from "@/lib/specialty/discharge";
import DischargeWorkspace from "./discharge-workspace";
import { BackBar } from "@/app/screen-header";

/**
 * The discharge workspace — the resident's review-and-approve surface for the structured
 * discharge summary (protocol v1.0).
 *
 * Every section arrives COMPILED from the record (lib/discharge-compile.ts) unless the resident
 * has already saved an edited version, including the Clinical Course and Relevant
 * Investigations, which are drafted by rule (lib/discharge-rules.ts) and must be approved
 * before the summary can be finalised. `?s=` names which of the patient's summaries this is —
 * one per doctor (lib/discharge-data.ts pickSummary).
 */
export default async function DischargeWorkspacePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ s?: string }>;
}) {
  const { id } = await params;
  const context = await getDischargeContext(id, (await searchParams).s);
  if (!context) notFound();

  const draft = mergeDischargeDraft(context);
  const checkContext = buildCheckContext(context);


  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col">
      {/* Deliberately slim: the workspace card leads with the current section as its own
          headline, so a big "Discharge summary" title here would just compete with it. */}
      <BackBar href={`/patients/${id}`} label="Patient" className="mb-3">
        Discharge · {stripPatientHonorific(context.patient.display_name)}
        {context.patient.bed ? ` · bed ${context.patient.bed}` : ""}
      </BackBar>

      <DischargeWorkspace
        patientId={id}
        summary={context.row?.id ?? MINE}
        renderedAt={new Date().toISOString()}
        initialDraft={draft}
        checkContext={checkContext}
        wardId={context.wardId}
        formularyAvailable={context.formularySize > 0}
        profile={dischargeProfileFor(context.pack)}
        finalCheck={(context.row?.final_check as { fixes: FinalFix[]; questions: string[] } | null) ?? null}
      />
    </div>
  );
}
