export interface SafeJsonResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T & { message?: string };
}

export async function safeParseJsonResponse<T = Record<string, unknown>>(
  res: Response
): Promise<SafeJsonResult<T>> {
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    return {
      ok: false,
      status: res.status,
      data: {
        message: `No se pudo leer la respuesta del servidor (HTTP ${res.status}).`,
      } as T & { message?: string },
    };
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      status: res.status,
      data: {
        message: `El servidor respondió vacío (HTTP ${res.status}).`,
      } as T & { message?: string },
    };
  }

  if (trimmed.startsWith('<') || /^<!doctype\s+html/i.test(trimmed)) {
    let message: string;
    if (res.status === 413) {
      message =
        'El archivo supera el límite de tamaño aceptado por el proxy o servidor. Intenta con un PDF más liviano o pega el texto oficial.';
    } else if (res.status === 502 || res.status === 503 || res.status === 504) {
      message = `El servidor o proxy tardó demasiado o está reiniciándose (HTTP ${res.status}). Vuelve a intentarlo en unos segundos.`;
    } else {
      message = `El servidor o proxy devolvió HTML en lugar de JSON (HTTP ${res.status}). Si el servidor se reinició o la operación tardó demasiado, recarga la página o intenta de nuevo.`;
    }

    return {
      ok: false,
      status: res.status,
      data: { message } as T & { message?: string },
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as T & { message?: string };
    return {
      ok: res.ok,
      status: res.status,
      data: parsed,
    };
  } catch {
    return {
      ok: false,
      status: res.status,
      data: {
        message: `Respuesta no válida del servidor (HTTP ${res.status}): ${trimmed.slice(0, 160)}`,
      } as T & { message?: string },
    };
  }
}
