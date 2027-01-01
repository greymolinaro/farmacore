import { GoogleGenAI } from '@google/genai';
import { extractText } from 'unpdf';
import type { AiProviderNotification } from '../types/pharmacology.ts';

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

const MAX_NOTIFICATIONS = 60;
const notificationBuffer: AiProviderNotification[] = [];

// Short cooldown for rate-limited or broken free models (modelId -> timestamp ms)
const modelCooldownUntil = new Map<string, number>();
let openRouterDailyQuotaBlockedUntil = 0;
let openRouterDailyQuotaKey: string | null = null;
let openRouterTransientFailUntil = 0;
let openRouterTransientFailReason = '';
let geminiBlockedUntil = 0;
let geminiBlockedKey: string | null = null;
let geminiBlockedReason = '';

let cachedGeminiClient: GoogleGenAI | null = null;
let cachedGeminiKey: string | null = null;

interface OpenRouterModelsCache {
  fetchedAtMs: number;
  freeModels: string[];
  failed?: boolean;
}

let modelsCache: OpenRouterModelsCache | null = null;

async function withPromiseTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timeout (${timeoutMs} ms) excedido en ${label}`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const PREFERRED_FREE_MODELS = [
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'scaledown/toolcall:free',
  'scaledown/toolcall-fast:free',
  'recursive/flint-v1.1:free',
  'z-ai/glm-5.3:free',
  'openrouter/free',
];

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  if (!cachedGeminiClient || cachedGeminiKey !== apiKey) {
    cachedGeminiKey = apiKey;
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGeminiClient;
}

function getOpenRouterApiKey(): string | null {
  const key = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!key || key === 'MY_OPENROUTER_API_KEY') return null;
  return key;
}

export function getAiProviderStatus(): {
  geminiConfigured: boolean;
  openRouterConfigured: boolean;
  openRouterDefaultModel: string;
} {
  return {
    geminiConfigured: Boolean(getGeminiClient()),
    openRouterConfigured: Boolean(getOpenRouterApiKey()),
    openRouterDefaultModel: (process.env.OPENROUTER_FREE_MODEL || PREFERRED_FREE_MODELS[0]).trim(),
  };
}

export function recordAiNotification(
  input: Omit<AiProviderNotification, 'id' | 'createdAt'>
): AiProviderNotification {
  const entry: AiProviderNotification = {
    ...input,
    id: `ai-notif-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
  };
  notificationBuffer.unshift(entry);
  if (notificationBuffer.length > MAX_NOTIFICATIONS) {
    notificationBuffer.length = MAX_NOTIFICATIONS;
  }
  return entry;
}

export function getRecentAiNotifications(limit = 20): AiProviderNotification[] {
  return notificationBuffer.slice(0, Math.max(1, Math.min(limit, MAX_NOTIFICATIONS)));
}

export function clearAiNotifications(): void {
  notificationBuffer.length = 0;
}

export function summarizeGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Error desconocido');
  if (raw.includes('free tier is not available') || raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return '403 PERMISSION_DENIED: nivel gratuito de Gemini API no disponible para este proyecto (requiere facturación)';
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return '429 RESOURCE_EXHAUSTED: cuota o límite de solicitudes de Gemini API excedido';
  }
  if (raw.includes('GEMINI_API_KEY')) {
    return 'GEMINI_API_KEY no configurada en el servidor';
  }
  return raw.replace(/\s+/g, ' ').trim().slice(0, 220);
}

function isValidFreeTextModel(m: {
  id?: string;
  architecture?: {
    modality?: string;
    output_modalities?: string[];
  };
}): boolean {
  const id = (m.id || '').trim();
  if (!id) return false;
  // Strictly allow only :free models or openrouter/free (prevents paid/audio models like google/lyria-4)
  if (id !== 'openrouter/free' && !id.endsWith(':free')) return false;
  // Skip virtual ~ aliases which tend to hit 429 or unstable routes
  if (id.startsWith('~')) return false;
  if (/lyria|whisper|tts|speech|audio-gen|image-gen|toolcall/i.test(id)) return false;

  const outMods = m.architecture?.output_modalities;
  if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) {
    return false;
  }
  const modality = (m.architecture?.modality || '').toLowerCase();
  if (modality && !modality.includes('->text')) {
    return false;
  }
  return true;
}

async function resolveOpenRouterFreeModels(apiKey: string): Promise<string[]> {
  const configured = (process.env.OPENROUTER_FREE_MODEL || '').trim();
  const now = Date.now();
  const cacheTtlMs = modelsCache?.failed ? 2 * 60_000 : 10 * 60_000;

  let discovered: string[] = [];
  if (modelsCache && now - modelsCache.fetchedAtMs < cacheTtlMs) {
    discovered = modelsCache.freeModels;
  } else {
    try {
      const res = await fetch(OPENROUTER_MODELS_URL, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(4_000),
      });
      if (res.ok) {
        const modelsRaw = await res.text();
        if (!modelsRaw.trim().startsWith('<')) {
          const json = JSON.parse(modelsRaw) as {
            data?: Array<{
              id?: string;
              context_length?: number;
              architecture?: {
                modality?: string;
                output_modalities?: string[];
              };
            }>;
          };
          const validIds = (json.data || [])
            .filter(isValidFreeTextModel)
            .map((m) => String(m.id));

          if (validIds.length > 0) {
            const preferredRank = new Map<string, number>();
            PREFERRED_FREE_MODELS.forEach((id, idx) => preferredRank.set(id, idx));

            discovered = validIds.sort((a, b) => {
              const rankA = preferredRank.has(a) ? preferredRank.get(a)! : 100;
              const rankB = preferredRank.has(b) ? preferredRank.get(b)! : 100;
              return rankA - rankB;
            });
            modelsCache = { fetchedAtMs: now, freeModels: discovered, failed: false };
          }
        }
      }
      if (!modelsCache || now - modelsCache.fetchedAtMs >= cacheTtlMs) {
        modelsCache = { fetchedAtMs: now, freeModels: [], failed: true };
      }
    } catch {
      // Cache empty discovery briefly to prevent repeated 4s stalls on every drug
      modelsCache = { fetchedAtMs: now, freeModels: [], failed: true };
    }
  }

  const ordered = new Set<string>();
  if (configured) ordered.add(configured);
  for (const m of discovered) ordered.add(m);
  for (const m of PREFERRED_FREE_MODELS) ordered.add(m);

  // Move models currently in 429/error cooldown to the back rather than dropping them completely
  const list = Array.from(ordered);
  const ready = list.filter((id) => (modelCooldownUntil.get(id) || 0) <= now);
  const cooling = list.filter((id) => (modelCooldownUntil.get(id) || 0) > now);
  return [...ready, ...cooling];
}

function extractAndParseJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Respuesta vacía del modelo.');
  }

  // Strip reasoning <think>...</think> blocks emitted by reasoning models before JSON
  const withoutThink = trimmed.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  const unfenced = withoutThink
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(unfenced);
  } catch {
    const firstObj = unfenced.indexOf('{');
    const lastObj = unfenced.lastIndexOf('}');
    const firstArr = unfenced.indexOf('[');
    const lastArr = unfenced.lastIndexOf(']');

    let candidate = '';
    if (firstArr >= 0 && lastArr > firstArr && (firstObj < 0 || firstArr < firstObj)) {
      candidate = unfenced.slice(firstArr, lastArr + 1);
    } else if (firstObj >= 0 && lastObj > firstObj) {
      candidate = unfenced.slice(firstObj, lastObj + 1);
    }

    if (candidate) {
      return JSON.parse(candidate);
    }
    throw new Error('La respuesta del modelo no contiene JSON válido.');
  }
}

async function extractPdfTextLocally(pdfBase64: string): Promise<string> {
  const buf = Buffer.from(pdfBase64, 'base64');
  const result = await extractText(new Uint8Array(buf), { mergePages: true });
  const raw = Array.isArray(result.text) ? result.text.join('\n') : String(result.text || '');
  const normalized = raw.replace(/\u0000/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (normalized.length < 30) {
    throw new Error(
      'El PDF no contiene texto seleccionable (posiblemente es un documento escaneado como imagen sin capa OCR).'
    );
  }
  return normalized.slice(0, 24_000);
}

async function callOpenRouterFreeModel(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  prompt: string;
  jsonShapeHint: string;
  extractedPdfText?: string;
  pdfFileName?: string;
  timeoutMs?: number;
}): Promise<{ rawText: string; actualModel: string }> {
  const pdfSection = params.extractedPdfText
    ? `\n\nTEXTO EXTRAÍDO DEL DOCUMENTO PDF (${params.pdfFileName || 'documento.pdf'}):\n${params.extractedPdfText}`
    : '';

  const fullPrompt = `${params.prompt}${pdfSection}\n\nFORMATO DE SALIDA OBLIGATORIO (responde ÚNICAMENTE con JSON válido, sin markdown, sin <think> ni texto adicional):\n${params.jsonShapeHint}`;

  const body: Record<string, unknown> = {
    model: params.model,
    temperature: 0.1,
    max_tokens: 3500,
    reasoning: {
      effort: 'low',
      exclude: true,
    },
    messages: [
      {
        role: 'system',
        content: `${params.systemInstruction} Return strictly valid JSON only without markdown fences, reasoning tags, or prose.`,
      },
      {
        role: 'user',
        content: fullPrompt,
      },
    ],
  };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.apiKey}`,
    'Content-Type': 'application/json',
    'X-Title': 'FarmaCore Clinical Pharmacology',
  };
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    headers['HTTP-Referer'] = process.env.APP_URL;
  }

  const res = await fetch(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(params.timeoutMs ?? 9_000),
  });

  const responseText = await res.text();
  if (!res.ok) {
    let errMsg = `HTTP ${res.status}`;
    try {
      const parsedErr = JSON.parse(responseText) as { error?: { message?: string } };
      if (parsedErr?.error?.message) errMsg = `HTTP ${res.status}: ${parsedErr.error.message}`;
    } catch {
      if (responseText.trim().startsWith('<')) {
        errMsg = `HTTP ${res.status}: El proxy de OpenRouter devolvió HTML en lugar de JSON.`;
      } else if (responseText) {
        errMsg = `HTTP ${res.status}: ${responseText.slice(0, 200)}`;
      }
    }
    if (res.status === 429) {
      modelCooldownUntil.set(params.model, Date.now() + 20_000);
    } else if (res.status === 402 || res.status === 404 || res.status >= 500) {
      modelCooldownUntil.set(params.model, Date.now() + 90_000);
    }
    throw new Error(errMsg);
  }

  const trimmedResp = responseText.trim();
  if (!trimmedResp || trimmedResp.startsWith('<')) {
    modelCooldownUntil.set(params.model, Date.now() + 60_000);
    throw new Error(`OpenRouter (${params.model}) devolvió HTML o respuesta vacía (HTTP ${res.status}).`);
  }

  let json: {
    model?: string;
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    error?: { message?: string };
  };
  try {
    json = JSON.parse(trimmedResp);
  } catch {
    throw new Error(`OpenRouter (${params.model}) devolvió texto no JSON: ${trimmedResp.slice(0, 120)}`);
  }

  if (json.error?.message) {
    modelCooldownUntil.set(params.model, Date.now() + 60_000);
    throw new Error(json.error.message);
  }

  const msgContent = json.choices?.[0]?.message?.content;
  let rawText = '';
  if (typeof msgContent === 'string') {
    rawText = msgContent;
  } else if (Array.isArray(msgContent)) {
    rawText = msgContent.map((c) => c.text || '').join('\n');
  }

  if (!rawText.trim()) {
    throw new Error(`OpenRouter (${params.model}) devolvió una respuesta vacía.`);
  }

  return {
    rawText,
    actualModel: json.model || params.model,
  };
}

export interface FailoverJsonParams<T> {
  operation: string;
  systemInstruction: string;
  prompt: string;
  geminiSchema?: unknown;
  jsonShapeHint: string;
  pdfBase64?: string;
  pdfFileName?: string;
  allowNullOnTotalFailure?: boolean;
  allowLongTimeout?: boolean;
  bypassCooldown?: boolean;
  validate?: (parsed: unknown) => T;
}

export interface FailoverJsonResult<T> {
  data: T | null;
  providerUsed: string | null;
  geminiFailed: boolean;
  geminiError: string | null;
  openRouterError: string | null;
  notifications: AiProviderNotification[];
}

export async function generateStructuredJsonWithFailover<T>(
  params: FailoverJsonParams<T>
): Promise<FailoverJsonResult<T>> {
  const notifications: AiProviderNotification[] = [];
  let geminiErrorSummary: string | null = null;
  const geminiTimeoutMs = params.allowLongTimeout ? 20_000 : 10_000;
  const currentGeminiKey = (process.env.GEMINI_API_KEY || '').trim();

  // 1. Primary attempt: Gemini API
  const gemini = getGeminiClient();
  if (!gemini) {
    geminiErrorSummary = 'GEMINI_API_KEY no configurada en el servidor';
  } else if (
    !params.bypassCooldown &&
    geminiBlockedKey === currentGeminiKey &&
    Date.now() < geminiBlockedUntil
  ) {
    geminiErrorSummary = geminiBlockedReason || '403 PERMISSION_DENIED: Gemini API en enfriamiento';
  } else {
    try {
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
      if (params.pdfBase64) {
        parts.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: params.pdfBase64,
          },
        });
      }
      parts.push({ text: params.prompt });

      const response = await withPromiseTimeout(
        gemini.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: params.pdfBase64 ? { parts } : params.prompt,
          config: {
            systemInstruction: params.systemInstruction,
            responseMimeType: 'application/json',
            ...(params.geminiSchema ? { responseSchema: params.geminiSchema as never } : {}),
          },
        }),
        geminiTimeoutMs,
        `Gemini (${params.operation})`
      );

      const raw = (response.text ?? '').trim();
      const parsed = extractAndParseJson(raw);
      const validated = params.validate ? params.validate(parsed) : (parsed as T);

      return {
        data: validated,
        providerUsed: 'gemini:gemini-4-hydrogen',
        geminiFailed: false,
        geminiError: null,
        openRouterError: null,
        notifications: [],
      };
    } catch (err) {
      geminiErrorSummary = summarizeGeminiError(err);
      if (
        geminiErrorSummary.includes('403 PERMISSION_DENIED') ||
        geminiErrorSummary.includes('429 RESOURCE_EXHAUSTED')
      ) {
        geminiBlockedKey = currentGeminiKey;
        geminiBlockedReason = geminiErrorSummary;
        geminiBlockedUntil = Date.now() + 2 * 60_000;
      }
      console.warn(`[AI Failover] Gemini falló en "${params.operation}": ${geminiErrorSummary}`);
    }
  }

  // 2. Failover attempt: OpenRouter Free Models
  const openRouterKey = getOpenRouterApiKey();
  if (!openRouterKey) {
    const msg = `Fallo en Gemini API (${geminiErrorSummary}) durante "${params.operation}". Se procuró el servicio gratuito de OpenRouter, pero OPENROUTER_API_KEY no está configurada en las variables de entorno / Secrets del servidor.`;
    const notif = recordAiNotification({
      severity: 'warning',
      failedProvider: 'gemini',
      fallbackProvider: params.allowNullOnTotalFailure ? 'deterministic' : 'openrouter',
      modelUsed: 'openrouter/free (sin API key)',
      operation: params.operation,
      geminiError: geminiErrorSummary,
      fallbackStatus: 'unconfigured',
      message: msg,
    });
    notifications.push(notif);

    return {
      data: null,
      providerUsed: null,
      geminiFailed: true,
      geminiError: geminiErrorSummary,
      openRouterError: 'OPENROUTER_API_KEY no configurada en el servidor.',
      notifications,
    };
  }

  const nowMs = Date.now();
  if (openRouterDailyQuotaKey === openRouterKey && nowMs < openRouterDailyQuotaBlockedUntil) {
    const quotaMsg = `Fallo en Gemini API (${geminiErrorSummary}) durante "${params.operation}". Límite diario gratuito de OpenRouter alcanzado (50 solicitudes/día en cuenta gratuita sin créditos; 1,000/día con $10 de saldo).`;
    const notif = recordAiNotification({
      severity: 'error',
      failedProvider: 'gemini',
      fallbackProvider: params.allowNullOnTotalFailure ? 'deterministic' : 'openrouter',
      modelUsed: 'openrouter:free (límite diario)',
      operation: params.operation,
      geminiError: geminiErrorSummary,
      fallbackStatus: 'failed',
      message: quotaMsg,
    });
    notifications.push(notif);
    return {
      data: null,
      providerUsed: null,
      geminiFailed: true,
      geminiError: geminiErrorSummary,
      openRouterError: 'Límite diario gratuito de OpenRouter alcanzado (free-models-per-day).',
      notifications,
    };
  }

  if (
    !params.bypassCooldown &&
    params.allowNullOnTotalFailure &&
    nowMs < openRouterTransientFailUntil
  ) {
    return {
      data: null,
      providerUsed: null,
      geminiFailed: true,
      geminiError: geminiErrorSummary,
      openRouterError:
        openRouterTransientFailReason ||
        'OpenRouter gratuito en pausa temporal tras fallos consecutivos; usando extracción determinística.',
      notifications: [],
    };
  }

  // Extract PDF text locally in Node.js so OpenRouter free text models receive clean text
  // without triggering remote file-parser timeouts or $0.50 balance checks (HTTP 402).
  let extractedPdfText: string | undefined;
  if (params.pdfBase64) {
    try {
      extractedPdfText = await extractPdfTextLocally(params.pdfBase64);
    } catch (pdfErr) {
      const pdfMsg = pdfErr instanceof Error ? pdfErr.message : String(pdfErr);
      const finalMsg = `Fallo en Gemini API (${geminiErrorSummary}) durante "${params.operation}" y no se pudo extraer texto local del PDF para OpenRouter gratuito: ${pdfMsg}`;
      const notif = recordAiNotification({
        severity: 'error',
        failedProvider: 'gemini',
        fallbackProvider: 'openrouter',
        modelUsed: 'local-pdf-extractor',
        operation: params.operation,
        geminiError: geminiErrorSummary,
        fallbackStatus: 'failed',
        message: finalMsg,
      });
      notifications.push(notif);
      return {
        data: null,
        providerUsed: null,
        geminiFailed: true,
        geminiError: geminiErrorSummary,
        openRouterError: pdfMsg,
        notifications,
      };
    }
  }

  const candidateModels = await resolveOpenRouterFreeModels(openRouterKey);
  const errorsPerModel: string[] = [];
  const failoverStartMs = Date.now();
  const maxFailoverMs = params.allowLongTimeout ? 28_000 : 14_000;
  const maxModels = params.allowLongTimeout ? 3 : 2;
  const perModelTimeoutMs = params.allowLongTimeout ? 15_000 : 8_500;
  let hitFreeDailyLimit = false;

  for (const model of candidateModels.slice(0, maxModels)) {
    const elapsed = Date.now() - failoverStartMs;
    const remainingBudget = maxFailoverMs - elapsed;
    if (remainingBudget < 2_500) {
      errorsPerModel.push(`budget: tiempo máximo de failover alcanzado (${Math.round(maxFailoverMs / 1000)}s)`);
      break;
    }
    try {
      const { rawText, actualModel } = await callOpenRouterFreeModel({
        apiKey: openRouterKey,
        model,
        systemInstruction: params.systemInstruction,
        prompt: params.prompt,
        jsonShapeHint: params.jsonShapeHint,
        extractedPdfText,
        pdfFileName: params.pdfFileName,
        timeoutMs: Math.min(perModelTimeoutMs, remainingBudget),
      });

      const parsed = extractAndParseJson(rawText);
      const validated = params.validate ? params.validate(parsed) : (parsed as T);

      openRouterTransientFailUntil = 0;
      const msg = `Fallo en Gemini API (${geminiErrorSummary}) durante "${params.operation}". Failover automático completado usando el servicio gratuito de OpenRouter (${actualModel}).`;
      const notif = recordAiNotification({
        severity: 'warning',
        failedProvider: 'gemini',
        fallbackProvider: 'openrouter',
        modelUsed: actualModel,
        operation: params.operation,
        geminiError: geminiErrorSummary,
        fallbackStatus: 'succeeded',
        message: msg,
      });
      notifications.push(notif);

      return {
        data: validated,
        providerUsed: `openrouter:${actualModel}`,
        geminiFailed: true,
        geminiError: geminiErrorSummary,
        openRouterError: null,
        notifications,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (detail.includes('free-models-per-day')) {
        hitFreeDailyLimit = true;
        openRouterDailyQuotaKey = openRouterKey;
        openRouterDailyQuotaBlockedUntil = Date.now() + 5 * 60_000;
        errorsPerModel.push(`${model}: límite diario gratuito de OpenRouter (free-models-per-day)`);
        console.warn(`[AI Failover] Límite diario gratuito de OpenRouter alcanzado (${model}).`);
        break;
      }
      if (detail.toLowerCase().includes('abort') || detail.toLowerCase().includes('timeout')) {
        modelCooldownUntil.set(model, Date.now() + 45_000);
      }
      errorsPerModel.push(`${model}: ${detail}`);
      console.warn(`[AI Failover] OpenRouter modelo ${model} falló: ${detail}`);
    }
  }

  const openRouterCombinedErr = errorsPerModel.join(' | ').slice(0, 360);
  if (!hitFreeDailyLimit) {
    openRouterTransientFailUntil = Date.now() + 45_000;
    openRouterTransientFailReason = openRouterCombinedErr;
  }

  const finalMsg = hitFreeDailyLimit
    ? `Fallo en Gemini API (${geminiErrorSummary}) y se alcanzó el límite diario gratuito de OpenRouter (50 solicitudes/día en cuentas sin créditos; 1,000/día al agregar $10 en openrouter.ai/settings/credits).`
    : `Fallo en Gemini API (${geminiErrorSummary}) y los modelos gratuitos de OpenRouter tampoco respondieron (${openRouterCombinedErr}).`;
  const notif = recordAiNotification({
    severity: 'error',
    failedProvider: 'gemini',
    fallbackProvider: params.allowNullOnTotalFailure ? 'deterministic' : 'openrouter',
    modelUsed: candidateModels[0] || 'openrouter/free',
    operation: params.operation,
    geminiError: geminiErrorSummary,
    fallbackStatus: 'failed',
    message: finalMsg,
  });
  notifications.push(notif);

  return {
    data: null,
    providerUsed: null,
    geminiFailed: true,
    geminiError: geminiErrorSummary,
    openRouterError: openRouterCombinedErr,
    notifications,
  };
}
