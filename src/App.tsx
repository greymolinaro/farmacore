import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { AlertTriangle, DownloadCloud, LogOut, Search } from 'lucide-react';
import { AiIntegrationGuide } from './components/AiIntegrationGuide.tsx';
import { ApiSandbox } from './components/ApiSandbox.tsx';
import { MedicationDetail } from './components/MedicationDetail.tsx';
import { SyncManager } from './components/SyncManager.tsx';
import { auth, googleProvider } from './lib/firebase.ts';
import { safeParseJsonResponse } from './lib/safeFetchJson.ts';
import {
  ensureClinicianProfile,
  persistMedicationToFirestore,
  saveSyncAuditToFirestore,
  subscribeApiClients,
  subscribeSyncAudits,
} from './lib/firestoreStore.ts';
import type {
  AiProviderNotification,
  ApiClientRecord,
  ConcordanceStatus,
  CountryCode,
  CountryProfile,
  DigitizationLogEntry,
  ExpansionProgramStatus,
  ExpansionQueueItem,
  MedicationRecord,
  SupportedLang,
  SyncAuditEntry,
} from './types/pharmacology.ts';

type WorkspaceSection = 'vademecum' | 'who-eml' | 'sync' | 'api' | 'ai-guide';

export default function App() {
  const [section, setSection] = useState<WorkspaceSection>('vademecum');
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const [lang, setLang] = useState<SupportedLang>('es');
  const [medications, setMedications] = useState<MedicationRecord[]>([]);
  const [countries, setCountries] = useState<CountryProfile[]>([]);
  const [selectedRxcui, setSelectedRxcui] = useState<string>('723');

  // Search & filters
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCountry, setSelectedCountry] = useState<CountryCode>('GLOBAL_WHO');
  const [routeFilter, setRouteFilter] = useState('all');
  const [whoEmlFilter, setWhoEmlFilter] = useState('all');
  const [whoSearchQuery, setWhoSearchQuery] = useState('');

  const [loadingMeds, setLoadingMeds] = useState(true);
  const [refreshingRxcui, setRefreshingRxcui] = useState<string | null>(null);
  const [inhrrLoadingRxcui, setInhrrLoadingRxcui] = useState<string | null>(null);
  const [isSyncingBatch, setIsSyncingBatch] = useState(false);
  const [quickIngesting, setQuickIngesting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const attemptedCountryCaptures = useRef<Set<string>>(new Set());

  const [audits, setAudits] = useState<SyncAuditEntry[]>([]);
  const [digitizationLogs, setDigitizationLogs] = useState<DigitizationLogEntry[]>([]);
  const [digitizationCounts, setDigitizationCounts] = useState<{
    sin_discrepancias: number;
    con_discrepancias: number;
    parcial_sin_datos: number;
    total: number;
  }>({
    sin_discrepancias: 0,
    con_discrepancias: 0,
    parcial_sin_datos: 0,
    total: 0,
  });
  const [apiClients, setApiClients] = useState<ApiClientRecord[]>([]);
  const [expansionStatus, setExpansionStatus] = useState<ExpansionProgramStatus | null>(null);
  const [expansionQueue, setExpansionQueue] = useState<ExpansionQueueItem[]>([]);
  const [aiNotifications, setAiNotifications] = useState<AiProviderNotification[]>([]);

  // Firebase Auth listener (mount once)
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      setAuthReady(true);
      if (currentUser) {
        try {
          await ensureClinicianProfile(currentUser, 'GLOBAL_WHO');
        } catch (err) {
          console.error('Error sincronizando perfil clínico:', err);
        }
      }
    });
    return () => unsub();
  }, []);

  // Firestore real-time subscriptions when authenticated
  useEffect(() => {
    if (!authReady || !user) {
      setApiClients([]);
      return;
    }
    const unsubClients = subscribeApiClients(user.uid, (rows) => {
      setApiClients(rows);
    });
    const unsubAudits = subscribeSyncAudits(user.uid, (fsAudits) => {
      if (fsAudits.length > 0) {
        setAudits((prev) => {
          const seen = new Set(prev.map((a) => a.id));
          const merged = [...prev];
          for (const item of fsAudits) {
            if (!seen.has(item.id)) merged.push(item);
          }
          return merged.sort(
            (a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime()
          );
        });
      }
    });
    return () => {
      unsubClients();
      unsubAudits();
    };
  }, [authReady, user]);

  const loadExpansionStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/expansion/status');
      const parsed = await safeParseJsonResponse<{
        status?: ExpansionProgramStatus;
        recentQueue?: ExpansionQueueItem[];
      }>(res);
      if (parsed.ok) {
        setExpansionStatus(parsed.data.status || null);
        setExpansionQueue(parsed.data.recentQueue || []);
      }
    } catch (err) {
      console.error('Error consultando estado de expansión:', err);
    }
  }, []);

  const loadInitialData = useCallback(
    async (targetLang: SupportedLang = lang, retryAttempt = 0) => {
      setLoadingMeds(true);
      try {
        const [medRes, countryRes, auditRes, expRes, digRes, aiNotifRes] = await Promise.all([
          fetch(`/api/v1/medications?limit=100&lang=${targetLang}`),
          fetch('/api/v1/countries'),
          fetch('/api/v1/sync/audits'),
          fetch('/api/v1/expansion/status'),
          fetch('/api/v1/digitization-logs?limit=100'),
          fetch('/api/v1/ai/notifications'),
        ]);

        const isTransientGateway = (s: number) => s === 502 || s === 503 || s === 504;
        if (isTransientGateway(medRes.status) && retryAttempt < 2) {
          setStatusMessage(
            targetLang === 'en'
              ? 'Server is starting up or restarting, retrying automatically...'
              : 'El servidor está iniciando o reiniciándose, reintentando conexión automáticamente...'
          );
          await new Promise((r) => setTimeout(r, 2500));
          await loadInitialData(targetLang, retryAttempt + 1);
          return;
        }

        const [medParsed, countryParsed, auditParsed, expParsed, digParsed, aiNotifParsed] =
          await Promise.all([
            safeParseJsonResponse<{ data?: MedicationRecord[] }>(medRes),
            safeParseJsonResponse<{ data?: CountryProfile[] }>(countryRes),
            safeParseJsonResponse<{ data?: SyncAuditEntry[] }>(auditRes),
            safeParseJsonResponse<{
              status?: ExpansionProgramStatus;
              recentQueue?: ExpansionQueueItem[];
            }>(expRes),
            safeParseJsonResponse<{
              data?: DigitizationLogEntry[];
              counts?: {
                sin_discrepancias: number;
                con_discrepancias: number;
                parcial_sin_datos: number;
                total: number;
              };
            }>(digRes),
            safeParseJsonResponse<{ notifications?: AiProviderNotification[] }>(aiNotifRes),
          ]);

        if (medParsed.ok) {
          setMedications(medParsed.data.data || []);
          setStatusMessage((prev) =>
            prev && /reiniciándose|starting up/i.test(prev) ? null : prev
          );
        } else if (medParsed.data.message) {
          setStatusMessage(medParsed.data.message);
        }
        if (countryParsed.ok) {
          setCountries(countryParsed.data.data || []);
        }
        if (auditParsed.ok) {
          setAudits(auditParsed.data.data || []);
        }
        if (expParsed.ok) {
          setExpansionStatus(expParsed.data.status || null);
          setExpansionQueue(expParsed.data.recentQueue || []);
        }
        if (digParsed.ok) {
          setDigitizationLogs(digParsed.data.data || []);
          if (digParsed.data.counts) {
            setDigitizationCounts(digParsed.data.counts);
          }
        }
        if (aiNotifParsed.ok && Array.isArray(aiNotifParsed.data.notifications)) {
          setAiNotifications(aiNotifParsed.data.notifications);
        }
      } catch (err) {
        if (retryAttempt < 2) {
          setStatusMessage(
            targetLang === 'en'
              ? 'Server is starting up or restarting, retrying automatically...'
              : 'El servidor está iniciando o reiniciándose, reintentando conexión automáticamente...'
          );
          await new Promise((r) => setTimeout(r, 2500));
          await loadInitialData(targetLang, retryAttempt + 1);
          return;
        }
        console.error('Error cargando catálogo farmacológico:', err);
        setStatusMessage(
          targetLang === 'en'
            ? 'Could not connect to local REST service. Check that the server is active.'
            : 'No se pudo conectar con el servicio REST local. Verifica que el servidor esté activo.'
        );
      } finally {
        setLoadingMeds(false);
      }
    },
    [lang]
  );

  const handleDismissAiNotifications = async () => {
    setAiNotifications([]);
    try {
      await fetch('/api/v1/ai/notifications', { method: 'DELETE' });
    } catch {
      // Ignore transient network errors when clearing banner
    }
  };

  useEffect(() => {
    loadInitialData(lang);
  }, [loadInitialData, lang]);

  const handleSignIn = async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      console.error('Error en inicio de sesión:', err);
      setStatusMessage('No se pudo completar el inicio de sesión con Google.');
    }
  };

  const handleSignOut = async () => {
    try {
      await signOut(auth);
    } catch (err) {
      console.error('Error al cerrar sesión:', err);
    }
  };

  const filteredMedications = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return medications.filter((med) => {
      if (q) {
        const hay = [
          med.rxcui,
          med.normalizedName,
          med.activeIngredient,
          med.drugType,
          med.atcCode,
          med.indications,
          med.translations?.es.normalizedName || '',
          med.translations?.en.normalizedName || '',
          ...med.synonyms,
          ...med.brandNames,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }

      if (routeFilter !== 'all') {
        const matchesRoute = med.routes.some((r) =>
          r.toLowerCase().includes(routeFilter.toLowerCase())
        );
        if (!matchesRoute) return false;
      }

      return true;
    });
  }, [medications, searchQuery, routeFilter]);

  const whoEmlMedications = useMemo(() => {
    const q = whoSearchQuery.trim().toLowerCase();
    return medications.filter((med) => {
      if (whoEmlFilter !== 'all' && med.whoEml.status !== whoEmlFilter) {
        return false;
      }
      if (q) {
        const hay = [
          med.rxcui,
          med.normalizedName,
          med.activeIngredient,
          med.atcCode,
          med.whoEml.section,
          med.whoEml.notes,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [medications, whoEmlFilter, whoSearchQuery]);

  const activeMedication = useMemo(() => {
    return (
      filteredMedications.find((m) => m.rxcui === selectedRxcui) ||
      filteredMedications[0] ||
      medications.find((m) => m.rxcui === selectedRxcui) ||
      null
    );
  }, [filteredMedications, medications, selectedRxcui]);

  const activeWhoMedication = useMemo(() => {
    return (
      whoEmlMedications.find((m) => m.rxcui === selectedRxcui) ||
      whoEmlMedications[0] ||
      null
    );
  }, [whoEmlMedications, selectedRxcui]);

  const handleIngestDrug = async (
    queryTerm: string
  ): Promise<{
    ok: boolean;
    message: string;
    notice?: string | null;
    concordanceStatus?: ConcordanceStatus;
    record?: MedicationRecord;
  }> => {
    try {
      const res = await fetch(
        `/api/v1/medications/capture?lang=${lang}&country=${encodeURIComponent(selectedCountry)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: queryTerm, lang, country: selectedCountry }),
        }
      );
      const parsed = await safeParseJsonResponse<{
        data?: MedicationRecord;
        audit?: SyncAuditEntry;
        ingestionNotice?: string | null;
        concordanceReport?: { status?: ConcordanceStatus };
      }>(res);
      if (!parsed.ok || !parsed.data.data) {
        return {
          ok: false,
          message: parsed.data.message || 'No se pudo capturar desde las fuentes.',
        };
      }
      const json = parsed.data;
      const record = json.data as MedicationRecord;
      setMedications((prev) => {
        const without = prev.filter((m) => m.rxcui !== record.rxcui);
        return [record, ...without];
      });
      setSelectedRxcui(record.rxcui);
      if (json.audit) {
        setAudits((prev) => [json.audit!, ...prev]);
        if (user) {
          persistMedicationToFirestore(record, user.uid).catch(console.error);
          saveSyncAuditToFirestore(json.audit, user.uid).catch(console.error);
        }
      }
      void loadExpansionStatus();
      void loadInitialData(lang);
      const notice = (json.ingestionNotice as string | null) || null;
      const concordanceStatus = (json.concordanceReport?.status as ConcordanceStatus) || undefined;
      return {
        ok: true,
        message:
          lang === 'en'
            ? `Monograph synchronized and stored for ${record.normalizedName} (RxCUI ${record.rxcui}).`
            : `Monografía sincronizada y guardada para ${record.normalizedName} (RxCUI ${record.rxcui}).`,
        notice,
        concordanceStatus,
        record,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const handleRefreshLive = async (rxcui: string) => {
    setRefreshingRxcui(rxcui);
    setStatusMessage(null);
    try {
      const res = await fetch(
        `/api/v1/medications/${encodeURIComponent(rxcui)}?live=true&lang=${lang}&country=${encodeURIComponent(selectedCountry)}`
      );
      const parsed = await safeParseJsonResponse<{ data?: MedicationRecord }>(res);
      if (!parsed.ok || !parsed.data.data) {
        setStatusMessage(
          parsed.data.message || 'No se pudieron consultar las fuentes externas en este momento.'
        );
        return;
      }
      const updated = parsed.data.data;
      setMedications((prev) => prev.map((m) => (m.rxcui === updated.rxcui ? updated : m)));
      if (user) {
        persistMedicationToFirestore(updated, user.uid).catch(console.error);
      }
      const rep = updated.concordanceReport;
      if (rep && rep.status !== 'sin_discrepancias') {
        setStatusMessage(`${updated.normalizedName}: ${rep.noticeBanner}`);
      } else {
        setStatusMessage(
          lang === 'en'
            ? `Live sources & numeric posology verified for ${updated.normalizedName}.`
            : `Fuentes en vivo y posología numérica verificadas sin discrepancias para ${updated.normalizedName}.`
        );
      }
      void loadInitialData(lang);
    } catch (err) {
      console.error('Error actualizando desde fuentes externas:', err);
      setStatusMessage('No se pudieron consultar las fuentes externas en este momento.');
    } finally {
      setRefreshingRxcui(null);
    }
  };

  const handleSyncInhrr = async (rxcui: string, customTerm?: string) => {
    setInhrrLoadingRxcui(rxcui);
    setStatusMessage(null);
    try {
      const cleanTerm = customTerm?.trim();
      const res = await fetch(`/api/v1/medications/${encodeURIComponent(rxcui)}/inhrr?lang=${lang}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cleanTerm ? { q: cleanTerm } : {}),
      });
      const parsed = await safeParseJsonResponse<{
        data?: MedicationRecord;
        audit?: SyncAuditEntry;
        snapshot?: { queriedTerm?: string; fichas?: unknown[]; sismedTotalCount?: number };
        ingestionNotice?: string | null;
      }>(res);
      if (!parsed.ok || !parsed.data.data) {
        setStatusMessage(
          parsed.data.message || 'No se pudo conectar con INHRR Venezuela en este momento.'
        );
        return;
      }
      const json = parsed.data;
      const updated = json.data as MedicationRecord;
      setMedications((prev) => prev.map((m) => (m.rxcui === updated.rxcui ? updated : m)));
      if (json.audit) {
        setAudits((prev) => [json.audit!, ...prev]);
      }
      if (user) {
        persistMedicationToFirestore(updated, user.uid).catch(console.error);
        if (json.audit) saveSyncAuditToFirestore(json.audit, user.uid).catch(console.error);
      }
      const snap = json.snapshot;
      const notice = json.ingestionNotice ? ` — Aviso: ${json.ingestionNotice}` : '';
      setStatusMessage(
        (lang === 'en'
          ? `INHRR Venezuela synced (${snap?.queriedTerm || updated.normalizedName}): ${snap?.fichas?.length ?? 0} PDF sheet(s), ${snap?.sismedTotalCount ?? 0} SISMED registration(s).`
          : `INHRR Venezuela consultado (${snap?.queriedTerm || updated.normalizedName}): ${snap?.fichas?.length ?? 0} ficha(s) PDF, ${snap?.sismedTotalCount ?? 0} registro(s) SISMED.`) +
          notice
      );
      void loadInitialData(lang);
    } catch (err) {
      console.error('Error consultando INHRR Venezuela:', err);
      setStatusMessage('No se pudo conectar con INHRR Venezuela en este momento.');
    } finally {
      setInhrrLoadingRxcui(null);
    }
  };

  const handleCaptureCountry = async (
    rxcui: string,
    countryCode: CountryCode,
    customTerm?: string
  ) => {
    setInhrrLoadingRxcui(rxcui);
    setStatusMessage(null);
    try {
      const cleanTerm = customTerm?.trim();
      const res = await fetch(
        `/api/v1/medications/${encodeURIComponent(rxcui)}/country-capture?country=${encodeURIComponent(countryCode)}&lang=${lang}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            country: countryCode,
            lang,
            ...(cleanTerm ? { q: cleanTerm } : {}),
          }),
        }
      );
      const parsed = await safeParseJsonResponse<{
        data?: MedicationRecord;
        audit?: SyncAuditEntry;
        countryNotes?: string;
        aiNotifications?: AiProviderNotification[];
      }>(res);
      if (!parsed.ok || !parsed.data.data) {
        setStatusMessage(
          parsed.data.message || `No se pudo capturar información regulatoria para ${countryCode}.`
        );
        return;
      }
      const updated = parsed.data.data;
      setMedications((prev) => prev.map((m) => (m.rxcui === updated.rxcui ? updated : m)));
      if (parsed.data.audit) {
        setAudits((prev) => [parsed.data.audit!, ...prev]);
      }
      if (user) {
        persistMedicationToFirestore(updated, user.uid).catch(console.error);
        if (parsed.data.audit) saveSyncAuditToFirestore(parsed.data.audit, user.uid).catch(console.error);
      }
      const ca = updated.countryAdaptations.find((c) => c.countryCode === countryCode);
      setStatusMessage(
        lang === 'en'
          ? `Country capture completed (${countryCode}): ${ca?.localPresentations?.length ?? 0} local presentations and ${ca?.supplierLaboratories?.length ?? 0} supplier laboratories.`
          : `Captura para ${ca?.countryName || countryCode} completada: ${ca?.localPresentations?.length ?? 0} presentaciones locales y ${ca?.supplierLaboratories?.length ?? 0} laboratorios proveedores.`
      );
      void loadInitialData(lang);
    } catch (err) {
      console.error(`Error capturando datos para ${countryCode}:`, err);
      setStatusMessage(`No se pudo completar la captura regulatoria para ${countryCode}.`);
    } finally {
      setInhrrLoadingRxcui(null);
    }
  };

  // Auto-capture country presentations, supplier labs & numeric extraction ONLY for the active selectedCountry
  // (Venezuela INHRR/SISMED is triggered strictly when selectedCountry === 'VE')
  const inspectedMedication = section === 'who-eml' ? activeWhoMedication : activeMedication;
  useEffect(() => {
    if (!inspectedMedication || selectedCountry === 'GLOBAL_WHO') return;
    const rxcui = inspectedMedication.rxcui;
    const attemptKey = `${rxcui}:${selectedCountry}`;
    const existingCa = inspectedMedication.countryAdaptations.find(
      (c) => c.countryCode === selectedCountry
    );
    const snap = existingCa?.inhrrSnapshot;
    const legacyEnglishVeSnap = Boolean(
      selectedCountry === 'VE' &&
        snap &&
        snap.fichas.length === 0 &&
        snap.sismedTotalCount === 0 &&
        /\b(MG|TABLET|CAPSULE|SOLUTION|ACID|ORAL|HYDROCHLORIDE|POTASSIUM|SODIUM)\b/i.test(
          snap.queriedTerm || ''
        )
    );
    const needsCountryCapture =
      !existingCa ||
      !existingCa.countryNumericExtraction ||
      !existingCa.localPresentations?.length ||
      (selectedCountry === 'VE' && (!snap || legacyEnglishVeSnap));

    if (!needsCountryCapture || attemptedCountryCaptures.current.has(attemptKey)) return;
    attemptedCountryCaptures.current.add(attemptKey);

    let cancelled = false;
    setInhrrLoadingRxcui(rxcui);
    fetch(
      `/api/v1/medications/${encodeURIComponent(rxcui)}?lang=${lang}&country=${encodeURIComponent(selectedCountry)}`
    )
      .then((res) => safeParseJsonResponse<{ data?: MedicationRecord }>(res))
      .then((parsed) => {
        if (cancelled || !parsed.ok || !parsed.data?.data) return;
        const updated = parsed.data.data;
        setMedications((prev) => prev.map((m) => (m.rxcui === updated.rxcui ? updated : m)));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          setInhrrLoadingRxcui((curr) => (curr === rxcui ? null : curr));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [inspectedMedication, lang, selectedCountry]);

  const handleTriggerBatchSync = async () => {
    setIsSyncingBatch(true);
    try {
      const res = await fetch(`/api/v1/sync?country=${encodeURIComponent(selectedCountry)}`, {
        method: 'POST',
      });
      const parsed = await safeParseJsonResponse<{
        audits?: SyncAuditEntry[];
        notices?: Array<{ medicationName: string; status: string }>;
        syncedCount?: number;
        continuedInBackground?: boolean;
        remainingCount?: number;
      }>(res);
      if (!parsed.ok) {
        setStatusMessage(parsed.data.message || 'Error al ejecutar la sincronización en lote.');
        return;
      }
      const json = parsed.data;
      if (Array.isArray(json.audits)) {
        setAudits((prev) => [...json.audits!, ...prev]);
        if (user) {
          for (const audit of json.audits) {
            saveSyncAuditToFirestore(audit, user.uid).catch(console.error);
          }
        }
      }
      const bgText =
        json.continuedInBackground && json.remainingCount
          ? ` (${json.remainingCount} restante(s) continúan actualizándose en segundo plano)`
          : '';
      if (Array.isArray(json.notices) && json.notices.length > 0) {
        const summary = json.notices
          .slice(0, 3)
          .map((n) => `${n.medicationName} (${n.status})`)
          .join(', ');
        setStatusMessage(
          `Sincronización periódica completada (${json.syncedCount} fármacos)${bgText}. Avisos de concordancia/extracción en: ${summary}. Revisa la Bitácora de Digitalización.`
        );
      } else {
        setStatusMessage(
          `Sincronización periódica completada para ${json.syncedCount ?? 0} fármacos con datos estructurados actualizados${bgText}.`
        );
      }
      await loadInitialData(lang);
    } catch (err) {
      console.error('Error ejecutando ciclo de sincronización:', err);
      setStatusMessage('Error al ejecutar la sincronización en lote.');
    } finally {
      setIsSyncingBatch(false);
    }
  };

  const handleQuickIngestFromSearch = async () => {
    if (!searchQuery.trim()) return;
    setQuickIngesting(true);
    setStatusMessage(null);
    try {
      // Querying /api/v1/medications?q=... automatically captures and stores unknown drugs
      const res = await fetch(
        `/api/v1/medications?q=${encodeURIComponent(searchQuery.trim())}&lang=${lang}&country=${encodeURIComponent(selectedCountry)}`
      );
      const parsed = await safeParseJsonResponse<{ data?: MedicationRecord[] }>(res);
      if (parsed.ok) {
        const found = parsed.data.data || [];
        if (found.length > 0) {
          const record = found[0];
          setMedications((prev) => {
            const without = prev.filter((m) => m.rxcui !== record.rxcui);
            return [record, ...without];
          });
          setSelectedRxcui(record.rxcui);
          setStatusMessage(
            lang === 'en'
              ? `Auto-captured and stored: ${record.normalizedName} (RxCUI ${record.rxcui}).`
              : `Fármaco consultado capturado y almacenado: ${record.normalizedName} (RxCUI ${record.rxcui}).`
          );
          setSearchQuery('');
          await loadInitialData(lang);
          return;
        }
      } else if (parsed.status === 502 || parsed.status === 503 || parsed.status === 504) {
        setStatusMessage(
          parsed.data.message || 'El servidor tardó demasiado o está reiniciándose.'
        );
        return;
      }
      const fallback = await handleIngestDrug(searchQuery.trim());
      setStatusMessage(fallback.message);
      if (fallback.ok) setSearchQuery('');
    } finally {
      setQuickIngesting(false);
    }
  };

  const activeCountryObj = countries.find((c) => c.code === selectedCountry);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Top Bar Contract: Zone 1 Brand — Zone 2 4 Nav Links — Zone 3 1 Primary Action */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200">
        <div className="max-w-[1440px] mx-auto px-6 py-3.5 flex items-center justify-between gap-8">
          <a
            href="#vademecum"
            onClick={(e) => {
              e.preventDefault();
              setSection('vademecum');
            }}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 font-display"
          >
            FarmaCore
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <button
              type="button"
              onClick={() => setSection('vademecum')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                section === 'vademecum'
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent hover:text-slate-900'
              }`}
            >
              {lang === 'en' ? 'Formulary' : 'Vademécum'}
            </button>
            <button
              type="button"
              onClick={() => setSection('who-eml')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                section === 'who-eml'
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent hover:text-slate-900'
              }`}
            >
              {lang === 'en' ? 'WHO EML List' : 'Lista OMS'}
            </button>
            <button
              type="button"
              onClick={() => setSection('sync')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                section === 'sync'
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent hover:text-slate-900'
              }`}
            >
              {lang === 'en' ? 'Sync & Expansion' : 'Sincronización'}
            </button>
            <button
              type="button"
              onClick={() => setSection('api')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                section === 'api'
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent hover:text-slate-900'
              }`}
            >
              API REST
            </button>
            <button
              type="button"
              onClick={() => setSection('ai-guide')}
              className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                section === 'ai-guide'
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent hover:text-slate-900'
              }`}
            >
              {lang === 'en' ? 'AI Guide' : 'Instructivo IA'}
            </button>
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            {user ? (
              <button
                type="button"
                onClick={handleSignOut}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 rounded-md hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                <span className="max-w-[140px] truncate">{user.displayName || user.email}</span>
                <LogOut className="w-3.5 h-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSignIn}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                {lang === 'en' ? 'Clinical Sign In' : 'Acceso Clínico'}
              </button>
            )}
          </div>
        </div>

        {/* Mobile Nav Row */}
        <div className="md:hidden border-t border-slate-100 px-4 py-2 flex items-center gap-4 overflow-x-auto text-xs font-medium text-slate-600">
          {(
            [
              ['vademecum', lang === 'en' ? 'Formulary' : 'Vademécum'],
              ['who-eml', lang === 'en' ? 'WHO EML List' : 'Lista OMS'],
              ['sync', lang === 'en' ? 'Sync & Expansion' : 'Sincronización'],
              ['api', 'API REST'],
              ['ai-guide', lang === 'en' ? 'AI Guide' : 'Instructivo IA'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setSection(key)}
              className={`py-1 whitespace-nowrap shrink-0 ${
                section === key ? 'text-blue-600 font-semibold' : 'text-slate-600'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-6">
        {/* Clinical Context Strip + Workspace Language Toggle */}
        <div className="mb-6 flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4 pb-5 border-b border-slate-200">
          <div>
            <h1 className="text-2xl font-semibold text-slate-900 tracking-tight text-balance">
              {lang === 'en'
                ? 'Clinical Pharmacology Database & REST Service'
                : 'Base Farmacológica Clínica y Servicio REST'}
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              {lang === 'en'
                ? 'Pediatric and adult dosing, presentations, routes, and contraindications synced with RxNorm, openFDA, DailyMed, MedlinePlus Connect, WHO EML & Venezuela (MPPS/INHRR).'
                : 'Posología pediátrica y adulta, presentaciones, vías y contraindicaciones sincronizadas con RxNorm, openFDA, DailyMed, MedlinePlus Connect, OMS EML y Venezuela (MPPS/INHRR).'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 font-mono tabular-nums">
              <span>
                {medications.length} {lang === 'en' ? 'monographs' : 'monografías'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {countries.length || 9} {lang === 'en' ? 'countries' : 'países'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {expansionStatus?.storageMode === 'postgresql' ? 'PostgreSQL' : 'Local DB'}
              </span>
            </div>

            {/* Segmented Language Switcher (ES | EN) in workspace toolbar */}
            <div
              className="inline-flex items-center p-0.5 bg-slate-200/80 rounded-md text-xs font-medium"
              role="group"
              aria-label={lang === 'en' ? 'Database language' : 'Idioma de la información'}
            >
              <button
                type="button"
                onClick={() => setLang('es')}
                className={`px-2.5 py-1 rounded transition-colors whitespace-nowrap ${
                  lang === 'es' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                ES
              </button>
              <button
                type="button"
                onClick={() => setLang('en')}
                className={`px-2.5 py-1 rounded transition-colors whitespace-nowrap ${
                  lang === 'en' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                EN
              </button>
            </div>
          </div>
        </div>

        {aiNotifications.length > 0 && (
          <div
            role="status"
            className={`mb-5 px-4 py-3 rounded-md border text-xs flex items-start justify-between gap-4 ${
              aiNotifications[0].fallbackStatus === 'failed'
                ? 'bg-rose-50 border-rose-200 text-rose-900'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <div className="font-semibold">
                  {lang === 'en'
                    ? 'Gemini API Failover Notification (OpenRouter Free Service)'
                    : 'Notificación de Failover IA (Gemini API → OpenRouter gratuito)'}
                </div>
                <p className="leading-relaxed">{aiNotifications[0].message}</p>
                {aiNotifications.length > 1 && (
                  <p className="text-[11px] opacity-80 font-mono">
                    {lang === 'en'
                      ? `+${aiNotifications.length - 1} additional failover event(s) recorded in this session.`
                      : `+${aiNotifications.length - 1} evento(s) adicional(es) registrado(s) en esta sesión.`}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={handleDismissAiNotifications}
              className="text-xs font-medium hover:underline shrink-0 whitespace-nowrap"
            >
              {lang === 'en' ? 'Dismiss' : 'Descartar'}
            </button>
          </div>
        )}

        {statusMessage && (
          <div className="mb-5 px-4 py-2.5 bg-blue-50 border border-blue-200 rounded-md text-xs text-blue-900 flex items-center justify-between">
            <span>{statusMessage}</span>
            <button
              type="button"
              onClick={() => setStatusMessage(null)}
              className="text-blue-700 hover:underline font-medium"
            >
              {lang === 'en' ? 'Close' : 'Cerrar'}
            </button>
          </div>
        )}

        {section === 'vademecum' && (
          <div className="space-y-5">
            {/* Fast Search & Country/Route Filter Bar (without WHO EML selector) */}
            <div className="bg-white border border-slate-200 rounded-lg p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
              <div className="md:col-span-5">
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="fast-search">
                  {lang === 'en'
                    ? 'Fast search (active ingredient, brand, RxCUI, ATC or indication)'
                    : 'Búsqueda rápida (principio activo, marca, RxCUI, ATC o indicación)'}
                </label>
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="fast-search"
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && filteredMedications.length === 0 && searchQuery.trim().length >= 2) {
                        e.preventDefault();
                        void handleQuickIngestFromSearch();
                      }
                    }}
                    placeholder={
                      lang === 'en'
                        ? 'e.g. Amoxicillin, 723, J01CA04, fever, asthma...'
                        : 'Ej. Amoxicilina, 723, J01CA04, fiebre, asma...'
                    }
                    className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>

              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="med-select">
                  {lang === 'en'
                    ? `Medication (${filteredMedications.length})`
                    : `Fármaco (${filteredMedications.length})`}
                </label>
                <select
                  id="med-select"
                  value={activeMedication?.rxcui || ''}
                  onChange={(e) => setSelectedRxcui(e.target.value)}
                  disabled={loadingMeds || filteredMedications.length === 0}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:opacity-60"
                >
                  {filteredMedications.map((med) => (
                    <option key={med.rxcui} value={med.rxcui}>
                      {med.normalizedName} ({med.atcCode || med.rxcui})
                    </option>
                  ))}
                </select>
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="country-select">
                  {lang === 'en' ? 'Country Adaptation' : 'Adecuación por País'}
                </label>
                <select
                  id="country-select"
                  value={selectedCountry}
                  onChange={(e) => setSelectedCountry(e.target.value as CountryCode)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  {countries.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="route-filter">
                  {lang === 'en' ? 'Route' : 'Vía de administración'}
                </label>
                <select
                  id="route-filter"
                  value={routeFilter}
                  onChange={(e) => setRouteFilter(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="all">{lang === 'en' ? 'All routes' : 'Todas las vías'}</option>
                  <option value="Oral">Oral</option>
                  <option value="Intravenosa">{lang === 'en' ? 'Intravenous (IV)' : 'Intravenosa (IV)'}</option>
                  <option value="Intramuscular">{lang === 'en' ? 'Intramuscular (IM)' : 'Intramuscular (IM)'}</option>
                  <option value="Inhal">{lang === 'en' ? 'Inhalation' : 'Inhalatoria'}</option>
                  <option value="Rectal">Rectal</option>
                </select>
              </div>
            </div>

            {activeCountryObj && (
              <div className="text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-1 px-1">
                <span className="font-semibold text-slate-800">{activeCountryObj.formularyName}</span>
                <span aria-hidden="true">·</span>
                <span>{activeCountryObj.authority}</span>
                <span aria-hidden="true">·</span>
                <span>{activeCountryObj.whoEmlAlignment}</span>
              </div>
            )}

            {!loadingMeds && filteredMedications.length === 0 && (
              <div className="bg-white border border-slate-200 rounded-lg p-6 text-center space-y-3">
                <p className="text-sm font-medium text-slate-800">
                  {lang === 'en'
                    ? `No local matches for "${searchQuery}"`
                    : `Sin coincidencias locales para "${searchQuery}"`}
                </p>
                <p className="text-xs text-slate-500">
                  {lang === 'en'
                    ? 'Every queried medication is automatically captured from RxNav, openFDA, DailyMed & MedlinePlus and saved to the database.'
                    : 'Cada fármaco consultado se captura automáticamente desde RxNav, openFDA, DailyMed y MedlinePlus y queda guardado en la base local.'}
                </p>
                {searchQuery.trim().length >= 2 && (
                  <button
                    type="button"
                    onClick={handleQuickIngestFromSearch}
                    disabled={quickIngesting}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50"
                  >
                    <DownloadCloud className="w-3.5 h-3.5" />
                    {quickIngesting
                      ? lang === 'en'
                        ? 'Querying APIs...'
                        : 'Consultando APIs...'
                      : lang === 'en'
                        ? `Query & Store "${searchQuery}"`
                        : `Consultar y guardar "${searchQuery}"`}
                  </button>
                )}
              </div>
            )}

            {/* Full-Width Clinical Monograph */}
            <section className="min-w-0">
              {loadingMeds ? (
                <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-3">
                  {[1, 2, 3].map((n) => (
                    <div key={n} className="h-16 bg-slate-100 rounded animate-pulse" />
                  ))}
                </div>
              ) : activeMedication ? (
                <MedicationDetail
                  medication={activeMedication}
                  selectedCountry={selectedCountry}
                  countryProfiles={countries}
                  lang={lang}
                  onRefreshLive={handleRefreshLive}
                  isRefreshing={refreshingRxcui === activeMedication.rxcui}
                  onSyncInhrr={handleSyncInhrr}
                  onCaptureCountry={handleCaptureCountry}
                  isSyncingInhrr={inhrrLoadingRxcui === activeMedication.rxcui}
                  activeSearchTerm={searchQuery}
                />
              ) : (
                <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-sm text-slate-500">
                  {lang === 'en'
                    ? 'Search or select a medication above to inspect its clinical monograph.'
                    : 'Busca o selecciona un medicamento arriba para inspeccionar su monografía clínica.'}
                </div>
              )}
            </section>
          </div>
        )}

        {section === 'who-eml' && (
          <div className="space-y-5">
            {/* WHO EML Filter Card */}
            <div className="bg-white border border-slate-200 rounded-lg p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
              <div className="md:col-span-5">
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="eml-filter">
                  {lang === 'en' ? 'WHO EML Status' : 'Lista OMS (WHO EML)'}
                </label>
                <select
                  id="eml-filter"
                  value={whoEmlFilter}
                  onChange={(e) => setWhoEmlFilter(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="all">{lang === 'en' ? 'All classifications' : 'Todos'}</option>
                  <option value="Core">Core ({lang === 'en' ? 'Essential' : 'Esencial'})</option>
                  <option value="Complementary">Complementary</option>
                  <option value="Not Listed">{lang === 'en' ? 'Not Listed' : 'No listado'}</option>
                </select>
              </div>

              <div className="md:col-span-7">
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="who-search">
                  {lang === 'en'
                    ? 'Filter within WHO Essential Medicines List (drug, EML section or ATC)'
                    : 'Filtrar en Lista OMS (fármaco, sección EML o código ATC)'}
                </label>
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="who-search"
                    type="text"
                    value={whoSearchQuery}
                    onChange={(e) => setWhoSearchQuery(e.target.value)}
                    placeholder={
                      lang === 'en'
                        ? 'e.g. Antibacterials, Core, J01CA04...'
                        : 'Ej. Antibacterianos, Core, J01CA04...'
                    }
                    className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>
            </div>

            {/* Linked WHO EML Results Box + Monograph Detail */}
            <div className="grid grid-cols-1 lg:grid-cols-[360px_1fr] gap-6 items-start">
              <aside className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50/70">
                  <span className="text-xs font-semibold text-slate-700">
                    {lang === 'en' ? 'Results' : 'Resultados'} ({whoEmlMedications.length})
                  </span>
                  <span className="text-xs font-mono text-slate-500">WHO EML / ATC</span>
                </div>

                {loadingMeds ? (
                  <div className="p-4 space-y-3">
                    {[1, 2, 3, 4].map((n) => (
                      <div key={n} className="h-16 bg-slate-100 rounded animate-pulse" />
                    ))}
                  </div>
                ) : whoEmlMedications.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500">
                    {lang === 'en'
                      ? 'No medications match the selected WHO EML status.'
                      : 'No hay medicamentos que coincidan con el estatus de Lista OMS seleccionado.'}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 max-h-[760px] overflow-y-auto">
                    {whoEmlMedications.map((med) => {
                      const isSelected = activeWhoMedication?.rxcui === med.rxcui;
                      return (
                        <button
                          key={med.rxcui}
                          type="button"
                          onClick={() => setSelectedRxcui(med.rxcui)}
                          className={`w-full text-left px-4 py-3.5 transition-colors block ${
                            isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex items-baseline justify-between gap-2">
                            <span
                              className={`text-sm font-semibold truncate ${
                                isSelected ? 'text-blue-700' : 'text-slate-900'
                              }`}
                            >
                              {med.normalizedName}
                            </span>
                            <span className="text-[11px] font-mono tabular-nums text-slate-500 shrink-0">
                              {med.rxcui} · {med.atcCode}
                            </span>
                          </div>
                          <p className="mt-0.5 text-xs text-slate-600 truncate">
                            {med.whoEml.section}
                          </p>
                          <p className="mt-1 text-[11px] text-slate-500 truncate">
                            {lang === 'en' ? 'WHO' : 'OMS'} {med.whoEml.status} · {med.whoEml.edition}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                )}
              </aside>

              <section className="min-w-0">
                {activeWhoMedication ? (
                  <MedicationDetail
                    medication={activeWhoMedication}
                    selectedCountry={selectedCountry}
                    countryProfiles={countries}
                    lang={lang}
                    onRefreshLive={handleRefreshLive}
                    isRefreshing={refreshingRxcui === activeWhoMedication.rxcui}
                    onSyncInhrr={handleSyncInhrr}
                    onCaptureCountry={handleCaptureCountry}
                    isSyncingInhrr={inhrrLoadingRxcui === activeWhoMedication.rxcui}
                    activeSearchTerm={whoSearchQuery}
                  />
                ) : (
                  <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-sm text-slate-500">
                    {lang === 'en'
                      ? 'Select a medication from the WHO EML results box to inspect its classification and monograph.'
                      : 'Selecciona un medicamento del cuadro de resultados de Lista OMS para inspeccionar su ficha.'}
                  </div>
                )}
              </section>
            </div>
          </div>
        )}

        {section === 'sync' && (
          <SyncManager
            audits={audits}
            digitizationLogs={digitizationLogs}
            digitizationCounts={digitizationCounts}
            countries={countries}
            selectedCountry={selectedCountry}
            expansionStatus={expansionStatus}
            expansionQueue={expansionQueue}
            onIngestDrug={handleIngestDrug}
            onTriggerBatchSync={handleTriggerBatchSync}
            onRefreshExpansion={async () => {
              await loadInitialData(lang);
            }}
            isSyncing={isSyncingBatch}
          />
        )}

        {section === 'api' && (
          <ApiSandbox
            user={user}
            apiClients={apiClients}
            onSignInRequest={handleSignIn}
          />
        )}

        {section === 'ai-guide' && <AiIntegrationGuide />}
      </main>

      <footer className="border-t border-slate-200 bg-white mt-12">
        <div className="max-w-[1440px] mx-auto px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-500">
          <span>
            FarmaCore — {lang === 'en' ? 'Clinical Pharmacology Platform' : 'Plataforma Farmacológica Clínica'}. Fuentes: RxNorm/RxNav, openFDA, DailyMed, MedlinePlus Connect, ATC/DDD, OMS EML & INHRR/MPPS Venezuela.
          </span>
          <span>
            {lang === 'en'
              ? 'Clinical decision support tool; does not replace medical judgment or local regulatory labeling.'
              : 'Herramienta de soporte clínico; no sustituye el criterio médico ni la ficha técnica regulatoria local vigente.'}
          </span>
        </div>
      </footer>
    </div>
  );
}
