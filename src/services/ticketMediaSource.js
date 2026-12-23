import { MODULE_ROUTES, requestAvailable } from './moduleApi';
import { scheduleMediaPreview } from './mediaPreviewQueue';
import { evidenceMediaKind } from '../utils/evidenceMedia';

const protectedSourceCache = new Map();
const MAX_CACHED_SOURCES = 150;
const SOURCE_TTL_MS = 8 * 60 * 1000; // menor que los 10 min del permiso de streaming
export const TICKET_CARD_THUMBNAIL_WIDTH = 480;

function clean(value = '') {
  return String(value || '').trim();
}

export function isProtectedGoogleMediaUrl(value = '') {
  return /(?:drive|docs)\.google\.com|googleusercontent\.com/i.test(clean(value));
}

export function canUseTicketMediaDirectly(value = '') {
  const url = clean(value);
  return Boolean(url) && !isProtectedGoogleMediaUrl(url);
}

export function ticketMediaRequestKey({
  boletaUid,
  evidenceId,
  fileId,
  kind = 'evidence',
  sessionToken = '',
  variant = 'original',
}) {
  return [sessionToken, boletaUid, evidenceId, fileId, kind, variant].map(clean).join(':');
}

export function ticketMediaPreviewSource({
  directUrl,
  fileId,
  mimeType,
  alt,
  mediaKind,
  kind = 'evidence',
  width = 1200,
}) {
  if (canUseTicketMediaDirectly(directUrl)) return clean(directUrl);
  const hint = clean(mediaKind).toLowerCase();
  const resolvedKind = hint.includes('video')
    ? 'video'
    : (hint.includes('imagen') || hint.includes('image'))
      ? 'image'
      : evidenceMediaKind({ mimeType, name: alt });
  if (resolvedKind !== 'image' || !fileId) return '';
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w${Math.min(1200, Math.max(160, Number(width) || 1200))}`;
}

export async function requestTicketProtectedSource({
  boletaUid,
  evidenceId,
  fileId,
  kind = 'evidence',
  sessionToken,
}, {
  signal,
  priority = 0,
  force = false,
  variant = 'original',
} = {}) {
  const key = ticketMediaRequestKey({ boletaUid, evidenceId, fileId, kind, sessionToken, variant });
  const cached = protectedSourceCache.get(key);
  if (!force && cached?.expiresAt > Date.now()) return cached.source;
  protectedSourceCache.delete(key);

  const data = await scheduleMediaPreview(
    key,
    (queueSignal) => requestAvailable(MODULE_ROUTES.tickets.mediaGet, {
      boletaUid,
      evidenciaId: evidenceId,
      EvidenciaID: evidenceId,
      fileId,
      kind,
      ...(variant === 'thumbnail' ? { variant } : {}),
    }, sessionToken, { signal: queueSignal }),
    { signal, priority },
  );

  if (variant === 'thumbnail' && data?.variant !== 'thumbnail') throw new Error('Miniatura protegida no disponible.');
  const resolved = data?.streamUrl || data?.dataUrl || data?.DataURL || data?.url || '';
  if (!resolved) {
    if (data?.missing) throw new Error(data?.message || 'El archivo no está disponible.');
    throw new Error('El backend no devolvió el contenido del archivo.');
  }
  // Never retain large inline files in the shared RAM cache.
  if (data?.streamUrl) {
    protectedSourceCache.set(key, { source: resolved, expiresAt: Date.now() + SOURCE_TTL_MS });
    while (protectedSourceCache.size > MAX_CACHED_SOURCES) protectedSourceCache.delete(protectedSourceCache.keys().next().value);
  }
  return resolved;
}

export function clearTicketProtectedSourceCache() {
  protectedSourceCache.clear();
}
