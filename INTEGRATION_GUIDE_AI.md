# Instructivo Técnico para IA — Integración de Software Clínico Externo con FarmaCore API REST

> **Propósito de este documento:** Este instructivo está redactado de forma estructurada para que puedas entregárselo directamente a cualquier asistente de IA (o equipo de ingeniería) y genere automáticamente el código cliente (SDK, adaptadores FHIR/HL7, servicios de prescripción electrónica, calculadoras pediátricas o módulos de farmacia) conectado a la API REST de **FarmaCore**.

---

## 1. Arquitectura de Datos y Fuentes de Verdad
FarmaCore normaliza medicamentos bajo el estándar **RxCUI (RxNorm)** e integra cinco fuentes públicas internacionales junto con la **Lista Modelo de Medicamentos Esenciales de la OMS (WHO EML 23ª ed. / EMLc 9ª ed.)**:

1. **RxNav / RxNorm (NLM)**: Identificador único (`rxcui`), sinónimos, ingredientes activos, formas farmacéuticas y código terapéutico **ATC** vía RxClass.
2. **openFDA Drug Label**: Indicaciones clínicas, dosificación, uso pediátrico, contraindicaciones, advertencias, interacciones, rutas y códigos **NDC**.
3. **DailyMed (SPL)**: `SETID` oficial del inserto, descarga directa de ficha técnica en **PDF** y **ZIP/XML SPL**.
4. **MedlinePlus Connect**: Hojas informativas comprensibles para el paciente en **español (`es`) e inglés (`en`)** vinculadas por RxCUI.
5. **WHO EML & ATC/DDD**: Clasificación de esencialidad (`Core` / `Complementary` / `Not Listed`), Dosis Diaria Definida (`dddValue`) y adecuación regulatoria por país (`GLOBAL_WHO`, `VE`, `ES`, `MX`, `CO`, `AR`, `CL`, `PE`, `US`), incluyendo referencia oficial **Venezuela (MPPS / INHRR / LNME y FTN)**.
6. **Persistencia PostgreSQL Bilingüe (`es` / `en`) y Expansión Continua**: Cada registro conserva timestamps (`createdAt`, `updatedAt`, `lastSyncedAt`), auto-captura cada fármaco consultado y ejecuta un lote automático de **15 fármacos diarios** hasta cubrir todo RxNorm/openFDA.

---

## 2. Contrato de Conexión y Autenticación

- **Base URL:** `https://<HOST_DE_TU_PLATAFORMA>/api/v1` (en desarrollo local: `http://localhost:3000/api/v1`)
- **Formato:** `application/json; charset=utf-8`
- **CORS:** Habilitado para integraciones web clínicas y servidores externos.
- **Autenticación recomendada para software externo:**
  Enviar la cabecera HTTP `X-API-Key: <TU_API_KEY>` (o `Authorization: Bearer <TU_API_KEY>`).
  *Clave de pruebas Sandbox:* `fc_demo_clinical_read_2026`
  *(Si envías una clave inválida o revocada, el servidor responderá `401 Unauthorized`.)*

---

## 3. Catálogo Completo de Endpoints REST

### 3.1. Búsqueda Rápida y Filtrado Clínico
`GET /api/v1/medications`

**Query Parameters opcionales:**
- `q` (string): Búsqueda por nombre genérico, comercial, sinónimo, principio activo, RxCUI o indicación (ej. `amoxicilina`, `tylenol`, `723`). Si no existe localmente, se auto-captura y almacena automáticamente.
- `lang` (string): Idioma de proyección de la monografía (`es` | `en`, default `es`).
- `drugType` (string): Filtro parcial por tipo de fármaco (ej. `Antibiótico`, `AINE`, `IBP`).
- `route` (string): Vía de administración (`Oral`, `Intravenosa`, `Inhalatoria`, `Intramuscular`).
- `atc` (string): Código ATC o prefijo (ej. `J01`, `N02BE01`).
- `country` (string): Código de país (`GLOBAL_WHO`, `VE`, `ES`, `MX`, `CO`, `AR`, `CL`, `PE`, `US`).
- `whoEml` (string): `Core` | `Complementary` | `Not Listed`.
- `limit` (number, default `50`, máx `100`) y `offset` (number, default `0`).

**Respuesta `200 OK`:**
```json
{
  "total": 1,
  "limit": 25,
  "offset": 0,
  "countryFilter": "ES",
  "data": [
    {
      "rxcui": "723",
      "normalizedName": "Amoxicilina",
      "activeIngredient": "Amoxicilina",
      "drugType": "Antibiótico Beta-lactámico (Aminopenicilina)",
      "atcCode": "J01CA04",
      "dddValue": "1.5 g (Oral / Parenteral)",
      "whoEml": { "status": "Core", "section": "6.2.1 Antibacterianos — Grupo Access (AWaRe)" },
      "routes": ["Oral"],
      "presentations": [{ "form": "Cápsula", "strength": "500 mg", "ndc": "0093-3109-05" }]
    }
  ]
}
```

### 3.2. Monografía Completa por RxCUI
`GET /api/v1/medications/:rxcui?live=false`
- Devuelve el objeto completo `MedicationRecord` (indicaciones, posología pediátrica y adulta, presentaciones, vías, contraindicaciones, advertencias, interacciones, MedlinePlus ES/EN y enlaces DailyMed/openFDA).
- Añadir `?live=true` fuerza verificación en tiempo real contra RxNav, openFDA y DailyMed.

### 3.3. Posología Numérica Estructurada y Cálculo por Paciente (Peso, Edad y Diagnóstico)
`GET /api/v1/medications/:rxcui/posology?weightKg=18&ageYears=5&diagnosis=otitis&population=pediatric&route=oral&lang=es`

Calcula automáticamente tanto el rango ponderal pediátrico (`calculatedPediatricDose`) como el esquema específico para el diagnóstico, edad y peso del paciente (`calculatedDose`), respetando los límites máximos absolutos (`hardMaxSingleMg` y `hardMaxDailyMg`).

**Respuesta `200 OK`:**
```json
{
  "rxcui": "723",
  "normalizedName": "Amoxicilina",
  "pediatric": {
    "summary": "Dosis estándar de 40–50 mg/kg/día...",
    "weightBasedMgKgDay": "40–90 mg/kg/día",
    "ageBands": []
  },
  "adult": {
    "standardDose": "500 mg cada 8 h u 875 mg cada 12 h",
    "maxDaily": "3000 mg/día"
  },
  "structuredPosology": {
    "numericLimits": {
      "pediatricMinMgKgDay": 40,
      "pediatricMaxMgKgDay": 90,
      "pediatricDefaultDosesPerDay": 2,
      "pediatricMaxDailyMg": 3000,
      "adultMinSingleDoseMg": 250,
      "adultMaxSingleDoseMg": 875,
      "adultMaxDailyMg": 3000,
      "criticalAlertMaxSingleMg": 1000,
      "criticalAlertMaxDailyMg": 3000,
      "extractionMethod": "curated"
    },
    "regimens": [
      {
        "id": "amox-ped-otitis",
        "indicationOrDiagnosis": "Otitis media aguda / Infección respiratoria alta dosis",
        "population": "pediatric",
        "ageMinYears": 0.25,
        "ageMaxYears": 18,
        "route": "Oral",
        "doseBasis": "mg_per_kg_day",
        "minDoseValue": 80,
        "maxDoseValue": 90,
        "doseUnit": "mg/kg/día",
        "intervalHours": 12,
        "dosesPerDay": 2,
        "maxSingleDoseMg": 1000,
        "maxDailyDoseMg": 3000,
        "sourceOrigin": "Curated WHO EML"
      }
    ],
    "concentrations": [
      { "form": "Cápsula", "route": "Oral", "value": 500, "unit": "mg", "rawStrength": "500 mg", "sourceOrigin": "RxNorm / openFDA" }
    ]
  },
  "matchedRegimens": [],
  "warningTable": [
    {
      "category": "Dosis Máxima",
      "severity": "Crítica",
      "affectedParameter": "Dosis diaria total",
      "numericLimit": "3000 mg/día",
      "warningText": "No exceder 3000 mg/día en adultos ni en pediatría.",
      "recommendedAction": "Limitar dosis calculada al tope máximo diario.",
      "sourceOrigin": "Internacional (FDA/OMS)"
    }
  ],
  "concordanceReport": {
    "status": "sin_discrepancias",
    "noticeBanner": "Validación numérica concordante entre fuentes internacionales y ficha PDF INHRR.",
    "discrepancies": []
  },
  "calculatedPediatricDose": {
    "weightKg": 18,
    "ageYears": 5,
    "dailyRangeMg": "720 – 1620 mg/día",
    "dosesPerDay": 2,
    "perDoseRangeMg": "360 – 810 mg/toma",
    "maxAbsoluteDailyMg": 3000
  },
  "calculatedDose": {
    "indicationOrDiagnosis": "Otitis media aguda / Infección respiratoria alta dosis",
    "population": "pediatric",
    "minSingleDoseMg": 720,
    "maxSingleDoseMg": 810,
    "minDailyDoseMg": 1440,
    "maxDailyDoseMg": 1620,
    "hardMaxSingleMg": 1000,
    "hardMaxDailyMg": 3000
  }
}
```

### 3.4. Verificación de Interacciones y Contraindicaciones
`GET /api/v1/medications/:rxcui/interactions`
- Devuelve `contraindications[]`, `warnings[]` e `interactions[]` con severidad (`Mayor`, `Moderada`, `Menor`), mecanismo y manejo clínico.

### 3.5. Información para Pacientes (MedlinePlus Connect ES/EN)
`GET /api/v1/medications/:rxcui/patient-info`

### 3.6. Captura Dinámica en Vivo por País y Análisis PDF INHRR (solo VE)
`POST /api/v1/medications/capture` (alias compatible: `/api/v1/medications/ingest`)
Body JSON:
```json
{ "query": "metronidazole", "country": "ES" }
```
Consulta automáticamente RxNav, RxClass ATC, openFDA, DailyMed, MedlinePlus Connect y la fuente regulatoria del país especificado (AEMPS España, INVIMA Colombia, openFDA NDC EE. UU., o INHRR Venezuela únicamente cuando `country="VE"`). Extrae valores numéricos por diagnóstico/edad (`countryNumericExtraction`), listado local de presentaciones (`localPresentations[]`), laboratorios proveedores (`supplierLaboratories[]`), construye `warningTable[]`, compara fuentes (`concordanceReport`) y guarda el registro en `bitacora_digitalizacion`. Si existen discrepancias o fallos de extracción numérica/PDF, devuelve `ingestionNotice`.

### 3.7. Bitácora de Digitalización, Expansión Permanente y Agente Regulatorio
- `GET /api/v1/digitization-logs?status=sin_discrepancias&limit=80` — Bitácora persistente de fármacos digitalizados y concordancia entre fuentes internacionales y ficha PDF INHRR (`sin_discrepancias`, `con_discrepancias`, `parcial_sin_datos`).
- `GET /api/v1/expansion/status` — Estado del motor (`postgresql` o `local-file`), cuota diaria configurada (`dailyQuota`), progreso del día y cola pendiente.
- `POST /api/v1/expansion/config` — Modifica `autoEnabled` (boolean) y `dailyQuota` (`1` a `200` fármacos automáticos por día).
- `POST /api/v1/expansion/discover` — Escanea el catálogo fuente (`RxNav allconcepts TTY=IN` + `openFDA`) hacia `cola_expansion_farmacos`.
- `POST /api/v1/expansion/run-batch` — Ejecuta el lote diario automático (incluyendo análisis numérico estructurado, PDF INHRR y bitácora).
- `POST /api/v1/regulatory/extract` — Agente IA lector de PDFs oficiales, URLs públicas o texto regulatorio para extraer y guardar la adecuación por país (`adecuacion_pais`).

### 3.8. Especificación OpenAPI 3.1
`GET /api/v1/openapi.json`

---

## 4. Prompt Maestro Listo para Copiar y Pegar en una IA

Copia el bloque siguiente y entrégalo a tu IA de desarrollo junto con el lenguaje destino de tu aplicación externa:

```text
Actúa como un ingeniero de software senior especializado en interoperabilidad clínica (HIS / EMR / Visor Adaptativo HL7).
Necesito que generes un cliente SDK y módulo de integración completo en [LENGUAJE: TypeScript / Python / C# / Java / PHP] para consumir la API REST de la plataforma farmacológica FarmaCore.

Especificaciones del servicio remoto:
- Base URL: [PEGAR URL DE PRODUCCIÓN O http://localhost:3000/api/v1]
- Autenticación: Header HTTP `X-API-Key: <API_KEY>` (sandbox: `fc_demo_clinical_read_2026`)
- Endpoints obligatorios a encapsular:
  1. `searchMedications({ q, lang, drugType, route, atc, country, whoEml, limit, offset })` -> `GET /medications`
  2. `getMedicationByRxcui(rxcui, liveRefresh = false, lang = 'es')` -> `GET /medications/:rxcui?live=...&lang=...`
  3. `calculatePatientPosology(rxcui, { weightKg?, ageYears?, diagnosis?, population?, route?, lang? })` -> `GET /medications/:rxcui/posology`
  4. `getContraindicationsAndInteractions(rxcui, lang = 'es')` -> `GET /medications/:rxcui/interactions`
  5. `getPatientHandout(rxcui)` -> `GET /medications/:rxcui/patient-info`
  6. `ingestNewMedication(queryOrRxcui)` -> `POST /medications/ingest`
  7. `getDigitizationLogs({ status?, rxcui?, limit? })` -> `GET /digitization-logs`

Requisitos de implementación y datos numéricos estructurados:
- Define interfaces/modelos fuertemente tipados para `MedicationRecord`, `StructuredPosology` (`regimens[]` estratificados por diagnóstico/indicación y edad/población, `concentrations[]` numéricas y `numericLimits`), `MedicationWarningRow[]` (`warningTable`), `ConcordanceReport` (`sin_discrepancias` | `con_discrepancias` | `parcial_sin_datos`) y `PosologyResponse` (`calculatedDose`, `matchedRegimens`, `calculatedPediatricDose`).
- Valida defensivamente el peso del paciente (`weightKg > 0 && weightKg <= 250`) y compara siempre cualquier dosis calculada frente a `hardMaxSingleMg` / `criticalAlertMaxSingleMg` y `hardMaxDailyMg` / `criticalAlertMaxDailyMg`.
- Si `concordanceReport.status !== 'sin_discrepancias'`, muestra obligatoriamente `concordanceReport.noticeBanner` y `concordanceReport.discrepancies[]` como alerta clínica al prescriptor.
- Renderiza `warningTable[]` ordenada por severidad (`Crítica` > `Alta` > `Moderada` > `Informativa`) junto a las concentraciones disponibles.
- Incluye manejo robusto de errores HTTP (401 API Key inválida, 404 RxCUI no encontrado, 429/504 timeouts con reintento exponencial máximo 2 intentos en GET idempotentes).
- Incluye un ejemplo funcional completo para flujo de prescripción electrónica: buscar fármaco -> revisar concordancia INHRR VE / internacional -> calcular dosis exacta por peso, edad y diagnóstico -> validar topes máximos y tabla de advertencias.
```
