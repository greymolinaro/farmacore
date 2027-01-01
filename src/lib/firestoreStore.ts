import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import type { ApiClientRecord, MedicationRecord, SyncAuditEntry } from '../types/pharmacology.ts';
import { db, handleFirestoreError, OperationType } from './firebase.ts';

function clip(val: string | undefined | null, maxLen: number): string {
  const s = (val || '').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function clipList(arr: string[] | undefined, maxItems: number, maxItemLen = 240): string[] {
  if (!arr || !Array.isArray(arr)) return [];
  return arr
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .slice(0, maxItems)
    .map((v) => clip(v, maxItemLen));
}

export async function ensureClinicianProfile(user: User, countryCode = 'GLOBAL_WHO') {
  const path = `users/${user.uid}`;
  try {
    const ref = doc(db, 'users', user.uid);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        displayName: clip(user.displayName || user.email || 'Profesional Clínico', 120),
        role: 'clinician',
        institution: '',
        countryCode: clip(countryCode, 10),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        countryCode: clip(countryCode, 10),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function persistMedicationToFirestore(med: MedicationRecord, ownerId: string) {
  const safeId = med.rxcui.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || '0';
  const path = `medications/${safeId}`;
  try {
    const ref = doc(db, 'medications', safeId);
    const snap = await getDoc(ref);

    const payload = {
      rxcui: safeId,
      normalizedName: clip(med.normalizedName, 200) || 'Medicamento',
      brandNames: clipList(med.brandNames, 15),
      activeIngredient: clip(med.activeIngredient, 200) || clip(med.normalizedName, 200),
      drugType: clip(med.drugType, 120) || 'Fármaco clínico',
      atcCode: clip(med.atcCode, 20),
      atcDescription: clip(med.atcDescription, 240),
      dddValue: clip(med.dddValue, 60),
      whoEmlStatus: med.whoEml.status,
      indications: clip(med.indications, 4000) || 'Ver monografía oficial.',
      pediatricPosology: clip(med.posology.pediatric.summary, 4000) || 'Ver pauta pediátrica.',
      adultPosology: clip(med.posology.adult.summary, 4000) || 'Ver pauta adulta.',
      contraindications: clip(med.contraindications.join(' | '), 4000) || 'Hipersensibilidad al principio activo.',
      warnings: clip(med.warnings.join(' | '), 4000),
      interactions: clip(
        med.interactions.map((i) => `${i.interactingAgent} (${i.severity}): ${i.clinicalManagement}`).join(' | '),
        4000
      ),
      routes: clipList(med.routes, 15),
      presentations: clipList(
        med.presentations.map((p) => `${p.form} ${p.strength} (NDC: ${p.ndc})`),
        25
      ),
      countriesAvailable: clipList(
        med.countryAdaptations.map((c) => c.countryCode),
        30
      ),
      dailymedSetId: clip(med.sources.dailymedSetId, 80),
      medlinePlusUrlEs: clip(med.patientInfo.es.url, 500),
      medlinePlusUrlEn: clip(med.patientInfo.en.url, 500),
      sourceStatus: clip(med.sources.syncOrigin, 60),
      visibility: 'clinical_public',
      ownerId,
      syncedAt: clip(med.sources.lastSyncedAt || new Date().toISOString(), 40),
      updatedAt: serverTimestamp(),
    };

    if (!snap.exists()) {
      await setDoc(ref, {
        ...payload,
        createdAt: serverTimestamp(),
      });
    } else if (snap.data().ownerId === ownerId) {
      await updateDoc(ref, payload);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveSyncAuditToFirestore(audit: SyncAuditEntry, ownerId: string) {
  const safeId = audit.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120) || `audit_${Date.now()}`;
  const path = `syncAudits/${safeId}`;
  try {
    await setDoc(doc(db, 'syncAudits', safeId), {
      ownerId,
      source: clip(audit.source, 80) || 'RxNav',
      queryTerm: clip(audit.queryTerm, 120) || 'Sync',
      recordsAdded: Math.max(0, Math.min(100000, Math.round(audit.recordsAdded))),
      recordsUpdated: Math.max(0, Math.min(100000, Math.round(audit.recordsUpdated))),
      status: audit.status,
      notes: clip(audit.notes, 500),
      executedAt: clip(audit.executedAt, 40),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export function subscribeApiClients(
  ownerId: string,
  onData: (clients: ApiClientRecord[]) => void
): Unsubscribe {
  const path = 'apiClients';
  const q = query(
    collection(db, path),
    where('ownerId', '==', ownerId),
    orderBy('createdAt', 'desc')
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const rows: ApiClientRecord[] = snapshot.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<ApiClientRecord, 'id'>),
      }));
      onData(rows);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

export function subscribeSyncAudits(
  ownerId: string,
  onData: (audits: SyncAuditEntry[]) => void
): Unsubscribe {
  const path = 'syncAudits';
  const q = query(
    collection(db, path),
    where('ownerId', '==', ownerId),
    orderBy('createdAt', 'desc')
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const rows: SyncAuditEntry[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          source: String(data.source || ''),
          queryTerm: String(data.queryTerm || ''),
          recordsAdded: Number(data.recordsAdded || 0),
          recordsUpdated: Number(data.recordsUpdated || 0),
          status: (data.status as SyncAuditEntry['status']) || 'completed',
          notes: String(data.notes || ''),
          executedAt: String(data.executedAt || ''),
        };
      });
      onData(rows);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

export async function createApiClientInFirestore(params: {
  ownerId: string;
  appName: string;
  organization: string;
  apiKeyPrefix: string;
  apiKeyHash: string;
  scopes: string[];
}) {
  const id = `client_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const path = `apiClients/${id}`;
  try {
    await setDoc(doc(db, 'apiClients', id), {
      ownerId: params.ownerId,
      appName: clip(params.appName, 120) || 'Cliente HIS',
      organization: clip(params.organization, 160) || 'Institución Médica',
      apiKeyPrefix: clip(params.apiKeyPrefix, 24),
      apiKeyHash: clip(params.apiKeyHash, 128),
      scopes: clipList(params.scopes, 10),
      status: 'active',
      lastUsedAt: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function revokeApiClientInFirestore(clientId: string) {
  const path = `apiClients/${clientId}`;
  try {
    await updateDoc(doc(db, 'apiClients', clientId), {
      status: 'revoked',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
