import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { getDischargeContext } from "@/lib/discharge-data";
import { listDischargeSummaries } from "@/lib/discharge-store";

/**
 * Every discharge summary started for this patient — one per doctor — for the list on the
 * Discharge tab. Read when that tab is shown, not with the patient page: working out what each
 * summary still needs reads the whole record, and the page should not wait on it.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  const context = await getDischargeContext(id);
  if (!context) return NextResponse.json({ error: "Patient not found." }, { status: 404 });

  const items = listDischargeSummaries(context);
  const authorIds = [...new Set(items.map((i) => i.authorId).filter((a): a is string => Boolean(a)))];
  const supabase = await createClient();
  const { data: profiles } = authorIds.length
    ? await supabase.from("profiles").select("id, display_name").in("id", authorIds)
    : { data: [] };
  const names = new Map((profiles ?? []).map((p) => [p.id as string, p.display_name as string | null]));

  return NextResponse.json({
    summaries: items.map((i) => ({
      id: i.id,
      author: (i.authorId && names.get(i.authorId)) || null,
      mine: i.authorId === user.id,
      startedAt: i.startedAt,
      finalisedAt: i.finalisedAt,
      needs: i.needs,
    })),
  });
}
