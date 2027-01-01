import type {
  PharmacyChainCode,
  PharmacyCityAvailability,
  PharmacyCityOption,
  PharmacyProductItem,
  PharmacySearchResponse,
} from '../types/pharmacology.ts';
import { normalizeSearchCandidate } from './farmatodoVenezuela.ts';

interface VtexPharmacyConfig {
  chain: PharmacyChainCode;
  chainName: string;
  origin: string;
  hostname: string;
  currencyCode: 'VES' | 'USD';
  currencySymbol: 'Bs.' | 'USD $';
}

const CHAIN_CONFIGS: Record<PharmacyChainCode, VtexPharmacyConfig> = {
  locatel: {
    chain: 'locatel',
    chainName: 'LOCATEL Venezuela',
    origin: 'https://www.locatel.com.ve',
    hostname: 'www.locatel.com.ve',
    currencyCode: 'VES',
    currencySymbol: 'Bs.',
  },
  saas: {
    chain: 'saas',
    chainName: 'Farmacias SAAS Venezuela',
    origin: 'https://www.farmaciasaas.com',
    hostname: 'www.farmaciasaas.com',
    currencyCode: 'USD',
    currencySymbol: 'USD $',
  },
};

interface CuratedVenezuelaCity {
  cityId: string;
  name: string;
  state: string;
  lon: number;
  lat: number;
  postalCode: string;
}

const VENEZUELA_CITIES: CuratedVenezuelaCity[] = [
  { cityId: 'CCS', name: 'Caracas', state: 'Distrito Capital / Miranda', lon: -66.9036, lat: 10.4806, postalCode: '1010' },
  { cityId: 'MCY', name: 'Maracay', state: 'Aragua', lon: -67.5911, lat: 10.2353, postalCode: '2101' },
  { cityId: 'VAL', name: 'Valencia', state: 'Carabobo', lon: -68.0077, lat: 10.162, postalCode: '2001' },
  { cityId: 'MAR', name: 'Maracaibo', state: 'Zulia', lon: -71.6125, lat: 10.6427, postalCode: '4001' },
  { cityId: 'BRQ', name: 'Barquisimeto', state: 'Lara', lon: -69.3474, lat: 10.0647, postalCode: '3001' },
  { cityId: 'BNA', name: 'Barcelona / Lechería / Pto. La Cruz', state: 'Anzoátegui', lon: -64.6862, lat: 10.1362, postalCode: '6001' },
  { cityId: 'LGS', name: 'La Guaira', state: 'La Guaira', lon: -66.9333, lat: 10.599, postalCode: '1160' },
  { cityId: 'LQS', name: 'Los Teques / Altos Mirandinos', state: 'Miranda', lon: -67.0432, lat: 10.3445, postalCode: '1201' },
  { cityId: 'GUA', name: 'Guarenas / Guatire', state: 'Miranda', lon: -66.5425, lat: 10.4714, postalCode: '1221' },
  { cityId: 'MER', name: 'Mérida', state: 'Mérida', lon: -71.1501, lat: 8.5897, postalCode: '5101' },
  { cityId: 'SCR', name: 'San Cristóbal', state: 'Táchira', lon: -72.225, lat: 7.7669, postalCode: '5001' },
  { cityId: 'PZO', name: 'Puerto Ordaz / Ciudad Guayana', state: 'Bolívar', lon: -62.7318, lat: 8.2974, postalCode: '8050' },
  { cityId: 'PMV', name: 'Porlamar / Isla de Margarita', state: 'Nueva Esparta', lon: -63.8697, lat: 10.9577, postalCode: '6301' },
  { cityId: 'COR', name: 'Coro / Punto Fijo', state: 'Falcón', lon: -69.6734, lat: 11.4045, postalCode: '4101' },
  { cityId: 'CUM', name: 'Cumaná', state: 'Sucre', lon: -64.1826, lat: 10.454, postalCode: '6101' },
  { cityId: 'MAT', name: 'Maturín', state: 'Monagas', lon: -63.1767, lat: 9.7457, postalCode: '6201' },
];

interface CachedPharmacyCities {
  cities: PharmacyCityOption[];
  expiresAt: number;
}

const citiesCache = new Map<PharmacyChainCode, CachedPharmacyCities>();

export function parsePharmacyChain(raw?: unknown): PharmacyChainCode | null {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'locatel') return 'locatel';
  if (val === 'saas' || val === 'farmaciasaas' || val === 'farmacias_saas') return 'saas';
  return null;
}

function buildSafeVtexProductUrl(
  cfg: VtexPharmacyConfig,
  rawLink?: string | null,
  linkText?: string | null,
  fallbackTerm?: string
): string {
  const candidates: string[] = [];
  if (rawLink) {
    candidates.push(rawLink.startsWith('http') ? rawLink : `${cfg.origin}${rawLink.startsWith('/') ? '' : '/'}${rawLink}`);
  }
  if (linkText) {
    const cleanSlug = linkText.replace(/^\/+/, '').trim();
    if (cleanSlug) {
      candidates.push(`${cfg.origin}/${encodeURIComponent(cleanSlug)}/p`);
    }
  }
  if (fallbackTerm) {
    candidates.push(`${cfg.origin}/${encodeURIComponent(fallbackTerm)}?_q=${encodeURIComponent(fallbackTerm)}&map=ft`);
  }

  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate);
      const validHost =
        parsed.hostname === cfg.hostname ||
        parsed.hostname === cfg.hostname.replace(/^www\./, '');
      if (parsed.protocol === 'https:' && validHost) {
        return `${cfg.origin}${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // ignore invalid URL candidate
    }
  }
  return `${cfg.origin}/`;
}

async function parseVtexJson<T>(res: Response, label: string): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();
  if (!res.ok && res.status !== 206) {
    throw new Error(`${label} respondió HTTP ${res.status}.`);
  }
  if (!trimmed || trimmed.startsWith('<') || /^<!doctype\s+html/i.test(trimmed)) {
    throw new Error(`${label} devolvió HTML en lugar de JSON (HTTP ${res.status}).`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(`${label} devolvió una respuesta no JSON (HTTP ${res.status}).`);
  }
}

interface VtexPickupPointsResponse {
  paging?: { total?: number };
  items?: Array<{
    distance?: number;
    pickupPoint?: {
      id?: string;
      friendlyName?: string;
      isActive?: boolean;
      address?: { city?: string; state?: string };
    };
  }>;
}

export async function getPharmacyCities(chain: PharmacyChainCode): Promise<PharmacyCityOption[]> {
  const cached = citiesCache.get(chain);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.cities;
  }

  const cfg = CHAIN_CONFIGS[chain];

  const results = await Promise.all(
    VENEZUELA_CITIES.map(async (city): Promise<PharmacyCityOption> => {
      try {
        const url = `${cfg.origin}/api/checkout/pub/pickup-points?geoCoordinates=${city.lon};${city.lat}`;
        const res = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; FarmaCore/1.1)',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as VtexPickupPointsResponse;
        const items = Array.isArray(data.items) ? data.items : [];
        // Only count stores realistically inside the city's metro area (<= 30 km)
        // so distant neighbor cities (e.g. Valencia -> Maracay 48 km) aren't misreported.
        const nearby = items.filter((item) => {
          const active = item.pickupPoint?.isActive !== false;
          const dist = typeof item.distance === 'number' ? item.distance : 0;
          return active && dist <= 30;
        });

        const sampleBranches = nearby
          .slice(0, 4)
          .map((item) => String(item.pickupPoint?.friendlyName || '').trim())
          .filter(Boolean);

        return {
          cityId: city.cityId,
          name: city.name,
          state: city.state,
          lon: city.lon,
          lat: city.lat,
          postalCode: city.postalCode,
          pickupPointsCount: nearby.length,
          sampleBranches,
          supportsOnlineCoverage: nearby.length > 0,
        };
      } catch {
        return {
          cityId: city.cityId,
          name: city.name,
          state: city.state,
          lon: city.lon,
          lat: city.lat,
          postalCode: city.postalCode,
          pickupPointsCount: null,
          sampleBranches: [],
          supportsOnlineCoverage: true,
        };
      }
    })
  );

  citiesCache.set(chain, {
    cities: results,
    expiresAt: Date.now() + 6 * 60 * 60 * 1000,
  });

  return results;
}

interface VtexCatalogProduct {
  productId?: string;
  productName?: string;
  brand?: string;
  linkText?: string;
  link?: string;
  categories?: string[];
  properties?: Array<{ name?: string; values?: string[] }>;
  allSpecifications?: string[];
  items?: Array<{
    itemId?: string;
    name?: string;
    sellers?: Array<{
      sellerId?: string;
      sellerName?: string;
      sellerDefault?: boolean;
      commertialOffer?: {
        Price?: number;
        ListPrice?: number;
        AvailableQuantity?: number;
        IsAvailable?: boolean;
      };
    }>;
  }>;
}

interface VtexSimulationResponse {
  items?: Array<{
    id?: string;
    availability?: string;
    price?: number | null;
    sellingPrice?: number | null;
  }>;
  logisticsInfo?: Array<{
    itemIndex?: number;
    slas?: Array<{
      id?: string;
      name?: string;
      deliveryChannel?: string;
      pickupPointId?: string;
      price?: number;
    }>;
  }>;
  pickupPoints?: Array<{
    id?: string;
    friendlyName?: string;
  }>;
}

function detectPrescriptionFlags(product: VtexCatalogProduct): {
  requirePrescription: boolean;
  isPsychotropic: boolean;
} {
  const tokens: string[] = [
    String(product.productName || ''),
    ...(Array.isArray(product.categories) ? product.categories : []),
    ...(Array.isArray(product.properties)
      ? product.properties.flatMap((p) => [p.name || '', ...(p.values || [])])
      : []),
  ];
  const joined = tokens
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const isPsychotropic =
    /psicotrop|estupefac|sustancias controladas|recipe archivado|lista iv/.test(joined);
  const requirePrescription =
    isPsychotropic ||
    /con recipe|requiere recipe|bajo prescripcion|venta con prescripcion|\brx\b/.test(joined);

  return { requirePrescription, isPsychotropic };
}

function normalizeAvailability(raw?: string): PharmacyCityAvailability {
  switch (raw) {
    case 'available':
      return 'available';
    case 'withoutStock':
      return 'withoutStock';
    case 'cannotBeDelivered':
      return 'cannotBeDelivered';
    case 'withoutPriceFulfillment':
      return 'withoutPriceFulfillment';
    default:
      return 'unknown';
  }
}

export async function searchVtexPharmacy(params: {
  chain: PharmacyChainCode;
  query: string;
  cityCode?: string;
  limit?: number;
}): Promise<PharmacySearchResponse> {
  const cfg = CHAIN_CONFIGS[params.chain];
  const rawQuery = params.query.trim();
  const normalizedQuery = normalizeSearchCandidate(rawQuery, 'VE') || rawQuery;
  const cityCode = params.cityCode ? params.cityCode.trim().toUpperCase() : null;
  const limit = Math.min(Math.max(params.limit ?? 15, 1), 20);

  const cityCatalog = await getPharmacyCities(params.chain).catch(() =>
    VENEZUELA_CITIES.map((c) => ({
      ...c,
      pickupPointsCount: null,
      sampleBranches: [],
      supportsOnlineCoverage: true,
    }))
  );

  const selectedCity = cityCode
    ? cityCatalog.find((c) => c.cityId.toUpperCase() === cityCode) || null
    : null;

  const runCatalogSearch = async (term: string): Promise<VtexCatalogProduct[]> => {
    const endpoint = `${cfg.origin}/api/catalog_system/pub/products/search?ft=${encodeURIComponent(term)}&_from=0&_to=${Math.min(limit - 1, 19)}`;
    const res = await fetch(endpoint, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; FarmaCore/1.1)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8_000),
    });
    const list = await parseVtexJson<VtexCatalogProduct[]>(
      res,
      `El buscador de ${cfg.chainName}`
    );
    return Array.isArray(list) ? list : [];
  };

  let queriedTerm = normalizedQuery;
  let products = await runCatalogSearch(normalizedQuery);
  if (products.length === 0 && rawQuery.toLowerCase() !== normalizedQuery.toLowerCase()) {
    queriedTerm = rawQuery;
    products = await runCatalogSearch(rawQuery);
  }
  if (products.length === 0 && normalizedQuery === 'acetaminofen') {
    queriedTerm = 'paracetamol';
    products = await runCatalogSearch('paracetamol');
  } else if (products.length === 0 && normalizedQuery === 'paracetamol') {
    queriedTerm = 'acetaminofen';
    products = await runCatalogSearch('acetaminofen');
  }

  const cleanQueried = queriedTerm
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // Build base product list from VTEX catalog and prioritize Medications + direct name matches before slicing
  const allDraftItems = products.map((prod) => {
    const firstSku = prod.items?.[0];
    const defaultSeller =
      firstSku?.sellers?.find((s) => s.sellerDefault) || firstSku?.sellers?.[0];
    const offer = defaultSeller?.commertialOffer;

    const rawPrice = Number(offer?.Price ?? 0);
    const rawListPrice = Number(offer?.ListPrice ?? rawPrice);
    const fullPrice = rawListPrice > 0 ? rawListPrice : rawPrice;
    const offerPrice = rawPrice > 0 && rawPrice < fullPrice ? rawPrice : null;

    const categories = Array.isArray(prod.categories) ? prod.categories : [];
    const topCategory =
      categories[0]
        ?.split('/')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(-1)[0] || 'Medicamentos';

    const flags = detectPrescriptionFlags(prod);

    return {
      id: String(prod.productId || firstSku?.itemId || prod.productName || ''),
      skuId: String(firstSku?.itemId || ''),
      sellerId: String(defaultSeller?.sellerId || '1'),
      name: String(prod.productName || firstSku?.name || 'Producto').trim(),
      brand: String(prod.brand || 'Genérico').trim() || 'Genérico',
      category: topCategory,
      categoriesText: categories.join(' ').toLowerCase(),
      fullPrice,
      offerPrice,
      catalogAvailable: Boolean(offer?.IsAvailable) || Number(offer?.AvailableQuantity ?? 0) > 0,
      catalogQuantity: Number(offer?.AvailableQuantity ?? 0),
      requirePrescription: flags.requirePrescription,
      isPsychotropic: flags.isPsychotropic,
      productUrl: buildSafeVtexProductUrl(cfg, prod.link, prod.linkText, queriedTerm),
    };
  });

  allDraftItems.sort((a, b) => {
    const aName = a.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const bName = b.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const aDirect = aName.includes(cleanQueried) ? 0 : 1;
    const bDirect = bName.includes(cleanQueried) ? 0 : 1;
    if (aDirect !== bDirect) return aDirect - bDirect;

    const aMed = a.categoriesText.includes('medicament') ? 0 : 1;
    const bMed = b.categoriesText.includes('medicament') ? 0 : 1;
    if (aMed !== bMed) return aMed - bMed;

    return a.catalogAvailable === b.catalogAvailable ? 0 : a.catalogAvailable ? -1 : 1;
  });

  const draftItems = allDraftItems.slice(0, limit);

  // If a city is selected, run ONE batch VTEX checkout simulation for all returned SKUs
  const simByIndex = new Map<
    number,
    {
      availability: PharmacyCityAvailability;
      pickupAvailable: boolean;
      deliveryAvailable: boolean;
      pickupStores: string[];
      simPrice: number | null;
    }
  >();

  let cityPickupPointsTotal: number | null = selectedCity?.pickupPointsCount ?? null;

  if (selectedCity && draftItems.some((d) => Boolean(d.skuId))) {
    try {
      const simItems = draftItems
        .map((d, idx) => ({ idx, skuId: d.skuId, sellerId: d.sellerId }))
        .filter((d) => Boolean(d.skuId));

      const simRes = await fetch(`${cfg.origin}/api/checkout/pub/orderForms/simulation`, {
        method: 'POST',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; FarmaCore/1.1)',
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          items: simItems.map((s) => ({
            id: s.skuId,
            quantity: 1,
            seller: s.sellerId,
          })),
          country: 'VEN',
          geoCoordinates: [selectedCity.lon, selectedCity.lat],
        }),
        signal: AbortSignal.timeout(7_500),
      });

      if (simRes.ok) {
        const simData = (await simRes.json()) as VtexSimulationResponse;
        const pickupNameMap = new Map<string, string>();
        for (const pp of Array.isArray(simData.pickupPoints) ? simData.pickupPoints : []) {
          if (pp.id && pp.friendlyName) {
            pickupNameMap.set(pp.id, pp.friendlyName.trim());
          }
        }
        if (Array.isArray(simData.pickupPoints) && cityPickupPointsTotal === null) {
          cityPickupPointsTotal = simData.pickupPoints.length;
        }

        const simResponseItems = Array.isArray(simData.items) ? simData.items : [];
        const logistics = Array.isArray(simData.logisticsInfo) ? simData.logisticsInfo : [];

        simItems.forEach((entry, simPos) => {
          const respItem = simResponseItems[simPos];
          const logEntry =
            logistics.find((l) => l.itemIndex === simPos) || logistics[simPos];
          const slas = Array.isArray(logEntry?.slas) ? logEntry.slas : [];

          const pickupIds = slas
            .filter((s) => s.deliveryChannel === 'pickup-in-point')
            .map((s) => s.pickupPointId || '')
            .filter(Boolean);

          const pickupStores = [
            ...new Set(
              pickupIds
                .map((pid) => pickupNameMap.get(pid) || '')
                .filter(Boolean)
            ),
          ];

          const deliveryAvailable = slas.some((s) => s.deliveryChannel === 'delivery');
          const pickupAvailable = pickupIds.length > 0;
          const rawSimPrice =
            typeof respItem?.price === 'number' && respItem.price > 0
              ? respItem.price / 100
              : null;

          simByIndex.set(entry.idx, {
            availability: normalizeAvailability(respItem?.availability),
            pickupAvailable,
            deliveryAvailable,
            pickupStores,
            simPrice: rawSimPrice,
          });
        });
      }
    } catch {
      // If batch simulation times out, fall back gracefully to catalog-level availability
    }
  }

  const items: PharmacyProductItem[] = draftItems.map((draft, idx) => {
    const sim = simByIndex.get(idx);
    const cityAvailability: PharmacyCityAvailability = selectedCity
      ? sim?.availability ?? 'unknown'
      : draft.catalogAvailable
        ? 'available'
        : 'withoutStock';

    const resolvedFullPrice =
      draft.fullPrice > 0 ? draft.fullPrice : sim?.simPrice ?? 0;

    return {
      id: draft.id,
      skuId: draft.skuId,
      name: draft.name,
      brand: draft.brand,
      category: draft.category,
      currencyCode: cfg.currencyCode,
      currencySymbol: cfg.currencySymbol,
      fullPrice: resolvedFullPrice,
      offerPrice: draft.offerPrice,
      catalogAvailable: draft.catalogAvailable,
      catalogQuantity: draft.catalogQuantity,
      cityCode: selectedCity?.cityId || null,
      cityName: selectedCity?.name || null,
      cityAvailability,
      cityPickupAvailable: sim?.pickupAvailable ?? false,
      cityDeliveryAvailable: sim?.deliveryAvailable ?? false,
      cityPickupStores: sim?.pickupStores ?? [],
      cityPickupStoresCount: sim?.pickupStores.length ?? 0,
      requirePrescription: draft.requirePrescription,
      isPsychotropic: draft.isPsychotropic,
      productUrl: draft.productUrl,
    };
  });

  // Sort direct active-ingredient matches first, then Medications category, then available in selected city
  items.sort((a, b) => {
    const aName = a.name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    const bName = b.name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    const aDirect = aName.includes(cleanQueried) ? 0 : 1;
    const bDirect = bName.includes(cleanQueried) ? 0 : 1;
    if (aDirect !== bDirect) return aDirect - bDirect;

    const aAvail = a.cityAvailability === 'available' ? 0 : 1;
    const bAvail = b.cityAvailability === 'available' ? 0 : 1;
    if (aAvail !== bAvail) return aAvail - bAvail;

    return b.cityPickupStoresCount - a.cityPickupStoresCount;
  });

  return {
    chain: cfg.chain,
    chainName: cfg.chainName,
    source: `${cfg.chainName} (consulta en vivo, no persistida)`,
    persisted: false,
    currencyCode: cfg.currencyCode,
    currencySymbol: cfg.currencySymbol,
    queriedTerm,
    cityCode: selectedCity?.cityId || null,
    cityName: selectedCity?.name || null,
    citySupportsCoverage: selectedCity ? selectedCity.supportsOnlineCoverage : null,
    cityPickupPointsTotal,
    totalHits: items.length,
    items,
    fetchedAt: new Date().toISOString(),
  };
}
