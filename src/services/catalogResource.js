import { canCacheRead, readCacheRevision } from '../api';
import {
  isNetworkError,
  normalizeItems,
  OFFLINE_CATALOG_PAYLOAD,
  requestAvailable,
} from './moduleApi';
import { crudSyncResourceForRoutes } from './crudSyncDomain';
import { readSyncIdentity, requestSynchronizedCollection } from './syncManager';
import { stableCatalogPayload } from '../utils/catalogCollection';

const DEFAULT_CATALOG_TTL_MS = 5 * 60_000;
const catalogCache = new Map();
const MAX_CATALOG_ENTRIES = 32;
let revision = 0;

function abortError() {
  const error = new Error('La solicitud fue cancelada.');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function routeKey(routes) {
  return (Array.isArray(routes) ? routes : [routes]).join('|');
}

function normalized(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function matchesActive(row, expected) {
  if (expected === undefined) return true;
  const rawActive = row?.Activo;
  const active = rawActive === undefined || rawActive === null || rawActive === ''
    ? (String(row?.Estado || 'ACTIVO').toUpperCase() !== 'INACTIVO')
    : rawActive;
  return String(active).toLowerCase() === String(expected).toLowerCase()
    && String(row?.Estado || 'ACTIVO').toUpperCase() !== 'INACTIVO';
}

function filterOfflineCatalog(response, payload = {}) {
  const query = normalized(payload.search || payload.q);
  const typeId = String(payload.tipoDispositivoId || payload.TipoDispositivoID || '').trim();
  const manufacturerId = String(payload.fabricanteId || payload.FabricanteID || '').trim();
  const clientId = String(payload.clienteId || payload.ClienteID || '').trim();
  const locationId = String(payload.ubicacionId || payload.UbicacionID || '').trim();

  let items = normalizeItems(response).filter((row) => {
    if (!matchesActive(row, payload.activo)) return false;
    if (typeId && String(row.TipoDispositivoID || row.tipoDispositivoId || '') !== typeId) return false;
    if (manufacturerId && String(row.FabricanteID || row.fabricanteId || '') !== manufacturerId) return false;
    if (clientId && String(row.ClienteID || row.clienteId || '') !== clientId) return false;
    if (locationId && String(row.UbicacionID || row.ubicacionId || '') !== locationId) return false;
    if (query && !normalized(Object.values(row || {}).join(' ')).includes(query)) return false;
    return true;
  });

  const page = Math.max(1, Number(payload.page || 1));
  const pageSize = Math.max(1, Number(payload.pageSize || items.length || 1));
  const total = items.length;
  items = items.slice((page - 1) * pageSize, page * pageSize);
  return { items, total, page, pageSize };
}

function normalizedCatalogResponse(response, payload = {}) {
  const items = normalizeItems(response);
  return {
    items,
    total: Number.isFinite(Number(response?.total)) ? Number(response.total) : items.length,
    page: Number(response?.page || payload.page || 1),
    pageSize: Number(response?.pageSize || payload.pageSize || items.length || 0),
  };
}

export function catalogRequestKey({ routes, payload = {}, sessionToken = '' }) {
  return `${String(sessionToken || '')}::${routeKey(routes)}::${stableCatalogPayload(payload)}`;
}

export function clearCatalogResourceCache(predicate = null) {
  revision++;
  if (typeof predicate !== 'function') {
    catalogCache.clear();
    return;
  }
  for (const [key, entry] of catalogCache.entries()) {
    if (predicate(entry, key)) catalogCache.delete(key);
  }
}

export async function loadCatalogResource({
  routes,
  payload = {},
  sessionToken = '',
  signal,
  force = false,
  ttlMs = DEFAULT_CATALOG_TTL_MS,
}) {
  if (signal?.aborted) throw abortError();
  const resource = crudSyncResourceForRoutes(routes);
  const syncIdentity = resource ? readSyncIdentity(sessionToken) : null;

  const access = readCacheRevision();
  const generation = revision;
  const candidates = Array.isArray(routes) ? routes : [routes];
  const useMemory = !syncIdentity && candidates.every(route => canCacheRead(route, payload, sessionToken));
  const key = useMemory ? catalogRequestKey({ routes, payload, sessionToken }) : null;
  const cached = key && catalogCache.get(key);
  // The in-memory TTL remains for resources that are not yet incremental.
  // Incremental client/catalog resources always consult syncManager so their
  // persistent IndexedDB snapshot can receive remote deltas before the TTL
  // would otherwise expire.
  if (!force && cached && cached.access === access && Date.now() - cached.at < ttlMs) return cached.value;

  const options = { signal };
  let response;
  try {
    response = syncIdentity
      ? await requestSynchronizedCollection(routes, payload, sessionToken, {
        resource,
        userId: syncIdentity.userId,
        permissions: syncIdentity.permissions,
        signal,
        forceSync: force,
      })
      : await requestAvailable(routes, payload, sessionToken, options);
  } catch (error) {
    const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (!browserOffline && !isNetworkError(error)) throw error;
    const master = await requestAvailable(
      routes,
      OFFLINE_CATALOG_PAYLOAD,
      sessionToken,
      options,
    );
    response = filterOfflineCatalog(master, payload);
  }
  if (signal?.aborted) throw abortError();

  const value = normalizedCatalogResponse(response, payload);
  if (access !== readCacheRevision()) throw abortError();
  if (key && generation === revision) {
    catalogCache.delete(key);
    catalogCache.set(key, { at: Date.now(), value, routes, payload, access });
    if (catalogCache.size > MAX_CATALOG_ENTRIES) catalogCache.delete(catalogCache.keys().next().value);
  }
  return value;
}
