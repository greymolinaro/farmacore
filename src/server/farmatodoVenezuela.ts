import type {
  FarmatodoCityOption,
  FarmatodoCountryCode,
  FarmatodoProductItem,
  FarmatodoSearchResponse,
} from '../types/pharmacology.ts';

interface CountryStorefrontConfig {
  countryCode: FarmatodoCountryCode;
  countryName: string;
  storefrontOrigin: string;
  hostname: string;
  indexName: string;
  currencyCode: 'VES' | 'COP' | 'ARS';
  currencySymbol: 'Bs.' | 'COP $' | 'ARS $';
  useSearchProxy: boolean;
}

const COUNTRY_CONFIGS: Record<FarmatodoCountryCode, CountryStorefrontConfig> = {
  VE: {
    countryCode: 'VE',
    countryName: 'Venezuela',
    storefrontOrigin: 'https://www.farmatodo.com.ve',
    hostname: 'www.farmatodo.com.ve',
    indexName: 'products-venezuela',
    currencyCode: 'VES',
    currencySymbol: 'Bs.',
    useSearchProxy: false,
  },
  CO: {
    countryCode: 'CO',
    countryName: 'Colombia',
    storefrontOrigin: 'https://www.farmatodo.com.co',
    hostname: 'www.farmatodo.com.co',
    indexName: 'products-colombia',
    currencyCode: 'COP',
    currencySymbol: 'COP $',
    useSearchProxy: false,
  },
  AR: {
    countryCode: 'AR',
    countryName: 'Argentina',
    storefrontOrigin: 'https://www.farmatodo.com.ar',
    hostname: 'www.farmatodo.com.ar',
    indexName: 'products-argentina',
    currencyCode: 'ARS',
    currencySymbol: 'ARS $',
    useSearchProxy: true,
  },
};

interface StorefrontSearchCredentials {
  appId: string;
  apiKey: string;
  expiresAt: number;
}

interface CachedCityList {
  cities: FarmatodoCityOption[];
  expiresAt: number;
}

const credsCache = new Map<FarmatodoCountryCode, StorefrontSearchCredentials>();
const citiesCache = new Map<FarmatodoCountryCode, CachedCityList>();

const EN_TO_ES_FARMATODO_MAP: Record<string, string> = {
  acetaminophen: 'acetaminofen',
  paracetamol: 'paracetamol',
  albuterol: 'salbutamol',
  amoxicillin: 'amoxicilina',
  ampicillin: 'ampicilina',
  azithromycin: 'azitromicina',
  ceftriaxone: 'ceftriaxona',
  ciprofloxacin: 'ciprofloxacina',
  metronidazole: 'metronidazol',
  metformin: 'metformina',
  omeprazole: 'omeprazol',
  ibuprofen: 'ibuprofeno',
  loratadine: 'loratadina',
  prednisone: 'prednisona',
  furosemide: 'furosemida',
  atorvastatin: 'atorvastatina',
  enalapril: 'enalapril',
  losartan: 'losartan',
  sertraline: 'sertralina',
  amlodipine: 'amlodipina',
  levothyroxine: 'levotiroxina',
  aspirin: 'aspirina',
};

export function parseFarmatodoCountry(raw?: unknown): FarmatodoCountryCode {
  const normalized = String(raw || 'VE').trim().toUpperCase();
  if (normalized === 'CO' || normalized === 'AR') {
    return normalized;
  }
  return 'VE';
}

export function normalizeSearchCandidate(
  raw: string,
  countryCode: FarmatodoCountryCode = 'VE'
): string {
  const clean = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(
      /\b(sodium|potassium|hydrochloride|trihydrate|maleate|besylate|sodico|potasico|clorhidrato|trihidrato)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return '';
  const firstSegment = clean.split('/')[0]?.trim() || clean;
  const lower = firstSegment.toLowerCase();

  // Argentina nomenclature uses "paracetamol" rather than "acetaminofen"
  if (countryCode === 'AR' && (lower === 'acetaminophen' || lower === 'acetaminofen')) {
    return 'paracetamol';
  }

  if (EN_TO_ES_FARMATODO_MAP[lower]) {
    return EN_TO_ES_FARMATODO_MAP[lower];
  }

  const transforms: Array<[RegExp, string]> = [
    [/cillin$/i, 'cilina'],
    [/mycin$/i, 'micina'],
    [/floxacin$/i, 'floxacina'],
    [/prazole$/i, 'prazol'],
    [/tidine$/i, 'tidina'],
    [/statin$/i, 'statina'],
    [/formin$/i, 'formina'],
    [/profen$/i, 'profeno'],
    [/dipine$/i, 'dipina'],
    [/azole$/i, 'azol'],
    [/sone$/i, 'sona'],
    [/mide$/i, 'mida'],
    [/dine$/i, 'dina'],
    [/line$/i, 'lina'],
  ];

  for (const [pattern, replacement] of transforms) {
    if (pattern.test(lower)) {
      return lower.replace(pattern, replacement);
    }
  }

  return firstSegment;
}

async function resolveFarmatodoSearchConfig(
  countryCode: FarmatodoCountryCode
): Promise<{ appId: string; apiKey: string }> {
  const cached = credsCache.get(countryCode);
  if (cached && Date.now() < cached.expiresAt) {
    return { appId: cached.appId, apiKey: cached.apiKey };
  }

  const cfg = COUNTRY_CONFIGS[countryCode];

  if (countryCode === 'VE' || countryCode === 'CO') {
    const res = await fetch(`${cfg.storefrontOrigin}/`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; FarmaCore/1.1)',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      throw new Error(`El portal de Farmatodo ${cfg.countryName} respondió HTTP ${res.status}.`);
    }

    const html = await res.text();
    const appIdMatch = html.match(/x-algolia-application-id=([A-Z0-9]+)/i);
    const apiKeyMatch = html.match(/x-algolia-api-key=([a-f0-9]+)/i);

    if (!appIdMatch?.[1] || !apiKeyMatch?.[1]) {
      throw new Error(
        `No se pudo obtener la configuración pública de búsqueda de Farmatodo ${cfg.countryName}.`
      );
    }

    const nextCreds: StorefrontSearchCredentials = {
      appId: appIdMatch[1],
      apiKey: apiKeyMatch[1],
      expiresAt: Date.now() + 60 * 60 * 1000,
    };
    credsCache.set(countryCode, nextCreds);
    return { appId: nextCreds.appId, apiKey: nextCreds.apiKey };
  }

  // Argentina storefront renders via Next.js chunks; dynamically discover search credentials from public chunks
  const buscarRes = await fetch(`${cfg.storefrontOrigin}/buscar?product=paracetamol`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; FarmaCore/1.1)',
      Accept: 'text/html',
    },
    signal: AbortSignal.timeout(10_000),
  });

  if (!buscarRes.ok) {
    throw new Error(`El portal de Farmatodo ${cfg.countryName} respondió HTTP ${buscarRes.status}.`);
  }

  const html = await buscarRes.text();
  const rawChunks = [
    ...html.matchAll(/src="([^"]*_next\/static\/chunks\/[^"]+\.js)"/g),
  ].map((m) => m[1]);
  const uniqueChunks = [...new Set(rawChunks)];

  // Prioritize numeric shared chunks (e.g. /producto/_next/static/chunks/1102-*.js)
  uniqueChunks.sort((a, b) => {
    const aNum = /chunks\/\d+-[a-f0-9]+\.js$/i.test(a) ? 0 : 1;
    const bNum = /chunks\/\d+-[a-f0-9]+\.js$/i.test(b) ? 0 : 1;
    return aNum - bNum;
  });

  for (const chunkPath of uniqueChunks.slice(0, 12)) {
    const chunkUrl = chunkPath.startsWith('https://')
      ? chunkPath
      : `${cfg.storefrontOrigin}${chunkPath.startsWith('/') ? '' : '/'}${chunkPath}`;
    try {
      const parsedChunkUrl = new URL(chunkUrl);
      if (parsedChunkUrl.hostname !== cfg.hostname) continue;
    } catch {
      continue;
    }

    const chunkRes = await fetch(chunkUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FarmaCore/1.1)' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!chunkRes.ok) continue;

    const js = await chunkRes.text();
    if (!js.includes('products-argentina') && !js.includes('api-search.farmatodo.com')) {
      continue;
    }

    const appIdMatch = js.match(/x-algolia-application-id["']?\s*[:=]\s*["']([A-Z0-9]+)["']/i);
    const apiKeyMatch = js.match(/x-algolia-api-key["']?\s*[:=]\s*["']([a-f0-9]+)["']/i);

    if (appIdMatch?.[1] && apiKeyMatch?.[1]) {
      const nextCreds: StorefrontSearchCredentials = {
        appId: appIdMatch[1],
        apiKey: apiKeyMatch[1],
        expiresAt: Date.now() + 60 * 60 * 1000,
      };
      credsCache.set(countryCode, nextCreds);
      return { appId: nextCreds.appId, apiKey: nextCreds.apiKey };
    }
  }

  throw new Error(
    `No se pudo resolver la configuración pública de búsqueda de Farmatodo ${cfg.countryName}.`
  );
}

async function parseExternalJson<T>(res: Response, contextLabel: string): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();
  if (!res.ok) {
    throw new Error(`${contextLabel} respondió HTTP ${res.status}.`);
  }
  if (!trimmed || trimmed.startsWith('<') || /^<!doctype\s+html/i.test(trimmed)) {
    throw new Error(
      `${contextLabel} devolvió HTML en lugar de JSON (HTTP ${res.status}, posible bloqueo temporal o mantenimiento).`
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(`${contextLabel} devolvió una respuesta no JSON (HTTP ${res.status}).`);
  }
}

export async function getFarmatodoCities(
  countryCode: FarmatodoCountryCode
): Promise<FarmatodoCityOption[]> {
  const cached = citiesCache.get(countryCode);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.cities;
  }

  const endpoint = `https://api-transactional.farmatodo.com/catalog/r/${countryCode}/v1/cities/active/geo-zone/`;
  const res = await fetch(endpoint, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; FarmaCore/1.1)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10_000),
  });

  const json = await parseExternalJson<{
    data?: Array<{
      cityId?: string;
      name?: string;
      active?: boolean;
      defaultStoreId?: number;
      deliveryType?: string;
    }>;
  }>(res, `Ciudades de Farmatodo ${COUNTRY_CONFIGS[countryCode].countryName}`);

  const seen = new Set<string>();
  const cities: FarmatodoCityOption[] = [];

  for (const rawCity of Array.isArray(json.data) ? json.data : []) {
    if (rawCity.active === false) continue;
    const cityId = String(rawCity.cityId || '').trim().toUpperCase();
    const name = String(rawCity.name || '').trim();
    if (!cityId || !name || seen.has(cityId)) continue;
    seen.add(cityId);
    cities.push({
      cityId,
      name,
      defaultStoreId:
        typeof rawCity.defaultStoreId === 'number' ? rawCity.defaultStoreId : undefined,
      deliveryType: rawCity.deliveryType ? String(rawCity.deliveryType) : undefined,
    });
  }

  cities.sort((a, b) => a.name.localeCompare(b.name, 'es'));

  citiesCache.set(countryCode, {
    cities,
    expiresAt: Date.now() + 6 * 60 * 60 * 1000,
  });

  return cities;
}

function buildSafeProductUrl(
  cfg: CountryStorefrontConfig,
  slugOrId: string,
  fallbackSearchTerm?: string
): string {
  const cleaned = slugOrId.replace(/^\/+/, '').trim();
  const candidate = cleaned
    ? `${cfg.storefrontOrigin}/producto/${encodeURIComponent(cleaned).replace(/%2F/gi, '')}`
    : `${cfg.storefrontOrigin}/buscar?product=${encodeURIComponent(fallbackSearchTerm || '')}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' && parsed.hostname === cfg.hostname) {
      return parsed.toString();
    }
  } catch {
    // Fallback below
  }
  return `${cfg.storefrontOrigin}/`;
}

interface FarmatodoAlgoliaHit {
  id?: string | number;
  objectID?: string;
  mediaDescription?: string;
  description?: string;
  marca?: string;
  activePrinciple?: string;
  categorie?: string;
  subCategory?: string;
  fullPrice?: number;
  offerPrice?: number;
  fullPriceByCity?: Array<{ cityCode?: string; fullPrice?: number }>;
  offerPriceByCity?: Array<{ cityCode?: string; offerPrice?: number }>;
  stores_with_stock?: unknown[];
  stores_with_low_stock?: unknown[];
  outofstore?: boolean;
  onlyOnline?: boolean;
  requirePrescription?: string | boolean;
  is_psycho?: number | boolean | null;
  url?: string | null;
  lastUpdate?: { timeStamp?: number };
}

export async function searchFarmatodoByCountry(params: {
  query: string;
  countryCode?: FarmatodoCountryCode;
  cityCode?: string;
  limit?: number;
}): Promise<FarmatodoSearchResponse> {
  const countryCode = parseFarmatodoCountry(params.countryCode);
  const cfg = COUNTRY_CONFIGS[countryCode];
  const rawQuery = params.query.trim();
  const normalizedQuery = normalizeSearchCandidate(rawQuery, countryCode) || rawQuery;
  const city = params.cityCode ? params.cityCode.trim().toUpperCase() : null;
  const hitsPerPage = Math.min(Math.max(params.limit ?? 15, 1), 30);

  const [{ appId, apiKey }, cityCatalog] = await Promise.all([
    resolveFarmatodoSearchConfig(countryCode),
    getFarmatodoCities(countryCode).catch(() => [] as FarmatodoCityOption[]),
  ]);

  const selectedCityMeta = city
    ? cityCatalog.find((c) => c.cityId.toUpperCase() === city) || null
    : null;

  const runSearch = async (term: string): Promise<{ hits?: FarmatodoAlgoliaHit[]; nbHits?: number }> => {
    if (cfg.useSearchProxy) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-algolia-application-id': appId,
        'x-algolia-api-key': apiKey,
      };
      if (city) {
        headers['x-custom-city'] = city;
      }

      const res = await fetch('https://api-search.farmatodo.com/1/indexes/*/queries', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requests: [
            {
              indexName: cfg.indexName,
              query: term,
              params: `hitsPerPage=${hitsPerPage}`,
            },
          ],
        }),
        signal: AbortSignal.timeout(10_000),
      });

      const proxyJson = await parseExternalJson<{
        results?: Array<{ hits?: FarmatodoAlgoliaHit[]; nbHits?: number }>;
      }>(res, `El buscador de Farmatodo ${cfg.countryName}`);
      return proxyJson.results?.[0] || { hits: [], nbHits: 0 };
    }

    const endpoint = `https://${appId.toLowerCase()}-dsn.algolia.net/1/indexes/${cfg.indexName}/query`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Algolia-Application-Id': appId,
        'X-Algolia-API-Key': apiKey,
      },
      body: JSON.stringify({
        query: term,
        hitsPerPage,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    return parseExternalJson<{ hits?: FarmatodoAlgoliaHit[]; nbHits?: number }>(
      res,
      `El buscador de Farmatodo ${cfg.countryName}`
    );
  };

  let queriedTerm = normalizedQuery;
  let data = await runSearch(normalizedQuery);
  if ((!data.hits || data.hits.length === 0) && rawQuery.toLowerCase() !== normalizedQuery.toLowerCase()) {
    queriedTerm = rawQuery;
    data = await runSearch(rawQuery);
  }
  if ((!data.hits || data.hits.length === 0) && normalizedQuery === 'acetaminofen') {
    queriedTerm = 'paracetamol';
    data = await runSearch('paracetamol');
  } else if ((!data.hits || data.hits.length === 0) && normalizedQuery === 'paracetamol') {
    queriedTerm = 'acetaminofen';
    data = await runSearch('acetaminofen');
  }

  const hits = Array.isArray(data.hits) ? data.hits : [];

  const items: FarmatodoProductItem[] = hits.map((h) => {
    const cityFull = city
      ? h.fullPriceByCity?.find((c) => c.cityCode?.toUpperCase() === city)?.fullPrice
      : undefined;
    const cityOffer = city
      ? h.offerPriceByCity?.find((c) => c.cityCode?.toUpperCase() === city)?.offerPrice
      : undefined;

    const fullPrice = Number(cityFull ?? h.fullPrice ?? 0);
    const offerRaw = Number(cityOffer ?? h.offerPrice ?? 0);
    const offerPrice = offerRaw > 0 && offerRaw < fullPrice ? offerRaw : null;

    const stockStoreIds = Array.isArray(h.stores_with_stock)
      ? h.stores_with_stock.map((s) => Number(s)).filter((n) => Number.isFinite(n))
      : [];
    const lowStockStoreIds = Array.isArray(h.stores_with_low_stock)
      ? h.stores_with_low_stock.map((s) => Number(s)).filter((n) => Number.isFinite(n))
      : [];

    const storesWithStockCount = stockStoreIds.length;
    const storesLowStockCount = lowStockStoreIds.length;
    const outOfStore = Boolean(h.outofstore);
    const onlyOnline = Boolean(h.onlyOnline);

    const cityDefaultStoreInStock =
      selectedCityMeta?.defaultStoreId !== undefined
        ? stockStoreIds.includes(selectedCityMeta.defaultStoreId) ||
          lowStockStoreIds.includes(selectedCityMeta.defaultStoreId)
        : null;

    let availabilityStatus: FarmatodoProductItem['availabilityStatus'] = 'Agotado';
    if (storesWithStockCount > 0) {
      availabilityStatus = 'Disponible en tiendas';
    } else if (storesLowStockCount > 0) {
      availabilityStatus = 'Pocas unidades';
    } else if (onlyOnline && !outOfStore) {
      availabilityStatus = 'Solo online';
    } else if (!outOfStore && fullPrice > 0) {
      availabilityStatus = 'Disponible en tiendas';
    }

    const name = String(h.mediaDescription || h.description || '').trim() || 'Producto Farmatodo';

    return {
      id: String(h.id || h.objectID || ''),
      name,
      brand: String(h.marca || 'Genérico').trim() || 'Genérico',
      activePrinciple: String(h.activePrinciple || '').trim() || 'No especificado',
      category: String(h.categorie || h.subCategory || 'Medicamentos').trim(),
      countryCode,
      currencyCode: cfg.currencyCode,
      currencySymbol: cfg.currencySymbol,
      fullPrice,
      offerPrice,
      fullPriceBs: fullPrice,
      offerPriceBs: offerPrice,
      cityCode: city,
      cityName: selectedCityMeta?.name || null,
      cityDefaultStoreInStock,
      storesWithStockCount,
      storesLowStockCount,
      outOfStore,
      onlyOnline,
      availabilityStatus,
      requirePrescription: h.requirePrescription === true || h.requirePrescription === 'true',
      isPsychotropic: Boolean(h.is_psycho),
      productUrl: buildSafeProductUrl(cfg, String(h.url || h.id || ''), name),
      updatedAtMs: typeof h.lastUpdate?.timeStamp === 'number' ? h.lastUpdate.timeStamp : null,
    };
  });

  // Sort direct name/active-ingredient matches first, then medications category, then city stock & branch count
  const cleanQueried = queriedTerm
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  items.sort((a, b) => {
    const aNormText = `${a.name} ${a.activePrinciple}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    const bNormText = `${b.name} ${b.activePrinciple}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    const aDirect = aNormText.includes(cleanQueried) ? 0 : 1;
    const bDirect = bNormText.includes(cleanQueried) ? 0 : 1;
    if (aDirect !== bDirect) return aDirect - bDirect;

    const aMed = a.category.toLowerCase().includes('medicament') ? 0 : 1;
    const bMed = b.category.toLowerCase().includes('medicament') ? 0 : 1;
    if (aMed !== bMed) return aMed - bMed;

    if (a.cityDefaultStoreInStock !== b.cityDefaultStoreInStock) {
      if (a.cityDefaultStoreInStock === true) return -1;
      if (b.cityDefaultStoreInStock === true) return 1;
    }

    return b.storesWithStockCount - a.storesWithStockCount;
  });

  return {
    source: `Farmatodo ${cfg.countryName} (consulta en vivo, no persistida)`,
    persisted: false,
    countryCode,
    countryName: cfg.countryName,
    currencyCode: cfg.currencyCode,
    currencySymbol: cfg.currencySymbol,
    queriedTerm,
    cityCode: city,
    cityName: selectedCityMeta?.name || null,
    totalHits: Number(data.nbHits ?? items.length),
    items,
    fetchedAt: new Date().toISOString(),
  };
}

export async function searchFarmatodoVenezuela(params: {
  query: string;
  cityCode?: string;
  limit?: number;
}): Promise<FarmatodoSearchResponse> {
  return searchFarmatodoByCountry({ ...params, countryCode: 'VE' });
}
