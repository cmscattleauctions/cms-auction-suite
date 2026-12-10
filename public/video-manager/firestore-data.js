/* =============================================================
 * CMS Video Manager — Firestore data layer
 * -------------------------------------------------------------
 * Thin wrapper around the `videoRecords` Firestore collection.
 * repository.js is the only thing that imports this — it owns
 * business logic (search/filter/exceptions/activity log/etc.);
 * this file just knows how to read and write documents.
 *
 * Mirrors the exact init pattern already proven in
 * shared/cms-data.js (same SDK version, same getApps()/getApp()
 * reuse guard, same demo-mode fallback when Firebase isn't
 * configured) — this app runs in its own iframe/tab, so it needs
 * its own Firebase App instance, but Firebase Auth's session is
 * shared across same-origin frames via IndexedDB, so a user
 * already signed into the shell is automatically signed in here
 * too.
 *
 * Collection shape: videoRecords/{id} — one document per video
 * record, `id` matching the record's own internal `id` field (see
 * repository.js). Clips carry a real Storage downloadUrl/storagePath
 * (see storage-data.js) rather than a live browser File object —
 * stripFileHandles() is just a defensive backstop in case a `File`
 * ever ends up on a clip in memory (Firestore can't serialize one),
 * not the primary mechanism.
 *
 * Also holds referenceData/{consignors|sireTypes|damTypes} — the
 * Video ID Manager's code dictionaries, small enough that each is one
 * document holding its whole list rather than one doc per item.
 * ============================================================= */

import { initializeApp, getApp, getApps } from "https://www.gstatic.com/firebasejs/10.13.2/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.13.2/firebase-auth.js";
import {
  getFirestore, collection, doc,
  getDoc, setDoc, deleteDoc, writeBatch,
  addDoc, onSnapshot, serverTimestamp, runTransaction,
} from "https://www.gstatic.com/firebasejs/10.13.2/firebase-firestore.js";

import { firebaseConfig, FIREBASE_CONFIGURED } from '../shared/firebase-config.js';

const COLLECTION = 'videoRecords';
const REFERENCE_COLLECTION = 'referenceData';
const JOBS_COLLECTION = 'clipTransferJobs';
const BATCH_MAX = 450; // Firestore hard-caps a batch at 500 writes; leave headroom
// Generous: a job can now be processed either by the Cloud Function (540s cap)
// or by the local worker script (scripts/transfer-clips.mjs) running on
// whatever upload speed the operator's own connection has, where a single
// large clip can legitimately take well over 10 minutes.
const TRANSFER_TIMEOUT_MS = 60 * 60 * 1000;

let db = null, auth = null;
if (FIREBASE_CONFIGURED) {
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
}

export const configured = FIREBASE_CONFIGURED;

function requireDb() {
  if (!db) throw new Error('Video Manager needs Firebase configured to load real data (see shared/firebase-config.js).');
  return db;
}

/**
 * ONLY the public Cattle Video Upload page (public/video-upload/) should
 * ever call this — never the internal Video Manager, which relies on the
 * shell's real (approved-staff) session already being present via
 * shared IndexedDB, per this file's header comment. Resolves once
 * signed in, anonymous or otherwise (a no-op if already signed in —
 * e.g. an approved staffer testing the public page in the same browser
 * keeps their real session, never gets silently downgraded to anon).
 */
export async function ensureAnonymousAuth() {
  if (!auth) throw new Error('Firebase is not configured.');
  // currentUser is null until Auth finishes restoring the persisted
  // session from IndexedDB — checking it immediately made a staffer who
  // opened this page get signed in anonymously, replacing their real
  // session suite-wide (Tags/Stinger/etc. then fail with
  // "Missing or insufficient permissions").
  await auth.authStateReady();
  if (auth.currentUser) return auth.currentUser;
  const cred = await signInAnonymously(auth);
  return cred.user;
}

export function currentUid() {
  return (auth && auth.currentUser && auth.currentUser.uid) || null;
}

/** Fresh ID token for the signed-in user, or null if no one's signed
 *  in — for calling server endpoints that verify it themselves (e.g.
 *  netlify/functions/monday-migration-test.mjs's admin gate). Firebase
 *  auto-refreshes an expiring token under the hood, so callers should
 *  fetch a new one right before each request rather than caching it. */
export async function getIdToken() {
  if (!auth || !auth.currentUser) return null;
  return auth.currentUser.getIdToken();
}

export function isSignedIn() {
  return !!(auth && auth.currentUser);
}
export function currentUserEmail() {
  try { return (auth && auth.currentUser && auth.currentUser.email) || ''; } catch { return ''; }
}

/**
 * Accounts are email + password with no display name, so derive one
 * from the email's local part: "jayton.h@…" -> "Jayton H" (initials JH).
 * Returns '' when nobody is signed in.
 */
export function currentUserName() {
  const local = currentUserEmail().split('@')[0];
  return local.split(/[._\-+]+/).filter(Boolean)
    .map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
}

/** ID token for calling the transferClip Cloud Function — that endpoint verifies it server-side (see functions/index.js) rather than trusting Firestore/Storage rules, since it's a second front door onto Storage. */
/**
 * Ask the transferClip Cloud Function to move a clip from a remote URL
 * (Monday's asset public_url) into Storage — used only by the Monday
 * clips migration. Writes a clipTransferJobs doc (a normal rules-gated
 * Firestore write, same trust model as everything else in this app),
 * which triggers the function; then watches that same doc until it
 * flips to done/error. See functions/index.js for why this goes through
 * Firestore instead of a direct HTTP call to the function.
 */
export function requestClipTransfer(recordId, publicUrl, filename) {
  return new Promise((resolve, reject) => {
    if (!db || !auth?.currentUser) { reject(new Error('Not signed in')); return; }

    addDoc(collection(db, JOBS_COLLECTION), {
      recordId, publicUrl, filename,
      requestedBy: auth.currentUser.uid,
      status: 'pending',
      createdAt: serverTimestamp(),
    }).then(jobRef => {
      const timeoutId = setTimeout(() => {
        unsub();
        reject(new Error('Transfer timed out waiting for the server'));
      }, TRANSFER_TIMEOUT_MS);

      const unsub = onSnapshot(jobRef, snap => {
        const data = snap.data();
        if (!data || data.status === 'pending') return;
        clearTimeout(timeoutId);
        unsub();
        if (data.status === 'done') {
          resolve({ storagePath: data.storagePath, downloadUrl: data.downloadUrl, sizeBytes: data.sizeBytes });
        } else {
          reject(new Error(data.error || 'Transfer failed'));
        }
      }, err => {
        clearTimeout(timeoutId);
        unsub();
        reject(err);
      });
    }).catch(reject);
  });
}

/** Strip anything Firestore can't store — a live File object is the only offender today. */
function stripFileHandles(record) {
  if (!record.clips || !record.clips.length) return record;
  return {
    ...record,
    clips: record.clips.map(({ fileHandle, ...rest }) => rest),
  };
}

/**
 * Live query over every document, unfiltered — repository.js does
 * search/filter/sort client-side, same as the old mock version did.
 * Calls onChange with the full list on the initial read AND every
 * time the collection changes after that, including writes from
 * OTHER tabs/users (staff claiming a video, moving one to Completed,
 * etc.), not just this tab's own. Firestore's local cache also echoes
 * this tab's own pending writes back through the same listener
 * near-instantly, so repository.js relies on this alone rather than a
 * separate optimistic update. 629 documents is small enough to keep
 * the whole collection subscribed rather than something more
 * targeted. Returns the unsubscribe function; repository.js never
 * actually calls it (one subscription for the lifetime of the tab).
 */
export function subscribeToVideos(onChange, onError) {
  if (!db) return () => {};
  return onSnapshot(collection(db, COLLECTION), snap => {
    const out = [];
    snap.forEach(d => out.push(d.data()));
    onChange(out);
  }, err => {
    console.error('[video-manager] videoRecords listener error:', err);
    // Without this, a caller whose first-ever snapshot never arrives
    // (e.g. a session that can't read this collection, or one whose
    // token expired mid-subscription) waits on a promise that never
    // resolves OR rejects — repository.js's ensureLoaded() awaits
    // exactly that. onError is optional so existing behavior (log and
    // otherwise do nothing) is unchanged for a caller that doesn't
    // pass one.
    if (onError) onError(err);
  });
}

export async function fetchVideo(id) {
  if (!db) return null;
  const snap = await getDoc(doc(db, COLLECTION, id));
  return snap.exists() ? snap.data() : null;
}

/** Thrown by saveVideo() when the document changed server-side since
 *  the caller's copy was read — see that function's own comment. */
export class ConflictError extends Error {
  constructor(message, serverRecord) {
    super(message);
    this.name = 'ConflictError';
    this.serverRecord = serverRecord;
  }
}

/**
 * Full overwrite of one record (repository.js always writes the
 * complete record, not a partial patch) — but only if nobody else's
 * write landed since `record.version` was read. Every mutation in
 * repository.js reads a record from the in-memory cache, mutates it,
 * and calls this; with two staff editing the same record around the
 * same time, a plain setDoc() would let whichever save happened
 * second silently discard the first person's change (a lost update).
 * runTransaction() re-reads the server's actual current document
 * inside the transaction and compares its version to what the caller
 * last saw — a mismatch means someone else wrote in between, so this
 * throws instead of overwriting; repository.js's persist() surfaces
 * that as a real, catchable error rather than a silent loss.
 */
/**
 * Public rep submission (anonymous session) — a plain create, NOT
 * saveVideo()'s transaction. That transaction reads the doc first,
 * and docs/firestore.rules never lets an anonymous session read
 * videoRecords, so every public submission was rejected; it also adds
 * a `version` field, which isValidAnonVideoSubmission()'s hasOnly()
 * key list doesn't allow. A missing version reads as 0 everywhere
 * (see saveVideo below), so staff edits afterwards work unchanged.
 */
export async function createVideoAnon(record) {
  requireDb();
  const clean = stripFileHandles(record);
  delete clean.version;
  await setDoc(doc(db, COLLECTION, record.id), clean);
}

export async function saveVideo(record) {
  requireDb();
  const ref = doc(db, COLLECTION, record.id);
  const clean = stripFileHandles(record);
  const expectedVersion = record.version || 0;
  await runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    if (snap.exists()) {
      const serverVersion = snap.data().version || 0;
      if (serverVersion !== expectedVersion) {
        throw new ConflictError(
          'This record was changed by someone else since you last loaded it.',
          snap.data()
        );
      }
    } else if (expectedVersion !== 0) {
      // Caller thought this was an update to an existing doc (non-zero
      // expected version) but the doc is gone server-side — e.g.
      // someone else deleted it in the meantime.
      throw new ConflictError('This record no longer exists — it may have been deleted.', null);
    }
    tx.set(ref, { ...clean, version: expectedVersion + 1 });
  });
  record.version = expectedVersion + 1;
}

export async function deleteVideoDoc(id) {
  requireDb();
  await deleteDoc(doc(db, COLLECTION, id));
}

/**
 * Bulk import — used only by the Monday migration flow. Chunks into
 * Firestore batch writes (max ~450/batch) so hundreds of records
 * commit as a handful of atomic batches instead of one write per
 * record. Idempotent: every record's `id` is a stable value derived
 * from its Monday item id (see the import UI), so re-running this
 * with the same input just overwrites the same documents rather than
 * creating duplicates.
 */
export async function importVideosBatch(records, onProgress) {
  requireDb();
  const clean = records.map(stripFileHandles);
  let written = 0;
  for (let i = 0; i < clean.length; i += BATCH_MAX) {
    const chunk = clean.slice(i, i + BATCH_MAX);
    const batch = writeBatch(db);
    chunk.forEach(record => batch.set(doc(db, COLLECTION, record.id), record));
    await batch.commit();
    written += chunk.length;
    if (onProgress) onProgress(written, clean.length);
  }
  return written;
}

/**
 * Reference dictionaries (consignors, sire/dam types) — small enough to
 * live as one document per list rather than one document per item.
 * `key` is 'consignors' | 'sireTypes' | 'damTypes' | 'staff'.
 */
export async function fetchReferenceList(key) {
  if (!db) return null;
  const snap = await getDoc(doc(db, REFERENCE_COLLECTION, key));
  return snap.exists() ? snap.data().items : null;
}

export async function saveReferenceList(key, items) {
  requireDb();
  await setDoc(doc(db, REFERENCE_COLLECTION, key), { items });
}
