import dns from 'node:dns/promises';
import net from 'node:net';
import { Type } from '@google/genai';
import type {
  CountryAdaptation,
  CountryCode,
  MedicationRecord,
  RegulatoryDocumentAuditSummary,
  RegulatoryExtractionItem,
  SyncAuditEntry,
} from '../types/pharmacology.ts';
import { generateStructuredJsonWithFailover } from './aiProvider.ts';
import { ingestMedicationFromPublicApis } from './federatedSources.ts';
import { pharmacologyStore } from './postgresStore.ts';
import { COUNTRY_PROFILES } from './seedCatalog.ts';

const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_TEXT_CHARS = 150_000;

const VALID_COUNTRY_CODES = new Set<CountryCode>([
  'GLOBAL_WHO',
  'VE',
  'ES',
  'MX',
  'CO',
  'AR',
  'CL',
  'PE',
  'US',
]);

const VALID_FORMULARY_STATUSES = new Set<CountryAdaptation['formularyStatus']>([
  'Esencial Nacional',
  'LNME / SPNS Obligatorio',
  'Financiado / PBS',
  'Uso Hospitalario',
  'Aprobado Estándar',
]);

export interface RegulatoryExtractRequest {
  countryCode: CountryCode;
  authority?: string;
  documentTitle?: string;
  sourceType: 'pdf_base64' | 'pdf_buffer' | 'url' | 'text';
  pdfBase64?: string;
  pdfBuffer?: Buffer;
  fileName?: string;
  sourceUrl?: string;
  textContent?: string;
  registryUrl?: string;
  autoIngestMissing?: boolean;
}

function isPrivateOrDisallowedIp(ip: string): boolean {
  if (!net.isIP(ip)) return true;

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  const normalized = ip.toLowerCase();
  if (
    normalized === '::1' ||
    normalized === '::' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe80') ||
    normalized.startsWith('::ffff:127.') ||
    normalized.startsWith('::ffff:10.') ||
    normalized.startsWith('::ffff:169.254.') ||
    normalized.startsWith('::ffff:192.168.')
  ) {
    return true;
  }
  return false;
}

async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('La URL proporcionada no tiene un formato válido.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Solo se permiten URLs con protocolo http o https.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new Error('El destino de la URL no es un dominio público válido.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrDisallowedIp(host)) {
      throw new Error('No se permiten direcciones IP privadas o locales.');
    }
    return parsed;
  }

  const resolved = await dns.lookup(host, { all: true });
  if (!resolved.length || resolved.some((r) => isPrivateOrDisallowedIp(r.address))) {
    throw new Error('El dominio resuelto apunta a una red restringida o inaccesible.');
  }

  return parsed;
}

async function fetchRegulatoryDocumentFromUrl(rawUrl: string): Promise<{
  kind: 'pdf' | 'text';
  pdfBase64?: string;
  text?: string;
  resolvedTitle: string;
}> {
  const safeUrl = await assertSafeExternalUrl(rawUrl);
  const res = await fetch(safeUrl.toString(), {
    headers: {
      Accept: 'application/pdf, text/plain, text/html;q=0.9',
      'User-Agent': 'FarmaCore-Regulatory-Agent/1.0',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    throw new Error(`El servidor regulatorio respondió HTTP ${res.status} al descargar el documento.`);
  }

  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader && Number(contentLengthHeader) > MAX_PDF_BYTES) {
    throw new Error('El documento remoto supera el límite de 15 MB.');
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_PDF_BYTES) {
    throw new Error('El documento descargado supera el límite de 15 MB.');
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const isPdfHeader = buf.subarray(0, 5).toString('ascii') === '%PDF-';

  if (contentType.includes('application/pdf') || isPdfHeader) {
    return {
      kind: 'pdf',
      pdfBase64: buf.toString('base64'),
      resolvedTitle: pathBasenameFromUrl(safeUrl),
    };
  }

  const rawText = buf
    .toString('utf-8')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);

  if (rawText.length < 40) {
    throw new Error('No se encontró texto o PDF legible en la URL indicada.');
  }

  return {
    kind: 'text',
    text: rawText,
    resolvedTitle: pathBasenameFromUrl(safeUrl),
  };
}

function pathBasenameFromUrl(u: URL): string {
  const seg = u.pathname.split('/').filter(Boolean).pop();
  return seg || u.hostname;
}

function normalizeToken(val: string): string {
  return val
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(trihidrato|trihydrate|clorhidrato|hydrochloride|sulfato|sulfate|sodico|sodium|magnesio|magnesium|potasico|potassium)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function findMatchingMedication(
  meds: MedicationRecord[],
  activeIngredient: string,
  englishName: string
): MedicationRecord | null {
  const targets = [normalizeToken(activeIngredient), normalizeToken(englishName)].filter(
    (t) => t.length >= 3
  );
  if (targets.length === 0) return null;

  for (const med of meds) {
    const candidates = [
      med.normalizedName,
      med.activeIngredient,
      med.translations?.es.normalizedName || '',
      med.translations?.en.normalizedName || '',
      ...med.synonyms,
    ]
      .map(normalizeToken)
      .filter((c) => c.length >= 3);

    for (const target of targets) {
      if (candidates.some((c) => c === target || c.includes(target) || target.includes(c))) {
        return med;
      }
    }
  }
  return null;
}

interface AiExtractedDrugRow {
  activeIngredient: string;
  synonymsOrEnglishName: string;
  formularyStatus: string;
  localBrandExamples: string[];
  concentrationsAndForms: string;
  regulatoryNotes: string;
  pageOrSectionRef: string;
}

function normalizeFormularyStatus(
  raw: string,
  countryCode: CountryCode
): CountryAdaptation['formularyStatus'] {
  if (VALID_FORMULARY_STATUSES.has(raw as CountryAdaptation['formularyStatus'])) {
    return raw as CountryAdaptation['formularyStatus'];
  }
  const lower = raw.toLowerCase();
  if (countryCode === 'VE' || lower.includes('lnme') || lower.includes('spns')) {
    return 'LNME / SPNS Obligatorio';
  }
  if (lower.includes('hospital')) return 'Uso Hospitalario';
  if (lower.includes('pbs') || lower.includes('financiado')) return 'Financiado / PBS';
  if (lower.includes('esencial') || lower.includes('essential')) return 'Esencial Nacional';
  return 'Aprobado Estándar';
}

export async function extractRegulatoryAdaptationsWithAi(
  input: RegulatoryExtractRequest
): Promise<RegulatoryDocumentAuditSummary> {
  if (!VALID_COUNTRY_CODES.has(input.countryCode)) {
    throw new Error(`Código de país no válido: ${String(input.countryCode)}`);
  }

  const profile = COUNTRY_PROFILES.find((p) => p.code === input.countryCode);
  const countryName = profile?.name || input.countryCode;
  const authority = (input.authority || profile?.authority || input.countryCode).trim().slice(0, 160);
  const defaultRegistryUrl =
    input.registryUrl?.trim() || (input.countryCode === 'VE' ? 'https://inhrr.gob.ve/' : undefined);

  let documentTitle = (input.documentTitle || input.fileName || '').trim().slice(0, 180);
  let pdfBase64Payload: string | null = null;
  let textPayload: string | null = null;

  if (input.sourceType === 'pdf_buffer') {
    const buf = input.pdfBuffer;
    if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_PDF_BYTES) {
      throw new Error('El archivo PDF debe pesar entre 1 byte y 15 MB.');
    }
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('El archivo subido no tiene cabecera PDF válida (%PDF-).');
    }
    pdfBase64Payload = buf.toString('base64');
    if (!documentTitle) documentTitle = input.fileName || `Documento PDF ${input.countryCode}`;
  } else if (input.sourceType === 'pdf_base64') {
    const rawB64 = String(input.pdfBase64 || '').replace(/^data:application\/pdf;base64,/i, '').trim();
    if (!rawB64) {
      throw new Error('Debes adjuntar un archivo PDF válido.');
    }
    const decoded = Buffer.from(rawB64, 'base64');
    if (decoded.byteLength === 0 || decoded.byteLength > MAX_PDF_BYTES) {
      throw new Error('El archivo PDF debe pesar entre 1 byte y 15 MB.');
    }
    if (decoded.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('El archivo subido no tiene cabecera PDF válida (%PDF-).');
    }
    pdfBase64Payload = rawB64;
    if (!documentTitle) documentTitle = input.fileName || `Documento PDF ${input.countryCode}`;
  } else if (input.sourceType === 'url') {
    if (!input.sourceUrl?.trim()) {
      throw new Error('Proporciona la URL pública del documento regulatorio.');
    }
    const fetched = await fetchRegulatoryDocumentFromUrl(input.sourceUrl);
    if (fetched.kind === 'pdf' && fetched.pdfBase64) {
      pdfBase64Payload = fetched.pdfBase64;
    } else if (fetched.text) {
      textPayload = fetched.text;
    }
    if (!documentTitle) documentTitle = fetched.resolvedTitle;
  } else {
    const txt = String(input.textContent || '').trim();
    if (txt.length < 30) {
      throw new Error('Ingresa al menos 30 caracteres de literatura o listado oficial para analizar.');
    }
    textPayload = txt.slice(0, MAX_TEXT_CHARS);
    if (!documentTitle) documentTitle = `Literatura regulatoria ${input.countryCode}`;
  }

  const instructionPrompt = `Analiza este documento o literatura oficial regulatoria farmacéutica para el país "${countryName}" (${input.countryCode}), autoridad "${authority}".
Extrae hasta 40 medicamentos o principios activos relevantes contenidos en el documento con su adecuación regulatoria nacional exacta.
Reglas:
- "activeIngredient": nombre DCI en español del principio activo (sin sal innecesaria).
- "synonymsOrEnglishName": nombre equivalente en inglés (INN/USAN) para facilitar el cruce con RxNorm.
- "formularyStatus": debe ser exactamente uno de: "LNME / SPNS Obligatorio", "Esencial Nacional", "Financiado / PBS", "Uso Hospitalario", "Aprobado Estándar".
- "localBrandExamples": marcas comerciales, genéricos o códigos/claves institucionales mencionados en el texto (si no menciona marcas, devuelve lista vacía []).
- "concentrationsAndForms": concentraciones y formas farmacéuticas autorizadas mencionadas en el documento.
- "regulatoryNotes": resumen clínico-regulatorio conciso en español (restricciones, nivel de atención, programa IVSS/SPNS/CNIS/PBS o notas oficiales).
- "pageOrSectionRef": sección, capítulo, tabla o página del documento donde aparece.
No inventes fármacos que no estén respaldados por el documento.`;

  const promptText = pdfBase64Payload
    ? instructionPrompt
    : `${instructionPrompt}\n\nCONTENIDO OFICIAL:\n${textPayload}`;

  const requestStartedMs = Date.now();
  const aiResult = await generateStructuredJsonWithFailover<AiExtractedDrugRow[]>({
    operation: `Agente Lector Regulatorio (${documentTitle})`,
    systemInstruction:
      'You are a clinical pharmacology regulatory analyst. Extract strictly factual country formulary entries from the supplied official document and output a valid JSON array matching the schema.',
    prompt: promptText,
    pdfBase64: pdfBase64Payload || undefined,
    pdfFileName: input.fileName || `${documentTitle || 'documento'}.pdf`,
    allowLongTimeout: true,
    bypassCooldown: true,
    geminiSchema: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          activeIngredient: { type: Type.STRING },
          synonymsOrEnglishName: { type: Type.STRING },
          formularyStatus: { type: Type.STRING },
          localBrandExamples: { type: Type.ARRAY, items: { type: Type.STRING } },
          concentrationsAndForms: { type: Type.STRING },
          regulatoryNotes: { type: Type.STRING },
          pageOrSectionRef: { type: Type.STRING },
        },
        required: [
          'activeIngredient',
          'synonymsOrEnglishName',
          'formularyStatus',
          'regulatoryNotes',
        ],
      },
    },
    jsonShapeHint: `[
  {
    "activeIngredient": "string",
    "synonymsOrEnglishName": "string",
    "formularyStatus": "LNME / SPNS Obligatorio | Esencial Nacional | Financiado / PBS | Uso Hospitalario | Aprobado Estándar",
    "localBrandExamples": ["string"],
    "concentrationsAndForms": "string",
    "regulatoryNotes": "string",
    "pageOrSectionRef": "string"
  }
]`,
    validate: (parsed) => {
      if (Array.isArray(parsed)) return parsed as AiExtractedDrugRow[];
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const arr = obj.items || obj.medications || obj.drugs || obj.data;
        if (Array.isArray(arr)) return arr as AiExtractedDrugRow[];
      }
      throw new Error('La respuesta extraída del documento no tiene formato de lista.');
    },
  });

  if (!aiResult.data) {
    const errMsg =
      aiResult.notifications[0]?.message ||
      `No se pudo completar el análisis con Gemini (${aiResult.geminiError || 'error'}) ni con OpenRouter (${aiResult.openRouterError || 'sin respuesta'}).`;
    throw new Error(errMsg);
  }

  const extractedRows = aiResult.data;
  const collectedNotifications = [...aiResult.notifications];

  const currentMeds = await pharmacologyStore.getAllMedications();
  const items: RegulatoryExtractionItem[] = [];
  let matchedAndUpdated = 0;
  let newlyIngested = 0;
  let unmatched = 0;
  let autoIngestBudget = input.autoIngestMissing && Date.now() - requestStartedMs < 24_000 ? 2 : 0;

  for (const row of extractedRows) {
    const activeIngredient = String(row.activeIngredient || '').trim();
    if (!activeIngredient) continue;
    const englishName = String(row.synonymsOrEnglishName || activeIngredient).trim();
    const formularyStatus = normalizeFormularyStatus(
      String(row.formularyStatus || ''),
      input.countryCode
    );
    const localBrands = Array.isArray(row.localBrandExamples)
      ? row.localBrandExamples.map(String).filter(Boolean).slice(0, 8)
      : [];
    const formsText = row.concentrationsAndForms ? `Presentaciones autorizadas: ${row.concentrationsAndForms}. ` : '';
    const refText = row.pageOrSectionRef ? ` [Fuente: ${documentTitle} — ${row.pageOrSectionRef}]` : ` [Fuente: ${documentTitle}]`;
    const notes = `${formsText}${String(row.regulatoryNotes || '').trim()}${refText}`.trim();

    let med = findMatchingMedication(currentMeds, activeIngredient, englishName);
    let outcome: RegulatoryExtractionItem['outcome'] = 'unmatched';

    if (!med && autoIngestBudget > 0) {
      autoIngestBudget -= 1;
      const ingested = await ingestMedicationFromPublicApis(englishName || activeIngredient, {
        syncOrigin: 'Federated Live',
        countryCode: input.countryCode,
      });
      if (ingested.aiNotifications?.length) {
        collectedNotifications.push(...ingested.aiNotifications);
      }
      if (ingested.record) {
        med = ingested.record;
        currentMeds.push(med);
        newlyIngested += 1;
        outcome = 'ingested_and_updated';
      }
    } else if (med) {
      outcome = 'updated';
    }

    if (med) {
      const adaptation: CountryAdaptation = {
        countryCode: input.countryCode,
        countryName,
        authority,
        formularyStatus,
        localBrandExamples: localBrands.length > 0 ? localBrands : [med.normalizedName],
        notes,
        registryUrl: defaultRegistryUrl,
      };

      const filteredAdaptations = med.countryAdaptations.filter(
        (ca) => ca.countryCode !== input.countryCode
      );
      const updatedRecord: MedicationRecord = {
        ...med,
        countryAdaptations: [adaptation, ...filteredAdaptations],
        updatedAt: new Date().toISOString(),
      };

      await pharmacologyStore.upsertMedication(updatedRecord);
      const idx = currentMeds.findIndex((m) => m.rxcui === updatedRecord.rxcui);
      if (idx >= 0) currentMeds[idx] = updatedRecord;

      if (outcome === 'updated') matchedAndUpdated += 1;
    } else {
      unmatched += 1;
    }

    items.push({
      activeIngredient,
      synonymsOrEnglishName: englishName,
      matchedRxcui: med ? med.rxcui : null,
      matchedName: med ? med.normalizedName : null,
      countryCode: input.countryCode,
      authority,
      formularyStatus,
      localBrandExamples: localBrands,
      notes,
      registryUrl: defaultRegistryUrl,
      pageOrSectionRef: row.pageOrSectionRef || '',
      outcome,
    });
  }

  const executedAt = new Date().toISOString();
  const providerNote = aiResult.providerUsed
    ? ` Motor IA: ${aiResult.providerUsed}.`
    : '';
  const audit: SyncAuditEntry = {
    id: `audit-reg-${Date.now()}-${input.countryCode}`,
    source: `Agente Lector IA (${authority})`,
    queryTerm: `${documentTitle} (${input.countryCode})`,
    recordsAdded: newlyIngested,
    recordsUpdated: matchedAndUpdated,
    status: matchedAndUpdated + newlyIngested > 0 ? 'completed' : 'partial',
    notes: `Extraídos ${items.length} principios activos: ${matchedAndUpdated} actualizados, ${newlyIngested} nuevos capturados, ${unmatched} sin coincidencia local.${providerNote}`,
    executedAt,
  };
  await pharmacologyStore.addSyncAudit(audit);

  return {
    documentTitle,
    countryCode: input.countryCode,
    authority,
    totalExtracted: items.length,
    matchedAndUpdated,
    newlyIngested,
    unmatched,
    items,
    aiProviderUsed: aiResult.providerUsed || undefined,
    aiNotifications: collectedNotifications,
    executedAt,
  };
}
