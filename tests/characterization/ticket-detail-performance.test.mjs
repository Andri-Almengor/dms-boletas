import test from 'node:test';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  MEDIA_PREVIEW_QUEUE_POLICY,
  resetMediaPreviewQueueForTests,
  scheduleMediaPreview,
} from '../../src/services/mediaPreviewQueue.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const source = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8');

const mediaPreview = source('src/components/tickets/MediaPreview.jsx');
const ticketMediaSource = source('src/services/ticketMediaSource.js');
const mediaQueue = source('src/services/mediaPreviewQueue.js');
const mediaStream = source('backend/src/services/protected-media-stream.service.js');
const mediaPatch = source('backend/src/services/protected-media-stream.patch.js');
const detailPatch = source('backend/src/services/ticket-detail-read-optimization.patch.js');
const ticketMulti = source('backend/src/modules/ticket-multi.module.js');
const actionConcurrency = source('backend/src/services/action-concurrency.service.js');
const singleFlight = source('backend/src/services/action-single-flight.service.js');
const multiUpload = source('src/components/forms/TicketEvidenceMultiSelectBridge.jsx');
const detailPage = source('src/pages/tickets/TicketDetailPage.jsx');
const diagnostics = source('backend/src/core/runtime-diagnostics.js');
const observability = source('backend/src/services/performance-observability.service.js');
const concurrency = source('backend/src/middleware/concurrency.middleware.js');
const app = source('backend/src/app.js');

test('las evidencias protegidas no se descargan hasta acercarse al viewport', () => {
  assert.match(mediaPreview, /IntersectionObserver/);
  assert.match(mediaPreview, /rootMargin:\s*'300px 0px'/);
  assert.match(ticketMediaSource, /scheduleMediaPreview/);
  assert.match(ticketMediaSource, /requestTicketProtectedSource/);
  assert.match(mediaPreview, /AbortController/);
  assert.match(mediaPreview, /Reintentar/);
  assert.equal(MEDIA_PREVIEW_QUEUE_POLICY.maxConcurrent, 3);
  assert.match(mediaQueue, /priority/);
});

test('la cola de previews limita concurrencia y deduplica la misma evidencia', async () => {
  resetMediaPreviewQueueForTests();
  let active = 0;
  let peak = 0;
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const task = async () => {
    calls += 1;
    active += 1;
    peak = Math.max(peak, active);
    await gate;
    active -= 1;
    return calls;
  };

  const jobs = Array.from({ length: 8 }, (_, index) => scheduleMediaPreview(`e-${index}`, task));
  const duplicateA = scheduleMediaPreview('same', task);
  const duplicateB = scheduleMediaPreview('same', task);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 3);
  release();
  await Promise.all([...jobs, duplicateA, duplicateB]);
  assert.equal(calls, 9, 'dos consumidores de la misma evidencia deben compartir una carga');
  resetMediaPreviewQueueForTests();
});

test('media de boletas usa streaming HTTP y Range sin Buffer/base64 en el camino normal', () => {
  assert.match(mediaStream, /Readable\.fromWeb/);
  assert.match(mediaStream, /Range:\s*range/);
  assert.match(mediaStream, /Content-Range|content-range/i);
  assert.match(mediaStream, /Accept-Ranges/);
  assert.match(mediaStream, /stream\.pipe\(res\)/);
  assert.doesNotMatch(mediaStream, /downloadAsDataUrl|toString\(['"]base64['"]\)/);
  assert.match(mediaStream, /DRIVE_FILE_NOT_FOUND/);
  assert.match(mediaStream, /DRIVE_FILE_FORBIDDEN/);
  assert.match(mediaStream, /DRIVE_RATE_LIMITED/);
});

test('token temporal queda acotado a boleta evidencia usuario y sesión y expira', () => {
  for (const field of ['boletaUid', 'evidenceId', 'userId', 'sessionHash', 'exp']) {
    assert.match(mediaStream, new RegExp(`\\b${field}\\b`));
  }
  assert.match(mediaStream, /TOKEN_TTL_MS\s*=\s*10\s*\*\s*60\s*\*\s*1000/);
  assert.match(mediaStream, /MAX_ACTIVE_GRANTS\s*=\s*1_000/);
  assert.match(mediaStream, /timingSafeEqual/);
  assert.doesNotMatch(mediaStream, /permissions\.create|anyone/);
});

test('una evidencia debe validar pertenencia y acceso antes de emitir streamUrl', () => {
  const accessIndex = mediaPatch.indexOf('ticketAccessHandlers.assertTicketAccess(ctx, ticket)');
  const streamIndex = mediaPatch.indexOf("return ticketStreamResult(row, ticket, ctx, 'evidence')");
  assert.ok(accessIndex >= 0 && streamIndex > accessIndex, 'el acceso debe validarse antes de crear el stream');
  assert.match(mediaPatch, /requestedFileId[\s\S]+requestedFileId !== actualFileId/);
  assert.match(mediaPatch, /rowTicketId !== requestedTicketId/);
});

test('evidencia inexistente devuelve notFound antes de tocar propiedades de null', () => {
  const missingGuard = mediaPatch.indexOf("if (!row || !isActive(row)) throw notFound('La evidencia solicitada ya no está disponible.')");
  const propertyRead = mediaPatch.indexOf('const rowTicketId = clean(row.BoletaUID)');
  assert.ok(missingGuard >= 0 && propertyRead > missingGuard, 'el guard null debe ejecutarse antes de leer row.BoletaUID');
  assert.match(mediaPatch, /function isActive\(row\) \{\s*return Boolean\(row\)/);
  assert.match(mediaPatch, /function isVideo\(row\) \{\s*return Boolean\(row\)/);
});

test('streams de media conservan http-all y reservan capacidad foreground', () => {
  assert.match(concurrency, /name:\s*'http-media'/);
  assert.match(concurrency, /requestPath === '\/api\/media\/stream'/);
  assert.match(concurrency, /releaseMedia = await mediaRequests\.acquire/);
  assert.match(concurrency, /releaseAll = await allRequests\.acquire/);
  assert.match(concurrency, /foregroundReserve/);
});

test('media.get y sync.delta no compiten con finalizaciones en el carril pesado', () => {
  const readStart = actionConcurrency.indexOf('function isReadRoute');
  const heavyStart = actionConcurrency.indexOf('function isHeavyRoute');
  const busyStart = actionConcurrency.indexOf('function addBusyContext');
  assert.ok(readStart >= 0 && heavyStart > readStart && busyStart > heavyStart);
  const readClassifier = actionConcurrency.slice(readStart, heavyStart);
  const heavyClassifier = actionConcurrency.slice(heavyStart, busyStart);
  assert.match(readClassifier, /value === 'sync\.delta'/);
  assert.match(readClassifier, /\.media\.get/);
  assert.doesNotMatch(heavyClassifier, /\.media\.get/);
});

test('tickets.get evita el enriquecimiento base duplicado y conserva ambas validaciones de acceso', () => {
  assert.match(detailPatch, /__ticketDetailRow/);
  assert.match(detailPatch, /ticketAccessHandlers\.assertTicketAccess/);
  assert.match(detailPatch, /assertTicketPayloadAccess/);
  assert.match(detailPatch, /ticketMultiHandlers\.get/);
  assert.match(app, /ticket-detail-read-optimization\.patch/);
});

test('tickets.get obtiene la boleta por ID sin descargar la tabla completa', () => {
  assert.match(detailPatch, /findById\('Boletas', ticketId\)/);
  assert.doesNotMatch(detailPatch, /readTable\('Boletas'\)|snapshot\.read\('Boletas',\s*\{\s*force:\s*true\s*\}\)/);
  assert.match(detailPatch, /createTicketDetailSnapshot\(ticket\)/);
});

test('detalle con referencias completas no relee cuatro catálogos solo para confirmar etiquetas', () => {
  assert.match(ticketMulti, /function hasCompleteStoredCatalogReferences/);
  assert.match(ticketMulti, /if \(snapshot && hasCompleteStoredCatalogReferences\(ticket\)\) return ticket;/);
  assert.match(ticketMulti, /const normalized = await normalizeCatalogPayload\(ticket, snapshot\);/);
});

test('tickets.get tiene single-flight por boleta y sesión sin afectar candidatos de vinculación', () => {
  assert.match(singleFlight, /ticket-get:/);
  assert.match(singleFlight, /boletas\.get/);
  assert.match(singleFlight, /tickets\.get/);
  assert.match(singleFlight, /visitLinkCandidates === true/);
});

test('CRUD y carga múltiple de evidencias no recargan la SPA completa', () => {
  assert.doesNotMatch(multiUpload, /window\.location\.reload/);
  assert.match(multiUpload, /dms-ticket-evidence-uploaded/);
  assert.match(multiUpload, /uploadTicketEvidenceItems/);
  assert.match(multiUpload, /failedItems/);
  assert.match(detailPage, /patchEvidence\(result\)/);
  assert.match(detailPage, /removeEvidence\(evidenceId\)/);
});

test('errores lentos quedan atribuibles sin registrar payloads ni contenido de archivo', () => {
  assert.match(diagnostics, /message:\s*sanitizeText/);
  assert.match(diagnostics, /stack:\s*safeStack/);
  assert.match(diagnostics, /requestId/);
  assert.match(diagnostics, /phase/);
  assert.match(observability, /event\s*=\s*totalDurationMs > 10_000 \? 'very_slow_action'/);
  assert.match(observability, /totalDurationMs > 3_000 \? 'slow_action'/);
  assert.match(observability, /sheetsReadMs/);
  assert.match(observability, /sheetsQueueMs/);
  assert.match(observability, /driveMs/);
  assert.match(observability, /responseBytes/);
  assert.match(observability, /topActionsBySheetsReads/);
  assert.match(observability, /topTablesByApiCalls/);
});

test('una carga cancelada permite volver a solicitar inmediatamente la misma evidencia', async () => {
  const firstController = new AbortController();
  let finishFirst;
  const first = scheduleMediaPreview('cancelled-preview', () => new Promise((resolve) => {
    finishFirst = resolve;
  }), { signal: firstController.signal });
  await new Promise((resolve) => setImmediate(resolve));
  const aborted = assert.rejects(first, { name: 'AbortError' });
  firstController.abort();
  const second = scheduleMediaPreview('cancelled-preview', async () => 'nueva miniatura');
  finishFirst('anterior');
  await aborted;
  assert.equal(await second, 'nueva miniatura');
  await new Promise((resolve) => setImmediate(resolve));
});

test('galería larga reserva espacio, carga miniaturas solo al acercarse y no precarga originales al pasar el puntero', () => {
  assert.match(mediaPreview, /width: kind === 'evidence' \? TICKET_CARD_THUMBNAIL_WIDTH : 1200/);
  assert.match(mediaPreview, /\(nearViewport \|\| imageLoaded\) && !error/);
  assert.match(mediaPreview, /setNearViewport\(entries.some\(\(entry\) => entry.isIntersecting\)\)/);
  assert.match(mediaPreview, /return \(\) => controller.abort\(\)/);
  assert.match(mediaPreview, /phase === 'thumbnail'\) setPhase\('original'\)/);
  assert.doesNotMatch(mediaPreview, /onPointerEnter|onFocus=\{warmOriginal\}/);
  assert.match(source('src/styles/ticket-detail-enhancements.css'), /\.media-preview-host--image \{\s*aspect-ratio: 4 \/ 3/);
  assert.match(detailPage, /\{ \.\.\.entry, previewSource, fullSource \}/);
});

test('servicio de boleta separa miniatura y original, conserva URLs locales y renueva grants vencidos', async () => {
  const calls = [];
  let now = 1_000;
  const code = ticketMediaSource.replace(/^import .*;\n/gm, '').replace(/\bexport /g, '');
  const api = runInNewContext(`${code}\n;({ ticketMediaPreviewSource, requestTicketProtectedSource, TICKET_CARD_THUMBNAIL_WIDTH })`, {
    Date: { now: () => now },
    MODULE_ROUTES: { tickets: { mediaGet: ['boletas.media.get'] } },
    evidenceMediaKind: ({ mimeType }) => mimeType?.startsWith('image/') ? 'image' : 'video',
    scheduleMediaPreview: (_key, task) => task(undefined),
    requestAvailable: async (_routes, payload, token) => {
      calls.push({ ...payload, token });
      return { variant: payload.variant || 'original', streamUrl: '/api/media/stream?token=' + calls.length };
    },
  });
  const input = { boletaUid: 'b1', evidenceId: 'e1', fileId: 'f1', mimeType: 'image/jpeg', sessionToken: 'session-a' };
  assert.equal(api.ticketMediaPreviewSource({ ...input, width: api.TICKET_CARD_THUMBNAIL_WIDTH }), 'https://drive.google.com/thumbnail?id=f1&sz=w480');
  assert.equal(api.ticketMediaPreviewSource(input), 'https://drive.google.com/thumbnail?id=f1&sz=w1200');
  assert.equal(api.ticketMediaPreviewSource({ ...input, directUrl: 'blob:local' }), 'blob:local');
  assert.equal(api.ticketMediaPreviewSource({ ...input, mimeType: 'video/mp4' }), '');
  assert.equal(await api.requestTicketProtectedSource(input, { variant: 'thumbnail' }), '/api/media/stream?token=1');
  assert.equal(await api.requestTicketProtectedSource(input), '/api/media/stream?token=2');
  assert.equal(await api.requestTicketProtectedSource(input, { variant: 'thumbnail' }), '/api/media/stream?token=1');
  assert.equal(await api.requestTicketProtectedSource({ ...input, sessionToken: 'session-b' }, { variant: 'thumbnail' }), '/api/media/stream?token=3');
  assert.equal(calls[0].variant, 'thumbnail');
  assert.equal(calls[1].variant, undefined);
  now += 8 * 60 * 1000;
  assert.equal(await api.requestTicketProtectedSource(input, { variant: 'thumbnail' }), '/api/media/stream?token=4');
});

test('miniatura protegida usa metadata autorizada, nunca descarga el original ni sigue redirecciones no confiables', async () => {
  const helpers = mediaStream.slice(mediaStream.indexOf('function trustedThumbnailUrl'), mediaStream.indexOf('export async function streamProtectedMedia'));
  let metadata = { mimeType: 'image/jpeg', thumbnailLink: 'https://lh3.googleusercontent.com/drive-storage/photo' };
  const requests = [];
  let redirected = false;
  class AppError extends Error {
    constructor(code, message, status) { super(message); this.code = code; this.status = status; }
  }
  const result = { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/jpeg' }) };
  const fetchDriveThumbnail = runInNewContext(`${helpers}\nfetchDriveThumbnail`, {
    URL, AppError,
    clean: (value) => String(value ?? '').trim(),
    getDriveFile: async (fileId) => { assert.equal(fileId, 'file-1'); return metadata; },
    driveMediaError: (status) => new AppError('DRIVE_ERROR', 'Drive', status),
    fetch: async (url, options) => {
      requests.push(String(url));
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      assert.equal(options.redirect, 'manual');
      if (redirected) return { status: 302, headers: new Headers({ location: 'https://example.com/steal' }), body: { cancel: async () => {} } };
      return result;
    },
  });
  const signal = new AbortController().signal;
  assert.equal(await fetchDriveThumbnail({ fileId: 'file-1' }, 'test-token', signal), result);
  assert.deepEqual(requests, ['https://lh3.googleusercontent.com/drive-storage/photo']);
  metadata = { ...metadata, thumbnailLink: 'https://example.com/steal' };
  await assert.rejects(fetchDriveThumbnail({ fileId: 'file-1' }, 'test-token', signal), { code: 'MEDIA_THUMBNAIL_UNAVAILABLE' });
  assert.equal(requests.length, 1);
  metadata = { ...metadata, thumbnailLink: 'https://lh3.googleusercontent.com/photo' };
  redirected = true;
  await assert.rejects(fetchDriveThumbnail({ fileId: 'file-1' }, 'test-token', signal), { code: 'MEDIA_THUMBNAIL_UNAVAILABLE' });
  assert.equal(requests.length, 2, 'no reenviar el token a un host no autorizado');
  metadata = { mimeType: 'video/mp4', thumbnailLink: 'https://lh3.googleusercontent.com/video' };
  await assert.rejects(fetchDriveThumbnail({ fileId: 'file-1' }, 'test-token', signal), { code: 'MEDIA_THUMBNAIL_UNAVAILABLE' });
  assert.equal(requests.length, 2);
  assert.match(mediaPatch, /kind === 'evidence' && !isVideo\(row\) && ctx.payload\?\.variant === 'thumbnail'/);
  assert.match(mediaStream, /'disposition', 'fileName', 'variant'/);
  assert.match(mediaStream, /Cache-Control', 'private, no-store'/);
});
