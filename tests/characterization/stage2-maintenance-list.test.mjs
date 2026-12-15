import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const source = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8');

import {
  addVisibleMaintenanceDeviceCounts,
  selectMaintenancePage,
} from '../../backend/src/services/maintenance-list-domain.js';

test('Etapa 2: cliente se filtra antes del slice y el total usa todo el conjunto filtrado', () => {
  const rows = [
    ...Array.from({ length: 45 }, (_, index) => ({ MantenimientoID: `acme-${index}`, Cliente: 'Acme', Estado: 'PENDIENTE', Fecha: `2026-08-${String((index % 28) + 1).padStart(2, '0')}`, Activo: true })),
    ...Array.from({ length: 45 }, (_, index) => ({ MantenimientoID: `beta-${index}`, Cliente: 'Beta', Estado: 'PENDIENTE', Fecha: `2026-07-${String((index % 28) + 1).padStart(2, '0')}`, Activo: true })),
  ];
  const result = selectMaintenancePage(rows, { activo: true, estado: 'PENDIENTE', cliente: 'Beta', page: 1, pageSize: 40, sortBy: 'Fecha', sortDir: 'desc' });
  assert.equal(result.total, 45);
  assert.equal(result.items.length, 40);
  assert.ok(result.items.every((row) => row.Cliente === 'Beta'));
});

test('Etapa 2: estado, fechas, búsqueda, orden y total se resuelven antes de paginar', () => {
  const rows = [
    { MantenimientoID: 'm1', Cliente: 'Beta', Estado: 'FINALIZADO', Fecha: '2026-08-03', Responsables: 'Supervisor Norte', TituloMantenimiento: 'Revisión', Activo: true },
    { MantenimientoID: 'm2', ClienteRef: 'Beta', Estado: 'FINALIZADA', Fecha: '2026-08-04', Responsable: 'Supervisor Sur', TituloMantenimiento: 'Revisión', Activo: true },
    { MantenimientoID: 'm3', Cliente: 'Beta', Estado: 'PENDIENTE', Fecha: '2026-08-05', Responsables: 'Supervisor Norte', TituloMantenimiento: 'Revisión', Activo: true },
    { MantenimientoID: 'm4', Cliente: 'Otro', Estado: 'FINALIZADO', Fecha: '2026-08-06', Responsables: 'Supervisor Norte', TituloMantenimiento: 'Revisión', Activo: true },
    { MantenimientoID: 'm5', Cliente: 'Beta', Estado: 'FINALIZADO', Fecha: '2026-07-31', Responsables: 'Supervisor Norte', TituloMantenimiento: 'Revisión', Activo: true },
  ];
  const result = selectMaintenancePage(rows, { activo: true, status: 'FINALIZADO', client: 'Beta', dateFrom: '2026-08-01', dateTo: '2026-08-31', search: 'supervisor', sortBy: 'Fecha', sortDir: 'desc', page: 2, pageSize: 1 });
  assert.equal(result.total, 2);
  assert.deepEqual(result.items.map((row) => row.MantenimientoID), ['m1']);
});

test('Etapa 2: el conteo recorre dispositivos una sola vez y cuenta solo IDs visibles', () => {
  const page = [{ MantenimientoID: 'm1' }, { MantenimientoID: 'm2' }];
  const rawDevices = [
    { MantenimientoRef: 'm1', Activo: true },
    { MantenimientoRef: 'm1', Activo: true },
    { MantenimientoRef: 'm2', Activo: true },
    { MantenimientoRef: 'm2', Activo: false },
    ...Array.from({ length: 100 }, () => ({ MantenimientoRef: 'hidden', Activo: true })),
  ];
  let iterations = 0;
  const devices = { *[Symbol.iterator]() { for (const device of rawDevices) { iterations += 1; yield device; } } };
  const result = addVisibleMaintenanceDeviceCounts(page, devices);
  assert.equal(iterations, rawDevices.length);
  assert.deepEqual(result.map((row) => row.DispositivosRegistrados), [2, 1]);
});


test('Etapa 2: la consulta PostgreSQL de mantenimientos normaliza FINALIZADO y FINALIZADA', () => {
  const module = source('backend/src/modules/maintenance-progress-chat.module.js');
  const queries = source('backend/src/infra/postgres.repository.queries.js');

  const listStart = module.indexOf("queryPage('Mantenimiento'");
  const listEnd = module.indexOf('});', listStart);
  const listQuery = module.slice(listStart, listEnd + 3);

  assert.ok(listStart >= 0);
  assert.match(listQuery, /statusNormalized:\s*true/);
  assert.match(queries, /normalizeStatusSql/);
  assert.match(
    queries,
    /maintenance\.homeSummary/,
  );
  assert.match(
    queries,
    /COUNT\(\*\) FILTER \(WHERE \$\{normalizeStatusSql\('"Estado"'\)\}='FINALIZADA'\)/,
  );
});

test('Listado reutiliza el cálculo visible del detalle para los esperados históricos', () => {
  const list = source('src/pages/maintenance/MaintenanceListPage.jsx');
  const summary = source('src/components/maintenance/MaintenanceDeviceProgressSummary.jsx');
  const counts = source('src/features/maintenance/maintenanceFormDomain.js');

  assert.match(list, /useMaintenanceDeviceCatalogData\(sessionToken, \{ resources: \['deviceTypes'\] \}\)/);
  assert.match(list, /buildDynamicMaintenanceCategories\(maintenanceCatalogs\.deviceTypes, \{ counts \}\)/);
  assert.match(list, /expectedMaintenanceTotalFromCategories\(/);
  assert.match(list, /expectedTotals\.get\(id\)/);
  assert.match(summary, /expectedMaintenanceTotalFromCategories\(categories, counts\)/);
  assert.match(counts, /export function expectedMaintenanceTotalFromCategories/);
});


test('el historial finalizado conserva registros históricos y pagina todos los resultados sin desactivados', () => {
  const rows = Array.from({ length: 127 }, (_, i) => ({
    MantenimientoID: 'M-' + i, Cliente: i % 2 ? 'Beta' : 'Acme',
    Estado: i % 2 ? ' FINALIZADA ' : 'FINALIZADO',
    Activo: i % 3 ? true : '', Fecha: '2026-01-01',
  }));
  rows.push({ MantenimientoID: 'deleted', Cliente: 'Beta', Estado: 'FINALIZADO', Activo: false });
  const result = [1, 2, 3, 4].map(page => selectMaintenancePage(rows, { activo: true, status: 'FINALIZADO', page, pageSize: 40, sortBy: 'Fecha', sortDir: 'desc' }));
  assert.ok(result.every(p => p.total === 127));
  assert.equal(new Set(result.flatMap(p => p.items.map(row => row.MantenimientoID))).size, 127);
  const filtered = selectMaintenancePage(rows, { activo: true, status: 'FINALIZADO', cliente: 'Beta', page: 2, pageSize: 40 });
  assert.equal(filtered.total, 63);
  assert.equal(filtered.items.length, 23);
});

test('PostgreSQL aplica cliente antes de calcular el total y paginar', () => {
  const sql = source('backend/src/infra/postgres.repository.queries.js');
  const page = sql.slice(sql.indexOf('export async function queryPage'), sql.indexOf('export async function queryPage') + 6500);
  assert.ok(page.indexOf('payload.cliente || payload.client') >= 0);
  assert.ok(page.indexOf('payload.cliente || payload.client') < page.indexOf('const where ='));
  assert.match(page, /NULLIF\(BTRIM\("Activo"\),''\)/);
});
