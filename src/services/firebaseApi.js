import { initializeApp } from 'firebase/app';
import {
   doc,
   getDoc,
   initializeFirestore,
   onSnapshot,
   runTransaction,
   setDoc
} from 'firebase/firestore';
import { firebaseConfig } from '../config/firebase.js';

const ROOM_COLLECTION = 'rooms';
const CODE_TO_STATUS = Object.freeze({
   'permission-denied': 403,
   unauthenticated: 401,
   'resource-exhausted': 429,
   'invalid-argument': 400
});

let dbInstance = null;
const getDb = () => {
   if (!dbInstance) {
      const app = initializeApp(firebaseConfig);
      dbInstance = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
   }
   return dbInstance;
};

const roomRef = (roomId) => doc(getDb(), ROOM_COLLECTION, roomId);
const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// Version of the stored state doubles as the optimistic-concurrency token.
const versionToken = (state) => String(state?.version ?? 0);

const parseSnapshot = (snapshot) => {
   if (!snapshot.exists()) return { ok: false, notFound: true };
   const payload = snapshot.data()?.payload;
   if (typeof payload !== 'string') return { ok: false, status: 500 };
   const state = JSON.parse(payload);
   return { ok: true, state, updateTime: versionToken(state) };
};

const toErrorResult = (error, durationMs) => ({
   ok: false,
   status: CODE_TO_STATUS[error?.code] || undefined,
   errorMessage: error?.message || 'firestore_error',
   durationMs
});

export const getRoomDoc = async (roomId) => {
   const started = nowMs();
   try {
      const snapshot = await getDoc(roomRef(roomId));
      return { ...parseSnapshot(snapshot), durationMs: Math.round(nowMs() - started) };
   } catch (error) {
      return toErrorResult(error, Math.round(nowMs() - started));
   }
};

const CONFLICT = Symbol('conflict');

export const patchRoomDoc = async (roomId, state, options = {}) => {
   const started = nowMs();
   const ref = roomRef(roomId);
   const payload = JSON.stringify(state);
   try {
      if (options.createOnly) {
         await runTransaction(getDb(), async (tx) => {
            if ((await tx.get(ref)).exists()) throw CONFLICT;
            tx.set(ref, { payload });
         });
      } else if (options.updateTime) {
         await runTransaction(getDb(), async (tx) => {
            const snapshot = await tx.get(ref);
            if (!snapshot.exists()) throw Object.assign(new Error('not_found'), { code: 'not-found' });
            const current = parseSnapshot(snapshot);
            if (!current.ok || current.updateTime !== options.updateTime) throw CONFLICT;
            tx.set(ref, { payload });
         });
      } else {
         await setDoc(ref, { payload });
      }
      return { ok: true, updateTime: versionToken(state), durationMs: Math.round(nowMs() - started) };
   } catch (error) {
      const durationMs = Math.round(nowMs() - started);
      if (error === CONFLICT) return { ok: false, conflict: true, durationMs };
      if (error?.code === 'not-found') return { ok: false, notFound: true, durationMs };
      return toErrorResult(error, durationMs);
   }
};

/** Push-based room listener. Returns an unsubscribe function. */
export const subscribeRoomDoc = (roomId, onDoc, onError) =>
   onSnapshot(
      roomRef(roomId),
      (snapshot) => {
         if (snapshot.metadata.hasPendingWrites) return;
         onDoc(parseSnapshot(snapshot));
      },
      (error) => onError(toErrorResult(error, 0))
   );
