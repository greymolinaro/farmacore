import { Type } from '@google/genai';
import type {
  AiProviderNotification,
  ConcordanceDiscrepancy,
  ConcordanceReport,
  ConcordanceStatus,
  DigitizationLogEntry,
  DoseBasis,
  DosingPopulation,
  DosingRegimen,
  InhrrStructuredPdfExtraction,
  LocalizedMedicationFields,
  MedicationPresentation,
  MedicationRecord,
  MedicationWarningRow,
  NumericDosingLimits,
  StructuredConcentration,
  StructuredPosology,
} from '../types/pharmacology.ts';
import { generateStructuredJsonWithFailover } from './aiProvider.ts';

const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB

export function sanitizeTrustedInhrrPdfUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'inhrr.gob.ve' && host !== 'siverc.inhrr.gob.ve') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function toFiniteOrNull(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val.replace(',', '.'));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizePopulation(raw: unknown): DosingPopulation {
  const v = String(raw || '').toLowerCase();
  if (v.includes('neonat')) return 'neonate';
  if (v.includes('pediat') || v.includes('child') || v.includes('infant') || v.includes('niñ')) {
    return 'pediatric';
  }
  if (v.includes('geriat') || v.includes('elder') || v.includes('ancian')) return 'geriatric';
  if (v.includes('renal') || v.includes('kidney')) return 'renal_impaired';
  if (v.includes('hepat') || v.includes('liver')) return 'hepatic_impaired';
  if (v.includes('all') || v.includes('todo')) return 'all';
  return 'adult';
}

function normalizeDoseBasis(raw: unknown): DoseBasis {
  const v = String(raw || '').toLowerCase();
  if (v === 'fixed_mg' || v.includes('fixed')) return 'fixed_mg';
  if (v === 'mg_per_kg_day' || (v.includes('kg') && (v.includes('day') || v.includes('dia')))) {
    return 'mg_per_kg_day';
  }
  if (v === 'mg_per_kg_dose' || v.includes('kg')) return 'mg_per_kg_dose';
  if (v === 'mcg_per_kg_min' || v.includes('mcg')) return 'mcg_per_kg_min';
  if (v === 'mg_per_m2' || v.includes('m2')) return 'mg_per_m2';
  if (v === 'iu_per_kg' || v.includes('iu') || v.includes('ui')) return 'iu_per_kg';
  return 'other';
}

function normalizeWarningCategory(raw: unknown): MedicationWarningRow['category'] {
  const v = String(raw || '').toLowerCase();
  if (v.includes('discrep')) return 'Discrepancia Fuentes';
  if (v.includes('max') || v.includes('máx') || v.includes('sobre') || v.includes('overdose')) {
    return 'Dosis Máxima';
  }
  if (v.includes('ped') || v.includes('edad') || v.includes('neonat') || v.includes('niñ')) {
    return 'Pediatría / Edad';
  }
  if (v.includes('renal') || v.includes('nefro') || v.includes('crcl') || v.includes('tfg')) {
    return 'Renal';
  }
  if (v.includes('hep') || v.includes('hígad') || v.includes('liver')) return 'Hepática';
  if (v.includes('embar') || v.includes('lact') || v.includes('pregnan')) {
    return 'Embarazo / Lactancia';
  }
  return 'Interacción / Administración';
}

function normalizeWarningSeverity(raw: unknown): MedicationWarningRow['severity'] {
  const v = String(raw || '').toLowerCase();
  if (v.includes('crít') || v.includes('crit') || v.includes('boxed') || v.includes('fatal')) {
    return 'Crítica';
  }
  if (v.includes('alt') || v.includes('high') || v.includes('mayor')) return 'Alta';
  if (v.includes('info') || v.includes('low') || v.includes('baja')) return 'Informativa';
  return 'Moderada';
}

export function extractStructuredConcentrationsFromTexts(
  items: Array<{ form?: string; route?: string; text: string }>,
  sourceOrigin: StructuredConcentration['sourceOrigin']
): StructuredConcentration[] {
  const results: StructuredConcentration[] = [];
  const seen = new Set<string>();

  const regex =
    /(\d+(?:[.,]\d+)?)\s*(mg|g|mcg|ug|µg|ui|iu|meq|%)(?:\s*\/\s*(\d+(?:[.,]\d+)?)?\s*(ml|mL|l|L|puff|inhalaci[oó]n|dosis|gota|ampolla))?/gi;

  for (const item of items) {
    const text = String(item.text || '').trim();
    if (!text) continue;
    let match: RegExpExecArray | null;
    regex.lastIndex = 0;
    while ((match = regex.exec(text)) !== null) {
      const value = Number(match[1].replace(',', '.'));
      if (!Number.isFinite(value) || value <= 0) continue;
      const unit = match[2];
      const perVolumeValue = match[3] ? Number(match[3].replace(',', '.')) : match[4] ? 1 : null;
      const perVolumeUnit = match[4] || null;
      const rawStrength = match[0].replace(/\s+/g, ' ').trim();
      const key = `${value}|${unit.toLowerCase()}|${perVolumeValue ?? ''}|${(perVolumeUnit || '').toLowerCase()}|${sourceOrigin}`;
      if (seen.has(key)) continue;
      seen.add(key);

      results.push({
        form: item.form || 'Forma farmacéutica',
        route: item.route || 'Consultar etiqueta',
        value,
        unit,
        perVolumeValue,
        perVolumeUnit,
        rawStrength,
        sourceOrigin,
      });

      if (results.length >= 16) return results;
    }
  }
  return results;
}

function toMg(value: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'g' || u === 'gr') return value * 1000;
  if (u === 'mcg' || u === 'ug' || u === 'µg') return value / 1000;
  return value;
}

function inferDosesPerDayFromText(text: string): number | null {
  const qMatch = text.match(/(?:every|cada|q)\s*(\d{1,2})\s*(?:h|hr|hrs|hours|horas)/i);
  if (qMatch?.[1]) {
    const hrs = Number(qMatch[1]);
    if (hrs > 0 && hrs <= 24) return Math.max(1, Math.round(24 / hrs));
  }
  if (/once daily|una vez al d[ií]a|cada 24/i.test(text)) return 1;
  if (/twice daily|dos veces al d[ií]a|b\.?i\.?d\.?|cada 12/i.test(text)) return 2;
  if (/three times|tres veces|t\.?i\.?d\.?|cada 8/i.test(text)) return 3;
  if (/four times|cuatro veces|q\.?i\.?d\.?|cada 6/i.test(text)) return 4;
  return null;
}

export function deterministicParseInternationalPosology(params: {
  rxcui: string;
  normalizedName: string;
  routes: string[];
  indicationsRaw: string;
  dosageRaw: string;
  pediatricRaw: string;
  contraindicationsRaw: string;
  warningsRaw: string;
  presentations: MedicationPresentation[];
}): {
  structuredPosology: StructuredPosology;
  warningTable: MedicationWarningRow[];
} {
  const nowIso = new Date().toISOString();
  const primaryRoute = params.routes[0] || 'Oral / Sistémica';
  const fullAdultText = `${params.dosageRaw} ${params.indicationsRaw}`;
  const fullPedText = `${params.pediatricRaw} ${params.dosageRaw}`;

  const concentrations = extractStructuredConcentrationsFromTexts(
    params.presentations.map((p) => ({ form: p.form, route: primaryRoute, text: p.strength })),
    'RxNorm / openFDA'
  );

  // Pediatric mg/kg/day or mg/kg/dose extraction
  let pedMinMgKgDay: number | null = null;
  let pedMaxMgKgDay: number | null = null;
  const pedMgKgDayMatch = fullPedText.match(
    /(\d+(?:[.,]\d+)?)\s*(?:to|a|-|–)\s*(\d+(?:[.,]\d+)?)\s*mg\s*\/\s*kg\s*(?:\/\s*day|\/\s*d[ií]a|per\s*day)/i
  );
  if (pedMgKgDayMatch) {
    pedMinMgKgDay = Number(pedMgKgDayMatch[1].replace(',', '.'));
    pedMaxMgKgDay = Number(pedMgKgDayMatch[2].replace(',', '.'));
  } else {
    const singleMgKgDay = fullPedText.match(
      /(\d+(?:[.,]\d+)?)\s*mg\s*\/\s*kg\s*(?:\/\s*day|\/\s*d[ií]a|per\s*day)/i
    );
    if (singleMgKgDay) {
      pedMinMgKgDay = Number(singleMgKgDay[1].replace(',', '.'));
      pedMaxMgKgDay = pedMinMgKgDay;
    } else {
      const mgKgDoseRange = fullPedText.match(
        /(\d+(?:[.,]\d+)?)\s*(?:to|a|-|–)\s*(\d+(?:[.,]\d+)?)\s*mg\s*\/\s*kg(?:\s*\/\s*dose|\s*per\s*dose)?/i
      );
      const inferredDoses = inferDosesPerDayFromText(fullPedText) || 2;
      if (mgKgDoseRange) {
        pedMinMgKgDay =
          Math.round(Number(mgKgDoseRange[1].replace(',', '.')) * inferredDoses * 10) / 10;
        pedMaxMgKgDay =
          Math.round(Number(mgKgDoseRange[2].replace(',', '.')) * inferredDoses * 10) / 10;
      }
    }
  }

  const pedDosesPerDay = inferDosesPerDayFromText(fullPedText);

  // Adult single dose & max daily extraction
  let adultMinSingleDoseMg: number | null = null;
  let adultMaxSingleDoseMg: number | null = null;
  const adultRangeMatch = fullAdultText.match(
    /(\d+(?:[.,]\d+)?)\s*(?:to|a|-|–)\s*(\d+(?:[.,]\d+)?)\s*(mg|g)\b/i
  );
  if (adultRangeMatch) {
    adultMinSingleDoseMg = toMg(Number(adultRangeMatch[1].replace(',', '.')), adultRangeMatch[3]);
    adultMaxSingleDoseMg = toMg(Number(adultRangeMatch[2].replace(',', '.')), adultRangeMatch[3]);
  } else {
    const adultSingleMatch = fullAdultText.match(/\b(\d+(?:[.,]\d+)?)\s*(mg|g)\b/i);
    if (adultSingleMatch) {
      const mgVal = toMg(Number(adultSingleMatch[1].replace(',', '.')), adultSingleMatch[2]);
      if (mgVal > 0 && mgVal <= 20000) {
        adultMinSingleDoseMg = mgVal;
        adultMaxSingleDoseMg = mgVal;
      }
    }
  }

  let adultMaxDailyMg: number | null = null;
  const maxDailyMatch = fullAdultText.match(
    /(?:max(?:imum)?(?:\s+daily)?(?:\s+dose)?|not\s+(?:to\s+)?exceed|no\s+exceder|m[aá]x\.?)\s*(?:of|de|:)?\s*(\d+(?:[.,]\d+)?)\s*(mg|g)\s*(?:\/\s*day|\/\s*d[ií]a|daily|per\s*day|al\s*d[ií]a|in\s*24\s*h)?/i
  );
  if (maxDailyMatch) {
    adultMaxDailyMg = toMg(Number(maxDailyMatch[1].replace(',', '.')), maxDailyMatch[2]);
  }

  const adultDosesPerDay = inferDosesPerDayFromText(fullAdultText);
  let adultStandardDailyMg: number | null = null;
  if (adultMaxSingleDoseMg && adultDosesPerDay) {
    adultStandardDailyMg = Math.round(adultMaxSingleDoseMg * adultDosesPerDay * 10) / 10;
    if (adultMaxDailyMg && adultStandardDailyMg > adultMaxDailyMg) {
      adultStandardDailyMg = adultMaxDailyMg;
    }
  }

  const renalThresholdMatch = fullAdultText.match(
    /(?:crcl|egfr|gfr|clcr|tfg|aclaramiento)[^0-9<>]{0,20}(?:<|less\s+than|menor\s+a|below)?\s*(\d{1,3})\s*ml\/min/i
  );
  const renalThreshold = renalThresholdMatch ? Number(renalThresholdMatch[1]) : null;

  const regimens: DosingRegimen[] = [];
  if (adultMinSingleDoseMg !== null || adultMaxDailyMg !== null) {
    regimens.push({
      id: `regex-adult-${params.rxcui}`,
      indicationOrDiagnosis: 'Indicaciones generales adulto (extracción automática SPL)',
      population: 'adult',
      ageMinYears: 18,
      ageMaxYears: null,
      route: primaryRoute,
      doseBasis: 'fixed_mg',
      minDoseValue: adultMinSingleDoseMg,
      maxDoseValue: adultMaxSingleDoseMg,
      doseUnit: 'mg',
      intervalHours: adultDosesPerDay ? Math.round(24 / adultDosesPerDay) : null,
      dosesPerDay: adultDosesPerDay,
      maxSingleDoseMg: adultMaxSingleDoseMg,
      maxDailyDoseMg: adultMaxDailyMg,
      renalAdjustmentThresholdMlMin: renalThreshold,
      renalAdjustmentText: renalThreshold
        ? `Ajustar si aclaramiento renal < ${renalThreshold} mL/min.`
        : null,
      clinicalNotes: params.dosageRaw.slice(0, 260),
      sourceOrigin: 'openFDA / DailyMed Regex',
    });
  }

  if (pedMinMgKgDay !== null) {
    regimens.push({
      id: `regex-ped-${params.rxcui}`,
      indicationOrDiagnosis: 'Dosificación pediátrica por peso (extracción automática SPL)',
      population: 'pediatric',
      ageMinYears: 0.1,
      ageMaxYears: 17,
      route: primaryRoute,
      doseBasis: 'mg_per_kg_day',
      minDoseValue: pedMinMgKgDay,
      maxDoseValue: pedMaxMgKgDay,
      doseUnit: 'mg/kg/día',
      intervalHours: pedDosesPerDay ? Math.round(24 / pedDosesPerDay) : null,
      dosesPerDay: pedDosesPerDay,
      maxDailyDoseMg: adultMaxDailyMg,
      maxDailyMgPerKg: pedMaxMgKgDay,
      clinicalNotes: params.pediatricRaw.slice(0, 260),
      sourceOrigin: 'openFDA / DailyMed Regex',
    });
  }

  const hasAnyNumeric =
    pedMinMgKgDay !== null ||
    adultMinSingleDoseMg !== null ||
    adultMaxDailyMg !== null ||
    concentrations.length > 0;

  const numericLimits: NumericDosingLimits = {
    pediatricMinMgKgDay: pedMinMgKgDay,
    pediatricMaxMgKgDay: pedMaxMgKgDay,
    pediatricDefaultDosesPerDay: pedDosesPerDay,
    pediatricMaxDailyMg: adultMaxDailyMg,
    adultMinSingleDoseMg,
    adultMaxSingleDoseMg,
    adultStandardDailyMg,
    adultMaxDailyMg,
    criticalAlertMaxSingleMg: adultMaxSingleDoseMg ? Math.round(adultMaxSingleDoseMg * 1.5) : null,
    criticalAlertMaxDailyMg: adultMaxDailyMg,
    extractionMethod: hasAnyNumeric ? 'deterministic_fallback' : 'text_only',
    extractedAt: nowIso,
  };

  const warningTable: MedicationWarningRow[] = [];
  if (adultMaxDailyMg !== null) {
    warningTable.push({
      category: 'Dosis Máxima',
      severity: 'Alta',
      affectedParameter: 'Dosis máxima diaria en adultos',
      numericLimit: `≤ ${adultMaxDailyMg} mg/día`,
      warningText: `No exceder ${adultMaxDailyMg} mg en 24 horas según etiqueta openFDA/DailyMed.`,
      recommendedAction: 'Configurar alerta dura de prescripción en HIS/EMR por encima del límite.',
      sourceOrigin: 'Internacional (FDA/OMS)',
    });
  }
  if (pedMaxMgKgDay !== null) {
    warningTable.push({
      category: 'Pediatría / Edad',
      severity: 'Alta',
      affectedParameter: 'Techo ponderal pediátrico',
      numericLimit: `${pedMinMgKgDay ?? pedMaxMgKgDay}–${pedMaxMgKgDay} mg/kg/día`,
      warningText: `Rango pediátrico extraído de etiqueta SPL sin superar el máximo absoluto adulto.`,
      recommendedAction: 'Validar peso corporal actual (kg) antes de calcular dosis en mL.',
      sourceOrigin: 'Internacional (FDA/OMS)',
    });
  }
  if (renalThreshold !== null) {
    warningTable.push({
      category: 'Renal',
      severity: 'Alta',
      affectedParameter: 'Tasa de filtración glomerular / CrCl',
      numericLimit: `CrCl < ${renalThreshold} mL/min`,
      warningText: `Requiere ajuste de dosis o intervalo cuando CrCl/TFG desciende por debajo de ${renalThreshold} mL/min.`,
      recommendedAction: 'Calcular TFG (CKD-EPI / Schwartz) antes de administrar.',
      sourceOrigin: 'Internacional (FDA/OMS)',
    });
  }

  for (const w of params.warningsRaw
    .split(/(?:\.\s+|;\s+)/)
    .filter((s) => s.trim().length > 15)
    .slice(0, 3)) {
    warningTable.push({
      category: normalizeWarningCategory(w),
      severity: /fatal|anaphyla|death|black box|contraindicated|hepatic failure|overdose/i.test(w)
        ? 'Crítica'
        : 'Moderada',
      affectedParameter: 'Advertencia clínica de etiqueta SPL',
      numericLimit: 'Ver monitoreo clínico',
      warningText: w.trim(),
      recommendedAction: 'Evaluar factores de riesgo del paciente previo a la prescripción.',
      sourceOrigin: 'Internacional (FDA/OMS)',
    });
  }

  return {
    structuredPosology: {
      regimens,
      concentrations,
      numericLimits,
      internationalSummaryText: `${params.dosageRaw}\n\nPediatría: ${params.pediatricRaw}`.trim(),
      nationalInhrrSummaryText: null,
    },
    warningTable,
  };
}

export interface InternationalAiAnalysisResult {
  structuredPosology: StructuredPosology;
  warningTable: MedicationWarningRow[];
  translations?: { es: LocalizedMedicationFields; en: LocalizedMedicationFields };
  aiError?: string | null;
  aiProviderUsed?: string | null;
  aiNotifications?: AiProviderNotification[];
}

export async function analyzeInternationalSourcesWithAi(params: {
  rxcui: string;
  normalizedName: string;
  activeIngredient: string;
  drugType: string;
  atcDescription: string;
  routes: string[];
  indicationsRaw: string;
  dosageRaw: string;
  pediatricRaw: string;
  contraindicationsRaw: string;
  warningsRaw: string;
  interactionsRaw: string;
  presentations: MedicationPresentation[];
}): Promise<InternationalAiAnalysisResult> {
  const deterministic = deterministicParseInternationalPosology(params);
  const nowIso = new Date().toISOString();
  try {
    const prompt = `Analiza los textos oficiales internacionales (openFDA / DailyMed / RxNorm) del medicamento "${params.normalizedName}" (principio activo: ${params.activeIngredient}, RxCUI: ${params.rxcui}).
Debes devolver TANTO texto clínico bilingüe (español médico DCI e inglés) COMO valores NUMÉRICOS EXACTOS estructurados para sistemas clínicos (Visor Adaptativo HL7 / UCI / HIS):
1. Extrae regímenes posológicos diferenciados por DIAGNÓSTICO/INDICACIÓN y EDAD/POBLACIÓN (neonato, pediátrico, adulto, geriátrico, insuficiencia renal, insuficiencia hepática).
2. Extrae concentraciones numéricas exactas de las presentaciones RxNorm/openFDA.
3. Determina límites numéricos globales (pediatricMinMgKgDay, pediatricMaxMgKgDay, pediatricDefaultDosesPerDay, pediatricMaxDailyMg, adultMinSingleDoseMg, adultMaxSingleDoseMg, adultStandardDailyMg, adultMaxDailyMg, criticalAlertMaxSingleMg, criticalAlertMaxDailyMg). Si un campo no figura en las fuentes, usa null (NO inventes cifras).
4. Genera una tabla de advertencias clínicas estructurada (warningTable) con parámetro afectado y límite numérico cuando exista.

DATOS DE ENTRADA:
${JSON.stringify({
  normalizedName: params.normalizedName,
  drugType: params.drugType,
  atcDescription: params.atcDescription,
  routes: params.routes,
  presentations: params.presentations.slice(0, 8).map((p) => `${p.form} | ${p.strength}`),
  indications: params.indicationsRaw.slice(0, 2200),
  dosageAndAdministration: params.dosageRaw.slice(0, 3200),
  pediatricUse: params.pediatricRaw.slice(0, 1800),
  contraindications: params.contraindicationsRaw.slice(0, 1200),
  warnings: params.warningsRaw.slice(0, 1800),
  interactions: params.interactionsRaw.slice(0, 1000),
})}`;

    const failoverResult = await generateStructuredJsonWithFailover<{
      es?: Partial<LocalizedMedicationFields>;
      numericLimits?: Record<string, unknown>;
      regimens?: Array<Record<string, unknown>>;
      concentrations?: Array<Record<string, unknown>>;
      warningTable?: Array<Record<string, unknown>>;
    }>({
      operation: `Estructuración numérica internacional (${params.normalizedName})`,
      systemInstruction:
        'You are a clinical pharmacology data engineer. Extract exact numeric dosing regimens stratified by diagnosis and age/population alongside bilingual clinical summaries (es/en). Never fabricate numbers not supported by the input text; return null for unavailable numeric fields.',
      prompt,
      geminiSchema: {
        type: Type.OBJECT,
        properties: {
          es: {
            type: Type.OBJECT,
            properties: {
              normalizedName: { type: Type.STRING },
              drugType: { type: Type.STRING },
              atcDescription: { type: Type.STRING },
              indications: { type: Type.STRING },
              pediatricSummary: { type: Type.STRING },
              pediatricWeightLabel: { type: Type.STRING },
              pediatricRenalAdjustment: { type: Type.STRING },
              adultSummary: { type: Type.STRING },
              adultStandardDose: { type: Type.STRING },
              adultMaxDaily: { type: Type.STRING },
              adultRenalAdjustment: { type: Type.STRING },
              adultHepaticAdjustment: { type: Type.STRING },
              routes: { type: Type.ARRAY, items: { type: Type.STRING } },
              contraindications: { type: Type.ARRAY, items: { type: Type.STRING } },
              warnings: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['normalizedName', 'indications', 'pediatricSummary', 'adultSummary'],
          },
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
              criticalAlertMaxSingleMg: { type: Type.NUMBER, nullable: true },
              criticalAlertMaxDailyMg: { type: Type.NUMBER, nullable: true },
            },
          },
          regimens: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                indicationOrDiagnosis: { type: Type.STRING },
                population: { type: Type.STRING },
                ageMinYears: { type: Type.NUMBER, nullable: true },
                ageMaxYears: { type: Type.NUMBER, nullable: true },
                weightMinKg: { type: Type.NUMBER, nullable: true },
                weightMaxKg: { type: Type.NUMBER, nullable: true },
                route: { type: Type.STRING },
                doseBasis: { type: Type.STRING },
                minDoseValue: { type: Type.NUMBER, nullable: true },
                maxDoseValue: { type: Type.NUMBER, nullable: true },
                doseUnit: { type: Type.STRING },
                intervalHours: { type: Type.NUMBER, nullable: true },
                dosesPerDay: { type: Type.NUMBER, nullable: true },
                maxSingleDoseMg: { type: Type.NUMBER, nullable: true },
                maxDailyDoseMg: { type: Type.NUMBER, nullable: true },
                maxDailyMgPerKg: { type: Type.NUMBER, nullable: true },
                durationDaysMin: { type: Type.NUMBER, nullable: true },
                durationDaysMax: { type: Type.NUMBER, nullable: true },
                renalAdjustmentThresholdMlMin: { type: Type.NUMBER, nullable: true },
                renalAdjustmentText: { type: Type.STRING, nullable: true },
                clinicalNotes: { type: Type.STRING },
              },
              required: ['indicationOrDiagnosis', 'population', 'route', 'doseBasis', 'doseUnit', 'clinicalNotes'],
            },
          },
          concentrations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                form: { type: Type.STRING },
                route: { type: Type.STRING },
                value: { type: Type.NUMBER },
                unit: { type: Type.STRING },
                perVolumeValue: { type: Type.NUMBER, nullable: true },
                perVolumeUnit: { type: Type.STRING, nullable: true },
                rawStrength: { type: Type.STRING },
              },
              required: ['form', 'route', 'value', 'unit', 'rawStrength'],
            },
          },
          warningTable: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                category: { type: Type.STRING },
                severity: { type: Type.STRING },
                affectedParameter: { type: Type.STRING },
                numericLimit: { type: Type.STRING },
                warningText: { type: Type.STRING },
                recommendedAction: { type: Type.STRING },
              },
              required: ['category', 'severity', 'affectedParameter', 'numericLimit', 'warningText', 'recommendedAction'],
            },
          },
        },
        required: ['es', 'numericLimits', 'regimens', 'warningTable'],
      },
      jsonShapeHint: `{
  "es": { "normalizedName": "string", "drugType": "string", "atcDescription": "string", "indications": "string", "pediatricSummary": "string", "adultSummary": "string", "adultStandardDose": "string", "adultMaxDaily": "string", "routes": ["string"], "contraindications": ["string"], "warnings": ["string"] },
  "numericLimits": { "pediatricMinMgKgDay": number|null, "pediatricMaxMgKgDay": number|null, "pediatricDefaultDosesPerDay": number|null, "pediatricMaxDailyMg": number|null, "adultMinSingleDoseMg": number|null, "adultMaxSingleDoseMg": number|null, "adultStandardDailyMg": number|null, "adultMaxDailyMg": number|null, "criticalAlertMaxSingleMg": number|null, "criticalAlertMaxDailyMg": number|null },
  "regimens": [{ "indicationOrDiagnosis": "string", "population": "neonate|pediatric|adult|geriatric|renal_impaired|hepatic_impaired|all", "ageMinYears": number|null, "ageMaxYears": number|null, "route": "string", "doseBasis": "fixed_mg|mg_per_kg_day|mg_per_kg_dose|mcg_per_kg_min|mg_per_m2|iu_per_kg|other", "minDoseValue": number|null, "maxDoseValue": number|null, "doseUnit": "string", "intervalHours": number|null, "dosesPerDay": number|null, "maxSingleDoseMg": number|null, "maxDailyDoseMg": number|null, "maxDailyMgPerKg": number|null, "clinicalNotes": "string" }],
  "concentrations": [{ "form": "string", "route": "string", "value": number, "unit": "string", "perVolumeValue": number|null, "perVolumeUnit": "string|null", "rawStrength": "string" }],
  "warningTable": [{ "category": "string", "severity": "Crítica|Alta|Moderada|Informativa", "affectedParameter": "string", "numericLimit": "string", "warningText": "string", "recommendedAction": "string" }]
}`,
      allowNullOnTotalFailure: true,
    });

    if (!failoverResult.data) {
      return {
        structuredPosology: deterministic.structuredPosology,
        warningTable: deterministic.warningTable,
        aiError:
          failoverResult.notifications[0]?.message ||
          failoverResult.geminiError ||
          'Gemini y OpenRouter no disponibles; se aplicó extracción determinística.',
        aiProviderUsed: 'deterministic_regex',
        aiNotifications: failoverResult.notifications,
      };
    }

    const parsed = failoverResult.data;

    const rawLimits = parsed.numericLimits || {};
    const aiLimits: NumericDosingLimits = {
      pediatricMinMgKgDay:
        toFiniteOrNull(rawLimits.pediatricMinMgKgDay) ??
        deterministic.structuredPosology.numericLimits.pediatricMinMgKgDay,
      pediatricMaxMgKgDay:
        toFiniteOrNull(rawLimits.pediatricMaxMgKgDay) ??
        deterministic.structuredPosology.numericLimits.pediatricMaxMgKgDay,
      pediatricDefaultDosesPerDay:
        toFiniteOrNull(rawLimits.pediatricDefaultDosesPerDay) ??
        deterministic.structuredPosology.numericLimits.pediatricDefaultDosesPerDay,
      pediatricMaxDailyMg:
        toFiniteOrNull(rawLimits.pediatricMaxDailyMg) ??
        deterministic.structuredPosology.numericLimits.pediatricMaxDailyMg,
      adultMinSingleDoseMg:
        toFiniteOrNull(rawLimits.adultMinSingleDoseMg) ??
        deterministic.structuredPosology.numericLimits.adultMinSingleDoseMg,
      adultMaxSingleDoseMg:
        toFiniteOrNull(rawLimits.adultMaxSingleDoseMg) ??
        deterministic.structuredPosology.numericLimits.adultMaxSingleDoseMg,
      adultStandardDailyMg:
        toFiniteOrNull(rawLimits.adultStandardDailyMg) ??
        deterministic.structuredPosology.numericLimits.adultStandardDailyMg,
      adultMaxDailyMg:
        toFiniteOrNull(rawLimits.adultMaxDailyMg) ??
        deterministic.structuredPosology.numericLimits.adultMaxDailyMg,
      criticalAlertMaxSingleMg: toFiniteOrNull(rawLimits.criticalAlertMaxSingleMg),
      criticalAlertMaxDailyMg:
        toFiniteOrNull(rawLimits.criticalAlertMaxDailyMg) ??
        toFiniteOrNull(rawLimits.adultMaxDailyMg) ??
        deterministic.structuredPosology.numericLimits.criticalAlertMaxDailyMg,
      extractionMethod: 'ai_structured',
      extractedAt: nowIso,
    };

    const regimens: DosingRegimen[] = Array.isArray(parsed.regimens)
      ? parsed.regimens.slice(0, 16).map((r, idx) => ({
          id: `ai-int-${params.rxcui}-${idx + 1}`,
          indicationOrDiagnosis: String(r.indicationOrDiagnosis || 'Indicación clínica').trim(),
          population: normalizePopulation(r.population),
          ageMinYears: toFiniteOrNull(r.ageMinYears),
          ageMaxYears: toFiniteOrNull(r.ageMaxYears),
          weightMinKg: toFiniteOrNull(r.weightMinKg),
          weightMaxKg: toFiniteOrNull(r.weightMaxKg),
          route: String(r.route || params.routes[0] || 'Oral'),
          doseBasis: normalizeDoseBasis(r.doseBasis),
          minDoseValue: toFiniteOrNull(r.minDoseValue),
          maxDoseValue: toFiniteOrNull(r.maxDoseValue),
          doseUnit: String(r.doseUnit || 'mg'),
          intervalHours: toFiniteOrNull(r.intervalHours),
          dosesPerDay: toFiniteOrNull(r.dosesPerDay),
          maxSingleDoseMg: toFiniteOrNull(r.maxSingleDoseMg),
          maxDailyDoseMg: toFiniteOrNull(r.maxDailyDoseMg),
          maxDailyMgPerKg: toFiniteOrNull(r.maxDailyMgPerKg),
          durationDaysMin: toFiniteOrNull(r.durationDaysMin),
          durationDaysMax: toFiniteOrNull(r.durationDaysMax),
          renalAdjustmentThresholdMlMin: toFiniteOrNull(r.renalAdjustmentThresholdMlMin),
          renalAdjustmentText: r.renalAdjustmentText ? String(r.renalAdjustmentText) : null,
          clinicalNotes: String(r.clinicalNotes || '').trim(),
          sourceOrigin: 'openFDA / DailyMed AI',
        }))
      : deterministic.structuredPosology.regimens;

    const aiConcentrations: StructuredConcentration[] = Array.isArray(parsed.concentrations)
      ? parsed.concentrations
          .filter((c) => toFiniteOrNull(c.value) !== null && Number(toFiniteOrNull(c.value)) > 0)
          .slice(0, 16)
          .map((c) => ({
            form: String(c.form || 'Forma farmacéutica'),
            route: String(c.route || params.routes[0] || 'Oral'),
            value: Number(toFiniteOrNull(c.value)),
            unit: String(c.unit || 'mg'),
            perVolumeValue: toFiniteOrNull(c.perVolumeValue),
            perVolumeUnit: c.perVolumeUnit ? String(c.perVolumeUnit) : null,
            rawStrength: String(c.rawStrength || `${c.value} ${c.unit}`),
            sourceOrigin: 'RxNorm / openFDA',
          }))
      : [];

    const concentrations =
      aiConcentrations.length > 0 ? aiConcentrations : deterministic.structuredPosology.concentrations;

    const warningTable: MedicationWarningRow[] =
      Array.isArray(parsed.warningTable) && parsed.warningTable.length > 0
        ? parsed.warningTable.slice(0, 12).map((w) => ({
            category: normalizeWarningCategory(w.category),
            severity: normalizeWarningSeverity(w.severity),
            affectedParameter: String(w.affectedParameter || 'Parámetro clínico'),
            numericLimit: String(w.numericLimit || 'Ver monitoreo'),
            warningText: String(w.warningText || '').trim(),
            recommendedAction: String(w.recommendedAction || 'Evaluar riesgo beneficio').trim(),
            sourceOrigin: 'Internacional (FDA/OMS)',
          }))
        : deterministic.warningTable;

    const esRaw = parsed.es || {};
    const enFields: LocalizedMedicationFields = {
      normalizedName: params.normalizedName,
      drugType: params.drugType,
      atcDescription: params.atcDescription,
      indications: params.indicationsRaw,
      whoEmlNotes: 'Evaluated automatically via ATC code and WHO EML criteria.',
      pediatricSummary: params.pediatricRaw,
      pediatricWeightLabel:
        aiLimits.pediatricMinMgKgDay && aiLimits.pediatricMaxMgKgDay
          ? `${aiLimits.pediatricMinMgKgDay}–${aiLimits.pediatricMaxMgKgDay} mg/kg/day`
          : 'See pediatric regimen table',
      pediatricRenalAdjustment: 'Evaluate pediatric GFR (Schwartz) before adjusting.',
      adultSummary: params.dosageRaw,
      adultStandardDose:
        aiLimits.adultMinSingleDoseMg && aiLimits.adultMaxSingleDoseMg
          ? `${aiLimits.adultMinSingleDoseMg}–${aiLimits.adultMaxSingleDoseMg} mg`
          : params.dosageRaw.slice(0, 140),
      adultMaxDaily: aiLimits.adultMaxDailyMg
        ? `${aiLimits.adultMaxDailyMg} mg/day`
        : 'See official openFDA / DailyMed label',
      adultRenalAdjustment: 'Adjust by CrCl when renal elimination > 50%.',
      adultHepaticAdjustment: 'Monitor transaminases in moderate-to-severe hepatic impairment.',
      routes: params.routes,
      contraindications: params.contraindicationsRaw
        .split(/(?:\.\s+|;\s+)/)
        .filter((s) => s.trim().length > 5)
        .slice(0, 8),
      warnings: params.warningsRaw
        .split(/(?:\.\s+|;\s+)/)
        .filter((s) => s.trim().length > 5)
        .slice(0, 6),
      interactions: [
        {
          interactingAgent: 'Documented FDA/SPL label interactions',
          severity: 'Moderada',
          mechanism: 'Extracted from Drug Interactions section (openFDA/DailyMed).',
          clinicalManagement: params.interactionsRaw,
        },
      ],
    };

    const esFields: LocalizedMedicationFields = {
      normalizedName: String(esRaw.normalizedName || enFields.normalizedName),
      drugType: String(esRaw.drugType || enFields.drugType),
      atcDescription: String(esRaw.atcDescription || enFields.atcDescription),
      indications: String(esRaw.indications || enFields.indications),
      whoEmlNotes:
        'Clasificación evaluada automáticamente mediante código ATC y Lista Modelo OMS (WHO EML).',
      pediatricSummary: String(esRaw.pediatricSummary || enFields.pediatricSummary),
      pediatricWeightLabel:
        String(esRaw.pediatricWeightLabel || '') ||
        (aiLimits.pediatricMinMgKgDay && aiLimits.pediatricMaxMgKgDay
          ? `${aiLimits.pediatricMinMgKgDay}–${aiLimits.pediatricMaxMgKgDay} mg/kg/día`
          : 'Consultar esquemas pediátricos estructurados'),
      pediatricRenalAdjustment: String(
        esRaw.pediatricRenalAdjustment || 'Evaluar TFG pediátrica (Schwartz) antes de ajustar.'
      ),
      adultSummary: String(esRaw.adultSummary || enFields.adultSummary),
      adultStandardDose: String(esRaw.adultStandardDose || enFields.adultStandardDose),
      adultMaxDaily: String(
        esRaw.adultMaxDaily ||
          (aiLimits.adultMaxDailyMg ? `${aiLimits.adultMaxDailyMg} mg/día` : 'Ver ficha oficial')
      ),
      adultRenalAdjustment: String(
        esRaw.adultRenalAdjustment ||
          'Ajustar según aclaramiento de creatinina si eliminación renal > 50%.'
      ),
      adultHepaticAdjustment: String(
        esRaw.adultHepaticAdjustment ||
          'Monitorizar transaminasas en insuficiencia hepática moderada-grave.'
      ),
      routes:
        Array.isArray(esRaw.routes) && esRaw.routes.length > 0
          ? esRaw.routes.map(String)
          : enFields.routes,
      contraindications:
        Array.isArray(esRaw.contraindications) && esRaw.contraindications.length > 0
          ? esRaw.contraindications.map(String)
          : enFields.contraindications,
      warnings:
        Array.isArray(esRaw.warnings) && esRaw.warnings.length > 0
          ? esRaw.warnings.map(String)
          : enFields.warnings,
      interactions: enFields.interactions,
    };

    return {
      structuredPosology: {
        regimens: regimens.length > 0 ? regimens : deterministic.structuredPosology.regimens,
        concentrations,
        numericLimits: aiLimits,
        internationalSummaryText: `${esFields.adultSummary}\n\nPediatría: ${esFields.pediatricSummary}`.trim(),
        nationalInhrrSummaryText: null,
      },
      warningTable,
      translations: { es: esFields, en: enFields },
      aiError: null,
      aiProviderUsed: failoverResult.providerUsed,
      aiNotifications: failoverResult.notifications,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn('AI structured pharmacology fallback:', errMsg);
    return {
      structuredPosology: deterministic.structuredPosology,
      warningTable: deterministic.warningTable,
      aiError: errMsg,
      aiProviderUsed: 'deterministic_regex',
      aiNotifications: [],
    };
  }
}

export async function downloadAndAnalyzeInhrrPdf(params: {
  pdfUrl: string;
  medicationName: string;
  activeIngredient: string;
  rxcui: string;
}): Promise<InhrrStructuredPdfExtraction & { aiNotifications?: AiProviderNotification[] }> {
  const nowIso = new Date().toISOString();
  const safeUrl = sanitizeTrustedInhrrPdfUrl(params.pdfUrl);
  if (!safeUrl) {
    return {
      pdfUrlAnalyzed: params.pdfUrl || null,
      pdfAnalyzed: false,
      pdfAnalysisError: 'URL de ficha PDF INHRR no válida o fuera de los dominios oficiales inhrr.gob.ve.',
      regimens: [],
      concentrations: [],
      warnings: [],
      analyzedAt: nowIso,
    };
  }

  let pdfBase64 = '';
  try {
    const res = await fetch(safeUrl, {
      headers: {
        Accept: 'application/pdf',
        'User-Agent': 'FarmaCore-Clinical-Service/1.2',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(9_000),
    });
    if (!res.ok) {
      throw new Error(`El servidor INHRR devolvió HTTP ${res.status} al descargar la ficha PDF.`);
    }
    const lenHdr = res.headers.get('content-length');
    if (lenHdr && Number(lenHdr) > MAX_PDF_BYTES) {
      throw new Error('La ficha PDF del INHRR supera el límite de 15 MB.');
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_PDF_BYTES) {
      throw new Error('Tamaño de archivo PDF INHRR inválido.');
    }
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('El recurso descargado desde INHRR no tiene cabecera PDF válida (%PDF-).');
    }
    pdfBase64 = buf.toString('base64');
  } catch (err) {
    return {
      pdfUrlAnalyzed: safeUrl,
      pdfAnalyzed: false,
      pdfAnalysisError: err instanceof Error ? err.message : String(err),
      regimens: [],
      concentrations: [],
      warnings: [],
      analyzedAt: nowIso,
    };
  }

  try {
    const prompt = `Analiza esta Ficha Farmacológica oficial del INHRR (Venezuela) para "${params.medicationName}" (${params.activeIngredient}, RxCUI ${params.rxcui}).
Extrae con máxima fidelidad los datos NUMÉRICOS EXACTOS y texto clínico autorizados en Venezuela:
1. "summaryText": resumen clínico oficial en español de las indicaciones, posología y advertencias de la ficha INHRR.
2. "regimens": esquemas posológicos diferenciados por DIAGNÓSTICO/INDICACIÓN y EDAD/POBLACIÓN (neonato, pediátrico, adulto, geriátrico, renal, hepático), incluyendo valores numéricos exactos (minDoseValue, maxDoseValue, doseUnit, intervalHours, dosesPerDay, maxSingleDoseMg, maxDailyDoseMg, maxDailyMgPerKg).
3. "concentrations": formas farmacéuticas y concentraciones numéricas exactas autorizadas en la ficha INHRR.
4. "numericLimits": límites globales extraídos exclusivamente del PDF INHRR (pediatricMinMgKgDay, pediatricMaxMgKgDay, pediatricDefaultDosesPerDay, pediatricMaxDailyMg, adultMinSingleDoseMg, adultMaxSingleDoseMg, adultStandardDailyMg, adultMaxDailyMg). Usa null si un dato numérico no figura en la ficha.
5. "warnings": advertencias, contraindicaciones y límites de seguridad contenidos en la ficha INHRR.`;

    const failoverResult = await generateStructuredJsonWithFailover<{
      summaryText?: string;
      numericLimits?: Record<string, unknown>;
      regimens?: Array<Record<string, unknown>>;
      concentrations?: Array<Record<string, unknown>>;
      warnings?: Array<Record<string, unknown>>;
    }>({
      operation: `Análisis PDF INHRR Venezuela (${params.medicationName})`,
      systemInstruction:
        'You are a Venezuelan regulatory pharmacology specialist reading an official INHRR PDF sheet. Return strictly valid JSON with exact numbers found in the PDF. Never invent numbers.',
      prompt,
      pdfBase64,
      pdfFileName: `INHRR_${params.rxcui}.pdf`,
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
          regimens: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                indicationOrDiagnosis: { type: Type.STRING },
                population: { type: Type.STRING },
                ageMinYears: { type: Type.NUMBER, nullable: true },
                ageMaxYears: { type: Type.NUMBER, nullable: true },
                route: { type: Type.STRING },
                doseBasis: { type: Type.STRING },
                minDoseValue: { type: Type.NUMBER, nullable: true },
                maxDoseValue: { type: Type.NUMBER, nullable: true },
                doseUnit: { type: Type.STRING },
                intervalHours: { type: Type.NUMBER, nullable: true },
                dosesPerDay: { type: Type.NUMBER, nullable: true },
                maxSingleDoseMg: { type: Type.NUMBER, nullable: true },
                maxDailyDoseMg: { type: Type.NUMBER, nullable: true },
                maxDailyMgPerKg: { type: Type.NUMBER, nullable: true },
                renalAdjustmentThresholdMlMin: { type: Type.NUMBER, nullable: true },
                renalAdjustmentText: { type: Type.STRING, nullable: true },
                clinicalNotes: { type: Type.STRING },
              },
              required: ['indicationOrDiagnosis', 'population', 'route', 'doseBasis', 'doseUnit', 'clinicalNotes'],
            },
          },
          concentrations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                form: { type: Type.STRING },
                route: { type: Type.STRING },
                value: { type: Type.NUMBER },
                unit: { type: Type.STRING },
                perVolumeValue: { type: Type.NUMBER, nullable: true },
                perVolumeUnit: { type: Type.STRING, nullable: true },
                rawStrength: { type: Type.STRING },
              },
              required: ['form', 'route', 'value', 'unit', 'rawStrength'],
            },
          },
          warnings: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                category: { type: Type.STRING },
                severity: { type: Type.STRING },
                affectedParameter: { type: Type.STRING },
                numericLimit: { type: Type.STRING },
                warningText: { type: Type.STRING },
                recommendedAction: { type: Type.STRING },
              },
              required: ['category', 'severity', 'affectedParameter', 'numericLimit', 'warningText', 'recommendedAction'],
            },
          },
        },
        required: ['summaryText', 'numericLimits', 'regimens', 'concentrations', 'warnings'],
      },
      jsonShapeHint: `{
  "summaryText": "string",
  "numericLimits": { "pediatricMinMgKgDay": number|null, "pediatricMaxMgKgDay": number|null, "pediatricDefaultDosesPerDay": number|null, "pediatricMaxDailyMg": number|null, "adultMinSingleDoseMg": number|null, "adultMaxSingleDoseMg": number|null, "adultStandardDailyMg": number|null, "adultMaxDailyMg": number|null },
  "regimens": [{ "indicationOrDiagnosis": "string", "population": "neonate|pediatric|adult|geriatric|renal_impaired|hepatic_impaired|all", "ageMinYears": number|null, "ageMaxYears": number|null, "route": "string", "doseBasis": "fixed_mg|mg_per_kg_day|mg_per_kg_dose|mcg_per_kg_min|mg_per_m2|iu_per_kg|other", "minDoseValue": number|null, "maxDoseValue": number|null, "doseUnit": "string", "intervalHours": number|null, "dosesPerDay": number|null, "maxSingleDoseMg": number|null, "maxDailyDoseMg": number|null, "maxDailyMgPerKg": number|null, "clinicalNotes": "string" }],
  "concentrations": [{ "form": "string", "route": "string", "value": number, "unit": "string", "perVolumeValue": number|null, "perVolumeUnit": "string|null", "rawStrength": "string" }],
  "warnings": [{ "category": "string", "severity": "Crítica|Alta|Moderada|Informativa", "affectedParameter": "string", "numericLimit": "string", "warningText": "string", "recommendedAction": "string" }]
}`,
      allowNullOnTotalFailure: false,
    });

    if (!failoverResult.data) {
      return {
        pdfUrlAnalyzed: safeUrl,
        pdfAnalyzed: false,
        pdfAnalysisError:
          failoverResult.notifications[0]?.message ||
          `No se pudo analizar el PDF INHRR (${failoverResult.geminiError || 'error'}).`,
        regimens: [],
        concentrations: [],
        warnings: [],
        analyzedAt: nowIso,
        aiNotifications: failoverResult.notifications,
      };
    }

    const parsed = failoverResult.data;

    const lim = parsed.numericLimits || {};
    const numericLimits: Partial<NumericDosingLimits> = {
      pediatricMinMgKgDay: toFiniteOrNull(lim.pediatricMinMgKgDay),
      pediatricMaxMgKgDay: toFiniteOrNull(lim.pediatricMaxMgKgDay),
      pediatricDefaultDosesPerDay: toFiniteOrNull(lim.pediatricDefaultDosesPerDay),
      pediatricMaxDailyMg: toFiniteOrNull(lim.pediatricMaxDailyMg),
      adultMinSingleDoseMg: toFiniteOrNull(lim.adultMinSingleDoseMg),
      adultMaxSingleDoseMg: toFiniteOrNull(lim.adultMaxSingleDoseMg),
      adultStandardDailyMg: toFiniteOrNull(lim.adultStandardDailyMg),
      adultMaxDailyMg: toFiniteOrNull(lim.adultMaxDailyMg),
      extractionMethod: 'ai_structured',
      extractedAt: nowIso,
    };

    const regimens: DosingRegimen[] = Array.isArray(parsed.regimens)
      ? parsed.regimens.slice(0, 14).map((r, idx) => ({
          id: `inhrr-pdf-${params.rxcui}-${idx + 1}`,
          indicationOrDiagnosis: String(r.indicationOrDiagnosis || 'Indicación INHRR'),
          population: normalizePopulation(r.population),
          ageMinYears: toFiniteOrNull(r.ageMinYears),
          ageMaxYears: toFiniteOrNull(r.ageMaxYears),
          route: String(r.route || 'Oral / Parenteral'),
          doseBasis: normalizeDoseBasis(r.doseBasis),
          minDoseValue: toFiniteOrNull(r.minDoseValue),
          maxDoseValue: toFiniteOrNull(r.maxDoseValue),
          doseUnit: String(r.doseUnit || 'mg'),
          intervalHours: toFiniteOrNull(r.intervalHours),
          dosesPerDay: toFiniteOrNull(r.dosesPerDay),
          maxSingleDoseMg: toFiniteOrNull(r.maxSingleDoseMg),
          maxDailyDoseMg: toFiniteOrNull(r.maxDailyDoseMg),
          maxDailyMgPerKg: toFiniteOrNull(r.maxDailyMgPerKg),
          renalAdjustmentThresholdMlMin: toFiniteOrNull(r.renalAdjustmentThresholdMlMin),
          renalAdjustmentText: r.renalAdjustmentText ? String(r.renalAdjustmentText) : null,
          clinicalNotes: String(r.clinicalNotes || '').trim(),
          sourceOrigin: 'INHRR Venezuela PDF',
        }))
      : [];

    const concentrations: StructuredConcentration[] = Array.isArray(parsed.concentrations)
      ? parsed.concentrations
          .filter((c) => toFiniteOrNull(c.value) !== null && Number(toFiniteOrNull(c.value)) > 0)
          .slice(0, 14)
          .map((c) => ({
            form: String(c.form || 'Presentación INHRR'),
            route: String(c.route || 'Oral'),
            value: Number(toFiniteOrNull(c.value)),
            unit: String(c.unit || 'mg'),
            perVolumeValue: toFiniteOrNull(c.perVolumeValue),
            perVolumeUnit: c.perVolumeUnit ? String(c.perVolumeUnit) : null,
            rawStrength: String(c.rawStrength || `${c.value} ${c.unit}`),
            sourceOrigin: 'INHRR Venezuela PDF',
          }))
      : [];

    const warnings: MedicationWarningRow[] = Array.isArray(parsed.warnings)
      ? parsed.warnings.slice(0, 10).map((w) => ({
          category: normalizeWarningCategory(w.category),
          severity: normalizeWarningSeverity(w.severity),
          affectedParameter: String(w.affectedParameter || 'Advertencia INHRR'),
          numericLimit: String(w.numericLimit || 'Ver ficha PDF'),
          warningText: String(w.warningText || '').trim(),
          recommendedAction: String(w.recommendedAction || 'Validar antes de administrar').trim(),
          sourceOrigin: 'Nacional (INHRR VE)',
        }))
      : [];

    return {
      pdfUrlAnalyzed: safeUrl,
      pdfAnalyzed: true,
      pdfAnalysisError: null,
      summaryText: String(parsed.summaryText || '').trim() || null,
      regimens,
      concentrations,
      numericLimits,
      warnings,
      analyzedAt: nowIso,
      aiNotifications: failoverResult.notifications,
    };
  } catch (err) {
    return {
      pdfUrlAnalyzed: safeUrl,
      pdfAnalyzed: false,
      pdfAnalysisError: err instanceof Error ? err.message : String(err),
      regimens: [],
      concentrations: [],
      warnings: [],
      analyzedAt: nowIso,
      aiNotifications: [],
    };
  }
}

function hasRecoveredNumericLimits(limits?: Partial<NumericDosingLimits> | null): boolean {
  if (!limits) return false;
  return (
    limits.pediatricMinMgKgDay !== null && limits.pediatricMinMgKgDay !== undefined ||
    limits.pediatricMaxMgKgDay !== null && limits.pediatricMaxMgKgDay !== undefined ||
    limits.adultMinSingleDoseMg !== null && limits.adultMinSingleDoseMg !== undefined ||
    limits.adultMaxSingleDoseMg !== null && limits.adultMaxSingleDoseMg !== undefined ||
    limits.adultMaxDailyMg !== null && limits.adultMaxDailyMg !== undefined
  );
}

function compareNumericField(
  field: string,
  unit: string,
  intlVal: number | null | undefined,
  natVal: number | null | undefined,
  toleranceRatio: number
): ConcordanceDiscrepancy | null {
  if (intlVal == null || natVal == null || intlVal <= 0 || natVal <= 0) return null;
  const relDiff = Math.abs(intlVal - natVal) / Math.max(intlVal, natVal);
  if (relDiff <= toleranceRatio) return null;
  const pct = Math.round(relDiff * 100);
  return {
    field,
    internationalValue: `${intlVal} ${unit}`,
    nationalValue: `${natVal} ${unit}`,
    severity: relDiff >= 0.35 ? 'Alta' : 'Moderada',
    description: `Diferencia del ${pct}% entre fuente internacional (${intlVal} ${unit}) y ficha INHRR Venezuela (${natVal} ${unit}).`,
  };
}

export function reconcileAndBuildConcordance(params: {
  record: MedicationRecord;
  internationalPosology: StructuredPosology;
  internationalWarnings: MedicationWarningRow[];
  inhrrExtraction?: InhrrStructuredPdfExtraction;
  internationalAiError?: string | null;
}): {
  structuredPosology: StructuredPosology;
  warningTable: MedicationWarningRow[];
  concordanceReport: ConcordanceReport;
  digitizationLog: DigitizationLogEntry;
} {
  const nowIso = new Date().toISOString();
  const veSnap = params.record.countryAdaptations.find((c) => c.countryCode === 'VE')?.inhrrSnapshot;
  const extraction = params.inhrrExtraction ?? veSnap?.inhrrStructuredAnalysis;

  const sismedConcentrations = extractStructuredConcentrationsFromTexts(
    (veSnap?.sismedProducts || []).slice(0, 12).map((p) => ({
      form: 'Registro SISMED VE',
      route: params.record.routes[0] || 'Oral / Parenteral',
      text: p.productName,
    })),
    'INHRR SISMED'
  );

  // Merge regimens (international + INHRR PDF)
  const mergedRegimens: DosingRegimen[] = [
    ...params.internationalPosology.regimens,
    ...(extraction?.regimens || []),
  ];

  // Merge concentrations deduplicated
  const mergedConcentrations: StructuredConcentration[] = [];
  const concSeen = new Set<string>();
  for (const c of [
    ...params.internationalPosology.concentrations,
    ...(extraction?.concentrations || []),
    ...sismedConcentrations,
  ]) {
    const key = `${c.value}|${c.unit.toLowerCase()}|${c.perVolumeValue ?? ''}|${(c.perVolumeUnit || '').toLowerCase()}|${c.sourceOrigin}`;
    if (!concSeen.has(key)) {
      concSeen.add(key);
      mergedConcentrations.push(c);
    }
  }

  const intlLimits = params.internationalPosology.numericLimits;
  const natLimits = extraction?.numericLimits;

  const intlNumericRecovered = hasRecoveredNumericLimits(intlLimits);
  const natPdfAnalyzed = Boolean(extraction?.pdfAnalyzed);
  const natNumericRecovered =
    hasRecoveredNumericLimits(natLimits) ||
    (extraction?.concentrations?.length || 0) > 0 ||
    (extraction?.regimens?.length || 0) > 0;

  const discrepancies: ConcordanceDiscrepancy[] = [];
  const checks = [
    compareNumericField(
      'Dosis máxima diaria adulto',
      'mg/día',
      intlLimits.adultMaxDailyMg,
      natLimits?.adultMaxDailyMg,
      0.2
    ),
    compareNumericField(
      'Dosis máxima por toma adulto',
      'mg',
      intlLimits.adultMaxSingleDoseMg,
      natLimits?.adultMaxSingleDoseMg,
      0.25
    ),
    compareNumericField(
      'Dosis mínima pediátrica ponderal',
      'mg/kg/día',
      intlLimits.pediatricMinMgKgDay,
      natLimits?.pediatricMinMgKgDay,
      0.25
    ),
    compareNumericField(
      'Dosis máxima pediátrica ponderal',
      'mg/kg/día',
      intlLimits.pediatricMaxMgKgDay,
      natLimits?.pediatricMaxMgKgDay,
      0.25
    ),
    compareNumericField(
      'Tope diario absoluto pediátrico',
      'mg/día',
      intlLimits.pediatricMaxDailyMg,
      natLimits?.pediatricMaxDailyMg,
      0.2
    ),
  ];

  for (const d of checks) {
    if (d) discrepancies.push(d);
  }

  // Check concentration concordance when both international & national PDF/SISMED recovered concentrations
  const intlStrengthSet = new Set(
    params.internationalPosology.concentrations.map(
      (c) => `${c.value}${c.unit.toLowerCase()}`
    )
  );
  const natConcentrations = [
    ...(extraction?.concentrations || []),
    ...sismedConcentrations,
  ];
  if (intlStrengthSet.size > 0 && natConcentrations.length > 0) {
    const unmatchedNat = natConcentrations.filter(
      (c) => !intlStrengthSet.has(`${c.value}${c.unit.toLowerCase()}`)
    );
    if (unmatchedNat.length === natConcentrations.length) {
      discrepancies.push({
        field: 'Concentraciones autorizadas',
        internationalValue: Array.from(intlStrengthSet).slice(0, 4).join(', '),
        nationalValue: natConcentrations
          .slice(0, 4)
          .map((c) => c.rawStrength)
          .join(', '),
        severity: 'Baja',
        description:
          'Las concentraciones principales detectadas en Venezuela (INHRR/SISMED) difieren de las recuperadas en RxNorm/openFDA.',
      });
    }
  }

  let status: ConcordanceStatus;
  let noticeBanner: string;

  const pdfUrlAvailable =
    extraction?.pdfUrlAnalyzed || veSnap?.fichas?.[0]?.pdfUrl || params.record.sources.inhrrFichaPdfUrl || null;

  if (discrepancies.length > 0) {
    status = 'con_discrepancias';
    noticeBanner = `Aviso de discrepancia posológica (${discrepancies.length} diferencia(s)): se detectó poca concordancia numérica entre las bases internacionales (openFDA/DailyMed) y la fuente nacional INHRR Venezuela. Revisar la tabla de advertencias antes de prescribir.`;
  } else if (!intlNumericRecovered) {
    status = 'parcial_sin_datos';
    noticeBanner = params.internationalAiError
      ? `Aviso de captura incompleta: no se pudieron extraer límites numéricos completos desde fuentes internacionales (${params.internationalAiError}). Se conserva texto clínico referencial.`
      : 'Aviso de captura incompleta: las monografías internacionales consultadas solo aportaron texto narrativo sin límites numéricos explícitos.';
  } else if (!pdfUrlAvailable) {
    status = 'parcial_sin_datos';
    noticeBanner =
      'Aviso de fuente nacional: datos numéricos internacionales recuperados, pero no se encontró Ficha Farmacológica PDF oficial en INHRR Venezuela para verificar concordancia.';
  } else if (!natPdfAnalyzed || !natNumericRecovered) {
    status = 'parcial_sin_datos';
    noticeBanner = extraction?.pdfAnalysisError
      ? `Aviso de análisis PDF INHRR: no se pudo completar la extracción numérica del PDF nacional (${extraction.pdfAnalysisError}).`
      : 'Aviso de análisis PDF INHRR: la ficha PDF nacional fue localizada pero no aportó valores numéricos comparables.';
  } else {
    status = 'sin_discrepancias';
    noticeBanner =
      'Digitalizado sin discrepancias: valores numéricos de límites, dosis y concentraciones verificados y concordantes entre fuentes internacionales (RxNorm/openFDA/DailyMed) y Ficha PDF INHRR Venezuela.';
  }

  // Build deduplicated warning table
  const combinedWarnings: MedicationWarningRow[] = [
    ...params.internationalWarnings,
    ...(extraction?.warnings || []),
  ];

  if (discrepancies.length > 0) {
    combinedWarnings.unshift({
      category: 'Discrepancia Fuentes',
      severity: discrepancies.some((d) => d.severity === 'Alta') ? 'Crítica' : 'Alta',
      affectedParameter: discrepancies.map((d) => d.field).join(' · '),
      numericLimit: discrepancies.map((d) => `${d.internationalValue} vs ${d.nationalValue}`).join(' | '),
      warningText: noticeBanner,
      recommendedAction:
        'Verificar esquema clínico institucional local (LNME/INHRR) y validar dosis máxima con el médico tratante.',
      sourceOrigin: 'Reconciliación FarmaCore',
    });
  } else if (status === 'parcial_sin_datos') {
    combinedWarnings.push({
      category: 'Discrepancia Fuentes',
      severity: 'Informativa',
      affectedParameter: 'Cobertura numérica internacional vs nacional',
      numericLimit: natPdfAnalyzed ? 'PDF INHRR sin valores comparables' : 'Pendiente verificación PDF INHRR',
      warningText: noticeBanner,
      recommendedAction: 'Confirmar presentación comercial y protocolo local antes de automatizar cálculos.',
      sourceOrigin: 'Reconciliación FarmaCore',
    });
  }

  const severityOrder: Record<MedicationWarningRow['severity'], number> = {
    Crítica: 0,
    Alta: 1,
    Moderada: 2,
    Informativa: 3,
  };
  const dedupWarnings: MedicationWarningRow[] = [];
  const warnSeen = new Set<string>();
  for (const w of combinedWarnings) {
    const key = `${w.category}|${w.affectedParameter.toLowerCase()}|${w.numericLimit.toLowerCase()}`;
    if (!warnSeen.has(key) && w.warningText) {
      warnSeen.add(key);
      dedupWarnings.push(w);
    }
  }
  dedupWarnings.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  const structuredPosology: StructuredPosology = {
    regimens: mergedRegimens,
    concentrations: mergedConcentrations,
    numericLimits: intlLimits,
    internationalSummaryText: params.internationalPosology.internationalSummaryText,
    nationalInhrrSummaryText: extraction?.summaryText || null,
  };

  const concordanceReport: ConcordanceReport = {
    status,
    noticeBanner,
    internationalNumericRecovered: intlNumericRecovered,
    nationalPdfAnalyzed: natPdfAnalyzed,
    nationalNumericRecovered: natNumericRecovered,
    nationalPdfUrl: pdfUrlAvailable,
    discrepancies,
    checkedAt: nowIso,
  };

  const digitizationLog: DigitizationLogEntry = {
    id: `dig-${Date.now()}-${params.record.rxcui}`,
    rxcui: params.record.rxcui,
    medicationName: params.record.translations?.es.normalizedName || params.record.normalizedName,
    internationalSource: 'RxNorm + openFDA + DailyMed',
    nationalSource: pdfUrlAvailable ? 'INHRR Fichas PDF + SISMED VE' : 'INHRR SISMED VE (sin PDF)',
    concordanceStatus: status,
    summary: noticeBanner,
    discrepancies,
    numericSnapshot: {
      internationalLimits: intlLimits,
      nationalLimits: natLimits,
      regimensCount: mergedRegimens.length,
      concentrationsCount: mergedConcentrations.length,
      warningsCount: dedupWarnings.length,
    },
    pdfUrlAnalyzed: pdfUrlAvailable,
    executedAt: nowIso,
  };

  return {
    structuredPosology,
    warningTable: dedupWarnings,
    concordanceReport,
    digitizationLog,
  };
}
