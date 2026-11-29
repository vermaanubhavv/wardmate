import type { DischargeDraft, DischargeSectionId } from "@/lib/discharge-entities";

/**
 * The sections of a discharge summary this phone has saved, kept on the phone.
 *
 * With no signal the workspace is drawn from the copy of the page the phone last fetched
 * (public/sw.js). That copy is from before anything typed since, so every save — sent or queued
 * — is also remembered here, and laid back over the page when it is older than the save.
 *
 * ponytail: localStorage, one key per summary — fine for text sections; move beside the outbox
 * in IndexedDB if a summary ever outgrows the few-megabyte quota.
 */
const PREFIX = "wm-discharge:";

type Entry = { at: number; value: unknown };
type Saved = Partial<Record<DischargeSectionId, Entry>>;

const keyOf = (patientId: string, summary: string) => `${PREFIX}${patientId}:${summary}`;

export function localSections(patientId: string, summary: string): Saved {
  try {
    return JSON.parse(localStorage.getItem(keyOf(patientId, summary)) ?? "{}") as Saved;
  } catch {
    return {};
  }
}

export function rememberSection(
  patientId: string,
  summary: string,
  section: DischargeSectionId,
  value: unknown,
  at = Date.now()
) {
  try {
    const saved = localSections(patientId, summary);
    saved[section] = { at, value };
    localStorage.setItem(keyOf(patientId, summary), JSON.stringify(saved));
  } catch {
    // Private mode or a full quota: the save itself still went to the server or the outbox.
  }
}

/** Sign-out: a shared phone must not keep the last doctor's summaries. */
export function clearLocalDischarge() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  } catch {
    // Nothing was kept.
  }
}

/** One section's stored value laid into a draft. */
export function applySection(draft: DischargeDraft, section: DischargeSectionId, value: unknown): DischargeDraft {
  const key = section === "indication" ? "indicationForAdmission" : section;
  return { ...draft, [key]: value } as DischargeDraft;
}

/**
 * The draft a page was rendered with, brought up to what this phone knows. A section saved here
 * is laid over the page when the save is newer than the page, or when it is still waiting in
 * the outbox — the server has not seen that one yet, whatever the clocks say.
 */
export function withLocalEdits(
  draft: DischargeDraft,
  renderedAt: number,
  saved: Saved,
  queued: { section: DischargeSectionId; value: unknown }[]
): DischargeDraft {
  const waiting = new Set(queued.map((q) => q.section));
  let next = draft;
  // A queued section this phone has no remembered copy of (storage was full): the queued value.
  for (const q of queued) if (!saved[q.section]) next = applySection(next, q.section, q.value);
  for (const [section, entry] of Object.entries(saved) as [DischargeSectionId, Entry][])
    if (entry.at > renderedAt || waiting.has(section)) next = applySection(next, section, entry.value);
  return next;
}
