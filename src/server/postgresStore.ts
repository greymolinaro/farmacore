import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type {
  ConcordanceStatus,
  DigitizationLogEntry,
  ExpansionQueueItem,
  MedicationRecord,
  SyncAuditEntry,
} from '../types/pharmacology.ts';
import { SEED_MEDICATIONS } from './seedCatalog.ts';
import { deterministicParseInternationalPosology } from './structuredPharmacologyAnalyzer.ts';
import { enrichSeedMedicationsWithVeAndBilingual } from './veAndBilingualSeedEnricher.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const LOCAL_DB_DIR = path.join(ROOT_DIR, 'data');
const LOCAL_DB_FILE = path.join(LOCAL_DB_DIR, 'farmacore-local-db.json');
const SCHEMA_SQL_PATH = path.join(ROOT_DIR, 'db', 'schema.sql');

export interface RegisteredApiKey {
  prefix: string;
  appName: string;
  organization: string;
  scopes: string[];
  active: boolean;
  requestsCount: number;
  lastUsedAt: string | null;
}

export interface ExpansionProgramPersistedState {
  autoEnabled: boolean;
  dailyQuota: number;
  ingestedToday: number;
  lastRunDate: string;
  lastDiscoveryAt: string | null;
  lastRefreshAt: string | null;
}

interface LocalDbSnapshot {
  medications: MedicationRecord[];
  audits: SyncAuditEntry[];
  digitizationLogs: DigitizationLogEntry[];
  expansionQueue: ExpansionQueueItem[];
  expansionState: ExpansionProgramPersistedState;
  apiKeys: Array<{ hash: string } & RegisteredApiKey>;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

const DEMO_API_KEY = 'fc_demo_clinical_read_2026';

function hydrateMedicationStructuredFields(record: MedicationRecord): MedicationRecord {
  if (record.structuredPosology && record.warningTable && record.concordanceReport) {
    return record;
  }
  const parsed = deterministicParseInternationalPosology({
    rxcui: record.rxcui,
    normalizedName: record.normalizedName,
    routes: record.routes,
    indicationsRaw: record.indications,
    dosageRaw: record.posology.adult.summary,
    pediatricRaw: record.posology.pediatric.summary,
    contraindicationsRaw: record.contraindications.join('. '),
    warningsRaw: record.warnings.join('. '),
    presentations: record.presentations,
  });

  const pedMin =
    record.posology.pediatric.minMgKgDay ??
    parsed.structuredPosology.numericLimits.pediatricMinMgKgDay;
  const pedMax =
    record.posology.pediatric.maxMgKgDay ??
    parsed.structuredPosology.numericLimits.pediatricMaxMgKgDay;
  const structuredPosology = record.structuredPosology || {
    ...parsed.structuredPosology,
    numericLimits: {
      ...parsed.structuredPosology.numericLimits,
      pediatricMinMgKgDay: pedMin ?? null,
      pediatricMaxMgKgDay: pedMax ?? null,
      pediatricDefaultDosesPerDay:
        record.posology.pediatric.dosesPerDay ??
        parsed.structuredPosology.numericLimits.pediatricDefaultDosesPerDay ??
        null,
      pediatricMaxDailyMg:
        record.posology.pediatric.maxAbsoluteDailyMg ??
        parsed.structuredPosology.numericLimits.pediatricMaxDailyMg ??
        null,
    },
  };

  const veSnap = record.countryAdaptations.find((c) => c.countryCode === 'VE')?.inhrrSnapshot;
  const concordanceReport = record.concordanceReport || {
    status: 'parcial_sin_datos' as const,
    noticeBanner:
      'Registro previo actualizado con extracción numérica base; sincroniza INHRR o fuentes en vivo para verificar concordancia completa.',
    internationalNumericRecovered:
      structuredPosology.numericLimits.extractionMethod !== 'text_only',
    nationalPdfAnalyzed: Boolean(veSnap?.inhrrStructuredAnalysis?.pdfAnalyzed),
    nationalNumericRecovered: Boolean(
      veSnap?.inhrrStructuredAnalysis?.regimens?.length ||
        veSnap?.inhrrStructuredAnalysis?.concentrations?.length
    ),
    nationalPdfUrl: veSnap?.fichas?.[0]?.pdfUrl || record.sources.inhrrFichaPdfUrl || null,
    discrepancies: [],
    checkedAt: record.updatedAt || record.sources.lastSyncedAt || new Date().toISOString(),
  };

  return {
    ...record,
    structuredPosology,
    warningTable: record.warningTable || parsed.warningTable,
    concordanceReport,
  };
}

export class PharmacologyStore {
  private pool: pg.Pool | null = null;
  private storageMode: 'postgresql' | 'local-file' = 'local-file';
  private initialized = false;

  // Local fallback memory state (persisted to ./data/farmacore-local-db.json when PG is unavailable)
  private medications = new Map<string, MedicationRecord>();
  private syncAudits: SyncAuditEntry[] = [];
  private digitizationLogs: DigitizationLogEntry[] = [];
  private expansionQueue = new Map<string, ExpansionQueueItem>();
  private apiKeys = new Map<string, RegisteredApiKey>();
  private expansionState: ExpansionProgramPersistedState = {
    autoEnabled: true,
    dailyQuota: 15,
    ingestedToday: 0,
    lastRunDate: new Date().toISOString().slice(0, 10),
    lastDiscoveryAt: null,
    lastRefreshAt: null,
  };

  async init(): Promise<void> {
    if (this.initialized) return;

    const hasPgConfig = Boolean(
      process.env.DATABASE_URL ||
        (process.env.PGHOST && process.env.PGDATABASE && process.env.PGUSER)
    );

    if (hasPgConfig) {
      try {
        const poolConfig: pg.PoolConfig = process.env.DATABASE_URL
          ? {
              connectionString: process.env.DATABASE_URL,
              connectionTimeoutMillis: 3500,
              ssl:
                process.env.PGSSL === 'true'
                  ? { rejectUnauthorized: false }
                  : undefined,
            }
          : {
              host: process.env.PGHOST || '127.0.0.1',
              port: Number(process.env.PGPORT) || 5432,
              database: process.env.PGDATABASE || 'farmacore',
              user: process.env.PGUSER || 'farmacore_user',
              password: process.env.PGPASSWORD || '',
              connectionTimeoutMillis: 3500,
              ssl:
                process.env.PGSSL === 'true'
                  ? { rejectUnauthorized: false }
                  : undefined,
            };

        const candidatePool = new Pool(poolConfig);
        await candidatePool.query('SELECT 1');

        if (fs.existsSync(SCHEMA_SQL_PATH)) {
          const schemaSql = fs.readFileSync(SCHEMA_SQL_PATH, 'utf-8');
          await candidatePool.query(schemaSql);
        }

        this.pool = candidatePool;
        this.storageMode = 'postgresql';
        await this.bootstrapPostgresSeed();
        this.initialized = true;
        console.log('FarmaCore Store: PostgreSQL conectado y esquema inicializado.');
        return;
      } catch (err) {
        console.warn(
          'FarmaCore Store: PostgreSQL no accesible, activando respaldo local JSON:',
          err instanceof Error ? err.message : String(err)
        );
        this.pool = null;
      }
    }

    this.storageMode = 'local-file';
    this.loadLocalSnapshot();
    this.bootstrapLocalSeed();
    this.initialized = true;
    console.log(
      `FarmaCore Store: almacenamiento local activo (${this.medications.size} medicamentos).`
    );
  }

  getStorageMode(): 'postgresql' | 'local-file' {
    return this.storageMode;
  }

  private loadLocalSnapshot(): void {
    try {
      if (!fs.existsSync(LOCAL_DB_FILE)) return;
      const raw = fs.readFileSync(LOCAL_DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<LocalDbSnapshot>;

      if (Array.isArray(parsed.medications)) {
        const enriched = enrichSeedMedicationsWithVeAndBilingual(parsed.medications);
        for (const med of enriched) {
          this.medications.set(med.rxcui, hydrateMedicationStructuredFields(med));
        }
      }
      if (Array.isArray(parsed.audits)) {
        this.syncAudits = parsed.audits.slice(0, 200);
      }
      if (Array.isArray(parsed.digitizationLogs)) {
        this.digitizationLogs = parsed.digitizationLogs.slice(0, 400);
      }
      if (Array.isArray(parsed.expansionQueue)) {
        for (const item of parsed.expansionQueue) {
          this.expansionQueue.set(item.rxcui, item);
        }
      }
      if (parsed.expansionState) {
        this.expansionState = {
          ...this.expansionState,
          ...parsed.expansionState,
        };
      }
      if (Array.isArray(parsed.apiKeys)) {
        for (const k of parsed.apiKeys) {
          const { hash, ...rest } = k;
          if (hash) this.apiKeys.set(hash, rest);
        }
      }
    } catch (err) {
      console.warn(
        'FarmaCore Store: no se pudo leer snapshot local, iniciando desde semilla:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private persistLocalSnapshot(): void {
    if (this.storageMode !== 'local-file') return;
    try {
      if (!fs.existsSync(LOCAL_DB_DIR)) {
        fs.mkdirSync(LOCAL_DB_DIR, { recursive: true });
      }
      const snapshot: LocalDbSnapshot = {
        medications: Array.from(this.medications.values()),
        audits: this.syncAudits.slice(0, 200),
        digitizationLogs: this.digitizationLogs.slice(0, 400),
        expansionQueue: Array.from(this.expansionQueue.values()),
        expansionState: this.expansionState,
        apiKeys: Array.from(this.apiKeys.entries()).map(([hash, data]) => ({
          hash,
          ...data,
        })),
      };
      const tmpPath = `${LOCAL_DB_FILE}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf-8');
      fs.renameSync(tmpPath, LOCAL_DB_FILE);
    } catch (err) {
      console.warn(
        'FarmaCore Store: advertencia al escribir snapshot local:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private bootstrapLocalSeed(): void {
    let changed = false;
    for (const seedMed of SEED_MEDICATIONS) {
      if (!this.medications.has(seedMed.rxcui)) {
        this.medications.set(seedMed.rxcui, seedMed);
        changed = true;
      }
    }

    if (this.syncAudits.length === 0) {
      this.syncAudits.push({
        id: 'audit-init-1',
        source: 'WHO EML 23rd + RxNorm + openFDA + DailyMed + MedlinePlus + VE LNME',
        queryTerm: `Catálogo Esencial Base (${SEED_MEDICATIONS.length} principios activos)`,
        recordsAdded: SEED_MEDICATIONS.length,
        recordsUpdated: 0,
        status: 'completed',
        notes: 'Inicialización bilingüe (ES/EN) con adecuación Venezuela (MPPS/INHRR) y timestamps.',
        executedAt: new Date().toISOString(),
      });
      changed = true;
    }

    const demoHash = hashApiKey(DEMO_API_KEY);
    if (!this.apiKeys.has(demoHash)) {
      this.apiKeys.set(demoHash, {
        prefix: 'fc_demo_cli...',
        appName: 'Sandbox Clínico FarmaCore',
        organization: 'Entorno de Pruebas HIS/EMR',
        scopes: ['medications:read', 'posology:calc', 'interactions:read', 'sync:trigger'],
        active: true,
        requestsCount: 0,
        lastUsedAt: null,
      });
      changed = true;
    }

    if (changed) this.persistLocalSnapshot();
  }

  private async bootstrapPostgresSeed(): Promise<void> {
    if (!this.pool) return;

    await this.pool.query(
      `INSERT INTO programa_actualizacion_estado (id, auto_enabled, daily_quota, ingested_today, last_run_date)
       VALUES (1, TRUE, 15, 0, $1)
       ON CONFLICT (id) DO NOTHING`,
      [new Date().toISOString().slice(0, 10)]
    );

    const demoHash = hashApiKey(DEMO_API_KEY);
    await this.pool.query(
      `INSERT INTO clientes_api (api_key_hash, prefix, app_name, organization, scopes, active)
       VALUES ($1, $2, $3, $4, $5::jsonb, TRUE)
       ON CONFLICT (api_key_hash) DO NOTHING`,
      [
        demoHash,
        'fc_demo_cli...',
        'Sandbox Clínico FarmaCore',
        'Entorno de Pruebas HIS/EMR',
        JSON.stringify(['medications:read', 'posology:calc', 'interactions:read', 'sync:trigger']),
      ]
    );

    const countRes = await this.pool.query<{ total: string }>('SELECT COUNT(*) AS total FROM medicamentos');
    const existingCount = Number(countRes.rows[0]?.total || 0);

    for (const med of SEED_MEDICATIONS) {
      await this.upsertMedication(med);
    }

    if (existingCount === 0) {
      await this.addSyncAudit({
        id: 'audit-init-pg-1',
        source: 'WHO EML 23rd + RxNorm + openFDA + DailyMed + MedlinePlus + VE LNME',
        queryTerm: `Catálogo Esencial Base (${SEED_MEDICATIONS.length} principios activos)`,
        recordsAdded: SEED_MEDICATIONS.length,
        recordsUpdated: 0,
        status: 'completed',
        notes: 'Inicialización en PostgreSQL con esquema bilingüe (ES/EN), Venezuela (INHRR/LNME) y timestamps.',
        executedAt: new Date().toISOString(),
      });
    }
  }

  async getAllMedications(): Promise<MedicationRecord[]> {
    if (this.pool) {
      const res = await this.pool.query<{
        full_record: MedicationRecord;
        created_at: Date | string;
        updated_at: Date | string;
        synced_at: Date | string;
      }>('SELECT full_record, created_at, updated_at, synced_at FROM medicamentos ORDER BY updated_at DESC');

      return res.rows.map((row) =>
        hydrateMedicationStructuredFields({
          ...row.full_record,
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
          sources: {
            ...row.full_record.sources,
            lastSyncedAt: new Date(row.synced_at).toISOString(),
          },
        })
      );
    }

    return Array.from(this.medications.values())
      .map(hydrateMedicationStructuredFields)
      .sort((a, b) => {
        const ta = new Date(a.updatedAt || a.sources.lastSyncedAt).getTime();
        const tb = new Date(b.updatedAt || b.sources.lastSyncedAt).getTime();
        return tb - ta;
      });
  }

  async getMedication(rxcui: string): Promise<MedicationRecord | null> {
    if (this.pool) {
      const res = await this.pool.query<{
        full_record: MedicationRecord;
        created_at: Date | string;
        updated_at: Date | string;
        synced_at: Date | string;
      }>('SELECT full_record, created_at, updated_at, synced_at FROM medicamentos WHERE rxcui = $1', [rxcui]);
      const row = res.rows[0];
      if (!row) return null;
      return hydrateMedicationStructuredFields({
        ...row.full_record,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
        sources: {
          ...row.full_record.sources,
          lastSyncedAt: new Date(row.synced_at).toISOString(),
        },
      });
    }

    const found = this.medications.get(rxcui);
    return found ? hydrateMedicationStructuredFields(found) : null;
  }

  async upsertMedication(
    med: MedicationRecord
  ): Promise<{ created: boolean; record: MedicationRecord }> {
    const nowIso = new Date().toISOString();

    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');

        const existingRes = await client.query<{ created_at: Date | string }>(
          'SELECT created_at FROM medicamentos WHERE rxcui = $1',
          [med.rxcui]
        );
        const created = existingRes.rows.length === 0;
        const createdAtIso = existingRes.rows[0]?.created_at
          ? new Date(existingRes.rows[0].created_at).toISOString()
          : med.createdAt || nowIso;

        const storedRecord: MedicationRecord = {
          ...med,
          createdAt: createdAtIso,
          updatedAt: nowIso,
          sources: {
            ...med.sources,
            lastSyncedAt: med.sources.lastSyncedAt || nowIso,
          },
        };

        if (med.atcCode && med.atcCode !== 'N/D') {
          await client.query(
            `INSERT INTO clasificacion_atc (codigo_atc, descripcion_es, descripcion_en, ddd)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (codigo_atc) DO UPDATE SET
               descripcion_es = EXCLUDED.descripcion_es,
               descripcion_en = EXCLUDED.descripcion_en,
               ddd = EXCLUDED.ddd,
               updated_at = NOW()`,
            [
              med.atcCode,
              med.translations?.es.atcDescription || med.atcDescription,
              med.translations?.en.atcDescription || med.atcDescription,
              med.dddValue,
            ]
          );
        }

        await client.query(
          `INSERT INTO medicamentos (
             rxcui, normalized_name, synonyms, brand_names, active_ingredient,
             drug_type, atc_code, ddd_value, who_eml_status, who_eml_section,
             data_es, data_en, structured_posology, numeric_limits, warning_table,
             concordance_report, full_record, created_at, updated_at, synced_at
           )
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb, $17::jsonb, $18, NOW(), $19)
           ON CONFLICT (rxcui) DO UPDATE SET
             normalized_name = EXCLUDED.normalized_name,
             synonyms = EXCLUDED.synonyms,
             brand_names = EXCLUDED.brand_names,
             active_ingredient = EXCLUDED.active_ingredient,
             drug_type = EXCLUDED.drug_type,
             atc_code = EXCLUDED.atc_code,
             ddd_value = EXCLUDED.ddd_value,
             who_eml_status = EXCLUDED.who_eml_status,
             who_eml_section = EXCLUDED.who_eml_section,
             data_es = EXCLUDED.data_es,
             data_en = EXCLUDED.data_en,
             structured_posology = EXCLUDED.structured_posology,
             numeric_limits = EXCLUDED.numeric_limits,
             warning_table = EXCLUDED.warning_table,
             concordance_report = EXCLUDED.concordance_report,
             full_record = EXCLUDED.full_record,
             updated_at = NOW(),
             synced_at = EXCLUDED.synced_at`,
          [
            med.rxcui,
            med.normalizedName,
            JSON.stringify(med.synonyms),
            JSON.stringify(med.brandNames),
            med.activeIngredient,
            med.drugType,
            med.atcCode,
            med.dddValue,
            med.whoEml.status,
            med.whoEml.section,
            JSON.stringify(med.translations?.es || {}),
            JSON.stringify(med.translations?.en || {}),
            JSON.stringify(med.structuredPosology || {}),
            JSON.stringify(med.structuredPosology?.numericLimits || {}),
            JSON.stringify(med.warningTable || []),
            JSON.stringify(med.concordanceReport || {}),
            JSON.stringify(storedRecord),
            createdAtIso,
            storedRecord.sources.lastSyncedAt,
          ]
        );

        await client.query(
          `INSERT INTO etiquetas_fda (rxcui, setid, ndc_list, indicaciones, advertencias, interacciones, url_pdf, url_zip)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)
           ON CONFLICT (rxcui) DO UPDATE SET
             setid = EXCLUDED.setid,
             ndc_list = EXCLUDED.ndc_list,
             indicaciones = EXCLUDED.indicaciones,
             advertencias = EXCLUDED.advertencias,
             interacciones = EXCLUDED.interacciones,
             url_pdf = EXCLUDED.url_pdf,
             url_zip = EXCLUDED.url_zip,
             updated_at = NOW()`,
          [
            med.rxcui,
            med.sources.dailymedSetId || med.sources.openFdaSetId,
            JSON.stringify(med.presentations.map((p) => p.ndc)),
            med.indications,
            med.warnings.join(' | '),
            med.interactions.map((i) => `${i.interactingAgent}: ${i.clinicalManagement}`).join(' | '),
            med.sources.dailymedPdfUrl,
            med.sources.dailymedZipUrl,
          ]
        );

        await client.query('DELETE FROM productos WHERE rxcui = $1', [med.rxcui]);
        for (const p of med.presentations) {
          await client.query(
            `INSERT INTO productos (rxcui, ndc, fabricante, forma, concentracion, presentacion)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [med.rxcui, p.ndc, p.manufacturer, p.form, p.strength, p.packaging]
          );
        }

        for (const lang of ['es', 'en'] as const) {
          const info = med.patientInfo[lang];
          await client.query(
            `INSERT INTO informacion_paciente (rxcui, idioma, titulo, url_medlineplus, resumen)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (rxcui, idioma) DO UPDATE SET
               titulo = EXCLUDED.titulo,
               url_medlineplus = EXCLUDED.url_medlineplus,
               resumen = EXCLUDED.resumen,
               fecha_verificacion = NOW(),
               updated_at = NOW()`,
            [med.rxcui, lang, info.title, info.url, info.summary]
          );
        }

        for (const ca of med.countryAdaptations) {
          await client.query(
            `INSERT INTO adecuacion_pais (rxcui, country_code, authority, formulary_status, local_brands, notes, registry_url)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
             ON CONFLICT (rxcui, country_code) DO UPDATE SET
               authority = EXCLUDED.authority,
               formulary_status = EXCLUDED.formulary_status,
               local_brands = EXCLUDED.local_brands,
               notes = EXCLUDED.notes,
               registry_url = EXCLUDED.registry_url,
               updated_at = NOW()`,
            [
              med.rxcui,
              ca.countryCode,
              ca.authority,
              ca.formularyStatus,
              JSON.stringify(ca.localBrandExamples),
              ca.notes,
              ca.registryUrl || null,
            ]
          );
        }

        await client.query('DELETE FROM posologia_estructurada WHERE rxcui = $1', [med.rxcui]);
        for (const reg of med.structuredPosology?.regimens || []) {
          await client.query(
            `INSERT INTO posologia_estructurada (
               rxcui, regimen_id, indication_or_diagnosis, population, age_min_years, age_max_years,
               weight_min_kg, weight_max_kg, route, dose_basis, min_dose_value, max_dose_value,
               dose_unit, interval_hours, doses_per_day, max_single_dose_mg, max_daily_dose_mg,
               max_daily_mg_per_kg, duration_days_min, duration_days_max, renal_threshold_ml_min,
               renal_adjustment_text, clinical_notes, source_origin
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
            [
              med.rxcui,
              reg.id,
              reg.indicationOrDiagnosis,
              reg.population,
              reg.ageMinYears ?? null,
              reg.ageMaxYears ?? null,
              reg.weightMinKg ?? null,
              reg.weightMaxKg ?? null,
              reg.route,
              reg.doseBasis,
              reg.minDoseValue ?? null,
              reg.maxDoseValue ?? null,
              reg.doseUnit,
              reg.intervalHours ?? null,
              reg.dosesPerDay != null ? Math.round(reg.dosesPerDay) : null,
              reg.maxSingleDoseMg ?? null,
              reg.maxDailyDoseMg ?? null,
              reg.maxDailyMgPerKg ?? null,
              reg.durationDaysMin != null ? Math.round(reg.durationDaysMin) : null,
              reg.durationDaysMax != null ? Math.round(reg.durationDaysMax) : null,
              reg.renalAdjustmentThresholdMlMin ?? null,
              reg.renalAdjustmentText ?? null,
              reg.clinicalNotes,
              reg.sourceOrigin,
            ]
          );
        }

        await client.query('DELETE FROM concentraciones_farmaco WHERE rxcui = $1', [med.rxcui]);
        for (const conc of med.structuredPosology?.concentrations || []) {
          await client.query(
            `INSERT INTO concentraciones_farmaco (
               rxcui, form, route, strength_value, strength_unit, per_volume_value, per_volume_unit, raw_strength, source_origin
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
              med.rxcui,
              conc.form.slice(0, 150),
              conc.route.slice(0, 110),
              conc.value,
              conc.unit.slice(0, 35),
              conc.perVolumeValue ?? null,
              conc.perVolumeUnit ? conc.perVolumeUnit.slice(0, 35) : null,
              conc.rawStrength.slice(0, 290),
              conc.sourceOrigin.slice(0, 75),
            ]
          );
        }

        await client.query('DELETE FROM advertencias_farmaco WHERE rxcui = $1', [med.rxcui]);
        for (const warn of med.warningTable || []) {
          await client.query(
            `INSERT INTO advertencias_farmaco (
               rxcui, category, severity, affected_parameter, numeric_limit, warning_text, recommended_action, source_origin
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              med.rxcui,
              warn.category.slice(0, 75),
              warn.severity.slice(0, 30),
              warn.affectedParameter.slice(0, 155),
              warn.numericLimit.slice(0, 155),
              warn.warningText,
              warn.recommendedAction,
              warn.sourceOrigin.slice(0, 75),
            ]
          );
        }

        await client.query('COMMIT');
        return { created, record: storedRecord };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    const existing = this.medications.get(med.rxcui);
    const created = !existing;
    const storedRecord: MedicationRecord = {
      ...med,
      createdAt: existing?.createdAt || med.createdAt || nowIso,
      updatedAt: nowIso,
      sources: {
        ...med.sources,
        lastSyncedAt: med.sources.lastSyncedAt || nowIso,
      },
    };
    this.medications.set(med.rxcui, storedRecord);
    this.persistLocalSnapshot();
    return { created, record: storedRecord };
  }

  async getStaleMedications(maxAgeMs: number, limit: number): Promise<MedicationRecord[]> {
    const cutoffMs = Date.now() - maxAgeMs;
    const all = await this.getAllMedications();
    return all
      .filter((m) => new Date(m.sources.lastSyncedAt).getTime() < cutoffMs)
      .slice(0, limit);
  }

  async getSyncAudits(limit = 50): Promise<SyncAuditEntry[]> {
    if (this.pool) {
      const res = await this.pool.query<{
        id: string;
        fuente: string;
        termino_consulta: string;
        registros_nuevos: number;
        registros_actualizados: number;
        estado: SyncAuditEntry['status'];
        observaciones: string;
        ejecutado_en: Date | string;
      }>(
        `SELECT id, fuente, termino_consulta, registros_nuevos, registros_actualizados, estado, observaciones, ejecutado_en
         FROM auditoria_sincronizacion
         ORDER BY ejecutado_en DESC
         LIMIT $1`,
        [limit]
      );
      return res.rows.map((r) => ({
        id: r.id,
        source: r.fuente,
        queryTerm: r.termino_consulta,
        recordsAdded: r.registros_nuevos,
        recordsUpdated: r.registros_actualizados,
        status: r.estado,
        notes: r.observaciones || '',
        executedAt: new Date(r.ejecutado_en).toISOString(),
      }));
    }

    return this.syncAudits.slice(0, limit);
  }

  async addSyncAudit(audit: SyncAuditEntry): Promise<void> {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO auditoria_sincronizacion
           (id, fuente, termino_consulta, registros_nuevos, registros_actualizados, estado, observaciones, ejecutado_en)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          audit.id,
          audit.source,
          audit.queryTerm,
          audit.recordsAdded,
          audit.recordsUpdated,
          audit.status,
          audit.notes,
          audit.executedAt,
        ]
      );
      return;
    }

    this.syncAudits.unshift(audit);
    if (this.syncAudits.length > 200) {
      this.syncAudits = this.syncAudits.slice(0, 200);
    }
    this.persistLocalSnapshot();
  }

  async addDigitizationLog(entry: DigitizationLogEntry): Promise<void> {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO bitacora_digitalizacion (
           id, rxcui, medication_name, international_source, national_source,
           concordance_status, summary, discrepancies, numeric_snapshot, pdf_url_analyzed, executed_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11)
         ON CONFLICT (id) DO NOTHING`,
        [
          entry.id,
          entry.rxcui,
          entry.medicationName.slice(0, 240),
          entry.internationalSource.slice(0, 150),
          entry.nationalSource.slice(0, 150),
          entry.concordanceStatus,
          entry.summary,
          JSON.stringify(entry.discrepancies || []),
          JSON.stringify(entry.numericSnapshot || {}),
          entry.pdfUrlAnalyzed || null,
          entry.executedAt,
        ]
      );
      return;
    }

    this.digitizationLogs.unshift(entry);
    if (this.digitizationLogs.length > 400) {
      this.digitizationLogs = this.digitizationLogs.slice(0, 400);
    }
    this.persistLocalSnapshot();
  }

  async getDigitizationLogs(options?: {
    status?: ConcordanceStatus;
    rxcui?: string;
    limit?: number;
  }): Promise<{
    logs: DigitizationLogEntry[];
    counts: Record<ConcordanceStatus, number>;
  }> {
    const limit = Math.min(Math.max(options?.limit ?? 80, 1), 300);

    if (this.pool) {
      const countsRes = await this.pool.query<{ concordance_status: ConcordanceStatus; cnt: string }>(
        'SELECT concordance_status, COUNT(*) AS cnt FROM bitacora_digitalizacion GROUP BY concordance_status'
      );
      const counts: Record<ConcordanceStatus, number> = {
        sin_discrepancias: 0,
        con_discrepancias: 0,
        parcial_sin_datos: 0,
      };
      for (const r of countsRes.rows) {
        if (r.concordance_status in counts) {
          counts[r.concordance_status] = Number(r.cnt || 0);
        }
      }

      const whereClauses: string[] = [];
      const params: unknown[] = [];
      if (options?.status) {
        params.push(options.status);
        whereClauses.push(`concordance_status = $${params.length}`);
      }
      if (options?.rxcui) {
        params.push(options.rxcui);
        whereClauses.push(`rxcui = $${params.length}`);
      }
      params.push(limit);
      const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const res = await this.pool.query<{
        id: string;
        rxcui: string;
        medication_name: string;
        international_source: string;
        national_source: string;
        concordance_status: ConcordanceStatus;
        summary: string;
        discrepancies: DigitizationLogEntry['discrepancies'];
        numeric_snapshot: DigitizationLogEntry['numericSnapshot'];
        pdf_url_analyzed: string | null;
        executed_at: Date | string;
      }>(
        `SELECT id, rxcui, medication_name, international_source, national_source,
                concordance_status, summary, discrepancies, numeric_snapshot, pdf_url_analyzed, executed_at
         FROM bitacora_digitalizacion
         ${whereSql}
         ORDER BY executed_at DESC
         LIMIT $${params.length}`,
        params
      );

      return {
        logs: res.rows.map((r) => ({
          id: r.id,
          rxcui: r.rxcui,
          medicationName: r.medication_name,
          internationalSource: r.international_source,
          nationalSource: r.national_source,
          concordanceStatus: r.concordance_status,
          summary: r.summary,
          discrepancies: Array.isArray(r.discrepancies) ? r.discrepancies : [],
          numericSnapshot: r.numeric_snapshot || {
            regimensCount: 0,
            concentrationsCount: 0,
            warningsCount: 0,
          },
          pdfUrlAnalyzed: r.pdf_url_analyzed,
          executedAt: new Date(r.executed_at).toISOString(),
        })),
        counts,
      };
    }

    const counts: Record<ConcordanceStatus, number> = {
      sin_discrepancias: 0,
      con_discrepancias: 0,
      parcial_sin_datos: 0,
    };
    for (const log of this.digitizationLogs) {
      counts[log.concordanceStatus] += 1;
    }

    let filtered = this.digitizationLogs;
    if (options?.status) {
      filtered = filtered.filter((l) => l.concordanceStatus === options.status);
    }
    if (options?.rxcui) {
      filtered = filtered.filter((l) => l.rxcui === options.rxcui);
    }
    return {
      logs: filtered.slice(0, limit),
      counts,
    };
  }

  async getApiKey(hash: string): Promise<RegisteredApiKey | null> {
    if (this.pool) {
      const res = await this.pool.query<{
        prefix: string;
        app_name: string;
        organization: string;
        scopes: string[];
        active: boolean;
        requests_count: number;
        last_used_at: Date | string | null;
      }>('SELECT prefix, app_name, organization, scopes, active, requests_count, last_used_at FROM clientes_api WHERE api_key_hash = $1', [
        hash,
      ]);
      const row = res.rows[0];
      if (!row) return null;
      return {
        prefix: row.prefix,
        appName: row.app_name,
        organization: row.organization,
        scopes: row.scopes,
        active: row.active,
        requestsCount: row.requests_count,
        lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
      };
    }

    return this.apiKeys.get(hash) || null;
  }

  async touchApiKey(hash: string): Promise<void> {
    if (this.pool) {
      await this.pool.query(
        'UPDATE clientes_api SET requests_count = requests_count + 1, last_used_at = NOW(), updated_at = NOW() WHERE api_key_hash = $1',
        [hash]
      );
      return;
    }
    const entry = this.apiKeys.get(hash);
    if (entry) {
      entry.requestsCount += 1;
      entry.lastUsedAt = new Date().toISOString();
    }
  }

  async registerApiKey(hash: string, entry: RegisteredApiKey): Promise<void> {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO clientes_api (api_key_hash, prefix, app_name, organization, scopes, active)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (api_key_hash) DO UPDATE SET
           app_name = EXCLUDED.app_name,
           organization = EXCLUDED.organization,
           scopes = EXCLUDED.scopes,
           active = EXCLUDED.active,
           updated_at = NOW()`,
        [hash, entry.prefix, entry.appName, entry.organization, JSON.stringify(entry.scopes), entry.active]
      );
      return;
    }
    this.apiKeys.set(hash, entry);
    this.persistLocalSnapshot();
  }

  async revokeApiKey(hash: string): Promise<void> {
    if (this.pool) {
      await this.pool.query(
        'UPDATE clientes_api SET active = FALSE, updated_at = NOW() WHERE api_key_hash = $1',
        [hash]
      );
      return;
    }
    const existing = this.apiKeys.get(hash);
    if (existing) {
      existing.active = false;
      this.persistLocalSnapshot();
    }
  }

  async enqueueDiscoveryItems(
    items: Array<{ rxcui: string; sourceName: string; discoverySource: string }>
  ): Promise<number> {
    if (items.length === 0) return 0;

    if (this.pool) {
      let inserted = 0;
      const chunkSize = 250;
      for (let i = 0; i < items.length; i += chunkSize) {
        const chunk = items.slice(i, i + chunkSize);
        const valuesSql: string[] = [];
        const params: unknown[] = [];
        chunk.forEach((item, idx) => {
          const base = idx * 3;
          valuesSql.push(`($${base + 1}, $${base + 2}, $${base + 3})`);
          params.push(item.rxcui, item.sourceName.slice(0, 240), item.discoverySource);
        });
        const res = await this.pool.query(
          `INSERT INTO cola_expansion_farmacos (rxcui, nombre_origen, fuente_descubrimiento)
           VALUES ${valuesSql.join(', ')}
           ON CONFLICT (rxcui) DO NOTHING`,
          params
        );
        inserted += res.rowCount || 0;
      }

      await this.pool.query(
        `UPDATE cola_expansion_farmacos q
         SET estado = 'completed', procesado_en = NOW(), updated_at = NOW()
         FROM medicamentos m
         WHERE q.rxcui = m.rxcui AND q.estado = 'pending'`
      );
      return inserted;
    }

    const nowIso = new Date().toISOString();
    let inserted = 0;
    for (const item of items) {
      if (this.expansionQueue.has(item.rxcui)) continue;
      const alreadyStored = this.medications.has(item.rxcui);
      this.expansionQueue.set(item.rxcui, {
        rxcui: item.rxcui,
        sourceName: item.sourceName.slice(0, 240),
        discoverySource: item.discoverySource,
        status: alreadyStored ? 'completed' : 'pending',
        attempts: 0,
        lastError: null,
        processedAt: alreadyStored ? nowIso : null,
        createdAt: nowIso,
      });
      if (!alreadyStored) inserted += 1;
    }
    this.persistLocalSnapshot();
    return inserted;
  }

  async getPendingExpansionItems(limit: number): Promise<ExpansionQueueItem[]> {
    if (this.pool) {
      const res = await this.pool.query<{
        rxcui: string;
        nombre_origen: string;
        fuente_descubrimiento: string;
        estado: ExpansionQueueItem['status'];
        intentos: number;
        ultimo_error: string | null;
        procesado_en: Date | string | null;
        created_at: Date | string;
      }>(
        `SELECT rxcui, nombre_origen, fuente_descubrimiento, estado, intentos, ultimo_error, procesado_en, created_at
         FROM cola_expansion_farmacos
         WHERE estado = 'pending'
         ORDER BY intentos ASC, created_at ASC
         LIMIT $1`,
        [limit]
      );
      return res.rows.map((r) => ({
        rxcui: r.rxcui,
        sourceName: r.nombre_origen,
        discoverySource: r.fuente_descubrimiento,
        status: r.estado,
        attempts: r.intentos,
        lastError: r.ultimo_error,
        processedAt: r.procesado_en ? new Date(r.procesado_en).toISOString() : null,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    }

    return Array.from(this.expansionQueue.values())
      .filter((item) => item.status === 'pending' && !this.medications.has(item.rxcui))
      .sort((a, b) => a.attempts - b.attempts)
      .slice(0, limit);
  }

  async getRecentExpansionItems(limit = 20): Promise<ExpansionQueueItem[]> {
    if (this.pool) {
      const res = await this.pool.query<{
        rxcui: string;
        nombre_origen: string;
        fuente_descubrimiento: string;
        estado: ExpansionQueueItem['status'];
        intentos: number;
        ultimo_error: string | null;
        procesado_en: Date | string | null;
        created_at: Date | string;
      }>(
        `SELECT rxcui, nombre_origen, fuente_descubrimiento, estado, intentos, ultimo_error, procesado_en, created_at
         FROM cola_expansion_farmacos
         ORDER BY COALESCE(procesado_en, created_at) DESC
         LIMIT $1`,
        [limit]
      );
      return res.rows.map((r) => ({
        rxcui: r.rxcui,
        sourceName: r.nombre_origen,
        discoverySource: r.fuente_descubrimiento,
        status: r.estado,
        attempts: r.intentos,
        lastError: r.ultimo_error,
        processedAt: r.procesado_en ? new Date(r.procesado_en).toISOString() : null,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    }

    return Array.from(this.expansionQueue.values())
      .sort((a, b) => {
        const ta = new Date(a.processedAt || a.createdAt).getTime();
        const tb = new Date(b.processedAt || b.createdAt).getTime();
        return tb - ta;
      })
      .slice(0, limit);
  }

  async updateExpansionItem(
    rxcui: string,
    patch: {
      status: ExpansionQueueItem['status'];
      attemptsDelta?: number;
      lastError?: string | null;
      processedAt?: string | null;
      sourceName?: string;
    }
  ): Promise<void> {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO cola_expansion_farmacos (rxcui, nombre_origen, fuente_descubrimiento, estado, intentos, ultimo_error, procesado_en)
         VALUES ($1, $2, 'Consultado / Captura', $3, $4, $5, $6)
         ON CONFLICT (rxcui) DO UPDATE SET
           estado = EXCLUDED.estado,
           intentos = cola_expansion_farmacos.intentos + $4,
           ultimo_error = EXCLUDED.ultimo_error,
           procesado_en = EXCLUDED.procesado_en,
           updated_at = NOW()`,
        [
          rxcui,
          (patch.sourceName || rxcui).slice(0, 240),
          patch.status,
          patch.attemptsDelta ?? 0,
          patch.lastError ?? null,
          patch.processedAt ?? null,
        ]
      );
      return;
    }

    const nowIso = new Date().toISOString();
    const existing = this.expansionQueue.get(rxcui);
    if (existing) {
      existing.status = patch.status;
      existing.attempts += patch.attemptsDelta ?? 0;
      existing.lastError = patch.lastError ?? null;
      existing.processedAt = patch.processedAt ?? existing.processedAt ?? null;
    } else {
      this.expansionQueue.set(rxcui, {
        rxcui,
        sourceName: patch.sourceName || rxcui,
        discoverySource: 'Consultado / Captura',
        status: patch.status,
        attempts: patch.attemptsDelta ?? 1,
        lastError: patch.lastError ?? null,
        processedAt: patch.processedAt ?? nowIso,
        createdAt: nowIso,
      });
    }
    this.persistLocalSnapshot();
  }

  async getExpansionQueueCounts(): Promise<{
    pending: number;
    completed: number;
    failed: number;
    totalDiscovered: number;
  }> {
    if (this.pool) {
      const res = await this.pool.query<{ estado: string; cnt: string }>(
        'SELECT estado, COUNT(*) AS cnt FROM cola_expansion_farmacos GROUP BY estado'
      );
      let pending = 0;
      let completed = 0;
      let failed = 0;
      for (const r of res.rows) {
        const count = Number(r.cnt || 0);
        if (r.estado === 'pending') pending = count;
        else if (r.estado === 'completed') completed = count;
        else if (r.estado === 'failed') failed = count;
      }
      return {
        pending,
        completed,
        failed,
        totalDiscovered: pending + completed + failed,
      };
    }

    let pending = 0;
    let completed = 0;
    let failed = 0;
    for (const item of this.expansionQueue.values()) {
      if (item.status === 'pending') pending += 1;
      else if (item.status === 'completed') completed += 1;
      else if (item.status === 'failed') failed += 1;
    }
    return {
      pending,
      completed,
      failed,
      totalDiscovered: pending + completed + failed,
    };
  }

  async getExpansionState(): Promise<ExpansionProgramPersistedState> {
    if (this.pool) {
      const res = await this.pool.query<{
        auto_enabled: boolean;
        daily_quota: number;
        ingested_today: number;
        last_run_date: string;
        last_discovery_at: Date | string | null;
        last_refresh_at: Date | string | null;
      }>('SELECT auto_enabled, daily_quota, ingested_today, last_run_date, last_discovery_at, last_refresh_at FROM programa_actualizacion_estado WHERE id = 1');
      const r = res.rows[0];
      if (r) {
        return {
          autoEnabled: r.auto_enabled,
          dailyQuota: r.daily_quota,
          ingestedToday: r.ingested_today,
          lastRunDate: r.last_run_date,
          lastDiscoveryAt: r.last_discovery_at ? new Date(r.last_discovery_at).toISOString() : null,
          lastRefreshAt: r.last_refresh_at ? new Date(r.last_refresh_at).toISOString() : null,
        };
      }
    }

    return { ...this.expansionState };
  }

  async updateExpansionState(patch: Partial<ExpansionProgramPersistedState>): Promise<void> {
    if (this.pool) {
      const current = await this.getExpansionState();
      const next = { ...current, ...patch };
      await this.pool.query(
        `UPDATE programa_actualizacion_estado
         SET auto_enabled = $1,
             daily_quota = $2,
             ingested_today = $3,
             last_run_date = $4,
             last_discovery_at = $5,
             last_refresh_at = $6,
             updated_at = NOW()
         WHERE id = 1`,
        [
          next.autoEnabled,
          next.dailyQuota,
          next.ingestedToday,
          next.lastRunDate,
          next.lastDiscoveryAt,
          next.lastRefreshAt,
        ]
      );
      return;
    }

    this.expansionState = {
      ...this.expansionState,
      ...patch,
    };
    this.persistLocalSnapshot();
  }
}

export const pharmacologyStore = new PharmacologyStore();
