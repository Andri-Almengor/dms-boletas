import { requestTimeoutMs, withRequestDeadline } from './services/requestPolicy';
import { isOfflineModeEnabled } from './services/offlineMode';
import { beginMediaUpload } from './services/mediaActivity';
import {
  createAbortError,
  createUnknownResultError,
  isAbortError,
  isNetworkError,
  throwIfAborted,
} from './services/requestErrors';
import {
  markBackendReady,
  markBackendUnavailable,
  waitForBackendReady,
} from './services/backendAvailability';
import { createLocalId } from './utils/localId';

const APPS_SCRIPT_FALLBACK = 'https://script.google.com/macros/s/AKfycbzGZuFbXWJn3y4hbfSGRFeaJfWufu2xaDnoAb9dFZl4DklRXiuFU9-GSb-q2hnY7O6pmQ/exec';
const SAME_ORIGIN_NODE_API = '/api/action';
const READ_CACHE_MS = 15_000;
const READ_STALE_MS = 5 * 60_000;
const MAX_RECENT_READS = 120;
const TRANSIENT_BACKEND_STATUSES = new Set([502, 503, 504]);
const TRANSIENT_RETRY_DELAYS_MS = [700, 1500, 2800];
const pendingReads = new Map();
const recentReads = new Map();
// Limit retained response text (UTF-16 code units), in addition to entry count.
const MAX_READ_CHARS = 4 * 1024 * 1024;
let accessRevision = 0;
let clientMutationRevision = Date.now() * 1000;

export const API_URL = String(
  import.meta.env.VITE_API_URL
  || (import.meta.env.PROD ? SAME_ORIGIN_NODE_API : APPS_SCRIPT_FALLBACK),
).trim();

function isAppsScriptUrl(value) {
  return /^https:\/\/script\.google\.com\//i.test(String(value || ''));
}

function isReplaySafeAiRoute(route) {
  const value = String(route || '').trim().toLowerCase();
  return [
    'ai.technicalrewrite',
    'gemini.technicalrewrite',
    'boletas.ai.rewrite',
    'ai.knowledgerewrite',
    'gemini.knowledgerewrite',
    'knowledge.ai.rewrite',
    'baseconocimientos.ai.rewrite',
  ].includes(value);
}

function isReadRoute(route) {
  const value = String(route || '').toLowerCase();
  return value === 'sync.delta'
    || value === 'auth.me'
    || value === 'config.get'
    || value === 'app.config.get'
    || value.endsWith('.list')
    || value.endsWith('.get')
    || value.endsWith('.config');
}

// Keep the transport's retry classification independent of the storage policy.
function isConfigOperation(route, payload) {
  return /^(app\.)?config\.get$/i.test(route)
    && String(payload?.operation || payload?.operacion || 'GET').trim().toUpperCase() !== 'GET';
}

export function readCacheRevision() {
  return accessRevision;
}

export function canCacheRead(route, payload, sessionToken, options = {}) {
  if (!sessionToken || options.cache === 'no-store' || !isReadRoute(route) || isConfigOperation(route, payload)) return false;
  if (/^(auth|sync|passwordVault|credenciales|assistant|asistente|ai|gemini)\.|\.(media|public|publica|clientLink|enlace|signature|firma)\./i.test(route)) return false;
  return !Object.keys(payload || {}).some(key => /token|password|secret|signedUrl|grant/i.test(key));
}

function isMediaUploadRoute(route) {
  const value = String(route || '').trim().toLowerCase();
  if (!value) return false;
  const mediaRoute = ['evidence', 'evidencia', 'images', 'imagenes', 'signature', 'firma', 'attachments', 'adjuntos']
    .some((token) => value.includes(token));
  const uploadAction = ['upload', 'subir', 'subirlote', '.init', '.iniciar', '.chunk', '.bloque']
    .some((token) => value.includes(token));
  return mediaRoute && uploadAction;
}

function nextClientMutationRevision() {
  const clock = Date.now() * 1000;
  clientMutationRevision = Math.max(clientMutationRevision + 1, clock);
  return clientMutationRevision;
}

function preparePayload(route, payload) {
  const value = String(route || '').toLowerCase();
  const target = payload && typeof payload === 'object' ? payload : {};
  // El sobre AI es mixto. Mantener su payload histórico sin añadir campos
  // reservados para escrituras normales; la operación AI usa operationId.
  const assistantRoute = ['assistant.chat', 'asistente.chat'].includes(value);
  if (!isReadRoute(route) && !assistantRoute && !target.__clientRequestId) {
    target.__clientRequestId = createLocalId('req');
  }
  if (value === 'boletas.autosave' && !Number(target.__clientRevision || 0)) {
    target.__clientRevision = nextClientMutationRevision();
  }

  const isTicketCreate = value === 'boletas.create' || value === 'tickets.create';
  if (!isTicketCreate || target.boletaUid || target.BoletaUID) return target;
  const uid = createLocalId('boleta');
  target.boletaUid = uid;
  target.BoletaUID = uid;
  return target;
}

function stableValue(value) {
  if (typeof value?.toJSON === 'function') return stableValue(value.toJSON());
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((result, key) => {
      result[key] = stableValue(value[key]);
      return result;
    }, Object.create(null));
  }
  return value;
}

// Only exact aliases registered to the same backend handler and permission.
// Never merge operational/admin lists or alias fallbacks that change semantics.
const READ_ALIASES = new Map([
  ['tickets.list', 'boletas.list'], ['tickets.get', 'boletas.get'],
  ['mantenimientos.list', 'maintenance.list'], ['mantenimientos.get', 'maintenance.get'],
  ['clientes.list', 'clients.list'], ['clientes.get', 'clients.get'],
  ['agendas.list', 'agenda.list'], ['agendas.get', 'agenda.get'],
  ['app.config.get', 'config.get'],
]);

function requestKey(route, payload, sessionToken) {
  return JSON.stringify([accessRevision, sessionToken, READ_ALIASES.get(route) || route, stableValue(payload || {})]);
}

function wait(milliseconds, signal) {
  if (!signal) return new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds));
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    function abort() {
      globalThis.clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason || createAbortError());
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function transientError(error) {
  return isNetworkError(error);
}

function onlineRequiredError(originalError = null) {
  const error = new Error('El servidor se está reconectando. Intente nuevamente en unos segundos. El modo sin conexión está desactivado en este dispositivo.');
  error.name = 'Error';
  error.code = 'ONLINE_REQUIRED';
  error.status = Number(originalError?.status || 0);
  error.retryable = false;
  error.cause = originalError || undefined;
  return error;
}

function isSheetsQuotaError(error) {
  return Number(error?.status || 0) === 429
    || String(error?.code || '').toUpperCase() === 'SHEETS_QUOTA_EXCEEDED';
}

function responseHeader(response, name) {
  try { return String(response?.headers?.get?.(name) || '').trim(); } catch { return ''; }
}

function invalidResponseError(response) {
  const status = Number(response?.status || 0);
  const appRequestId = responseHeader(response, 'x-request-id');
  const backendReached = Boolean(appRequestId);
  // DMS siempre agrega X-Request-ID en sus respuestas, incluso para errores de
  // concurrencia y rate limit. Un 429 no-JSON sin ese header proviene de una
  // capa anterior a Express (edge/proxy), por lo que la acción no fue aceptada
  // por el backend y puede reintentarse con backoff sin confundirla con cuota
  // de Sheets o RATE_LIMITED propios de la aplicación.
  const edgeThrottled = status === 429 && !backendReached;
  const temporary = TRANSIENT_BACKEND_STATUSES.has(status) || edgeThrottled;
  const error = new Error(edgeThrottled
    ? 'El servidor está recibiendo demasiadas solicitudes temporalmente. La aplicación reintentará la conexión.'
    : temporary && backendReached
      ? `El backend está respondiendo, pero no pudo procesar temporalmente la solicitud (${status}).`
      : temporary
        ? `El servidor se está reiniciando temporalmente (${status}). La aplicación reintentará la conexión.`
        : `El backend respondió con un formato inválido (${status}).`);
  error.name = temporary ? 'NetworkError' : 'Error';
  error.code = edgeThrottled
    ? 'BACKEND_EDGE_THROTTLED'
    : temporary
      ? 'BACKEND_TEMPORARILY_UNAVAILABLE'
      : 'INVALID_BACKEND_RESPONSE';
  error.status = status;
  error.requestId = appRequestId;
  error.backendReached = backendReached;
  error.retryAfterSeconds = Number(responseHeader(response, 'retry-after') || 0);
  error.retryable = temporary;
  return error;
}

function retryDelayMs(error, attempt) {
  const fallback = Number(TRANSIENT_RETRY_DELAYS_MS[attempt] || 0);
  const retryAfter = Math.max(0, Number(error?.retryAfterSeconds || 0) * 1000);
  // Un pequeño jitter evita que varias pestañas/técnicos vuelvan a golpear el
  // edge exactamente al mismo tiempo cuando Render recupera la instancia.
  return Math.max(fallback, retryAfter) + Math.floor(Math.random() * 250);
}

function mutationCanReplayAfterUnknown(route, payload = {}) {
  const value = String(route || '').trim().toLowerCase();
  const has = (...keys) => keys.some((key) => String(payload?.[key] || '').trim());

  if (['boletas.create', 'tickets.create'].includes(value)) {
    return has('boletaUid', 'BoletaUID');
  }
  if (['boletas.evidence.upload', 'tickets.evidence.upload'].includes(value)) {
    return has('evidenciaId', 'EvidenciaID');
  }
  if (['maintenance.create', 'mantenimientos.create'].includes(value)) {
    return has('maintenanceId', 'MantenimientoID');
  }
  if (['maintenance.devices.create', 'mantenimientos.dispositivos.create'].includes(value)) {
    return has('deviceId', 'EvidenciaMantenimientoID');
  }
  if (['maintenance.images.upload', 'mantenimientos.imagenes.upload'].includes(value)) {
    return has('imageId', 'FotoDispositivoID');
  }
  return false;
}

async function performRequest(route, payload, sessionToken, { signal, entry } = {}) {
  if (!API_URL) throw new Error('Falta configurar VITE_API_URL.');
  throwIfAborted(signal);
  const requestPayload = preparePayload(route, payload || {});

  const response = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': isAppsScriptUrl(API_URL)
        ? 'text/plain;charset=utf-8'
        : 'application/json;charset=utf-8',
      // Sugerencia de admisión HTTP únicamente, nunca permiso ni ruta autoritativa.
      // No añade cabeceras de Node al endpoint de Apps Script heredado.
      ...(!isAppsScriptUrl(API_URL) && (
        (['assistant.chat', 'asistente.chat'].includes(String(route || '').trim().toLowerCase())
          && !['operation.status', 'attachment.init', 'attachment.chunk'].includes(
            String(requestPayload.assistantAction || '').trim().toLowerCase()))
        || isReplaySafeAiRoute(route)
      ) ? { 'X-DMS-Workload': 'assistant' } : {}),
    },
    body: JSON.stringify({ route, payload: requestPayload, sessionToken }),
    signal,
  });

  const appRequestId = responseHeader(response, 'x-request-id');
  // Una respuesta con el identificador de DMS demuestra que Node/Express está
  // atendiendo, incluso si la acción devuelve 401/429/503 por una regla propia.
  if (response.ok || appRequestId) markBackendReady();

  const responseText = await response.text();
  if (entry) entry.chars = responseText.length;
  let result;
  try {
    result = responseText ? JSON.parse(responseText) : null;
  } catch {
    throw invalidResponseError(response);
  }

  if (!result || typeof result !== 'object') throw invalidResponseError(response);

  if (!response.ok || !result.ok) {
    const temporary = TRANSIENT_BACKEND_STATUSES.has(response.status);
    const error = new Error(result?.error?.message || `Error de comunicación con el backend (${response.status}).`);
    error.name = temporary ? 'NetworkError' : 'Error';
    error.code = result?.error?.code || (temporary ? 'BACKEND_TEMPORARILY_UNAVAILABLE' : 'API_ERROR');
    error.details = result?.error?.details || null;
    error.status = response.status;
    error.requestId = appRequestId;
    error.backendReached = Boolean(appRequestId);
    error.retryAfterSeconds = Number(response.headers.get('retry-after') || error.details?.retryAfterSeconds || 0);
    error.retryable = temporary;
    throw error;
  }

  markBackendReady();
  return result.data;
}

function isAssistantStatusLookup(route, payload = {}) {
  return ['assistant.chat', 'asistente.chat'].includes(String(route || '').trim().toLowerCase())
    && String(payload?.assistantAction || '').trim().toLowerCase() === 'operation.status';
}

function performRequestWithRetry(route, payload, sessionToken, { signal, entry } = {}) {
  // operation.status es una lectura idempotente de PostgreSQL: responde aun
  // cuando Gemini esté ocupado, sin usar el presupuesto de un chat de 240 s.
  const timeout = isAssistantStatusLookup(route, payload) ? 90_000 : requestTimeoutMs(route);
  return withRequestDeadline(route, signal,
    (deadlineSignal) => retryRequest(route, payload, sessionToken, deadlineSignal, entry), timeout);
}

async function retryRequest(route, payload, sessionToken, signal, entry) {
  throwIfAborted(signal);
  if (typeof navigator !== 'undefined' && navigator.onLine === false && !isOfflineModeEnabled()) {
    throw onlineRequiredError();
  }

  const read = isReadRoute(route) && !isConfigOperation(route, payload);
  const replaySafeAi = isReplaySafeAiRoute(route);
  const retrySafe = read || replaySafeAi || isAssistantStatusLookup(route, payload);
  let lastError;
  for (let attempt = 0; attempt <= TRANSIENT_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await performRequest(route, payload, sessionToken, { signal, entry });
    } catch (error) {
      if (isAbortError(error)) throw error;
      lastError = error;
      const backendReached = error?.backendReached === true;
      // Si DMS ya respondió que Gemini agotó sus modelos/presupuesto, repetir
      // automáticamente toda la cadena solo alarga la espera. Sí reintentamos
      // errores de transporte/edge donde el backend no llegó a procesar la IA.
      const code = String(error?.code || '').toUpperCase();
      const assistantRoute = ['assistant.chat', 'asistente.chat'].includes(String(route || '').toLowerCase());
      const modelFailure = /^(GEMINI_|MODEL_|AI_GEMINI_|AI_AGENT_TOTAL_TIMEOUT|AI_IMAGE_UNAVAILABLE|AI_ATTACHMENTS_UNAVAILABLE)/.test(code);
      const terminalAiFailure = (replaySafeAi || assistantRoute) && backendReached && modelFailure;
      const retryable = transientError(error) && !terminalAiFailure;
      const safeMutationRetry = !read
        && code === 'BACKEND_EDGE_THROTTLED'
        && !backendReached;
      // Un rechazo estructurado antes de ejecutar (cola llena, asistente
      // inactivo o falla explícita de Gemini) no es un COMMIT incierto.
      const confirmedAssistantRejection = assistantRoute && backendReached
        && (modelFailure || ['AI_CHAT_DISABLED', 'AI_RATE_LIMIT', 'SERVER_BUSY', 'SERVER_BUSY_TIMEOUT'].includes(code));
      const ambiguousMutation = !retrySafe
        && !safeMutationRetry
        && !confirmedAssistantRejection
        && (retryable || Number(error?.status || 0) >= 500);

      // Una pérdida de transporte después de enviar una escritura no demuestra
      // que el servidor haya fallado. No repetimos esa mutación a ciegas. Solo
      // permitimos que la cola offline reconcilie automáticamente operaciones
      // que ya tienen una identidad natural y deduplicación de backend.
      if (ambiguousMutation) {
        if (retryable && !backendReached) markBackendUnavailable(error);
        throw createUnknownResultError(error, {
          clientRequestId: payload?.__clientRequestId,
          queueOffline: isOfflineModeEnabled() && mutationCanReplayAfterUnknown(route, payload),
        });
      }

      const shouldRetry = retrySafe ? retryable : safeMutationRetry;
      if (shouldRetry && !backendReached) markBackendUnavailable(error);
      if (!shouldRetry || attempt === TRANSIENT_RETRY_DELAYS_MS.length) {
        if (retrySafe) {
          if (retryable && !backendReached && !isOfflineModeEnabled()) throw onlineRequiredError(error);
        }
        throw error;
      }
      await wait(retryDelayMs(error, attempt), signal);
      // Si Node realmente no respondió, esperamos a que /api/health confirme
      // recuperación. Si DMS respondió con X-Request-ID, basta el backoff: no
      // convertimos saturación interna en una falsa caída global del backend.
      if (!backendReached) await waitForBackendReady(signal);
    }
  }
  throw lastError;
}

function writeFamilies(route) {
  const value = String(route || '').toLowerCase();
  if (/^(agenda|agendas)\./.test(value)) return ['agenda', 'boletas', 'tickets', 'assistant', 'asistente'];
  if (/^inventory\./.test(value)) return ['inventory', 'maintenance', 'mantenimientos'];
  if (/(maintenance|mantenimientos)/.test(value)) return ['inventory', 'tickets', 'boletas', 'maintenance', 'mantenimientos', 'metricas.mantenimientos', 'metrics.maintenance', 'assistant', 'asistente'];
  if (/(boletas|tickets)/.test(value)) return ['agenda', 'inventory', 'boletas', 'tickets', 'metricas.boletas', 'metrics.tickets', 'survey', 'encuesta', 'assistant', 'asistente'];
  if (/(clients|clientes|clientlocations|equipmentlocations|ubicaciones|contacts|contactos)/.test(value)) return ['agenda', 'inventory', 'clientlocations', 'equipmentlocations', 'clients', 'clientes', 'ubicaciones', 'contacts', 'contactos', 'maintenance', 'mantenimientos', 'boletas', 'tickets', 'assistant', 'asistente'];
  if (/(catalog|categor|deviceTypes|tiposDispositivo|manufacturers|fabricantes|models|modelos|failureTypes|tiposFalla)/i.test(value)) return ['catalog', 'categor', 'devicetypes', 'tiposdispositivo', 'manufacturers', 'fabricantes', 'models', 'modelos', 'failuretypes', 'tiposfalla', 'maintenance', 'mantenimientos', 'assistant', 'asistente'];
  if (/(knowledge|conocimiento|tutorial)/.test(value)) return ['knowledge', 'conocimiento', 'tutorial', 'assistant', 'asistente'];
  if (/(users|usuarios|roles|permissions|permisos|auth)/.test(value)) return ['*'];
  return [value.split('.')[0]];
}

export function clearReadCache() {
  accessRevision++;
  recentReads.clear();
  for (const entry of pendingReads.values()) entry.controller.abort();
  pendingReads.clear();
}

function invalidateRelatedReads(route) {
  const families = writeFamilies(route);
  if (families.includes('*')) return clearReadCache();
  for (const cache of [recentReads, pendingReads]) {
    for (const [key, entry] of cache) {
      const name = entry.route.toLowerCase();
      if (families.some(family => family && name.includes(family))) {
        cache.delete(key);
        entry.controller?.abort();
      }
    }
  }
}

function pruneRecentReads(now) {
  let chars = 0;
  // Map insertion order is LRU. Hits move to the end.
  for (const [key, entry] of recentReads) {
    if (entry.staleUntil <= now) recentReads.delete(key);
    else chars += entry.chars;
  }
  for (const [key, entry] of recentReads) {
    if (recentReads.size <= MAX_RECENT_READS && chars <= MAX_READ_CHARS) break;
    recentReads.delete(key);
    chars -= entry.chars;
  }
}

function notifyWriteComplete(route, payload, data) {
  try {
    const value = String(route || '').toLowerCase();
    const detail = {
      route: String(route || ''),
      clientId: String(payload?.ClienteID || payload?.clienteId || data?.ClienteID || data?.clienteId || ''),
      locationId: String(payload?.UbicacionID || payload?.ubicacionId || data?.UbicacionID || data?.ubicacionId || ''),
      equipmentLocationId: String(payload?.UbicacionEquipoID || payload?.ubicacionEquipoId || data?.UbicacionEquipoID || data?.ubicacionEquipoId || ''),
      contactId: String(payload?.ContactoID || payload?.contactoId || data?.ContactoID || data?.contactoId || ''),
    };
    globalThis.dispatchEvent?.(new CustomEvent('dms-api-write-complete', { detail }));
    if (/(clients|clientes|clientlocations|ubicacionescliente|equipmentlocations|ubicacionesequipo|contacts|contactos)/.test(value)) {
      globalThis.dispatchEvent?.(new CustomEvent('dms-client-relations-updated', { detail }));
    }
  } catch {
    // La sincronización visual es complementaria; nunca debe cancelar la escritura confirmada.
  }
}

function notifyDegradedMode(route, error) {
  try {
    globalThis.dispatchEvent?.(new CustomEvent('dms-sheets-degraded', {
      detail: {
        route,
        message: 'Se muestran datos recientes guardados mientras Google Sheets recupera disponibilidad.',
        retryAfterSeconds: error?.retryAfterSeconds || error?.details?.retryAfterSeconds || 60,
      },
    }));
  } catch {
    // La notificación visual es opcional; nunca debe bloquear la lectura.
  }
}

async function executeRead(route, payload, sessionToken, key, entry) {
  const { signal } = entry.controller;
  try {
    const data = await performRequestWithRetry(route, payload, sessionToken, { signal, entry });
    throwIfAborted(signal);
    if (pendingReads.get(key) !== entry) throw createAbortError();
    if (entry.chars <= MAX_READ_CHARS) {
      const savedAt = Date.now();
      recentReads.set(key, {
        route,
        data,
        expiresAt: savedAt + READ_CACHE_MS,
        staleUntil: savedAt + READ_STALE_MS,
        chars: entry.chars,
      });
      pruneRecentReads(savedAt);
    }
    return data;
  } catch (error) {
    if (isAbortError(error)) throw error;
    throwIfAborted(signal);
    const stale = recentReads.get(key);
    if (pendingReads.get(key) === entry && isSheetsQuotaError(error) && stale && stale.staleUntil > Date.now()) {
      notifyDegradedMode(route, error);
      return stale.data;
    }
    throw error;
  }
}

// As in mediaPreviewQueue, each caller owns a subscription. The last
// cancellation detaches the entry synchronously, before React can remount.
function subscribeRead(key, entry, signal) {
  entry.consumers++;
  return new Promise((resolve, reject) => {
    let done = false;
    function finish(settle, value) {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', abort);
      entry.consumers--;
      settle(value);
    }
    function abort() {
      finish(reject, signal.reason || createAbortError());
      if (!entry.consumers && pendingReads.get(key) === entry) {
        pendingReads.delete(key);
        entry.controller.abort();
      }
    }
    signal?.addEventListener('abort', abort, { once: true });
    entry.promise.then(value => finish(resolve, value), error => finish(reject, error));
    if (signal?.aborted) abort();
  });
}

export async function apiRequest(route, payload = {}, sessionToken = '', options = {}) {
  try {
    return await request(route, payload, sessionToken, options);
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) clearReadCache();
    throw error;
  }
}

async function request(route, payload, sessionToken, options) {
  const signal = options?.signal;
  throwIfAborted(signal);

  // Cursor probes and authoritative snapshots must never use the short/stale
  // response cache: its content could predate the cursor captured by sync.
  if (isConfigOperation(route, payload)) {
    // config.get also carries explicit SAVE, TEST and BACKUP commands.
    // Preserve its envelope and never coalesce or replay those operations.
    try {
      return await performRequestWithRetry(route, payload, sessionToken, { signal });
    } finally {
      invalidateRelatedReads('config.update');
    }
  }
  if (isReadRoute(route) && !canCacheRead(route, payload, sessionToken, options)) {
    return performRequestWithRetry(route, payload, sessionToken, { signal });
  }

  // Las rutas de IA son idempotentes y reintentables, pero no se almacenan
  // en la caché de lecturas: cada pulsación explícita debe poder pedir una
  // nueva redacción sin invalidar colecciones operativas.
  if (isReplaySafeAiRoute(route)) {
    return performRequestWithRetry(route, payload, sessionToken, { signal });
  }

  // assistant.chat transporta consultas y PREPARE/COMMIT: sin caché ni reintentos
  // automáticos, pero tampoco invalida todas las lecturas como una escritura común.
  if (['assistant.chat', 'asistente.chat'].includes(String(route || '').toLowerCase())) {
    return performRequestWithRetry(route, payload, sessionToken, { signal });
  }

  if (!isReadRoute(route)) {
    const releaseMedia = isMediaUploadRoute(route) ? beginMediaUpload() : null;
    try {
      const chunk = /^(?:boletas\.evidence\.large\.chunk|tickets\.evidence\.large\.chunk|maintenance\.images\.large\.chunk|mantenimientos\.imagenes\.grande\.bloque)$/.test(route);
      if (!chunk) invalidateRelatedReads(route);
      const data = await performRequestWithRetry(route, payload, sessionToken, { signal });
      // Reads started during a mutation cannot populate the next generation.
      if (!chunk || data?.complete !== false) invalidateRelatedReads(route);
      notifyWriteComplete(route, payload, data);
      return data;
    } finally {
      releaseMedia?.();
    }
  }

  const key = requestKey(route, payload, sessionToken);
  const cached = recentReads.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    recentReads.delete(key);
    recentReads.set(key, cached);
    return cached.data;
  }
  let entry = pendingReads.get(key);
  if (!entry) {
    entry = { route, consumers: 0, controller: new AbortController() };
    pendingReads.set(key, entry);
    entry.promise = executeRead(route, payload, sessionToken, key, entry).finally(() => {
      if (pendingReads.get(key) === entry) pendingReads.delete(key);
    });
  }
  return subscribeRead(key, entry, signal);
}
