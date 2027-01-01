import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  ExternalLink,
  FileText,
  Globe,
  RefreshCw,
  ShieldAlert,
  Store,
} from 'lucide-react';
import { safeParseJsonResponse } from '../lib/safeFetchJson.ts';
import type {
  CountryCode,
  CountryProfile,
  DosingRegimen,
  FarmatodoCityOption,
  FarmatodoCountryCode,
  FarmatodoSearchResponse,
  MedicationRecord,
  PharmacyChainCode,
  PharmacyCityOption,
  PharmacySearchResponse,
  SupportedLang,
} from '../types/pharmacology.ts';

interface Props {
  medication: MedicationRecord;
  selectedCountry: CountryCode;
  countryProfiles: CountryProfile[];
  lang: SupportedLang;
  onRefreshLive: (rxcui: string) => Promise<void>;
  isRefreshing: boolean;
  onSyncInhrr: (rxcui: string, customTerm?: string) => Promise<void>;
  onCaptureCountry: (rxcui: string, countryCode: CountryCode, customTerm?: string) => Promise<void>;
  isSyncingInhrr: boolean;
  activeSearchTerm?: string;
}

type DetailTab = 'overview' | 'posology' | 'presentations' | 'safety' | 'sources';

interface CalculatedDoseResult {
  weightKg: number;
  ageYears?: number | null;
  dailyRangeMg?: string;
  dosesPerDay?: number;
  perDoseRangeMg?: string;
  maxAbsoluteDailyMg?: number | null;
  cappedByAdultMax?: boolean;
  safetyNote?: string;
  note?: string;
}

interface PatientRegimenCalculatedDose {
  regimenId: string;
  indicationOrDiagnosis: string;
  population: string;
  route: string;
  doseBasis: string;
  doseUnit: string;
  dosesPerDay: number;
  intervalHours: number;
  minSingleDoseMg: number | null;
  maxSingleDoseMg: number | null;
  minDailyDoseMg: number | null;
  maxDailyDoseMg: number | null;
  hardMaxSingleMg: number | null;
  hardMaxDailyMg: number | null;
  sourceOrigin: string;
}

function isSafeHttpsUrl(url?: string | null): url is string {
  return Boolean(url && url.startsWith('https://'));
}

function formatShortDate(raw: string | null, locale: string): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return d.toLocaleDateString(locale);
}

const CLIENT_EN_TO_ES_INHRR: Record<string, string> = {
  acetaminophen: 'Acetaminofén',
  paracetamol: 'Paracetamol',
  albuterol: 'Salbutamol',
  amoxicillin: 'Amoxicilina',
  ampicillin: 'Ampicilina',
  azithromycin: 'Azitromicina',
  ceftriaxone: 'Ceftriaxona',
  cefadroxil: 'Cefadroxilo',
  ciprofloxacin: 'Ciprofloxacino',
  metronidazole: 'Metronidazol',
  metformin: 'Metformina',
  omeprazole: 'Omeprazol',
  ibuprofen: 'Ibuprofeno',
  loratadine: 'Loratadina',
  prednisone: 'Prednisona',
  furosemide: 'Furosemida',
  atorvastatin: 'Atorvastatina',
  enalapril: 'Enalapril',
  losartan: 'Losartán',
  sertraline: 'Sertralina',
  amlodipine: 'Amlodipina',
  levothyroxine: 'Levotiroxina',
  aspirin: 'Ácido acetilsalicílico',
  'acetylsalicylic acid': 'Ácido acetilsalicílico',
  'salicylic acid': 'Ácido salicílico',
  'valproic acid': 'Ácido valproico',
  'folic acid': 'Ácido fólico',
  phenytoin: 'Fenitoína',
  carbamazepine: 'Carbamazepina',
  diclofenac: 'Diclofenaco',
  naproxen: 'Naproxeno',
  fluconazole: 'Fluconazol',
  acyclovir: 'Aciclovir',
  ondansetron: 'Ondansetrón',
};

function extractCleanSpanishActiveIngredient(
  medication: MedicationRecord,
  activeSearchTerm?: string
): string {
  const cleanSearch = (activeSearchTerm || '').trim();
  const isAtcOrCode = /^\d+$/.test(cleanSearch) || /^[A-Z]\d{2}[A-Z]{0,2}\d{0,2}$/i.test(cleanSearch);
  if (cleanSearch.length >= 3 && !isAtcOrCode) {
    return cleanSearch.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  }

  const rawSource =
    medication.translations?.es.normalizedName ||
    medication.activeIngredient ||
    medication.normalizedName;

  const stripped = rawSource
    .replace(/\([^)]*\)/g, ' ')
    .replace(
      /\b\d+(?:[.,]\d+)?\s*(?:mg|g|mcg|ug|ml|l|ui|iu|meq|%|hr|h)(?:\s*\/\s*\d*(?:[.,]\d+)?\s*(?:mg|g|ml|l|h))?\b/gi,
      ' '
    )
    .replace(
      /\b(oral|tablet|tablets|capsule|capsules|solution|suspension|injection|injectable|cream|ointment|gel|drops|syrup|extended|release|delayed|chewable|topical|extra|strength|tableta|tabletas|capsula|capsulas|comprimido|comprimidos|solucion|jarabe)\b/gi,
      ' '
    )
    .replace(
      /\b(sodium|potassium|hydrochloride|trihydrate|maleate|besylate|tartrate|fumarate|calcium|sulfate|sodico|sodica|potasico|potasica|clorhidrato|trihidrato|calcica|calcico|maleato)\b/gi,
      ' '
    )
    .split(/[+/]/)[0]
    .replace(/\s+/g, ' ')
    .trim();

  const lower = stripped
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  return CLIENT_EN_TO_ES_INHRR[lower] || stripped || medication.normalizedName;
}

export function MedicationDetail({
  medication,
  selectedCountry,
  countryProfiles,
  lang,
  onRefreshLive,
  isRefreshing,
  onSyncInhrr,
  onCaptureCountry,
  isSyncingInhrr,
  activeSearchTerm,
}: Props) {
  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [weightKg, setWeightKg] = useState<string>('18');
  const [ageYears, setAgeYears] = useState<string>('5');
  const [diagnosisQuery, setDiagnosisQuery] = useState<string>('');
  const [calcResult, setCalcResult] = useState<CalculatedDoseResult | null>(null);
  const [regimenCalcResult, setRegimenCalcResult] = useState<PatientRegimenCalculatedDose | null>(null);
  const [matchedRegimens, setMatchedRegimens] = useState<DosingRegimen[]>([]);
  const [calcLoading, setCalcLoading] = useState(false);
  const [inhrrQueryInput, setInhrrQueryInput] = useState<string>(() =>
    extractCleanSpanishActiveIngredient(medication, activeSearchTerm)
  );

  // Transient on-demand Farmatodo state (VE, CO, AR — never stored in DB)
  const isFarmatodoCountry =
    selectedCountry === 'VE' || selectedCountry === 'CO' || selectedCountry === 'AR';
  const [ftCountry, setFtCountry] = useState<FarmatodoCountryCode>(
    isFarmatodoCountry ? selectedCountry : 'VE'
  );
  const [ftCities, setFtCities] = useState<FarmatodoCityOption[]>([]);
  const [ftCitiesLoading, setFtCitiesLoading] = useState(false);
  const [ftCity, setFtCity] = useState<string>('CCS');
  const [ftLoading, setFtLoading] = useState(false);
  const [ftError, setFtError] = useState<string | null>(null);
  const [ftData, setFtData] = useState<FarmatodoSearchResponse | null>(null);

  // Transient on-demand LOCATEL Venezuela & Farmacias SAAS Venezuela state (never stored in DB)
  const [locatelCities, setLocatelCities] = useState<PharmacyCityOption[]>([]);
  const [locatelCitiesLoading, setLocatelCitiesLoading] = useState(false);
  const [locatelCity, setLocatelCity] = useState<string>('CCS');
  const [locatelLoading, setLocatelLoading] = useState(false);
  const [locatelError, setLocatelError] = useState<string | null>(null);
  const [locatelData, setLocatelData] = useState<PharmacySearchResponse | null>(null);

  const [saasCities, setSaasCities] = useState<PharmacyCityOption[]>([]);
  const [saasCitiesLoading, setSaasCitiesLoading] = useState(false);
  const [saasCity, setSaasCity] = useState<string>('CCS');
  const [saasLoading, setSaasLoading] = useState(false);
  const [saasError, setSaasError] = useState<string | null>(null);
  const [saasData, setSaasData] = useState<PharmacySearchResponse | null>(null);

  const isEn = lang === 'en';
  const localeFmt = isEn ? 'en-US' : 'es-ES';

  const countryInfo =
    selectedCountry === 'GLOBAL_WHO'
      ? medication.countryAdaptations[0]
      : medication.countryAdaptations.find((c) => c.countryCode === selectedCountry);

  const veCountry = medication.countryAdaptations.find((c) => c.countryCode === 'VE');
  const inhrrSnapshot = selectedCountry === 'VE' ? veCountry?.inhrrSnapshot : undefined;

  const activeCountryProfile = countryProfiles.find((c) => c.code === selectedCountry);

  // Sync Farmatodo country whenever the user switches national adaptation to VE, CO, or AR
  useEffect(() => {
    if (selectedCountry === 'VE' || selectedCountry === 'CO' || selectedCountry === 'AR') {
      setFtCountry(selectedCountry);
    }
  }, [selectedCountry]);

  // Sync clean Spanish active ingredient for INHRR when switching medication or search box input
  useEffect(() => {
    setInhrrQueryInput(extractCleanSpanishActiveIngredient(medication, activeSearchTerm));
  }, [medication, activeSearchTerm]);

  // Clear transient Farmatodo, Locatel, SAAS and calculator results when medication, language, or Farmatodo country changes
  useEffect(() => {
    setCalcResult(null);
    setRegimenCalcResult(null);
    setMatchedRegimens([]);
    setDiagnosisQuery('');
    setFtData(null);
    setFtError(null);
    setFtLoading(false);
  }, [medication.rxcui, lang, ftCountry]);

  useEffect(() => {
    setLocatelData(null);
    setLocatelError(null);
    setLocatelLoading(false);
    setSaasData(null);
    setSaasError(null);
    setSaasLoading(false);
  }, [medication.rxcui, lang]);

  // Dynamically load ALL active cities/zones for the chosen Farmatodo country (VE / CO / AR)
  useEffect(() => {
    let cancelled = false;
    const defaultCityForCountry =
      ftCountry === 'VE' ? 'CCS' : ftCountry === 'CO' ? 'BOG' : 'BUE';

    setFtCity(defaultCityForCountry);
    setFtCitiesLoading(true);

    fetch(`/api/v1/farmatodo/cities?country=${encodeURIComponent(ftCountry)}`)
      .then(async (res) => {
        const parsed = await safeParseJsonResponse<{ cities?: FarmatodoCityOption[] }>(res);
        if (!parsed.ok) {
          throw new Error(
            String(parsed.data.message || 'No se pudieron cargar las ciudades de Farmatodo.')
          );
        }
        if (cancelled) return;
        const loaded: FarmatodoCityOption[] = Array.isArray(parsed.data.cities)
          ? parsed.data.cities
          : [];
        setFtCities(loaded);
        if (loaded.length > 0 && !loaded.some((c) => c.cityId === defaultCityForCountry)) {
          setFtCity(loaded[0].cityId);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setFtCities([]);
          setFtError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setFtCitiesLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [ftCountry]);

  // Dynamically load Venezuelan cities and live pickup-store coverage for LOCATEL & Farmacias SAAS
  useEffect(() => {
    let cancelled = false;

    const loadCities = async (
      chain: PharmacyChainCode,
      setCities: (cities: PharmacyCityOption[]) => void,
      setLoading: (loading: boolean) => void
    ) => {
      setLoading(true);
      try {
        const res = await fetch(`/api/v1/pharmacies/cities?chain=${chain}`);
        const parsed = await safeParseJsonResponse<{ cities?: PharmacyCityOption[] }>(res);
        if (!cancelled && parsed.ok && Array.isArray(parsed.data.cities)) {
          setCities(parsed.data.cities);
        }
      } catch {
        if (!cancelled) setCities([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadCities('locatel', setLocatelCities, setLocatelCitiesLoading);
    void loadCities('saas', setSaasCities, setSaasCitiesLoading);

    return () => {
      cancelled = true;
    };
  }, []);

  const formatFarmatodoPrice = (
    amount: number,
    currencyCode: FarmatodoSearchResponse['currencyCode'],
    currencySymbol: FarmatodoSearchResponse['currencySymbol']
  ) => {
    if (currencyCode === 'COP') {
      return `${currencySymbol}${Math.round(amount).toLocaleString('es-CO')}`;
    }
    const numberLocale = currencyCode === 'ARS' ? 'es-AR' : 'es-VE';
    return `${currencySymbol} ${amount.toLocaleString(numberLocale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  };

  const farmatodoCountryLabel =
    ftCountry === 'CO' ? 'Colombia' : ftCountry === 'AR' ? 'Argentina' : 'Venezuela';

  const handleQueryFarmatodo = async () => {
    setFtLoading(true);
    setFtError(null);
    try {
      const params = new URLSearchParams({
        q: medication.normalizedName,
        country: ftCountry,
        limit: '15',
      });
      if (ftCity) {
        params.set('city', ftCity);
      }
      const res = await fetch(`/api/v1/farmatodo/search?${params.toString()}`);
      const parsed = await safeParseJsonResponse<FarmatodoSearchResponse>(res);
      if (!parsed.ok) {
        setFtError(
          String(
            parsed.data.message || `No se pudo consultar Farmatodo ${farmatodoCountryLabel}.`
          )
        );
        return;
      }
      setFtData(parsed.data as FarmatodoSearchResponse);
    } catch (err) {
      setFtError(err instanceof Error ? err.message : String(err));
    } finally {
      setFtLoading(false);
    }
  };

  const renderFarmatodoPanel = (allowCountrySwitch: boolean) => (
    <div className="pt-6 border-t border-slate-200 space-y-4">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Store className="w-4 h-4 text-blue-600" />
            <h4 className="text-sm font-semibold text-slate-900">
              {isEn
                ? `Farmatodo ${farmatodoCountryLabel} — On-Demand Price & Branch Lookup`
                : `Farmatodo ${farmatodoCountryLabel} — Precios y Disponibilidad en Sucursales (Solo a solicitud)`}
            </h4>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            {isEn
              ? `Live transient query across all ${ftCities.length || ''} cities/branches in Farmatodo ${farmatodoCountryLabel}. Results are not saved to the database.`
              : `Consulta transitoria en tiempo real en todas las ciudades de Farmatodo ${farmatodoCountryLabel}${ftCities.length ? ` (${ftCities.length} ciudades)` : ''}. Esta información no se guarda en la base de datos.`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {allowCountrySwitch && (
            <select
              aria-label={isEn ? 'Farmatodo Country' : 'País Farmatodo'}
              value={ftCountry}
              onChange={(e) => setFtCountry(e.target.value as FarmatodoCountryCode)}
              className="px-2.5 py-2 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="VE">Venezuela (Bs.)</option>
              <option value="CO">Colombia (COP)</option>
              <option value="AR">Argentina (ARS)</option>
            </select>
          )}

          <select
            aria-label={isEn ? `Farmatodo ${farmatodoCountryLabel} city` : `Ciudad Farmatodo ${farmatodoCountryLabel}`}
            value={ftCity}
            onChange={(e) => setFtCity(e.target.value)}
            disabled={ftCitiesLoading}
            className="max-w-[230px] px-2.5 py-2 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:opacity-60"
          >
            <option value="">
              {ftCitiesLoading
                ? isEn
                  ? 'Loading cities...'
                  : 'Cargando ciudades...'
                : isEn
                  ? `All cities (${ftCities.length})`
                  : `Todas las ciudades (${ftCities.length})`}
            </option>
            {ftCities.map((c) => (
              <option key={c.cityId} value={c.cityId}>
                {c.cityId} — {c.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleQueryFarmatodo}
            disabled={ftLoading}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${ftLoading ? 'animate-spin' : ''}`} />
            {ftLoading
              ? isEn
                ? 'Searching...'
                : 'Consultando Farmatodo...'
              : isEn
                ? 'Check price & stock'
                : 'Consultar precios y stock'}
          </button>
        </div>
      </div>

      {ftError && (
        <div className="p-3 rounded-md border border-rose-200 bg-rose-50 text-xs text-rose-800">
          {ftError}
        </div>
      )}

      {ftData && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <span>
              {isEn ? 'Country:' : 'País:'}{' '}
              <strong className="text-slate-700">{ftData.countryName}</strong> ·{' '}
              {isEn ? 'Query:' : 'Término:'}{' '}
              <strong className="text-slate-700">{ftData.queriedTerm}</strong>
              {ftData.cityCode
                ? ` · ${ftData.cityCode}${ftData.cityName ? ` (${ftData.cityName})` : ''}`
                : isEn
                  ? ' · Nationwide'
                  : ' · Nacional'}
            </span>
            <span className="font-mono tabular-nums">
              {ftData.items.length} de {ftData.totalHits} resultados · Consulta en vivo ({new Date(ftData.fetchedAt).toLocaleTimeString(localeFmt)})
            </span>
          </div>

          {ftData.items.length > 0 ? (
            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="py-2 px-3 font-semibold">Producto / Marca</th>
                    <th className="py-2 px-3 font-semibold">Principio Activo</th>
                    <th className="py-2 px-3 font-semibold text-right">Precio ({ftData.currencySymbol})</th>
                    <th className="py-2 px-3 font-semibold">Disponibilidad / Sucursales</th>
                    <th className="py-2 px-3 font-semibold">Condición</th>
                    <th className="py-2 px-3 font-semibold text-right">Portal</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {ftData.items.map((item) => (
                    <tr key={item.id || item.name} className="hover:bg-slate-50/60">
                      <td className="py-2 px-3">
                        <div className="font-medium text-slate-900">{item.name}</div>
                        <div className="text-[11px] text-slate-500">{item.brand}</div>
                      </td>
                      <td className="py-2 px-3 text-slate-600">{item.activePrinciple}</td>
                      <td className="py-2 px-3 font-mono tabular-nums text-right whitespace-nowrap">
                        {item.offerPrice !== null ? (
                          <div>
                            <div className="font-semibold text-emerald-700">
                              {formatFarmatodoPrice(
                                item.offerPrice,
                                ftData.currencyCode,
                                ftData.currencySymbol
                              )}
                            </div>
                            <div className="text-[11px] text-slate-400 line-through">
                              {formatFarmatodoPrice(
                                item.fullPrice,
                                ftData.currencyCode,
                                ftData.currencySymbol
                              )}
                            </div>
                          </div>
                        ) : (
                          <span className="font-semibold text-slate-900">
                            {formatFarmatodoPrice(
                              item.fullPrice,
                              ftData.currencyCode,
                              ftData.currencySymbol
                            )}
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <div
                          className={
                            item.availabilityStatus === 'Disponible en tiendas'
                              ? 'text-emerald-700 font-medium'
                              : item.availabilityStatus === 'Pocas unidades' ||
                                  item.availabilityStatus === 'Solo online'
                                ? 'text-amber-700 font-medium'
                                : 'text-rose-700 font-medium'
                          }
                        >
                          {item.availabilityStatus === 'Disponible en tiendas'
                            ? `● ${item.storesWithStockCount} sucursales`
                            : item.availabilityStatus === 'Pocas unidades'
                              ? `▲ Pocas unidades (${item.storesLowStockCount})`
                              : item.availabilityStatus === 'Solo online'
                                ? '◆ Solo online'
                                : '✖ Agotado'}
                        </div>
                        {item.cityCode && item.cityDefaultStoreInStock !== null && (
                          <div
                            className={`text-[11px] ${
                              item.cityDefaultStoreInStock ? 'text-emerald-700' : 'text-slate-500'
                            }`}
                          >
                            {item.cityDefaultStoreInStock
                              ? `✓ Disponible en sucursal ${item.cityCode}`
                              : `○ Sin stock en sucursal base ${item.cityCode}`}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                        {item.isPsychotropic
                          ? 'Psicotrópico'
                          : item.requirePrescription
                            ? 'Con récipe'
                            : 'Venta libre'}
                      </td>
                      <td className="py-2 px-3 text-right whitespace-nowrap">
                        {isSafeHttpsUrl(item.productUrl) && (
                          <a
                            href={item.productUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-blue-600 hover:underline"
                          >
                            Ver <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              {isEn
                ? `No products matched this active ingredient in Farmatodo ${ftData.countryName}.`
                : `No se encontraron presentaciones disponibles en Farmatodo ${ftData.countryName} para este término.`}
            </p>
          )}
        </div>
      )}
    </div>
  );

  const handleQueryVtexPharmacy = async (chain: PharmacyChainCode) => {
    const isLocatel = chain === 'locatel';
    const selectedCity = isLocatel ? locatelCity : saasCity;
    const setLoading = isLocatel ? setLocatelLoading : setSaasLoading;
    const setError = isLocatel ? setLocatelError : setSaasError;
    const setData = isLocatel ? setLocatelData : setSaasData;

    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        chain,
        q: medication.normalizedName,
        limit: '15',
      });
      if (selectedCity) {
        params.set('city', selectedCity);
      }
      const res = await fetch(`/api/v1/pharmacies/search?${params.toString()}`);
      const parsed = await safeParseJsonResponse<PharmacySearchResponse>(res);
      if (!parsed.ok) {
        setError(
          String(
            parsed.data.message ||
              `No se pudo consultar ${isLocatel ? 'LOCATEL Venezuela' : 'Farmacias SAAS'}.`
          )
        );
        return;
      }
      setData(parsed.data as PharmacySearchResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const formatVtexPharmacyPrice = (
    amount: number,
    currencyCode: PharmacySearchResponse['currencyCode'],
    currencySymbol: PharmacySearchResponse['currencySymbol']
  ) => {
    if (!Number.isFinite(amount) || amount <= 0) return '—';
    const numberLocale = currencyCode === 'USD' ? 'en-US' : 'es-VE';
    return `${currencySymbol}${currencyCode === 'VES' ? ' ' : ''}${amount.toLocaleString(numberLocale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  };

  const renderVtexPharmacyPanel = (chain: PharmacyChainCode) => {
    const isLocatel = chain === 'locatel';
    const chainLabel = isLocatel ? 'LOCATEL Venezuela' : 'Farmacias SAAS Venezuela';
    const portalDomain = isLocatel ? 'locatel.com.ve' : 'farmaciasaas.com';
    const cities = isLocatel ? locatelCities : saasCities;
    const citiesLoading = isLocatel ? locatelCitiesLoading : saasCitiesLoading;
    const selectedCity = isLocatel ? locatelCity : saasCity;
    const setSelectedCity = isLocatel ? setLocatelCity : setSaasCity;
    const isLoading = isLocatel ? locatelLoading : saasLoading;
    const errorMsg = isLocatel ? locatelError : saasError;
    const resultData = isLocatel ? locatelData : saasData;
    const selectedCityMeta = cities.find((c) => c.cityId === selectedCity) || null;

    return (
      <div className="pt-6 border-t border-slate-200 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Store className={`w-4 h-4 ${isLocatel ? 'text-emerald-700' : 'text-indigo-600'}`} />
              <h4 className="text-sm font-semibold text-slate-900">
                {isEn
                  ? `${chainLabel} — On-Demand Price & City Availability`
                  : `${chainLabel} — Precios y Disponibilidad por Ciudad (Solo a solicitud)`}
              </h4>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              {isEn
                ? `Live transient query via ${portalDomain} with per-city delivery & pickup-store check. Results are not saved to the database.`
                : `Consulta transitoria en vivo en ${portalDomain} con verificación de envío y sucursales de retiro por ciudad. Esta información no se guarda en la base de datos.`}
            </p>
            {selectedCityMeta && !selectedCityMeta.supportsOnlineCoverage && (
              <p className="mt-1 text-[11px] text-amber-700">
                {isEn
                  ? `${selectedCityMeta.name}: currently no ecommerce pickup branch registered in ${portalDomain} (simulation will confirm local coverage).`
                  : `${selectedCityMeta.name}: sin sucursal de retiro en línea registrada en ${portalDomain} (la consulta verificará si existe despacho hacia esta ciudad).`}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label={isEn ? `${chainLabel} city` : `Ciudad ${chainLabel}`}
              value={selectedCity}
              onChange={(e) => setSelectedCity(e.target.value)}
              disabled={citiesLoading}
              className="max-w-[260px] px-2.5 py-2 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:opacity-60"
            >
              <option value="">
                {citiesLoading
                  ? isEn
                    ? 'Loading cities...'
                    : 'Cargando ciudades...'
                  : isEn
                    ? 'National catalog (no city filter)'
                    : 'Catálogo nacional (sin filtro de ciudad)'}
              </option>
              {cities.map((c) => (
                <option key={c.cityId} value={c.cityId}>
                  {c.cityId} — {c.name}
                  {c.pickupPointsCount !== null
                    ? c.pickupPointsCount > 0
                      ? ` (${c.pickupPointsCount} suc.)`
                      : ' (sin retiro web)'
                    : ''}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => handleQueryVtexPharmacy(chain)}
              disabled={isLoading}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md disabled:opacity-50 whitespace-nowrap ${
                isLocatel
                  ? 'bg-emerald-700 hover:bg-emerald-800'
                  : 'bg-indigo-600 hover:bg-indigo-700'
              }`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              {isLoading
                ? isEn
                  ? 'Searching...'
                  : `Consultando ${isLocatel ? 'LOCATEL' : 'SAAS'}...`
                : isEn
                  ? 'Check price & city stock'
                  : 'Consultar precios y ciudad'}
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-md border border-rose-200 bg-rose-50 text-xs text-rose-800">
            {errorMsg}
          </div>
        )}

        {resultData && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <span>
                {isEn ? 'Chain:' : 'Cadena:'}{' '}
                <strong className="text-slate-700">{resultData.chainName}</strong> ·{' '}
                {isEn ? 'Query:' : 'Término:'}{' '}
                <strong className="text-slate-700">{resultData.queriedTerm}</strong>
                {resultData.cityCode
                  ? ` · ${resultData.cityCode}${resultData.cityName ? ` (${resultData.cityName})` : ''}`
                  : isEn
                    ? ' · National Catalog'
                    : ' · Catálogo Nacional'}
                {resultData.cityPickupPointsTotal !== null && resultData.cityCode
                  ? ` · ${resultData.cityPickupPointsTotal} sucursales en zona`
                  : ''}
              </span>
              <span className="font-mono tabular-nums">
                {resultData.items.length} resultados · Consulta en vivo (
                {new Date(resultData.fetchedAt).toLocaleTimeString(localeFmt)})
              </span>
            </div>

            {resultData.items.length > 0 ? (
              <div className="overflow-x-auto border border-slate-200 rounded-md">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2 px-3 font-semibold">Producto / Marca</th>
                      <th className="py-2 px-3 font-semibold">Categoría</th>
                      <th className="py-2 px-3 font-semibold text-right">
                        Precio ({resultData.currencySymbol})
                      </th>
                      <th className="py-2 px-3 font-semibold">
                        {resultData.cityCode
                          ? `Disponibilidad en ${resultData.cityCode}`
                          : 'Disponibilidad'}
                      </th>
                      <th className="py-2 px-3 font-semibold">Condición</th>
                      <th className="py-2 px-3 font-semibold text-right">Portal</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {resultData.items.map((item) => (
                      <tr key={item.skuId || item.id || item.name} className="hover:bg-slate-50/60">
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-900">{item.name}</div>
                          <div className="text-[11px] text-slate-500">{item.brand}</div>
                        </td>
                        <td className="py-2 px-3 text-slate-600">{item.category}</td>
                        <td className="py-2 px-3 font-mono tabular-nums text-right whitespace-nowrap">
                          {item.offerPrice !== null ? (
                            <div>
                              <div className="font-semibold text-emerald-700">
                                {formatVtexPharmacyPrice(
                                  item.offerPrice,
                                  resultData.currencyCode,
                                  resultData.currencySymbol
                                )}
                              </div>
                              <div className="text-[11px] text-slate-400 line-through">
                                {formatVtexPharmacyPrice(
                                  item.fullPrice,
                                  resultData.currencyCode,
                                  resultData.currencySymbol
                                )}
                              </div>
                            </div>
                          ) : (
                            <span className="font-semibold text-slate-900">
                              {formatVtexPharmacyPrice(
                                item.fullPrice,
                                resultData.currencyCode,
                                resultData.currencySymbol
                              )}
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3">
                          <div
                            className={
                              item.cityAvailability === 'available'
                                ? 'text-emerald-700 font-medium whitespace-nowrap'
                                : item.cityAvailability === 'withoutStock'
                                  ? 'text-amber-700 font-medium whitespace-nowrap'
                                  : 'text-rose-700 font-medium whitespace-nowrap'
                            }
                          >
                            {item.cityAvailability === 'available'
                              ? item.cityCode
                                ? `● Disponible en ${item.cityCode}`
                                : '● Disponible en catálogo'
                              : item.cityAvailability === 'withoutStock'
                                ? `▲ Sin stock${item.cityCode ? ` en ${item.cityCode}` : ''}`
                                : item.cityAvailability === 'cannotBeDelivered'
                                  ? `✖ Sin entrega en ${item.cityName || item.cityCode}`
                                  : item.cityAvailability === 'withoutPriceFulfillment'
                                    ? `○ Sin inventario web en ${item.cityName || item.cityCode}`
                                    : '○ Disponibilidad por confirmar'}
                          </div>
                          {item.cityCode && item.cityAvailability === 'available' && (
                            <div className="text-[11px] text-slate-600 mt-0.5">
                              {item.cityPickupAvailable && item.cityPickupStoresCount > 0
                                ? `✓ Retiro en ${item.cityPickupStoresCount} sucursal(es): ${item.cityPickupStores.slice(0, 2).join(', ')}${item.cityPickupStoresCount > 2 ? '…' : ''}`
                                : ''}
                              {item.cityPickupAvailable && item.cityDeliveryAvailable ? ' · ' : ''}
                              {item.cityDeliveryAvailable ? '✓ Delivery local' : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                          {item.isPsychotropic
                            ? 'Psicotrópico'
                            : item.requirePrescription
                              ? 'Con récipe'
                              : 'Venta libre'}
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          {isSafeHttpsUrl(item.productUrl) && (
                            <a
                              href={item.productUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-blue-600 hover:underline"
                            >
                              Ver <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-slate-500">
                {isEn
                  ? `No products matched this active ingredient in ${resultData.chainName}.`
                  : `No se encontraron presentaciones disponibles en ${resultData.chainName} para este término.`}
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  const handleCalculatePediatric = async (e: React.FormEvent) => {
    e.preventDefault();
    const w = Number(weightKg);
    if (!Number.isFinite(w) || w <= 0 || w > 250) return;

    setCalcLoading(true);
    try {
      const params = new URLSearchParams({
        weightKg: String(w),
        lang,
      });
      if (ageYears.trim()) params.set('ageYears', ageYears.trim());
      if (diagnosisQuery.trim()) params.set('diagnosis', diagnosisQuery.trim());

      const res = await fetch(
        `/api/v1/medications/${encodeURIComponent(medication.rxcui)}/posology?${params.toString()}`
      );
      const parsed = await safeParseJsonResponse<{
        calculatedPediatricDose?: typeof calcResult;
        calculatedDose?: typeof regimenCalcResult;
        matchedRegimens?: typeof matchedRegimens;
      }>(res);
      if (parsed.ok) {
        setCalcResult(parsed.data.calculatedPediatricDose || null);
        setRegimenCalcResult(parsed.data.calculatedDose || null);
        setMatchedRegimens(
          Array.isArray(parsed.data.matchedRegimens) ? parsed.data.matchedRegimens : []
        );
      }
    } catch (err) {
      console.error('Error calculando posología:', err);
    } finally {
      setCalcLoading(false);
    }
  };

  const concordance = medication.concordanceReport;
  const structuredPos = medication.structuredPosology;
  const numericLimits = structuredPos?.numericLimits;
  const warningTable = medication.warningTable || [];

  const whoEmlSymbol =
    medication.whoEml.status === 'Core'
      ? isEn
        ? '● WHO Core Essential'
        : '● Esencial Core OMS'
      : medication.whoEml.status === 'Complementary'
        ? isEn
          ? '◆ WHO Complementary'
          : '◆ Complementario OMS'
        : isEn
          ? '○ Not on WHO EML'
          : '○ No listado en EML';

  const whoEmlTone =
    medication.whoEml.status === 'Core'
      ? 'text-emerald-700'
      : medication.whoEml.status === 'Complementary'
        ? 'text-amber-700'
        : 'text-slate-500';

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      {/* Header Monograph Strip */}
      <div className="p-6 border-b border-slate-200">
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs font-mono text-slate-500 tabular-nums">
              <span>RxCUI {medication.rxcui}</span>
              <span aria-hidden="true">·</span>
              <span>ATC {medication.atcCode || 'N/D'}</span>
              <span aria-hidden="true">·</span>
              <span>DDD {medication.dddValue}</span>
              <span aria-hidden="true">·</span>
              <span className={`font-sans font-medium ${whoEmlTone}`}>{whoEmlSymbol}</span>
            </div>

            <h2 className="mt-2 text-2xl font-semibold text-slate-900 tracking-tight">
              {medication.normalizedName}
            </h2>

            <p className="mt-1 text-sm text-slate-600">
              {medication.drugType}
              <span className="mx-2 text-slate-300" aria-hidden="true">
                |
              </span>
              {isEn ? 'Active ingredient:' : 'Principio activo:'}{' '}
              <span className="font-medium text-slate-800">{medication.activeIngredient}</span>
            </p>

            {medication.brandNames.length > 0 && (
              <p className="mt-2 text-xs text-slate-500">
                {isEn ? 'Common brand names:' : 'Nombres comerciales frecuentes:'}{' '}
                {medication.brandNames.join(', ')}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onRefreshLive(medication.rxcui)}
              disabled={isRefreshing}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              {isRefreshing
                ? isEn
                  ? 'Verifying...'
                  : 'Verificando fuentes...'
                : isEn
                  ? 'Live Refresh'
                  : 'Actualizar en vivo'}
            </button>
          </div>
        </div>

        {/* Sub-navigation Tabs */}
        <div className="mt-6 flex items-center gap-1 p-1 bg-slate-100 rounded-md overflow-x-auto">
          {(
            [
              ['overview', isEn ? 'Indications & Country' : 'Indicaciones y País'],
              ['posology', isEn ? 'Numeric Posology & Limits' : 'Posología Numérica y Límites'],
              ['presentations', isEn ? 'Presentations & Routes' : 'Presentaciones y Vías'],
              ['safety', isEn ? 'Warnings & Interactions' : 'Advertencias e Interacciones'],
              ['sources', isEn ? 'Patient Info, Timestamps & SPL' : 'Paciente, Timestamps y Fuentes'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setActiveTab(key)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                activeTab === key
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Concordance & Data Extraction Notice Strip (VE INHRR when VE is selected) */}
      {concordance && selectedCountry === 'VE' && (
        <div
          className={`px-6 py-3.5 border-b text-xs ${
            concordance.status === 'con_discrepancias'
              ? 'bg-rose-50/70 border-rose-200 text-rose-900'
              : concordance.status === 'parcial_sin_datos'
                ? 'bg-amber-50/70 border-amber-200 text-amber-900'
                : 'bg-emerald-50/50 border-slate-200 text-emerald-900'
          }`}
        >
          <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-2">
            <div className="flex items-start gap-2">
              {concordance.status === 'sin_discrepancias' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    concordance.status === 'con_discrepancias' ? 'text-rose-700' : 'text-amber-700'
                  }`}
                />
              )}
              <div className="space-y-1">
                <p className="font-semibold">
                  {concordance.status === 'con_discrepancias'
                    ? isEn
                      ? 'Numeric Discrepancy Alert (International vs. INHRR Venezuela)'
                      : 'Aviso de Discrepancia Numérica entre Fuentes Internacionales y Fuente Nacional (INHRR VE)'
                    : concordance.status === 'parcial_sin_datos'
                      ? isEn
                        ? 'Partial Numeric Extraction Notice'
                        : 'Aviso de Cobertura Numérica Parcial en la Captura / PDF Nacional'
                      : isEn
                        ? 'Verified Without Discrepancies (International + INHRR VE)'
                        : 'Digitalización Verificada sin Discrepancias (Fuentes Internacionales + INHRR VE)'}
                </p>
                <p className="leading-relaxed opacity-90">{concordance.noticeBanner}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums text-[11px] shrink-0">
              <span>
                {isEn ? 'Int. numeric:' : 'Num. Int.:'}{' '}
                {concordance.internationalNumericRecovered ? '✓' : '—'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {isEn ? 'INHRR PDF:' : 'PDF INHRR:'} {concordance.nationalPdfAnalyzed ? '✓' : '—'}
              </span>
              {isSafeHttpsUrl(concordance.nationalPdfUrl) && (
                <>
                  <span aria-hidden="true">·</span>
                  <a
                    href={concordance.nationalPdfUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 underline font-sans font-medium"
                  >
                    PDF INHRR <ExternalLink className="w-3 h-3" />
                  </a>
                </>
              )}
            </div>
          </div>

          {concordance.discrepancies.length > 0 && (
            <div className="mt-3 overflow-x-auto bg-white border border-rose-200/80 rounded">
              <table className="w-full text-left text-[11px]">
                <thead className="bg-rose-50/60 border-b border-rose-200/80 text-rose-900">
                  <tr>
                    <th className="py-1.5 px-2.5 font-semibold">{isEn ? 'Parameter' : 'Parámetro'}</th>
                    <th className="py-1.5 px-2.5 font-semibold">{isEn ? 'International' : 'Base Internacional'}</th>
                    <th className="py-1.5 px-2.5 font-semibold">{isEn ? 'National (INHRR VE)' : 'Fuente Nacional (INHRR)'}</th>
                    <th className="py-1.5 px-2.5 font-semibold">{isEn ? 'Severity' : 'Severidad'}</th>
                    <th className="py-1.5 px-2.5 font-semibold">{isEn ? 'Detail' : 'Detalle'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-rose-100">
                  {concordance.discrepancies.map((d, i) => (
                    <tr key={`${d.field}-${i}`}>
                      <td className="py-1.5 px-2.5 font-medium text-slate-900">{d.field}</td>
                      <td className="py-1.5 px-2.5 font-mono tabular-nums text-slate-800">{d.internationalValue}</td>
                      <td className="py-1.5 px-2.5 font-mono tabular-nums text-rose-800 font-medium">{d.nationalValue}</td>
                      <td className="py-1.5 px-2.5 font-medium text-rose-700">{d.severity}</td>
                      <td className="py-1.5 px-2.5 text-slate-700">{d.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab Content */}
      <div className="p-6">
        {activeTab === 'overview' && (
          <div className="space-y-6">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                {isEn ? 'Clinical Indications' : 'Indicaciones Clínicas'}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-700">{medication.indications}</p>
            </div>

            <div className="pt-6 border-t border-slate-100 grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  {isEn ? 'WHO Classification (WHO EML & ATC/DDD)' : 'Clasificación OMS (WHO EML & ATC/DDD)'}
                </h4>
                <dl className="mt-3 space-y-2 text-sm">
                  <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
                    <dt className="text-slate-500">{isEn ? 'WHO EML Status' : 'Estado Lista Modelo OMS'}</dt>
                    <dd className={`font-medium ${whoEmlTone}`}>{medication.whoEml.status}</dd>
                  </div>
                  <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
                    <dt className="text-slate-500">{isEn ? 'EML Section' : 'Sección EML'}</dt>
                    <dd className="text-slate-800 text-right">{medication.whoEml.section}</dd>
                  </div>
                  <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
                    <dt className="text-slate-500">{isEn ? 'ATC Code' : 'Grupo ATC'}</dt>
                    <dd className="font-mono text-slate-800 text-right">
                      {medication.atcCode} — {medication.atcDescription}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-4 py-1.5">
                    <dt className="text-slate-500">{isEn ? 'Defined Daily Dose (DDD)' : 'Dosis Diaria Definida (DDD)'}</dt>
                    <dd className="font-mono tabular-nums text-slate-800 text-right">{medication.dddValue}</dd>
                  </div>
                </dl>
                <p className="mt-3 text-xs text-slate-500 leading-relaxed">{medication.whoEml.notes}</p>
              </div>

              <div>
                <div className="flex items-center gap-2">
                  <Globe className="w-4 h-4 text-blue-600" />
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    {isEn
                      ? `Country Adaptation (${activeCountryProfile?.name || selectedCountry})`
                      : `Adecuación Nacional (${activeCountryProfile?.name || selectedCountry})`}
                  </h4>
                </div>
                {countryInfo ? (
                  <div className="mt-3 space-y-2 text-sm">
                    <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
                      <dt className="text-slate-500">{isEn ? 'Country / Authority' : 'País / Autoridad'}</dt>
                      <dd className="font-medium text-slate-800 text-right">
                        {countryInfo.countryName} ({countryInfo.authority})
                      </dd>
                    </div>
                    <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
                      <dt className="text-slate-500">{isEn ? 'Formulary Status' : 'Estatus en Formulario'}</dt>
                      <dd className="font-medium text-blue-700 text-right">{countryInfo.formularyStatus}</dd>
                    </div>
                    <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100">
                      <dt className="text-slate-500">{isEn ? 'Local brands' : 'Marcas locales'}</dt>
                      <dd className="text-slate-800 text-right">
                        {countryInfo.localBrandExamples.join(', ')}
                      </dd>
                    </div>
                    <p className="pt-2 text-xs text-slate-600 leading-relaxed">{countryInfo.notes}</p>
                    {countryInfo.registryUrl && (
                      <a
                        href={countryInfo.registryUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:underline pt-1"
                      >
                        {isEn ? 'Verify sanitary registry (INHRR Venezuela)' : 'Verificar Registro Sanitario en INHRR'}
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                  </div>
                ) : (
                  <p className="mt-3 text-sm text-slate-500">
                    {isEn
                      ? 'No country-specific record; global WHO EML standard applies.'
                      : 'Sin registro específico para este país; aplica estándar global WHO EML.'}
                  </p>
                )}

                {medication.countryAdaptations.length > 1 && (
                  <div className="mt-4 pt-3 border-t border-slate-100">
                    <p className="text-xs font-medium text-slate-500">
                      {isEn ? 'Registered country coverage:' : 'Cobertura registrada en otros países:'}
                    </p>
                    <p className="mt-1 text-xs text-slate-700">
                      {medication.countryAdaptations
                        .map((c) => `${c.countryCode} (${c.formularyStatus})`)
                        .join(' · ')}
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Country-Specific Capture: Numeric Extraction, Local Presentations & Supplier Laboratories */}
            <div className="pt-6 border-t border-slate-200 space-y-5">
              <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-900">
                    {isEn
                      ? `Country Capture (${activeCountryProfile?.name || selectedCountry}) — Local Presentations, Supplier Labs & Numeric Extraction`
                      : `Captura Regulatoria (${activeCountryProfile?.name || selectedCountry}) — Presentaciones Locales, Laboratorios Proveedores y Extracción Numérica`}
                  </h4>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {countryInfo?.countryNumericExtraction
                      ? `${countryInfo.countryNumericExtraction.sourceLabel} · ${countryInfo.countryNumericExtraction.concordanceNote}`
                      : isEn
                        ? 'Capture country-specific commercial presentations, supplier laboratories and numeric dosing limits.'
                        : 'Captura en vivo presentaciones comerciales locales, laboratorios proveedores y extracción numérica para este país.'}
                  </p>
                </div>

                {selectedCountry !== 'VE' && (
                  <button
                    type="button"
                    onClick={() => onCaptureCountry(medication.rxcui, selectedCountry)}
                    disabled={isSyncingInhrr}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isSyncingInhrr ? 'animate-spin' : ''}`} />
                    {isSyncingInhrr
                      ? isEn
                        ? `Capturing ${selectedCountry}...`
                        : `Capturando ${selectedCountry}...`
                      : isEn
                        ? `Capture ${selectedCountry} in live`
                        : `Capturar ${selectedCountry} en vivo`}
                  </button>
                )}
              </div>

              {countryInfo?.countryNumericExtraction && (
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-800">
                      {isEn ? 'Country Numeric Extraction:' : 'Extracción Numérica Nacional:'}{' '}
                      {countryInfo.countryNumericExtraction.sourceLabel}
                    </span>
                    <span className="font-mono tabular-nums text-[11px] text-slate-500">
                      {countryInfo.countryNumericExtraction.extractionMethod} ·{' '}
                      {formatShortDate(countryInfo.countryNumericExtraction.capturedAt, localeFmt)}
                    </span>
                  </div>
                  {countryInfo.countryNumericExtraction.numericLimits && (
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 text-xs">
                      <div className="p-2.5 bg-white border border-slate-200 rounded">
                        <div className="text-[11px] text-slate-500">
                          {isEn ? 'Ped. mg/kg/day' : 'Ped. mg/kg/día'}
                        </div>
                        <div className="font-mono tabular-nums font-semibold text-slate-900">
                          {countryInfo.countryNumericExtraction.numericLimits.pediatricMinMgKgDay ?? '—'} –{' '}
                          {countryInfo.countryNumericExtraction.numericLimits.pediatricMaxMgKgDay ?? '—'}
                        </div>
                      </div>
                      <div className="p-2.5 bg-white border border-slate-200 rounded">
                        <div className="text-[11px] text-slate-500">
                          {isEn ? 'Ped. max daily (mg)' : 'Tope ped. diario (mg)'}
                        </div>
                        <div className="font-mono tabular-nums font-semibold text-slate-900">
                          {countryInfo.countryNumericExtraction.numericLimits.pediatricMaxDailyMg ?? '—'}
                        </div>
                      </div>
                      <div className="p-2.5 bg-white border border-slate-200 rounded">
                        <div className="text-[11px] text-slate-500">
                          {isEn ? 'Adult single (mg)' : 'Dosis adulto (mg)'}
                        </div>
                        <div className="font-mono tabular-nums font-semibold text-slate-900">
                          {countryInfo.countryNumericExtraction.numericLimits.adultMinSingleDoseMg ?? '—'} –{' '}
                          {countryInfo.countryNumericExtraction.numericLimits.adultMaxSingleDoseMg ?? '—'}
                        </div>
                      </div>
                      <div className="p-2.5 bg-white border border-slate-200 rounded">
                        <div className="text-[11px] text-slate-500">
                          {isEn ? 'Adult max daily (mg)' : 'Tope adulto diario (mg)'}
                        </div>
                        <div className="font-mono tabular-nums font-semibold text-slate-900">
                          {countryInfo.countryNumericExtraction.numericLimits.adultMaxDailyMg ?? '—'}
                        </div>
                      </div>
                    </div>
                  )}
                  {countryInfo.countryNumericExtraction.summaryText && (
                    <p className="text-xs text-slate-600 leading-relaxed">
                      {countryInfo.countryNumericExtraction.summaryText}
                    </p>
                  )}
                </div>
              )}

              {/* Local Presentations & Supplier Laboratories */}
              {countryInfo?.localPresentations && countryInfo.localPresentations.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <h5 className="font-semibold text-slate-800">
                      {isEn
                        ? `Local Presentations (${countryInfo.countryName})`
                        : `Listado Local de Presentaciones (${countryInfo.countryName})`}
                    </h5>
                    <span className="font-mono tabular-nums text-slate-500">
                      {countryInfo.localPresentations.length} {isEn ? 'items' : 'presentaciones'}
                    </span>
                  </div>
                  <div className="overflow-x-auto border border-slate-200 rounded-md">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Product' : 'Producto / Marca'}</th>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Form & Strength' : 'Forma y Concentración'}</th>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Registration' : 'Registro'}</th>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Laboratory / Supplier' : 'Laboratorio / Proveedor'}</th>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Status' : 'Estado'}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {countryInfo.localPresentations.slice(0, 12).map((lp, idx) => (
                          <tr key={`${lp.productName}-${lp.registrationNumber || idx}`} className="hover:bg-slate-50/60">
                            <td className="py-2 px-3 font-medium text-slate-900">
                              <div>{lp.productName}</div>
                              <div className="text-[11px] text-slate-500">{lp.source}</div>
                            </td>
                            <td className="py-2 px-3 text-slate-700">
                              <div>{lp.dosageForm}</div>
                              <div className="font-mono tabular-nums text-[11px] text-slate-600">{lp.strength}</div>
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                              {lp.registrationNumber || '—'}
                            </td>
                            <td className="py-2 px-3 text-slate-700">
                              <div>{lp.laboratory}</div>
                              {lp.supplierOrRepresentative && (
                                <div className="text-[11px] text-slate-500">{lp.supplierOrRepresentative}</div>
                              )}
                            </td>
                            <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                              {lp.sourceUrl && isSafeHttpsUrl(lp.sourceUrl) ? (
                                <a
                                  href={lp.sourceUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 text-blue-600 hover:underline"
                                >
                                  {lp.status} <ExternalLink className="w-3 h-3" />
                                </a>
                              ) : (
                                lp.status
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {countryInfo?.supplierLaboratories && countryInfo.supplierLaboratories.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <h5 className="font-semibold text-slate-800">
                      {isEn
                        ? `Supplier Laboratories (${countryInfo.countryName})`
                        : `Laboratorios Proveedores y Titulares (${countryInfo.countryName})`}
                    </h5>
                    <span className="font-mono tabular-nums text-slate-500">
                      {countryInfo.supplierLaboratories.length} {isEn ? 'labs' : 'laboratorios'}
                    </span>
                  </div>
                  <div className="overflow-x-auto border border-slate-200 rounded-md">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Laboratory' : 'Laboratorio'}</th>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Role' : 'Rol'}</th>
                          <th className="py-2 px-3 font-semibold text-right">{isEn ? 'Presentations' : 'Presentaciones'}</th>
                          <th className="py-2 px-3 font-semibold">{isEn ? 'Sample Products' : 'Productos Registrados'}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {countryInfo.supplierLaboratories.map((lab, idx) => (
                          <tr key={`${lab.laboratoryName}-${lab.role}-${idx}`} className="hover:bg-slate-50/60">
                            <td className="py-2 px-3 font-medium text-slate-900">{lab.laboratoryName}</td>
                            <td className="py-2 px-3 text-slate-600 whitespace-nowrap">{lab.role}</td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-700">
                              {lab.presentationsCount}
                            </td>
                            <td className="py-2 px-3 text-slate-600">{lab.sampleProducts.join(', ')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            {/* Venezuela INHRR Live Section on Overview ONLY when VE is selected */}
            {selectedCountry === 'VE' && (
              <div className="pt-6 border-t border-slate-200 space-y-5">
                <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-900">
                      {isEn
                        ? 'Venezuela INHRR — Official Pharmacological Sheets & SISMED Commercial Permits'
                        : 'INHRR Venezuela — Fichas Farmacológicas (PDF) y Permisos Sanitarios SISMED'}
                    </h4>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {inhrrSnapshot
                        ? isEn
                          ? `Queried "${inhrrSnapshot.queriedTerm}" · ${inhrrSnapshot.fichas.length} PDF sheet(s) · ${inhrrSnapshot.sismedTotalCount} SISMED registrations`
                          : `Búsqueda "${inhrrSnapshot.queriedTerm}" · ${inhrrSnapshot.fichas.length} ficha(s) PDF · ${inhrrSnapshot.sismedTotalCount} registros SISMED`
                        : isEn
                          ? 'Query live Venezuelan regulatory sheets and active commercial permits using the Spanish active ingredient.'
                          : 'Consulta en vivo fichas oficiales en PDF y nombres comerciales con vigencia enviando el principio activo en español.'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <input
                      type="text"
                      aria-label="Principio activo en español para INHRR"
                      value={inhrrQueryInput}
                      onChange={(e) => setInhrrQueryInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void onSyncInhrr(medication.rxcui, inhrrQueryInput);
                        }
                      }}
                      placeholder="Principio activo (español)"
                      className="w-52 px-2.5 py-2 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    <button
                      type="button"
                      onClick={() => onSyncInhrr(medication.rxcui, inhrrQueryInput)}
                      disabled={isSyncingInhrr}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isSyncingInhrr ? 'animate-spin' : ''}`} />
                      {isSyncingInhrr
                        ? isEn
                          ? 'Querying INHRR...'
                          : 'Consultando INHRR...'
                        : isEn
                          ? 'Refresh INHRR VE'
                          : 'Capturar INHRR VE'}
                    </button>
                  </div>
                </div>

                {inhrrSnapshot && (
                  <div className="space-y-5">
                    {inhrrSnapshot.fichas.length > 0 && (
                      <div className="overflow-x-auto border border-slate-200 rounded-md">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                            <tr>
                              <th className="py-2 px-3 font-semibold">Ficha Farmacológica INHRR</th>
                              <th className="py-2 px-3 font-semibold">ATC</th>
                              <th className="py-2 px-3 font-semibold">Vía</th>
                              <th className="py-2 px-3 font-semibold">Actualización</th>
                              <th className="py-2 px-3 font-semibold text-right">PDF Oficial</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {inhrrSnapshot.fichas.map((f, idx) => (
                              <tr key={`${f.pdfUrl}-${idx}`} className="hover:bg-slate-50/60">
                                <td className="py-2 px-3 font-medium text-slate-900">{f.activeIngredient}</td>
                                <td className="py-2 px-3 font-mono tabular-nums text-slate-700">{f.atcCode}</td>
                                <td className="py-2 px-3 text-slate-600">{f.routes}</td>
                                <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">{f.updatedText}</td>
                                <td className="py-2 px-3 text-right whitespace-nowrap">
                                  {isSafeHttpsUrl(f.pdfUrl) && (
                                    <a
                                      href={f.pdfUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="inline-flex items-center gap-1 font-medium text-blue-600 hover:underline"
                                    >
                                      Abrir PDF <ExternalLink className="w-3 h-3" />
                                    </a>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {inhrrSnapshot.sismedProducts.length > 0 ? (
                      <div className="overflow-x-auto border border-slate-200 rounded-md">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                            <tr>
                              <th className="py-2 px-3 font-semibold">N° Registro</th>
                              <th className="py-2 px-3 font-semibold">Nombre Comercial / Presentación</th>
                              <th className="py-2 px-3 font-semibold">Representante / Fabricante</th>
                              <th className="py-2 px-3 font-semibold">Vigencia</th>
                              <th className="py-2 px-3 font-semibold">Estado</th>
                              <th className="py-2 px-3 font-semibold text-right">Oficio</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {inhrrSnapshot.sismedProducts.slice(0, 15).map((p, idx) => (
                              <tr key={`${p.ef}-${idx}`} className="hover:bg-slate-50/60">
                                <td className="py-2 px-3 font-mono tabular-nums text-slate-800 whitespace-nowrap">
                                  {p.ef}
                                </td>
                                <td className="py-2 px-3 font-medium text-slate-900">{p.productName}</td>
                                <td className="py-2 px-3 text-slate-600">
                                  {p.representative}
                                  {p.manufacturer ? ` · ${p.manufacturer}` : ''}
                                </td>
                                <td className="py-2 px-3 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                                  {formatShortDate(p.validUntil, localeFmt)}
                                </td>
                                <td className="py-2 px-3 whitespace-nowrap">
                                  <span
                                    className={
                                      p.status === 'Vigente'
                                        ? 'text-emerald-700 font-medium'
                                        : p.status === 'Vencido'
                                          ? 'text-amber-700 font-medium'
                                          : p.status === 'Cancelado'
                                            ? 'text-rose-700 font-medium'
                                            : 'text-slate-500 font-medium'
                                    }
                                  >
                                    {p.status === 'Vigente'
                                      ? '● Vigente'
                                      : p.status === 'Vencido'
                                        ? '▲ Vencido'
                                        : p.status === 'Cancelado'
                                          ? '✖ Cancelado'
                                          : '○ Sin fecha'}
                                  </span>
                                </td>
                                <td className="py-2 px-3 text-right whitespace-nowrap">
                                  {isSafeHttpsUrl(p.certificateUrl) ? (
                                    <a
                                      href={p.certificateUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="inline-flex items-center gap-1 text-blue-600 hover:underline"
                                    >
                                      Certificado <ExternalLink className="w-3 h-3" />
                                    </a>
                                  ) : (
                                    <span className="text-slate-400">—</span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="text-xs text-slate-500">
                        {isEn
                          ? 'No SISMED records matched this term directly.'
                          : 'No se encontraron productos comerciales en SISMED para este término.'}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {isFarmatodoCountry && renderFarmatodoPanel(false)}
            {selectedCountry === 'VE' && renderVtexPharmacyPanel('locatel')}
            {selectedCountry === 'VE' && renderVtexPharmacyPanel('saas')}
          </div>
        )}

        {activeTab === 'posology' && (
          <div className="space-y-8">
            {/* Numeric Limits Summary Strip */}
            {numericLimits && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">
                    {isEn
                      ? 'Exact Numeric Dosing Limits (Machine-Readable)'
                      : 'Límites Numéricos Exactos de Dosificación'}
                  </h3>
                  <span className="text-xs font-mono text-slate-500">
                    {isEn ? 'Extraction:' : 'Extracción:'}{' '}
                    {numericLimits.extractionMethod === 'ai_structured'
                      ? 'IA Estructurada'
                      : numericLimits.extractionMethod === 'curated'
                        ? 'Catálogo Curado OMS'
                        : numericLimits.extractionMethod === 'deterministic_fallback'
                          ? 'Parser Determinístico'
                          : 'Solo Texto'}
                  </span>
                </div>

                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                    <div className="text-[11px] font-medium text-slate-500">
                      {isEn ? 'Pediatric Range (mg/kg/day)' : 'Rango Pediátrico (mg/kg/día)'}
                    </div>
                    <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900">
                      {numericLimits.pediatricMinMgKgDay != null || numericLimits.pediatricMaxMgKgDay != null
                        ? `${numericLimits.pediatricMinMgKgDay ?? '?'} – ${numericLimits.pediatricMaxMgKgDay ?? '?'} mg/kg/d`
                        : '—'}
                    </div>
                    {numericLimits.pediatricDefaultDosesPerDay != null && (
                      <div className="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500">
                        {numericLimits.pediatricDefaultDosesPerDay} {isEn ? 'doses/day' : 'tomas/día'}
                      </div>
                    )}
                  </div>

                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                    <div className="text-[11px] font-medium text-slate-500">
                      {isEn ? 'Pediatric Daily Cap (mg/day)' : 'Tope Pediátrico Diario (mg/día)'}
                    </div>
                    <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900">
                      {numericLimits.pediatricMaxDailyMg != null
                        ? `${numericLimits.pediatricMaxDailyMg} mg/día`
                        : '—'}
                    </div>
                  </div>

                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                    <div className="text-[11px] font-medium text-slate-500">
                      {isEn ? 'Adult Single Dose (mg)' : 'Dosis Unitaria Adulto (mg)'}
                    </div>
                    <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900">
                      {numericLimits.adultMinSingleDoseMg != null || numericLimits.adultMaxSingleDoseMg != null
                        ? `${numericLimits.adultMinSingleDoseMg ?? '?'} – ${numericLimits.adultMaxSingleDoseMg ?? '?'} mg`
                        : '—'}
                    </div>
                    {numericLimits.adultStandardDailyMg != null && (
                      <div className="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500">
                        {isEn ? 'Std daily:' : 'Estándar:'} {numericLimits.adultStandardDailyMg} mg/d
                      </div>
                    )}
                  </div>

                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                    <div className="text-[11px] font-medium text-slate-500">
                      {isEn ? 'Hard Max Daily Limit (mg/day)' : 'Límite Crítico Máximo Diario'}
                    </div>
                    <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-rose-700">
                      {numericLimits.criticalAlertMaxDailyMg ?? numericLimits.adultMaxDailyMg != null
                        ? `${numericLimits.criticalAlertMaxDailyMg ?? numericLimits.adultMaxDailyMg} mg/día`
                        : '—'}
                    </div>
                    {numericLimits.criticalAlertMaxSingleMg != null && (
                      <div className="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500">
                        {isEn ? 'Max single:' : 'Máx. toma:'} {numericLimits.criticalAlertMaxSingleMg} mg
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Pediatric Dosing + Live Patient Calculator (Weight + Age + Diagnosis) */}
            <div className={numericLimits ? 'pt-6 border-t border-slate-200' : ''}>
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    {isEn ? 'Detailed Pediatric Posology' : 'Posología Pediátrica Detallada'}
                  </h3>
                  <p className="text-xs text-slate-500">
                    {isEn ? 'Weight-based reference:' : 'Referencia ponderal:'}{' '}
                    <span className="font-mono tabular-nums text-slate-700">
                      {medication.posology.pediatric.weightBasedMgKgDay}
                    </span>
                  </p>
                </div>
              </div>

              <p className="mt-3 text-sm leading-relaxed text-slate-700">
                {medication.posology.pediatric.summary}
              </p>

              {/* Patient Weight + Age + Diagnosis Dose Calculator */}
              <form
                onSubmit={handleCalculatePediatric}
                className="mt-4 p-4 bg-slate-50 border border-slate-200 rounded-md"
              >
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                  <Calculator className="w-4 h-4 text-blue-600" />
                  <span>
                    {isEn
                      ? 'Patient Dosing Calculator by Weight, Age & Diagnosis (/posology)'
                      : 'Calculadora Clínica de Dosis por Peso, Edad y Diagnóstico (/posology)'}
                  </span>
                </div>
                <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
                  <div>
                    <label className="block text-xs text-slate-600 mb-1" htmlFor="ped-weight">
                      {isEn ? 'Body weight (kg)' : 'Peso corporal (kg)'}
                    </label>
                    <input
                      id="ped-weight"
                      type="number"
                      step="0.5"
                      min="0.5"
                      max="250"
                      value={weightKg}
                      onChange={(e) => setWeightKg(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-600 mb-1" htmlFor="ped-age">
                      {isEn ? 'Age (years)' : 'Edad (años)'}
                    </label>
                    <input
                      id="ped-age"
                      type="number"
                      step="0.5"
                      min="0"
                      max="120"
                      value={ageYears}
                      onChange={(e) => setAgeYears(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-600 mb-1" htmlFor="pos-diagnosis">
                      {isEn ? 'Diagnosis / Indication (optional)' : 'Diagnóstico / Indicación (opcional)'}
                    </label>
                    <input
                      id="pos-diagnosis"
                      type="text"
                      list="regimen-diagnosis-options"
                      value={diagnosisQuery}
                      onChange={(e) => setDiagnosisQuery(e.target.value)}
                      placeholder={isEn ? 'e.g. otitis, sepsis...' : 'Ej. otitis, faringitis, HTA...'}
                      className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    {structuredPos && structuredPos.regimens.length > 0 && (
                      <datalist id="regimen-diagnosis-options">
                        {Array.from(new Set(structuredPos.regimens.map((r) => r.indicationOrDiagnosis))).map(
                          (ind) => (
                            <option key={ind} value={ind} />
                          )
                        )}
                      </datalist>
                    )}
                  </div>
                  <button
                    type="submit"
                    disabled={calcLoading}
                    className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    {calcLoading
                      ? isEn
                        ? 'Calculating...'
                        : 'Calculando...'
                      : isEn
                        ? 'Calculate patient dose'
                        : 'Calcular dosis exacta'}
                  </button>
                </div>

                {(calcResult || regimenCalcResult) && (
                  <div className="mt-4 pt-3 border-t border-slate-200 text-xs space-y-2">
                    {regimenCalcResult && (
                      <div className="p-3 bg-white border border-slate-200 rounded space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900">
                            {isEn ? 'Matched Regimen:' : 'Esquema por Diagnóstico/Edad:'}{' '}
                            {regimenCalcResult.indicationOrDiagnosis}
                          </span>
                          <span className="font-mono tabular-nums text-[11px] text-slate-500">
                            {regimenCalcResult.population} · {regimenCalcResult.route} · {regimenCalcResult.sourceOrigin}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums">
                          <span className="text-slate-700">
                            {isEn ? 'Single dose:' : 'Por toma:'}{' '}
                            <strong className="text-blue-700">
                              {regimenCalcResult.minSingleDoseMg ?? '—'}
                              {regimenCalcResult.maxSingleDoseMg != null &&
                              regimenCalcResult.maxSingleDoseMg !== regimenCalcResult.minSingleDoseMg
                                ? ` – ${regimenCalcResult.maxSingleDoseMg}`
                                : ''}{' '}
                              mg
                            </strong>{' '}
                            (c/{regimenCalcResult.intervalHours}h · {regimenCalcResult.dosesPerDay}x/d)
                          </span>
                          <span className="text-slate-700">
                            {isEn ? 'Daily total:' : 'Total diario:'}{' '}
                            <strong className="text-slate-900">
                              {regimenCalcResult.minDailyDoseMg ?? '—'}
                              {regimenCalcResult.maxDailyDoseMg != null &&
                              regimenCalcResult.maxDailyDoseMg !== regimenCalcResult.minDailyDoseMg
                                ? ` – ${regimenCalcResult.maxDailyDoseMg}`
                                : ''}{' '}
                              mg/día
                            </strong>
                          </span>
                          {(regimenCalcResult.hardMaxSingleMg != null ||
                            regimenCalcResult.hardMaxDailyMg != null) && (
                            <span className="text-rose-700">
                              {isEn ? 'Hard limits:' : 'Topes máximos:'}{' '}
                              {regimenCalcResult.hardMaxSingleMg != null
                                ? `${regimenCalcResult.hardMaxSingleMg} mg/toma`
                                : ''}
                              {regimenCalcResult.hardMaxSingleMg != null &&
                              regimenCalcResult.hardMaxDailyMg != null
                                ? ' · '
                                : ''}
                              {regimenCalcResult.hardMaxDailyMg != null
                                ? `${regimenCalcResult.hardMaxDailyMg} mg/día`
                                : ''}
                            </span>
                          )}
                        </div>
                        {matchedRegimens.length > 1 && (
                          <p className="text-[11px] text-slate-500">
                            {matchedRegimens.length} {isEn ? 'matching regimens found.' : 'esquemas compatibles encontrados para estos criterios.'}
                          </p>
                        )}
                      </div>
                    )}

                    {calcResult && calcResult.dailyRangeMg ? (
                      <>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                          <span className="text-slate-600">
                            {isEn ? 'Weight-based daily dose' : 'Dosis ponderal diaria'} ({calcResult.weightKg} kg):{' '}
                            <strong className="font-mono tabular-nums text-slate-900">
                              {calcResult.dailyRangeMg}
                            </strong>
                          </span>
                          <span className="text-slate-600">
                            {isEn ? 'Per dose' : 'Por toma'} ({calcResult.dosesPerDay}{' '}
                            {isEn ? 'doses/day' : 'tomas/día'}):{' '}
                            <strong className="font-mono tabular-nums text-blue-700">
                              {calcResult.perDoseRangeMg}
                            </strong>
                          </span>
                          {calcResult.cappedByAdultMax && (
                            <span className="text-amber-700 font-medium">
                              ▲ {isEn ? 'Capped at max daily dose' : 'Limitado por dosis máxima absoluta'} (
                              {calcResult.maxAbsoluteDailyMg} mg/{isEn ? 'day' : 'día'})
                            </span>
                          )}
                        </div>
                        <p className="text-slate-500">{calcResult.safetyNote}</p>
                      </>
                    ) : calcResult?.note ? (
                      <p className="text-slate-700">{calcResult.note}</p>
                    ) : null}
                  </div>
                )}
              </form>

              {/* Age Band Table */}
              <div className="mt-4 overflow-x-auto border border-slate-200 rounded-md">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Age / Weight Band' : 'Grupo Etario / Peso'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Dose' : 'Dosis'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Frequency' : 'Frecuencia'}</th>
                      <th className="py-2.5 px-3 font-semibold text-right">{isEn ? 'Max Daily' : 'Máximo Diario'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {medication.posology.pediatric.ageBands.map((band, idx) => (
                      <tr key={idx} className="hover:bg-slate-50/60">
                        <td className="py-2.5 px-3 font-medium text-slate-800">{band.band}</td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">{band.dose}</td>
                        <td className="py-2.5 px-3 text-slate-600">{band.frequency}</td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-800 text-right">
                          {band.maxDaily}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-xs text-slate-500">
                {isEn ? 'Pediatric renal adjustment:' : 'Ajuste renal pediátrico:'}{' '}
                {medication.posology.pediatric.renalAdjustment}
              </p>
            </div>

            {/* Adult Dosing */}
            <div className="pt-6 border-t border-slate-200">
              <h3 className="text-sm font-semibold text-slate-900">
                {isEn ? 'Adult Posology' : 'Posología en Adultos'}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-700">
                {medication.posology.adult.summary}
              </p>
              <dl className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                  <dt className="text-slate-500 font-medium">
                    {isEn ? 'Standard Adult Regimen' : 'Pauta Estándar Adultos'}
                  </dt>
                  <dd className="mt-1 font-mono text-sm text-slate-900">
                    {medication.posology.adult.standardDose}
                  </dd>
                </div>
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                  <dt className="text-slate-500 font-medium">
                    {isEn ? 'Maximum Daily Dose' : 'Dosis Máxima Diaria'}
                  </dt>
                  <dd className="mt-1 font-mono text-sm text-slate-900">
                    {medication.posology.adult.maxDaily}
                  </dd>
                </div>
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                  <dt className="text-slate-500 font-medium">
                    {isEn ? 'Renal Impairment Adjustment' : 'Ajuste en Insuficiencia Renal'}
                  </dt>
                  <dd className="mt-1 text-slate-700 leading-relaxed">
                    {medication.posology.adult.renalAdjustment}
                  </dd>
                </div>
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                  <dt className="text-slate-500 font-medium">
                    {isEn ? 'Hepatic Impairment Adjustment' : 'Ajuste en Insuficiencia Hepática'}
                  </dt>
                  <dd className="mt-1 text-slate-700 leading-relaxed">
                    {medication.posology.adult.hepaticAdjustment}
                  </dd>
                </div>
              </dl>
            </div>

            {/* Structured Regimens Table by Diagnosis & Age/Population */}
            <div className="pt-6 border-t border-slate-200">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    {isEn
                      ? 'Structured Posology Regimens by Diagnosis & Age/Population'
                      : 'Esquemas Posológicos Estructurados por Diagnóstico y Edad / Población'}
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {isEn
                      ? 'Extracted from international labels (openFDA/DailyMed/WHO) and Venezuelan INHRR PDF sheets.'
                      : 'Extraídos de etiquetas internacionales (openFDA/DailyMed/OMS) y ficha oficial PDF de INHRR Venezuela.'}
                  </p>
                </div>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {structuredPos?.regimens.length || 0} {isEn ? 'regimens' : 'esquemas'}
                </span>
              </div>

              {structuredPos && structuredPos.regimens.length > 0 ? (
                <div className="mt-3 overflow-x-auto border border-slate-200 rounded-md">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Diagnosis / Indication' : 'Diagnóstico / Indicación'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Population / Age' : 'Población / Edad'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Route' : 'Vía'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Numeric Dose' : 'Dosis Numérica'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Max Limits & Duration' : 'Límites y Duración'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Source' : 'Origen'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {structuredPos.regimens.map((reg) => (
                        <tr key={reg.id} className="hover:bg-slate-50/60 align-top">
                          <td className="py-2.5 px-3">
                            <div className="font-medium text-slate-900">{reg.indicationOrDiagnosis}</div>
                            {reg.clinicalNotes && (
                              <div className="mt-0.5 text-[11px] text-slate-500 max-w-xs">{reg.clinicalNotes}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="font-medium text-slate-800">{reg.population}</div>
                            {(reg.ageMinYears != null || reg.ageMaxYears != null) && (
                              <div className="font-mono tabular-nums text-[11px] text-slate-500">
                                {reg.ageMinYears ?? 0}–{reg.ageMaxYears ?? '∞'} {isEn ? 'yrs' : 'años'}
                              </div>
                            )}
                            {(reg.weightMinKg != null || reg.weightMaxKg != null) && (
                              <div className="font-mono tabular-nums text-[11px] text-slate-500">
                                {reg.weightMinKg ?? 0}–{reg.weightMaxKg ?? '∞'} kg
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">{reg.route}</td>
                          <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                            <div className="font-semibold text-blue-700">
                              {reg.minDoseValue ?? '—'}
                              {reg.maxDoseValue != null && reg.maxDoseValue !== reg.minDoseValue
                                ? ` – ${reg.maxDoseValue}`
                                : ''}{' '}
                              {reg.doseUnit}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {reg.intervalHours ? `c/${reg.intervalHours}h` : ''}
                              {reg.dosesPerDay ? ` · ${reg.dosesPerDay}x/d` : ''} ({reg.doseBasis})
                            </div>
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                            <div>
                              {reg.maxSingleDoseMg != null ? `Máx/toma: ${reg.maxSingleDoseMg} mg` : ''}
                            </div>
                            <div>
                              {reg.maxDailyDoseMg != null ? `Máx/día: ${reg.maxDailyDoseMg} mg` : ''}
                            </div>
                            {(reg.durationDaysMin != null || reg.durationDaysMax != null) && (
                              <div className="text-[11px] text-slate-500">
                                {reg.durationDaysMin ?? '?'}–{reg.durationDaysMax ?? '?'} {isEn ? 'days' : 'días'}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{reg.sourceOrigin}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-2 text-xs text-slate-500">
                  {isEn
                    ? 'No structured diagnosis-stratified regimens available yet. Run Live Refresh to extract them.'
                    : 'Sin esquemas numéricos por diagnóstico aún. Ejecuta "Actualizar en vivo" para extraerlos.'}
                </p>
              )}
            </div>

            {/* Structured Concentrations Table */}
            {structuredPos && structuredPos.concentrations.length > 0 && (
              <div className="pt-6 border-t border-slate-200">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">
                    {isEn ? 'Structured Numeric Concentrations' : 'Concentraciones Numéricas Estructuradas'}
                  </h3>
                  <span className="text-xs font-mono tabular-nums text-slate-500">
                    {structuredPos.concentrations.length} {isEn ? 'entries' : 'concentraciones'}
                  </span>
                </div>
                <div className="mt-3 overflow-x-auto border border-slate-200 rounded-md">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2 px-3 font-semibold">{isEn ? 'Form' : 'Forma'}</th>
                        <th className="py-2 px-3 font-semibold">{isEn ? 'Route' : 'Vía'}</th>
                        <th className="py-2 px-3 font-semibold">{isEn ? 'Numeric Concentration' : 'Concentración Numérica'}</th>
                        <th className="py-2 px-3 font-semibold">{isEn ? 'Original Label' : 'Etiqueta Original'}</th>
                        <th className="py-2 px-3 font-semibold">{isEn ? 'Source' : 'Fuente'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {structuredPos.concentrations.map((c, idx) => (
                        <tr key={`${c.rawStrength}-${idx}`} className="hover:bg-slate-50/60">
                          <td className="py-2 px-3 font-medium text-slate-900">{c.form}</td>
                          <td className="py-2 px-3 text-slate-600">{c.route}</td>
                          <td className="py-2 px-3 font-mono tabular-nums font-semibold text-slate-900">
                            {c.value} {c.unit}
                            {c.perVolumeValue && c.perVolumeUnit
                              ? ` / ${c.perVolumeValue} ${c.perVolumeUnit}`
                              : ''}
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums text-slate-600">{c.rawStrength}</td>
                          <td className="py-2 px-3 text-slate-600">{c.sourceOrigin}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* National INHRR Venezuela PDF Clinical Summary */}
            {(structuredPos?.nationalInhrrSummaryText || inhrrSnapshot?.inhrrStructuredAnalysis?.pdfAnalysisError) && (
              <div className="pt-6 border-t border-slate-200 space-y-2">
                <h3 className="text-sm font-semibold text-slate-900">
                  {isEn
                    ? 'National Source Summary — INHRR Venezuela Official PDF'
                    : 'Resumen de Fuente Nacional — Ficha Oficial PDF INHRR Venezuela'}
                </h3>
                {structuredPos?.nationalInhrrSummaryText && (
                  <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 border border-slate-200 rounded-md p-3.5">
                    {structuredPos.nationalInhrrSummaryText}
                  </p>
                )}
                {inhrrSnapshot?.inhrrStructuredAnalysis?.pdfAnalysisError && (
                  <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md p-3">
                    {inhrrSnapshot.inhrrStructuredAnalysis.pdfAnalysisError}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'presentations' && (
          <div className="space-y-6">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                {isEn ? 'Authorized Administration Routes' : 'Vías de Administración Autorizadas'}
              </h3>
              <p className="mt-2 text-sm text-slate-700">
                {medication.routes.join(' · ')}
              </p>
            </div>

            {countryInfo && (countryInfo.localPresentations?.length || countryInfo.supplierLaboratories?.length) && (
              <div className="pt-4 border-t border-slate-100 space-y-5">
                {countryInfo.localPresentations && countryInfo.localPresentations.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {isEn
                          ? `Local Presentations (${countryInfo.countryName})`
                          : `Presentaciones Locales Capturadas (${countryInfo.countryName})`}
                      </h3>
                      <span className="text-xs font-mono tabular-nums text-slate-500">
                        {countryInfo.localPresentations.length}
                      </span>
                    </div>
                    <div className="mt-3 overflow-x-auto border border-slate-200 rounded-md">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Product' : 'Producto / Marca'}</th>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Dosage Form' : 'Forma'}</th>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Strength' : 'Concentración'}</th>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Registration' : 'Registro'}</th>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Laboratory' : 'Laboratorio'}</th>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Status' : 'Estado'}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {countryInfo.localPresentations.map((lp, idx) => (
                            <tr key={`${lp.productName}-${idx}`} className="hover:bg-slate-50/60">
                              <td className="py-2.5 px-3 font-medium text-slate-900">{lp.productName}</td>
                              <td className="py-2.5 px-3 text-slate-700">{lp.dosageForm}</td>
                              <td className="py-2.5 px-3 font-mono tabular-nums text-slate-800">{lp.strength}</td>
                              <td className="py-2.5 px-3 font-mono tabular-nums text-blue-700">{lp.registrationNumber || '—'}</td>
                              <td className="py-2.5 px-3 text-slate-600">{lp.laboratory}</td>
                              <td className="py-2.5 px-3 text-slate-600">{lp.status}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {countryInfo.supplierLaboratories && countryInfo.supplierLaboratories.length > 0 && (
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      {isEn
                        ? `Supplier Laboratories (${countryInfo.countryName})`
                        : `Laboratorios Proveedores (${countryInfo.countryName})`}
                    </h3>
                    <div className="mt-3 overflow-x-auto border border-slate-200 rounded-md">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Laboratory' : 'Laboratorio'}</th>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Role' : 'Rol'}</th>
                            <th className="py-2.5 px-3 font-semibold text-right">{isEn ? 'Count' : 'Presentaciones'}</th>
                            <th className="py-2.5 px-3 font-semibold">{isEn ? 'Products' : 'Productos'}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {countryInfo.supplierLaboratories.map((lab, idx) => (
                            <tr key={`${lab.laboratoryName}-${idx}`} className="hover:bg-slate-50/60">
                              <td className="py-2.5 px-3 font-medium text-slate-900">{lab.laboratoryName}</td>
                              <td className="py-2.5 px-3 text-slate-600">{lab.role}</td>
                              <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-700">{lab.presentationsCount}</td>
                              <td className="py-2.5 px-3 text-slate-600">{lab.sampleProducts.join(', ')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="pt-4 border-t border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900">
                {isEn ? 'Pharmaceutical Presentations & NDC Codes (International)' : 'Presentaciones Farmacéuticas y Códigos NDC (Referencia Internacional)'}
              </h3>
              <div className="mt-3 overflow-x-auto border border-slate-200 rounded-md">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Dosage Form' : 'Forma Farmacéutica'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Strength' : 'Concentración'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'NDC Code' : 'Código NDC'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Manufacturer' : 'Fabricante'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Packaging' : 'Envase'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {medication.presentations.map((p, idx) => (
                      <tr key={idx} className="hover:bg-slate-50/60">
                        <td className="py-2.5 px-3 font-medium text-slate-800">{p.form}</td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-800">{p.strength}</td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-blue-700">{p.ndc}</td>
                        <td className="py-2.5 px-3 text-slate-600">{p.manufacturer}</td>
                        <td className="py-2.5 px-3 text-slate-600">{p.packaging}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {renderFarmatodoPanel(true)}
            {renderVtexPharmacyPanel('locatel')}
            {renderVtexPharmacyPanel('saas')}
          </div>
        )}

        {activeTab === 'safety' && (
          <div className="space-y-6">
            {/* Structured Clinical & Numeric Warnings Table */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600" />
                  <h3 className="text-sm font-semibold text-slate-900">
                    {isEn
                      ? 'Structured Clinical Warnings & Numeric Limits Table'
                      : 'Tabla de Advertencias Clínicas y Límites Numéricos'}
                  </h3>
                </div>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {warningTable.length} {isEn ? 'warnings' : 'advertencias'}
                </span>
              </div>

              {warningTable.length > 0 ? (
                <div className="mt-3 overflow-x-auto border border-slate-200 rounded-md">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Severity' : 'Severidad'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Category' : 'Categoría'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Parameter' : 'Parámetro'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Numeric Limit' : 'Límite Numérico'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Warning & Clinical Action' : 'Advertencia y Acción Recomendada'}</th>
                        <th className="py-2.5 px-3 font-semibold">{isEn ? 'Source' : 'Fuente'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {warningTable.map((w, idx) => (
                        <tr key={`${w.category}-${w.affectedParameter}-${idx}`} className="hover:bg-slate-50/60 align-top">
                          <td
                            className={`py-2.5 px-3 font-semibold whitespace-nowrap ${
                              w.severity === 'Crítica'
                                ? 'text-rose-700'
                                : w.severity === 'Alta'
                                  ? 'text-amber-700'
                                  : w.severity === 'Moderada'
                                    ? 'text-blue-700'
                                    : 'text-slate-600'
                            }`}
                          >
                            {w.severity === 'Crítica'
                              ? '✖ Crítica'
                              : w.severity === 'Alta'
                                ? '▲ Alta'
                                : w.severity === 'Moderada'
                                  ? '◆ Moderada'
                                  : '● Informativa'}
                          </td>
                          <td className="py-2.5 px-3 font-medium text-slate-800 whitespace-nowrap">{w.category}</td>
                          <td className="py-2.5 px-3 text-slate-700">{w.affectedParameter}</td>
                          <td className="py-2.5 px-3 font-mono tabular-nums font-medium text-slate-900 whitespace-nowrap">
                            {w.numericLimit || '—'}
                          </td>
                          <td className="py-2.5 px-3 text-slate-700 max-w-md">
                            <div>{w.warningText}</div>
                            {w.recommendedAction && (
                              <div className="mt-1 text-[11px] text-slate-500">
                                {isEn ? 'Action:' : 'Conducta:'} {w.recommendedAction}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{w.sourceOrigin}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-2 text-xs text-slate-500">
                  {isEn
                    ? 'No structured warning table entries yet. Run Live Refresh to populate.'
                    : 'Sin filas en la tabla estructurada de advertencias aún. Ejecuta "Actualizar en vivo".'}
                </p>
              )}
            </div>

            <div className="pt-4 border-t border-slate-100">
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-rose-600" />
                <h3 className="text-sm font-semibold text-slate-900">
                  {isEn ? 'Contraindications' : 'Contraindicaciones Absolutas y Relativas'}
                </h3>
              </div>
              <ul className="mt-3 space-y-2">
                {medication.contraindications.map((item, idx) => (
                  <li
                    key={idx}
                    className="p-3 bg-rose-50/50 border border-rose-200/70 rounded text-sm text-slate-800"
                  >
                    <span className="font-medium text-rose-700 mr-2">
                      {isEn ? '✖ Contraindication:' : '✖ Contraindicación:'}
                    </span>
                    {item}
                  </li>
                ))}
              </ul>
            </div>

            {medication.warnings.length > 0 && (
              <div className="pt-4 border-t border-slate-100">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600" />
                  <h3 className="text-sm font-semibold text-slate-900">
                    {isEn ? 'Clinical Warnings & Precautions' : 'Advertencias y Precauciones Clínicas'}
                  </h3>
                </div>
                <ul className="mt-3 space-y-2">
                  {medication.warnings.map((warn, idx) => (
                    <li
                      key={idx}
                      className="p-3 bg-amber-50/50 border border-amber-200/70 rounded text-sm text-slate-800"
                    >
                      <span className="font-medium text-amber-700 mr-2">
                        {isEn ? '▲ Warning:' : '▲ Precaución:'}
                      </span>
                      {warn}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="pt-4 border-t border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900">
                {isEn ? 'Drug Interactions' : 'Interacciones Farmacológicas'}
              </h3>
              <div className="mt-3 overflow-x-auto border border-slate-200 rounded-md">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Interacting Agent' : 'Agente Interaccionante'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Severity' : 'Severidad'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Mechanism' : 'Mecanismo'}</th>
                      <th className="py-2.5 px-3 font-semibold">{isEn ? 'Clinical Management' : 'Manejo Clínico'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {medication.interactions.map((inter, idx) => (
                      <tr key={idx} className="hover:bg-slate-50/60">
                        <td className="py-2.5 px-3 font-medium text-slate-800">{inter.interactingAgent}</td>
                        <td
                          className={`py-2.5 px-3 font-semibold whitespace-nowrap ${
                            inter.severity === 'Mayor'
                              ? 'text-rose-700'
                              : inter.severity === 'Moderada'
                                ? 'text-amber-700'
                                : 'text-slate-600'
                          }`}
                        >
                          {inter.severity === 'Mayor'
                            ? '✖ Mayor'
                            : inter.severity === 'Moderada'
                              ? '▲ Moderada'
                              : '● Menor'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600">{inter.mechanism}</td>
                        <td className="py-2.5 px-3 text-slate-700">{inter.clinicalManagement}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'sources' && (
          <div className="space-y-6">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                {isEn
                  ? 'Patient Education — MedlinePlus Connect (ES / EN)'
                  : 'Información para Pacientes — MedlinePlus Connect (ES / EN)'}
              </h3>
              <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 border border-slate-200 rounded-md">
                  <div className="text-xs font-medium text-slate-500">Español (ES)</div>
                  <h4 className="mt-1 text-sm font-semibold text-slate-900">
                    {medication.patientInfo.es.title}
                  </h4>
                  <p className="mt-2 text-xs text-slate-600 leading-relaxed">
                    {medication.patientInfo.es.summary}
                  </p>
                  <a
                    href={medication.patientInfo.es.url}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:underline"
                  >
                    Abrir ficha MedlinePlus ES <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>

                <div className="p-4 border border-slate-200 rounded-md">
                  <div className="text-xs font-medium text-slate-500">English (EN)</div>
                  <h4 className="mt-1 text-sm font-semibold text-slate-900">
                    {medication.patientInfo.en.title}
                  </h4>
                  <p className="mt-2 text-xs text-slate-600 leading-relaxed">
                    {medication.patientInfo.en.summary}
                  </p>
                  <a
                    href={medication.patientInfo.en.url}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:underline"
                  >
                    Open MedlinePlus EN <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>
            </div>

            <div className="pt-6 border-t border-slate-100">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-slate-600" />
                <h3 className="text-sm font-semibold text-slate-900">
                  {isEn
                    ? 'Regulatory Traceability, Official SPL & Record Timestamps'
                    : 'Trazabilidad Regulatoria, Etiquetas SPL y Timestamps de Registro'}
                </h3>
              </div>
              <dl className="mt-3 divide-y divide-slate-100 border border-slate-200 rounded-md text-xs">
                <div className="p-3 flex flex-wrap justify-between gap-2">
                  <dt className="text-slate-500">RxNav / RxNorm Properties</dt>
                  <dd>
                    <a
                      href={medication.sources.rxnavUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="font-mono text-blue-600 hover:underline inline-flex items-center gap-1"
                    >
                      {medication.sources.rxnavUrl} <ExternalLink className="w-3 h-3" />
                    </a>
                  </dd>
                </div>
                <div className="p-3 flex flex-wrap justify-between gap-2">
                  <dt className="text-slate-500">openFDA Label API</dt>
                  <dd>
                    {medication.sources.openFdaUrl ? (
                      <a
                        href={medication.sources.openFdaUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono text-blue-600 hover:underline inline-flex items-center gap-1"
                      >
                        {medication.sources.openFdaUrl} <ExternalLink className="w-3 h-3" />
                      </a>
                    ) : (
                      <span className="text-slate-400">{isEn ? 'Not available' : 'No disponible'}</span>
                    )}
                  </dd>
                </div>
                <div className="p-3 flex flex-wrap justify-between gap-2">
                  <dt className="text-slate-500">DailyMed SPL (SETID: {medication.sources.dailymedSetId || 'N/D'})</dt>
                  <dd className="flex items-center gap-4">
                    {medication.sources.dailymedPdfUrl && (
                      <a
                        href={medication.sources.dailymedPdfUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-blue-600 hover:underline inline-flex items-center gap-1"
                      >
                        {isEn ? 'DailyMed PDF' : 'Ver PDF / Ficha DailyMed'} <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    {medication.sources.dailymedZipUrl && (
                      <a
                        href={medication.sources.dailymedZipUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-blue-600 hover:underline inline-flex items-center gap-1"
                      >
                        XML / ZIP SPL <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </dd>
                </div>
                <div className="p-3 flex flex-wrap justify-between gap-2 items-center">
                  <dt className="text-slate-500">INHRR Venezuela (Fichas PDF &amp; SISMED)</dt>
                  <dd className="flex flex-wrap items-center gap-3">
                    {isSafeHttpsUrl(medication.sources.inhrrFichaPdfUrl) && (
                      <a
                        href={medication.sources.inhrrFichaPdfUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-blue-600 hover:underline inline-flex items-center gap-1 font-medium"
                      >
                        Ficha Farmacológica PDF <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    <a
                      href={medication.sources.inhrrUrl || 'https://inhrr.gob.ve/sismed/productos-farma'}
                      target="_blank"
                      rel="noreferrer"
                      className="font-mono text-blue-600 hover:underline inline-flex items-center gap-1"
                    >
                      SISMED INHRR <ExternalLink className="w-3 h-3" />
                    </a>
                    <button
                      type="button"
                      onClick={() => onSyncInhrr(medication.rxcui, inhrrQueryInput)}
                      disabled={isSyncingInhrr}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-700 bg-slate-100 rounded hover:bg-slate-200 disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${isSyncingInhrr ? 'animate-spin' : ''}`} />
                      {isSyncingInhrr ? 'Consultando...' : 'Actualizar INHRR'}
                    </button>
                  </dd>
                </div>
                <div className="p-3 flex flex-wrap justify-between gap-2 bg-slate-50">
                  <dt className="text-slate-500">
                    {isEn ? 'Database Record Timestamps' : 'Timestamps del Registro (PostgreSQL / Local)'}
                  </dt>
                  <dd className="font-mono tabular-nums text-slate-700 text-right">
                    {isEn ? 'Created:' : 'Alta:'}{' '}
                    {new Date(medication.createdAt || medication.sources.lastSyncedAt).toLocaleString(localeFmt)}
                    {' · '}
                    {isEn ? 'Updated:' : 'Modif.:'}{' '}
                    {new Date(medication.updatedAt || medication.sources.lastSyncedAt).toLocaleString(localeFmt)}
                    {' · '}
                    {isEn ? 'Synced:' : 'Sinc.:'}{' '}
                    {new Date(medication.sources.lastSyncedAt).toLocaleString(localeFmt)} ({medication.sources.syncOrigin})
                  </dd>
                </div>
              </dl>

              {inhrrSnapshot && (inhrrSnapshot.fichas.length > 0 || inhrrSnapshot.sismedProducts.length > 0) && (
                <div className="mt-5 space-y-4">
                  <div className="text-xs text-slate-600 flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800">
                      Resumen Venezuela INHRR ({inhrrSnapshot.queriedTerm})
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {inhrrSnapshot.fichas.length} ficha(s) PDF · {inhrrSnapshot.sismedTotalCount} registros SISMED ({inhrrSnapshot.sismedActiveCount} vigentes en muestra)
                    </span>
                  </div>
                  {inhrrSnapshot.fichas.length > 0 && (
                    <div className="overflow-x-auto border border-slate-200 rounded-md">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="py-2 px-3 font-semibold">Ficha INHRR</th>
                            <th className="py-2 px-3 font-semibold">ATC</th>
                            <th className="py-2 px-3 font-semibold">Vía</th>
                            <th className="py-2 px-3 font-semibold">Actualización</th>
                            <th className="py-2 px-3 font-semibold text-right">PDF</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {inhrrSnapshot.fichas.map((f, idx) => (
                            <tr key={`${f.pdfUrl}-src-${idx}`}>
                              <td className="py-2 px-3 font-medium text-slate-900">{f.activeIngredient}</td>
                              <td className="py-2 px-3 font-mono tabular-nums text-slate-700">{f.atcCode}</td>
                              <td className="py-2 px-3 text-slate-600">{f.routes}</td>
                              <td className="py-2 px-3 font-mono text-slate-600">{f.updatedText}</td>
                              <td className="py-2 px-3 text-right">
                                {isSafeHttpsUrl(f.pdfUrl) && (
                                  <a
                                    href={f.pdfUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex items-center gap-1 text-blue-600 hover:underline font-medium"
                                  >
                                    PDF <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {inhrrSnapshot.sismedProducts.length > 0 && (
                    <div className="overflow-x-auto border border-slate-200 rounded-md">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="py-2 px-3 font-semibold">Registro E.F.</th>
                            <th className="py-2 px-3 font-semibold">Producto Comercial</th>
                            <th className="py-2 px-3 font-semibold">Representante</th>
                            <th className="py-2 px-3 font-semibold">Vigencia</th>
                            <th className="py-2 px-3 font-semibold">Estado</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {inhrrSnapshot.sismedProducts.slice(0, 12).map((p, idx) => (
                            <tr key={`${p.ef}-src-${idx}`}>
                              <td className="py-2 px-3 font-mono tabular-nums text-slate-800 whitespace-nowrap">{p.ef}</td>
                              <td className="py-2 px-3 font-medium text-slate-900">{p.productName}</td>
                              <td className="py-2 px-3 text-slate-600">{p.representative}</td>
                              <td className="py-2 px-3 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                                {formatShortDate(p.validUntil, localeFmt)}
                              </td>
                              <td className="py-2 px-3 whitespace-nowrap">
                                <span
                                  className={
                                    p.status === 'Vigente'
                                      ? 'text-emerald-700 font-medium'
                                      : p.status === 'Vencido'
                                        ? 'text-amber-700 font-medium'
                                        : p.status === 'Cancelado'
                                          ? 'text-rose-700 font-medium'
                                          : 'text-slate-500 font-medium'
                                  }
                                >
                                  {p.status === 'Vigente'
                                    ? '● Vigente'
                                    : p.status === 'Vencido'
                                      ? '▲ Vencido'
                                      : p.status === 'Cancelado'
                                        ? '✖ Cancelado'
                                        : '○ Sin fecha'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
