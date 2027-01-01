import type {
  AiProviderNotification,
  CountryAdaptation,
  CountryCode,
  DigitizationLogEntry,
  MedicationInteraction,
  MedicationPresentation,
  MedicationRecord,
  SyncAuditEntry,
} from '../types/pharmacology.ts';
import { captureCountryDataForMedication } from './countryCaptureEngine.ts';
import { analyzeInternationalSourcesWithAi } from './structuredPharmacologyAnalyzer.ts';
import { buildBilingualTranslationsWithNotifications } from './translator.ts';

// Sliding-window rate limiter for MedlinePlus Connect (max 90 req / 60s to stay safely under 100 req/min)
const medlinePlusTimestamps: number[] = [];

async function checkMedlinePlusRateLimit(): Promise<boolean> {
  const now = Date.now();
  while (medlinePlusTimestamps.length > 0 && now - medlinePlusTimestamps[0] > 60_000) {
    medlinePlusTimestamps.shift();
  }
  if (medlinePlusTimestamps.length >= 90) {
    return false;
  }
  medlinePlusTimestamps.push(now);
  return true;
}

async function fetchJsonSafe<T>(url: string, timeoutMs = 5500): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'FarmaCore-Clinical-Service/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function cleanLabelText(arr: string[] | undefined, fallback: string, maxLen = 1800): string {
  if (!arr || arr.length === 0) return fallback;
  const joined = arr.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, maxLen - 3)}...`;
}

// Lookup WHO EML known ATC prefixes/ingredients for country & essential medicine classification
const WHO_EML_ATC_CORE_PREFIXES = new Set([
  'J01CA04', 'J01CR02', 'J01DD04', 'J01FA10', 'N02BE01', 'M01AE01',
  'A10BA02', 'A02BC01', 'R03AC02', 'C09AA02', 'R06AX13', 'H02AB07',
  'C03CA01', 'C07AB03', 'C08CA01', 'J01MA02', 'J01XD01', 'P01BA01',
  'N03AG01', 'N03AF01', 'N05AA01', 'B01AC06', 'H03AA01', 'B03AA07',
]);

function inferWhoEmlFromAtc(atcCode: string): {
  status: 'Core' | 'Complementary' | 'Not Listed';
  section: string;
} {
  if (!atcCode) {
    return { status: 'Not Listed', section: 'Pendiente de revisión en Lista Modelo OMS' };
  }
  if (WHO_EML_ATC_CORE_PREFIXES.has(atcCode)) {
    return { status: 'Core', section: `Lista Modelo OMS (ATC ${atcCode})` };
  }
  if (atcCode.startsWith('L01') || atcCode.startsWith('L04')) {
    return { status: 'Complementary', section: `Grupo especializado / oncología-inmunología (ATC ${atcCode})` };
  }
  if (atcCode.startsWith('J01') || atcCode.startsWith('C09') || atcCode.startsWith('A10')) {
    return { status: 'Core', section: `Grupo terapéutico prioritario OMS (ATC ${atcCode})` };
  }
  return { status: 'Not Listed', section: `Clasificación ATC ${atcCode}` };
}

function buildDefaultCountryAdaptations(name: string, atcCode: string): CountryAdaptation[] {
  const isCore = WHO_EML_ATC_CORE_PREFIXES.has(atcCode);
  const status = isCore ? 'Esencial Nacional' : 'Aprobado Estándar';
  return [
    {
      countryCode: 'VE',
      countryName: 'Venezuela',
      authority: 'MPPS / INHRR / SACS',
      formularyStatus: isCore ? 'LNME / SPNS Obligatorio' : 'Aprobado Estándar',
      localBrandExamples: [name],
      notes: 'Sincronizado automáticamente; verificar Registro Sanitario E.F. vigente en el portal INHRR y LNME.',
      registryUrl: 'https://inhrr.gob.ve/',
    },
    {
      countryCode: 'ES',
      countryName: 'España',
      authority: 'AEMPS / SNS',
      formularyStatus: status,
      localBrandExamples: [name],
      notes: 'Sincronizado automáticamente con nomenclátor internacional; verificar visado AEMPS.',
    },
    {
      countryCode: 'MX',
      countryName: 'México',
      authority: 'COFEPRIS / CNIS',
      formularyStatus: status,
      localBrandExamples: [name],
      notes: 'Validar clave CNIS institucional vigente.',
    },
    {
      countryCode: 'CO',
      countryName: 'Colombia',
      authority: 'INVIMA / PBS',
      formularyStatus: isCore ? 'Financiado / PBS' : 'Aprobado Estándar',
      localBrandExamples: [name],
      notes: 'Corroborar cobertura UPC en plataforma MIPRES/PBS.',
    },
    {
      countryCode: 'US',
      countryName: 'Estados Unidos',
      authority: 'FDA',
      formularyStatus: 'Aprobado Estándar',
      localBrandExamples: [name],
      notes: 'Monografía sincronizada directamente desde openFDA y DailyMed SPL.',
    },
  ];
}

interface RxNavApproximateRes {
  approximateGroup?: {
    candidate?: Array<{ rxcui?: string; score?: string; name?: string }>;
  };
}

interface RxNavPropertiesRes {
  properties?: {
    rxcui?: string;
    name?: string;
    synonym?: string;
    tty?: string;
  };
}

interface RxNavRelatedRes {
  relatedGroup?: {
    conceptGroup?: Array<{
      tty?: string;
      conceptProperties?: Array<{ rxcui?: string; name?: string; synonym?: string }>;
    }>;
  };
}

interface RxClassByRxcuiRes {
  rxclassDrugInfoList?: {
    rxclassDrugInfo?: Array<{
      rxclassMinConceptItem?: { classId?: string; className?: string; classType?: string };
    }>;
  };
}

interface OpenFdaLabelRes {
  results?: Array<{
    set_id?: string;
    effective_time?: string;
    indications_and_usage?: string[];
    dosage_and_administration?: string[];
    pediatric_use?: string[];
    contraindications?: string[];
    warnings?: string[];
    warnings_and_cautions?: string[];
    drug_interactions?: string[];
    openfda?: {
      brand_name?: string[];
      generic_name?: string[];
      manufacturer_name?: string[];
      product_ndc?: string[];
      route?: string[];
      dosage_form?: string[];
      pharm_class_epc?: string[];
      rxcui?: string[];
    };
  }>;
}

interface DailyMedSplRes {
  data?: Array<{
    setid?: string;
    title?: string;
    published_date?: string;
    spl_version?: number;
  }>;
}

interface MedlinePlusRes {
  feed?: {
    entry?: Array<{
      title?: { _value?: string };
      link?: Array<{ href?: string }>;
      summary?: { _value?: string };
    }>;
  };
}

export async function ingestMedicationFromPublicApis(
  queryOrRxcui: string,
  options?: { syncOrigin?: 'Federated Live' | 'Auto-Expansion Daily'; countryCode?: CountryCode }
): Promise<{
  record: MedicationRecord | null;
  sourcesQueried: string[];
  notes: string;
  digitizationLog?: DigitizationLogEntry;
  aiNotifications?: AiProviderNotification[];
}> {
  const requestStartedMs = Date.now();
  const cleanTerm = queryOrRxcui.trim();
  const sourcesQueried: string[] = [];
  let rxcui = /^\d+$/.test(cleanTerm) ? cleanTerm : '';
  let normalizedName = cleanTerm;

  // 1. RxNav / RxNorm lookup
  sourcesQueried.push('RxNav/RxNorm');
  if (!rxcui) {
    const approx = await fetchJsonSafe<RxNavApproximateRes>(
      `https://rxnav.nlm.nih.gov/REST/approximateTerm.json?term=${encodeURIComponent(cleanTerm)}&maxEntries=3`
    );
    const candidate = approx?.approximateGroup?.candidate?.find((c) => c.rxcui);
    if (candidate?.rxcui) {
      rxcui = candidate.rxcui;
      if (candidate.name) normalizedName = candidate.name;
    }
  }

  if (!rxcui) {
    const exact = await fetchJsonSafe<{ idGroup?: { rxnormId?: string[] } }>(
      `https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${encodeURIComponent(cleanTerm)}&search=2`
    );
    if (exact?.idGroup?.rxnormId?.[0]) {
      rxcui = exact.idGroup.rxnormId[0];
    }
  }

  if (!rxcui) {
    return {
      record: null,
      sourcesQueried,
      notes: `No se encontró un identificador RxCUI válido en RxNorm para "${cleanTerm}".`,
    };
  }

  // Parallel calls to RxNav properties, RxNav related, RxClass ATC, openFDA, DailyMed
  const [propsData, relatedData, atcData, openFdaData, dailyMedData] = await Promise.all([
    fetchJsonSafe<RxNavPropertiesRes>(`https://rxnav.nlm.nih.gov/REST/rxcui/${rxcui}/properties.json`),
    fetchJsonSafe<RxNavRelatedRes>(
      `https://rxnav.nlm.nih.gov/REST/rxcui/${rxcui}/related.json?tty=BN+SCD+SBD+IN`
    ),
    fetchJsonSafe<RxClassByRxcuiRes>(
      `https://rxnav.nlm.nih.gov/REST/rxclass/class/byRxcui.json?rxcui=${rxcui}&relaSource=ATC`
    ),
    fetchJsonSafe<OpenFdaLabelRes>(
      `https://api.fda.gov/drug/label.json?search=openfda.rxcui:"${rxcui}"&limit=1`
    ),
    fetchJsonSafe<DailyMedSplRes>(
      `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?rxcui=${rxcui}&pagesize=1`
    ),
  ]);

  sourcesQueried.push('RxClass ATC', 'openFDA', 'DailyMed');

  if (propsData?.properties?.name) {
    normalizedName = propsData.properties.name;
  }

  // Fallback openFDA query by generic name if rxcui search returned empty
  let fdaLabel = openFdaData?.results?.[0];
  if (!fdaLabel) {
    const fallbackFda = await fetchJsonSafe<OpenFdaLabelRes>(
      `https://api.fda.gov/drug/label.json?search=openfda.generic_name:"${encodeURIComponent(normalizedName)}"&limit=1`
    );
    fdaLabel = fallbackFda?.results?.[0];
  }

  // Extract ATC & Drug Type
  const atcEntry = atcData?.rxclassDrugInfoList?.rxclassDrugInfo?.[0]?.rxclassMinConceptItem;
  const atcCode = atcEntry?.classId || '';
  const atcDescription = atcEntry?.className || fdaLabel?.openfda?.pharm_class_epc?.[0] || 'Clasificación terapéutica general';
  const drugType = fdaLabel?.openfda?.pharm_class_epc?.[0] || atcDescription;

  // Extract Brand Names & Presentations from RxNav + openFDA
  const brandSet = new Set<string>();
  const presList: MedicationPresentation[] = [];

  relatedData?.relatedGroup?.conceptGroup?.forEach((cg) => {
    if (cg.tty === 'BN') {
      cg.conceptProperties?.slice(0, 8).forEach((cp) => {
        if (cp.name) brandSet.add(cp.name);
      });
    }
    if (cg.tty === 'SCD' || cg.tty === 'SBD') {
      cg.conceptProperties?.slice(0, 5).forEach((cp) => {
        if (cp.name) {
          presList.push({
            form: 'Presentación normalizada RxNorm',
            strength: cp.name,
            ndc: fdaLabel?.openfda?.product_ndc?.[0] || 'Consultar DailyMed',
            manufacturer: fdaLabel?.openfda?.manufacturer_name?.[0] || 'Múltiples fabricantes',
            packaging: 'Ver ficha SPL DailyMed',
          });
        }
      });
    }
  });

  fdaLabel?.openfda?.brand_name?.slice(0, 6).forEach((b) => brandSet.add(b));
  if (presList.length === 0 && fdaLabel?.openfda?.product_ndc?.length) {
    fdaLabel.openfda.product_ndc.slice(0, 4).forEach((ndc) => {
      presList.push({
        form: fdaLabel?.openfda?.dosage_form?.[0] || 'Forma farmacéutica FDA',
        strength: fdaLabel?.openfda?.generic_name?.[0] || normalizedName,
        ndc,
        manufacturer: fdaLabel?.openfda?.manufacturer_name?.[0] || 'Fabricante registrado FDA',
        packaging: 'Registro NDC openFDA',
      });
    });
  }
  if (presList.length === 0) {
    presList.push({
      form: 'Consultar monografía SPL',
      strength: normalizedName,
      ndc: 'Pendiente NDC específico',
      manufacturer: 'Fabricantes autorizados',
      packaging: 'Ver DailyMed',
    });
  }

  // Routes
  const routes = fdaLabel?.openfda?.route?.length
    ? fdaLabel.openfda.route.map((r) => r.charAt(0).toUpperCase() + r.slice(1).toLowerCase())
    : ['Oral / Sistémica (verificar etiqueta SPL)'];

  // Indications, Posology, Contraindications, Warnings, Interactions
  const indications = cleanLabelText(
    fdaLabel?.indications_and_usage,
    `Indicaciones clínicas aprobadas para ${normalizedName}. Consultar sección 1 de la etiqueta oficial DailyMed.`,
    2600
  );

  const adultDoseRaw = cleanLabelText(
    fdaLabel?.dosage_and_administration,
    'Consultar sección de Dosificación y Administración en etiqueta SPL DailyMed.',
    3400
  );

  const pediatricRaw = cleanLabelText(
    fdaLabel?.pediatric_use,
    'Revisar uso pediátrico específico y ajuste por peso (mg/kg/día) en ficha técnica oficial.',
    2200
  );

  const contraindicationsRaw = cleanLabelText(
    fdaLabel?.contraindications,
    'Hipersensibilidad conocida al principio activo o a cualquiera de los excipientes.'
  );

  const warningsRaw = cleanLabelText(
    fdaLabel?.warnings_and_cautions || fdaLabel?.warnings,
    'Monitorizar respuesta clínica y reacciones adversas conforme a etiqueta vigente.',
    2200
  );

  const interactionsRaw = cleanLabelText(
    fdaLabel?.drug_interactions,
    'Evaluar posibles interacciones farmacocinéticas y farmacodinámicas antes de prescribir.'
  );

  const interactions: MedicationInteraction[] = [
    {
      interactingAgent: 'Interacciones documentadas en etiqueta FDA/SPL',
      severity: 'Moderada',
      mechanism: 'Extraído de sección Drug Interactions (openFDA/DailyMed).',
      clinicalManagement: interactionsRaw,
    },
  ];

  // DailyMed SETID
  const setId = dailyMedData?.data?.[0]?.setid || fdaLabel?.set_id || null;
  const dailymedZipUrl = setId
    ? `https://dailymed.nlm.nih.gov/dailymed/downloadzipfile.cfm?setId=${setId}`
    : `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?rxcui=${rxcui}`;
  const dailymedPdfUrl = setId
    ? `https://dailymed.nlm.nih.gov/dailymed/getFile.cfm?setId=${setId}&type=pdf`
    : `https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=${rxcui}`;

  // MedlinePlus Connect (respecting 100 req/min rate limit)
  let medlineEsTitle = `${normalizedName} — MedlinePlus en español`;
  let medlineEsSummary = 'Información orientada al paciente sincronizada desde MedlinePlus Connect.';
  let medlineEsUrl = `https://connect.medlineplus.gov/service?mainSearchCriteria.v.cs=2.16.840.1.113883.6.88&mainSearchCriteria.v.c=${rxcui}&informationRecipient.languageCode.c=es`;

  let medlineEnTitle = `${normalizedName} — MedlinePlus Drug Information`;
  let medlineEnSummary = 'Patient education handout linked via MedlinePlus Connect.';
  let medlineEnUrl = `https://connect.medlineplus.gov/service?mainSearchCriteria.v.cs=2.16.840.1.113883.6.88&mainSearchCriteria.v.c=${rxcui}&informationRecipient.languageCode.c=en`;

  if (await checkMedlinePlusRateLimit()) {
    sourcesQueried.push('MedlinePlus Connect (ES/EN)');
    const [mlpEs, mlpEn] = await Promise.all([
      fetchJsonSafe<MedlinePlusRes>(
        `https://connect.medlineplus.gov/service?mainSearchCriteria.v.cs=2.16.840.1.113883.6.88&mainSearchCriteria.v.c=${rxcui}&informationRecipient.languageCode.c=es&knowledgeResponseType=application/json`
      ),
      fetchJsonSafe<MedlinePlusRes>(
        `https://connect.medlineplus.gov/service?mainSearchCriteria.v.cs=2.16.840.1.113883.6.88&mainSearchCriteria.v.c=${rxcui}&informationRecipient.languageCode.c=en&knowledgeResponseType=application/json`
      ),
    ]);

    const esEntry = mlpEs?.feed?.entry?.[0];
    if (esEntry) {
      if (esEntry.title?._value) medlineEsTitle = esEntry.title._value;
      if (esEntry.link?.[0]?.href) medlineEsUrl = esEntry.link[0].href;
      if (esEntry.summary?._value) medlineEsSummary = esEntry.summary._value.replace(/<[^>]+>/g, '').slice(0, 400);
    }
    const enEntry = mlpEn?.feed?.entry?.[0];
    if (enEntry) {
      if (enEntry.title?._value) medlineEnTitle = enEntry.title._value;
      if (enEntry.link?.[0]?.href) medlineEnUrl = enEntry.link[0].href;
      if (enEntry.summary?._value) medlineEnSummary = enEntry.summary._value.replace(/<[^>]+>/g, '').slice(0, 400);
    }
  }

  const activeIngredient = fdaLabel?.openfda?.generic_name?.[0] || normalizedName;
  const whoEmlInferred = inferWhoEmlFromAtc(atcCode);
  const nowIso = new Date().toISOString();

  // Structured AI + deterministic numeric dosing extraction from international sources
  const intlAnalysis = await analyzeInternationalSourcesWithAi({
    rxcui,
    normalizedName,
    activeIngredient,
    drugType,
    atcDescription,
    routes,
    indicationsRaw: indications,
    dosageRaw: adultDoseRaw,
    pediatricRaw,
    contraindicationsRaw,
    warningsRaw,
    interactionsRaw,
    presentations: presList,
  });

  const limits = intlAnalysis.structuredPosology.numericLimits;
  const pedAgeBands = intlAnalysis.structuredPosology.regimens
    .filter((r) => r.population === 'pediatric' || r.population === 'neonate')
    .slice(0, 4)
    .map((r) => ({
      band:
        r.ageMinYears != null || r.ageMaxYears != null
          ? `${r.indicationOrDiagnosis} (${r.ageMinYears ?? 0}–${r.ageMaxYears ?? '17'} años)`
          : r.indicationOrDiagnosis,
      dose:
        r.minDoseValue != null && r.maxDoseValue != null
          ? `${r.minDoseValue}–${r.maxDoseValue} ${r.doseUnit}`
          : r.minDoseValue != null
            ? `${r.minDoseValue} ${r.doseUnit}`
            : r.clinicalNotes.slice(0, 80),
      frequency: r.intervalHours ? `Cada ${r.intervalHours} h` : r.dosesPerDay ? `${r.dosesPerDay}x/día` : 'Según indicación',
      maxDaily: r.maxDailyDoseMg ? `${r.maxDailyDoseMg} mg/día` : 'No exceder dosis adulta',
    }));

  const record: MedicationRecord = {
    rxcui,
    normalizedName,
    synonyms: propsData?.properties?.synonym ? [propsData.properties.synonym] : [normalizedName],
    brandNames: Array.from(brandSet).slice(0, 10),
    activeIngredient,
    drugType,
    atcCode: atcCode || 'N/D',
    atcDescription,
    dddValue: 'Consultar ATC/DDD Index OMS',
    whoEml: {
      status: whoEmlInferred.status,
      section: whoEmlInferred.section,
      edition: 'WHO EML 23ª ed. / EMLc 9ª ed.',
      ageGroup: 'Adults & Children',
      notes: 'Clasificación evaluada automáticamente mediante código ATC y Lista Modelo OMS.',
    },
    countryAdaptations: buildDefaultCountryAdaptations(normalizedName, atcCode),
    indications,
    posology: {
      pediatric: {
        summary: pediatricRaw,
        weightBasedMgKgDay:
          limits.pediatricMinMgKgDay != null && limits.pediatricMaxMgKgDay != null
            ? `${limits.pediatricMinMgKgDay}–${limits.pediatricMaxMgKgDay} mg/kg/día`
            : 'Según protocolo clínico y sección Pediatric Use SPL',
        minMgKgDay: limits.pediatricMinMgKgDay ?? undefined,
        maxMgKgDay: limits.pediatricMaxMgKgDay ?? undefined,
        dosesPerDay: limits.pediatricDefaultDosesPerDay ?? undefined,
        maxAbsoluteDailyMg: limits.pediatricMaxDailyMg ?? limits.adultMaxDailyMg ?? undefined,
        ageBands:
          pedAgeBands.length > 0
            ? pedAgeBands
            : [
                {
                  band: 'Población Pediátrica (Etiqueta SPL)',
                  dose: 'Ver resumen clínico adjunto',
                  frequency: 'Según indicación',
                  maxDaily: limits.pediatricMaxDailyMg
                    ? `${limits.pediatricMaxDailyMg} mg/día`
                    : 'No exceder dosis adulta máxima',
                },
              ],
        renalAdjustment: 'Evaluar TFG pediátrica (Schwartz) antes de ajustar.',
      },
      adult: {
        summary: adultDoseRaw,
        standardDose:
          limits.adultMinSingleDoseMg != null && limits.adultMaxSingleDoseMg != null
            ? `${limits.adultMinSingleDoseMg}–${limits.adultMaxSingleDoseMg} mg (${adultDoseRaw.slice(0, 90)})`
            : adultDoseRaw.slice(0, 140),
        maxDaily: limits.adultMaxDailyMg
          ? `${limits.adultMaxDailyMg} mg/día`
          : 'Ver ficha oficial openFDA / DailyMed',
        renalAdjustment: 'Ajustar según aclaramiento de creatinina si eliminación renal > 50%.',
        hepaticAdjustment: 'Monitorizar transaminasas en hepatopatía moderada-grave.',
      },
    },
    structuredPosology: intlAnalysis.structuredPosology,
    warningTable: intlAnalysis.warningTable,
    presentations: presList,
    routes,
    contraindications: contraindicationsRaw.split(/(?:\.\s+|;\s+)/).filter((s) => s.trim().length > 5).slice(0, 8),
    warnings: warningsRaw.split(/(?:\.\s+|;\s+)/).filter((s) => s.trim().length > 5).slice(0, 6),
    interactions,
    patientInfo: {
      es: { title: medlineEsTitle, url: medlineEsUrl, summary: medlineEsSummary },
      en: { title: medlineEnTitle, url: medlineEnUrl, summary: medlineEnSummary },
    },
    sources: {
      rxnavUrl: `https://rxnav.nlm.nih.gov/REST/rxcui/${rxcui}/properties.json`,
      openFdaSetId: fdaLabel?.set_id || null,
      openFdaUrl: `https://api.fda.gov/drug/label.json?search=openfda.rxcui:"${rxcui}"`,
      dailymedSetId: setId,
      dailymedZipUrl,
      dailymedPdfUrl,
      medlinePlusEsUrl: medlineEsUrl,
      medlinePlusEnUrl: medlineEnUrl,
      inhrrUrl: 'https://inhrr.gob.ve/',
      lastSyncedAt: nowIso,
      syncOrigin: options?.syncOrigin || 'Federated Live',
    },
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const collectedNotifications: AiProviderNotification[] = [
    ...(intlAnalysis.aiNotifications || []),
  ];

  if (intlAnalysis.translations) {
    record.translations = intlAnalysis.translations;
  } else if (!intlAnalysis.aiError) {
    const tr = await buildBilingualTranslationsWithNotifications(record);
    record.translations = { es: tr.es, en: tr.en };
    if (tr.aiNotifications.length > 0) {
      collectedNotifications.push(...tr.aiNotifications);
    }
  }

  const targetCountry: CountryCode = options?.countryCode || 'GLOBAL_WHO';
  const countryCapture = await captureCountryDataForMedication(record, targetCountry, {
    internationalAiError: intlAnalysis.aiError,
    skipAiEnrichment: Boolean(intlAnalysis.aiError) || Date.now() - requestStartedMs > 18_000,
  });
  if (countryCapture.aiNotifications.length > 0) {
    collectedNotifications.push(...countryCapture.aiNotifications);
  }
  const enrichedRecord = countryCapture.record;
  if (targetCountry === 'VE') {
    const veSnap = enrichedRecord.countryAdaptations.find((c) => c.countryCode === 'VE')?.inhrrSnapshot;
    if (veSnap && (veSnap.fichas.length > 0 || veSnap.sismedTotalCount > 0)) {
      sourcesQueried.push('INHRR Venezuela (Fichas PDF + SISMED)');
    }
  } else if (targetCountry !== 'GLOBAL_WHO') {
    sourcesQueried.push(`Captura Regulatoria ${targetCountry}`);
  }

  return {
    record: enrichedRecord,
    sourcesQueried,
    notes: `Captura en vivo completada (${targetCountry}) para ${normalizedName} (RxCUI ${rxcui}) desde ${sourcesQueried.join(', ')}. ${countryCapture.countryNotes}`,
    digitizationLog: countryCapture.digitizationLog,
    aiNotifications: collectedNotifications,
  };
}

export async function refreshExistingMedicationFromLiveSources(
  existing: MedicationRecord,
  options?: { countryCode?: CountryCode }
): Promise<{
  updated: MedicationRecord;
  audit: SyncAuditEntry;
  digitizationLog?: DigitizationLogEntry;
  aiNotifications: AiProviderNotification[];
}> {
  const startMs = Date.now();
  const startIso = new Date().toISOString();
  const [rxProps, dailyMed, openFda] = await Promise.all([
    fetchJsonSafe<RxNavPropertiesRes>(
      `https://rxnav.nlm.nih.gov/REST/rxcui/${existing.rxcui}/properties.json`
    ),
    fetchJsonSafe<DailyMedSplRes>(
      `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?rxcui=${existing.rxcui}&pagesize=1`
    ),
    fetchJsonSafe<OpenFdaLabelRes>(
      `https://api.fda.gov/drug/label.json?search=openfda.rxcui:"${existing.rxcui}"&limit=1`
    ),
  ]);

  const fdaLabel = openFda?.results?.[0];
  let refreshedBase: MedicationRecord = existing;
  let internationalAiError: string | null = null;

  const collectedNotifications: AiProviderNotification[] = [];

  // Refresh structured international numeric data during periodic updates (skip overwriting curated seeds unless needed)
  if (fdaLabel && existing.sources.syncOrigin !== 'Curated WHO EML + Live Verified') {
    const indications = cleanLabelText(fdaLabel.indications_and_usage, existing.indications, 2600);
    const adultDoseRaw = cleanLabelText(
      fdaLabel.dosage_and_administration,
      existing.posology.adult.summary,
      3400
    );
    const pediatricRaw = cleanLabelText(
      fdaLabel.pediatric_use,
      existing.posology.pediatric.summary,
      2200
    );
    const contraindicationsRaw = cleanLabelText(
      fdaLabel.contraindications,
      existing.contraindications.join('. ')
    );
    const warningsRaw = cleanLabelText(
      fdaLabel.warnings_and_cautions || fdaLabel.warnings,
      existing.warnings.join('. '),
      2200
    );
    const interactionsRaw = cleanLabelText(
      fdaLabel.drug_interactions,
      existing.interactions.map((i) => i.clinicalManagement).join('. ')
    );

    const intlAnalysis = await analyzeInternationalSourcesWithAi({
      rxcui: existing.rxcui,
      normalizedName: existing.normalizedName,
      activeIngredient: existing.activeIngredient,
      drugType: existing.drugType,
      atcDescription: existing.atcDescription,
      routes: existing.routes,
      indicationsRaw: indications,
      dosageRaw: adultDoseRaw,
      pediatricRaw,
      contraindicationsRaw,
      warningsRaw,
      interactionsRaw,
      presentations: existing.presentations,
    });
    internationalAiError = intlAnalysis.aiError || null;
    if (intlAnalysis.aiNotifications?.length) {
      collectedNotifications.push(...intlAnalysis.aiNotifications);
    }
    const lim = intlAnalysis.structuredPosology.numericLimits;

    refreshedBase = {
      ...existing,
      indications,
      posology: {
        pediatric: {
          ...existing.posology.pediatric,
          summary: pediatricRaw,
          minMgKgDay: lim.pediatricMinMgKgDay ?? existing.posology.pediatric.minMgKgDay,
          maxMgKgDay: lim.pediatricMaxMgKgDay ?? existing.posology.pediatric.maxMgKgDay,
          dosesPerDay: lim.pediatricDefaultDosesPerDay ?? existing.posology.pediatric.dosesPerDay,
          maxAbsoluteDailyMg: lim.pediatricMaxDailyMg ?? existing.posology.pediatric.maxAbsoluteDailyMg,
        },
        adult: {
          ...existing.posology.adult,
          summary: adultDoseRaw,
          maxDaily: lim.adultMaxDailyMg
            ? `${lim.adultMaxDailyMg} mg/día`
            : existing.posology.adult.maxDaily,
        },
      },
      structuredPosology: intlAnalysis.structuredPosology,
      warningTable: intlAnalysis.warningTable,
      translations: intlAnalysis.translations || existing.translations,
    };
  }

  const targetCountry: CountryCode = options?.countryCode || 'GLOBAL_WHO';
  const countryCapture = await captureCountryDataForMedication(refreshedBase, targetCountry, {
    internationalAiError,
    skipAiEnrichment: Boolean(internationalAiError) || Date.now() - startMs > 18_000,
  });
  if (countryCapture.aiNotifications.length > 0) {
    collectedNotifications.push(...countryCapture.aiNotifications);
  }

  const setId = dailyMed?.data?.[0]?.setid || fdaLabel?.set_id || existing.sources.dailymedSetId;
  const updated: MedicationRecord = {
    ...countryCapture.record,
    sources: {
      ...countryCapture.record.sources,
      dailymedSetId: setId,
      dailymedZipUrl: setId
        ? `https://dailymed.nlm.nih.gov/dailymed/downloadzipfile.cfm?setId=${setId}`
        : existing.sources.dailymedZipUrl,
      dailymedPdfUrl: setId
        ? `https://dailymed.nlm.nih.gov/dailymed/getFile.cfm?setId=${setId}&type=pdf`
        : existing.sources.dailymedPdfUrl,
      openFdaSetId: fdaLabel?.set_id || existing.sources.openFdaSetId,
      inhrrUrl:
        countryCapture.record.sources.inhrrUrl ||
        existing.sources.inhrrUrl ||
        'https://inhrr.gob.ve/sismed/productos-farma',
      lastSyncedAt: startIso,
    },
    createdAt: existing.createdAt || startIso,
    updatedAt: startIso,
  };

  const veSnap = updated.countryAdaptations.find((c) => c.countryCode === 'VE')?.inhrrSnapshot;
  const veCount = veSnap ? veSnap.fichas.length + veSnap.sismedTotalCount : 0;
  const countryPresCount =
    updated.countryAdaptations.find((c) => c.countryCode === targetCountry)?.localPresentations
      ?.length || 0;
  const liveHit = Boolean(
    rxProps?.properties ||
      dailyMed?.data?.length ||
      openFda?.results?.length ||
      veCount > 0 ||
      countryPresCount > 0
  );
  const concordanceStatus = updated.concordanceReport?.status || 'parcial_sin_datos';
  const audit: SyncAuditEntry = {
    id: `audit-${Date.now()}-${existing.rxcui}`,
    source:
      targetCountry === 'VE'
        ? 'RxNav + openFDA + DailyMed + INHRR VE (PDF + SISMED)'
        : `RxNav + openFDA + DailyMed + Captura ${targetCountry}`,
    queryTerm: `${existing.normalizedName} (${existing.rxcui}) [${targetCountry}]`,
    recordsAdded: 0,
    recordsUpdated: liveHit ? 1 : 0,
    status: liveHit ? (concordanceStatus === 'con_discrepancias' ? 'partial' : 'completed') : 'partial',
    notes: liveHit
      ? `Actualización estructurada (${targetCountry}) completada. DailyMed SETID: ${setId || 'sin cambios'} · Presentaciones locales (${targetCountry}): ${countryPresCount} · ${countryCapture.countryNotes}`
      : 'Fuentes externas sin cambios o tiempo de espera agotado; conservando versión clínica validada.',
    executedAt: startIso,
  };

  return {
    updated,
    audit,
    digitizationLog: countryCapture.digitizationLog,
    aiNotifications: collectedNotifications,
  };
}
