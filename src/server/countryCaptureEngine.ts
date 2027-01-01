import { Type } from '@google/genai';
import type {
  AiProviderNotification,
  CountryAdaptation,
  CountryCode,
  CountryNumericExtraction,
  DigitizationLogEntry,
  DosingRegimen,
  LocalCountryPresentation,
  LocalSupplierLaboratory,
  MedicationRecord,
  NumericDosingLimits,
  StructuredConcentration,
} from '../types/pharmacology.ts';
import { generateStructuredJsonWithFailover } from './aiProvider.ts';
import { searchFarmatodoByCountry } from './farmatodoVenezuela.ts';
import { enrichMedicationWithInhrr } from './inhrrVenezuela.ts';
import {
  deterministicParseInternationalPosology,
  extractStructuredConcentrationsFromTexts,
} from './structuredPharmacologyAnalyzer.ts';

async function fetchJsonSafeTextFirst<T>(url: string, timeoutMs = 5500): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'FarmaCore-CountryCapture/1.2',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const raw = await res.text();
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('<') || /^<!doctype/i.test(trimmed)) return null;
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

function normalizeSpanishIngredientCandidate(record: MedicationRecord, explicitTerm?: string): string {
  const base =
    explicitTerm?.trim() ||
    record.translations?.es.normalizedName ||
    record.normalizedName ||
    record.activeIngredient;
  return base
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:mg|g|mcg|ml|ui|iu|%)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeEnglishIngredientCandidate(record: MedicationRecord): string {
  const base = record.translations?.en.normalizedName || record.activeIngredient || record.normalizedName;
  return base
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:mg|g|mcg|ml|ui|iu|%)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function aggregateSupplierLaboratories(
  presentations: LocalCountryPresentation[],
  countryCode: CountryCode
): LocalSupplierLaboratory[] {
  const map = new Map<
    string,
    {
      laboratoryName: string;
      role: LocalSupplierLaboratory['role'];
      count: number;
      products: Set<string>;
      sources: Set<string>;
    }
  >();

  const addLab = (
    rawName: string | null | undefined,
    role: LocalSupplierLaboratory['role'],
    productName: string,
    source: string
  ) => {
    const name = (rawName || '').replace(/\s+/g, ' ').trim();
    if (
      !name ||
      name.length < 2 ||
      /^(no especificado|n\/d|varios|múltiples|consultar)/i.test(name)
    ) {
      return;
    }
    const key = `${name.toLowerCase()}|${role}`;
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.products.size < 4) existing.products.add(productName);
      existing.sources.add(source);
    } else {
      map.set(key, {
        laboratoryName: name,
        role,
        count: 1,
        products: new Set([productName]),
        sources: new Set([source]),
      });
    }
  };

  for (const p of presentations) {
    addLab(p.laboratory, 'Fabricante', p.productName, p.source);
    if (
      p.supplierOrRepresentative &&
      p.supplierOrRepresentative.toLowerCase() !== p.laboratory.toLowerCase()
    ) {
      addLab(p.supplierOrRepresentative, 'Representante / Importador', p.productName, p.source);
    }
  }

  return Array.from(map.values())
    .sort((a, b) => b.count - a.count || a.laboratoryName.localeCompare(b.laboratoryName, 'es'))
    .slice(0, 20)
    .map((entry) => ({
      laboratoryName: entry.laboratoryName,
      role: entry.role,
      countryCode,
      presentationsCount: entry.count,
      sampleProducts: Array.from(entry.products),
      source: Array.from(entry.sources).join(' + '),
    }));
}

function inferFormAndStrengthFromName(productName: string, fallbackIngredient: string): {
  dosageForm: string;
  strength: string;
} {
  const formMatch = productName.match(
    /\b(tabletas?|comprimidos?|c[aá]psulas?|jarabe|suspensi[oó]n|soluci[oó]n|gotas|ampollas?|vial(?:es)?|inyectable|crema|ung[uü]ento|gel|aerosol|inhalador|supositorio|polvo|sobre)\b/i
  );
  const strengthMatch = productName.match(
    /\d+(?:[.,]\d+)?\s*(?:mg|g|mcg|ug|µg|ui|iu|meq|%)(?:\s*\/\s*\d*(?:[.,]\d+)?\s*(?:ml|mL|l|L|dosis|puff))?/i
  );
  return {
    dosageForm: formMatch ? formMatch[0] : 'Forma farmacéutica registrada',
    strength: strengthMatch ? strengthMatch[0] : fallbackIngredient,
  };
}

interface CimaMedItem {
  nregistro?: string;
  nombre?: string;
  labtitular?: string;
  labcomercializador?: string;
  dosis?: string;
  comerc?: boolean;
  receta?: boolean;
  formaFarmaceutica?: { nombre?: string };
  viasAdministracion?: Array<{ nombre?: string }>;
  docs?: Array<{ tipo?: number; url?: string; urlHtml?: string }>;
}

interface CimaResponse {
  totalFilas?: number;
  resultados?: CimaMedItem[];
}

interface CimaSegmentItem {
  seccion?: string;
  titulo?: string;
  contenido?: string;
}

function stripHtmlSimple(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

async function captureSpainAemps(
  record: MedicationRecord,
  explicitTerm?: string
): Promise<{
  presentations: LocalCountryPresentation[];
  laboratories: LocalSupplierLaboratory[];
  extraction: CountryNumericExtraction;
  extraRegimens: DosingRegimen[];
  registryUrl: string;
  notes: string;
}> {
  const nowIso = new Date().toISOString();
  const esName = normalizeSpanishIngredientCandidate(record, explicitTerm);
  const enName = normalizeEnglishIngredientCandidate(record);

  let data = await fetchJsonSafeTextFirst<CimaResponse>(
    `https://cima.aemps.es/cima/rest/medicamentos?nombre=${encodeURIComponent(esName)}`
  );
  if ((!data?.resultados || data.resultados.length === 0) && enName.toLowerCase() !== esName.toLowerCase()) {
    data = await fetchJsonSafeTextFirst<CimaResponse>(
      `https://cima.aemps.es/cima/rest/medicamentos?nombre=${encodeURIComponent(enName)}`
    );
  }

  const results = Array.isArray(data?.resultados) ? data!.resultados : [];
  const presentations: LocalCountryPresentation[] = results.slice(0, 20).map((item) => {
    const prodName = String(item.nombre || esName).trim();
    const strength = String(item.dosis || '').trim() || inferFormAndStrengthFromName(prodName, esName).strength;
    const ftDoc = item.docs?.find((d) => d.tipo === 1)?.url || item.docs?.[0]?.url || null;
    return {
      productName: prodName,
      activeIngredient: esName,
      dosageForm: item.formaFarmaceutica?.nombre || inferFormAndStrengthFromName(prodName, esName).dosageForm,
      strength,
      packaging: item.viasAdministracion?.map((v) => v.nombre).filter(Boolean).join(', ') || 'Uso autorizado AEMPS',
      registrationNumber: item.nregistro ? `N° Reg. ${item.nregistro}` : null,
      laboratory: String(item.labtitular || item.labcomercializador || 'Titular AEMPS').trim(),
      supplierOrRepresentative:
        item.labcomercializador && item.labcomercializador !== item.labtitular
          ? String(item.labcomercializador).trim()
          : null,
      status: item.comerc === false ? 'No comercializado' : 'Autorizado AEMPS',
      source: 'AEMPS CIMA España',
      sourceUrl: ftDoc || (item.nregistro ? `https://cima.aemps.es/cima/publico/detalle.html?nregistro=${item.nregistro}` : null),
    };
  });

  const laboratories = aggregateSupplierLaboratories(presentations, 'ES');
  const concentrations = extractStructuredConcentrationsFromTexts(
    presentations.map((p) => ({
      form: p.dosageForm,
      route: p.packaging || record.routes[0] || 'Oral',
      text: `${p.strength} ${p.productName}`,
    })),
    'AEMPS España'
  );

  // Pull official AEMPS Section 4.2 Posología HTML from top authorized medication
  let numericLimits: Partial<NumericDosingLimits> | undefined = record.structuredPosology?.numericLimits
    ? { ...record.structuredPosology.numericLimits }
    : undefined;
  let posologySummary = record.translations?.es.adultSummary || record.posology.adult.summary;
  let method: CountryNumericExtraction['extractionMethod'] =
    presentations.length > 0 ? 'official_api_parsed' : 'international_baseline';
  const extraRegimens: DosingRegimen[] = [];

  const firstNreg = results.find((r) => r.nregistro)?.nregistro;
  if (firstNreg) {
    const segments = await fetchJsonSafeTextFirst<CimaSegmentItem[]>(
      `https://cima.aemps.es/cima/rest/docSegmentado/contenido/1?nregistro=${encodeURIComponent(firstNreg)}&seccion=4.2`
    );
    const segText = segments?.[0]?.contenido ? stripHtmlSimple(segments[0].contenido) : '';
    if (segText.length >= 40) {
      posologySummary = segText.slice(0, 1400);
      const parsedEs = deterministicParseInternationalPosology({
        rxcui: record.rxcui,
        normalizedName: esName,
        routes: record.routes,
        indicationsRaw: record.indications,
        dosageRaw: segText,
        pediatricRaw: segText,
        contraindicationsRaw: '',
        warningsRaw: '',
        presentations: [],
      });
      numericLimits = parsedEs.structuredPosology.numericLimits;
      method = 'official_api_pdf';
      for (const reg of parsedEs.structuredPosology.regimens.slice(0, 4)) {
        extraRegimens.push({
          ...reg,
          id: `aemps-es-${record.rxcui}-${extraRegimens.length + 1}`,
          sourceOrigin: 'AEMPS España CIMA',
        });
      }
    }
  }

  const registryUrl = `https://cima.aemps.es/cima/publico/lista.html?nombre=${encodeURIComponent(esName)}`;
  const extraction: CountryNumericExtraction = {
    countryCode: 'ES',
    authority: 'AEMPS / Ministerio de Sanidad (SNS)',
    sourceLabel:
      presentations.length > 0
        ? `AEMPS CIMA (${data?.totalFilas ?? presentations.length} registros)`
        : 'Línea base internacional OMS/FDA',
    summaryText: posologySummary,
    numericLimits,
    concentrations,
    regimensCount: extraRegimens.length,
    extractionMethod: method,
    concordanceNote:
      presentations.length > 0
        ? `Capturadas ${presentations.length} presentaciones y ${laboratories.length} laboratorios titulares desde la API oficial AEMPS CIMA (${data?.totalFilas ?? presentations.length} registros totales).`
        : 'Sin coincidencias directas en AEMPS CIMA para el término buscado; se conserva referencia internacional.',
    capturedAt: nowIso,
  };

  return {
    presentations,
    laboratories,
    extraction,
    extraRegimens,
    registryUrl,
    notes: `Captura en vivo AEMPS CIMA: ${data?.totalFilas ?? presentations.length} registro(s) en España, ${laboratories.length} laboratorio(s) titular(es).`,
  };
}

interface InvimaRow {
  expediente?: string;
  producto?: string;
  titular?: string;
  registrosanitario?: string;
  estadoregistro?: string;
  descripcioncomercial?: string;
  principioactivo?: string;
  cantidad?: string;
  unidadmedida?: string;
  unidadreferencia?: string;
  formafarmaceutica?: string;
  viaadministracion?: string;
  nombrerol?: string;
  tiporol?: string;
}

async function captureColombiaInvima(
  record: MedicationRecord,
  explicitTerm?: string
): Promise<{
  presentations: LocalCountryPresentation[];
  laboratories: LocalSupplierLaboratory[];
  extraction: CountryNumericExtraction;
  registryUrl: string;
  notes: string;
}> {
  const nowIso = new Date().toISOString();
  const esName = normalizeSpanishIngredientCandidate(record, explicitTerm);
  const cleanQ = esName.replace(/['"]/g, '').trim();

  const [invimaRows, ftCo] = await Promise.all([
    fetchJsonSafeTextFirst<InvimaRow[]>(
      `https://www.datos.gov.co/resource/i7cb-raxc.json?$limit=25&$q=${encodeURIComponent(cleanQ)}`
    ),
    searchFarmatodoByCountry({ query: esName, countryCode: 'CO', limit: 10 }).catch(() => null),
  ]);

  const rows = Array.isArray(invimaRows) ? invimaRows : [];
  const presentations: LocalCountryPresentation[] = [];
  const seenInvima = new Set<string>();

  for (const r of rows) {
    const prod = String(r.producto || '').trim();
    const reg = String(r.registrosanitario || '').trim();
    const key = `${prod.toLowerCase()}|${reg}`;
    if (!prod || seenInvima.has(key)) continue;
    seenInvima.add(key);

    const qty = r.cantidad && r.unidadmedida ? `${r.cantidad} ${r.unidadmedida}` : '';
    const refUnit = r.unidadreferencia ? ` / ${r.unidadreferencia}` : '';
    const strength = qty ? `${qty}${refUnit}`.trim() : inferFormAndStrengthFromName(prod, esName).strength;

    presentations.push({
      productName: prod,
      activeIngredient: String(r.principioactivo || esName).trim(),
      dosageForm: String(r.formafarmaceutica || 'Forma farmacéutica INVIMA').trim(),
      strength,
      packaging: r.descripcioncomercial ? String(r.descripcioncomercial).slice(0, 140) : r.viaadministracion || null,
      registrationNumber: reg || null,
      laboratory: String(r.titular || r.nombrerol || 'Titular INVIMA').trim(),
      supplierOrRepresentative:
        r.nombrerol && r.nombrerol !== r.titular ? `${r.nombrerol} (${r.tiporol || 'Proveedor'})` : null,
      status: String(r.estadoregistro || 'Vigente'),
      source: 'INVIMA Datos Abiertos CO',
      sourceUrl: 'https://www.datos.gov.co/resource/i7cb-raxc.json',
    });
    if (presentations.length >= 18) break;
  }

  if (ftCo?.items?.length) {
    for (const item of ftCo.items.slice(0, 8)) {
      const inferred = inferFormAndStrengthFromName(item.name, esName);
      presentations.push({
        productName: item.name,
        activeIngredient: item.activePrinciple || esName,
        dosageForm: inferred.dosageForm,
        strength: inferred.strength,
        packaging: item.availabilityStatus,
        registrationNumber: null,
        laboratory: item.brand || 'Marca comercial CO',
        supplierOrRepresentative: 'Farmatodo Colombia',
        status: item.availabilityStatus,
        source: 'Farmatodo Colombia',
        sourceUrl: item.productUrl,
      });
    }
  }

  const laboratories = aggregateSupplierLaboratories(presentations, 'CO');
  const concentrations = extractStructuredConcentrationsFromTexts(
    presentations.map((p) => ({
      form: p.dosageForm,
      route: record.routes[0] || 'Oral',
      text: `${p.strength} ${p.activeIngredient} ${p.productName}`,
    })),
    'INVIMA Colombia'
  );

  const extraction: CountryNumericExtraction = {
    countryCode: 'CO',
    authority: 'INVIMA / Ministerio de Salud y Protección Social',
    sourceLabel:
      rows.length > 0
        ? `INVIMA Datos Abiertos (${rows.length} registros) + Farmatodo CO`
        : 'Farmatodo CO + Línea base internacional',
    summaryText: record.translations?.es.adultSummary || record.posology.adult.summary,
    numericLimits: record.structuredPosology?.numericLimits,
    concentrations,
    regimensCount: record.structuredPosology?.regimens.length || 0,
    extractionMethod: presentations.length > 0 ? 'official_api_parsed' : 'international_baseline',
    concordanceNote:
      rows.length > 0
        ? `Capturados ${rows.length} registros sanitarios INVIMA (${laboratories.length} laboratorios titulares/importadores) y ${concentrations.length} concentraciones numéricas locales.`
        : 'Sin registros directos en la consulta INVIMA; se conservan referencias comerciales y posología base.',
    capturedAt: nowIso,
  };

  return {
    presentations,
    laboratories,
    extraction,
    registryUrl: 'https://consultaregistro.invima.gov.co/',
    notes: `Captura en vivo INVIMA Colombia: ${presentations.length} presentación(es) local(es), ${laboratories.length} laboratorio(s) proveedor(es).`,
  };
}

interface OpenFdaNdcResponse {
  results?: Array<{
    product_ndc?: string;
    brand_name?: string;
    generic_name?: string;
    labeler_name?: string;
    dosage_form?: string;
    route?: string[];
    active_ingredients?: Array<{ name?: string; strength?: string }>;
    packaging?: Array<{ package_ndc?: string; description?: string }>;
  }>;
}

async function captureUnitedStatesFda(
  record: MedicationRecord,
  explicitTerm?: string
): Promise<{
  presentations: LocalCountryPresentation[];
  laboratories: LocalSupplierLaboratory[];
  extraction: CountryNumericExtraction;
  registryUrl: string;
  notes: string;
}> {
  const nowIso = new Date().toISOString();
  const enName = explicitTerm?.trim() || normalizeEnglishIngredientCandidate(record);
  const ndcData = await fetchJsonSafeTextFirst<OpenFdaNdcResponse>(
    `https://api.fda.gov/drug/ndc.json?search=generic_name:"${encodeURIComponent(enName)}"&limit=20`
  );

  const items = Array.isArray(ndcData?.results) ? ndcData!.results : [];
  const presentations: LocalCountryPresentation[] = items.map((item) => {
    const strengthStr =
      item.active_ingredients?.map((a) => `${a.strength || ''}`.trim()).filter(Boolean).join(' / ') || enName;
    return {
      productName: String(item.brand_name || item.generic_name || enName).trim(),
      activeIngredient: String(item.generic_name || enName).trim(),
      dosageForm: String(item.dosage_form || 'FDA Dosage Form').trim(),
      strength: strengthStr,
      packaging: item.packaging?.[0]?.description || null,
      registrationNumber: item.product_ndc ? `NDC ${item.product_ndc}` : null,
      laboratory: String(item.labeler_name || 'FDA Registered Labeler').trim(),
      supplierOrRepresentative: null,
      status: 'FDA Approved / NDC Active',
      source: 'openFDA NDC Directory',
      sourceUrl: record.sources.dailymedPdfUrl || record.sources.openFdaUrl,
    };
  });

  if (presentations.length === 0 && record.presentations.length > 0) {
    for (const p of record.presentations) {
      presentations.push({
        productName: `${record.normalizedName} ${p.form}`,
        activeIngredient: record.activeIngredient,
        dosageForm: p.form,
        strength: p.strength,
        packaging: p.packaging,
        registrationNumber: p.ndc,
        laboratory: p.manufacturer,
        supplierOrRepresentative: null,
        status: 'FDA Label Reference',
        source: 'openFDA / DailyMed SPL',
        sourceUrl: record.sources.dailymedPdfUrl,
      });
    }
  }

  const laboratories = aggregateSupplierLaboratories(presentations, 'US');
  const concentrations = extractStructuredConcentrationsFromTexts(
    presentations.map((p) => ({
      form: p.dosageForm,
      route: record.routes[0] || 'Oral',
      text: p.strength,
    })),
    'RxNorm / openFDA'
  );

  const extraction: CountryNumericExtraction = {
    countryCode: 'US',
    authority: 'FDA / NLM DailyMed & Orange Book',
    sourceLabel: 'openFDA NDC + DailyMed SPL',
    summaryText: record.translations?.en.adultSummary || record.posology.adult.summary,
    numericLimits: record.structuredPosology?.numericLimits,
    concentrations,
    regimensCount: record.structuredPosology?.regimens.length || 0,
    extractionMethod: items.length > 0 ? 'official_api_parsed' : 'international_baseline',
    concordanceNote: `Capturadas ${presentations.length} presentaciones NDC y ${laboratories.length} fabricantes/labelers desde openFDA.`,
    capturedAt: nowIso,
  };

  return {
    presentations,
    laboratories,
    extraction,
    registryUrl: record.sources.dailymedPdfUrl || 'https://dailymed.nlm.nih.gov/dailymed/',
    notes: `Captura en vivo openFDA NDC: ${presentations.length} presentaciones y ${laboratories.length} laboratorios registrados en EE. UU.`,
  };
}

async function captureVenezuelaOnly(
  record: MedicationRecord,
  explicitTerm?: string,
  internationalAiError?: string | null,
  skipAiEnrichment?: boolean
): Promise<{
  record: MedicationRecord;
  digitizationLog?: DigitizationLogEntry;
  aiNotifications: AiProviderNotification[];
}> {
  const inhrrResult = await enrichMedicationWithInhrr(record, explicitTerm, {
    analyzePdf: true,
    internationalAiError,
    skipPdfAi: Boolean(skipAiEnrichment || internationalAiError),
  });

  const esName = normalizeSpanishIngredientCandidate(inhrrResult.record, explicitTerm);
  const presentations: LocalCountryPresentation[] = inhrrResult.snapshot.sismedProducts.map((p) => {
    const inferred = inferFormAndStrengthFromName(p.productName, esName);
    return {
      productName: p.productName,
      activeIngredient: p.activeIngredient || esName,
      dosageForm: inferred.dosageForm,
      strength: inferred.strength,
      packaging: p.validUntil ? `Vigencia hasta ${p.validUntil.slice(0, 10)}` : null,
      registrationNumber: p.ef,
      laboratory: p.manufacturer || p.representative || 'Laboratorio registrado INHRR',
      supplierOrRepresentative: p.representative || null,
      status: p.status,
      source: 'INHRR SISMED VE',
      sourceUrl: p.certificateUrl || 'https://inhrr.gob.ve/sismed/productos-farma',
    };
  });

  if (presentations.length < 4) {
    const ftVe = await searchFarmatodoByCountry({
      query: esName,
      countryCode: 'VE',
      limit: 10,
    }).catch(() => null);
    if (ftVe?.items?.length) {
      for (const item of ftVe.items.slice(0, 10)) {
        const inferred = inferFormAndStrengthFromName(item.name, esName);
        presentations.push({
          productName: item.name,
          activeIngredient: item.activePrinciple || esName,
          dosageForm: inferred.dosageForm,
          strength: inferred.strength,
          packaging: item.availabilityStatus,
          registrationNumber: null,
          laboratory: item.brand || 'Marca comercial VE',
          supplierOrRepresentative: 'Farmatodo Venezuela',
          status: item.availabilityStatus,
          source: 'Farmatodo Venezuela',
          sourceUrl: item.productUrl,
        });
      }
    }
  }

  const laboratories = aggregateSupplierLaboratories(presentations, 'VE');
  const inhrrAnalysis = inhrrResult.snapshot.inhrrStructuredAnalysis;
  const veExtraction: CountryNumericExtraction = {
    countryCode: 'VE',
    authority: 'MPPS / INHRR / SACS',
    sourceLabel: inhrrAnalysis?.pdfAnalyzed
      ? 'Ficha Farmacológica PDF INHRR + SISMED'
      : 'SISMED INHRR + Farmatodo VE',
    summaryText:
      inhrrAnalysis?.summaryText ||
      inhrrResult.record.structuredPosology?.nationalInhrrSummaryText ||
      inhrrResult.record.translations?.es.adultSummary,
    numericLimits:
      inhrrAnalysis?.numericLimits || inhrrResult.record.structuredPosology?.numericLimits,
    concentrations: [
      ...(inhrrAnalysis?.concentrations || []),
      ...extractStructuredConcentrationsFromTexts(
        presentations.slice(0, 12).map((p) => ({
          form: p.dosageForm,
          route: inhrrResult.record.routes[0] || 'Oral',
          text: `${p.strength} ${p.productName}`,
        })),
        'INHRR SISMED'
      ),
    ].slice(0, 18),
    regimensCount: inhrrAnalysis?.regimens.length || 0,
    extractionMethod: inhrrAnalysis?.pdfAnalyzed ? 'official_api_pdf' : 'official_api_parsed',
    concordanceNote:
      inhrrResult.record.concordanceReport?.noticeBanner ||
      `Capturadas ${presentations.length} presentaciones y ${laboratories.length} laboratorios/representantes en Venezuela.`,
    capturedAt: inhrrResult.snapshot.syncedAt,
  };

  const updatedAdaptations = inhrrResult.record.countryAdaptations.map((ca) =>
    ca.countryCode === 'VE'
      ? {
          ...ca,
          localPresentations: presentations,
          supplierLaboratories: laboratories,
          countryNumericExtraction: veExtraction,
          capturedAt: inhrrResult.snapshot.syncedAt,
        }
      : ca
  );

  return {
    record: {
      ...inhrrResult.record,
      countryAdaptations: updatedAdaptations,
    },
    digitizationLog: inhrrResult.digitizationLog,
    aiNotifications: inhrrResult.aiNotifications,
  };
}

async function captureGenericOrAiCountry(
  record: MedicationRecord,
  countryCode: CountryCode,
  explicitTerm?: string,
  skipAiEnrichment?: boolean
): Promise<{
  presentations: LocalCountryPresentation[];
  laboratories: LocalSupplierLaboratory[];
  extraction: CountryNumericExtraction;
  aiNotifications: AiProviderNotification[];
  notes: string;
}> {
  const nowIso = new Date().toISOString();
  const esName = normalizeSpanishIngredientCandidate(record, explicitTerm);
  const existingCa = record.countryAdaptations.find((c) => c.countryCode === countryCode);
  const presentations: LocalCountryPresentation[] = [];
  const aiNotifications: AiProviderNotification[] = [];

  if (countryCode === 'AR') {
    const ftAr = await searchFarmatodoByCountry({
      query: esName,
      countryCode: 'AR',
      limit: 12,
    }).catch(() => null);
    if (ftAr?.items?.length) {
      for (const item of ftAr.items) {
        const inferred = inferFormAndStrengthFromName(item.name, esName);
        presentations.push({
          productName: item.name,
          activeIngredient: item.activePrinciple || esName,
          dosageForm: inferred.dosageForm,
          strength: inferred.strength,
          packaging: item.availabilityStatus,
          registrationNumber: null,
          laboratory: item.brand || 'Marca comercial AR',
          supplierOrRepresentative: 'Farmatodo Argentina',
          status: item.availabilityStatus,
          source: 'Farmatodo Argentina',
          sourceUrl: item.productUrl,
        });
      }
    }
  }

  // Try structured AI regulatory capture for countries without a dedicated open JSON registry (MX, CL, PE, AR, GLOBAL_WHO)
  const countryMeta: Record<CountryCode, { name: string; authority: string; formulary: string }> = {
    GLOBAL_WHO: { name: 'OMS Global', authority: 'OMS WHO EML', formulary: 'WHO Model List of Essential Medicines' },
    VE: { name: 'Venezuela', authority: 'MPPS / INHRR', formulary: 'LNME / FTN' },
    ES: { name: 'España', authority: 'AEMPS', formulary: 'Nomenclátor SNS' },
    MX: { name: 'México', authority: 'COFEPRIS / CSG', formulary: 'Compendio Nacional de Insumos para la Salud (CNIS)' },
    CO: { name: 'Colombia', authority: 'INVIMA', formulary: 'PBS / Listado UNIRS' },
    AR: { name: 'Argentina', authority: 'ANMAT', formulary: 'Vademécum Nacional (VNM) / Remediar' },
    CL: { name: 'Chile', authority: 'ISP / CENABAST', formulary: 'Formulario Nacional de Medicamentos (FNM)' },
    PE: { name: 'Perú', authority: 'DIGEMID / MINSA', formulary: 'Petitorio Nacional Único (PNUME)' },
    US: { name: 'Estados Unidos', authority: 'FDA', formulary: 'FDA Orange Book / DailyMed' },
  };
  const meta = countryMeta[countryCode];

  let numericLimits: Partial<NumericDosingLimits> | undefined = record.structuredPosology?.numericLimits;
  let summaryText = record.translations?.es.adultSummary || record.posology.adult.summary;
  let method: CountryNumericExtraction['extractionMethod'] =
    presentations.length > 0 ? 'official_api_parsed' : 'international_baseline';

  // Only invoke AI enrichment when there are few/no live presentations yet and AI hasn't already failed in this request
  if (presentations.length < 2 && !skipAiEnrichment) {
    const aiRes = await generateStructuredJsonWithFailover<{
      summaryText?: string;
      numericLimits?: Partial<NumericDosingLimits>;
      presentations?: Array<{
        productName: string;
        dosageForm: string;
        strength: string;
        laboratory: string;
        registrationHint?: string | null;
      }>;
    }>({
      operation: `Captura regulatoria ${countryCode} (${esName})`,
      systemInstruction:
        'Eres un farmacéutico clínico regulatorio experto en formularios nacionales iberoamericanos y OMS. No inventes números de registro sanitario falsos; si no conoces un número oficial exacto coloca null.',
      prompt: `Para el fármaco "${esName}" (RxCUI ${record.rxcui}, ATC ${record.atcCode}) en ${meta.name} (${meta.authority} - ${meta.formulary}), extrae:
1. Límites numéricos de posología aplicables en ${meta.name} basados en esta monografía:
Adulto: ${record.posology.adult.summary.slice(0, 900)}
Pediatría: ${record.posology.pediatric.summary.slice(0, 700)}
2. Presentaciones farmacéuticas habituales y laboratorios proveedores conocidos para este principio activo en ${meta.name} (marcas locales ya conocidas: ${(existingCa?.localBrandExamples || record.brandNames).slice(0, 6).join(', ')}).`,
      geminiSchema: {
        type: Type.OBJECT,
        properties: {
          summaryText: { type: Type.STRING },
          numericLimits: {
            type: Type.OBJECT,
            properties: {
              pediatricMinMgKgDay: { type: Type.NUMBER, nullable: true },
              pediatricMaxMgKgDay: { type: Type.NUMBER, nullable: true },
              pediatricDefaultDosesPerDay: { type: Type.NUMBER, nullable: true },
              pediatricMaxDailyMg: { type: Type.NUMBER, nullable: true },
              adultMinSingleDoseMg: { type: Type.NUMBER, nullable: true },
              adultMaxSingleDoseMg: { type: Type.NUMBER, nullable: true },
              adultStandardDailyMg: { type: Type.NUMBER, nullable: true },
              adultMaxDailyMg: { type: Type.NUMBER, nullable: true },
            },
          },
          presentations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                productName: { type: Type.STRING },
                dosageForm: { type: Type.STRING },
                strength: { type: Type.STRING },
                laboratory: { type: Type.STRING },
                registrationHint: { type: Type.STRING, nullable: true },
              },
              required: ['productName', 'dosageForm', 'strength', 'laboratory'],
            },
          },
        },
        required: ['summaryText', 'presentations'],
      },
      jsonShapeHint: `{ "summaryText": "string", "numericLimits": { "pediatricMinMgKgDay": number|null, "pediatricMaxMgKgDay": number|null, "adultMaxDailyMg": number|null }, "presentations": [{ "productName": "string", "dosageForm": "string", "strength": "string", "laboratory": "string", "registrationHint": "string|null" }] }`,
      allowNullOnTotalFailure: true,
    });

    if (aiRes.notifications?.length) aiNotifications.push(...aiRes.notifications);
    if (aiRes.data) {
      if (aiRes.data.summaryText) summaryText = aiRes.data.summaryText;
      if (aiRes.data.numericLimits) numericLimits = aiRes.data.numericLimits;
      if (Array.isArray(aiRes.data.presentations)) {
        for (const p of aiRes.data.presentations.slice(0, 10)) {
          presentations.push({
            productName: p.productName,
            activeIngredient: esName,
            dosageForm: p.dosageForm,
            strength: p.strength,
            packaging: meta.formulary,
            registrationNumber: p.registrationHint || null,
            laboratory: p.laboratory,
            supplierOrRepresentative: null,
            status: existingCa?.formularyStatus || 'Referencia Nacional',
            source: `${meta.authority} (IA Estructurada)`,
            sourceUrl: existingCa?.registryUrl || null,
          });
        }
      }
      method = 'ai_structured';
    }
  }

  // Deterministic baseline fallback so every country always exposes structured local brands/presentations
  if (presentations.length === 0) {
    const localBrands =
      existingCa?.localBrandExamples?.length
        ? existingCa.localBrandExamples
        : record.brandNames.slice(0, 3);
    const baseForms = record.presentations.slice(0, 4);
    for (let i = 0; i < Math.max(localBrands.length, baseForms.length); i++) {
      const b = localBrands[i % Math.max(1, localBrands.length)] || esName;
      const f = baseForms[i % Math.max(1, baseForms.length)];
      presentations.push({
        productName: `${b} (${esName})`,
        activeIngredient: esName,
        dosageForm: f?.form || 'Presentación estándar',
        strength: f?.strength || esName,
        packaging: meta.formulary,
        registrationNumber: null,
        laboratory: f?.manufacturer && !/múltiples|pendiente/i.test(f.manufacturer)
          ? f.manufacturer
          : `Proveedores autorizados (${meta.authority})`,
        supplierOrRepresentative: null,
        status: existingCa?.formularyStatus || 'Referencia Nacional',
        source: `${meta.authority} (Línea base)`,
        sourceUrl: existingCa?.registryUrl || null,
      });
      if (presentations.length >= 6) break;
    }
    if (method === 'international_baseline') {
      method = 'deterministic_fallback';
    }
  }

  const laboratories = aggregateSupplierLaboratories(presentations, countryCode);
  const concentrations = extractStructuredConcentrationsFromTexts(
    presentations.map((p) => ({
      form: p.dosageForm,
      route: record.routes[0] || 'Oral',
      text: `${p.strength} ${p.productName}`,
    })),
    'Regulatorio País'
  );

  const extraction: CountryNumericExtraction = {
    countryCode,
    authority: meta.authority,
    sourceLabel: `${meta.authority} · ${meta.formulary}`,
    summaryText,
    numericLimits,
    concentrations,
    regimensCount: record.structuredPosology?.regimens.length || 0,
    extractionMethod: method,
    concordanceNote: `Capturadas ${presentations.length} presentación(es) y ${laboratories.length} laboratorio(s) para ${meta.name}.`,
    capturedAt: nowIso,
  };

  return {
    presentations,
    laboratories,
    extraction,
    aiNotifications,
    notes: `${existingCa?.notes || meta.formulary} [Captura ${countryCode}: ${presentations.length} presentación(es), ${laboratories.length} laboratorio(s).]`,
  };
}

export async function captureCountryDataForMedication(
  record: MedicationRecord,
  countryCode: CountryCode,
  options?: { explicitTerm?: string; internationalAiError?: string | null; skipAiEnrichment?: boolean }
): Promise<{
  record: MedicationRecord;
  digitizationLog?: DigitizationLogEntry;
  aiNotifications: AiProviderNotification[];
  countryNotes: string;
}> {
  if (countryCode === 'VE') {
    const veRes = await captureVenezuelaOnly(
      record,
      options?.explicitTerm,
      options?.internationalAiError,
      options?.skipAiEnrichment
    );
    return {
      record: veRes.record,
      digitizationLog: veRes.digitizationLog,
      aiNotifications: veRes.aiNotifications,
      countryNotes:
        veRes.record.countryAdaptations.find((c) => c.countryCode === 'VE')?.notes ||
        'Captura Venezuela INHRR completada.',
    };
  }

  const nowIso = new Date().toISOString();
  let presentations: LocalCountryPresentation[] = [];
  let laboratories: LocalSupplierLaboratory[] = [];
  let extraction: CountryNumericExtraction;
  let extraRegimens: DosingRegimen[] = [];
  let registryUrl: string | undefined;
  let notes = '';
  let aiNotifications: AiProviderNotification[] = [];

  if (countryCode === 'ES') {
    const res = await captureSpainAemps(record, options?.explicitTerm);
    presentations = res.presentations;
    laboratories = res.laboratories;
    extraction = res.extraction;
    extraRegimens = res.extraRegimens;
    registryUrl = res.registryUrl;
    notes = res.notes;
  } else if (countryCode === 'CO') {
    const res = await captureColombiaInvima(record, options?.explicitTerm);
    presentations = res.presentations;
    laboratories = res.laboratories;
    extraction = res.extraction;
    registryUrl = res.registryUrl;
    notes = res.notes;
  } else if (countryCode === 'US') {
    const res = await captureUnitedStatesFda(record, options?.explicitTerm);
    presentations = res.presentations;
    laboratories = res.laboratories;
    extraction = res.extraction;
    registryUrl = res.registryUrl;
    notes = res.notes;
  } else {
    const res = await captureGenericOrAiCountry(
      record,
      countryCode,
      options?.explicitTerm,
      Boolean(options?.skipAiEnrichment || options?.internationalAiError)
    );
    presentations = res.presentations;
    laboratories = res.laboratories;
    extraction = res.extraction;
    aiNotifications = res.aiNotifications;
    notes = res.notes;
  }

  const existing = record.countryAdaptations.find((c) => c.countryCode === countryCode);
  const others = record.countryAdaptations.filter((c) => c.countryCode !== countryCode);

  const countryNames: Record<CountryCode, string> = {
    GLOBAL_WHO: 'OMS (Global)',
    VE: 'Venezuela',
    ES: 'España',
    MX: 'México',
    CO: 'Colombia',
    AR: 'Argentina',
    CL: 'Chile',
    PE: 'Perú',
    US: 'Estados Unidos',
  };

  const brandNamesFromLocal = Array.from(
    new Set([
      ...presentations.map((p) => p.productName.split(/\s+\d/)[0].trim()).filter(Boolean),
      ...(existing?.localBrandExamples || []),
    ])
  ).slice(0, 8);

  const updatedAdaptation: CountryAdaptation = {
    countryCode,
    countryName: existing?.countryName || countryNames[countryCode],
    authority: existing?.authority || extraction.authority,
    formularyStatus: existing?.formularyStatus || 'Aprobado Estándar',
    localBrandExamples:
      brandNamesFromLocal.length > 0 ? brandNamesFromLocal : [record.normalizedName],
    notes: notes || existing?.notes || extraction.concordanceNote,
    registryUrl: registryUrl || existing?.registryUrl,
    inhrrSnapshot: existing?.inhrrSnapshot,
    localPresentations: presentations,
    supplierLaboratories: laboratories,
    countryNumericExtraction: extraction,
    capturedAt: nowIso,
  };

  // Merge country concentrations & extra regimens into structuredPosology cleanly
  let updatedStructuredPosology = record.structuredPosology;
  if (updatedStructuredPosology) {
    const mergedConcs: StructuredConcentration[] = [...updatedStructuredPosology.concentrations];
    const seenConc = new Set(
      mergedConcs.map(
        (c) => `${c.value}|${c.unit.toLowerCase()}|${c.perVolumeValue ?? ''}|${c.sourceOrigin}`
      )
    );
    for (const c of extraction.concentrations) {
      const k = `${c.value}|${c.unit.toLowerCase()}|${c.perVolumeValue ?? ''}|${c.sourceOrigin}`;
      if (!seenConc.has(k)) {
        seenConc.add(k);
        mergedConcs.push(c);
      }
    }

    const filteredRegimens = updatedStructuredPosology.regimens.filter(
      (r) => !(countryCode === 'ES' && r.sourceOrigin === 'AEMPS España CIMA')
    );

    updatedStructuredPosology = {
      ...updatedStructuredPosology,
      regimens: [...filteredRegimens, ...extraRegimens],
      concentrations: mergedConcs.slice(0, 28),
    };
  }

  return {
    record: {
      ...record,
      countryAdaptations: [updatedAdaptation, ...others],
      structuredPosology: updatedStructuredPosology,
      updatedAt: nowIso,
    },
    aiNotifications,
    countryNotes: extraction.concordanceNote,
  };
}
