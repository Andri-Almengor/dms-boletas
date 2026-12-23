# Rendimiento y navegación móvil · 23 de diciembre de 2026

## Etapa 0. Alcance y reproducción

Base limpia `c80b7975e7e12f1bb965ac66382e2df17ff5fce3`. PR #405 y #406 fusionados, sin PR abiertos al iniciar. Se mantienen eliminación por ID y miniaturas protegidas de 480 px. No hay AGENTS.md ni directorio de ADR en esta revisión. Se aplican las instrucciones del proyecto, [flujos críticos](critical-flows.md), [permisos](permission-map.md) y [contrato incremental](../incremental-sync-route-inventory.md). Este documento amplía los informes previos de refactor.

Linux x86-64, 9 CPU lógicas visibles, Node 24.22.1, npm 11.21.3, PostgreSQL 17.12 local desechable. Inicio 15:01 de Costa Rica. Sin tráfico de negocio, integraciones externas ni despliegue. Desde un clon con historia completa, ejecutar `npm ci`, `npm --prefix backend ci`. Usar exclusivamente una base local nueva de pruebas, como en el workflow Stage 6, con TEST_DATABASE_URL y sin DATABASE_URL para las herramientas destructivas. Ejecutar migraciones y `npm --prefix backend run test:db`. Con las variables de prueba del workflow de caracterización ejecutar `npm run verify:stage0`. Para medir distribución ejecutar `npm run build && npm run baseline` sin NODE_ENV=test. La compilación de prueba introduce React de desarrollo.

Correr en orden con Node los scripts de scripts/ indicados abajo. Para reproducir la base usar el commit de instrumentación, que deja intacto el código operativo. Las comparaciones antiguas internas de los scripts usan otras revisiones históricas. Aquí se informa únicamente el lado vigente de cada medición. Dos calentamientos y 21 muestras, percentiles por rango más próximo, tiempos en ms. El script global fallaba al buscar filterRows en el archivo de compatibilidad de Sheets. Se importa la implementación PostgreSQL actual y se mantiene la verificación de equivalencia histórica.

### Coste en proceso · p50 / p95

`benchmark-critical-ticket-routes.mjs` y luego `benchmark-critical-ticket-pending.mjs`. El segundo sustituye Pendientes por administrador en 1.000 y 10.000. Los demás escenarios miden técnico asignado. Son fixtures JS de los handlers con dependencias sustituidas, sin latencia de red ni consultas SQL reales.

| Boletas | Inicio | Pendientes | Finalizadas | Detalle por UID |
|---:|---:|---:|---:|---:|
| 100 | 0.042 / 0.069 | 0.026 / 0.087 | 0.027 / 0.133 | 1.011 / 5.996 |
| 1000 | 0.239 / 0.347 | 0.278 / 0.502 | 0.342 / 0.698 | 2.761 / 8.535 |
| 10000 | 4.027 / 4.149 | 2.354 / 3.612 | 2.805 / 11.026 | 29.987 / 67.545 |

`benchmark-global-work.mjs` mide dos consumidores concurrentes con señales distintas, misma página, 50 filas y 5.000 de total declarado. El tercer acceso es una revisita. Se sustituye fetch por Response local. Los bytes son del JSON sin compresión, no del transporte HTTP. La búsqueda mide filterRows sobre arrays, no la ruta SQL de clientes.

- 21 pares, 42 solicitudes, 89166 bytes, 0.247 / 0.604 ms. 21 aciertos al volver, 0.012 / 0.021 ms.
- Filtro de 100 registros, 0.025 / 0.068 ms.
- Filtro de 1000 registros, 0.111 / 0.211 ms.
- Filtro de 5000 registros, 0.531 / 0.812 ms.
- Métricas de 10.000 boletas y 20.000 asignaciones, 47.701 / 72.130 ms.

### PostgreSQL · EXPLAIN (ANALYZE, BUFFERS)

`npm --prefix backend run db:benchmark` usa una transacción con rollback y SQL representativo. Se incluyen 1.000 boletas, 2.500 asignaciones, 3.000 evidencias, 250 mantenimientos, 1.000 equipos repartidos, 200 clientes, 300 agendas, 120 artículos y 200 casos. La fila de Agenda mide el SQL acotado del benchmark. El handler administrativo actual sigue leyendo el historial. Las filas son las emitidas por la raíz del plan. Ningún plan por sí solo justifica un índice nuevo.

| Escenario | p50 | p95 | Nodo p50 | Filas | Bloques hit / leídos |
|---|---:|---:|---|---:|---:|
| HOME | 0.286 | 0.45 | Aggregate | 1 | 40 / 0 |
| PENDIENTES | 0.052 | 0.086 | Limit | 100 | 102 / 0 |
| FINALIZADAS | 0.054 | 0.081 | Limit | 100 | 102 / 0 |
| DETALLE_BOLETA | 0.012 | 0.017 | Limit | 1 | 3 / 0 |
| DETALLE_ASIGNADOS | 0.018 | 0.027 | Bitmap Heap Scan | 3 | 5 / 0 |
| DETALLE_EVIDENCIAS | 0.022 | 0.028 | Sort | 3 | 5 / 0 |
| MANTENIMIENTOS | 0.045 | 0.148 | Limit | 100 | 6 / 0 |
| MANTENIMIENTO_DISPOSITIVOS | 0.017 | 0.022 | Bitmap Heap Scan | 4 | 6 / 0 |
| CLIENTES | 0.115 | 0.222 | Limit | 100 | 6 / 0 |
| AGENDA | 0.078 | 0.151 | Limit | 100 | 8 / 0 |
| KNOWLEDGE | 0.056 | 0.058 | Limit | 60 | 4 / 0 |
| CASES | 0.066 | 0.105 | Limit | 60 | 5 / 0 |

### Distribución, memoria y pruebas de partida

- Producción completa, 82 JS con 491.121 bytes gzip y 32 CSS con 119.896 bytes gzip. Los totales suman archivos individuales, no son el coste inicial.
- `low-memory-smoke.mjs` en base aislada, una ejecución. 61 consultas, 66 filas leídas, 101 ms de BD acumulados, 1 ms de espera, cero errores y cero llamadas operativas a Sheets. Máximo de heap usado 90.772.368 bytes y retardo máximo del event loop de 262,7 ms.
- `stress-stability.mjs` con 28 solicitudes y 40 health, máximo health 123 ms y p99 de event loop 21 ms. `benchmark-incremental-sync.mjs` completó 40 repeticiones por escenario. Su modelo de escrituras no mide IndexedDB real.
- Caracterización 915, backend 230, integración PostgreSQL 21, sin fallos. Se ejecutaron las 27 migraciones en la base temporal. El smoke requiere iniciar PostgreSQL en el mismo entorno del proceso.
- Recursos JS y CSS enlazados por index.html en bytes (sin comprimir / gzip / Brotli, Node y Python con valores predeterminados), 690886 / 188915 / 154496.

## Inventario de montaje

Aplicación compilada en producción, Chromium 158 sin SW, 390 × 844, sesión sintética con permisos administrativos excepto en login, endpoints interceptados, catálogos mínimos, sync.delta deshabilitado por el fixture, tiempo de observación de 620 ms tras load por URL. Las rutas dinámicas usan el ID demo. Se cuentan intentos de acción observados, incluso cancelados, sin health ni auth.me. Las rutas de formulario incompletas, enlaces públicos y estados vacíos no prueban una operación real. Un cero significa que no se observó una llamada de módulo dentro de esa ventana. Los resultados pueden variar por temporizadores, permisos, parámetros y caché. En la base se observan dos auth.me por arranque con sesión. El editor offline monta su propio AuthProvider desde maintenanceRoutes incluso cuando está cerrado.

Cada destino privado pasa por ProtectedRoute. Un grupo en mayúsculas remite a las alternativas de App.jsx y el permiso global administrativo conserva su semántica. Los componentes se cargan bajo demanda salvo LoginPage, el shell y las redirecciones. El retorno y la invalidación se detallan por familia después de la tabla.

| URL | Pantalla | Acceso UI | Acciones al montar | Nodos DOM |
|---|---|---|---|---:|
| `/login` | LoginPage | pública | 0 | 64 |
| `/caso/:token` | PublicCustomerCasePage | token | customerCases.public.get | 100 |
| `/encuesta/:token` | PublicSurveyPage | token | survey.public.get | 49 |
| `/firmar/:token` | PublicSignaturePage | token | ticket.signature.public.get | 49 |
| `/` | HomePage | sesión | sync.delta ×2, boletas.list, maintenance.list | 157 |
| `/asistente` | AssistantPage | sesión | 0 | 142 |
| `/agenda` | AgendaPage | sesión | users.assignment.list, config.get, sync.delta ×2, agenda.list | 317 |
| `/boletas/pendientes` | TicketListPage | BOLETAS_VER | sync.delta, boletas.list | 162 |
| `/boletas/finalizadas` | TicketListPage | BOLETAS_VER | sync.delta, boletas.list | 133 |
| `/boletas/nueva` | TicketFormPage | BOLETAS_CREAR | users.assignment.list, sync.delta ×6, clients.list, catalog.operational.categories.list, catalog.operational.failureTypes.list, catalog.operational.deviceTypes.list, catalog.operational.deviceManufacturers.list, catalog.operational.manufacturers.list, config.get | 159 |
| `/boletas/:boletaUid` | TicketDetailWithQuickEdit | BOLETAS_VER | boletas.get ×2, ticket.signature.link, sync.delta | 356 |
| `/boletas/:boletaUid/historial` | TicketHistoryPage | USUARIOS_GESTIONAR | boletas.history, boletas.get | 152 |
| `/boletas/:boletaUid/nueva-visita` | TicketRelatedVisitPage | BOLETAS_CREAR | boletas.get, catalog.operational.failureTypes.list, catalog.operational.deviceTypes.list, catalog.operational.manufacturers.list, catalog.operational.models.list, catalog.operational.deviceManufacturers.list, users.assignment.list, clientLocations.list | 287 |
| `/boletas/:boletaUid/editar` | TicketFormPage | BOLETAS_EDITAR | users.assignment.list, boletas.get, sync.delta ×6, catalog.operational.categories.list, clients.list, catalog.operational.failureTypes.list, catalog.operational.deviceTypes.list, catalog.operational.manufacturers.list, catalog.operational.deviceManufacturers.list, config.get, clients.relations.get | 159 |
| `/boletas/:boletaUid/editar-rapido/:section` | TicketQuickEditPage | BOLETAS_EDITAR | boletas.get ×3, clients.list, catalog.operational.categories.list, catalog.operational.failureTypes.list, catalog.operational.deviceTypes.list, catalog.operational.manufacturers.list, catalog.operational.models.list, catalog.operational.deviceManufacturers.list, users.assignment.list, clientLocations.list, contacts.list, ticket.signature.link, sync.delta | 368 |
| `/casos` | CustomerCasesPage | USUARIOS_GESTIONAR | sync.delta, customerCases.list | 184 |
| `/casos/:caseId` | CustomerCaseDetailPage | USUARIOS_GESTIONAR | users.assignment.list, sync.delta, customerCases.get | 208 |
| `/mantenimientos` | MaintenanceListPage | MAINTENANCE_VIEW | sync.delta ×2, catalog.operational.deviceTypes.list, maintenance.list | 169 |
| `/inventario` | ClientInventoryPage | MAINTENANCE_VIEW | inventory.clients.list | 133 |
| `/inventario/:clienteId` | ClientInventoryPage | MAINTENANCE_VIEW | inventory.devices.list | 133 |
| `/mantenimientos/nuevo` | MaintenanceFormPage | MAINTENANCE_CREATE | users.assignment.list, sync.delta ×2, clients.list, catalog.operational.deviceTypes.list | 170 |
| `/mantenimientos/:maintenanceId` | MaintenanceDetailPage | MAINTENANCE_VIEW | maintenance.get ×2, sync.delta ×3, catalog.operational.deviceTypes.list, maintenance.signature.link | 249 |
| `/mantenimientos/:maintenanceId/dispositivos/:deviceId` | MaintenanceProjectDeviceDetailPage | MAINTENANCE_VIEW | sync.delta, maintenance.get | 127 |
| `/mantenimientos/:maintenanceId/editar` | MaintenanceFormPage | MAINTENANCE_EDIT | maintenance.get ×2, users.assignment.list, sync.delta ×2, clients.list, catalog.operational.deviceTypes.list, clients.relations.get | 171 |
| `/conocimiento` | KnowledgeListPage | sesión | knowledge.categories.list, knowledge.list | 138 |
| `/conocimiento/nuevo` | KnowledgeEditorPage | KNOWLEDGE_CREATE | knowledge.categories.list | 242 |
| `/conocimiento/categorias` | KnowledgeCategoriesPage | CONOCIMIENTO_CATEGORIAS_GESTIONAR / USUARIOS_GESTIONAR | knowledge.categories.list | 136 |
| `/conocimiento/:tutorialId` | KnowledgeDetailPage | sesión | knowledge.get | 133 |
| `/conocimiento/:tutorialId/editar` | KnowledgeEditorPage | sesión | knowledge.categories.list, knowledge.get | 242 |
| `/clientes` | ClientsPage | CLIENTES_VER | clients.list | 146 |
| `/credenciales` | PasswordVaultPage | PASSWORD_VAULT_VIEW | passwordVault.dashboard.get | 151 |
| `/catalogos` | CatalogsPage | CATALOG_VIEW | catalog.operational.categories.list | 151 |
| `/catalogos/preguntas-mantenimiento` | MaintenanceQuestionsPage | CATALOG_VIEW | catalog.operational.deviceTypes.list, maintenance.questions.list | 135 |
| `/categorias` | → /catalogos | sesión | catalog.operational.categories.list | 151 |
| `/metricas` | MetricsPage | USUARIOS_GESTIONAR | 0 | 46 |
| `/dashboard` | → /metricas | sesión | 0 | 46 |
| `/administracion/notificaciones` | NotificationSettingsPage | USUARIOS_GESTIONAR | config.get ×3 | 286 |
| `/administracion/importar-boletas` | LegacyTicketsImportPage | USUARIOS_GESTIONAR | 0 | 134 |
| `/encuestas` | SurveysAdminPage | USUARIOS_GESTIONAR | survey.responses.list | 146 |
| `/encuestas/:encuestaId` | SurveyDetailPage | USUARIOS_GESTIONAR | survey.responses.get | 118 |
| `/cambiar-contrasena` | ChangePasswordPage | sesión | 0 | 149 |
| `/mas` | MorePage | sesión | config.get | 376 |
| `/mas/contenido-offline` | OfflineContentPage | sesión | 0 | 128 |
| `/mas/finalizaciones-mantenimiento` | MaintenanceFinalizationsPage | USUARIOS_GESTIONAR | maintenance.list | 154 |
| `/usuarios` | UsersPage | USUARIOS_VER | roles.list, users.list | 133 |
| `/usuarios/nuevo` | UserFormPage | USUARIOS_GESTIONAR | roles.list | 145 |
| `/usuarios/:usuarioId` | UserDetailPage | USUARIOS_VER | roles.list, users.get | 155 |
| `/usuarios/:usuarioId/editar` | UserFormPage | USUARIOS_GESTIONAR | roles.list, users.get | 150 |
| `/*` | → / | sesión | sync.delta ×2, boletas.list, maintenance.list | 157 |

## Contratos por familia y trabajo pendiente

El arranque importa maintenanceRoutes, operationalRoutes, operationalCreateRoutes y clientAdminRoutes en ese orden. La primera reemplaza el registro de mantenimiento y omite signatureReset. Las dos siguientes anteponen aliases operativos, y la cuarta amplía bajas. No se pueden equiparar automáticamente usuarios asignables y administrativos. El servidor importa los parches desde app.js antes de resolver action-router. Hay 39 archivos patch en servicios, no todos son imports directos. El despacho pasa por concurrencia, single-flight y el adaptador incremental, salvo rutas especiales de bóveda y agente. La autorización se vuelve a evaluar en servidor.

| Familia | Camino de retorno, datos y control | Hallazgo y siguiente comprobación |
|---|---|---|
| Inicio, boletas | requestSynchronizedCollection → ticket-multi / ticket-access y visibilidad → queryTicketPage. Snapshot y delta ticket, resumen con fallback. | TicketCard compartida. Verificar filtros grandes y regreso al mismo punto. |
| Detalle y edición | ticketDetailResource, patch ticket-detail-read-optimization, UID, asignación, historial administrativo. Los cambios deben alcanzar listas, resumen y detalle. | La visita y edición rápida piden catálogos de varias secciones. Separar por consumo después de validar dependencias y recuperación. |
| Medios y firma | mediaPreviewQueue, protected-media-stream, SignaturePad y permisos del propietario. El original y PDF se piden por acción. | Probar 50 y 100 fotos y cancelación. No cachear concesiones en respuestas genéricas. |
| Mantenimiento | maintenance-progress-chat, queryPage y queryMaintenanceHomeSummary, delta maintenance y detalle por ID. | La ruta de un equipo consulta maintenance.get. Falta medir detalle individual y dispositivo anterior/siguiente con 1.000 equipos y borrador. |
| Clientes y catálogos | catalogResource → crudSyncDomain, crudHandlers → queryPage, client-relations. Permiso por alias y relación. | Separar RAM de snapshot. Mantener orden y altas operativas. Verificar opciones posteriores a la primera página. |
| Agenda | agenda-query-optimization, asignación por usuario y queryAgendaTickets. Delta agenda. | readTable de Agendas para administrador. Medir límites mensuales sin truncar historial. |
| Inventario | client-inventory, clientes, equipos y detalle separados. Generar y vincular requieren gestión. | Revisar historial y cambio rápido de cliente, invalidar tras vincular. |
| Casos y encuestas | customer-case-query-optimization reconcilia y usa queryCustomerCasePage, delta de casos. survey.module lee tablas para respuestas. | Probar cierres e históricos y evitar persistencia de enlaces públicos. |
| Conocimiento | knowledge-long-content, queryKnowledgeArticlePage y lotes por artículo. CRUD incremental. | Comprobar HTML grande y adjuntos reales en pruebas aisladas. |
| Métricas | tabs lazy, metrics-assigned-hours y metrics-dynamic-maintenance-counts, datos derivados online. | Hay lecturas completas. Con fuentes externas bloqueadas el import CSS de Sora provoca error de precarga y recuperación en /metricas y /dashboard. Los nodos registrados en ambas son de recuperación. |
| Asistente, bóveda | dispatch especializado, permisos, confirmaciones y auditoría. Nunca compartir respuestas sensibles. | El fixture de bóveda se corrigió para devolver clients, categories y credentials vacíos. Falta voz y concurrencia con autosave. |
| Usuarios, perfil | auth.service y users.module, safeUser, findById en detalle, readTable para lista. Cambios de seguridad invalidan vistas. | En Inicio, drawer y Más se deduce el rótulo del permiso administrativo, no del rol. Mantener Supervisor fuera de asignaciones. |
| Notificaciones, importación, finalizaciones | config.get y acciones administrativas, gestores offline y workers separados. | Se vieron tres config.get. No asumir equivalencia de argumentos. Sin envíos ni importación real. |
| PWA, Más y recuperación | offlineStoreCore, claves de scope, commits atómicos, guardas de actualización y cola. | Revisar bloqueo de actualización durante edición. Mantener restauración sin recarga manual. |

Se inspeccionaron entradas de rutas, lazy imports, servicios y tests. En el perfil simulado de 15 destinos × 7 anchos × 2 temas no hubo desborde horizontal de documento. Es una prueba de geometría con fuentes externas bloqueadas, no certifica iconos, legibilidad ni accesibilidad. El estado de error de métricas no valida su contenido. Faltan mediciones repetidas de navegación y retorno de cada pantalla, render con conexión lenta, tamaños de medios y formularios completos, arranque frío de Render, dispositivos reales, iOS/PWA, teclado virtual, lector de pantalla y métricas de campo. No se infieren LCP, INP, CLS ni latencias de producción de estos benchmarks. Etapas 1 a 17 sujetas a verificación separada.

## Etapa 1. Lecturas compartidas y arranque

| Medición | Base | Cambio |
|---|---:|---:|
| 21 pares de clients.list, solicitudes | 42 | 21 |
| JSON de respuesta acumulado, bytes | 89.166 | 44.583 |
| Pares en memoria, p50 / p95 ms | 0,247 / 0,604 | 0,170 / 0,453 |
| Revisitas, p50 / p95 ms | 0,012 / 0,021 | 0,009 / 0,031 |
| auth.me al ingresar con sesión | 2 | 1 |
| Entrada JS y CSS, gzip Node en bytes | 189.793 | 150.489 |
| Entrada JS y CSS, Brotli en bytes | 154.496 | 123.138 |
| Inicio → Pendientes, p50 / p95 ms | 47,1 / 64,5 | 32,6 / 48,2 |
| Pendientes → Inicio, p50 / p95 ms | 35,6 / 58,9 | 34,0 / 36,5 |
| Acciones en el recorrido caliente, p50 / p95 | 3 / 3 | 3 / 3 |

Contar archivos src y href de assets del HTML, comprimir cada uno con zlib.gzipSync y brotliCompressSync. La entrada baja al dividir el editor. El total JS gzip de todos los chunks pasó de 491.121 a 502.630 bytes en la medición intermedia, por los nuevos límites entre módulos y los controles de lectura. Los tiempos de navegador corresponden al build intermedio con el editor separado. Misma sesión y entorno de la matriz, una boleta sintética, dos vueltas de calentamiento y 21 medidas en cada compilación. Activar cada enlace inferior con click(), esperar la primera .ticket-card en .ticket-list-page o .page--home y el siguiente animation frame. Esperar 180 ms entre vueltas. Persisten tres sondeos de delta en el fixture. Otra corrida con esperas externas de Playwright dio p95 de 199 ms en Pendientes. El reloj de automatización y la carga del host varían, no se atribuye una aceleración general a esta muestra.

### Cambios y garantías

- api.js y moduleApi.js comparten la política de caché. Cada suscriptor puede retirarse y el último cancela la red. Una respuesta anterior no retira una nueva petición. Identidad por token en RAM, revisión, alias comprobado y argumentos ordenados. Las escrituras invalidan familias relacionadas al empezar y al confirmar. Un bloque intermedio no confirma evidencia. La caché corta conserva TTL, 120 entradas y un límite agregado de 4.194.304 unidades UTF-16 de respuesta, no una estimación del heap.
- AuthContext invalida la RAM al cambiar acceso, salir o recibir la señal de seguridad. syncManager evita repetir 401/403, validación y abortos con otra lectura. Se conserva la compatibilidad con servidores sin sync.delta. No se comparte auth.me, no-store, bóveda, medios, IA, firma o enlaces públicos. Las operaciones de prueba, respaldo y actualización de config.get se distinguen del GET. No se hicieron envíos.
- catalogResource conserva hasta 32 entradas sin duplicar snapshots incrementales. offlineStore y offlineStoreCore usan rangos de claves en las actualizaciones de moduleApi, maintenanceFinalization y ticketVisitOfflineSync. Se incluyen claves anteriores de sesión y el ámbito confirmado por syncManager. Se mantienen la versión 3, cola, borradores, escritura durable, cursor, generación y commits atómicos. No se adelanta la confirmación de persistencia ni se precargan catálogos adicionales.
- maintenanceRoutes conserva los aliases de informes sin sobrescribir el registro completo ni perder signatureReset. AppShell recibe el evento de maintenanceDeviceCreatedFeedback. El editor conserva el portal sobre body, usa la sesión principal y se incluye en OfflineMaintenanceRouteBundle al activar modo offline. En Chromium se abrió desde el evento con una instantánea sintética. No se guardó información real.
- Se ampliaron las pruebas de data-client, sync-cache-transaction y offline-maintenance-navigation. Se actualizaron contratos de fuente que exigían la antigua bifurcación sin signal, una segunda raíz React y la llamada a cola sin contexto. Las pruebas de sesión simulan ahora la invalidación y comprueban el cierre por 401. Se conservan modo y horario de finalización.

Límites pendientes para resiliencia: la cola histórica no identifica de forma uniforme al propietario de cada operación. Los rangos de respuesta no sustituyen una prueba de cierre y cambio de usuario con operaciones antiguas pendientes. No se modificó su formato, no se migraron claves ni se eliminó trabajo local. Falta comprobar el ciclo completo de PWA instalada sin red.
