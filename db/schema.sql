-- FarmaCore PostgreSQL Schema
-- Incluye timestamps de registro (created_at, updated_at, synced_at), soporte bilingüe (es/en),
-- adecuación por país (incluyendo Venezuela MPPS/INHRR/SACS) y cola de expansión automatizada (15 fármacos/día).

CREATE TABLE IF NOT EXISTS clasificacion_atc (
  codigo_atc VARCHAR(20) PRIMARY KEY,
  descripcion_es TEXT NOT NULL,
  descripcion_en TEXT NOT NULL,
  ddd VARCHAR(120),
  version_indice VARCHAR(40) DEFAULT 'WHO ATC/DDD 2025',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS medicamentos (
  rxcui VARCHAR(32) PRIMARY KEY,
  normalized_name VARCHAR(250) NOT NULL,
  synonyms JSONB NOT NULL DEFAULT '[]'::jsonb,
  brand_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  active_ingredient VARCHAR(250) NOT NULL,
  drug_type VARCHAR(250) NOT NULL,
  atc_code VARCHAR(20),
  ddd_value VARCHAR(120),
  who_eml_status VARCHAR(32) NOT NULL DEFAULT 'Not Listed',
  who_eml_section TEXT,
  data_es JSONB NOT NULL DEFAULT '{}'::jsonb,
  data_en JSONB NOT NULL DEFAULT '{}'::jsonb,
  full_record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_medicamentos_name ON medicamentos (LOWER(normalized_name));
CREATE INDEX IF NOT EXISTS idx_medicamentos_atc ON medicamentos (atc_code);
CREATE INDEX IF NOT EXISTS idx_medicamentos_synced ON medicamentos (synced_at);

ALTER TABLE medicamentos ADD COLUMN IF NOT EXISTS structured_posology JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE medicamentos ADD COLUMN IF NOT EXISTS numeric_limits JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE medicamentos ADD COLUMN IF NOT EXISTS warning_table JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE medicamentos ADD COLUMN IF NOT EXISTS concordance_report JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS posologia_estructurada (
  id SERIAL PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL REFERENCES medicamentos(rxcui) ON DELETE CASCADE,
  regimen_id VARCHAR(120) NOT NULL,
  indication_or_diagnosis TEXT NOT NULL,
  population VARCHAR(32) NOT NULL,
  age_min_years NUMERIC(6,2),
  age_max_years NUMERIC(6,2),
  weight_min_kg NUMERIC(6,2),
  weight_max_kg NUMERIC(6,2),
  route VARCHAR(120) NOT NULL,
  dose_basis VARCHAR(40) NOT NULL,
  min_dose_value NUMERIC(12,4),
  max_dose_value NUMERIC(12,4),
  dose_unit VARCHAR(40) NOT NULL,
  interval_hours NUMERIC(6,2),
  doses_per_day INTEGER,
  max_single_dose_mg NUMERIC(12,4),
  max_daily_dose_mg NUMERIC(12,4),
  max_daily_mg_per_kg NUMERIC(10,4),
  duration_days_min INTEGER,
  duration_days_max INTEGER,
  renal_threshold_ml_min NUMERIC(8,2),
  renal_adjustment_text TEXT,
  clinical_notes TEXT,
  source_origin VARCHAR(80) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_posologia_estructurada_rxcui ON posologia_estructurada (rxcui);
CREATE INDEX IF NOT EXISTS idx_posologia_estructurada_pop ON posologia_estructurada (rxcui, population);

CREATE TABLE IF NOT EXISTS concentraciones_farmaco (
  id SERIAL PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL REFERENCES medicamentos(rxcui) ON DELETE CASCADE,
  form VARCHAR(160) NOT NULL,
  route VARCHAR(120) NOT NULL,
  strength_value NUMERIC(12,4) NOT NULL,
  strength_unit VARCHAR(40) NOT NULL,
  per_volume_value NUMERIC(10,4),
  per_volume_unit VARCHAR(40),
  raw_strength VARCHAR(300) NOT NULL,
  source_origin VARCHAR(80) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_concentraciones_farmaco_rxcui ON concentraciones_farmaco (rxcui);

CREATE TABLE IF NOT EXISTS advertencias_farmaco (
  id SERIAL PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL REFERENCES medicamentos(rxcui) ON DELETE CASCADE,
  category VARCHAR(80) NOT NULL,
  severity VARCHAR(32) NOT NULL,
  affected_parameter VARCHAR(160) NOT NULL,
  numeric_limit VARCHAR(160) NOT NULL,
  warning_text TEXT NOT NULL,
  recommended_action TEXT NOT NULL,
  source_origin VARCHAR(80) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_advertencias_farmaco_rxcui ON advertencias_farmaco (rxcui);

CREATE TABLE IF NOT EXISTS bitacora_digitalizacion (
  id VARCHAR(120) PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL,
  medication_name VARCHAR(250) NOT NULL,
  international_source VARCHAR(160) NOT NULL,
  national_source VARCHAR(160) NOT NULL,
  concordance_status VARCHAR(32) NOT NULL CHECK (concordance_status IN ('sin_discrepancias', 'con_discrepancias', 'parcial_sin_datos')),
  summary TEXT NOT NULL,
  discrepancies JSONB NOT NULL DEFAULT '[]'::jsonb,
  numeric_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  pdf_url_analyzed TEXT,
  executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bitacora_digitalizacion_status ON bitacora_digitalizacion (concordance_status, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_bitacora_digitalizacion_rxcui ON bitacora_digitalizacion (rxcui, executed_at DESC);

CREATE TABLE IF NOT EXISTS etiquetas_fda (
  id SERIAL PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL REFERENCES medicamentos(rxcui) ON DELETE CASCADE,
  setid VARCHAR(120),
  ndc_list JSONB NOT NULL DEFAULT '[]'::jsonb,
  indicaciones TEXT,
  advertencias TEXT,
  interacciones TEXT,
  fecha_etiqueta VARCHAR(60),
  url_pdf TEXT,
  url_zip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (rxcui)
);

CREATE TABLE IF NOT EXISTS productos (
  id SERIAL PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL REFERENCES medicamentos(rxcui) ON DELETE CASCADE,
  ndc VARCHAR(80) NOT NULL,
  fabricante VARCHAR(250),
  forma VARCHAR(200),
  concentracion VARCHAR(250),
  presentacion VARCHAR(300),
  estado_regulatorio VARCHAR(80) DEFAULT 'Vigente',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_productos_rxcui ON productos (rxcui);

CREATE TABLE IF NOT EXISTS informacion_paciente (
  id SERIAL PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL REFERENCES medicamentos(rxcui) ON DELETE CASCADE,
  idioma VARCHAR(5) NOT NULL CHECK (idioma IN ('es', 'en')),
  titulo TEXT NOT NULL,
  url_medlineplus TEXT NOT NULL,
  resumen TEXT,
  fecha_verificacion TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (rxcui, idioma)
);

CREATE TABLE IF NOT EXISTS adecuacion_pais (
  id SERIAL PRIMARY KEY,
  rxcui VARCHAR(32) NOT NULL REFERENCES medicamentos(rxcui) ON DELETE CASCADE,
  country_code VARCHAR(16) NOT NULL,
  authority VARCHAR(160) NOT NULL,
  formulary_status VARCHAR(80) NOT NULL,
  local_brands JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT,
  registry_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (rxcui, country_code)
);

CREATE TABLE IF NOT EXISTS cola_expansion_farmacos (
  rxcui VARCHAR(32) PRIMARY KEY,
  nombre_origen VARCHAR(250) NOT NULL,
  fuente_descubrimiento VARCHAR(80) NOT NULL DEFAULT 'RxNorm allconcepts',
  estado VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK (estado IN ('pending', 'completed', 'failed', 'skipped')),
  intentos INTEGER NOT NULL DEFAULT 0,
  ultimo_error TEXT,
  procesado_en TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cola_expansion_estado ON cola_expansion_farmacos (estado, created_at);

CREATE TABLE IF NOT EXISTS programa_actualizacion_estado (
  id INTEGER PRIMARY KEY DEFAULT 1,
  auto_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  daily_quota INTEGER NOT NULL DEFAULT 15,
  ingested_today INTEGER NOT NULL DEFAULT 0,
  last_run_date VARCHAR(16) NOT NULL DEFAULT '',
  last_discovery_at TIMESTAMPTZ,
  last_refresh_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auditoria_sincronizacion (
  id VARCHAR(120) PRIMARY KEY,
  fuente VARCHAR(120) NOT NULL,
  termino_consulta VARCHAR(200) NOT NULL,
  registros_nuevos INTEGER NOT NULL DEFAULT 0,
  registros_actualizados INTEGER NOT NULL DEFAULT 0,
  estado VARCHAR(24) NOT NULL,
  observaciones TEXT,
  ejecutado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS clientes_api (
  api_key_hash VARCHAR(128) PRIMARY KEY,
  prefix VARCHAR(32) NOT NULL,
  app_name VARCHAR(160) NOT NULL,
  organization VARCHAR(200) NOT NULL,
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  requests_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
