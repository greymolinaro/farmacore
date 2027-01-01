export type WhoEmlStatus = 'Core' | 'Complementary' | 'Not Listed';

export type SupportedLang = 'es' | 'en';

export type CountryCode =
  | 'GLOBAL_WHO'
  | 'VE'
  | 'ES'
  | 'MX'
  | 'CO'
  | 'AR'
  | 'CL'
  | 'PE'
  | 'US';

export interface CountryProfile {
  code: CountryCode;
  name: string;
  authority: string;
  formularyName: string;
  language: SupportedLang;
  whoEmlAlignment: string;
}

export interface PediatricAgeBand {
  band: string;
  dose: string;
  frequency: string;
  maxDaily: string;
}

export interface MedicationPosology {
  pediatric: {
    summary: string;
    weightBasedMgKgDay: string;
    minMgKgDay?: number;
    maxMgKgDay?: number;
    dosesPerDay?: number;
    maxAbsoluteDailyMg?: number;
    ageBands: PediatricAgeBand[];
    renalAdjustment: string;
  };
  adult: {
    summary: string;
    standardDose: string;
    maxDaily: string;
    renalAdjustment: string;
    hepaticAdjustment: string;
  };
}

export interface MedicationPresentation {
  form: string;
  strength: string;
  ndc: string;
  manufacturer: string;
  packaging: string;
}

export interface MedicationInteraction {
  interactingAgent: string;
  severity: 'Mayor' | 'Moderada' | 'Menor';
  mechanism: string;
  clinicalManagement: string;
}

export interface InhrrFichaRecord {
  activeIngredient: string;
  atcCode: string;
  routes: string;
  updatedText: string;
  pdfUrl: string;
}

export interface InhrrSismedProduct {
  ef: string;
  productName: string;
  activeIngredient: string;
  representative: string;
  manufacturer: string | null;
  approvedDate: string | null;
  validUntil: string | null;
  canceledDate: string | null;
  status: 'Vigente' | 'Vencido' | 'Cancelado' | 'Sin fecha';
  certificateUrl?: string | null;
  commercialConditionsUrl?: string | null;
}

export type DosingPopulation =
  | 'neonate'
  | 'pediatric'
  | 'adult'
  | 'geriatric'
  | 'renal_impaired'
  | 'hepatic_impaired'
  | 'all';

export type DoseBasis =
  | 'fixed_mg'
  | 'mg_per_kg_day'
  | 'mg_per_kg_dose'
  | 'mcg_per_kg_min'
  | 'mg_per_m2'
  | 'iu_per_kg'
  | 'other';

export interface DosingRegimen {
  id: string;
  indicationOrDiagnosis: string;
  population: DosingPopulation;
  ageMinYears?: number | null;
  ageMaxYears?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  route: string;
  doseBasis: DoseBasis;
  minDoseValue?: number | null;
  maxDoseValue?: number | null;
  doseUnit: string;
  intervalHours?: number | null;
  dosesPerDay?: number | null;
  maxSingleDoseMg?: number | null;
  maxDailyDoseMg?: number | null;
  maxDailyMgPerKg?: number | null;
  durationDaysMin?: number | null;
  durationDaysMax?: number | null;
  renalAdjustmentThresholdMlMin?: number | null;
  renalAdjustmentText?: string | null;
  clinicalNotes: string;
  sourceOrigin:
    | 'Curated WHO EML'
    | 'openFDA / DailyMed AI'
    | 'openFDA / DailyMed Regex'
    | 'INHRR Venezuela PDF'
    | 'AEMPS España CIMA'
    | 'INVIMA Colombia'
    | 'Regulatorio Nacional IA';
}

export interface StructuredConcentration {
  form: string;
  route: string;
  value: number;
  unit: string;
  perVolumeValue?: number | null;
  perVolumeUnit?: string | null;
  rawStrength: string;
  sourceOrigin:
    | 'RxNorm / openFDA'
    | 'INHRR Venezuela PDF'
    | 'INHRR SISMED'
    | 'AEMPS España'
    | 'INVIMA Colombia'
    | 'Farmatodo Local'
    | 'Regulatorio País'
    | 'Curated';
}

export interface NumericDosingLimits {
  pediatricMinMgKgDay?: number | null;
  pediatricMaxMgKgDay?: number | null;
  pediatricDefaultDosesPerDay?: number | null;
  pediatricMaxDailyMg?: number | null;
  adultMinSingleDoseMg?: number | null;
  adultMaxSingleDoseMg?: number | null;
  adultStandardDailyMg?: number | null;
  adultMaxDailyMg?: number | null;
  criticalAlertMaxSingleMg?: number | null;
  criticalAlertMaxDailyMg?: number | null;
  extractionMethod: 'curated' | 'ai_structured' | 'deterministic_fallback' | 'text_only';
  extractedAt: string;
}

export interface StructuredPosology {
  regimens: DosingRegimen[];
  concentrations: StructuredConcentration[];
  numericLimits: NumericDosingLimits;
  internationalSummaryText: string;
  nationalInhrrSummaryText?: string | null;
}

export interface MedicationWarningRow {
  category:
    | 'Dosis Máxima'
    | 'Pediatría / Edad'
    | 'Renal'
    | 'Hepática'
    | 'Embarazo / Lactancia'
    | 'Interacción / Administración'
    | 'Discrepancia Fuentes';
  severity: 'Crítica' | 'Alta' | 'Moderada' | 'Informativa';
  affectedParameter: string;
  numericLimit: string;
  warningText: string;
  recommendedAction: string;
  sourceOrigin: 'Internacional (FDA/OMS)' | 'Nacional (INHRR VE)' | 'Reconciliación FarmaCore';
}

export interface ConcordanceDiscrepancy {
  field: string;
  internationalValue: string;
  nationalValue: string;
  severity: 'Alta' | 'Moderada' | 'Baja';
  description: string;
}

export type ConcordanceStatus = 'sin_discrepancias' | 'con_discrepancias' | 'parcial_sin_datos';

export interface ConcordanceReport {
  status: ConcordanceStatus;
  noticeBanner: string;
  internationalNumericRecovered: boolean;
  nationalPdfAnalyzed: boolean;
  nationalNumericRecovered: boolean;
  nationalPdfUrl?: string | null;
  discrepancies: ConcordanceDiscrepancy[];
  checkedAt: string;
}

export interface DigitizationLogEntry {
  id: string;
  rxcui: string;
  medicationName: string;
  internationalSource: string;
  nationalSource: string;
  concordanceStatus: ConcordanceStatus;
  summary: string;
  discrepancies: ConcordanceDiscrepancy[];
  numericSnapshot: {
    internationalLimits?: NumericDosingLimits;
    nationalLimits?: Partial<NumericDosingLimits>;
    regimensCount: number;
    concentrationsCount: number;
    warningsCount: number;
  };
  pdfUrlAnalyzed?: string | null;
  executedAt: string;
}

export interface InhrrStructuredPdfExtraction {
  pdfUrlAnalyzed: string | null;
  pdfAnalyzed: boolean;
  pdfAnalysisError?: string | null;
  summaryText?: string | null;
  regimens: DosingRegimen[];
  concentrations: StructuredConcentration[];
  numericLimits?: Partial<NumericDosingLimits>;
  warnings: MedicationWarningRow[];
  analyzedAt: string;
}

export interface InhrrVenezuelaSnapshot {
  queriedTerm: string;
  atcCode?: string;
  fichas: InhrrFichaRecord[];
  sismedTotalCount: number;
  sismedActiveCount: number;
  sismedProducts: InhrrSismedProduct[];
  inhrrStructuredAnalysis?: InhrrStructuredPdfExtraction;
  syncedAt: string;
}

export interface LocalCountryPresentation {
  productName: string;
  activeIngredient: string;
  dosageForm: string;
  strength: string;
  packaging?: string | null;
  registrationNumber?: string | null;
  laboratory: string;
  supplierOrRepresentative?: string | null;
  status: string;
  source: string;
  sourceUrl?: string | null;
}

export interface LocalSupplierLaboratory {
  laboratoryName: string;
  role: 'Fabricante' | 'Titular' | 'Representante / Importador' | 'Comercializador';
  countryCode: CountryCode;
  presentationsCount: number;
  sampleProducts: string[];
  source: string;
}

export interface CountryNumericExtraction {
  countryCode: CountryCode;
  authority: string;
  sourceLabel: string;
  summaryText?: string | null;
  numericLimits?: Partial<NumericDosingLimits>;
  concentrations: StructuredConcentration[];
  regimensCount: number;
  extractionMethod:
    | 'official_api_pdf'
    | 'official_api_parsed'
    | 'ai_structured'
    | 'deterministic_fallback'
    | 'international_baseline';
  concordanceNote: string;
  capturedAt: string;
}

export interface CountryAdaptation {
  countryCode: CountryCode;
  countryName: string;
  authority: string;
  formularyStatus:
    | 'Esencial Nacional'
    | 'LNME / SPNS Obligatorio'
    | 'Financiado / PBS'
    | 'Uso Hospitalario'
    | 'Aprobado Estándar';
  localBrandExamples: string[];
  notes: string;
  registryUrl?: string;
  inhrrSnapshot?: InhrrVenezuelaSnapshot;
  localPresentations?: LocalCountryPresentation[];
  supplierLaboratories?: LocalSupplierLaboratory[];
  countryNumericExtraction?: CountryNumericExtraction;
  capturedAt?: string;
}

export interface MedicationSources {
  rxnavUrl: string;
  openFdaSetId: string | null;
  openFdaUrl: string | null;
  dailymedSetId: string | null;
  dailymedZipUrl: string | null;
  dailymedPdfUrl: string | null;
  medlinePlusEsUrl: string | null;
  medlinePlusEnUrl: string | null;
  inhrrUrl?: string | null;
  inhrrFichaPdfUrl?: string | null;
  lastSyncedAt: string;
  syncOrigin: 'Curated WHO EML + Live Verified' | 'Federated Live' | 'Auto-Expansion Daily';
}

export interface LocalizedMedicationFields {
  normalizedName: string;
  drugType: string;
  atcDescription: string;
  indications: string;
  whoEmlNotes: string;
  pediatricSummary: string;
  pediatricWeightLabel: string;
  pediatricRenalAdjustment: string;
  adultSummary: string;
  adultStandardDose: string;
  adultMaxDaily: string;
  adultRenalAdjustment: string;
  adultHepaticAdjustment: string;
  routes: string[];
  contraindications: string[];
  warnings: string[];
  interactions: MedicationInteraction[];
}

export interface MedicationRecord {
  rxcui: string;
  normalizedName: string;
  synonyms: string[];
  brandNames: string[];
  activeIngredient: string;
  drugType: string;
  atcCode: string;
  atcDescription: string;
  dddValue: string;
  whoEml: {
    status: WhoEmlStatus;
    section: string;
    edition: string;
    ageGroup: 'Adults & Children' | 'Adults' | 'Children';
    notes: string;
  };
  countryAdaptations: CountryAdaptation[];
  indications: string;
  posology: MedicationPosology;
  structuredPosology?: StructuredPosology;
  warningTable?: MedicationWarningRow[];
  concordanceReport?: ConcordanceReport;
  presentations: MedicationPresentation[];
  routes: string[];
  contraindications: string[];
  warnings: string[];
  interactions: MedicationInteraction[];
  patientInfo: {
    es: { title: string; url: string; summary: string };
    en: { title: string; url: string; summary: string };
  };
  translations?: {
    es: LocalizedMedicationFields;
    en: LocalizedMedicationFields;
  };
  sources: MedicationSources;
  createdAt?: string;
  updatedAt?: string;
}

export interface SyncAuditEntry {
  id: string;
  source: string;
  queryTerm: string;
  recordsAdded: number;
  recordsUpdated: number;
  status: 'completed' | 'partial' | 'error';
  notes: string;
  executedAt: string;
}

export interface ApiClientRecord {
  id: string;
  ownerId: string;
  appName: string;
  organization: string;
  apiKeyPrefix: string;
  apiKeyHash: string;
  scopes: string[];
  status: 'active' | 'revoked';
  lastUsedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ExpansionQueueItem {
  rxcui: string;
  sourceName: string;
  discoverySource: string;
  status: 'pending' | 'completed' | 'failed' | 'skipped';
  attempts: number;
  lastError?: string | null;
  processedAt?: string | null;
  createdAt: string;
}

export interface ExpansionProgramStatus {
  autoEnabled: boolean;
  dailyQuota: number;
  ingestedToday: number;
  lastRunDate: string;
  lastDiscoveryAt: string | null;
  lastRefreshAt: string | null;
  queueCounts: {
    pending: number;
    completed: number;
    failed: number;
    totalDiscovered: number;
  };
  totalMedicationsStored: number;
  storageMode: 'postgresql' | 'local-file';
  isRunningNow: boolean;
}

export interface RegulatoryExtractionItem {
  activeIngredient: string;
  synonymsOrEnglishName: string;
  matchedRxcui: string | null;
  matchedName: string | null;
  countryCode: CountryCode;
  authority: string;
  formularyStatus: CountryAdaptation['formularyStatus'];
  localBrandExamples: string[];
  notes: string;
  registryUrl?: string;
  pageOrSectionRef?: string;
  outcome: 'updated' | 'ingested_and_updated' | 'unmatched';
}

export interface AiProviderNotification {
  id: string;
  severity: 'warning' | 'info' | 'error';
  failedProvider: 'gemini';
  fallbackProvider: 'openrouter' | 'deterministic' | 'none';
  modelUsed: string;
  operation: string;
  geminiError: string;
  fallbackStatus: 'succeeded' | 'failed' | 'unconfigured';
  message: string;
  createdAt: string;
}

export interface RegulatoryDocumentAuditSummary {
  documentTitle: string;
  countryCode: CountryCode;
  authority: string;
  totalExtracted: number;
  matchedAndUpdated: number;
  newlyIngested: number;
  unmatched: number;
  items: RegulatoryExtractionItem[];
  aiProviderUsed?: string;
  aiNotifications?: AiProviderNotification[];
  executedAt: string;
}

export type FarmatodoCountryCode = 'VE' | 'CO' | 'AR';

export interface FarmatodoCityOption {
  cityId: string;
  name: string;
  defaultStoreId?: number;
  deliveryType?: string;
}

export interface FarmatodoProductItem {
  id: string;
  name: string;
  brand: string;
  activePrinciple: string;
  category: string;
  countryCode: FarmatodoCountryCode;
  currencyCode: 'VES' | 'COP' | 'ARS';
  currencySymbol: 'Bs.' | 'COP $' | 'ARS $';
  fullPrice: number;
  offerPrice: number | null;
  fullPriceBs: number;
  offerPriceBs: number | null;
  cityCode: string | null;
  cityName?: string | null;
  cityDefaultStoreInStock: boolean | null;
  storesWithStockCount: number;
  storesLowStockCount: number;
  outOfStore: boolean;
  onlyOnline: boolean;
  availabilityStatus: 'Disponible en tiendas' | 'Pocas unidades' | 'Solo online' | 'Agotado';
  requirePrescription: boolean;
  isPsychotropic: boolean;
  productUrl: string;
  updatedAtMs: number | null;
}

export interface FarmatodoSearchResponse {
  source: string;
  persisted: false;
  countryCode: FarmatodoCountryCode;
  countryName: string;
  currencyCode: 'VES' | 'COP' | 'ARS';
  currencySymbol: 'Bs.' | 'COP $' | 'ARS $';
  queriedTerm: string;
  cityCode: string | null;
  cityName: string | null;
  totalHits: number;
  items: FarmatodoProductItem[];
  fetchedAt: string;
}

export type PharmacyChainCode = 'locatel' | 'saas';

export interface PharmacyCityOption {
  cityId: string;
  name: string;
  state: string;
  lon: number;
  lat: number;
  postalCode?: string;
  pickupPointsCount: number | null;
  sampleBranches: string[];
  supportsOnlineCoverage: boolean;
}

export type PharmacyCityAvailability =
  | 'available'
  | 'withoutStock'
  | 'cannotBeDelivered'
  | 'withoutPriceFulfillment'
  | 'unknown';

export interface PharmacyProductItem {
  id: string;
  skuId: string;
  name: string;
  brand: string;
  category: string;
  currencyCode: 'VES' | 'USD';
  currencySymbol: 'Bs.' | 'USD $';
  fullPrice: number;
  offerPrice: number | null;
  catalogAvailable: boolean;
  catalogQuantity: number;
  cityCode: string | null;
  cityName: string | null;
  cityAvailability: PharmacyCityAvailability;
  cityPickupAvailable: boolean;
  cityDeliveryAvailable: boolean;
  cityPickupStores: string[];
  cityPickupStoresCount: number;
  requirePrescription: boolean;
  isPsychotropic: boolean;
  productUrl: string;
}

export interface PharmacySearchResponse {
  chain: PharmacyChainCode;
  chainName: string;
  source: string;
  persisted: false;
  currencyCode: 'VES' | 'USD';
  currencySymbol: 'Bs.' | 'USD $';
  queriedTerm: string;
  cityCode: string | null;
  cityName: string | null;
  citySupportsCoverage: boolean | null;
  cityPickupPointsTotal: number | null;
  totalHits: number;
  items: PharmacyProductItem[];
  fetchedAt: string;
}


