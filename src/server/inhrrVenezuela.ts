import type {
  AiProviderNotification,
  CountryAdaptation,
  DigitizationLogEntry,
  InhrrFichaRecord,
  InhrrSismedProduct,
  InhrrStructuredPdfExtraction,
  InhrrVenezuelaSnapshot,
  MedicationRecord,
} from '../types/pharmacology.ts';
import {
  deterministicParseInternationalPosology,
  downloadAndAnalyzeInhrrPdf,
  reconcileAndBuildConcordance,
} from './structuredPharmacologyAnalyzer.ts';

const INHRR_FICHAS_URL = 'https://inhrr.gob.ve/fichasfarma/formweb/buscar_fichas.php';
const INHRR_SISMED_API_URL = 'https://inhrr.gob.ve/sismed/api/productos-farma';
const INHRR_SISMED_WEB_URL = 'https://inhrr.gob.ve/sismed/productos-farma';
const INHRR_HEADERS = {
  'User-Agent': 'FarmaCore-Clinical-Service/1.1',
};

const EN_TO_ES_DRUG_OVERRIDES: Record<string, string[]> = {
  acetaminophen: ['ACETAMINOFEN', 'PARACETAMOL'],
  paracetamol: ['PARACETAMOL', 'ACETAMINOFEN'],
  albuterol: ['SALBUTAMOL', 'ALBUTEROL'],
  epinephrine: ['EPINEFRINA', 'ADRENALINA'],
  norepinephrine: ['NOREPINEFRINA', 'NORADRENALINA'],
  amoxicillin: ['AMOXICILINA'],
  ampicillin: ['AMPICILINA'],
  azithromycin: ['AZITROMICINA'],
  ceftriaxone: ['CEFTRIAXONA'],
  cefadroxil: ['CEFADROXILO'],
  cephalexin: ['CEFALEXINA'],
  cefuroxime: ['CEFUROXIMA'],
  cefixime: ['CEFIXIMA'],
  cefotaxime: ['CEFOTAXIMA'],
  ceftazidime: ['CEFTAZIDIMA'],
  ciprofloxacin: ['CIPROFLOXACINO', 'CIPROFLOXACINA'],
  levofloxacin: ['LEVOFLOXACINO', 'LEVOFLOXACINA'],
  moxifloxacin: ['MOXIFLOXACINO', 'MOXIFLOXACINA'],
  norfloxacin: ['NORFLOXACINO', 'NORFLOXACINA'],
  metronidazole: ['METRONIDAZOL'],
  metformin: ['METFORMINA'],
  omeprazole: ['OMEPRAZOL'],
  esomeprazole: ['ESOMEPRAZOL'],
  pantoprazole: ['PANTOPRAZOL'],
  lansoprazole: ['LANSOPRAZOL'],
  ranitidine: ['RANITIDINA'],
  famotidine: ['FAMOTIDINA'],
  ibuprofen: ['IBUPROFENO'],
  naproxen: ['NAPROXENO'],
  diclofenac: ['DICLOFENACO'],
  ketoprofen: ['KETOPROFENO'],
  loratadine: ['LORATADINA'],
  desloratadine: ['DESLORATADINA'],
  cetirizine: ['CETIRIZINA'],
  fexofenadine: ['FEXOFENADINA'],
  diphenhydramine: ['DIFENHIDRAMINA'],
  chlorpheniramine: ['CLORFENIRAMINA'],
  prednisone: ['PREDNISONA'],
  prednisolone: ['PREDNISOLONA'],
  methylprednisolone: ['METILPREDNISOLONA'],
  dexamethasone: ['DEXAMETASONA'],
  hydrocortisone: ['HIDROCORTISONA'],
  budesonide: ['BUDESONIDA'],
  beclomethasone: ['BECLOMETASONA'],
  furosemide: ['FUROSEMIDA'],
  spironolactone: ['ESPIRONOLACTONA'],
  hydrochlorothiazide: ['HIDROCLOROTIAZIDA'],
  atorvastatin: ['ATORVASTATINA'],
  simvastatin: ['SIMVASTATINA'],
  rosuvastatin: ['ROSUVASTATINA'],
  enalapril: ['ENALAPRIL'],
  captopril: ['CAPTOPRIL'],
  lisinopril: ['LISINOPRIL'],
  losartan: ['LOSARTAN'],
  valsartan: ['VALSARTAN'],
  irbesartan: ['IRBESARTAN'],
  candesartan: ['CANDESARTAN'],
  sertraline: ['SERTRALINA'],
  fluoxetine: ['FLUOXETINA'],
  amitriptyline: ['AMITRIPTILINA'],
  diazepam: ['DIAZEPAM'],
  clonazepam: ['CLONAZEPAM'],
  lorazepam: ['LORAZEPAM'],
  haloperidol: ['HALOPERIDOL'],
  chlorpromazine: ['CLORPROMAZINA'],
  phenytoin: ['FENITOINA'],
  carbamazepine: ['CARBAMAZEPINA'],
  'valproic acid': ['ACIDO VALPROICO'],
  valproate: ['ACIDO VALPROICO', 'VALPROATO'],
  amlodipine: ['AMLODIPINA', 'AMLODIPINO'],
  nifedipine: ['NIFEDIPINA'],
  atenolol: ['ATENOLOL'],
  propranolol: ['PROPRANOLOL'],
  carvedilol: ['CARVEDILOL'],
  bisoprolol: ['BISOPROLOL'],
  digoxin: ['DIGOXINA'],
  amiodarone: ['AMIODARONA'],
  warfarin: ['WARFARINA'],
  heparin: ['HEPARINA'],
  enoxaparin: ['ENOXAPARINA'],
  levothyroxine: ['LEVOTIROXINA'],
  aspirin: ['ACIDO ACETILSALICILICO', 'ASPIRINA'],
  'acetylsalicylic acid': ['ACIDO ACETILSALICILICO'],
  'salicylic acid': ['ACIDO SALICILICO'],
  'folic acid': ['ACIDO FOLICO'],
  'ascorbic acid': ['ACIDO ASCORBICO'],
  'clavulanic acid': ['ACIDO CLAVULANICO'],
  'tranexamic acid': ['ACIDO TRANEXAMICO'],
  'ursodeoxycholic acid': ['ACIDO URSODESOXICOLICO'],
  insulin: ['INSULINA'],
  glibenclamide: ['GLIBENCLAMIDA'],
  glyburide: ['GLIBENCLAMIDA'],
  glimepiride: ['GLIMEPIRIDA'],
  sitagliptin: ['SITAGLIPTINA'],
  ondansetron: ['ONDANSETRON'],
  metoclopramide: ['METOCLOPRAMIDA'],
  domperidone: ['DOMPERIDONA'],
  loperamide: ['LOPERAMIDA'],
  acyclovir: ['ACICLOVIR'],
  fluconazole: ['FLUCONAZOL'],
  ketoconazole: ['KETOCONAZOL'],
  clotrimazole: ['CLOTRIMAZOL'],
  albendazole: ['ALBENDAZOL'],
  mebendazole: ['MEBENDAZOL'],
  ivermectin: ['IVERMECTINA'],
  chloroquine: ['CLOROQUINA'],
  gentamicin: ['GENTAMICINA'],
  amikacin: ['AMIKACINA'],
  vancomycin: ['VANCOMICINA'],
  clindamycin: ['CLINDAMICINA'],
  erythromycin: ['ERITROMICINA'],
  clarithromycin: ['CLARITROMICINA'],
  doxycycline: ['DOXICICLINA'],
  tetracycline: ['TETRACICLINA'],
  trimethoprim: ['TRIMETOPRIMA'],
  sulfamethoxazole: ['SULFAMETOXAZOL'],
  nitrofurantoin: ['NITROFURANTOINA'],
  rifampin: ['RIFAMPICINA'],
  rifampicin: ['RIFAMPICINA'],
  isoniazid: ['ISONIAZIDA'],
  ethambutol: ['ETAMBUTOL'],
  pyrazinamide: ['PIRAZINAMIDA'],
  morphine: ['MORFINA'],
  tramadol: ['TRAMADOL'],
  montelukast: ['MONTELUKAST'],
  theophylline: ['TEOFILINA'],
  oxytocin: ['OXITOCINA'],
  'ferrous sulfate': ['SULFATO FERROSO'],
  'calcium carbonate': ['CARBONATO DE CALCIO'],
  'potassium chloride': ['CLORURO DE POTASIO'],
};

function sanitizeTrustedInhrrUrl(rawUrl: string, baseUrl?: string): string | null {
  try {
    const parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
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

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '));
}

function stripDosageAndSalts(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Remove WHO/UI parenthetical aliases like "(Acetaminofén)" or "(Albuterol)"
    .replace(/\([^)]*\)/g, ' ')
    // Remove numeric strengths & units like "500 MG", "50 mg/ml", "10 %", "1000 UI"
    .replace(
      /\b\d+(?:[.,]\d+)?\s*(?:mg|g|mcg|ug|ml|l|ui|iu|meq|%|hr|h)(?:\s*\/\s*\d*(?:[.,]\d+)?\s*(?:mg|g|ml|l|h))?\b/gi,
      ' '
    )
    // Remove pharmaceutical dosage forms, routes, and release modifiers (EN & ES)
    .replace(
      /\b(oral|tablet|tablets|capsule|capsules|caplet|caplets|solution|suspension|injection|injectable|cream|ointment|gel|drops|syrup|elixir|lotion|suppository|extended|sustained|delayed|controlled|release|chewable|effervescent|dispersible|topical|ophthalmic|otic|nasal|rectal|vaginal|inhaler|inhalation|spray|powder|packet|pack|film|coated|extra|strength|tableta|tabletas|capsula|capsulas|comprimido|comprimidos|solucion|jarabe|inyectable|ampolla|crema|unguento|gotas|recubierta|recubierto|liberacion|prolongada|usp|bp)\b/gi,
      ' '
    )
    // Remove common pharmaceutical salts (EN & ES)
    .replace(
      /\b(sodium|potassium|hydrochloride|trihydrate|dihydrate|monohydrate|anhydrous|maleate|besylate|tartrate|fumarate|calcium|magnesium|sulfate|succinate|acetate|citrate|phosphate|bromide|chloride|mesylate|palmitate|sodico|sodica|potasico|potasica|clorhidrato|trihidrato|calcica|calcico|maleato|besilato|tartrato|fumarato|sulfato)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function heuristicEnglishToSpanishInn(lowerTerm: string): string[] {
  const out = new Set<string>();

  // Handle "<stem> acid" -> "ACIDO <stem>ICO"
  const acidMatch = lowerTerm.match(/^([a-z]+)\s+acid$/i);
  if (acidMatch?.[1]) {
    let stem = acidMatch[1].toLowerCase();
    stem = stem.replace(/ph/g, 'f').replace(/th/g, 't').replace(/y/g, 'i');
    if (stem.endsWith('ic')) {
      out.add(`ACIDO ${stem.toUpperCase()}O`);
    } else {
      out.add(`ACIDO ${stem.toUpperCase()}`);
    }
  }

  // Phonetic English -> Spanish normalization for INN stems
  const phonetic = lowerTerm
    .replace(/ph/g, 'f')
    .replace(/th/g, 't')
    .replace(/^ch/g, 'cl')
    .replace(/([bcdfghjklmnpqrstvwxz])y([bcdfghjklmnpqrstvwxz])/g, '$1i$2');

  const transforms: Array<[RegExp, string[]]> = [
    [/cillin$/i, ['CILINA']],
    [/mycin$/i, ['MICINA']],
    [/floxacin$/i, ['FLOXACINO', 'FLOXACINA']],
    [/prazole$/i, ['PRAZOL']],
    [/tidine$/i, ['TIDINA']],
    [/statin$/i, ['STATINA']],
    [/formin$/i, ['FORMINA']],
    [/profen$/i, ['PROFENO']],
    [/dipine$/i, ['DIPINA', 'DIPINO']],
    [/azole$/i, ['AZOL']],
    [/sone$/i, ['SONA']],
    [/lone$/i, ['LONA']],
    [/toin$/i, ['TOINA']],
    [/mide$/i, ['MIDA']],
    [/dine$/i, ['DINA']],
    [/line$/i, ['LINA']],
    [/mine$/i, ['MINA']],
    [/pine$/i, ['PINA']],
    [/caine$/i, ['CAINA']],
    [/phylline$/i, ['FILINA']],
    [/thiazide$/i, ['TIAZIDA']],
    [/semide$/i, ['SEMIDA']],
    [/cycline$/i, ['CICLINA']],
    [/oxacin$/i, ['OXACINO']],
    [/ate$/i, ['ATO']],
  ];

  for (const base of [lowerTerm, phonetic]) {
    for (const [pattern, suffixes] of transforms) {
      if (pattern.test(base)) {
        for (const sfx of suffixes) {
          out.add(base.replace(pattern, sfx).toUpperCase());
        }
      }
    }
    if (base !== lowerTerm) {
      out.add(base.toUpperCase());
    }
  }

  return Array.from(out).filter((c) => c.length >= 3);
}

export function toSpanishInnCandidate(raw: string): string[] {
  const cleaned = stripDosageAndSalts(raw);
  if (!cleaned || cleaned.length < 3) return [];

  const lower = cleaned.toLowerCase();
  const spanishCandidates = new Set<string>();

  if (EN_TO_ES_DRUG_OVERRIDES[lower]) {
    for (const ov of EN_TO_ES_DRUG_OVERRIDES[lower]) {
      spanishCandidates.add(ov);
    }
  }

  // Handle combo drugs like "Amoxicillin / Clavulanate" or "Amoxicilina + Ácido clavulánico"
  if (cleaned.includes('/') || cleaned.includes('+')) {
    const firstPart = cleaned.split(/[+/]/)[0]?.trim();
    if (firstPart && firstPart.length >= 3) {
      for (const c of toSpanishInnCandidate(firstPart)) {
        spanishCandidates.add(c);
      }
    }
  }

  // Heuristic English -> Spanish INN conversions before raw string
  for (const h of heuristicEnglishToSpanishInn(lower)) {
    spanishCandidates.add(h);
  }

  // Keep raw cleaned uppercase last (only when it isn't obviously raw English acid/salt)
  spanishCandidates.add(cleaned.toUpperCase());

  return Array.from(spanishCandidates).filter((c) => c.length >= 3);
}

/**
 * Computes the cleanest single-ingredient Spanish DCI string to prefill/query INHRR.
 */
export function resolveCleanSpanishActiveIngredient(record: MedicationRecord): string {
  const candidates = buildSearchCandidates({
    spanishName: record.translations?.es.normalizedName,
    query: record.normalizedName,
    activeIngredient: record.activeIngredient,
    synonyms: record.synonyms,
  });
  return candidates[0] || stripDosageAndSalts(record.normalizedName).toUpperCase();
}

function buildSearchCandidates(params: {
  explicitQuery?: string;
  query?: string;
  spanishName?: string;
  activeIngredient?: string;
  synonyms?: string[];
}): string[] {
  const ordered = new Set<string>();

  // If the user explicitly entered a search term (e.g. from the search box), use ONLY that clean Spanish active ingredient first
  if (params.explicitQuery && params.explicitQuery.trim().length >= 2) {
    const cleanExplicit = params.explicitQuery
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();

    if (cleanExplicit.length >= 2) {
      ordered.add(cleanExplicit);
    }
    for (const c of toSpanishInnCandidate(params.explicitQuery)) {
      ordered.add(c);
    }
    return Array.from(ordered).slice(0, 6);
  }

  // Otherwise build clean Spanish active ingredient candidates from stored fields (Spanish first!)
  const inputs = [
    params.spanishName || '',
    params.activeIngredient || '',
    params.query || '',
    ...(params.synonyms || []).slice(0, 3),
  ];

  for (const item of inputs) {
    for (const c of toSpanishInnCandidate(item)) {
      ordered.add(c);
    }
  }

  return Array.from(ordered).slice(0, 8);
}

function extractDciFromFichaName(fichaName: string): string {
  return fichaName
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:mg|g|mcg|ml|mL|UI|%)(?:\s*\/\s*\d*\s*(?:ml|mL|g))?/gi, ' ')
    .replace(/[-/].*$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function queryFichasFarma(
  searchBy: 'dci_cod_atc' | 'dci_nombre',
  condition: 'igual_que' | 'contiene',
  term: string
): Promise<InhrrFichaRecord[]> {
  try {
    const body = new URLSearchParams({
      txtBusqueda: searchBy,
      txtCondicion: condition,
      txtTermino: term.trim(),
      Submit: 'Buscar',
    });

    const res = await fetch(INHRR_FICHAS_URL, {
      method: 'POST',
      headers: {
        ...INHRR_HEADERS,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) return [];
    const html = await res.text();
    const tbodyMatch = html.match(/<tbody>([\s\S]*?)<\/tbody>/i);
    if (!tbodyMatch) return [];

    const records: InhrrFichaRecord[] = [];
    const rowMatches = tbodyMatch[1].matchAll(/<tr>([\s\S]*?)<\/tr>/gi);

    for (const rowMatch of rowMatches) {
      const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
      if (cells.length < 5) continue;

      const activeIngredient = stripTags(cells[0]);
      const atcCode = stripTags(cells[1]);
      const routes = stripTags(cells[2]);
      const updatedText = stripTags(cells[3]);
      const hrefMatch = cells[4].match(/href=["']([^"']+)["']/i);
      const pdfUrl = hrefMatch ? sanitizeTrustedInhrrUrl(hrefMatch[1], INHRR_FICHAS_URL) : null;

      if (!activeIngredient || !pdfUrl) continue;
      records.push({
        activeIngredient,
        atcCode,
        routes,
        updatedText,
        pdfUrl,
      });

      if (records.length >= 15) break;
    }

    return records;
  } catch {
    return [];
  }
}

interface SismedApiResponse {
  success?: boolean;
  countTotal?: number;
  combinedData?: Array<{
    id?: number;
    ef?: string;
    nombre?: string;
    principioActivo?: string;
    representante?: string;
    fabricante?: string | null;
    fechaAprobado?: string | null;
    fechaVigencia?: string | null;
    fechaCancelado?: string | null;
    oficios?: Array<{
      TipoOficioProducto?: { tipoOficio?: string };
    }>;
  }>;
}

async function querySismedByTerm(
  field: 'principioActivo' | 'general' | 'nombreProd',
  term: string,
  take: number
): Promise<{ total: number; products: InhrrSismedProduct[] }> {
  try {
    const reqQuery: Record<string, string | number> = {
      general: '',
      representante: '',
      equalPA: '',
      fabricante: '',
      nombreProd: '',
      principioActivo: '',
      numeroRegistro: '',
      desdeFechaAprobado: '',
      hastaFechaAprobado: '',
      farmaceuticoPatrocinante: '',
      take: Math.min(Math.max(take, 1), 50),
    };
    reqQuery[field] = term.trim();

    const res = await fetch(INHRR_SISMED_API_URL, {
      method: 'POST',
      headers: {
        ...INHRR_HEADERS,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reqQuery }),
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) return { total: 0, products: [] };
    const data = (await res.json()) as SismedApiResponse;
    const rows = Array.isArray(data.combinedData) ? data.combinedData : [];
    const now = Date.now();

    const products: InhrrSismedProduct[] = rows.map((row) => {
      const canceledDate = row.fechaCancelado ? String(row.fechaCancelado).trim() : null;
      const validUntil = row.fechaVigencia ? String(row.fechaVigencia).trim() : null;
      const approvedDate = row.fechaAprobado ? String(row.fechaAprobado).trim() : null;

      let status: InhrrSismedProduct['status'] = 'Sin fecha';
      if (canceledDate) {
        status = 'Cancelado';
      } else if (validUntil) {
        const ts = Date.parse(validUntil);
        if (!Number.isNaN(ts)) {
          status = ts > now ? 'Vigente' : 'Vencido';
        }
      }

      const oficios = Array.isArray(row.oficios) ? row.oficios : [];
      const hasCertRegistro = oficios.some(
        (o) => o.TipoOficioProducto?.tipoOficio === 'Certificado de Nuevo Registro'
      );
      const hasCertCondiciones = oficios.some(
        (o) => o.TipoOficioProducto?.tipoOficio === 'Certificado de Condiciones de Comercializacion'
      );

      const certificateUrl =
        hasCertRegistro && row.id
          ? sanitizeTrustedInhrrUrl(
              `https://siverc.inhrr.gob.ve/version2/api/external/certificadoRegistro/${row.id}`
            )
          : null;

      const commercialConditionsUrl =
        hasCertCondiciones && row.id
          ? sanitizeTrustedInhrrUrl(
              `https://siverc.inhrr.gob.ve/version2/api/external/certificadoCondiciones/${row.id}`
            )
          : null;

      return {
        ef: String(row.ef || 'S/N').trim(),
        productName: String(row.nombre || '').replace(/\s+/g, ' ').trim(),
        activeIngredient: String(row.principioActivo || '').replace(/\s+/g, ' ').trim(),
        representative: String(row.representante || 'No especificado').replace(/\s+/g, ' ').trim(),
        manufacturer: row.fabricante ? String(row.fabricante).replace(/\s+/g, ' ').trim() : null,
        approvedDate,
        validUntil,
        canceledDate,
        status,
        certificateUrl,
        commercialConditionsUrl,
      };
    });

    // Prioritize "Vigente" entries first
    products.sort((a, b) => {
      const rank = (s: InhrrSismedProduct['status']) =>
        s === 'Vigente' ? 0 : s === 'Sin fecha' ? 1 : s === 'Vencido' ? 2 : 3;
      return rank(a.status) - rank(b.status);
    });

    return {
      total: Number(data.countTotal ?? products.length),
      products,
    };
  } catch {
    return { total: 0, products: [] };
  }
}

export async function searchInhrrVenezuela(params: {
  explicitQuery?: string;
  query?: string;
  spanishName?: string;
  activeIngredient?: string;
  synonyms?: string[];
  atcCode?: string;
  take?: number;
}): Promise<InhrrVenezuelaSnapshot> {
  const startMs = Date.now();
  const BUDGET_MS = 12_000;
  const hasBudget = () => Date.now() - startMs < BUDGET_MS;

  const candidates = buildSearchCandidates(params);
  const atcClean = (params.atcCode || '').trim().toUpperCase();
  const hasValidAtc = /^[A-Z]\d{2}[A-Z]{2}\d{2}$/.test(atcClean);
  const hasExplicitQuery = Boolean(params.explicitQuery && params.explicitQuery.trim().length >= 2);

  let fichas: InhrrFichaRecord[] = [];
  // Query top Spanish candidate & ATC code in parallel to avoid sequential 10s+ stalls
  const topCandidate = candidates[0];
  if (hasExplicitQuery && topCandidate) {
    const [byName, byAtc] = await Promise.all([
      queryFichasFarma('dci_nombre', 'contiene', topCandidate),
      hasValidAtc ? queryFichasFarma('dci_cod_atc', 'igual_que', atcClean) : Promise.resolve([]),
    ]);
    fichas = byName.length > 0 ? byName : byAtc;
  } else {
    const [byAtc, byName] = await Promise.all([
      hasValidAtc ? queryFichasFarma('dci_cod_atc', 'igual_que', atcClean) : Promise.resolve([]),
      topCandidate ? queryFichasFarma('dci_nombre', 'contiene', topCandidate) : Promise.resolve([]),
    ]);
    fichas = byAtc.length > 0 ? byAtc : byName;
  }

  if (fichas.length === 0 && candidates[1] && hasBudget()) {
    fichas = await queryFichasFarma('dci_nombre', 'contiene', candidates[1]);
  }

  // Prioritize clean user/Spanish candidates first; only add Fichas DCI if SISMED needs fallback
  const sismedCandidates: string[] = [];
  for (const c of candidates) {
    if (!sismedCandidates.includes(c)) {
      sismedCandidates.push(c);
    }
  }
  for (const f of fichas.slice(0, 2)) {
    const dci = extractDciFromFichaName(f.activeIngredient);
    if (dci && dci.length >= 3 && !sismedCandidates.includes(dci)) {
      sismedCandidates.push(dci);
    }
  }

  let sismedTotalCount = 0;
  let sismedProducts: InhrrSismedProduct[] = [];
  let matchedTerm = sismedCandidates[0] || params.explicitQuery || params.spanishName || '';

  const take = Math.min(Math.max(params.take ?? 20, 1), 40);
  if (sismedCandidates[0] && hasBudget()) {
    const firstRes = await querySismedByTerm('principioActivo', sismedCandidates[0], take);
    if (firstRes.products.length > 0) {
      sismedTotalCount = firstRes.total;
      sismedProducts = firstRes.products;
      matchedTerm = sismedCandidates[0];
    } else if (sismedCandidates.length > 1 && hasBudget()) {
      const nextTerms = sismedCandidates.slice(1, 3);
      const nextResults = await Promise.all(
        nextTerms.map(async (t) => ({ term: t, res: await querySismedByTerm('principioActivo', t, take) }))
      );
      const hit = nextResults.find((x) => x.res.products.length > 0);
      if (hit) {
        sismedTotalCount = hit.res.total;
        sismedProducts = hit.res.products;
        matchedTerm = hit.term;
      }
    }
  }

  // Fallback to general search only with clean Spanish candidate if time budget allows
  if (sismedProducts.length === 0 && matchedTerm && matchedTerm.trim().length >= 3 && Date.now() - startMs < 8_500) {
    const generalRes = await querySismedByTerm('general', matchedTerm.trim(), take);
    if (generalRes.products.length > 0) {
      sismedTotalCount = generalRes.total;
      sismedProducts = generalRes.products;
    }
  }

  const sismedActiveCount = sismedProducts.filter((p) => p.status === 'Vigente').length;

  return {
    queriedTerm: matchedTerm,
    atcCode: hasValidAtc ? atcClean : undefined,
    fichas,
    sismedTotalCount,
    sismedActiveCount,
    sismedProducts,
    syncedAt: new Date().toISOString(),
  };
}

export async function enrichMedicationWithInhrr(
  record: MedicationRecord,
  explicitTerm?: string,
  options?: { analyzePdf?: boolean; internationalAiError?: string | null; skipPdfAi?: boolean }
): Promise<{
  record: MedicationRecord;
  snapshot: InhrrVenezuelaSnapshot;
  digitizationLog?: DigitizationLogEntry;
  aiNotifications: AiProviderNotification[];
}> {
  const cleanExplicit = explicitTerm?.trim();
  const analyzePdf = options?.analyzePdf !== false && !options?.skipPdfAi;
  const snapshot = await searchInhrrVenezuela({
    explicitQuery: cleanExplicit && cleanExplicit.length >= 2 ? cleanExplicit : undefined,
    query: record.normalizedName,
    spanishName: record.translations?.es.normalizedName || record.normalizedName,
    activeIngredient: record.activeIngredient,
    synonyms: record.synonyms,
    atcCode: record.atcCode,
    take: 20,
  });

  const aiNotifications: AiProviderNotification[] = [];
  let inhrrExtraction: InhrrStructuredPdfExtraction | undefined;
  if (analyzePdf && snapshot.fichas.length > 0 && snapshot.fichas[0].pdfUrl) {
    const rawPdfResult = await downloadAndAnalyzeInhrrPdf({
      pdfUrl: snapshot.fichas[0].pdfUrl,
      medicationName: record.translations?.es.normalizedName || record.normalizedName,
      activeIngredient: snapshot.fichas[0].activeIngredient || record.activeIngredient,
      rxcui: record.rxcui,
    });
    const { aiNotifications: pdfNotifs, ...cleanExtraction } = rawPdfResult;
    if (pdfNotifs?.length) aiNotifications.push(...pdfNotifs);
    inhrrExtraction = cleanExtraction;
    snapshot.inhrrStructuredAnalysis = inhrrExtraction;
  } else if (options?.skipPdfAi && snapshot.fichas.length > 0) {
    inhrrExtraction = {
      pdfUrlAnalyzed: snapshot.fichas[0].pdfUrl,
      pdfAnalyzed: false,
      pdfAnalysisError:
        'Análisis IA del PDF INHRR diferido temporalmente porque los proveedores IA agotaron cuota/tiempo en esta solicitud.',
      regimens: [],
      concentrations: [],
      warnings: [],
      analyzedAt: new Date().toISOString(),
    };
    snapshot.inhrrStructuredAnalysis = inhrrExtraction;
  }

  const existingVe = record.countryAdaptations.find((c) => c.countryCode === 'VE');
  const otherCountries = record.countryAdaptations.filter((c) => c.countryCode !== 'VE');

  // Build concise commercial examples combining existing curated brands + live SISMED products
  const sismedBrands = snapshot.sismedProducts
    .filter((p) => p.status === 'Vigente' || snapshot.sismedActiveCount === 0)
    .slice(0, 6)
    .map((p) => `${p.productName} (${p.ef})`);

  const mergedBrands = Array.from(
    new Set([
      ...(sismedBrands.length > 0 ? sismedBrands : []),
      ...(existingVe?.localBrandExamples || []),
    ])
  ).slice(0, 8);

  const summaryParts: string[] = [];
  if (snapshot.fichas.length > 0) {
    const pdfStatusText = inhrrExtraction?.pdfAnalyzed
      ? ' · PDF descargado y analizado numéricamente con IA'
      : inhrrExtraction?.pdfAnalysisError
        ? ` · Aviso PDF: ${inhrrExtraction.pdfAnalysisError}`
        : '';
    summaryParts.push(
      `Fichas Farmacológicas INHRR: ${snapshot.fichas.length} ficha(s) oficial(es) en PDF (últ. act. ${snapshot.fichas[0].updatedText}${pdfStatusText}).`
    );
  }
  if (snapshot.sismedTotalCount > 0) {
    summaryParts.push(
      `SISMED INHRR: ${snapshot.sismedTotalCount} registro(s) sanitario(s) en Venezuela (${snapshot.sismedActiveCount} vigentes en los primeros ${snapshot.sismedProducts.length} resultados).`
    );
  }

  const baseNotes = (existingVe?.notes || 'Adecuación normativa Venezuela (MPPS / INHRR / LNME).')
    .replace(/\s*\[INHRR en vivo:[\s\S]*$/i, '')
    .trim();

  const updatedNotes =
    summaryParts.length > 0
      ? `${baseNotes} [INHRR en vivo: ${summaryParts.join(' ')}]`
      : baseNotes;

  const updatedVe: CountryAdaptation = {
    countryCode: 'VE',
    countryName: 'Venezuela',
    authority: existingVe?.authority || 'MPPS / INHRR / SACS',
    formularyStatus: existingVe?.formularyStatus || 'Aprobado Estándar',
    localBrandExamples: mergedBrands.length > 0 ? mergedBrands : [record.normalizedName],
    notes: updatedNotes,
    registryUrl: INHRR_SISMED_WEB_URL,
    inhrrSnapshot: snapshot,
  };

  const nowIso = new Date().toISOString();
  const baseUpdatedRecord: MedicationRecord = {
    ...record,
    countryAdaptations: [updatedVe, ...otherCountries],
    sources: {
      ...record.sources,
      inhrrUrl: INHRR_SISMED_WEB_URL,
      inhrrFichaPdfUrl: snapshot.fichas[0]?.pdfUrl || record.sources.inhrrFichaPdfUrl || null,
    },
    updatedAt: nowIso,
  };

  // Reconcile international structured posology with national INHRR PDF extraction
  let baseStructured = baseUpdatedRecord.structuredPosology;
  let baseWarnings = baseUpdatedRecord.warningTable || [];
  if (!baseStructured) {
    const parsedFallback = deterministicParseInternationalPosology({
      rxcui: baseUpdatedRecord.rxcui,
      normalizedName: baseUpdatedRecord.normalizedName,
      routes: baseUpdatedRecord.routes,
      indicationsRaw: baseUpdatedRecord.indications,
      dosageRaw: baseUpdatedRecord.posology.adult.summary,
      pediatricRaw: baseUpdatedRecord.posology.pediatric.summary,
      contraindicationsRaw: baseUpdatedRecord.contraindications.join('. '),
      warningsRaw: baseUpdatedRecord.warnings.join('. '),
      presentations: baseUpdatedRecord.presentations,
    });
    baseStructured = parsedFallback.structuredPosology;
    if (baseWarnings.length === 0) baseWarnings = parsedFallback.warningTable;
  } else {
    // Strip old INHRR PDF regimens/concentrations/warnings before merging fresh national extraction
    baseStructured = {
      ...baseStructured,
      regimens: baseStructured.regimens.filter((r) => r.sourceOrigin !== 'INHRR Venezuela PDF'),
      concentrations: baseStructured.concentrations.filter(
        (c) => c.sourceOrigin !== 'INHRR Venezuela PDF' && c.sourceOrigin !== 'INHRR SISMED'
      ),
    };
    baseWarnings = baseWarnings.filter(
      (w) => w.sourceOrigin !== 'Nacional (INHRR VE)' && w.sourceOrigin !== 'Reconciliación FarmaCore'
    );
  }

  const reconciled = reconcileAndBuildConcordance({
    record: baseUpdatedRecord,
    internationalPosology: baseStructured,
    internationalWarnings: baseWarnings,
    inhrrExtraction,
    internationalAiError: options?.internationalAiError,
  });

  const finalRecord: MedicationRecord = {
    ...baseUpdatedRecord,
    structuredPosology: reconciled.structuredPosology,
    warningTable: reconciled.warningTable,
    concordanceReport: reconciled.concordanceReport,
  };

  return {
    record: finalRecord,
    snapshot,
    digitizationLog: reconciled.digitizationLog,
    aiNotifications,
  };
}
