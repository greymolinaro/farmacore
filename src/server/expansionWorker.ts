import type { ExpansionProgramStatus, SyncAuditEntry } from '../types/pharmacology.ts';
import {
  ingestMedicationFromPublicApis,
  refreshExistingMedicationFromLiveSources,
} from './federatedSources.ts';
import { pharmacologyStore } from './postgresStore.ts';

let isRunningNow = false;

function getTodayDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 15000): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'FarmaCore-Expansion-Worker/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function getExpansionProgramStatus(): Promise<ExpansionProgramStatus> {
  const today = getTodayDateStr();
  let state = await pharmacologyStore.getExpansionState();
  if (state.lastRunDate !== today) {
    await pharmacologyStore.updateExpansionState({
      ingestedToday: 0,
      lastRunDate: today,
    });
    state = await pharmacologyStore.getExpansionState();
  }

  const [queueCounts, meds] = await Promise.all([
    pharmacologyStore.getExpansionQueueCounts(),
    pharmacologyStore.getAllMedications(),
  ]);

  return {
    autoEnabled: state.autoEnabled,
    dailyQuota: state.dailyQuota,
    ingestedToday: state.ingestedToday,
    lastRunDate: state.lastRunDate,
    lastDiscoveryAt: state.lastDiscoveryAt,
    lastRefreshAt: state.lastRefreshAt,
    queueCounts,
    totalMedicationsStored: meds.length,
    storageMode: pharmacologyStore.getStorageMode(),
    isRunningNow,
  };
}

interface RxNavAllConceptsRes {
  minConceptGroup?: {
    minConcept?: Array<{
      rxcui?: string;
      name?: string;
      tty?: string;
    }>;
  };
}

interface OpenFdaCountRes {
  results?: Array<{
    term?: string;
    count?: number;
  }>;
}

export async function discoverSourceCatalog(): Promise<{
  discoveredNew: number;
  totalQueue: number;
  sourcesChecked: string[];
}> {
  const candidates = new Map<string, { rxcui: string; sourceName: string; discoverySource: string }>();
  const sourcesChecked: string[] = [];

  // Query RxNav allconcepts & openFDA count index in parallel to stay well under HTTP proxy limits
  const [rxAll, fdaCounts] = await Promise.all([
    fetchJsonWithTimeout<RxNavAllConceptsRes>(
      'https://rxnav.nlm.nih.gov/REST/allconcepts.json?tty=IN',
      12_000
    ),
    fetchJsonWithTimeout<OpenFdaCountRes>(
      'https://api.fda.gov/drug/label.json?count=openfda.rxcui.exact&limit=1000',
      8_000
    ),
  ]);

  if (rxAll?.minConceptGroup?.minConcept?.length) {
    sourcesChecked.push('RxNav allconcepts (TTY=IN)');
    for (const item of rxAll.minConceptGroup.minConcept) {
      if (item.rxcui && /^\d+$/.test(item.rxcui) && item.name) {
        candidates.set(item.rxcui, {
          rxcui: item.rxcui,
          sourceName: item.name,
          discoverySource: 'RxNorm allconcepts (IN)',
        });
      }
    }
  }

  if (fdaCounts?.results?.length) {
    sourcesChecked.push('openFDA Drug Label RxCUI index');
    for (const row of fdaCounts.results) {
      if (row.term && /^\d+$/.test(row.term) && !candidates.has(row.term)) {
        candidates.set(row.term, {
          rxcui: row.term,
          sourceName: `RxCUI ${row.term} (openFDA)`,
          discoverySource: 'openFDA count index',
        });
      }
    }
  }

  const list = Array.from(candidates.values());
  const discoveredNew = await pharmacologyStore.enqueueDiscoveryItems(list);
  const nowIso = new Date().toISOString();
  await pharmacologyStore.updateExpansionState({ lastDiscoveryAt: nowIso });

  const counts = await pharmacologyStore.getExpansionQueueCounts();
  await pharmacologyStore.addSyncAudit({
    id: `audit-discover-${Date.now()}`,
    source: sourcesChecked.join(' + ') || 'Catálogo fuentes públicas',
    queryTerm: 'Descubrimiento de catálogo fuente (RxNorm + openFDA)',
    recordsAdded: discoveredNew,
    recordsUpdated: 0,
    status: sourcesChecked.length > 0 ? 'completed' : 'partial',
    notes: `${discoveredNew} nuevos fármacos encolados para expansión diaria (total cola: ${counts.totalDiscovered}).`,
    executedAt: nowIso,
  });

  return {
    discoveredNew,
    totalQueue: counts.totalDiscovered,
    sourcesChecked,
  };
}

interface PendingExpansionRow {
  rxcui: string;
  attempts: number;
}

async function processExpansionSlice(params: {
  items: PendingExpansionRow[];
  today: string;
  initialAdded: number;
  initialFailed: number;
  initialProcessedNames: string[];
  dailyQuota: number;
  ingestedTodayStart: number;
  maxWaitMs?: number;
}): Promise<{
  processed: number;
  added: number;
  failed: number;
  processedNames: string[];
  ingestedToday: number;
  stoppedAtIndex: number;
}> {
  let added = params.initialAdded;
  let failed = params.initialFailed;
  let ingestedToday = params.ingestedTodayStart;
  const processedNames = [...params.initialProcessedNames];
  const sliceStartMs = Date.now();
  let stoppedAtIndex = params.items.length;

  for (let i = 0; i < params.items.length; i += 1) {
    if (params.maxWaitMs && i > 0 && Date.now() - sliceStartMs >= params.maxWaitMs) {
      stoppedAtIndex = i;
      break;
    }
    const item = params.items[i];
    const nowIso = new Date().toISOString();

    try {
      const ingested = await ingestMedicationFromPublicApis(item.rxcui, {
        syncOrigin: 'Auto-Expansion Daily',
      });

      if (ingested.record) {
        const { created } = await pharmacologyStore.upsertMedication(ingested.record);
        if (ingested.digitizationLog) {
          await pharmacologyStore.addDigitizationLog(ingested.digitizationLog);
        }
        await pharmacologyStore.updateExpansionItem(item.rxcui, {
          status: 'completed',
          attemptsDelta: 1,
          lastError: null,
          processedAt: nowIso,
          sourceName: ingested.record.normalizedName,
        });
        if (created) added += 1;
        processedNames.push(ingested.record.normalizedName);
        ingestedToday += 1;
        await pharmacologyStore.updateExpansionState({
          ingestedToday,
          lastRunDate: params.today,
        });
      } else {
        const nextAttempts = item.attempts + 1;
        await pharmacologyStore.updateExpansionItem(item.rxcui, {
          status: nextAttempts >= 3 ? 'failed' : 'pending',
          attemptsDelta: 1,
          lastError: ingested.notes,
          processedAt: nowIso,
        });
        failed += 1;
      }
    } catch (err) {
      const nextAttempts = item.attempts + 1;
      await pharmacologyStore.updateExpansionItem(item.rxcui, {
        status: nextAttempts >= 3 ? 'failed' : 'pending',
        attemptsDelta: 1,
        lastError: err instanceof Error ? err.message : String(err),
        processedAt: nowIso,
      });
      failed += 1;
    }

    if (
      i < params.items.length - 1 &&
      (!params.maxWaitMs || Date.now() - sliceStartMs + 1100 < params.maxWaitMs)
    ) {
      await sleep(900);
    }
  }

  return {
    processed: stoppedAtIndex,
    added,
    failed,
    processedNames,
    ingestedToday,
    stoppedAtIndex,
  };
}

export async function runDailyExpansionBatch(
  requestedCount?: number,
  options?: { maxHttpWaitMs?: number }
): Promise<{
  processed: number;
  added: number;
  failed: number;
  continuedInBackground?: boolean;
  remainingQueued?: number;
  skippedReason?: string;
  status: ExpansionProgramStatus;
}> {
  if (isRunningNow) {
    return {
      processed: 0,
      added: 0,
      failed: 0,
      skippedReason: 'Ya existe un lote de expansión en ejecución.',
      status: await getExpansionProgramStatus(),
    };
  }

  isRunningNow = true;
  let handedOffToBackground = false;
  try {
    const today = getTodayDateStr();
    let state = await pharmacologyStore.getExpansionState();
    if (state.lastRunDate !== today) {
      await pharmacologyStore.updateExpansionState({
        ingestedToday: 0,
        lastRunDate: today,
      });
      state = await pharmacologyStore.getExpansionState();
    }

    const remainingDaily = Math.max(0, state.dailyQuota - state.ingestedToday);
    const limit =
      requestedCount !== undefined
        ? Math.min(Math.max(1, requestedCount), 200)
        : remainingDaily;

    if (limit <= 0) {
      return {
        processed: 0,
        added: 0,
        failed: 0,
        skippedReason: `Cuota diaria de ${state.dailyQuota} fármacos completada hoy (${state.lastRunDate}).`,
        status: await getExpansionProgramStatus(),
      };
    }

    let pendingItems = await pharmacologyStore.getPendingExpansionItems(limit);
    if (pendingItems.length === 0) {
      await discoverSourceCatalog();
      pendingItems = await pharmacologyStore.getPendingExpansionItems(limit);
    }

    if (pendingItems.length === 0) {
      return {
        processed: 0,
        added: 0,
        failed: 0,
        skippedReason: 'Todos los fármacos descubiertos en las fuentes ya han sido capturados.',
        status: await getExpansionProgramStatus(),
      };
    }

    const firstPass = await processExpansionSlice({
      items: pendingItems,
      today,
      initialAdded: 0,
      initialFailed: 0,
      initialProcessedNames: [],
      dailyQuota: state.dailyQuota,
      ingestedTodayStart: state.ingestedToday,
      maxWaitMs: options?.maxHttpWaitMs,
    });

    const remainingItems = pendingItems.slice(firstPass.stoppedAtIndex);
    if (remainingItems.length > 0) {
      handedOffToBackground = true;
      void (async () => {
        try {
          const rest = await processExpansionSlice({
            items: remainingItems,
            today,
            initialAdded: firstPass.added,
            initialFailed: firstPass.failed,
            initialProcessedNames: firstPass.processedNames,
            dailyQuota: state.dailyQuota,
            ingestedTodayStart: firstPass.ingestedToday,
          });
          const audit: SyncAuditEntry = {
            id: `audit-exp-${Date.now()}`,
            source: 'Auto-Expansión Diaria (RxNorm + openFDA + DailyMed + MedlinePlus)',
            queryTerm: `Lote diario (${pendingItems.length} procesados · meta ${state.dailyQuota}/día)`,
            recordsAdded: rest.added,
            recordsUpdated: 0,
            status: rest.added > 0 ? (rest.failed > 0 ? 'partial' : 'completed') : 'error',
            notes:
              rest.processedNames.length > 0
                ? `Incorporados: ${rest.processedNames.slice(0, 8).join(', ')}${rest.processedNames.length > 8 ? '...' : ''}.`
                : 'Sin nuevos ingresos en este lote; revisa conectividad con fuentes públicas.',
            executedAt: new Date().toISOString(),
          };
          await pharmacologyStore.addSyncAudit(audit);
        } catch (bgErr) {
          console.warn('FarmaCore background expansion batch error:', bgErr);
        } finally {
          isRunningNow = false;
        }
      })();

      return {
        processed: firstPass.processed,
        added: firstPass.added,
        failed: firstPass.failed,
        continuedInBackground: true,
        remainingQueued: remainingItems.length,
        status: await getExpansionProgramStatus(),
      };
    }

    const audit: SyncAuditEntry = {
      id: `audit-exp-${Date.now()}`,
      source: 'Auto-Expansión Diaria (RxNorm + openFDA + DailyMed + MedlinePlus)',
      queryTerm: `Lote diario (${pendingItems.length} procesados · meta ${state.dailyQuota}/día)`,
      recordsAdded: firstPass.added,
      recordsUpdated: 0,
      status: firstPass.added > 0 ? (firstPass.failed > 0 ? 'partial' : 'completed') : 'error',
      notes:
        firstPass.processedNames.length > 0
          ? `Incorporados: ${firstPass.processedNames.slice(0, 8).join(', ')}${firstPass.processedNames.length > 8 ? '...' : ''}.`
          : 'Sin nuevos ingresos en este lote; revisa conectividad con fuentes públicas.',
      executedAt: new Date().toISOString(),
    };
    await pharmacologyStore.addSyncAudit(audit);

    return {
      processed: firstPass.processed,
      added: firstPass.added,
      failed: firstPass.failed,
      continuedInBackground: false,
      status: await getExpansionProgramStatus(),
    };
  } finally {
    if (!handedOffToBackground) {
      isRunningNow = false;
    }
  }
}

export async function refreshStaleMedications(limit = 5): Promise<number> {
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const stale = await pharmacologyStore.getStaleMedications(sevenDaysMs, limit);
  let refreshed = 0;

  for (const med of stale) {
    try {
      const { updated, audit, digitizationLog } = await refreshExistingMedicationFromLiveSources(med);
      await pharmacologyStore.upsertMedication(updated);
      await pharmacologyStore.addSyncAudit(audit);
      if (digitizationLog) {
        await pharmacologyStore.addDigitizationLog(digitizationLog);
      }
      refreshed += 1;
      await sleep(900);
    } catch {
      // Ignore single-item transient errors
    }
  }

  if (refreshed > 0) {
    await pharmacologyStore.updateExpansionState({
      lastRefreshAt: new Date().toISOString(),
    });
  }
  return refreshed;
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;

export function startExpansionScheduler(): void {
  if (schedulerTimer) return;

  const runCycle = async () => {
    try {
      const status = await getExpansionProgramStatus();
      if (!status.autoEnabled) return;

      if (!status.lastDiscoveryAt && status.queueCounts.totalDiscovered === 0) {
        await discoverSourceCatalog();
      }

      if (status.ingestedToday < status.dailyQuota && !isRunningNow) {
        await runDailyExpansionBatch();
      }

      await refreshStaleMedications(3);
    } catch (err) {
      console.warn(
        'FarmaCore Expansion Scheduler:',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  // Delayed initial background tick so server boot & immediate user queries remain fast
  const initialTimeout = setTimeout(() => {
    void runCycle();
  }, 45_000);
  initialTimeout.unref();

  const THIRTY_MIN_MS = 30 * 60 * 1000;
  schedulerTimer = setInterval(() => {
    void runCycle();
  }, THIRTY_MIN_MS);
  schedulerTimer.unref();
}
