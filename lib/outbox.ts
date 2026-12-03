/**
 * Recordings waiting to be sent.
 *
 * The failure this exists to prevent: a resident speaks at a bedside, there is no signal, and
 * the words are gone. Everything else in the app can wait for a connection — a tick, a name,
 * a colour can all be redone from memory five minutes later. What was said at a bedside
 * cannot, because by then the resident has seen four more patients.
 *
 * So audio is written to IndexedDB the moment the upload fails, and sent later. IndexedDB
 * rather than memory because the tab will be backgrounded and killed; blobs rather than
 * base64 because a three-minute recording is megabytes and doubling that in a string is how
 * a phone runs out of room.
 *
 * Nothing here replays a write on its own in the background. iOS gives a web app no reliable
 * background execution, and a queue that silently re-sent could double-record a drug. The
 * flush runs while the app is open, and its progress is on screen.
 */

import type { NewPatientResult } from "@/lib/new-patient-voice";

import { storeKey } from "@/lib/native/store-key";
import { openBlob, openJson, sealBlob, sealJson, type Sealed, type SealedBlob } from "@/lib/sealed";

// Deliberately still the old name. A phone may be holding recordings that were made offline
// and never sent; renaming the database would orphan them somewhere nobody would ever look.
// A rebrand is not worth losing a round.
const DB_NAME = "coreresident-outbox";
const STORE = "pending";
/** Live chunks of a recording still in progress — written a second at a time as it is spoken,
 *  so a hard kill that fires no pagehide (an out-of-memory kill, a force-quit) still leaves
 *  every second but the last on the phone. Assembled into a normal `pending` item on next
 *  open. Cleared the moment the finished recording is saved the ordinary way. */
const CHUNKS = "chunks";
const VERSION = 2;

/** Audio kinds. Text, photo and action items are the same queue, one row each — see below. */
export type PendingKind = "round" | "bedside" | "case-history" | "dictation" | "new-patient" | "text" | "photo" | "action";

export type Pending = {
  id: string;
  kind: PendingKind;
  /** Where it was going. Kept with the item so a future endpoint change cannot misroute old
   *  queued audio into the wrong handler. Empty for an action: it has no URL, it has a name. */
  url: string;
  /** For a bedside recording, note or photo: whose bed it was. */
  patientId?: string;
  /** Extra form fields a recorder sends with its audio (the round's pinned-bed taps), kept so a
   *  queued copy posts exactly what the live upload would have. */
  fields?: Record<string, string>;
  /** Shown in the queue so it is obvious what is waiting, without playing it back. */
  label: string;
  /** A recording (round, bedside, case-history). */
  audio?: Blob;
  mimeType?: string;
  /** A typed note (kind "text"), posted as JSON to `url`. */
  text?: string;
  /** A photographed report (kind "photo"), posted as a form to `url`. */
  photo?: Blob;
  /** A tap that calls a server action (kind "action") — tick, urgency, confirm. The name is
   *  looked up in the map flush() is given (lib/offline-actions.ts), never imported here, so
   *  this module stays free of server code and testable. */
  action?: string;
  args?: unknown[];
  /** TRIAL (lib/native/on-device-speech.ts): what the phone's own speech recognition made of
   *  this recording, shown beside it while it waits. Never sent: body() does not read it. */
  heard?: string;
  /** An action that replaces a whole value (one section of a discharge summary): queuing it
   *  again under the same key drops the older copy, so an hour of typing with no signal is one
   *  row waiting, not one per pause. */
  key?: string;
  /** A live-panel take recorded with no signal (kind "dictation"): which screen it was for
   *  ("note" | "discharge" | "clerking") and when it was said — the server files it at that time. */
  screen?: string;
  recordedAt?: string;
  /** A new patient spoken with no signal (kind "new-patient"): the unit they join. */
  wardId?: string;
  queuedAt: string;
  attempts: number;
  /** A row sealed with the app lock's key that could not be opened just now (the app is still
   *  locked, or the key could not be had). It is on the phone and intact; it is listed so
   *  nobody thinks it gone, but it is never sent, changed or written over in this state. */
  locked?: true;
};

// --- Sealing ------------------------------------------------------------------------------
//
// In the native apps every row is encrypted with a key the app lock holds
// (lib/native/store-key.ts), so the words waiting on a phone are not readable off its storage.
// The id and the time queued stay in the clear: the database needs the first, sorting needs the
// second, and neither says anything about a patient.
//
// Two rules outrank the encryption, because what is in here exists nowhere else:
//   - With no key to hand, a row is stored plain rather than not stored.
//   - A row that cannot be opened is left exactly as it is. Nothing overwrites it.
//
// Rows written before this existed are plain, and are read as they are. They are not re-sealed
// in place: rewriting a row that a send is about to delete is how one recording becomes two.

type SealedRow = {
  id: string;
  queuedAt: string;
  sealed: { fields: Sealed; audio?: SealedBlob; photo?: SealedBlob };
};
type StoredRow = Pending | SealedRow;

async function toStored(row: Pending): Promise<StoredRow> {
  const key = await storeKey();
  if (!key) return row;
  try {
    const { audio, photo, ...fields } = row;
    return {
      id: row.id,
      queuedAt: row.queuedAt,
      sealed: {
        fields: await sealJson(key, fields),
        ...(audio ? { audio: await sealBlob(key, audio) } : {}),
        ...(photo ? { photo: await sealBlob(key, photo) } : {}),
      },
    };
  } catch {
    return row;
  }
}

const lockedRow = (row: SealedRow): Pending => ({
  id: row.id,
  queuedAt: row.queuedAt,
  kind: "action",
  url: "",
  label: "Sealed item — unlock WardMate to send it",
  attempts: 0,
  locked: true,
});

async function fromStored(row: StoredRow): Promise<Pending> {
  if (!("sealed" in row)) return row;
  const key = await storeKey();
  if (!key) return lockedRow(row);
  try {
    const fields = await openJson<Omit<Pending, "audio" | "photo">>(key, row.sealed.fields);
    return {
      ...fields,
      ...(row.sealed.audio ? { audio: await openBlob(key, row.sealed.audio) } : {}),
      ...(row.sealed.photo ? { photo: await openBlob(key, row.sealed.photo) } : {}),
    };
  } catch {
    return lockedRow(row);
  }
}

/** Write a row. A row that could not be opened is never written back: what is stored under
 *  its id is the real thing, and this would replace it with the stand-in. */
async function store(row: Pending) {
  if (row.locked) return;
  const stored = await toStored(row);
  await tx("readwrite", (s) => s.put(stored));
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // Never dropped or recreated: a phone upgrading from v1 may be holding recordings made
      // offline and not yet sent.
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(CHUNKS)) {
        const s = db.createObjectStore(CHUNKS, { keyPath: ["recId", "seq"] });
        s.createIndex("recId", "recId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** One transaction on one store. Resolves once it has committed, with the request's result
 *  (undefined when `run` drives a cursor instead of returning a request). */
function tx<T = undefined>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | void,
  store: string = STORE
): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = run(t.objectStore(store));
        t.oncomplete = () => {
          db.close();
          resolve(req ? req.result : (undefined as T));
        };
        t.onerror = t.onabort = () => reject(t.error);
      })
  );
}

type ChunkRow = {
  recId: string;
  seq: number;
  blob: Blob;
  meta: Omit<Pending, "id" | "queuedAt" | "attempts" | "audio">;
};
type SealedChunk = { recId: string; seq: number; sealed: { blob: SealedBlob; meta: Sealed } };

/** Append one timeslice of a recording still in progress. */
export async function putChunk(
  recId: string,
  seq: number,
  blob: Blob,
  meta: ChunkRow["meta"]
): Promise<void> {
  try {
    // A second's wait at most: this runs once a second while somebody is speaking.
    const key = await storeKey(1000);
    let row: ChunkRow | SealedChunk = { recId, seq, blob, meta };
    if (key) {
      try {
        row = { recId, seq, sealed: { blob: await sealBlob(key, blob), meta: await sealJson(key, meta) } };
      } catch {
        // Kept plain rather than not kept.
      }
    }
    await tx(
      "readwrite",
      (s) => {
        s.put(row);
      },
      CHUNKS
    );
  } catch {
    // Storage full or unavailable — the in-memory chunks and the save-on-stop path still hold.
  }
}

/** Drop a recording's live chunks — called once it has been saved the ordinary way. */
export async function clearChunks(recId: string): Promise<void> {
  try {
    await tx(
      "readwrite",
      (s) => {
        const cur = s.index("recId").openCursor(IDBKeyRange.only(recId));
        cur.onsuccess = () => {
          const c = cur.result;
          if (c) {
            c.delete();
            c.continue();
          }
        };
      },
      CHUNKS
    );
  } catch {
    // Nothing to clear, or no database.
  }
}

/**
 * Recordings that have live chunks but never finished — the recorder was killed before it
 * could save. Each is assembled into a Pending so the ordinary queue can send it. Excludes
 * any recId already in `pending` (that one finished; its chunks are just not cleared yet).
 */
export async function recoverInterruptedChunks(): Promise<Pending[]> {
  let stored: (ChunkRow | SealedChunk)[];
  try {
    stored =
      (await tx<(ChunkRow | SealedChunk)[]>(
        "readonly",
        (s) => s.getAll() as IDBRequest<(ChunkRow | SealedChunk)[]>,
        CHUNKS
      )) ?? [];
  } catch {
    return [];
  }
  if (stored.length === 0) return [];

  // A recording with any second that cannot be opened yet is left whole for a later open:
  // assembling the rest would send it with a hole in it, and then clear the missing second.
  const key = await storeKey();
  const rows: ChunkRow[] = [];
  const unopened = new Set<string>();
  for (const row of stored) {
    if (!("sealed" in row)) {
      rows.push(row);
      continue;
    }
    try {
      if (!key) throw new Error("locked");
      rows.push({
        recId: row.recId,
        seq: row.seq,
        blob: await openBlob(key, row.sealed.blob),
        meta: await openJson<ChunkRow["meta"]>(key, row.sealed.meta),
      });
    } catch {
      unopened.add(row.recId);
    }
  }

  const pendingIds = new Set((await listPending()).map((p) => p.id));
  const byRec = new Map<string, ChunkRow[]>();
  const staleRecs = new Set<string>();
  for (const r of rows) {
    if (unopened.has(r.recId)) continue;
    if (pendingIds.has(r.recId)) {
      // That recording finished and is already queued the ordinary way — its chunks are just
      // leftovers.
      staleRecs.add(r.recId);
      continue;
    }
    const group = byRec.get(r.recId);
    if (group) group.push(r);
    else byRec.set(r.recId, [r]);
  }
  for (const recId of staleRecs) await clearChunks(recId);

  const recovered: Pending[] = [];
  for (const [recId, group] of byRec) {
    group.sort((a, b) => a.seq - b.seq);
    const mime = group[0].meta.mimeType;
    const blob = new Blob(group.map((g) => g.blob), { type: mime });
    if (blob.size < 1000) {
      await clearChunks(recId);
      continue;
    }
    // The newest chunk's meta: it carries every pinned-bed tap made before the recorder died.
    const item = await saveRecording(recId, { ...group[group.length - 1].meta, audio: blob });
    recovered.push(item);
    await clearChunks(recId);
  }
  return recovered;
}

/**
 * The queue is sent in queuedAt order, and order matters: an approval must follow the section
 * it approves. Two items queued inside one millisecond would tie and sort either way, so each
 * stamp is at least a millisecond after the last one this tab gave out.
 */
let lastQueuedAt = 0;
function nextQueuedAt(): string {
  lastQueuedAt = Math.max(Date.now(), lastQueuedAt + 1);
  return new Date(lastQueuedAt).toISOString();
}

/**
 * Save a recording under a caller-chosen id, replacing any earlier save of the same id.
 *
 * A recorder writes its audio here BEFORE it tries to upload — so a phone that is locked,
 * backgrounded and killed mid-upload has already kept the words — and deletes it again with
 * dropRecording() once the server has confirmed receipt. Using put() (not add()) means a
 * salvage on pagehide followed by a normal save is one row, not two.
 */
export async function saveRecording(
  id: string,
  item: Omit<Pending, "id" | "queuedAt" | "attempts">
) {
  const full: Pending = { ...item, id, queuedAt: nextQueuedAt(), attempts: 0 };
  await store(full);
  return full;
}

/**
 * Queue anything that is not a recording: a typed note, a photo, or a tapped action. Same
 * row shape, same bar, same flush. Announces itself so the bar shows the count at once.
 */
export async function queueItem(item: Omit<Pending, "id" | "queuedAt" | "attempts">) {
  if (item.key)
    for (const old of await listPending().catch(() => [] as Pending[]))
      if (old.key === item.key && !inFlight.has(old.id)) await remove(old.id);
  const full = await saveRecording(crypto.randomUUID(), item);
  window.dispatchEvent(new Event("outbox-changed"));
  return full;
}

/** Note what the phone heard in a recording that is still waiting. Nothing happens if it has
 *  already been sent: the server's transcript has replaced it. */
export async function noteHeard(id: string, heard: string) {
  try {
    const item = (await listPending()).find((p) => p.id === id);
    if (!item) return;
    await store({ ...item, heard });
  } catch {
    return;
  }
  window.dispatchEvent(new Event("outbox-changed"));
}

/** Throw away everything waiting — the deliberate sign-out, so a shared phone does not keep
 *  the last doctor's unsent recordings. */
export function clearOutbox() {
  try {
    indexedDB.deleteDatabase(DB_NAME);
  } catch {
    // No IndexedDB: nothing was kept.
  }
  window.dispatchEvent(new Event("outbox-changed"));
}

/** Drop a recording once the server has it — the counterpart to saveRecording(). Silent if
 *  it was already sent and removed.
 *
 *  Announces the change itself. Callers used to, and the one that forgot (a recording the
 *  server turned down as empty) left the connection bar saying "1 recording still to send"
 *  beside "Nothing was heard", about a recording that no longer existed. */
export async function dropRecording(id: string) {
  try {
    await remove(id);
  } catch {
    // Already gone, or no database. Nothing waiting to send is the outcome either way.
  }
  window.dispatchEvent(new Event("outbox-changed"));
}

/** The resident chose to throw a waiting recording away: the audio and any leftover chunks. */
export async function discardRecording(id: string) {
  await clearChunks(id).catch(() => {});
  await dropRecording(id);
}

/** Everything waiting to be sent, oldest first, each marked with whether a recorder is
 *  uploading it right now (shown as "sending", not offered for retry or deletion).
 *  Empty when there is no database, which is also the truth: nothing can be waiting in it. */
export async function listWaiting(): Promise<(Pending & { sending: boolean })[]> {
  try {
    return (await listPending()).map((i) => ({ ...i, sending: inFlight.has(i.id) }));
  } catch {
    return [];
  }
}

async function listPending(): Promise<Pending[]> {
  const stored = await tx<StoredRow[]>("readonly", (s) => s.getAll() as IDBRequest<StoredRow[]>);
  const all = await Promise.all(stored.map(fromStored));
  // Oldest first: a round is dictated in bed order, and it should arrive in that order.
  return all.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

async function remove(id: string) {
  await tx("readwrite", (s) => s.delete(id));
}

/**
 * Recordings a recorder is uploading itself, right now, in this tab.
 *
 * A recorder saves its audio here before it uploads (so a crash mid-upload loses nothing) and
 * drops it on success. In the gap between, flush() must not also send it — that is how one
 * recording becomes two observations. This set is that interlock. It is in-memory and
 * per-tab: after a reload the inline upload is gone too, so the row is genuinely flush's to
 * send.
 */
const inFlight = new Set<string>();
// Both announce the change: an upload that gives up leaves its row waiting, and the
// connection bar has to hear that to offer Try again / Delete for it.
export function markInFlight(id: string) {
  inFlight.add(id);
  window.dispatchEvent(new Event("outbox-changed"));
}
export function clearInFlight(id: string) {
  inFlight.delete(id);
  window.dispatchEvent(new Event("outbox-changed"));
}

async function bumpAttempts(item: Pending) {
  await store({ ...item, attempts: item.attempts + 1 });
}

/**
 * Which waiting recordings a flush should try.
 *
 * Never one a recorder is uploading itself right now (it drops it on success). And never one
 * the server has already refused, unless the resident pressed Try again: a refused recording
 * stays refused, and retrying it automatically is how a single empty recording was uploaded
 * 831 times in a minute — every flush ended, the bar's automatic send fired again, and the
 * same file went straight back out.
 */
export function toSend(items: Pending[], uploading: Set<string>, retryRefused: boolean) {
  return items.filter((i) => !i.locked && !uploading.has(i.id) && (retryRefused || i.attempts === 0));
}

export type FlushResult = {
  sent: number;
  failed: number;
  /** Round dictations that went through and now need reviewing, in the order they were said. */
  reviews: string[];
  /** Live-panel takes that went through: what they filled, and when said vs processed. */
  late: LateResult[];
  /** New patients spoken with no signal: added, already there, or not addable. */
  patients: NewPatientResult[];
};

export type LateResult = {
  label: string;
  recorded_at: string;
  processed_at: string;
  placed: number;
  to_check: number;
};

/**
 * Try to send everything waiting.
 *
 * Stops at the first network failure rather than grinding through the rest: if one upload
 * failed for want of signal the next will too, and each attempt spends battery and could
 * partially send a large blob. A failure that is NOT the network — a rejected file, an expired
 * session — is counted and left in place for the next try.
 */
/** A server action the queue may call back, by name. Void or {ok,error}-returning. */
export type OfflineAction = (...args: never[]) => Promise<void | { ok: boolean; error?: string }>;

export async function flush({
  retryRefused = false,
  actions = {},
}: { retryRefused?: boolean; actions?: Record<string, OfflineAction> } = {}): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, failed: 0, reviews: [], late: [], patients: [] };
  const items = toSend(await listPending(), inFlight, retryRefused);

  for (const item of items) {
    let ok: boolean;
    let data: ({ dictation_id?: string; status?: string } & Partial<LateResult>) | null = null;
    try {
      if (item.kind === "action") {
        const fn = actions[item.action ?? ""];
        // An action this build no longer knows: keep the row, mark it refused, never crash.
        if (!fn) ok = false;
        else {
          const r = await fn(...((item.args ?? []) as never[]));
          ok = !r || r.ok;
        }
      } else {
        const res = await fetch(item.url, { method: "POST", ...body(item) });
        ok = res.ok;
        data = await res.json().catch(() => null);
      }
    } catch {
      // No connection. Leave this and everything after it for the next attempt.
      result.failed += items.length - result.sent;
      return result;
    }

    if (ok) {
      if (item.kind === "round" && data?.dictation_id) result.reviews.push(data.dictation_id);
      if (item.kind === "new-patient" && data?.status) result.patients.push(data as unknown as NewPatientResult);
      if (item.kind === "dictation" && data?.processed_at)
        result.late.push({
          label: item.label,
          recorded_at: data.recorded_at ?? item.recordedAt ?? item.queuedAt,
          processed_at: data.processed_at,
          placed: data.placed ?? 0,
          to_check: data.to_check ?? 0,
        });
      await remove(item.id);
      result.sent += 1;
    } else {
      // The server heard it and refused it. Keep it — a resident may want to know it exists —
      // but stop retrying forever.
      await bumpAttempts(item);
      result.failed += 1;
    }
  }

  return result;
}

/** The request body for a queued recording, note or photo. Exported for its test only. */
export function body(item: Pending): { body: BodyInit; headers?: Record<string, string> } {
  if (item.kind === "text") {
    return {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patient_id: item.patientId, text: item.text }),
    };
  }
  const form = new FormData();
  if (item.patientId) form.append("patient_id", item.patientId);
  if (item.kind === "photo") {
    form.append("photo", new File([item.photo ?? new Blob()], "photo.jpg", { type: item.photo?.type }));
    return { body: form };
  }
  // The transcriber picks its decoder from the file extension, so a queued recording has to
  // carry one — an extensionless "audio" is how a webm gets fed to an mp4 decoder and comes
  // back blank.
  const mime = item.mimeType ?? "";
  const ext = mime.includes("mp4") ? "m4a" : mime.includes("mpeg") ? "mp3" : mime.includes("ogg") ? "ogg" : "webm";
  form.append("audio", new File([item.audio ?? new Blob()], `audio.${ext}`, { type: mime }));
  // The item id is the recording's id, chosen when it was recorded. Sent so the server can
  // recognise a recording it already processed — the queue and a recorder's own upload can
  // both reach it, and a kill between "server has it" and "row deleted" sends it again.
  form.append("client_uuid", item.id);
  if (item.screen) form.append("screen", item.screen);
  if (item.recordedAt) form.append("recorded_at", item.recordedAt);
  if (item.wardId) form.append("ward_id", item.wardId);
  for (const [k, v] of Object.entries(item.fields ?? {})) form.append(k, v);
  return { body: form };
}
