import { Type } from '@google/genai';
import type {
  AiProviderNotification,
  LocalizedMedicationFields,
  MedicationRecord,
} from '../types/pharmacology.ts';
import { generateStructuredJsonWithFailover } from './aiProvider.ts';

export async function buildBilingualTranslationsWithNotifications(
  record: MedicationRecord
): Promise<{
  es: LocalizedMedicationFields;
  en: LocalizedMedicationFields;
  aiNotifications: AiProviderNotification[];
}> {
  const sourceEn: LocalizedMedicationFields = {
    normalizedName: record.normalizedName,
    drugType: record.drugType,
    atcDescription: record.atcDescription,
    indications: record.indications,
    whoEmlNotes: record.whoEml.notes,
    pediatricSummary: record.posology.pediatric.summary,
    pediatricWeightLabel: record.posology.pediatric.weightBasedMgKgDay,
    pediatricRenalAdjustment: record.posology.pediatric.renalAdjustment,
    adultSummary: record.posology.adult.summary,
    adultStandardDose: record.posology.adult.standardDose,
    adultMaxDaily: record.posology.adult.maxDaily,
    adultRenalAdjustment: record.posology.adult.renalAdjustment,
    adultHepaticAdjustment: record.posology.adult.hepaticAdjustment,
    routes: record.routes,
    contraindications: record.contraindications,
    warnings: record.warnings,
    interactions: record.interactions,
  };

  try {
    const prompt = `Translate and clinically structure the following English pharmacological monograph fields into accurate medical Spanish (Spain/Latin America DCI standard). Keep drug codes, units (mg, kg, mL, h), and numbers exact. Do not omit clinical details.

Input JSON:
${JSON.stringify({
  normalizedName: sourceEn.normalizedName,
  drugType: sourceEn.drugType,
  atcDescription: sourceEn.atcDescription,
  indications: sourceEn.indications.slice(0, 1400),
  pediatricSummary: sourceEn.pediatricSummary.slice(0, 1200),
  adultSummary: sourceEn.adultSummary.slice(0, 1200),
  adultStandardDose: sourceEn.adultStandardDose,
  adultMaxDaily: sourceEn.adultMaxDaily,
  routes: sourceEn.routes,
  contraindications: sourceEn.contraindications.slice(0, 6),
  warnings: sourceEn.warnings.slice(0, 5),
})}`;

    const failoverResult = await generateStructuredJsonWithFailover<Partial<LocalizedMedicationFields>>({
      operation: `Traducción clínica bilingüe (${record.normalizedName})`,
      systemInstruction:
        'You are a clinical pharmacology translator. Return strictly valid JSON matching the schema in medical Spanish.',
      prompt,
      geminiSchema: {
        type: Type.OBJECT,
        properties: {
          normalizedName: { type: Type.STRING },
          drugType: { type: Type.STRING },
          atcDescription: { type: Type.STRING },
          indications: { type: Type.STRING },
          pediatricSummary: { type: Type.STRING },
          adultSummary: { type: Type.STRING },
          adultStandardDose: { type: Type.STRING },
          adultMaxDaily: { type: Type.STRING },
          routes: { type: Type.ARRAY, items: { type: Type.STRING } },
          contraindications: { type: Type.ARRAY, items: { type: Type.STRING } },
          warnings: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: [
          'normalizedName',
          'drugType',
          'atcDescription',
          'indications',
          'pediatricSummary',
          'adultSummary',
          'routes',
          'contraindications',
        ],
      },
      jsonShapeHint: `{
  "normalizedName": "string",
  "drugType": "string",
  "atcDescription": "string",
  "indications": "string",
  "pediatricSummary": "string",
  "adultSummary": "string",
  "adultStandardDose": "string",
  "adultMaxDaily": "string",
  "routes": ["string"],
  "contraindications": ["string"],
  "warnings": ["string"]
}`,
      allowNullOnTotalFailure: true,
    });

    const parsed = failoverResult.data;
    if (!parsed) {
      return {
        es: sourceEn,
        en: sourceEn,
        aiNotifications: failoverResult.notifications,
      };
    }

    const esTranslated: LocalizedMedicationFields = {
      normalizedName: parsed.normalizedName || sourceEn.normalizedName,
      drugType: parsed.drugType || sourceEn.drugType,
      atcDescription: parsed.atcDescription || sourceEn.atcDescription,
      indications: parsed.indications || sourceEn.indications,
      whoEmlNotes:
        'Clasificación evaluada automáticamente mediante código ATC y Lista Modelo OMS (WHO EML).',
      pediatricSummary: parsed.pediatricSummary || sourceEn.pediatricSummary,
      pediatricWeightLabel: 'Según protocolo clínico y sección Pediatric Use SPL',
      pediatricRenalAdjustment: 'Evaluar TFG pediátrica (Schwartz) antes de ajustar.',
      adultSummary: parsed.adultSummary || sourceEn.adultSummary,
      adultStandardDose: parsed.adultStandardDose || sourceEn.adultStandardDose,
      adultMaxDaily: parsed.adultMaxDaily || sourceEn.adultMaxDaily,
      adultRenalAdjustment:
        'Ajustar según aclaramiento de creatinina si la eliminación renal supera el 50%.',
      adultHepaticAdjustment: 'Monitorizar transaminasas en insuficiencia hepática moderada o grave.',
      routes: Array.isArray(parsed.routes) && parsed.routes.length ? parsed.routes : sourceEn.routes,
      contraindications:
        Array.isArray(parsed.contraindications) && parsed.contraindications.length
          ? parsed.contraindications
          : sourceEn.contraindications,
      warnings:
        Array.isArray(parsed.warnings) && parsed.warnings.length
          ? parsed.warnings
          : sourceEn.warnings,
      interactions: sourceEn.interactions,
    };

    return {
      es: esTranslated,
      en: sourceEn,
      aiNotifications: failoverResult.notifications,
    };
  } catch (err) {
    console.error('Bilingual translation fallback used:', err instanceof Error ? err.message : err);
    return { es: sourceEn, en: sourceEn, aiNotifications: [] };
  }
}

export async function buildBilingualTranslationsForRecord(
  record: MedicationRecord
): Promise<{ es: LocalizedMedicationFields; en: LocalizedMedicationFields }> {
  const { es, en } = await buildBilingualTranslationsWithNotifications(record);
  return { es, en };
}

export function applyLanguageToRecord(
  record: MedicationRecord,
  lang: 'es' | 'en'
): MedicationRecord {
  const loc = record.translations?.[lang];
  if (!loc) return record;
  return {
    ...record,
    normalizedName: loc.normalizedName,
    drugType: loc.drugType,
    atcDescription: loc.atcDescription,
    indications: loc.indications,
    whoEml: {
      ...record.whoEml,
      notes: loc.whoEmlNotes,
    },
    posology: {
      pediatric: {
        ...record.posology.pediatric,
        summary: loc.pediatricSummary,
        weightBasedMgKgDay: loc.pediatricWeightLabel,
        renalAdjustment: loc.pediatricRenalAdjustment,
      },
      adult: {
        ...record.posology.adult,
        summary: loc.adultSummary,
        standardDose: loc.adultStandardDose,
        maxDaily: loc.adultMaxDaily,
        renalAdjustment: loc.adultRenalAdjustment,
        hepaticAdjustment: loc.adultHepaticAdjustment,
      },
    },
    routes: loc.routes,
    contraindications: loc.contraindications,
    warnings: loc.warnings,
    interactions: loc.interactions,
  };
}
