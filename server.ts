import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  clearAiNotifications,
  getAiProviderStatus,
  getRecentAiNotifications,
} from './src/server/aiProvider.ts';
import {
  discoverSourceCatalog,
  getExpansionProgramStatus,
  runDailyExpansionBatch,
  startExpansionScheduler,
} from './src/server/expansionWorker.ts';
import { captureCountryDataForMedication } from './src/server/countryCaptureEngine.ts';
import {
  ingestMedicationFromPublicApis,
  refreshExistingMedicationFromLiveSources,
} from './src/server/federatedSources.ts';
import {
  enrichMedicationWithInhrr,
  searchInhrrVenezuela,
} from './src/server/inhrrVenezuela.ts';
import {
  getFarmatodoCities,
  searchFarmatodoByCountry,
} from './src/server/farmatodoVenezuela.ts';
import {
  getPharmacyCities,
  parsePharmacyChain,
  searchVtexPharmacy,
} from './src/server/venezuelaPharmacies.ts';
import { hashApiKey, pharmacologyStore } from './src/server/postgresStore.ts';
import {
  extractRegulatoryAdaptationsWithAi,
  type RegulatoryExtractRequest,
} from './src/server/regulatoryAgent.ts';
import { COUNTRY_PROFILES } from './src/server/seedCatalog.ts';
import { buildSourceZipArchive } from './src/server/sourceZipExport.ts';
import { applyLanguageToRecord } from './src/server/translator.ts';
import type {
  AiProviderNotification,
  ConcordanceStatus,
  CountryCode,
  DigitizationLogEntry,
  MedicationRecord,
  SupportedLang,
  SyncAuditEntry,
} from './src/types/pharmacology.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

function parseLang(raw: unknown): SupportedLang {
  return String(raw || '').toLowerCase() === 'en' ? 'en' : 'es';
}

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

function parseCountryCode(raw: unknown): CountryCode {
  const code = String(raw || 'GLOBAL_WHO').trim().toUpperCase() as CountryCode;
  return VALID_COUNTRY_CODES.has(code) ? code : 'GLOBAL_WHO';
}

// Middleware: validates API key if provided (or when strict external route enforces it)
function validateExternalApiKey(options: { required: boolean }) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const headerKey =
        (req.headers['x-api-key'] as string | undefined) ||
        (req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice(7).trim()
          : undefined);

      if (!headerKey) {
        if (options.required) {
          res.status(401).json({
            error: 'Unauthorized',
            message: 'Se requiere cabecera X-API-Key o Authorization: Bearer <API_KEY>.',
          });
          return;
        }
        next();
        return;
      }

      const hashed = hashApiKey(headerKey);
      const entry = await pharmacologyStore.getApiKey(hashed);

      if (!entry || !entry.active) {
        res.status(401).json({
          error: 'InvalidApiKey',
          message: 'La API Key proporcionada no es válida o fue revocada.',
        });
        return;
      }

      await pharmacologyStore.touchApiKey(hashed);
      next();
    } catch (err) {
      next(err);
    }
  };
}

const app = express();
app.use(cors());

// Dedicated 25 MB parser for official regulatory PDF uploads to the AI reader agent
app.post(
  '/api/v1/regulatory/extract',
  express.json({ limit: '25mb' }),
  validateExternalApiKey({ required: false }),
  async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Partial<RegulatoryExtractRequest>;
      if (!body.countryCode || !body.sourceType) {
        res.status(400).json({
          error: 'InvalidRegulatoryRequest',
          message: 'Debes indicar countryCode y sourceType (pdf_base64, url o text).',
        });
        return;
      }

      const result = await extractRegulatoryAdaptationsWithAi({
        countryCode: body.countryCode,
        authority: body.authority,
        documentTitle: body.documentTitle,
        sourceType: body.sourceType,
        pdfBase64: body.pdfBase64,
        fileName: body.fileName,
        sourceUrl: body.sourceUrl,
        textContent: body.textContent,
        registryUrl: body.registryUrl,
        autoIngestMissing: Boolean(body.autoIngestMissing),
      });

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isOpenRouterOrGeminiErr =
        msg.includes('GEMINI_API_KEY') ||
        msg.includes('OPENROUTER_API_KEY') ||
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('403') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('OpenRouter');

      res.status(isOpenRouterOrGeminiErr ? 503 : 400).json({
        error: isOpenRouterOrGeminiErr ? 'AiProvidersUnavailable' : 'RegulatoryExtractionFailed',
        message: msg,
        providerStatus: getAiProviderStatus(),
        aiNotifications: getRecentAiNotifications(5),
      });
    }
  }
);

// Raw binary PDF upload route (avoids +33% base64 JSON inflation)
app.post(
  '/api/v1/regulatory/extract-pdf',
  express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '16mb' }),
  validateExternalApiKey({ required: false }),
  async (req: Request, res: Response) => {
    try {
      const countryCode = String(req.query.countryCode || 'VE').trim().toUpperCase() as CountryCode;
      const authority = req.query.authority ? String(req.query.authority).trim() : undefined;
      const documentTitle = req.query.documentTitle ? String(req.query.documentTitle).trim() : undefined;
      const fileName = req.query.fileName ? String(req.query.fileName).trim() : undefined;
      const registryUrl = req.query.registryUrl ? String(req.query.registryUrl).trim() : undefined;
      const autoIngestMissing = req.query.autoIngestMissing === 'true';

      const pdfBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (pdfBuffer.byteLength === 0) {
        res.status(400).json({
          error: 'EmptyPdfBody',
          message: 'No se recibieron bytes del archivo PDF.',
        });
        return;
      }

      const result = await extractRegulatoryAdaptationsWithAi({
        countryCode,
        authority,
        documentTitle,
        sourceType: 'pdf_buffer',
        pdfBuffer,
        fileName,
        registryUrl,
        autoIngestMissing,
      });

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isOpenRouterOrGeminiErr =
        msg.includes('GEMINI_API_KEY') ||
        msg.includes('OPENROUTER_API_KEY') ||
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('403') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('OpenRouter');

      res.status(isOpenRouterOrGeminiErr ? 503 : 400).json({
        error: isOpenRouterOrGeminiErr ? 'AiProvidersUnavailable' : 'RegulatoryExtractionFailed',
        message: msg,
        providerStatus: getAiProviderStatus(),
        aiNotifications: getRecentAiNotifications(5),
      });
    }
  }
);

app.use(express.json({ limit: '1mb' }));

app.get('/api/v1/ai/notifications', (_req: Request, res: Response) => {
  res.json({
    providerStatus: getAiProviderStatus(),
    notifications: getRecentAiNotifications(25),
  });
});

app.delete('/api/v1/ai/notifications', (_req: Request, res: Response) => {
  clearAiNotifications();
  res.json({
    cleared: true,
    providerStatus: getAiProviderStatus(),
    notifications: [],
  });
});

// --- REST API v1 for External Clinical Software & React Frontend ---

app.get('/api/v1/health', async (_req: Request, res: Response) => {
  try {
    const expansionStatus = await getExpansionProgramStatus();
    res.json({
      status: 'ok',
      service: 'FarmaCore Clinical Pharmacology API',
      version: '1.1.0',
      storageMode: expansionStatus.storageMode,
      medicationsCount: expansionStatus.totalMedicationsStored,
      countriesSupported: COUNTRY_PROFILES.length,
      languagesSupported: ['es', 'en'],
      expansionStatus,
      sources: [
        'RxNav/RxNorm',
        'RxClass ATC',
        'openFDA Drug Label',
        'DailyMed SPL v2',
        'MedlinePlus Connect',
        'WHO EML',
        'VE MPPS/INHRR (LNME)',
      ],
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: 'HealthCheckFailed', message: String(err) });
  }
});

app.get('/api/v1/countries', (_req: Request, res: Response) => {
  res.json({
    data: COUNTRY_PROFILES,
    whoEmlReference:
      'https://www.who.int/groups/expert-committee-on-selection-and-use-of-essential-medicines/essential-medicines-lists',
    venezuelaInhrrReference: 'https://inhrr.gob.ve/',
  });
});

app.get('/api/v1/medications', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const qRaw = String(req.query.q || '').trim();
    const q = qRaw.toLowerCase();
    const drugType = String(req.query.drugType || '').trim().toLowerCase();
    const route = String(req.query.route || '').trim().toLowerCase();
    const atc = String(req.query.atc || '').trim().toLowerCase();
    const country = String(req.query.country || '').trim().toUpperCase();
    const whoEml = String(req.query.whoEml || '').trim().toLowerCase();
    const lang = parseLang(req.query.lang);
    const autoIngest = req.query.autoIngest !== 'false';
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const allMeds = await pharmacologyStore.getAllMedications();
    let results = allMeds.map((m) => applyLanguageToRecord(m, lang));
    let autoCaptured = false;
    let aiNotifications: AiProviderNotification[] = [];

    const applyFilters = (list: MedicationRecord[]) => {
      let filtered = list;
      if (q) {
        filtered = filtered.filter((med) => {
          const haystack = [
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
          return haystack.includes(q);
        });
      }

      if (drugType && drugType !== 'all') {
        filtered = filtered.filter((med) => med.drugType.toLowerCase().includes(drugType));
      }

      if (route && route !== 'all') {
        filtered = filtered.filter((med) =>
          med.routes.some((r) => r.toLowerCase().includes(route))
        );
      }

      if (atc) {
        filtered = filtered.filter((med) => med.atcCode.toLowerCase().startsWith(atc));
      }

      if (whoEml && whoEml !== 'all') {
        filtered = filtered.filter((med) => med.whoEml.status.toLowerCase() === whoEml);
      }

      if (
        req.query.strictCountry === 'true' &&
        country &&
        country !== 'GLOBAL_WHO' &&
        country !== 'ALL'
      ) {
        filtered = filtered.filter((med) =>
          med.countryAdaptations.some((ca) => ca.countryCode === country)
        );
      }
      return filtered;
    };

    results = applyFilters(results);

    // Auto-capture and persist any newly queried medication into the local/PostgreSQL database
    if (results.length === 0 && autoIngest && qRaw.length >= 3 && qRaw.length <= 120) {
      const targetCountry = parseCountryCode(country || 'GLOBAL_WHO');
      const ingested = await ingestMedicationFromPublicApis(qRaw, {
        syncOrigin: 'Federated Live',
        countryCode: targetCountry,
      });
      if (ingested.aiNotifications?.length) {
        aiNotifications = ingested.aiNotifications;
      }
        if (ingested.record) {
        const { created, record } = await pharmacologyStore.upsertMedication(ingested.record);
        if (ingested.digitizationLog) {
          await pharmacologyStore.addDigitizationLog(ingested.digitizationLog);
        }
        await pharmacologyStore.updateExpansionItem(record.rxcui, {
          status: 'completed',
          attemptsDelta: 1,
          lastError: null,
          processedAt: new Date().toISOString(),
          sourceName: record.normalizedName,
        });
        await pharmacologyStore.addSyncAudit({
          id: `audit-query-${Date.now()}-${record.rxcui}`,
          source: ingested.sourcesQueried.join(' + '),
          queryTerm: `Auto-captura consulta: "${qRaw}" -> RxCUI ${record.rxcui}`,
          recordsAdded: created ? 1 : 0,
          recordsUpdated: created ? 0 : 1,
          status: record.concordanceReport?.status === 'con_discrepancias' ? 'partial' : 'completed',
          notes: ingested.notes,
          executedAt: new Date().toISOString(),
        });
        autoCaptured = true;
        results = [applyLanguageToRecord(record, lang)];
      }
    }

    const total = results.length;
    const paged = results.slice(offset, offset + limit);

    res.json({
      total,
      limit,
      offset,
      lang,
      countryFilter: country || 'GLOBAL_WHO',
      autoCaptured,
      aiNotifications,
      data: paged,
    });
  } catch (err) {
    res.status(500).json({ error: 'SearchFailed', message: String(err) });
  }
});

app.get('/api/v1/medications/:rxcui', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rxcui = String(req.params.rxcui || '').trim();
    const live = req.query.live === 'true';
    const autoIngest = req.query.autoIngest !== 'false';
    const lang = parseLang(req.query.lang);
    const targetCountry = parseCountryCode(req.query.country);

    let record = await pharmacologyStore.getMedication(rxcui);
    let autoCaptured = false;
    const aiNotifications: AiProviderNotification[] = [];

    if (!record && (live || (autoIngest && rxcui.length >= 2))) {
      const ingested = await ingestMedicationFromPublicApis(rxcui, {
        syncOrigin: 'Federated Live',
        countryCode: targetCountry,
      });
      if (ingested.aiNotifications?.length) {
        aiNotifications.push(...ingested.aiNotifications);
      }
      if (ingested.record) {
        const saved = await pharmacologyStore.upsertMedication(ingested.record);
        if (ingested.digitizationLog) {
          await pharmacologyStore.addDigitizationLog(ingested.digitizationLog);
        }
        record = saved.record;
        autoCaptured = true;
        await pharmacologyStore.updateExpansionItem(record.rxcui, {
          status: 'completed',
          attemptsDelta: 1,
          lastError: null,
          processedAt: new Date().toISOString(),
          sourceName: record.normalizedName,
        });
        await pharmacologyStore.addSyncAudit({
          id: `audit-get-${Date.now()}-${record.rxcui}`,
          source: ingested.sourcesQueried.join(' + '),
          queryTerm: `Auto-captura RxCUI ${rxcui} [${targetCountry}]`,
          recordsAdded: saved.created ? 1 : 0,
          recordsUpdated: saved.created ? 0 : 1,
          status: record.concordanceReport?.status === 'con_discrepancias' ? 'partial' : 'completed',
          notes: ingested.notes,
          executedAt: new Date().toISOString(),
        });
      }
    }

    if (!record) {
      res.status(404).json({
        error: 'MedicationNotFound',
        message: `No existe monografía para "${rxcui}" en la base local ni en fuentes públicas.`,
      });
      return;
    }

    if (live && !autoCaptured) {
      const { updated, audit, digitizationLog, aiNotifications: liveNotifs } =
        await refreshExistingMedicationFromLiveSources(record, { countryCode: targetCountry });
      if (liveNotifs.length > 0) aiNotifications.push(...liveNotifs);
      const saved = await pharmacologyStore.upsertMedication(updated);
      await pharmacologyStore.addSyncAudit(audit);
      if (digitizationLog) {
        await pharmacologyStore.addDigitizationLog(digitizationLog);
      }
      record = saved.record;
    } else if (targetCountry !== 'GLOBAL_WHO' || req.query.includeInhrr === 'true') {
      const effectiveCountry: CountryCode =
        req.query.includeInhrr === 'true' ? 'VE' : targetCountry;
      const existingAdaptation = record.countryAdaptations.find(
        (c) => c.countryCode === effectiveCountry
      );
      const existingVeSnap = existingAdaptation?.inhrrSnapshot;
      const legacyEnglishVeSnap = Boolean(
        effectiveCountry === 'VE' &&
          existingVeSnap &&
          existingVeSnap.fichas.length === 0 &&
          existingVeSnap.sismedTotalCount === 0 &&
          /\b(MG|TABLET|CAPSULE|SOLUTION|ACID|ORAL|HYDROCHLORIDE|POTASSIUM|SODIUM)\b/i.test(
            existingVeSnap.queriedTerm || ''
          )
      );
      const needsCountryCapture =
        !existingAdaptation ||
        !existingAdaptation.countryNumericExtraction ||
        !existingAdaptation.localPresentations?.length ||
        (effectiveCountry === 'VE' && (!existingVeSnap || legacyEnglishVeSnap));

      if (needsCountryCapture) {
        const captured = await captureCountryDataForMedication(record, effectiveCountry);
        if (captured.aiNotifications.length > 0) {
          aiNotifications.push(...captured.aiNotifications);
        }
        const saved = await pharmacologyStore.upsertMedication(captured.record);
        if (captured.digitizationLog) {
          await pharmacologyStore.addDigitizationLog(captured.digitizationLog);
        }
        record = saved.record;
      }
    }

    res.json({
      lang,
      autoCaptured,
      aiNotifications,
      data: applyLanguageToRecord(record, lang),
    });
  } catch (err) {
    res.status(500).json({ error: 'MedicationLookupFailed', message: String(err) });
  }
});

app.post('/api/v1/medications/:rxcui/inhrr', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rxcui = String(req.params.rxcui || '').trim();
    const lang = parseLang(req.query.lang || req.body?.lang);
    const rawTerm = String(req.body?.q ?? req.body?.term ?? req.query.q ?? '').trim();
    const explicitTerm = rawTerm.length >= 2 && rawTerm.length <= 120 ? rawTerm : undefined;

    if (!rxcui || rxcui.length > 60) {
      res.status(400).json({ error: 'InvalidRxcui', message: 'Identificador RxCUI no válido.' });
      return;
    }

    const existing = await pharmacologyStore.getMedication(rxcui);
    if (!existing) {
      res.status(404).json({ error: 'MedicationNotFound', message: `RxCUI ${rxcui} no encontrado.` });
      return;
    }

    const {
      record: enriched,
      digitizationLog,
      aiNotifications,
    } = await captureCountryDataForMedication(existing, 'VE', { explicitTerm });
    const snapshot = enriched.countryAdaptations.find((c) => c.countryCode === 'VE')?.inhrrSnapshot!;
    const saved = await pharmacologyStore.upsertMedication(enriched);
    if (digitizationLog) {
      await pharmacologyStore.addDigitizationLog(digitizationLog);
    }

    const concordanceStatus = saved.record.concordanceReport?.status || 'parcial_sin_datos';
    const audit: SyncAuditEntry = {
      id: `audit-inhrr-${Date.now()}-${rxcui}`,
      source: 'INHRR Venezuela (Fichas PDF + SISMED)',
      queryTerm: `${snapshot?.queriedTerm || existing.normalizedName} (${existing.atcCode || rxcui})`,
      recordsAdded: 0,
      recordsUpdated: 1,
      status:
        ((snapshot?.fichas.length || 0) > 0 || (snapshot?.sismedTotalCount || 0) > 0) &&
        concordanceStatus !== 'con_discrepancias'
          ? 'completed'
          : 'partial',
      notes: `Término ES: "${snapshot?.queriedTerm}" · Fichas PDF: ${snapshot?.fichas.length ?? 0} (analizada: ${snapshot?.inhrrStructuredAnalysis?.pdfAnalyzed ? 'sí' : 'no'}) · SISMED: ${snapshot?.sismedTotalCount ?? 0} · Concordancia: ${concordanceStatus}.`,
      executedAt: snapshot?.syncedAt || new Date().toISOString(),
    };
    await pharmacologyStore.addSyncAudit(audit);

    res.json({
      lang,
      snapshot,
      audit,
      concordanceReport: saved.record.concordanceReport || null,
      digitizationLog: digitizationLog || null,
      aiNotifications,
      ingestionNotice:
        concordanceStatus !== 'sin_discrepancias'
          ? saved.record.concordanceReport?.noticeBanner || null
          : null,
      data: applyLanguageToRecord(saved.record, lang),
    });
  } catch (err) {
    res.status(500).json({ error: 'InhrrSyncFailed', message: String(err) });
  }
});

app.post('/api/v1/medications/:rxcui/country-capture', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rxcui = String(req.params.rxcui || '').trim();
    const lang = parseLang(req.query.lang || req.body?.lang);
    const countryCode = parseCountryCode(req.query.country || req.body?.country);
    const rawTerm = String(req.body?.q ?? req.body?.term ?? req.query.q ?? '').trim();
    const explicitTerm = rawTerm.length >= 2 && rawTerm.length <= 120 ? rawTerm : undefined;

    if (!rxcui || rxcui.length > 60) {
      res.status(400).json({ error: 'InvalidRxcui', message: 'Identificador RxCUI no válido.' });
      return;
    }

    const existing = await pharmacologyStore.getMedication(rxcui);
    if (!existing) {
      res.status(404).json({ error: 'MedicationNotFound', message: `RxCUI ${rxcui} no encontrado.` });
      return;
    }

    const captured = await captureCountryDataForMedication(existing, countryCode, { explicitTerm });
    const saved = await pharmacologyStore.upsertMedication(captured.record);
    if (captured.digitizationLog) {
      await pharmacologyStore.addDigitizationLog(captured.digitizationLog);
    }

    const adaptation = saved.record.countryAdaptations.find((c) => c.countryCode === countryCode);
    const audit: SyncAuditEntry = {
      id: `audit-country-${countryCode}-${Date.now()}-${rxcui}`,
      source: `Captura País ${countryCode} (${adaptation?.authority || countryCode})`,
      queryTerm: `${existing.normalizedName} (${rxcui}) [${countryCode}]`,
      recordsAdded: 0,
      recordsUpdated: 1,
      status: (adaptation?.localPresentations?.length || 0) > 0 ? 'completed' : 'partial',
      notes: captured.countryNotes,
      executedAt: new Date().toISOString(),
    };
    await pharmacologyStore.addSyncAudit(audit);

    res.json({
      lang,
      countryCode,
      audit,
      countryNotes: captured.countryNotes,
      digitizationLog: captured.digitizationLog || null,
      aiNotifications: captured.aiNotifications,
      data: applyLanguageToRecord(saved.record, lang),
    });
  } catch (err) {
    res.status(500).json({ error: 'CountryCaptureFailed', message: String(err) });
  }
});

app.get('/api/v1/inhrr/search', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    const atc = String(req.query.atc || '').trim().toUpperCase();
    const takeRaw = Number(req.query.take || 20);
    const take = Number.isFinite(takeRaw) ? Math.min(Math.max(Math.floor(takeRaw), 1), 40) : 20;

    if ((!q || q.length < 2 || q.length > 120) && !/^[A-Z]\d{2}[A-Z]{2}\d{2}$/.test(atc)) {
      res.status(400).json({
        error: 'InvalidInhrrQuery',
        message: 'Proporciona un término ?q=<principio activo en español> (mín. 2 caracteres) o un código ?atc=<código ATC>.',
      });
      return;
    }

    const snapshot = await searchInhrrVenezuela({
      explicitQuery: q || undefined,
      query: q,
      atcCode: atc || undefined,
      take,
    });
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: 'InhrrSearchFailed', message: String(err) });
  }
});

// Transient on-demand Farmatodo city catalog & price/stock search (VE, CO, AR — never persisted to database)
app.get('/api/v1/farmatodo/cities', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rawCountry = String(req.query.country || 'VE').trim().toUpperCase();
    if (rawCountry !== 'VE' && rawCountry !== 'CO' && rawCountry !== 'AR') {
      res.status(400).json({
        error: 'InvalidFarmatodoCountry',
        message: 'Farmatodo solo admite country=VE, CO o AR.',
      });
      return;
    }

    const cities = await getFarmatodoCities(rawCountry);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      countryCode: rawCountry,
      persisted: false,
      count: cities.length,
      cities,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(502).json({
      error: 'FarmatodoCitiesFailed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/v1/farmatodo/search', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    const rawCountry = String(req.query.country || 'VE').trim().toUpperCase();
    if (rawCountry !== 'VE' && rawCountry !== 'CO' && rawCountry !== 'AR') {
      res.status(400).json({
        error: 'InvalidFarmatodoCountry',
        message: 'Farmatodo solo admite country=VE, CO o AR.',
      });
      return;
    }

    const cityRaw = String(req.query.city || '').trim().toUpperCase();
    const cityCode = /^[A-Z0-9]{2,8}$/.test(cityRaw) ? cityRaw : undefined;
    const limitRaw = Number(req.query.limit || 15);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 30) : 15;

    if (!q || q.length < 2 || q.length > 120) {
      res.status(400).json({
        error: 'InvalidFarmatodoQuery',
        message: 'Proporciona ?q=<nombre o principio activo> entre 2 y 120 caracteres.',
      });
      return;
    }

    const result = await searchFarmatodoByCountry({
      query: q,
      countryCode: rawCountry,
      cityCode,
      limit,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: 'FarmatodoLookupFailed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

// Transient on-demand LOCATEL & Farmacias SAAS city catalog & per-city stock/pickup search (never persisted)
app.get('/api/v1/pharmacies/cities', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const chain = parsePharmacyChain(req.query.chain);
    if (!chain) {
      res.status(400).json({
        error: 'InvalidPharmacyChain',
        message: 'Especifica ?chain=locatel o ?chain=saas.',
      });
      return;
    }

    const cities = await getPharmacyCities(chain);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      chain,
      persisted: false,
      count: cities.length,
      cities,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(502).json({
      error: 'PharmacyCitiesFailed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/v1/pharmacies/search', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const chain = parsePharmacyChain(req.query.chain);
    if (!chain) {
      res.status(400).json({
        error: 'InvalidPharmacyChain',
        message: 'Especifica ?chain=locatel o ?chain=saas.',
      });
      return;
    }

    const q = String(req.query.q || '').trim();
    if (!q || q.length < 2 || q.length > 120) {
      res.status(400).json({
        error: 'InvalidPharmacyQuery',
        message: 'Proporciona ?q=<nombre o principio activo> entre 2 y 120 caracteres.',
      });
      return;
    }

    const cityRaw = String(req.query.city || '').trim().toUpperCase();
    const cityCode = /^[A-Z0-9]{2,8}$/.test(cityRaw) ? cityRaw : undefined;
    const limitRaw = Number(req.query.limit || 15);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 20) : 15;

    const result = await searchVtexPharmacy({
      chain,
      query: q,
      cityCode,
      limit,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: 'PharmacyLookupFailed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/v1/medications/:rxcui/posology', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rxcui = String(req.params.rxcui || '').trim();
    const lang = parseLang(req.query.lang);
    const rawRecord = await pharmacologyStore.getMedication(rxcui);

    if (!rawRecord) {
      res.status(404).json({ error: 'MedicationNotFound', message: `RxCUI ${rxcui} no encontrado.` });
      return;
    }

    const record = applyLanguageToRecord(rawRecord, lang);
    const weightKgRaw = req.query.weightKg !== undefined ? Number(req.query.weightKg) : null;
    const ageYearsRaw = req.query.ageYears !== undefined ? Number(req.query.ageYears) : null;
    const diagnosisRaw = String(req.query.diagnosis || '').trim().toLowerCase();
    const populationRaw = String(req.query.population || '').trim().toLowerCase();
    const routeRaw = String(req.query.route || '').trim().toLowerCase();

    const validWeight =
      weightKgRaw !== null && Number.isFinite(weightKgRaw) && weightKgRaw > 0 && weightKgRaw <= 250
        ? weightKgRaw
        : null;
    const validAge =
      ageYearsRaw !== null && Number.isFinite(ageYearsRaw) && ageYearsRaw >= 0 && ageYearsRaw <= 120
        ? ageYearsRaw
        : null;

    const allRegimens = record.structuredPosology?.regimens || [];
    let matchedRegimens = allRegimens;

    if (diagnosisRaw) {
      const diagFiltered = matchedRegimens.filter((r) =>
        `${r.indicationOrDiagnosis} ${r.clinicalNotes}`.toLowerCase().includes(diagnosisRaw)
      );
      if (diagFiltered.length > 0) matchedRegimens = diagFiltered;
    }
    if (populationRaw) {
      const popFiltered = matchedRegimens.filter((r) => r.population.toLowerCase() === populationRaw);
      if (popFiltered.length > 0) matchedRegimens = popFiltered;
    } else if (validAge !== null) {
      const inferredPop =
        validAge < 0.08 ? 'neonate' : validAge < 18 ? 'pediatric' : validAge >= 65 ? 'geriatric' : 'adult';
      const ageFiltered = matchedRegimens.filter((r) => {
        if (r.ageMinYears != null && validAge < r.ageMinYears) return false;
        if (r.ageMaxYears != null && validAge > r.ageMaxYears) return false;
        return r.population === inferredPop || r.population === 'all' || (inferredPop === 'geriatric' && r.population === 'adult');
      });
      if (ageFiltered.length > 0) matchedRegimens = ageFiltered;
    }
    if (routeRaw) {
      const routeFiltered = matchedRegimens.filter((r) => r.route.toLowerCase().includes(routeRaw));
      if (routeFiltered.length > 0) matchedRegimens = routeFiltered;
    }

    let calculatedPediatricDose: Record<string, unknown> | null = null;
    if (validWeight !== null) {
      const ped = record.posology.pediatric;
      const pedMin = ped.minMgKgDay ?? record.structuredPosology?.numericLimits?.pediatricMinMgKgDay ?? null;
      const pedMax = ped.maxMgKgDay ?? record.structuredPosology?.numericLimits?.pediatricMaxMgKgDay ?? null;
      const pedDoses = ped.dosesPerDay ?? record.structuredPosology?.numericLimits?.pediatricDefaultDosesPerDay ?? 2;
      const pedCap = ped.maxAbsoluteDailyMg ?? record.structuredPosology?.numericLimits?.pediatricMaxDailyMg ?? Infinity;

      if (pedMin !== null && pedMax !== null) {
        let minDaily = Math.round(validWeight * pedMin * 10) / 10;
        let maxDaily = Math.round(validWeight * pedMax * 10) / 10;
        const capped = maxDaily > pedCap;
        if (minDaily > pedCap) minDaily = pedCap;
        if (maxDaily > pedCap) maxDaily = pedCap;

        const minPerDose = Math.round((minDaily / pedDoses) * 10) / 10;
        const maxPerDose = Math.round((maxDaily / pedDoses) * 10) / 10;

        calculatedPediatricDose = {
          weightKg: validWeight,
          ageYears: validAge,
          minDailyMg: minDaily,
          maxDailyMg: maxDaily,
          minPerDoseMg: minPerDose,
          maxPerDoseMg: maxPerDose,
          dailyRangeMg: `${minDaily} – ${maxDaily} mg/${lang === 'en' ? 'day' : 'día'}`,
          dosesPerDay: pedDoses,
          perDoseRangeMg: `${minPerDose} – ${maxPerDose} mg/${lang === 'en' ? 'dose' : 'toma'}`,
          maxAbsoluteDailyMg: Number.isFinite(pedCap) ? pedCap : null,
          cappedByAdultMax: capped,
          safetyNote:
            lang === 'en'
              ? 'Weight-based reference calculation. Always verify minimum age, renal/hepatic function, and available formulation.'
              : 'Cálculo orientativo por peso corporal. Verificar edad mínima, función renal/hepática y presentación comercial.',
        };
      } else {
        calculatedPediatricDose = {
          weightKg: validWeight,
          ageYears: validAge,
          note:
            lang === 'en'
              ? `This medication uses age-band or fixed pediatric dosing: ${ped.weightBasedMgKgDay}.`
              : `Este fármaco emplea dosificación pediátrica por banda etaria o esquema fijo: ${ped.weightBasedMgKgDay}.`,
        };
      }
    }

    // Patient-specific calculation from best-matching structured regimen (works for diagnosis + age + weight)
    let calculatedDose: Record<string, unknown> | null = null;
    const primaryRegimen = matchedRegimens[0];
    if (primaryRegimen && (validWeight !== null || validAge !== null || diagnosisRaw)) {
      let minDailyVal: number | null = null;
      let maxDailyVal: number | null = null;
      let minSingleVal: number | null = null;
      let maxSingleVal: number | null = null;
      const dosesPerDay = primaryRegimen.dosesPerDay || (primaryRegimen.intervalHours ? Math.max(1, Math.round(24 / primaryRegimen.intervalHours)) : 1);

      if (primaryRegimen.doseBasis === 'mg_per_kg_day' && validWeight !== null && primaryRegimen.minDoseValue != null) {
        const maxRate = primaryRegimen.maxDoseValue ?? primaryRegimen.minDoseValue;
        minDailyVal = Math.round(validWeight * primaryRegimen.minDoseValue * 10) / 10;
        maxDailyVal = Math.round(validWeight * maxRate * 10) / 10;
        if (primaryRegimen.maxDailyDoseMg != null) {
          minDailyVal = Math.min(minDailyVal, primaryRegimen.maxDailyDoseMg);
          maxDailyVal = Math.min(maxDailyVal, primaryRegimen.maxDailyDoseMg);
        }
        minSingleVal = Math.round((minDailyVal / dosesPerDay) * 10) / 10;
        maxSingleVal = Math.round((maxDailyVal / dosesPerDay) * 10) / 10;
      } else if (primaryRegimen.doseBasis === 'mg_per_kg_dose' && validWeight !== null && primaryRegimen.minDoseValue != null) {
        const maxRate = primaryRegimen.maxDoseValue ?? primaryRegimen.minDoseValue;
        minSingleVal = Math.round(validWeight * primaryRegimen.minDoseValue * 10) / 10;
        maxSingleVal = Math.round(validWeight * maxRate * 10) / 10;
        if (primaryRegimen.maxSingleDoseMg != null) {
          minSingleVal = Math.min(minSingleVal, primaryRegimen.maxSingleDoseMg);
          maxSingleVal = Math.min(maxSingleVal, primaryRegimen.maxSingleDoseMg);
        }
        minDailyVal = Math.round(minSingleVal * dosesPerDay * 10) / 10;
        maxDailyVal = Math.round(maxSingleVal * dosesPerDay * 10) / 10;
      } else if (primaryRegimen.minDoseValue != null) {
        minSingleVal = primaryRegimen.minDoseValue;
        maxSingleVal = primaryRegimen.maxDoseValue ?? primaryRegimen.minDoseValue;
        minDailyVal = Math.round(minSingleVal * dosesPerDay * 10) / 10;
        maxDailyVal = Math.round(maxSingleVal * dosesPerDay * 10) / 10;
      }

      calculatedDose = {
        regimenId: primaryRegimen.id,
        indicationOrDiagnosis: primaryRegimen.indicationOrDiagnosis,
        population: primaryRegimen.population,
        route: primaryRegimen.route,
        doseBasis: primaryRegimen.doseBasis,
        doseUnit: primaryRegimen.doseUnit,
        dosesPerDay,
        intervalHours: primaryRegimen.intervalHours ?? Math.round(24 / dosesPerDay),
        minSingleDoseMg: minSingleVal,
        maxSingleDoseMg: maxSingleVal,
        minDailyDoseMg: minDailyVal,
        maxDailyDoseMg: maxDailyVal,
        hardMaxSingleMg: primaryRegimen.maxSingleDoseMg ?? record.structuredPosology?.numericLimits?.criticalAlertMaxSingleMg ?? null,
        hardMaxDailyMg: primaryRegimen.maxDailyDoseMg ?? record.structuredPosology?.numericLimits?.criticalAlertMaxDailyMg ?? null,
        sourceOrigin: primaryRegimen.sourceOrigin,
      };
    }

    res.json({
      rxcui: record.rxcui,
      lang,
      normalizedName: record.normalizedName,
      pediatric: record.posology.pediatric,
      adult: record.posology.adult,
      structuredPosology: record.structuredPosology || null,
      matchedRegimens,
      warningTable: record.warningTable || [],
      concordanceReport: record.concordanceReport || null,
      calculatedPediatricDose,
      calculatedDose,
    });
  } catch (err) {
    res.status(500).json({ error: 'PosologyLookupFailed', message: String(err) });
  }
});

app.get('/api/v1/medications/:rxcui/interactions', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rxcui = String(req.params.rxcui || '').trim();
    const lang = parseLang(req.query.lang);
    const rawRecord = await pharmacologyStore.getMedication(rxcui);
    if (!rawRecord) {
      res.status(404).json({ error: 'MedicationNotFound', message: `RxCUI ${rxcui} no encontrado.` });
      return;
    }

    const record = applyLanguageToRecord(rawRecord, lang);
    res.json({
      rxcui: record.rxcui,
      lang,
      normalizedName: record.normalizedName,
      contraindications: record.contraindications,
      warnings: record.warnings,
      interactions: record.interactions,
    });
  } catch (err) {
    res.status(500).json({ error: 'InteractionsLookupFailed', message: String(err) });
  }
});

app.get('/api/v1/medications/:rxcui/patient-info', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rxcui = String(req.params.rxcui || '').trim();
    const record = await pharmacologyStore.getMedication(rxcui);
    if (!record) {
      res.status(404).json({ error: 'MedicationNotFound', message: `RxCUI ${rxcui} no encontrado.` });
      return;
    }

    res.json({
      rxcui: record.rxcui,
      normalizedName: record.normalizedName,
      patientInfo: record.patientInfo,
      medlinePlusConnectUrls: {
        es: record.sources.medlinePlusEsUrl,
        en: record.sources.medlinePlusEnUrl,
      },
    });
  } catch (err) {
    res.status(500).json({ error: 'PatientInfoFailed', message: String(err) });
  }
});

const handleCaptureRoute = async (req: Request, res: Response) => {
  try {
    const query = String(req.body?.query || '').trim();
    const lang = parseLang(req.query.lang || req.body?.lang);
    const countryCode = parseCountryCode(req.query.country || req.body?.country);
    if (!query || query.length < 2 || query.length > 120) {
      res.status(400).json({
        error: 'InvalidQuery',
        message: 'Proporciona { "query": "<nombre del fármaco o RxCUI>" } entre 2 y 120 caracteres.',
      });
      return;
    }

    const result = await ingestMedicationFromPublicApis(query, {
      syncOrigin: 'Federated Live',
      countryCode,
    });
    if (!result.record) {
      await pharmacologyStore.addSyncAudit({
        id: `audit-${Date.now()}`,
        source: result.sourcesQueried.join(' + '),
        queryTerm: query,
        recordsAdded: 0,
        recordsUpdated: 0,
        status: 'error',
        notes: result.notes,
        executedAt: new Date().toISOString(),
      });
      res.status(404).json({
        error: 'NotFoundInPublicSources',
        message: result.notes,
        sourcesQueried: result.sourcesQueried,
      });
      return;
    }

    const { created, record } = await pharmacologyStore.upsertMedication(result.record);
    if (result.digitizationLog) {
      await pharmacologyStore.addDigitizationLog(result.digitizationLog);
    }
    await pharmacologyStore.updateExpansionItem(record.rxcui, {
      status: 'completed',
      attemptsDelta: 1,
      lastError: null,
      processedAt: new Date().toISOString(),
      sourceName: record.normalizedName,
    });

    const concordanceStatus = record.concordanceReport?.status || 'parcial_sin_datos';
    const audit: SyncAuditEntry = {
      id: `audit-${Date.now()}-${record.rxcui}`,
      source: result.sourcesQueried.join(' + '),
      queryTerm: `${query} -> RxCUI ${record.rxcui} [${countryCode}]`,
      recordsAdded: created ? 1 : 0,
      recordsUpdated: created ? 0 : 1,
      status: concordanceStatus === 'con_discrepancias' ? 'partial' : 'completed',
      notes: result.notes,
      executedAt: new Date().toISOString(),
    };
    await pharmacologyStore.addSyncAudit(audit);

    res.status(created ? 201 : 200).json({
      status: created ? 'created' : 'updated',
      countryCode,
      sourcesQueried: result.sourcesQueried,
      audit,
      concordanceReport: record.concordanceReport || null,
      digitizationLog: result.digitizationLog || null,
      aiNotifications: result.aiNotifications || [],
      ingestionNotice:
        countryCode === 'VE' && concordanceStatus !== 'sin_discrepancias'
          ? record.concordanceReport?.noticeBanner || null
          : null,
      data: applyLanguageToRecord(record, lang),
    });
  } catch (err) {
    res.status(500).json({ error: 'CaptureFailed', message: String(err) });
  }
};

app.post('/api/v1/medications/ingest', validateExternalApiKey({ required: false }), handleCaptureRoute);
app.post('/api/v1/medications/capture', validateExternalApiKey({ required: false }), handleCaptureRoute);

app.post('/api/v1/sync', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const syncStartMs = Date.now();
    const HTTP_SYNC_BUDGET_MS = 20_000;
    const targetRxcui = req.body?.rxcui ? String(req.body.rxcui).trim() : null;
    const countryCode = parseCountryCode(req.query.country || req.body?.country);
    let targets: MedicationRecord[] = [];
    if (targetRxcui) {
      const found = await pharmacologyStore.getMedication(targetRxcui);
      if (found) targets = [found];
    } else {
      targets = (await pharmacologyStore.getAllMedications()).slice(0, 4);
    }

    if (targets.length === 0) {
      res.status(404).json({ error: 'NoTargetsFound', message: 'No se encontraron fármacos para sincronizar.' });
      return;
    }

    const newAudits: SyncAuditEntry[] = [];
    const newDigitizationLogs: DigitizationLogEntry[] = [];
    const aiNotifications: AiProviderNotification[] = [];
    const notices: Array<{ rxcui: string; medicationName: string; status: ConcordanceStatus; notice: string }> = [];

    const syncSingle = async (med: MedicationRecord) => {
      const { updated, audit, digitizationLog, aiNotifications: itemNotifs } =
        await refreshExistingMedicationFromLiveSources(med, { countryCode });
      if (itemNotifs.length > 0) aiNotifications.push(...itemNotifs);
      await pharmacologyStore.upsertMedication(updated);
      await pharmacologyStore.addSyncAudit(audit);
      newAudits.push(audit);
      if (digitizationLog) {
        await pharmacologyStore.addDigitizationLog(digitizationLog);
        newDigitizationLogs.push(digitizationLog);
      }
      if (updated.concordanceReport && updated.concordanceReport.status !== 'sin_discrepancias') {
        notices.push({
          rxcui: updated.rxcui,
          medicationName: updated.normalizedName,
          status: updated.concordanceReport.status,
          notice: updated.concordanceReport.noticeBanner,
        });
      }
    };

    let processedNow = 0;
    for (let i = 0; i < targets.length; i += 1) {
      if (i > 0 && Date.now() - syncStartMs >= HTTP_SYNC_BUDGET_MS) {
        break;
      }
      await syncSingle(targets[i]);
      processedNow += 1;
    }

    const remainingTargets = targets.slice(processedNow);
    if (remainingTargets.length > 0) {
      void (async () => {
        for (const rem of remainingTargets) {
          try {
            const { updated, audit, digitizationLog } =
              await refreshExistingMedicationFromLiveSources(rem, { countryCode });
            await pharmacologyStore.upsertMedication(updated);
            await pharmacologyStore.addSyncAudit(audit);
            if (digitizationLog) {
              await pharmacologyStore.addDigitizationLog(digitizationLog);
            }
          } catch (bgErr) {
            console.warn(`FarmaCore background sync error (${rem.rxcui}):`, bgErr);
          }
        }
        await pharmacologyStore.updateExpansionState({ lastRefreshAt: new Date().toISOString() }).catch(() => {});
      })();
    } else {
      await pharmacologyStore.updateExpansionState({ lastRefreshAt: new Date().toISOString() });
    }

    res.json({
      syncedCount: processedNow,
      continuedInBackground: remainingTargets.length > 0,
      remainingCount: remainingTargets.length,
      audits: newAudits,
      digitizationLogs: newDigitizationLogs,
      notices,
      aiNotifications,
    });
  } catch (err) {
    res.status(500).json({ error: 'SyncFailed', message: String(err) });
  }
});

app.get('/api/v1/digitization-logs', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const rawStatus = String(req.query.status || '').trim();
    const status =
      rawStatus === 'sin_discrepancias' ||
      rawStatus === 'con_discrepancias' ||
      rawStatus === 'parcial_sin_datos'
        ? (rawStatus as ConcordanceStatus)
        : undefined;
    const rxcui = req.query.rxcui ? String(req.query.rxcui).trim() : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 80;

    const { logs, counts } = await pharmacologyStore.getDigitizationLogs({
      status,
      rxcui,
      limit,
    });

    res.json({
      total: logs.length,
      counts,
      data: logs,
    });
  } catch (err) {
    res.status(500).json({ error: 'DigitizationLogsFailed', message: String(err) });
  }
});

app.get('/api/v1/sync/audits', async (_req: Request, res: Response) => {
  try {
    const audits = await pharmacologyStore.getSyncAudits(50);
    res.json({
      data: audits,
      schedulePolicy: {
        rxnav: 'Diario (03:00 UTC) + Auto-expansión 15 fármacos/día (con extracción numérica estructurada)',
        openFda: 'Semanal (Domingos 04:00 UTC) + análisis IA/regex de límites y posología por diagnóstico/edad',
        dailymed: 'Semanal / Mensual según cambios SETID',
        medlinePlus: 'Mensual (límite respetado < 100 req/min)',
        inhrrVenezuela: 'Descarga y lectura multimodal de Fichas PDF INHRR + verificación de concordancia',
        atcDddAndWhoEml: 'Anual / Revisión Comité OMS + LNME Venezuela',
      },
    });
  } catch (err) {
    res.status(500).json({ error: 'AuditReadFailed', message: String(err) });
  }
});

// --- Automated Expansion Program Endpoints (15 drugs/day + catalog discovery) ---

app.get('/api/v1/expansion/status', async (_req: Request, res: Response) => {
  try {
    const [status, recentQueue] = await Promise.all([
      getExpansionProgramStatus(),
      pharmacologyStore.getRecentExpansionItems(18),
    ]);
    res.json({
      status,
      recentQueue,
    });
  } catch (err) {
    res.status(500).json({ error: 'ExpansionStatusFailed', message: String(err) });
  }
});

app.post('/api/v1/expansion/discover', validateExternalApiKey({ required: false }), async (_req: Request, res: Response) => {
  try {
    const discovery = await discoverSourceCatalog();
    const status = await getExpansionProgramStatus();
    res.json({
      ...discovery,
      status,
    });
  } catch (err) {
    res.status(500).json({ error: 'CatalogDiscoveryFailed', message: String(err) });
  }
});

app.post('/api/v1/expansion/run-batch', validateExternalApiKey({ required: false }), async (req: Request, res: Response) => {
  try {
    const count = req.body?.count !== undefined ? Number(req.body.count) : undefined;
    const validCount =
      count !== undefined && Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), 200) : undefined;
    const result = await runDailyExpansionBatch(validCount, { maxHttpWaitMs: 18_000 });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'ExpansionBatchFailed', message: String(err) });
  }
});

app.post('/api/v1/expansion/config', async (req: Request, res: Response) => {
  try {
    const patch: { autoEnabled?: boolean; dailyQuota?: number } = {};
    if (typeof req.body?.autoEnabled === 'boolean') {
      patch.autoEnabled = req.body.autoEnabled;
    }
    if (req.body?.dailyQuota !== undefined) {
      const q = Number(req.body.dailyQuota);
      if (!Number.isFinite(q) || q < 1 || q > 200) {
        res.status(400).json({
          error: 'InvalidDailyQuota',
          message: 'La cuota diaria automática debe ser un número entero entre 1 y 200 fármacos/día.',
        });
        return;
      }
      patch.dailyQuota = Math.floor(q);
    }
    await pharmacologyStore.updateExpansionState(patch);
    const status = await getExpansionProgramStatus();
    res.json({ status });
  } catch (err) {
    res.status(500).json({ error: 'ExpansionConfigFailed', message: String(err) });
  }
});

app.post('/api/v1/clients/register', async (req: Request, res: Response) => {
  try {
    const { apiKeyHash, prefix, appName, organization, scopes } = req.body || {};
    if (typeof apiKeyHash !== 'string' || apiKeyHash.length < 16 || typeof appName !== 'string') {
      res.status(400).json({ error: 'InvalidClientRegistration' });
      return;
    }
    await pharmacologyStore.registerApiKey(apiKeyHash, {
      prefix: String(prefix || 'fc_live_...'),
      appName: String(appName).slice(0, 120),
      organization: String(organization || 'Externa').slice(0, 160),
      scopes: Array.isArray(scopes) ? scopes.map(String) : ['medications:read'],
      active: true,
      requestsCount: 0,
      lastUsedAt: null,
    });
    res.status(201).json({ status: 'registered' });
  } catch (err) {
    res.status(500).json({ error: 'ClientRegisterFailed', message: String(err) });
  }
});

app.post('/api/v1/clients/revoke', async (req: Request, res: Response) => {
  try {
    const { apiKeyHash } = req.body || {};
    if (typeof apiKeyHash === 'string' && apiKeyHash.length >= 16) {
      await pharmacologyStore.revokeApiKey(apiKeyHash);
    }
    res.json({ status: 'revoked' });
  } catch (err) {
    res.status(500).json({ error: 'ClientRevokeFailed', message: String(err) });
  }
});

app.get('/api/v1/integration-guide', (_req: Request, res: Response) => {
  const guidePath = path.resolve(__dirname, 'INTEGRATION_GUIDE_AI.md');
  if (fs.existsSync(guidePath)) {
    res.type('text/markdown; charset=utf-8').send(fs.readFileSync(guidePath, 'utf-8'));
    return;
  }
  res.status(404).json({ error: 'GuideNotFound' });
});

app.get('/api/v1/export-source-zip', (_req: Request, res: Response) => {
  try {
    const { buffer } = buildSourceZipArchive(__dirname);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="farmacore.zip"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({
      error: 'SourceZipExportFailed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/v1/openapi.json', (req: Request, res: Response) => {
  const host = req.get('host') || `localhost:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  res.json({
    openapi: '3.1.0',
    info: {
      title: 'FarmaCore Clinical Pharmacology REST API',
      version: '1.1.0',
      description:
        'Servicio REST clínico bilingüe (ES/EN) respaldado por PostgreSQL con timestamps, adecuación por país (incl. Venezuela MPPS/INHRR/LNME), captura automática de fármacos consultados y expansión automatizada (15 fármacos/día).',
    },
    servers: [{ url: `${proto}://${host}/api/v1` }],
    components: {
      securitySchemes: {
        ApiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
    },
    paths: {
      '/medications': {
        get: {
          summary: 'Buscar y filtrar medicamentos (con auto-captura automática si el término consultado no existe aún)',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'lang', in: 'query', schema: { type: 'string', enum: ['es', 'en'], default: 'es' } },
            { name: 'drugType', in: 'query', schema: { type: 'string' } },
            { name: 'route', in: 'query', schema: { type: 'string' } },
            { name: 'atc', in: 'query', schema: { type: 'string' } },
            { name: 'country', in: 'query', schema: { type: 'string', example: 'VE' } },
            { name: 'whoEml', in: 'query', schema: { type: 'string' } },
            { name: 'autoIngest', in: 'query', schema: { type: 'boolean', default: true } },
          ],
          responses: { '200': { description: 'Lista paginada de monografías farmacológicas localizadas' } },
        },
      },
      '/medications/{rxcui}': {
        get: {
          summary: 'Obtener monografía farmacológica completa por RxCUI (auto-captura si no existe; captura VE solo si country=VE)',
          parameters: [
            { name: 'rxcui', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'lang', in: 'query', schema: { type: 'string', enum: ['es', 'en'], default: 'es' } },
            { name: 'country', in: 'query', schema: { type: 'string', example: 'ES' } },
            { name: 'live', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: { '200': { description: 'Monografía clínica completa con timestamps' }, '404': { description: 'No encontrado' } },
        },
      },
      '/medications/{rxcui}/posology': {
        get: {
          summary: 'Posología numérica estructurada por diagnóstico, edad, vía y peso (kg), tabla de advertencias y concordancia',
          parameters: [
            { name: 'rxcui', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'lang', in: 'query', schema: { type: 'string', enum: ['es', 'en'], default: 'es' } },
            { name: 'weightKg', in: 'query', schema: { type: 'number' } },
            { name: 'ageYears', in: 'query', schema: { type: 'number' } },
            { name: 'diagnosis', in: 'query', schema: { type: 'string', example: 'otitis' } },
            { name: 'population', in: 'query', schema: { type: 'string', enum: ['neonate', 'pediatric', 'adult', 'geriatric', 'renal_impaired', 'hepatic_impaired'] } },
            { name: 'route', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Esquemas numéricos estructurados, límites, advertencias y dosis calculada por paciente' } },
        },
      },
      '/digitization-logs': {
        get: {
          summary: 'Bitácora de digitalización y concordancia numérica (sin_discrepancias, con_discrepancias, parcial_sin_datos)',
          parameters: [
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['sin_discrepancias', 'con_discrepancias', 'parcial_sin_datos'] } },
            { name: 'rxcui', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 80 } },
          ],
          responses: { '200': { description: 'Registros de bitácora y conteo por estado de concordancia' } },
        },
      },
      '/medications/{rxcui}/interactions': {
        get: {
          summary: 'Contraindicaciones, advertencias e interacciones farmacológicas',
          parameters: [
            { name: 'rxcui', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'lang', in: 'query', schema: { type: 'string', enum: ['es', 'en'], default: 'es' } },
          ],
          responses: { '200': { description: 'Perfil de seguridad e interacciones' } },
        },
      },
      '/medications/capture': {
        post: {
          summary: 'Captura en vivo bilingüe por país con extracción numérica estructurada, presentaciones locales y laboratorios proveedores',
          responses: { '201': { description: 'Medicamento capturado, estructurado numéricamente y almacenado' } },
        },
      },
      '/medications/{rxcui}/country-capture': {
        post: {
          summary: 'Capturar presentaciones locales, laboratorios proveedores y extracción numérica para el país seleccionado',
          parameters: [
            { name: 'rxcui', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'country', in: 'query', schema: { type: 'string', example: 'CO' } },
          ],
          responses: { '200': { description: 'Monografía actualizada con presentaciones y laboratorios locales del país' } },
        },
      },
      '/expansion/status': {
        get: {
          summary: 'Estado del programa permanente de expansión (15 fármacos/día) y cola de descubrimiento',
          responses: { '200': { description: 'Métricas de expansión diaria y cola pendiente' } },
        },
      },
      '/expansion/discover': {
        post: {
          summary: 'Descubrir catálogo completo de principios activos en RxNorm (TTY=IN) y openFDA hacia la cola',
          responses: { '200': { description: 'Resumen de nuevos RxCUI encolados' } },
        },
      },
      '/expansion/run-batch': {
        post: {
          summary: 'Ejecutar lote diario de expansión automática (según dailyQuota configurada)',
          responses: { '200': { description: 'Resultado del lote procesado' } },
        },
      },
      '/expansion/config': {
        post: {
          summary: 'Configurar autoEnabled y dailyQuota (1 a 200 fármacos diarios)',
          responses: { '200': { description: 'Estado actualizado del programa' } },
        },
      },
      '/regulatory/extract': {
        post: {
          summary: 'Agente IA lector de URLs, texto y PDFs base64 regulatorios para generar adecuación por país',
          responses: { '200': { description: 'Resumen de extracción y adecuaciones actualizadas en base de datos' } },
        },
      },
      '/regulatory/extract-pdf': {
        post: {
          summary: 'Subida binaria directa (Content-Type: application/pdf) para el Agente IA lector de PDFs regulatorios (con failover automático a OpenRouter gratuito)',
          responses: { '200': { description: 'Resumen de extracción y adecuaciones actualizadas en base de datos' } },
        },
      },
      '/ai/notifications': {
        get: {
          summary: 'Notificaciones de fallos en Gemini API y estado del failover automático con modelos gratuitos de OpenRouter',
          responses: { '200': { description: 'Estado de proveedores IA y alertas recientes de failover' } },
        },
      },
      '/inhrr/search': {
        get: {
          summary: 'Búsqueda en vivo en INHRR Venezuela (Fichas Farmacológicas PDF + SISMED productos comerciales y vigencia)',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'atc', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Resultados de fichas PDF y registros sanitarios SISMED' } },
        },
      },
      '/medications/{rxcui}/inhrr': {
        post: {
          summary: 'Sincronizar y guardar fichas PDF y registros comerciales SISMED (INHRR Venezuela) para un fármaco',
          parameters: [{ name: 'rxcui', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Monografía enriquecida con snapshot INHRR Venezuela' } },
        },
      },
      '/farmatodo/cities': {
        get: {
          summary: 'Listado completo y en vivo de todas las ciudades/sucursales activas de Farmatodo (VE, CO, AR — sin persistir en BD)',
          parameters: [
            { name: 'country', in: 'query', schema: { type: 'string', enum: ['VE', 'CO', 'AR'], default: 'VE' } },
          ],
          responses: { '200': { description: 'Catálogo completo de ciudades disponibles en Farmatodo para el país solicitado' } },
        },
      },
      '/farmatodo/search': {
        get: {
          summary: 'Consulta transitoria a solicitud de precios y disponibilidad en sucursales Farmatodo VE, CO o AR (sin persistir en BD)',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'country', in: 'query', schema: { type: 'string', enum: ['VE', 'CO', 'AR'], default: 'VE' } },
            { name: 'city', in: 'query', schema: { type: 'string', example: 'CCS' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 15 } },
          ],
          responses: { '200': { description: 'Precios en moneda local y disponibilidad en sucursales (no almacenado)' } },
        },
      },
      '/pharmacies/cities': {
        get: {
          summary: 'Listado en vivo de ciudades de Venezuela y sucursales de retiro soportadas para LOCATEL o Farmacias SAAS (sin persistir en BD)',
          parameters: [
            { name: 'chain', in: 'query', required: true, schema: { type: 'string', enum: ['locatel', 'saas'] } },
          ],
          responses: { '200': { description: 'Catálogo de ciudades con sucursales de retiro y cobertura en línea' } },
        },
      },
      '/pharmacies/search': {
        get: {
          summary: 'Consulta transitoria de precios, disponibilidad por ciudad y sucursales de retiro en LOCATEL Venezuela o Farmacias SAAS (sin persistir en BD)',
          parameters: [
            { name: 'chain', in: 'query', required: true, schema: { type: 'string', enum: ['locatel', 'saas'] } },
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'city', in: 'query', schema: { type: 'string', example: 'CCS' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 15 } },
          ],
          responses: { '200': { description: 'Precios, disponibilidad por ciudad y tiendas con retiro en sucursal (no almacenado)' } },
        },
      },
    },
  });
});

// Guarantee all /api/* 404s and body-parser/runtime errors return JSON (never fall through to HTML)
app.all('/api/*', (_req: Request, res: Response) => {
  res.status(404).json({
    error: 'ApiRouteNotFound',
    message: 'El endpoint API solicitado no existe.',
  });
});

app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const errObj = err as { type?: string; status?: number; statusCode?: number; message?: string };
  if (errObj?.type === 'entity.too.large' || errObj?.status === 413) {
    res.status(413).json({
      error: 'PayloadTooLarge',
      message: 'El archivo PDF supera el tamaño máximo permitido por el servidor (15 MB).',
    });
    return;
  }
  const status = errObj?.status || errObj?.statusCode || 400;
  res.status(status).json({
    error: 'ApiRequestError',
    message: errObj?.message || 'Error procesando la solicitud API.',
  });
});

// --- Frontend Serving (Vite Dev Middleware or Production Dist) ---
async function startServer() {
  await pharmacologyStore.init();
  startExpansionScheduler();

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `FarmaCore Clinical Server listening on http://0.0.0.0:${PORT} (storage: ${pharmacologyStore.getStorageMode()})`
    );
  });
  httpServer.requestTimeout = 55_000;
  httpServer.headersTimeout = 56_000;
}

startServer().catch((err) => {
  console.error('Error fatal al iniciar FarmaCore:', err);
  process.exit(1);
});
