"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";

type Summary = {
  id: string;
  author: string | null;
  mine: boolean;
  startedAt: string | null;
  finalisedAt: string | null;
  needs: string[];
};

const when = (iso: string) => {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
  const time = d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
  return { day, time };
};

function statusLine(s: Summary): string {
  if (s.finalisedAt) return `Finalised on ${when(s.finalisedAt).day}`;
  if (s.needs.length === 0) return "Ready to finalise";
  const shown = s.needs.slice(0, 3).map((n) => `${n} incomplete`);
  return shown.join(" · ") + (s.needs.length > 3 ? ` · and ${s.needs.length - 3} more` : "");
}

/**
 * The discharge tab: every summary started for this patient, then the way into one's own.
 *
 * A patient can have one summary per doctor (docs/offline-discharge.md): two doctors who each
 * start one keep both, and each row here opens that one. Nothing is drafted by opening this
 * tab — the workspace compiles the summary from the record when it is opened.
 */
export default function DischargeTab({
  patientId,
  patientName,
  status,
}: {
  patientId: string;
  patientName: string;
  /** "prepared": a draft row exists but no one has edited, approved or finalised anything —
   *  so it is not "Continue" yet. */
  status: "draft" | "finalised" | "prepared" | null;
}) {
  // null: not loaded yet. "offline": could not be read — the button below still works.
  const [summaries, setSummaries] = useState<Summary[] | "offline" | null>(null);
  useEffect(() => {
    let live = true;
    fetch(`/api/patients/${patientId}/discharge/summaries`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => live && setSummaries(d.summaries as Summary[]))
      .catch(() => live && setSummaries("offline"));
    return () => {
      live = false;
    };
  }, [patientId]);

  const list = Array.isArray(summaries) ? summaries : [];
  const haveMine = list.some((s) => s.mine);
  const label =
    status === "finalised"
      ? "Open discharge summary"
      : status === "draft"
        ? "Continue discharge"
        : "Start discharge";

  return (
    <section className="px-4 pb-6">
      {list.length > 0 && (
        <>
          <p className="ios-group-header mb-2 px-4">Discharge summaries</p>
          <div className="ios-group mb-6">
            {list.map((s) => (
              <Link
                key={s.id}
                href={`/patients/${patientId}/discharge?s=${s.id}`}
                className="ios-row flex items-center gap-3 px-4 py-3 active:bg-chip"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-semibold">
                    Discharge Summary — {s.author ?? "author not recorded"}
                    {s.mine ? " (you)" : ""}
                  </span>
                  {s.startedAt && (
                    <span className="block text-footnote text-muted">
                      Started on {when(s.startedAt).day} at {when(s.startedAt).time}
                    </span>
                  )}
                  <span className={"block text-footnote " + (s.finalisedAt || s.needs.length === 0 ? "text-muted" : "text-warn-fg")}>
                    Status — {statusLine(s)}
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-line" strokeWidth={2.4} aria-hidden />
              </Link>
            ))}
          </div>
        </>
      )}
      {summaries === "offline" && status && (
        <p className="mb-4 px-4 text-footnote text-muted">
          No signal — the list of summaries started for this patient could not be read.
        </p>
      )}

      <p className="ios-group-header mb-2 px-4">Discharge</p>
      <div className="ios-group px-4 py-4">
        <p className="text-subhead leading-snug">
          Compiled from {patientName}&rsquo;s record. The cards arrive filled — diagnoses,
          procedures, medications and condition at discharge from what was recorded, and the
          clinical course built line by line for you to read.
        </p>
        <p className="mt-2 text-footnote text-muted">
          Nothing is approved until you approve it, section by section, and reading in the paper
          file is a step inside the summary.
        </p>

        <Link
          href={`/patients/${patientId}/discharge`}
          className="mt-4 flex w-full items-center justify-center rounded-[10px] bg-accent px-4 py-3 text-body font-semibold text-accent-ink active:opacity-80"
        >
          {label}
        </Link>
        {list.length > 0 && !haveMine && (
          <Link
            href={`/patients/${patientId}/discharge?s=mine`}
            className="mt-2 flex min-h-11 w-full items-center justify-center rounded-[10px] px-4 text-body font-semibold text-accent active:opacity-70"
          >
            Start my own summary
          </Link>
        )}
      </div>
    </section>
  );
}
