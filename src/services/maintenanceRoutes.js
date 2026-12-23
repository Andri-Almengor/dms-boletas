import { MODULE_ROUTES } from './moduleApi';

// Preserve both report spellings without replacing the canonical registry
// (which also contains signatureReset).
const maintenance = MODULE_ROUTES.maintenance;
maintenance.reportSpreadsheet = maintenance.spreadsheetReport;
maintenance.reportSlides = maintenance.slidesReport;
