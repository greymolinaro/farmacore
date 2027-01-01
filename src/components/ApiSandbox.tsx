import { useState } from 'react';
import { Copy, ExternalLink, KeyRound, Play, Plus, Trash2 } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { ApiClientRecord } from '../types/pharmacology.ts';
import { createApiClientInFirestore, revokeApiClientInFirestore } from '../lib/firestoreStore.ts';

interface Props {
  user: User | null;
  apiClients: ApiClientRecord[];
  onSignInRequest: () => void;
}

const PRESET_ENDPOINTS = [
  { label: 'Buscar Venezuela (ES)', method: 'GET', path: '/api/v1/medications?q=amoxicilina&country=VE&lang=es' },
  { label: 'Buscar Venezuela (EN)', method: 'GET', path: '/api/v1/medications?q=amoxicillin&country=VE&lang=en' },
  { label: 'Posología por Diagnóstico (Otitis, 5a, 18 kg)', method: 'GET', path: '/api/v1/medications/723/posology?weightKg=18&ageYears=5&diagnosis=otitis&lang=es' },
  { label: 'Bitácora Sin Discrepancias', method: 'GET', path: '/api/v1/digitization-logs?status=sin_discrepancias&limit=50' },
  { label: 'Interacciones y Contraindicaciones (Ibuprofeno)', method: 'GET', path: '/api/v1/medications/5640/interactions?lang=es' },
  { label: 'Estado Expansión (15 fármacos/día)', method: 'GET', path: '/api/v1/expansion/status' },
  { label: 'Captura Bilingüe por País (Metronidazole - ES)', method: 'POST', path: '/api/v1/medications/capture', body: '{"query": "metronidazole", "country": "ES"}' },
];

async function sha256Hex(raw: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function ApiSandbox({ user, apiClients, onSignInRequest }: Props) {
  const [method, setMethod] = useState<'GET' | 'POST'>('GET');
  const [endpoint, setEndpoint] = useState(PRESET_ENDPOINTS[2].path);
  const [requestBody, setRequestBody] = useState('{"query": "metronidazole"}');
  const [apiKeyInput, setApiKeyInput] = useState('fc_demo_clinical_read_2026');
  const [loading, setLoading] = useState(false);
  const [responseMeta, setResponseMeta] = useState<{ status: number; ms: number } | null>(null);
  const [responseJson, setResponseJson] = useState<string>('');

  // New API client creation state
  const [appName, setAppName] = useState('');
  const [organization, setOrganization] = useState('');
  const [creatingKey, setCreatingKey] = useState(false);
  const [newlyGeneratedKey, setNewlyGeneratedKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const runRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    const start = performance.now();
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (apiKeyInput.trim()) {
        headers['X-API-Key'] = apiKeyInput.trim();
      }
      if (method === 'POST') {
        headers['Content-Type'] = 'application/json';
      }

      const res = await fetch(endpoint, {
        method,
        headers,
        body: method === 'POST' ? requestBody : undefined,
      });
      const elapsed = Math.round(performance.now() - start);
      const text = await res.text();
      setResponseMeta({ status: res.status, ms: elapsed });
      try {
        setResponseJson(JSON.stringify(JSON.parse(text), null, 2));
      } catch {
        setResponseJson(text);
      }
    } catch (err) {
      setResponseMeta({ status: 0, ms: Math.round(performance.now() - start) });
      setResponseJson(String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleCreateApiClient = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !appName.trim() || !organization.trim()) return;
    setCreatingKey(true);
    try {
      const rawBytes = new Uint8Array(24);
      crypto.getRandomValues(rawBytes);
      const token =
        'fc_live_' +
        Array.from(rawBytes)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      const prefix = `${token.slice(0, 14)}...`;
      const apiKeyHash = await sha256Hex(token);
      const scopes = ['medications:read', 'posology:calc', 'interactions:read', 'sync:trigger'];

      await createApiClientInFirestore({
        ownerId: user.uid,
        appName: appName.trim(),
        organization: organization.trim(),
        apiKeyPrefix: prefix,
        apiKeyHash,
        scopes,
      });

      await fetch('/api/v1/clients/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKeyHash,
          prefix,
          appName: appName.trim(),
          organization: organization.trim(),
          scopes,
        }),
      });

      setNewlyGeneratedKey(token);
      setApiKeyInput(token);
      setAppName('');
      setOrganization('');
    } catch (err) {
      console.error('Error emitiendo API Key:', err);
    } finally {
      setCreatingKey(false);
    }
  };

  const handleRevokeClient = async (client: ApiClientRecord) => {
    try {
      await revokeApiClientInFirestore(client.id);
      await fetch('/api/v1/clients/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKeyHash: client.apiKeyHash }),
      });
    } catch (err) {
      console.error('Error revocando API Key:', err);
    }
  };

  const handleCopy = async (text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 1800);
  };

  return (
    <div className="space-y-8">
      {/* Live REST API Sandbox */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              Consola de Pruebas API REST v1 (Software Externo)
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              Prueba en tiempo real las respuestas JSON que consumen sistemas HIS, historia clínica electrónica (EMR) y módulos de farmacia.
            </p>
          </div>
          <a
            href="/api/v1/openapi.json"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-md hover:bg-slate-100 whitespace-nowrap shrink-0"
          >
            OpenAPI 3.1 JSON <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>

        {/* Presets */}
        <div className="mt-5 flex flex-wrap gap-2">
          {PRESET_ENDPOINTS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                setMethod(preset.method as 'GET' | 'POST');
                setEndpoint(preset.path);
                if (preset.body) setRequestBody(preset.body);
              }}
              className="px-2.5 py-1.5 text-xs bg-slate-100 hover:bg-slate-200 text-slate-700 rounded transition-colors whitespace-nowrap"
            >
              <span className="font-mono font-semibold text-blue-700 mr-1.5">{preset.method}</span>
              {preset.label}
            </button>
          ))}
        </div>

        <form onSubmit={runRequest} className="mt-5 space-y-3">
          <div className="grid grid-cols-1 lg:grid-cols-[110px_1fr_240px_130px] gap-2.5">
            <select
              value={method}
              onChange={(e) => setMethod(e.target.value as 'GET' | 'POST')}
              className="px-3 py-2 text-xs font-mono font-semibold bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
            </select>
            <input
              type="text"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              className="px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <input
              type="text"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="X-API-Key (opcional / sandbox)"
              className="px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              {loading ? 'Enviando...' : 'Ejecutar'}
            </button>
          </div>

          {method === 'POST' && (
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Cuerpo JSON (Request Body)
              </label>
              <textarea
                rows={2}
                value={requestBody}
                onChange={(e) => setRequestBody(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          )}
        </form>

        {responseMeta && (
          <div className="mt-5">
            <div className="flex items-center justify-between text-xs mb-2">
              <span className="font-mono tabular-nums text-slate-600">
                HTTP{' '}
                <strong
                  className={
                    responseMeta.status >= 200 && responseMeta.status < 300
                      ? 'text-emerald-700'
                      : 'text-rose-700'
                  }
                >
                  {responseMeta.status}
                </strong>{' '}
                · {responseMeta.ms} ms
              </span>
            </div>
            <pre className="p-4 bg-slate-900 text-slate-100 rounded-md text-xs font-mono overflow-x-auto max-h-96">
              {responseJson}
            </pre>
          </div>
        )}
      </div>

      {/* API Key Credential Management (Firestore Backed) */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-blue-600" />
              <h3 className="text-base font-semibold text-slate-900">
                Credenciales API para Aplicaciones Clínicas Externas
              </h3>
            </div>
            <p className="mt-1 text-xs text-slate-600">
              Clave sandbox disponible para pruebas inmediatas:{' '}
              <code className="font-mono text-slate-900 bg-slate-100 px-1.5 py-0.5 rounded">
                fc_demo_clinical_read_2026
              </code>
            </p>
          </div>
        </div>

        {!user ? (
          <div className="mt-5 p-4 bg-slate-50 border border-slate-200 rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="text-xs text-slate-600">
              Inicia sesión con tu cuenta de Google para generar, almacenar y revocar API Keys dedicadas para tus aplicaciones médicas.
            </p>
            <button
              type="button"
              onClick={onSignInRequest}
              className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              Iniciar sesión con Google
            </button>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <form onSubmit={handleCreateApiClient} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block text-xs text-slate-600 mb-1">Nombre del Software / HIS</label>
                <input
                  type="text"
                  required
                  value={appName}
                  onChange={(e) => setAppName(e.target.value)}
                  placeholder="Ej. Módulo Prescripción Pediátrica"
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-600 mb-1">Hospital / Institución</label>
                <input
                  type="text"
                  required
                  value={organization}
                  onChange={(e) => setOrganization(e.target.value)}
                  placeholder="Ej. Hospital Universitario Central"
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <button
                type="submit"
                disabled={creatingKey}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                {creatingKey ? 'Generando...' : 'Emitir API Key'}
              </button>
            </form>

            {newlyGeneratedKey && (
              <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-md">
                <p className="text-xs font-semibold text-emerald-900">
                  Credencial emitida (guárdala ahora, por seguridad solo almacenamos su hash SHA-256):
                </p>
                <div className="mt-2 flex items-center justify-between gap-2 bg-white border border-emerald-200 px-3 py-2 rounded">
                  <code className="text-xs font-mono text-slate-900 break-all">{newlyGeneratedKey}</code>
                  <button
                    type="button"
                    onClick={() => handleCopy(newlyGeneratedKey)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100 rounded shrink-0"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    {copiedKey ? 'Copiada' : 'Copiar'}
                  </button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Aplicación</th>
                    <th className="py-2.5 px-3 font-semibold">Institución</th>
                    <th className="py-2.5 px-3 font-semibold">Prefijo</th>
                    <th className="py-2.5 px-3 font-semibold">Estado</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Acción</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {apiClients.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        Aún no has emitido credenciales personalizadas. Utiliza el formulario superior para registrar tu software clínico.
                      </td>
                    </tr>
                  ) : (
                    apiClients.map((client) => (
                      <tr key={client.id} className="hover:bg-slate-50/60">
                        <td className="py-2.5 px-3 font-medium text-slate-900">{client.appName}</td>
                        <td className="py-2.5 px-3 text-slate-600">{client.organization}</td>
                        <td className="py-2.5 px-3 font-mono text-slate-700">{client.apiKeyPrefix}</td>
                        <td className="py-2.5 px-3">
                          <span
                            className={
                              client.status === 'active'
                                ? 'text-emerald-700 font-medium'
                                : 'text-slate-400 font-medium'
                            }
                          >
                            {client.status === 'active' ? '● Activa' : '✖ Revocada'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {client.status === 'active' && (
                            <button
                              type="button"
                              onClick={() => handleRevokeClient(client)}
                              className="inline-flex items-center gap-1 text-rose-600 hover:underline"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              Revocar
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
