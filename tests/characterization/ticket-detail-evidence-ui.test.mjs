import test from 'node:test';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const source = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8');

test('el detalle conserva acciones independientes para foto, video, archivo y selección múltiple', () => {
  const detail = source('src/pages/tickets/TicketDetailPage.jsx');
  const bridge = source('src/components/forms/TicketEvidenceMultiSelectBridge.jsx');

  assert.match(detail, /Tomar foto/);
  assert.match(detail, /Grabar video/);
  assert.match(detail, /Seleccionar archivo/);
  assert.match(bridge, /Seleccionar varios archivos/);
  assert.match(bridge, /data\.dmsMultiEvidenceSelect|dataset\.dmsMultiEvidenceSelect/);
  assert.doesNotMatch(bridge, /actionButtons\[[0-9]+\]/);
  assert.doesNotMatch(bridge, /innerHTML\s*=\s*['"]<span[^;]+Seleccionar varios archivos[^;]+selectButton/);
});

test('la selección múltiple reutiliza la política de medios y el uploader por lotes', () => {
  const bridge = source('src/components/forms/TicketEvidenceMultiSelectBridge.jsx');

  assert.match(
    bridge,
    /prepareEvidenceFiles\(files, \{[\s\S]*allowDocuments: true,[\s\S]*maxVideoBytes: TICKET_EVIDENCE_VIDEO_MAX_BYTES,[\s\S]*\}\)/,
  );
  assert.match(bridge, /sourceFileInput/);
  assert.match(bridge, /multiFileInput/);
  assert.match(bridge, /originalSubmit\.hidden = hasMultipleSelection/);
  assert.match(bridge, /multiUpload\.hidden = !hasMultipleSelection/);
  assert.match(bridge, /uploadTicketEvidenceItems/);
  assert.match(bridge, /failedItems/);
  assert.match(bridge, /onProgress/);
  assert.match(bridge, /evidenceName\(prepared, index, items\.length, baseName\)/);
});

test('el formulario de evidencias mantiene contrato responsive y modo oscuro', () => {
  const detailStyles = source('src/styles/ticket-detail-enhancements.css');
  const multiStyles = source('src/styles/ticket-evidence-multi.css');

  assert.match(detailStyles, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(detailStyles, /min-height: 48px/);
  assert.match(detailStyles, /\.ticket-detail-evidence-form > \.info-box/);
  assert.match(detailStyles, /@media \(max-width: 560px\)/);
  assert.match(detailStyles, /\.ticket-detail-capture-actions \{\s*grid-template-columns: 1fr;/s);
  assert.match(multiStyles, /background: var\(--surface\)/);
  assert.match(multiStyles, /color: var\(--text\)/);
  assert.match(multiStyles, /ticket-detail-multi-upload-button\[hidden\]/);
  assert.match(multiStyles, /overflow-wrap: anywhere/);
});


test('la firma guardada se muestra completa sin el recorte cuadrado de las evidencias', () => {
  const detailStyles = source('src/styles/ticket-detail-enhancements.css');

  assert.match(detailStyles, /\.signature-display \.media-preview-button img/);
  assert.match(detailStyles, /aspect-ratio: auto/);
  assert.match(detailStyles, /object-fit: contain/);
  assert.match(detailStyles, /object-position: center/);
  assert.match(detailStyles, /max-width: 100%/);
  assert.match(detailStyles, /max-height: 145px/);
});

test('eliminar evidencia envía el ID seleccionado y solo actualiza la vista tras éxito', async () => {
  const detail = source('src/pages/tickets/TicketDetailPage.jsx');
  const handler = detail.match(/  async function deleteEvidence\(item\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(handler, 'debe existir el handler real de eliminación');

  for (const scenario of [
    { item: { EvidenciaID: 'ev-1' }, id: 'ev-1' },
    { item: { id: 'ev-2' }, id: 'ev-2' },
    { item: { EvidenciaID: 'ev-3' }, id: 'ev-3', fail: true },
    { item: { EvidenciaID: 'ev-4' }, id: 'ev-4', cancel: true },
  ]) {
    const calls = [];
    const removed = [];
    const errors = [];
    const notices = [];
    const processing = [];
    const routes = ['boletas.evidence.delete', 'tickets.evidence.delete'];
    const deleteEvidence = runInNewContext(`(${handler})`, {
      window: { confirm: () => !scenario.cancel },
      setProcessing: (value) => processing.push(value),
      setError: (value) => errors.push(value),
      pick: (item, keys) => keys.map((key) => item[key]).find(Boolean),
      MODULE_ROUTES: { tickets: { evidenceDelete: routes } },
      sessionToken: 'test-session',
      requestAvailable: async (route, payload, token) => {
        calls.push({ route, payload: { ...payload }, token });
        assert.deepEqual(removed, [], 'no eliminar antes de confirmar la solicitud');
        if (scenario.fail) throw new Error('Error de prueba');
      },
      removeEvidence: (id) => removed.push(id),
      setNotice: (message) => notices.push(message),
    });

    await deleteEvidence(scenario.item);

    assert.deepEqual(calls, scenario.cancel ? [] : [
      { route: routes, payload: { evidenciaId: scenario.id }, token: 'test-session' },
    ]);
    assert.deepEqual(removed, scenario.fail || scenario.cancel ? [] : [scenario.id]);
    assert.deepEqual(errors, scenario.cancel ? [] : scenario.fail ? ['', 'Error de prueba'] : ['']);
    assert.deepEqual(processing, scenario.cancel ? [] : [true, false]);
    assert.equal(notices.length, scenario.fail || scenario.cancel ? 0 : 1);
  }
});
