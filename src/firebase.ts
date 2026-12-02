import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  type User,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  getDocs,
  onSnapshot,
  serverTimestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export const BOOTSTRAPPED_ADMIN_EMAIL = 'bernsteinharry2222@gmail.com';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
testConnection();

export interface UserProfile {
  uid: string;
  displayName: string;
  email: string;
  role: 'student' | 'teacher';
  acceptedTerms: boolean;
}

export interface WordStat {
  level: number;
  seen: number;
  correct: number;
  missed: number;
  streak: number;
  nextDue: string | null;
  lastRevisedDate?: string;
}

export interface StudyPlanDay {
  dayNum: number;
  dateStr: string;
  isSafety: boolean;
  newIds: number[];
  reviewIds: number[];
  done?: boolean;
  autoCompleted?: boolean;
  completedDate?: string;
}

export interface StudyPlan {
  targetDate: string;
  wordIds: number[];
  days: StudyPlanDay[];
}

export interface TestAttempt {
  id: string;
  paperId: string | null;
  kind: 'wednesday' | 'exam';
  title: string;
  date: string;
  score: number;
  total: number;
  percent: number;
  missedIds: number[];
}

export interface RevisionLogEntry {
  date: string;
  count: number;
  accuracy: number;
  masteredGained: number;
}

export interface UserProgressState {
  wordStats: Record<string, WordStat>;
  selectedIds: number[];
  targetDate: string;
  studyPlan: StudyPlan | null;
  testHistory: TestAttempt[];
  revisionLog: RevisionLogEntry[];
}

export interface PaperConfig {
  wedCount?: number;
  wedDir?: 'lat2eng' | 'eng2lat' | 'mixed';
  wedStyle?: 'type' | 'mcq';
  examSecA?: number;
  examSecB?: number;
  examTimer?: number;
}

export interface SavedPaper {
  id: string;
  ownerId: string;
  ownerName: string;
  shared: boolean;
  kind: 'wednesday' | 'exam';
  name: string;
  scheduledDate: string;
  wordIds: number[];
  config: PaperConfig;
}

export interface ClassMemberSummary {
  id: string;
  name: string;
  role: string;
  email: string;
  masteredCount: number;
  testsTaken: number;
  sessionsDone: number;
  lastScore: number | null;
}

function sanitizeDisplayName(raw: string | null | undefined, email: string): string {
  const cleaned = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (cleaned.length >= 1) return cleaned;
  const local = (email || '').split('@')[0]?.replace(/[._-]+/g, ' ').trim();
  return (local || 'Scholar').slice(0, 80);
}

function sanitizeIsoDate(val: unknown): string {
  const s = String(val || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function sanitizeWordIds(ids: unknown): number[] {
  if (!Array.isArray(ids)) return [];
  const unique = new Set<number>();
  for (const item of ids) {
    const n = Math.trunc(Number(item));
    if (Number.isInteger(n) && n >= 1 && n <= 450) {
      unique.add(n);
      if (unique.size >= 450) break;
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

export async function signInWithGooglePopup(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeAuthState(cb: (user: User | null) => void): Unsubscribe {
  return onAuthStateChanged(auth, cb);
}

export async function ensureUserProfile(user: User): Promise<UserProfile> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const data = snap.data();
      return {
        uid: user.uid,
        displayName: String(data.displayName || sanitizeDisplayName(user.displayName, user.email || '')),
        email: String(data.email || user.email || ''),
        role: data.role === 'teacher' ? 'teacher' : 'student',
        acceptedTerms: Boolean(data.acceptedTerms),
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  const email = String(user.email || '').trim().slice(0, 200);
  const displayName = sanitizeDisplayName(user.displayName, email);
  const profilePayload = {
    uid: user.uid,
    displayName,
    email,
    role: 'student' as const,
    acceptedTerms: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(ref, profilePayload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }

  return {
    uid: user.uid,
    displayName,
    email,
    role: 'student',
    acceptedTerms: true,
  };
}

export async function updateUserDisplayName(uid: string, nextName: string): Promise<string> {
  const cleanName = nextName.replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!cleanName) throw new Error('Please enter a display name.');
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      displayName: cleanName,
      updatedAt: serverTimestamp(),
    });
    return cleanName;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function loadUserProgress(uid: string): Promise<Partial<UserProgressState> | null> {
  const path = `users/${uid}/private/progress`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'private', 'progress'));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      wordStats: (data.wordStats && typeof data.wordStats === 'object' ? data.wordStats : {}) as Record<string, WordStat>,
      selectedIds: sanitizeWordIds(data.selectedIds),
      targetDate: sanitizeIsoDate(data.targetDate),
      studyPlan: (data.studyPlan && typeof data.studyPlan === 'object' ? data.studyPlan : null) as StudyPlan | null,
      testHistory: Array.isArray(data.testHistory) ? (data.testHistory as TestAttempt[]).slice(0, 60) : [],
      revisionLog: Array.isArray(data.revisionLog) ? (data.revisionLog as RevisionLogEntry[]).slice(0, 40) : [],
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveUserProgress(uid: string, state: UserProgressState): Promise<void> {
  const path = `users/${uid}/private/progress`;
  const cleanWordStats: Record<string, WordStat> = {};
  let masteredCount = 0;

  for (const [k, v] of Object.entries(state.wordStats || {})) {
    const numId = Number(k);
    if (!Number.isInteger(numId) || numId < 1 || numId > 450) continue;
    if (Object.keys(cleanWordStats).length >= 450) break;
    const lvl = Math.max(0, Math.min(3, Math.trunc(Number(v?.level || 0))));
    if (lvl >= 3) masteredCount++;
    const entry: WordStat = {
      level: lvl,
      seen: Math.max(0, Math.trunc(Number(v?.seen || 0))),
      correct: Math.max(0, Math.trunc(Number(v?.correct || 0))),
      missed: Math.max(0, Math.trunc(Number(v?.missed || 0))),
      streak: Math.max(0, Math.trunc(Number(v?.streak || 0))),
      nextDue: v?.nextDue ? sanitizeIsoDate(v.nextDue) || null : null,
    };
    if (v?.lastRevisedDate) {
      const lr = sanitizeIsoDate(v.lastRevisedDate);
      if (lr) entry.lastRevisedDate = lr;
    }
    cleanWordStats[String(numId)] = entry;
  }

  let cleanStudyPlan: StudyPlan | null = null;
  if (state.studyPlan && typeof state.studyPlan === 'object' && Array.isArray(state.studyPlan.days)) {
    cleanStudyPlan = {
      targetDate: sanitizeIsoDate(state.studyPlan.targetDate),
      wordIds: sanitizeWordIds(state.studyPlan.wordIds),
      days: state.studyPlan.days.slice(0, 400).map((d, idx) => ({
        dayNum: Math.trunc(Number(d.dayNum || idx + 1)),
        dateStr: sanitizeIsoDate(d.dateStr),
        isSafety: Boolean(d.isSafety),
        newIds: sanitizeWordIds(d.newIds),
        reviewIds: sanitizeWordIds(d.reviewIds),
        done: Boolean(d.done),
        autoCompleted: Boolean(d.autoCompleted),
        ...(d.completedDate ? { completedDate: sanitizeIsoDate(d.completedDate) } : {}),
      })),
    };
  }

  const payload = {
    ownerId: uid,
    wordStats: cleanWordStats,
    selectedIds: sanitizeWordIds(state.selectedIds),
    targetDate: sanitizeIsoDate(state.targetDate),
    studyPlan: cleanStudyPlan,
    testHistory: (Array.isArray(state.testHistory) ? state.testHistory : []).slice(0, 60),
    revisionLog: (Array.isArray(state.revisionLog) ? state.revisionLog : []).slice(0, 40),
    masteredCount: Math.max(0, Math.min(450, masteredCount)),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, 'users', uid, 'private', 'progress'), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

function docToSavedPaper(id: string, data: Record<string, unknown>): SavedPaper {
  return {
    id,
    ownerId: String(data.ownerId || ''),
    ownerName: String(data.ownerName || 'Class'),
    shared: Boolean(data.shared),
    kind: data.kind === 'exam' ? 'exam' : 'wednesday',
    name: String(data.name || 'Untitled Paper'),
    scheduledDate: sanitizeIsoDate(data.scheduledDate),
    wordIds: sanitizeWordIds(data.wordIds),
    config: (data.config && typeof data.config === 'object' ? data.config : {}) as PaperConfig,
  };
}

export function subscribePapersForUser(
  uid: string,
  onUpdate: (papers: SavedPaper[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const ownedMap = new Map<string, SavedPaper>();
  const sharedMap = new Map<string, SavedPaper>();

  const emitMerged = () => {
    const merged = new Map<string, SavedPaper>();
    sharedMap.forEach((p, id) => merged.set(id, p));
    ownedMap.forEach((p, id) => merged.set(id, p));
    const list = Array.from(merged.values()).sort((a, b) => {
      if (a.scheduledDate && b.scheduledDate && a.scheduledDate !== b.scheduledDate) {
        return a.scheduledDate.localeCompare(b.scheduledDate);
      }
      return a.name.localeCompare(b.name);
    });
    onUpdate(list);
  };

  const ownedQuery = query(collection(db, 'papers'), where('ownerId', '==', uid));
  const sharedQuery = query(collection(db, 'papers'), where('shared', '==', true));

  const unsubOwned = onSnapshot(
    ownedQuery,
    (snap) => {
      ownedMap.clear();
      snap.forEach((d) => {
        ownedMap.set(d.id, docToSavedPaper(d.id, d.data() as Record<string, unknown>));
      });
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'papers');
      } catch (e) {
        if (onError && e instanceof Error) onError(e);
      }
    }
  );

  const unsubShared = onSnapshot(
    sharedQuery,
    (snap) => {
      sharedMap.clear();
      snap.forEach((d) => {
        sharedMap.set(d.id, docToSavedPaper(d.id, d.data() as Record<string, unknown>));
      });
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'papers');
      } catch (e) {
        if (onError && e instanceof Error) onError(e);
      }
    }
  );

  return () => {
    unsubOwned();
    unsubShared();
  };
}

function sanitizePaperConfig(raw: PaperConfig | undefined): PaperConfig {
  const cfg = raw || {};
  const wedDir = cfg.wedDir === 'eng2lat' || cfg.wedDir === 'mixed' ? cfg.wedDir : 'lat2eng';
  const wedStyle = cfg.wedStyle === 'mcq' ? 'mcq' : 'type';
  return {
    wedCount: Math.max(1, Math.min(999, Math.trunc(Number(cfg.wedCount || 999)))),
    wedDir,
    wedStyle,
    examSecA: Math.max(0, Math.min(999, Math.trunc(Number(cfg.examSecA ?? 999)))),
    examSecB: Math.max(0, Math.min(450, Math.trunc(Number(cfg.examSecB ?? 10)))),
    examTimer: Math.max(0, Math.min(180, Math.trunc(Number(cfg.examTimer ?? 15)))),
  };
}

export async function savePaperToFirestore(
  uid: string,
  ownerName: string,
  paper: Omit<SavedPaper, 'id' | 'ownerId' | 'ownerName'> & { id?: string }
): Promise<SavedPaper> {
  const cleanName = String(paper.name || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!cleanName) throw new Error('Please give this test or exam a name.');
  const wordIds = sanitizeWordIds(paper.wordIds);
  if (!wordIds.length) throw new Error('Select or scan at least one official OCR GCSE word.');

  const cleanOwnerName = sanitizeDisplayName(ownerName, '');
  const kind = paper.kind === 'exam' ? 'exam' : 'wednesday';
  const scheduledDate = sanitizeIsoDate(paper.scheduledDate);
  const shared = Boolean(paper.shared);
  const config = sanitizePaperConfig(paper.config);

  const rawId = (paper.id || '').trim();
  const isValidExistingId = /^[a-zA-Z0-9_-]{1,128}$/.test(rawId);
  const paperId = isValidExistingId
    ? rawId
    : `p-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const path = `papers/${paperId}`;
  const ref = doc(db, 'papers', paperId);

  let existsAlready = false;
  if (isValidExistingId) {
    try {
      const snap = await getDoc(ref);
      existsAlready = snap.exists();
    } catch {
      existsAlready = false;
    }
  }

  if (existsAlready) {
    try {
      await updateDoc(ref, {
        ownerName: cleanOwnerName,
        shared,
        kind,
        name: cleanName,
        scheduledDate,
        wordIds,
        config,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    try {
      await setDoc(ref, {
        id: paperId,
        ownerId: uid,
        ownerName: cleanOwnerName,
        shared,
        kind,
        name: cleanName,
        scheduledDate,
        wordIds,
        config,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  }

  return {
    id: paperId,
    ownerId: uid,
    ownerName: cleanOwnerName,
    shared,
    kind,
    name: cleanName,
    scheduledDate,
    wordIds,
    config,
  };
}

export async function deletePaperFromFirestore(paperId: string): Promise<void> {
  const path = `papers/${paperId}`;
  try {
    await deleteDoc(doc(db, 'papers', paperId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deleteUserAccountData(uid: string): Promise<void> {
  // Delete papers owned by this user
  try {
    const ownedSnap = await getDocs(query(collection(db, 'papers'), where('ownerId', '==', uid)));
    for (const d of ownedSnap.docs) {
      await deleteDoc(d.ref);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, 'papers');
  }

  // Delete private progress subdocument first (before parent user doc!)
  try {
    await deleteDoc(doc(db, 'users', uid, 'private', 'progress'));
  } catch {
    // Ignore if progress doc was never created
  }

  // Delete user profile document
  try {
    await deleteDoc(doc(db, 'users', uid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${uid}`);
  }

  await signOut(auth);
}

export async function fetchAdminClassProgress(): Promise<ClassMemberSummary[]> {
  const current = auth.currentUser;
  if (!current || !current.emailVerified || current.email !== BOOTSTRAPPED_ADMIN_EMAIL) {
    return [];
  }
  try {
    const usersSnap = await getDocs(collection(db, 'users'));
    const summaries: ClassMemberSummary[] = [];
    for (const userDoc of usersSnap.docs) {
      const u = userDoc.data();
      let masteredCount = 0;
      let testsTaken = 0;
      let sessionsDone = 0;
      let lastScore: number | null = null;
      try {
        const progSnap = await getDoc(doc(db, 'users', userDoc.id, 'private', 'progress'));
        if (progSnap.exists()) {
          const p = progSnap.data();
          masteredCount = Number(p.masteredCount || 0);
          const hist = Array.isArray(p.testHistory) ? p.testHistory : [];
          testsTaken = hist.length;
          if (hist.length && typeof hist[0]?.percent === 'number') {
            lastScore = hist[0].percent;
          }
          sessionsDone = Array.isArray(p.revisionLog) ? p.revisionLog.length : 0;
        }
      } catch {
        // User may not have saved progress yet
      }
      summaries.push({
        id: userDoc.id,
        name: String(u.displayName || 'Scholar'),
        role: String(u.role || 'student'),
        email: String(u.email || ''),
        masteredCount,
        testsTaken,
        sessionsDone,
        lastScore,
      });
    }
    return summaries.sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'users');
  }
}
