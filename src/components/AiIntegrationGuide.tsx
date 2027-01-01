import { useState } from 'react';
import { Check, Copy, Download, Terminal } from 'lucide-react';

export function AiIntegrationGuide() {
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [langTab, setLangTab] = useState<'typescript' | 'python' | 'curl'>('typescript');

  const baseUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/api/v1` : 'http://localhost:3000/api/v1';

  const masterPrompt = `Actúa como un ingeniero de software senior especializado en interoperabilidad clínica (HIS / EMR / Visor Adaptativo HL7 / Receta Electrónica).
Genera un módulo SDK cliente completo, fuertemente tipado y listo para producción en [ELIGE LENGUAJE: TypeScript / Python / C# / Java / PHP] para consumir la API REST de la plataforma farmacológica FarmaCore.

1. CONEXIÓN Y AUTENTICACIÓN:
- Base URL: ${baseUrl}
- Formato: application/json (UTF-8)
- Autenticación: Cabecera HTTP "X-API-Key: <API_KEY>" (para pruebas iniciales usa "fc_demo_clinical_read_2026").
- OpenAPI 3.1 Schema disponible en: ${baseUrl}/openapi.json

2. ENDPOINTS OBLIGATORIOS Y NUEVOS CAMPOS NUMÉRICOS ESTRUCTURADOS:
- searchMedications({ q, lang, drugType, route, atc, country, whoEml, limit, offset })
  -> GET ${baseUrl}/medications
  (Soporta lang: es | en; country: GLOBAL_WHO, VE, ES, MX, CO, AR, CL, PE, US. Cada registro incluye:
   * structuredPosology: { regimens[] estratificados por indicationOrDiagnosis + population/ageMinYears/ageMaxYears/weightMinKg/weightMaxKg + route + minDoseValue/maxDoseValue/doseUnit/doseBasis + maxSingleDoseMg/maxDailyDoseMg; concentrations[] con value/unit/perVolumeValue/perVolumeUnit; numericLimits con topes exactos pediátricos y adultos }
   * warningTable[]: tabla estructurada de advertencias (category, severity, affectedParameter, numericLimit, warningText, recommendedAction, sourceOrigin)
   * concordanceReport: { status: 'sin_discrepancias' | 'con_discrepancias' | 'parcial_sin_datos', noticeBanner, discrepancies[] })
- getMedicationByRxcui(rxcui, liveRefresh = false, lang = 'es')
  -> GET ${baseUrl}/medications/{rxcui}?live={liveRefresh}&lang={lang}
  (Devuelve monografía completa, structuredPosology, warningTable, concordanceReport, adecuación VE MPPS/INHRR PDF y timestamps.)
- calculatePatientPosology(rxcui, { weightKg?, ageYears?, diagnosis?, population?, route?, lang = 'es' })
  -> GET ${baseUrl}/medications/{rxcui}/posology?weightKg={weightKg}&ageYears={ageYears}&diagnosis={diagnosis}&population={population}&route={route}&lang={lang}
  (Devuelve:
   * calculatedDose: dosis calculada exacta para el diagnóstico, edad y peso del paciente (minSingleDoseMg, maxSingleDoseMg, minDailyDoseMg, maxDailyDoseMg, intervalHours, dosesPerDay, hardMaxSingleMg, hardMaxDailyMg)
   * matchedRegimens[]: esquemas que coinciden con el diagnóstico y edad
   * calculatedPediatricDose: rango ponderal mg/día y mg/toma respetando maxAbsoluteDailyMg
   * warningTable[] y concordanceReport)
- getInteractionsAndSafety(rxcui, lang = 'es')
  -> GET ${baseUrl}/medications/{rxcui}/interactions?lang={lang}
  (Devuelve contraindications[], warnings[] e interactions[] con severidad Mayor/Moderada/Menor)
- getPatientHandout(rxcui)
  -> GET ${baseUrl}/medications/{rxcui}/patient-info
  (Hojas MedlinePlus Connect en español e inglés)
- captureMedicationFromPublicApis(queryOrRxcui, country = 'GLOBAL_WHO')
  -> POST ${baseUrl}/medications/capture con body { "query": "...", "country": "ES|CO|VE|MX|AR|CL|PE|US|GLOBAL_WHO" }
  (Captura en vivo desde RxNav, openFDA, DailyMed, MedlinePlus y fuentes del país seleccionado; extrae countryNumericExtraction, localPresentations[] y supplierLaboratories[]. La captura INHRR Venezuela solo se ejecuta cuando country="VE")
- getDigitizationLogs({ status?, rxcui?, limit? })
  -> GET ${baseUrl}/digitization-logs?status={sin_discrepancias|con_discrepancias|parcial_sin_datos}
  (Bitácora persistente de digitalización numérica y auditoría sin discrepancias entre fuentes internacionales y ficha PDF INHRR Venezuela)
- getExpansionProgramStatus() / extractRegulatoryPdfForCountry(...)
  -> GET ${baseUrl}/expansion/status · POST ${baseUrl}/regulatory/extract

3. REGLAS DE SEGURIDAD CLÍNICA Y VALIDACIÓN DE LÍMITES:
- Valida siempre en cliente que weightKg > 0 && weightKg <= 250 antes de invocar /posology.
- Nunca apliques una dosis única calculada sin compararla contra structuredPosology.numericLimits.criticalAlertMaxSingleMg / hardMaxSingleMg y criticalAlertMaxDailyMg / hardMaxDailyMg.
- Si concordanceReport.status !== 'sin_discrepancias', muestra obligatoriamente concordanceReport.noticeBanner y concordanceReport.discrepancies[] al prescriptor antes de confirmar la orden médica.
- Renderiza warningTable[] ordenada por severidad (Crítica -> Alta -> Moderada -> Informativa) en la interfaz de prescripción.
- Implementa manejo explícito de códigos HTTP 400, 401, 404 y timeouts de red (8s) con máximo 2 reintentos en peticiones GET.`;

  const codeSnippets: Record<'typescript' | 'python' | 'curl', string> = {
    typescript: `// Cliente TypeScript listo para EMR / Visor Adaptativo HL7
const BASE_URL = '${baseUrl}';
const API_KEY = 'fc_demo_clinical_read_2026';

export async function calcularPrescripcionEstructurada(params: {
  nombre: string;
  pesoKg: number;
  edadAnos: number;
  diagnostico: string;
  pais?: string;
}) {
  const headers = { 'X-API-Key': API_KEY, Accept: 'application/json' };
  const pais = params.pais || 'VE';

  // 1. Buscar fármaco normalizado + límites numéricos + concordancia INHRR
  const searchRes = await fetch(
    \`\${BASE_URL}/medications?q=\${encodeURIComponent(params.nombre)}&country=\${pais}&lang=es\`,
    { headers }
  );
  if (!searchRes.ok) throw new Error(\`HTTP \${searchRes.status}\`);
  const { data } = await searchRes.json();
  if (!data.length) throw new Error('Medicamento no encontrado');
  const med = data[0];

  // 2. Calcular dosis por peso, edad y diagnóstico + verificar interacciones
  const posUrl = new URL(\`\${BASE_URL}/medications/\${med.rxcui}/posology\`);
  posUrl.searchParams.set('weightKg', String(params.pesoKg));
  posUrl.searchParams.set('ageYears', String(params.edadAnos));
  posUrl.searchParams.set('diagnosis', params.diagnostico);

  const [posologyRes, safetyRes] = await Promise.all([
    fetch(posUrl.toString(), { headers }),
    fetch(\`\${BASE_URL}/medications/\${med.rxcui}/interactions\`, { headers }),
  ]);

  const posology = await posologyRes.json();
  return {
    rxcui: med.rxcui,
    medicamento: med.normalizedName,
    concordancia: posology.concordanceReport, // Alertar si status !== 'sin_discrepancias'
    limitesNumericos: posology.structuredPosology?.numericLimits,
    concentraciones: posology.structuredPosology?.concentrations || [],
    dosisCalculadaPaciente: posology.calculatedDose,
    tablaAdvertencias: posology.warningTable || [],
    interacciones: await safetyRes.json(),
  };
}`,
    python: `# Cliente Python (requests) con cálculo por diagnóstico/edad y validación de límites
import requests

BASE_URL = "${baseUrl}"
HEADERS = {"X-API-Key": "fc_demo_clinical_read_2026", "Accept": "application/json"}

def obtener_prescripcion_estructurada(termino: str, peso_kg: float, edad_anos: float, diagnostico: str, pais: str = "VE"):
    r = requests.get(f"{BASE_URL}/medications", params={"q": termino, "country": pais, "lang": "es"}, headers=HEADERS, timeout=8)
    r.raise_for_status()
    items = r.json().get("data", [])
    if not items:
        raise ValueError(f"Sin resultados para {termino}")

    rxcui = items[0]["rxcui"]

    # Posología estructurada filtrada por diagnóstico, edad y peso
    pos = requests.get(
        f"{BASE_URL}/medications/{rxcui}/posology",
        params={"weightKg": peso_kg, "ageYears": edad_anos, "diagnosis": diagnostico},
        headers=HEADERS,
        timeout=8,
    ).json()

    safety = requests.get(f"{BASE_URL}/medications/{rxcui}/interactions", headers=HEADERS, timeout=8).json()
    return {
        "rxcui": rxcui,
        "concordanceReport": pos.get("concordanceReport"),
        "calculatedDose": pos.get("calculatedDose"),
        "numericLimits": (pos.get("structuredPosology") or {}).get("numericLimits"),
        "warningTable": pos.get("warningTable", []),
        "safety": safety,
    }`,
    curl: `# 1. Posología numérica calculada por peso, edad y diagnóstico
curl -s -H "X-API-Key: fc_demo_clinical_read_2026" \\
  "${baseUrl}/medications/723/posology?weightKg=18&ageYears=5&diagnosis=otitis"

# 2. Consultar bitácora de digitalización verificada sin discrepancias
curl -s -H "X-API-Key: fc_demo_clinical_read_2026" \\
  "${baseUrl}/digitization-logs?status=sin_discrepancias&limit=50"

# 3. Captura en vivo por país con extracción numérica, presentaciones y laboratorios locales
curl -s -X POST -H "Content-Type: application/json" \\
  -H "X-API-Key: fc_demo_clinical_read_2026" \\
  -d '{"query":"ciprofloxacin","country":"ES"}' \\
  "${baseUrl}/medications/capture"`,
  };

  const copyPrompt = async () => {
    await navigator.clipboard.writeText(masterPrompt);
    setCopiedPrompt(true);
    setTimeout(() => setCopiedPrompt(false), 2000);
  };

  const copySnippet = async () => {
    await navigator.clipboard.writeText(codeSnippets[langTab]);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  return (
    <div className="space-y-8">
      {/* Header & Download */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              Instructivo para IA: Conectar Software Clínico Externo
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              Entrega el Prompt Maestro siguiente a cualquier modelo de IA para que genere automáticamente el código cliente (HIS, EMR, receta electrónica o farmacia) conectado a esta plataforma.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <a
              href="/api/v1/export-source-zip"
              download="farmacore.zip"
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Descargar FarmaCore (.zip)
            </a>
            <a
              href="/api/v1/integration-guide"
              download="INTEGRATION_GUIDE_AI.md"
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Descargar Markdown (.md)
            </a>
          </div>
        </div>

        {/* Master AI Prompt */}
        <div className="mt-6">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Prompt Maestro para Generación Automática de Código
            </span>
            <button
              type="button"
              onClick={copyPrompt}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 transition-colors"
            >
              {copiedPrompt ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedPrompt ? 'Prompt copiado' : 'Copiar Prompt para IA'}
            </button>
          </div>
          <pre className="p-4 bg-slate-900 text-slate-100 rounded-md text-xs font-mono whitespace-pre-wrap leading-relaxed overflow-x-auto">
            {masterPrompt}
          </pre>
        </div>
      </div>

      {/* Reference Code Snippets */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-blue-600" />
            <h3 className="text-sm font-semibold text-slate-900">
              Ejemplos de Referencia Rápida (Plug & Play)
            </h3>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
              {(['typescript', 'python', 'curl'] as const).map((lang) => (
                <button
                  key={lang}
                  type="button"
                  onClick={() => setLangTab(lang)}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                    langTab === lang ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {lang === 'typescript' ? 'TypeScript' : lang === 'python' ? 'Python' : 'cURL'}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={copySnippet}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded hover:bg-slate-100"
            >
              {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedCode ? 'Copiado' : 'Copiar'}
            </button>
          </div>
        </div>

        <pre className="mt-4 p-4 bg-slate-900 text-slate-100 rounded-md text-xs font-mono overflow-x-auto leading-relaxed">
          {codeSnippets[langTab]}
        </pre>
      </div>
    </div>
  );
}
