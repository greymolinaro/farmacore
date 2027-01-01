import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  DownloadCloud,
  ExternalLink,
  FileSearch,
  Play,
  RefreshCw,
  Save,
  Search,
  Upload,
} from 'lucide-react';
import { safeParseJsonResponse } from '../lib/safeFetchJson.ts';
import type {
  ConcordanceStatus,
  CountryCode,
  CountryProfile,
  DigitizationLogEntry,
  ExpansionProgramStatus,
  ExpansionQueueItem,
  MedicationRecord,
  RegulatoryDocumentAuditSummary,
  SyncAuditEntry,
} from '../types/pharmacology.ts';

interface Props {
  audits: SyncAuditEntry[];
  digitizationLogs: DigitizationLogEntry[];
  digitizationCounts: {
    sin_discrepancias: number;
    con_discrepancias: number;
    parcial_sin_datos: number;
    total: number;
  };
  countries: CountryProfile[];
  selectedCountry: CountryCode;
  expansionStatus: ExpansionProgramStatus | null;
  expansionQueue: ExpansionQueueItem[];
  onIngestDrug: (query: string) => Promise<{
    ok: boolean;
    message: string;
    notice?: string | null;
    concordanceStatus?: ConcordanceStatus;
    record?: MedicationRecord;
  }>;
  onTriggerBatchSync: () => Promise<void>;
  onRefreshExpansion: () => Promise<void>;
  isSyncing: boolean;
}

const PUBLIC_SOURCES = [
  {
    name: 'RxNorm / RxNav (NLM)',
    cadence: 'Diaria + Descubrimiento TTY=IN',
    role: 'Normalización de principios activos, sinónimos, marcas, RxCUI, código ATC y cola maestra de expansión.',
    url: 'https://lhncbc.nlm.nih.gov/RxNav/APIs/RxNormAPIs.html',
  },
  {
    name: 'openFDA Drug Label',
    cadence: 'Sincronización semanal',
    role: 'Etiquetas regulatorias FDA, códigos NDC, indicaciones, uso pediátrico, advertencias e interacciones.',
    url: 'https://open.fda.gov/apis/drug/label/',
  },
  {
    name: 'DailyMed SPL v2',
    cadence: 'Sincronización semanal / mensual',
    role: 'Insertos oficiales estructurados SPL (XML/ZIP/PDF) indexados por SETID y versión.',
    url: 'https://dailymed.nlm.nih.gov/dailymed/app-support-web-services.cfm',
  },
  {
    name: 'MedlinePlus Connect',
    cadence: 'Sincronización mensual (< 100 req/min)',
    role: 'Resúmenes y enlaces comprensibles para pacientes en español e inglés vinculados por RxCUI o NDC.',
    url: 'https://medlineplus.gov/medlineplus-connect/web-service/',
  },
  {
    name: 'ATC/DDD & Lista Modelo OMS (WHO EML)',
    cadence: 'Revisión anual / por país',
    role: 'Clasificación anatómica-terapéutica-química, Dosis Diaria Definida (DDD) y adecuación a formularios nacionales.',
    url: 'https://www.who.int/groups/expert-committee-on-selection-and-use-of-essential-medicines/essential-medicines-lists',
  },
  {
    name: 'Fuentes Regulatorias por País (AEMPS ES, INVIMA CO, FDA US, INHRR VE)',
    cadence: 'Captura bajo demanda según país seleccionado',
    role: 'Presentaciones locales, laboratorios proveedores y extracción numérica por país (Venezuela INHRR PDF + SISMED solo al seleccionar VE).',
    url: 'https://inhrr.gob.ve/sismed/productos-farma',
  },
];

export function SyncManager({
  audits,
  digitizationLogs,
  digitizationCounts,
  countries,
  selectedCountry,
  expansionStatus,
  expansionQueue,
  onIngestDrug,
  onTriggerBatchSync,
  onRefreshExpansion,
  isSyncing,
}: Props) {
  const [ingestTerm, setIngestTerm] = useState('');
  const [ingestLoading, setIngestLoading] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [runningDaily, setRunningDaily] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [quotaInput, setQuotaInput] = useState<string>(String(expansionStatus?.dailyQuota ?? 15));
  const [savingQuota, setSavingQuota] = useState(false);
  const [feedback, setFeedback] = useState<{
    ok: boolean;
    text: string;
    notice?: string | null;
    concordanceStatus?: ConcordanceStatus;
  } | null>(null);
  const [logFilter, setLogFilter] = useState<'all' | 'sin_discrepancias' | 'avisos'>('all');

  // Regulatory AI PDF / Literature Reader state
  const [regCountry, setRegCountry] = useState<CountryCode>('VE');
  const [regAuthority, setRegAuthority] = useState('MPPS / INHRR / SACS');
  const [regDocTitle, setRegDocTitle] = useState('');
  const [regSourceType, setRegSourceType] = useState<'pdf_base64' | 'url' | 'text'>('pdf_base64');
  const [regPdfFile, setRegPdfFile] = useState<File | null>(null);
  const [regUrl, setRegUrl] = useState('');
  const [regText, setRegText] = useState('');
  const [regAutoIngest, setRegAutoIngest] = useState(true);
  const [regLoading, setRegLoading] = useState(false);
  const [regFeedback, setRegFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [regSummary, setRegSummary] = useState<RegulatoryDocumentAuditSummary | null>(null);

  useEffect(() => {
    if (expansionStatus?.dailyQuota !== undefined) {
      setQuotaInput(String(expansionStatus.dailyQuota));
    }
  }, [expansionStatus?.dailyQuota]);

  const handleCountryChange = (nextCode: CountryCode) => {
    setRegCountry(nextCode);
    const match = countries.find((c) => c.code === nextCode);
    if (match) {
      setRegAuthority(match.authority);
    }
  };

  const handleIngest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ingestTerm.trim()) return;
    setIngestLoading(true);
    setFeedback(null);
    try {
      const res = await onIngestDrug(ingestTerm.trim());
      setFeedback({
        ok: res.ok,
        text: res.message,
        notice: res.notice,
        concordanceStatus: res.concordanceStatus,
      });
      if (res.ok) setIngestTerm('');
    } finally {
      setIngestLoading(false);
    }
  };

  const handleDiscoverCatalog = async () => {
    setDiscovering(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/v1/expansion/discover', { method: 'POST' });
      const { ok, data: json } = await safeParseJsonResponse(res);
      if (!ok) {
        setFeedback({ ok: false, text: String(json.message || 'No se pudo descubrir el catálogo.') });
      } else {
        const sourcesList = Array.isArray(json.sourcesChecked) ? json.sourcesChecked.join(', ') : '';
        setFeedback({
          ok: true,
          text: `Catálogo analizado (${sourcesList}): ${json.discoveredNew} fármacos nuevos encolados (total en cola: ${json.totalQueue}).`,
        });
        await onRefreshExpansion();
      }
    } catch (err) {
      setFeedback({ ok: false, text: String(err) });
    } finally {
      setDiscovering(false);
    }
  };

  const handleRunExpansionBatch = async (count?: number) => {
    setRunningDaily(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/v1/expansion/run-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(count ? { count } : {}),
      });
      const { ok, data: json } = await safeParseJsonResponse(res);
      if (!ok) {
        setFeedback({ ok: false, text: String(json.message || 'Error ejecutando lote de expansión.') });
      } else if (json.skippedReason) {
        setFeedback({ ok: true, text: String(json.skippedReason) });
      } else if (json.continuedInBackground) {
        setFeedback({
          ok: true,
          text: `Lote iniciado: ${json.processed} procesado(s) (${json.added} nuevos). Los ${json.remainingQueued ?? 'restantes'} fármacos de la cuota continúan procesándose en segundo plano sin bloquear la conexión.`,
        });
      } else {
        setFeedback({
          ok: true,
          text: `Lote completado: ${json.processed} procesados, ${json.added} nuevos fármacos bilingües guardados, ${json.failed} errores.`,
        });
      }
      await onRefreshExpansion();
    } catch (err) {
      setFeedback({ ok: false, text: String(err) });
    } finally {
      setRunningDaily(false);
    }
  };

  const handleToggleAuto = async () => {
    if (!expansionStatus) return;
    setTogglingAuto(true);
    try {
      const res = await fetch('/api/v1/expansion/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoEnabled: !expansionStatus.autoEnabled }),
      });
      const { ok, data: json } = await safeParseJsonResponse(res);
      if (ok) {
        await onRefreshExpansion();
      } else {
        setFeedback({ ok: false, text: String(json.message || 'No se pudo cambiar el estado automático.') });
      }
    } catch (err) {
      setFeedback({ ok: false, text: String(err) });
    } finally {
      setTogglingAuto(false);
    }
  };

  const handleSaveDailyQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Math.floor(Number(quotaInput));
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 200) {
      setFeedback({
        ok: false,
        text: 'Ingresa una cuota diaria válida entre 1 y 200 fármacos por día.',
      });
      return;
    }

    setSavingQuota(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/v1/expansion/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dailyQuota: parsed }),
      });
      const { ok, data: json } = await safeParseJsonResponse(res);
      if (!ok) {
        setFeedback({ ok: false, text: String(json.message || 'No se pudo actualizar la cuota diaria.') });
      } else {
        setFeedback({
          ok: true,
          text: `Configuración guardada: el programa automático incorporará ${parsed} fármacos diarios.`,
        });
        await onRefreshExpansion();
      }
    } catch (err) {
      setFeedback({ ok: false, text: String(err) });
    } finally {
      setSavingQuota(false);
    }
  };

  const handlePdfFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 15 * 1024 * 1024) {
      setRegFeedback({
        ok: false,
        text: 'El archivo PDF supera el límite máximo permitido de 15 MB.',
      });
      return;
    }
    setRegFeedback(null);
    setRegPdfFile(file);
    if (!regDocTitle.trim()) {
      setRegDocTitle(file.name.replace(/\.pdf$/i, ''));
    }
  };

  const handleRunRegulatoryAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegLoading(true);
    setRegFeedback(null);
    setRegSummary(null);

    try {
      let res: Response;
      if (regSourceType === 'pdf_base64') {
        if (!regPdfFile) {
          setRegFeedback({ ok: false, text: 'Selecciona un archivo PDF primero.' });
          return;
        }
        const params = new URLSearchParams({
          countryCode: regCountry,
          authority: regAuthority.trim(),
          documentTitle: regDocTitle.trim() || regPdfFile.name.replace(/\.pdf$/i, ''),
          fileName: regPdfFile.name,
          autoIngestMissing: String(regAutoIngest),
        });
        res = await fetch(`/api/v1/regulatory/extract-pdf?${params.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/pdf' },
          body: regPdfFile,
        });
      } else {
        res = await fetch('/api/v1/regulatory/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            countryCode: regCountry,
            authority: regAuthority.trim(),
            documentTitle: regDocTitle.trim() || undefined,
            sourceType: regSourceType,
            sourceUrl: regSourceType === 'url' ? regUrl.trim() : undefined,
            textContent: regSourceType === 'text' ? regText.trim() : undefined,
            autoIngestMissing: regAutoIngest,
          }),
        });
      }

      const { ok, data: json } = await safeParseJsonResponse(res);
      if (!ok) {
        setRegFeedback({
          ok: false,
          text: String(json.message || 'No se pudo procesar el documento regulatorio.'),
        });
        await onRefreshExpansion();
        return;
      }

      const summary = json as unknown as RegulatoryDocumentAuditSummary;
      setRegSummary(summary);
      const failoverNote =
        summary.aiNotifications && summary.aiNotifications.length > 0
          ? ` · Aviso IA: ${summary.aiNotifications[0].message}`
          : summary.aiProviderUsed
            ? ` · Motor IA: ${summary.aiProviderUsed}`
            : '';
      setRegFeedback({
        ok: true,
        text: `Lectura completada para "${summary.documentTitle}" (${summary.countryCode}): ${summary.totalExtracted} principios activos extraídos, ${summary.matchedAndUpdated} actualizados, ${summary.newlyIngested} nuevos capturados.${failoverNote}`,
      });
      await onRefreshExpansion();
    } catch (err) {
      setRegFeedback({ ok: false, text: String(err) });
    } finally {
      setRegLoading(false);
    }
  };

  const activeQuota = expansionStatus?.dailyQuota ?? 15;
  const dailyPct = expansionStatus
    ? Math.min(100, Math.round((expansionStatus.ingestedToday / Math.max(1, activeQuota)) * 100))
    : 0;

  const filteredDigitizationLogs = digitizationLogs.filter((entry) => {
    if (logFilter === 'sin_discrepancias') {
      return entry.concordanceStatus === 'sin_discrepancias';
    }
    if (logFilter === 'avisos') {
      return entry.concordanceStatus !== 'sin_discrepancias';
    }
    return true;
  });

  const avisosCount =
    digitizationCounts.con_discrepancias + digitizationCounts.parcial_sin_datos;

  return (
    <div className="space-y-8">
      {/* Automated Expansion Program (Configurable Daily Quota + Permanent Refresh) */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-blue-600" />
              <h2 className="text-lg font-semibold text-slate-900">
                Programa Permanente de Actualización y Expansión ({activeQuota} fármacos/día)
              </h2>
            </div>
            <p className="mt-1 text-sm text-slate-600">
              Incorpora automáticamente cada fármaco consultado y amplía el vademécum bilingüe (ES/EN) a razón de {activeQuota} fármacos diarios hasta cubrir la totalidad de RxNorm/openFDA.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <a
              href="/api/v1/export-source-zip"
              download="farmacore.zip"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 whitespace-nowrap"
            >
              <DownloadCloud className="w-3.5 h-3.5" />
              Descargar código (.zip)
            </a>
            <button
              type="button"
              onClick={handleToggleAuto}
              disabled={togglingAuto || !expansionStatus}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap"
            >
              {expansionStatus?.autoEnabled ? '● Auto-expansión activa' : '○ Auto-expansión pausada'}
            </button>
            <button
              type="button"
              onClick={handleDiscoverCatalog}
              disabled={discovering}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap"
            >
              <Search className="w-3.5 h-3.5" />
              {discovering ? 'Escaneando RxNorm...' : 'Descubrir catálogo completo'}
            </button>
            <button
              type="button"
              onClick={() => handleRunExpansionBatch()}
              disabled={runningDaily}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              {runningDaily ? 'Capturando lote...' : `Ejecutar lote diario (${activeQuota})`}
            </button>
          </div>
        </div>

        {expansionStatus && (
          <div className="mt-5 grid grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <div className="text-[11px] font-medium text-slate-500">Motor de Base de Datos</div>
              <div className="mt-1 text-sm font-semibold font-mono text-slate-900">
                {expansionStatus.storageMode === 'postgresql' ? 'PostgreSQL Local' : 'JSON Local Fallback'}
              </div>
            </div>
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <div className="text-[11px] font-medium text-slate-500">Progreso Diario ({expansionStatus.lastRunDate})</div>
              <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-blue-700">
                {expansionStatus.ingestedToday} / {expansionStatus.dailyQuota} ({dailyPct}%)
              </div>
            </div>
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <div className="text-[11px] font-medium text-slate-500">Fármacos Almacenados</div>
              <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900">
                {expansionStatus.totalMedicationsStored}
              </div>
            </div>
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <div className="text-[11px] font-medium text-slate-500">Pendientes en Cola</div>
              <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900">
                {expansionStatus.queueCounts.pending}
              </div>
            </div>
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <div className="text-[11px] font-medium text-slate-500">Completados / Errores</div>
              <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900">
                {expansionStatus.queueCounts.completed} / {expansionStatus.queueCounts.failed}
              </div>
            </div>
          </div>
        )}

        {/* Daily Quota Configuration Bar */}
        <form
          onSubmit={handleSaveDailyQuota}
          className="mt-4 p-4 bg-slate-50 border border-slate-200 rounded-md flex flex-col sm:flex-row sm:items-end justify-between gap-4"
        >
          <div className="flex-1">
            <label className="block text-xs font-semibold text-slate-800" htmlFor="daily-quota-input">
              Configuración de captura automática diaria (fármacos por día)
            </label>
            <p className="mt-0.5 text-xs text-slate-500">
              Define cuántos principios activos nuevos se incorporan automáticamente cada día desde la cola (rango permitido: 1 a 200 fármacos/día).
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <input
              id="daily-quota-input"
              type="number"
              min={1}
              max={200}
              step={1}
              value={quotaInput}
              onChange={(e) => setQuotaInput(e.target.value)}
              className="w-24 px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              disabled={savingQuota}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" />
              {savingQuota ? 'Guardando...' : 'Guardar cuota'}
            </button>
          </div>
        </form>

        {expansionQueue.length > 0 && (
          <div className="mt-4 overflow-x-auto border border-slate-200 rounded-md">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-3 font-semibold">RxCUI</th>
                  <th className="py-2 px-3 font-semibold">Fármaco en Cola</th>
                  <th className="py-2 px-3 font-semibold">Origen Descubrimiento</th>
                  <th className="py-2 px-3 font-semibold">Estado</th>
                  <th className="py-2 px-3 font-semibold text-right">Procesado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {expansionQueue.slice(0, 8).map((item) => (
                  <tr key={item.rxcui} className="hover:bg-slate-50/60">
                    <td className="py-2 px-3 font-mono tabular-nums text-slate-700">{item.rxcui}</td>
                    <td className="py-2 px-3 font-medium text-slate-900">{item.sourceName}</td>
                    <td className="py-2 px-3 text-slate-600">{item.discoverySource}</td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span
                        className={
                          item.status === 'completed'
                            ? 'text-emerald-700 font-medium'
                            : item.status === 'pending'
                              ? 'text-blue-700 font-medium'
                              : 'text-rose-700 font-medium'
                        }
                      >
                        {item.status === 'completed'
                          ? '● Almacenado'
                          : item.status === 'pending'
                            ? '○ Pendiente'
                            : '✖ Error'}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-500">
                      {item.processedAt ? new Date(item.processedAt).toLocaleString('es-ES') : 'En espera'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Regulatory AI PDF & Official Literature Reader Agent */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <FileSearch className="w-4 h-4 text-blue-600" />
              <h2 className="text-lg font-semibold text-slate-900">
                Agente Lector de PDFs y Literatura Regulatoria por País
              </h2>
            </div>
            <p className="mt-1 text-sm text-slate-600">
              Lee documentos PDF oficiales, resoluciones, formularios nacionales (LNME/FTN de Venezuela, CNIS, PBS, AEMPS) o literatura clínica y actualiza automáticamente la adecuación por país en la base de datos.
            </p>
          </div>
        </div>

        <form onSubmit={handleRunRegulatoryAgent} className="mt-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="reg-country">
                País destino
              </label>
              <select
                id="reg-country"
                value={regCountry}
                onChange={(e) => handleCountryChange(e.target.value as CountryCode)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                {countries.length > 0 ? (
                  countries.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} — {c.name}
                    </option>
                  ))
                ) : (
                  <>
                    <option value="VE">VE — Venezuela</option>
                    <option value="ES">ES — España</option>
                    <option value="MX">MX — México</option>
                    <option value="CO">CO — Colombia</option>
                    <option value="AR">AR — Argentina</option>
                    <option value="CL">CL — Chile</option>
                    <option value="PE">PE — Perú</option>
                    <option value="US">US — Estados Unidos</option>
                  </>
                )}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="reg-authority">
                Autoridad / Ente Regulador
              </label>
              <input
                id="reg-authority"
                type="text"
                value={regAuthority}
                onChange={(e) => setRegAuthority(e.target.value)}
                placeholder="Ej. MPPS / INHRR / SACS"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="reg-title">
                Nombre del Documento Oficial
              </label>
              <input
                id="reg-title"
                type="text"
                value={regDocTitle}
                onChange={(e) => setRegDocTitle(e.target.value)}
                placeholder="Ej. LNME MPPS 2025 / Gaceta Oficial"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          {/* Input Source Mode Tabs */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-md text-xs font-medium">
              <button
                type="button"
                onClick={() => setRegSourceType('pdf_base64')}
                className={`px-3 py-1.5 rounded transition-colors ${
                  regSourceType === 'pdf_base64'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Subir PDF oficial
              </button>
              <button
                type="button"
                onClick={() => setRegSourceType('url')}
                className={`px-3 py-1.5 rounded transition-colors ${
                  regSourceType === 'url'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                URL pública de PDF / Web
              </button>
              <button
                type="button"
                onClick={() => setRegSourceType('text')}
                className={`px-3 py-1.5 rounded transition-colors ${
                  regSourceType === 'text'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pegar texto oficial
              </button>
            </div>
          </div>

          {regSourceType === 'pdf_base64' && (
            <div className="p-4 bg-slate-50 border border-dashed border-slate-300 rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-800" htmlFor="reg-pdf-file">
                  Selecciona un archivo PDF regulatorio (máximo 15 MB)
                </label>
                <p className="mt-0.5 text-xs text-slate-500">
                  {regPdfFile
                    ? `${regPdfFile.name} (${Math.max(1, Math.round(regPdfFile.size / 1024))} KB listo para analizar)`
                    : 'Formatos soportados: PDF con texto, tablas de medicamentos esenciales o listados INHRR/MPPS.'}
                </p>
              </div>
              <label className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 cursor-pointer whitespace-nowrap shrink-0">
                <Upload className="w-3.5 h-3.5" />
                Elegir PDF
                <input
                  id="reg-pdf-file"
                  type="file"
                  accept="application/pdf,.pdf"
                  onChange={handlePdfFileChange}
                  className="hidden"
                />
              </label>
            </div>
          )}

          {regSourceType === 'url' && (
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="reg-url">
                URL pública del documento oficial (.pdf o página HTML institucional)
              </label>
              <input
                id="reg-url"
                type="url"
                value={regUrl}
                onChange={(e) => setRegUrl(e.target.value)}
                placeholder="https://..."
                className="w-full px-3.5 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          )}

          {regSourceType === 'text' && (
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="reg-text">
                Texto o tabla extraída de gaceta, formulario terapéutico o ficha oficial
              </label>
              <textarea
                id="reg-text"
                rows={5}
                value={regText}
                onChange={(e) => setRegText(e.target.value)}
                placeholder="Pega aquí el listado de medicamentos, concentraciones, marcas locales y notas regulatorias oficiales..."
                className="w-full px-3.5 py-2 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={regAutoIngest}
                onChange={(e) => setRegAutoIngest(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              Auto-capturar desde RxNorm/openFDA los principios activos que aún no existan en la base local (máx. 5 por análisis)
            </label>

            <button
              type="submit"
              disabled={
                regLoading ||
                (regSourceType === 'pdf_base64' && !regPdfFile) ||
                (regSourceType === 'url' && !regUrl.trim()) ||
                (regSourceType === 'text' && regText.trim().length < 30)
              }
              className="inline-flex items-center justify-center gap-2 px-5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <FileSearch className="w-3.5 h-3.5" />
              {regLoading ? 'Analizando documento...' : 'Analizar y actualizar adecuación'}
            </button>
          </div>
        </form>

        {regFeedback && (
          <div
            className={`mt-4 p-3 rounded-md border text-xs ${
              regFeedback.ok
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            {regFeedback.text}
          </div>
        )}

        {regSummary && regSummary.items.length > 0 && (
          <div className="mt-4 overflow-x-auto border border-slate-200 rounded-md">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 font-semibold">Principio Activo Extraído</th>
                  <th className="py-2.5 px-3 font-semibold">Cruce Catálogo (RxCUI)</th>
                  <th className="py-2.5 px-3 font-semibold">Estatus Asignado</th>
                  <th className="py-2.5 px-3 font-semibold">Marcas / Claves</th>
                  <th className="py-2.5 px-3 font-semibold">Notas Regulatorias</th>
                  <th className="py-2.5 px-3 font-semibold">Resultado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {regSummary.items.map((item, idx) => (
                  <tr key={`${item.activeIngredient}-${idx}`} className="hover:bg-slate-50/60">
                    <td className="py-2.5 px-3 font-medium text-slate-900">
                      {item.activeIngredient}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">
                      {item.matchedRxcui ? `${item.matchedName} (${item.matchedRxcui})` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-blue-700 font-medium whitespace-nowrap">
                      {item.formularyStatus}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600">
                      {item.localBrandExamples.join(', ') || 'Genérico DCI'}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600 max-w-md">{item.notes}</td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span
                        className={
                          item.outcome === 'unmatched'
                            ? 'text-slate-500 font-medium'
                            : 'text-emerald-700 font-medium'
                        }
                      >
                        {item.outcome === 'updated'
                          ? '● Actualizado'
                          : item.outcome === 'ingested_and_updated'
                            ? '● Capturado + Actualizado'
                            : '○ Sin coincidencia'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Live Federated Capture Box */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              Captura Manual y Actualización de Fuentes Existentes ({selectedCountry})
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              Consulta simultáneamente RxNorm/RxNav, RxClass ATC, openFDA, DailyMed, MedlinePlus Connect y las fuentes regulatorias de {selectedCountry}, genera extracción numérica, listado local de presentaciones y laboratorios proveedores.
            </p>
          </div>
          <button
            type="button"
            onClick={onTriggerBatchSync}
            disabled={isSyncing}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
            {isSyncing ? 'Sincronizando...' : 'Refrescar registros existentes'}
          </button>
        </div>

        <form onSubmit={handleIngest} className="mt-5 flex flex-col sm:flex-row gap-3">
          <input
            type="text"
            value={ingestTerm}
            onChange={(e) => setIngestTerm(e.target.value)}
            placeholder="Ej. metronidazole, ciprofloxacin, losartan, sertraline o RxCUI..."
            className="flex-1 px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
          <button
            type="submit"
            disabled={ingestLoading || !ingestTerm.trim()}
            className="inline-flex items-center justify-center gap-2 px-5 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <DownloadCloud className="w-4 h-4" />
            {ingestLoading ? 'Consultando APIs...' : 'Capturar desde fuentes'}
          </button>
        </form>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
          <span>Pruebas rápidas:</span>
          {['metronidazole', 'losartan', 'ciprofloxacin', 'sertraline'].map((sample) => (
            <button
              key={sample}
              type="button"
              onClick={() => setIngestTerm(sample)}
              className="font-mono text-blue-600 hover:underline"
            >
              {sample}
            </button>
          ))}
        </div>

        {feedback && (
          <div className="mt-4 space-y-2">
            <div
              className={`p-3 rounded-md border text-xs ${
                feedback.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              {feedback.text}
            </div>
            {feedback.notice && (
              <div
                className={`p-3 rounded-md border text-xs flex items-start gap-2 ${
                  feedback.concordanceStatus === 'con_discrepancias'
                    ? 'bg-rose-50/80 border-rose-200 text-rose-900'
                    : 'bg-amber-50/80 border-amber-200 text-amber-900'
                }`}
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">
                    {feedback.concordanceStatus === 'con_discrepancias'
                      ? 'Aviso de discrepancia numérica en captura: '
                      : 'Aviso de extracción parcial en captura: '}
                  </span>
                  {feedback.notice}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Digitization & Concordance Log (bitacora_digitalizacion) */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-5 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <h3 className="text-sm font-semibold text-slate-900">
                Bitácora de Digitalización Numérica y Concordancia (bitacora_digitalizacion)
              </h3>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Registro persistente de fármacos digitalizados con límites numéricos exactos, comparación entre fuentes internacionales y PDF oficial INHRR Venezuela, y listado verificado sin discrepancias.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md text-xs font-medium shrink-0">
            <button
              type="button"
              onClick={() => setLogFilter('sin_discrepancias')}
              className={`px-3 py-1.5 rounded transition-colors whitespace-nowrap shrink-0 font-mono tabular-nums ${
                logFilter === 'sin_discrepancias'
                  ? 'bg-white text-emerald-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sin discrepancias ({digitizationCounts.sin_discrepancias})
            </button>
            <button
              type="button"
              onClick={() => setLogFilter('avisos')}
              className={`px-3 py-1.5 rounded transition-colors whitespace-nowrap shrink-0 font-mono tabular-nums ${
                logFilter === 'avisos'
                  ? 'bg-white text-amber-800 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Discrepancias / Avisos ({avisosCount})
            </button>
            <button
              type="button"
              onClick={() => setLogFilter('all')}
              className={`px-3 py-1.5 rounded transition-colors whitespace-nowrap shrink-0 font-mono tabular-nums ${
                logFilter === 'all'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Todos ({digitizationCounts.total || digitizationLogs.length})
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          {filteredDigitizationLogs.length > 0 ? (
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-4 font-semibold">Fecha</th>
                  <th className="py-2.5 px-4 font-semibold">Fármaco / RxCUI</th>
                  <th className="py-2.5 px-4 font-semibold">Fuentes Evaluadas</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Datos Estructurados</th>
                  <th className="py-2.5 px-4 font-semibold">Concordancia</th>
                  <th className="py-2.5 px-4 font-semibold">Resumen y Discrepancias</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredDigitizationLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/60 align-top">
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                      {new Date(log.executedAt).toLocaleString('es-ES')}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <div className="font-medium text-slate-900">{log.medicationName}</div>
                      <div className="font-mono tabular-nums text-[11px] text-slate-500">
                        RxCUI {log.rxcui}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-600">
                      <div>Int: {log.internationalSource}</div>
                      <div className="text-[11px] text-slate-500">
                        Nac: {log.nationalSource}
                        {log.pdfUrlAnalyzed && log.pdfUrlAnalyzed.startsWith('https://') && (
                          <>
                            {' · '}
                            <a
                              href={log.pdfUrlAnalyzed}
                              target="_blank"
                              rel="noreferrer"
                              className="text-blue-600 hover:underline inline-flex items-center gap-0.5"
                            >
                              PDF <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          </>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-right text-slate-700 whitespace-nowrap">
                      <div>{log.numericSnapshot.regimensCount} esq.</div>
                      <div className="text-[11px] text-slate-500">
                        {log.numericSnapshot.concentrationsCount} conc. · {log.numericSnapshot.warningsCount} adv.
                      </div>
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={
                          log.concordanceStatus === 'sin_discrepancias'
                            ? 'text-emerald-700 font-medium'
                            : log.concordanceStatus === 'con_discrepancias'
                              ? 'text-rose-700 font-medium'
                              : 'text-amber-700 font-medium'
                        }
                      >
                        {log.concordanceStatus === 'sin_discrepancias'
                          ? '● Sin discrepancias'
                          : log.concordanceStatus === 'con_discrepancias'
                            ? '✖ Con discrepancias'
                            : '▲ Parcial / Sin PDF'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 max-w-md">
                      <div>{log.summary}</div>
                      {log.discrepancies.length > 0 && (
                        <ul className="mt-1.5 space-y-1 text-[11px] text-rose-800">
                          {log.discrepancies.map((d, idx) => (
                            <li key={`${d.field}-${idx}`} className="font-mono tabular-nums">
                              • {d.field}: Int ({d.internationalValue}) vs INHRR ({d.nationalValue})
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="p-6 text-center text-xs text-slate-500">
              {logFilter === 'sin_discrepancias'
                ? 'Aún no hay registros verificados sin discrepancias entre fuentes internacionales y PDF INHRR en esta vista. Ejecuta "Capturar desde fuentes" (con país VE seleccionado) o "Refrescar registros existentes".'
                : 'No hay registros en la bitácora para el filtro seleccionado.'}
            </div>
          )}
        </div>
      </div>

      {/* Federated Sources Architecture Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">
            Fuentes Públicas Federadas y Estrategia de Cadencia
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-3 px-4 font-semibold">Fuente Oficial</th>
                <th className="py-3 px-4 font-semibold">Frecuencia</th>
                <th className="py-3 px-4 font-semibold">Aporte al Esquema</th>
                <th className="py-3 px-4 font-semibold text-right">Documentación</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {PUBLIC_SOURCES.map((src) => (
                <tr key={src.name} className="hover:bg-slate-50/60">
                  <td className="py-3 px-4 font-medium text-slate-900 whitespace-nowrap">{src.name}</td>
                  <td className="py-3 px-4 text-slate-600 whitespace-nowrap">{src.cadence}</td>
                  <td className="py-3 px-4 text-slate-600">{src.role}</td>
                  <td className="py-3 px-4 text-right whitespace-nowrap">
                    <a
                      href={src.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-blue-600 hover:underline"
                    >
                      Referencia <ExternalLink className="w-3 h-3" />
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Sync Audit Table (auditoria_sincronizacion) */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-5 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">
            Auditoría de Sincronizaciones (auditoria_sincronizacion)
          </h3>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {audits.length} registros
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-2.5 px-4 font-semibold">Fecha</th>
                <th className="py-2.5 px-4 font-semibold">Fuente</th>
                <th className="py-2.5 px-4 font-semibold">Consulta / Lote</th>
                <th className="py-2.5 px-4 font-semibold text-right">Altas / Mod.</th>
                <th className="py-2.5 px-4 font-semibold">Estado</th>
                <th className="py-2.5 px-4 font-semibold">Observaciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {audits.map((a) => (
                <tr key={a.id} className="hover:bg-slate-50/60">
                  <td className="py-2.5 px-4 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                    {new Date(a.executedAt).toLocaleString('es-ES')}
                  </td>
                  <td className="py-2.5 px-4 font-medium text-slate-800">{a.source}</td>
                  <td className="py-2.5 px-4 font-mono text-slate-700">{a.queryTerm}</td>
                  <td className="py-2.5 px-4 font-mono tabular-nums text-right text-slate-700">
                    +{a.recordsAdded} / ~{a.recordsUpdated}
                  </td>
                  <td className="py-2.5 px-4 whitespace-nowrap">
                    <span
                      className={
                        a.status === 'completed'
                          ? 'text-emerald-700 font-medium'
                          : a.status === 'partial'
                            ? 'text-amber-700 font-medium'
                            : 'text-rose-700 font-medium'
                      }
                    >
                      {a.status === 'completed'
                        ? '● Completado'
                        : a.status === 'partial'
                          ? '▲ Parcial'
                          : '✖ Error'}
                    </span>
                  </td>
                  <td className="py-2.5 px-4 text-slate-600">{a.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
