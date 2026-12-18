/**
 * Rudimentary Web UI server for the Spira Test Case Importer.
 *
 * Thin orchestration layer over the existing headless modules — it does NOT
 * reimplement pipeline logic. Each endpoint maps to a pipeline stage:
 *
 *   GET  /api/settings          current settings (API key masked)
 *   POST /api/settings          save settings
 *   POST /api/test-connection   authenticate + fetch metadata summary
 *   GET  /api/files             list uploaded sources in input/
 *   POST /api/upload            upload a file to input/
 *   POST /api/parse             parse + validate a Zephyr bundle, return a plan
 *   GET  /api/import            execute the import (SSE progress stream)
 *
 * The current UI targets the Zephyr bundle path end-to-end (deterministic, no
 * LLM review loop). Excel import is surfaced as "coming soon" in the UI.
 */

import express, { type Request, type Response } from 'express';
import multer from 'multer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkRequestOrigin, resolveInside, restoreMaskedKeys } from './security.js';
import { loadSettings, saveSettings, isConfigured, maskedSettings, type AppSettings } from './settings.js';
import { createLogger } from '../logger/index.js';
import { createSpiraClient, type SpiraApiClient } from '../spira/client.js';
import { fetchAllMetadata } from '../spira/metadata.js';
import { isZephyrBundle, parseZephyrBundle, findZephyrBundles } from '../parser/zephyr-bundle.js';
import { resolveZephyrMetadata, analyzeZephyrGaps, fuzzyMatchName, type ZephyrGapAnalysis } from '../pipeline-zephyr.js';
import { createExcelParser, type SheetData } from '../parser/index.js';
import { createValidationEngine } from '../validator/index.js';
import { createDataTransformer } from '../transformer/index.js';
import { createImportEngine } from '../importer/index.js';
import { createMappingEngine } from '../mapping/engine.js';
import { importTestSet } from '../importer/test-set-importer.js';
import {
  loadExistingState, planDuplicates, buildKeyToTestCaseId, summariseDuplicates,
  type DuplicatePlan,
} from '../importer/duplicates.js';
import { createTestSetFolderResolver } from '../importer/test-set-folder-resolver.js';
import { uploadAttachments, type PendingAttachment } from '../importer/attachment-handler.js';
import {
  generateExcelMapping,
  processValueSuggestions,
  availableTargetsForField,
  DEFAULT_TEST_CASE_FIELDS,
} from '../core/excel-mapping.js';
import {
  extractColumnInfo,
  findMissingListValues,
  generateProvisionerConfig,
  inferFieldType,
  resolveNewFieldType,
  type FieldMode,
} from '../provisioner/index.js';
import { applyProvisioning } from '../provisioner/apply.js';
import { checkTemplateHealth, describeTemplateProblems } from '../spira/template-health.js';
import {
  applyFieldRedirects,
  loadFieldRedirects,
  saveFieldRedirects,
  replacementFieldName,
} from '../importer/field-redirects.js';
import {
  loadLinkPlan,
  saveLinkPlan,
  resolveLinkPlan,
  syncLinkPlan,
  type CreatedTestSetLinks,
} from '../importer/link-plan.js';
import {
  applyLookupChoices,
  captureLookupSources,
  findUnmatchedLookups,
  lookupOptions,
  parseLookupChoices,
  type LookupSources,
} from '../importer/lookup-choices.js';
import type { SpiraConfig } from '../types/config.js';
import type { TransformedTestCase } from '../types/transform.js';
import type { ZephyrBundleResult } from '../parser/zephyr-bundle.js';
import type { TemplateMetadata } from '../types/spira.js';
import type { MappingResult } from '../types/mapping.js';
import type { PreAnalysisResult } from '../heuristics/index.js';

const INPUT_DIR = path.resolve(process.cwd(), 'input');
const PUBLIC_DIR = path.resolve(import.meta.dirname, 'public');

/** Session state for the current parse → import flow (single-user tool). */
interface ParsedSession {
  format: 'zephyr' | 'excel';
  sourcePath: string;
  metadata: TemplateMetadata;
  /** Final transformed test cases ready to import (set once the mapping is accepted). */
  testCases: TransformedTestCase[];
  // Zephyr extras
  bundle?: ZephyrBundleResult;
  keyToRowIndex?: Map<string, number>;
  zephyrGaps?: ZephyrGapAnalysis;
  /** Field redirects in force when this was parsed (JSON), to detect a stale parse. */
  redirectSnapshot?: string;
  /** Source priority/status per test case, for the user's choices on unmatched values. */
  lookupSources?: LookupSources;
  warnings: string[];
}
let currentSession: ParsedSession | null = null;

/** Excel mapping-in-progress state (between /api/parse and accept). */
interface ExcelMappingSession {
  sourcePath: string;
  sheet: SheetData;
  metadata: TemplateMetadata;
  mapping: MappingResult;
  preAnalysis: PreAnalysisResult;
}
let excelMappingSession: ExcelMappingSession | null = null;

function spiraConfigFromSettings(s: AppSettings): SpiraConfig {
  return {
    baseUrl: s.spira.baseUrl,
    username: s.spira.username,
    apiKey: s.spira.apiKey,
    projectId: s.spira.projectId,
  };
}

/** Spira ArtifactTypeId for Test Cases (used in admin deep links). */
const ARTIFACT_TYPE_TEST_CASE = 2;

/**
 * Builds a deep link to the Spira template's Test Case custom-properties admin
 * page, e.g. https://host/pt/23/Administration/CustomProperties.aspx?artifactTypeId=2
 * ("pt" = Product Template; the number is the Template ID).
 */
function customPropertyAdminUrl(baseUrl: string, templateId: number): string {
  return `${baseUrl.replace(/\/+$/, '')}/pt/${templateId}/Administration/CustomProperties.aspx?artifactTypeId=${ARTIFACT_TYPE_TEST_CASE}`;
}

/**
 * Builds the full source→Spira property correspondence for a parsed Zephyr
 * bundle: the fixed field mapping (name, priority, status, component, folder,
 * steps, labels) plus every custom field the bundle uses and the Spira custom
 * property it resolves to (by fuzzy name). Must run BEFORE resolveZephyrMetadata
 * strips `_zephyrMeta` / named custom properties.
 */
function buildSourceMapping(
  bundle: ZephyrBundleResult,
  metadata: TemplateMetadata,
): Array<{ source: string; target: string; resolved: boolean; note?: string }> {
  const rows: Array<{ source: string; target: string; resolved: boolean; note?: string }> = [];

  // Fixed structural fields (always mapped the same way).
  rows.push({ source: 'name', target: 'Test Case → Name', resolved: true });
  rows.push({ source: 'priority', target: 'Test Case → Priority', resolved: true, note: 'matched to a Spira priority by name' });
  rows.push({ source: 'status', target: 'Test Case → Status', resolved: true, note: 'matched to a Spira status by name' });
  rows.push({ source: 'component', target: 'Test Case → Component(s)', resolved: true, note: 'matched to the Spira Components field by name' });
  rows.push({ source: 'folder', target: 'Test Case → Folder path', resolved: true });
  rows.push({ source: 'testScript.steps', target: 'Test Steps', resolved: true });
  rows.push({ source: 'labels', target: 'Test Case → Tags', resolved: true });

  // Custom fields are dynamic — collect every name used across the bundle, then
  // resolve each to a Spira custom property by fuzzy name.
  const seen = new Set<string>();
  for (const tc of bundle.testCases) {
    for (const cp of tc.customProperties as Array<{ name?: string; sourceName?: string }>) {
      const name = cp.name;
      const shown = cp.sourceName ?? name;
      if (!name || !shown || seen.has(shown)) continue;
      seen.add(shown);
      const def = fuzzyMatchName(name, metadata.customProperties, d => d.name);
      if (def) {
        rows.push({
          source: `customFields → ${shown}`,
          target: `Custom Property → ${def.name}`,
          resolved: true,
          note: `${def.customPropertyTypeName}${cp.sourceName ? ' (replacement field)' : def.name !== name ? ' (matched by name)' : ''}`,
        });
      } else {
        rows.push({
          source: `customFields → ${shown}`,
          target: '(no matching custom property)',
          resolved: false,
          note: 'not in the template — would be created if provisioned',
        });
      }
    }
  }

  return rows;
}

/**
 * Builds a readable field-mapping summary from the gap analysis, so the plan
 * view can show which source fields resolve cleanly and which have values the
 * template is missing — grouped per field, not as a flat warning list.
 */
type MappingStatus = 'ok' | 'needs-values' | 'new-field' | 'manual' | 'duplicates';

function buildFieldMappingSummary(gaps: ZephyrGapAnalysis): Array<{
  field: string;
  status: MappingStatus;
  detail: string;
  values?: string[];
}> {
  const rows: Array<{ field: string; status: MappingStatus; detail: string; values?: string[] }> = [];

  // Near-duplicate values (same value, different case/spacing). Group by field so
  // each field gets one row listing every duplicated value.
  const dupsByField = new Map<string, { source: string[]; template: string[] }>();
  for (const g of gaps.duplicates) {
    const entry = dupsByField.get(g.property) ?? { source: [], template: [] };
    entry[g.where].push(g.values.map(v => `"${v}"`).join(' / '));
    dupsByField.set(g.property, entry);
  }
  for (const [field, d] of dupsByField) {
    if (d.source.length) {
      rows.push({
        field,
        status: 'duplicates',
        detail: `${d.source.length} value(s) spelled more than one way in the source — merged into one entry`,
        values: d.source,
      });
    }
    if (d.template.length) {
      rows.push({
        field,
        status: 'duplicates',
        detail: `${d.template.length} near-duplicate entr${d.template.length === 1 ? 'y' : 'ies'} already in the Spira list — not changed`,
        values: d.template,
      });
    }
  }

  for (const m of gaps.missingListValues) {
    rows.push({
      field: m.propertyName,
      status: 'needs-values',
      detail: `${m.missingValues.length} value(s) not yet in the Spira list`,
      values: m.missingValues,
    });
  }
  for (const p of gaps.newProperties) {
    rows.push({
      field: p.name,
      status: 'new-field',
      detail: `not in the template — would be created with ${p.uniqueValues.length} value(s)`,
      values: p.uniqueValues,
    });
  }
  if (gaps.missingComponents.length) {
    rows.push({
      field: 'Component',
      status: 'needs-values',
      detail: `${gaps.missingComponents.length} component(s) not yet in the Spira Components field`,
      values: gaps.missingComponents,
    });
  }
  for (const u of gaps.unprovisionableLookups) {
    rows.push({ field: u.split(':')[0].trim(), status: 'manual', detail: u });
  }
  return rows;
}

/**
 * Resolves the program/product names for a SpiraProvisioner export.
 *
 * The importer is bound to a single Spira product (via Settings), so the
 * names are read from Spira rather than typed. The provisioner schema needs
 * the program name to match an existing program exactly, so we never guess:
 * if the program can't be read, fail with a clear error.
 */
export async function resolveProvisionerNames(
  client: SpiraApiClient,
): Promise<{ programName: string; productName: string }> {
  const { productName, programName } = await client.getProjectInfo();

  if (!programName) {
    throw new Error(
      "Couldn't read the program name for this product from Spira. " +
      'The connected account may not have permission to view programs.',
    );
  }

  return { programName, productName };
}

/** Resolve a client-supplied name inside the input folder, or null if it escapes it. */
export function resolveInputPath(name: unknown): string | null {
  return resolveInside(INPUT_DIR, name);
}

export function createServer(port = Number(process.env.WEB_PORT ?? 4321)) {
  const app = express();
  app.use((req, res, next) => {
    const error = checkRequestOrigin({
      method: req.method,
      path: req.path,
      host: req.headers.host,
      origin: req.headers.origin,
      port,
      hostOverride: !!process.env.WEB_HOST,
    });
    if (error) {
      res.status(403).json({ ok: false, error });
      return;
    }
    next();
  });
  app.use(express.json());
  app.use(express.static(PUBLIC_DIR));

  if (!fs.existsSync(INPUT_DIR)) fs.mkdirSync(INPUT_DIR, { recursive: true });

  const upload = multer({ dest: INPUT_DIR, limits: { fileSize: 50 * 1024 * 1024 } });

  // ── Settings ──────────────────────────────────────────────────────────────
  app.get('/api/settings', (_req, res) => {
    const s = loadSettings();
    res.json({ settings: maskedSettings(s), configured: isConfigured(s) });
  });

  app.post('/api/settings', (req, res) => {
    const incoming = req.body as AppSettings;
    const current = loadSettings();
    // Preserve existing secrets if the client sent back the mask.
    restoreMaskedKeys(incoming, current);
    saveSettings(incoming);
    res.json({ ok: true });
  });

  // ── Connection test ───────────────────────────────────────────────────────
  app.post('/api/test-connection', async (_req, res) => {
    const s = loadSettings();
    if (!isConfigured(s)) {
      res.status(400).json({ ok: false, error: 'Spira settings are incomplete.' });
      return;
    }
    const logger = createLogger();
    try {
      const client = createSpiraClient(spiraConfigFromSettings(s), logger);
      await client.authenticate();
      const { metadata } = await fetchAllMetadata(client, spiraConfigFromSettings(s), client.getTemplateId(), logger);
      res.json({
        ok: true,
        project: { id: metadata.projectId, templateId: metadata.templateId },
        counts: {
          customProperties: metadata.customProperties.length,
          priorities: metadata.priorities.length,
          statuses: metadata.statuses.length,
          components: metadata.components.length,
        },
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── File listing / upload ─────────────────────────────────────────────────
  app.get('/api/files', (_req, res) => {
    const entries = fs.readdirSync(INPUT_DIR, { withFileTypes: true });
    const files: Array<{ name: string; isDirectory: boolean; isZephyrBundle: boolean; bundleLabel?: string }> = [];

    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(INPUT_DIR, e.name);

      if (e.isDirectory()) {
        const bundles = findZephyrBundles(full);
        if (bundles.length === 0) {
          // A plain folder with nothing parseable inside.
          files.push({ name: e.name, isDirectory: true, isZephyrBundle: false });
        } else if (bundles.length === 1 && bundles[0].path === full) {
          // Flat export: the folder itself is the bundle.
          files.push({ name: e.name, isDirectory: true, isZephyrBundle: true });
        } else {
          // Nested / multi-project export: expose each project as its own entry.
          // The `name` is a path relative to input/ so /api/parse can resolve it.
          for (const b of bundles) {
            const relName = path.relative(INPUT_DIR, b.path).split(path.sep).join('/');
            files.push({
              name: relName,
              isDirectory: true,
              isZephyrBundle: true,
              bundleLabel: `${e.name} › ${b.name}`,
            });
          }
        }
      } else {
        files.push({ name: e.name, isDirectory: false, isZephyrBundle: false });
      }
    }

    res.json({ files });
  });

  app.post('/api/upload', upload.single('file'), (req: Request, res: Response) => {
    const file = (req as Request & { file?: Express.Multer.File }).file;
    if (!file) {
      res.status(400).json({ ok: false, error: 'No file received.' });
      return;
    }
    // Multer gives a random name; restore the original filename.
    const safeName = path.basename(file.originalname);
    const dest = resolveInputPath(safeName);
    if (!dest || safeName === '' || safeName === '.' || safeName === '..') {
      fs.rmSync(file.path, { force: true });
      res.status(400).json({ ok: false, error: 'Invalid file name.' });
      return;
    }
    fs.renameSync(file.path, dest);
    res.json({ ok: true, name: safeName });
  });

  // ── Parse + validate (Zephyr bundle) ────────────────────────────────────────
  app.post('/api/parse', async (req, res) => {
    const s = loadSettings();
    if (!isConfigured(s)) {
      res.status(400).json({ ok: false, error: 'Configure Spira settings first.' });
      return;
    }
    const { name } = req.body as { name: string };
    const sourcePath = resolveInputPath(name);
    if (!sourcePath) {
      res.status(400).json({ ok: false, error: 'Invalid file name.' });
      return;
    }
    if (!fs.existsSync(sourcePath)) {
      res.status(404).json({ ok: false, error: `Not found: ${name}` });
      return;
    }
    const logger = createLogger();

    // ── Excel branch ────────────────────────────────────────────────────────
    if (!isZephyrBundle(sourcePath)) {
      const ext = path.extname(sourcePath).toLowerCase();
      if (ext !== '.xlsx' && ext !== '.xls') {
        res.status(400).json({ ok: false, error: 'Unsupported source. Use a Zephyr bundle folder or an .xlsx/.xls file.' });
        return;
      }
      try {
        const client = createSpiraClient(spiraConfigFromSettings(s), logger);
        await client.authenticate();
        const { metadata } = await fetchAllMetadata(client, spiraConfigFromSettings(s), client.getTemplateId(), logger);

        const spreadsheet = await createExcelParser().parse(sourcePath);
        const { sheet: requestedSheet } = req.body as { sheet?: string };

        // Pick the sheet: explicit request, single sheet, or ask the user to choose.
        let sheet: SheetData | undefined;
        if (requestedSheet) {
          sheet = spreadsheet.sheets.find(x => x.name === requestedSheet);
          if (!sheet) { res.status(400).json({ ok: false, error: `Worksheet "${requestedSheet}" not found.` }); return; }
        } else if (spreadsheet.sheets.length === 1) {
          sheet = spreadsheet.sheets[0];
        } else {
          // Multiple sheets and none chosen yet — return the list for selection.
          res.json({
            ok: true,
            format: 'excel',
            needsSheetSelection: true,
            sheets: spreadsheet.sheets.map(x => ({ name: x.name, rowCount: x.rowCount, columns: x.headers.length })),
          });
          return;
        }

        if (sheet.rowCount === 0) {
          res.status(400).json({ ok: false, error: `Worksheet "${sheet.name}" has no data rows.` });
          return;
        }

        // Heuristics + LLM mapping via the shared core.
        const fieldDefinitions = DEFAULT_TEST_CASE_FIELDS;
        const { mapping, preAnalysis, llmFailed, llmError } = await generateExcelMapping(
          sheet, metadata, s.llm, fieldDefinitions, logger,
        );

        excelMappingSession = { sourcePath, sheet, metadata, mapping, preAnalysis };

        res.json({
          ok: true,
          format: 'excel',
          sheet: sheet.name,
          llmFailed,
          llmError: llmError ?? null,
          resolvedColumnCount: preAnalysis.resolvedMappings.length,
          unresolvedColumnCount: preAnalysis.unresolvedColumns.length,
          hasUnresolved: preAnalysis.unresolvedColumns.length > 0,
          mapping: {
            fieldMappings: mapping.fieldMappings,
            unmappedSourceColumns: mapping.unmappedSourceColumns,
            confidence: mapping.confidence,
            notes: mapping.notes,
            testStepMapping: mapping.testStepMapping ?? null,
            folderMapping: mapping.folderMapping ?? null,
            valueSuggestions: (mapping.valueSuggestions ?? []).map(vs => ({
              field: vs.field,
              sourceValue: vs.sourceValue,
              suggestedTarget: vs.suggestedTarget,
              options: availableTargetsForField(vs.field, metadata),
            })),
          },
        });
      } catch (err) {
        res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // ── Zephyr branch ─────────────────────────────────────────────────────────
    try {
      const client = createSpiraClient(spiraConfigFromSettings(s), logger);
      await client.authenticate();
      const { metadata } = await fetchAllMetadata(client, spiraConfigFromSettings(s), client.getTemplateId(), logger);

      const bundle = parseZephyrBundle(sourcePath);

      // Capture key → row index before resolution strips _zephyrMeta.
      const keyToRowIndex = new Map<string, number>();
      for (const tc of bundle.testCases) {
        const key = (tc as unknown as { _zephyrMeta?: { key?: string } })._zephyrMeta?.key;
        if (key) keyToRowIndex.set(key, tc.sourceRowIndex);
      }

      // Send source fields the user chose to replace to their replacement fields.
      const redirects = loadFieldRedirects(s.spira.projectId);
      const redirected = applyFieldRedirects(bundle.testCases, redirects, metadata);

      // Collect template gaps + the source→Spira field map BEFORE resolution
      // strips _zephyrMeta / named custom properties.
      const gaps = analyzeZephyrGaps(bundle.testCases, metadata);
      const sourceMapping = buildSourceMapping(bundle, metadata);
      const lookupSources = captureLookupSources(bundle.testCases);

      const warnings = resolveZephyrMetadata(bundle.testCases, metadata);
      const unmatchedLookups = findUnmatchedLookups(bundle.testCases, lookupSources);
      for (const m of redirected.missing) {
        warnings.unshift(
          `"${m.source}" was set to go to replacement field "${m.target}", which isn't in Spira yet (create it in Administration → Custom Properties) — using normal matching for now.`,
        );
      }

      if (s.import.rootFolder) {
        for (const tc of bundle.testCases) {
          tc.folderPath = tc.folderPath
            ? `${s.import.rootFolder}/${tc.folderPath}`.replace(/\/+/g, '/')
            : s.import.rootFolder;
        }
      }

      const validation = createValidationEngine().validate(bundle.testCases, metadata);

      // Test cases / Test Sets already in this product (matched by [Source: KEY]).
      // Best effort: a failed read must not block parsing; the import re-checks.
      let duplicates: ReturnType<typeof summariseDuplicates> | null = null;
      try {
        const existing = await loadExistingState(client);
        duplicates = summariseDuplicates(
          planDuplicates({ testCases: bundle.testCases, keyToRowIndex, testSets: bundle.testSets, existing }),
          s.spira.projectId,
        );
      } catch (err) {
        logger.warn(`Could not check for existing test cases: ${err instanceof Error ? err.message : String(err)}`);
      }
      currentSession = {
        format: 'zephyr',
        sourcePath,
        bundle,
        testCases: bundle.testCases,
        metadata,
        keyToRowIndex,
        warnings,
        zephyrGaps: gaps,
        redirectSnapshot: JSON.stringify(redirects),
        lookupSources,
      };

      const hasGaps = gaps.newProperties.length > 0 || gaps.missingListValues.length > 0;

      // Per-field type choice: every source custom field, where it lands now, and
      // what each choice would do. Replacement names come from here so the UI
      // can't drift from what Apply creates.
      const typeOfId = (id?: number) =>
        id === 1 ? 'text' : id === 6 ? 'list' : id === 7 ? 'multilist' : undefined;
      const fieldChoices = gaps.sourceFields.map(sf => ({
        sourceName: sf.sourceName,
        spiraName: sf.spira?.name,
        spiraTypeName: sf.spira?.typeName,
        spiraType: typeOfId(sf.spira?.typeId),
        redirected: sf.redirected,
        valueCount: sf.uniqueValues.length,
        multiValuedInData: sf.multiValuedInData,
        // For fields Spira doesn't have yet: what "Auto" would create.
        suggestedType: sf.spira
          ? undefined
          : resolveNewFieldType(
              { columnName: sf.sourceName, uniqueValues: sf.uniqueValues, rowCount: sf.rowCount, multiValued: sf.multiValuedInData },
              20,
            ).type,
        // For existing fields: the field each other type would create.
        replacementNames: sf.spira && !sf.redirected
          ? {
              text: replacementFieldName(sf.spira.name, 'text'),
              list: replacementFieldName(sf.spira.name, 'list'),
              multilist: replacementFieldName(sf.spira.name, 'multilist'),
            }
          : undefined,
      }));

      // Only count members this bundle can actually resolve (cycles in a
      // multi-project export may reference test cases from sibling projects).
      const resolvableMembers = (ts: typeof bundle.testSets[number]) =>
        ts.memberKeys.filter(k => keyToRowIndex.has(k));

      res.json({
        ok: true,
        format: 'zephyr',
        hasGaps,
        plan: {
          fieldChoices,
          // Priority/status values with no match in the template. The user picks a
          // Spira value for each (or leaves it blank); sent back with the import.
          lookupChoices: {
            unmatched: unmatchedLookups,
            options: lookupOptions(metadata),
          },
          // Fields the export would provision, with the data-driven multi-select default,
          // so the UI can offer a per-field "Multi-select" choice before generating.
          provisionerFields: [
            ...gaps.missingListValues.map(m => ({
              name: m.propertyName,
              kind: 'existing' as const,
              valueCount: m.missingValues.length,
              multiValued: m.multiValued,
              // Already a single-select list in the template → multi-select can't
              // be applied via the API; the user must toggle it in Spira's admin UI.
              existingSingleSelect:
                metadata.customProperties.find(p => p.name === m.propertyName)?.customPropertyTypeId === 6,
            })),
            ...gaps.newProperties.map(p => ({
              name: p.name,
              kind: 'new' as const,
              valueCount: p.uniqueValues.length,
              multiValued: p.multiValued,
              // What "Auto" would create, so the UI can label the default choice.
              suggestedType: resolveNewFieldType(
                { columnName: p.name, uniqueValues: p.uniqueValues, rowCount: p.rowCount, multiValued: p.multiValued },
                20,
              ).type,
            })),
          ],
          testCaseCount: bundle.testCases.length,
          duplicates,
          stepCount: bundle.testCases.reduce((n, tc) => n + tc.testSteps.length, 0),
          inlineImages: bundle.pendingAttachments.length,
          validationErrors: validation.stats.errorCount,
          validationWarnings: validation.stats.warningCount,
          warnings,
          testCases: bundle.testCases.map(tc => ({
            key: (tc as unknown as { _zephyrMeta?: { key?: string } })._zephyrMeta?.key ?? '',
            name: tc.name,
            folder: tc.folderPath ?? '(root)',
            steps: tc.testSteps.length,
          })),
          testSets: bundle.testSets.map(ts => {
            const deferred = ts.memberKeys.filter(k => !keyToRowIndex.has(k));
            return {
              name: ts.name,
              folder: ts.folderPath ?? '(root)',
              members: resolvableMembers(ts),
              // Members whose test case isn't in this bundle (usually another project's).
              // They are recorded in the link plan and linked once those test cases exist.
              skipped: deferred.length,
              deferredProjects: [...new Set(deferred.map(k => k.split('-')[0]))].sort(),
            };
          }),
          // Components the source uses that aren't in the Spira Components field.
          // These must be added manually (not provisionable), so flag them here.
          missingComponents: gaps.missingComponents,
          // Structured field-mapping summary: how each resolvable source field
          // lines up with the Spira template, so the UI can show it clearly
          // instead of just a warning count.
          fieldMapping: buildFieldMappingSummary(gaps),
          // Full source→Spira property correspondence for the whole bundle.
          sourceMapping,
          // Back-compat for any older client code reading a single testSet.
          testSet: bundle.testSet
            ? {
                name: bundle.testSet.name,
                folder: bundle.testSet.folderPath ?? '(root)',
                members: resolvableMembers(bundle.testSet),
              }
            : null,
        },
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Excel: regenerate mapping with user feedback ────────────────────────────
  app.post('/api/excel/feedback', async (req, res) => {
    if (!excelMappingSession) { res.status(400).json({ ok: false, error: 'No Excel mapping in progress.' }); return; }
    const { feedback } = req.body as { feedback: string };
    if (!feedback?.trim()) { res.status(400).json({ ok: false, error: 'Feedback is required.' }); return; }

    const s = loadSettings();
    const logger = createLogger();
    try {
      const engine = createMappingEngine(s.llm);
      const revised = await engine.retryMapping(excelMappingSession.mapping, feedback);
      // Re-resolve value suggestions against metadata after regeneration.
      processValueSuggestions(revised, excelMappingSession.metadata);
      excelMappingSession.mapping = revised;

      res.json({
        ok: true,
        mapping: {
          fieldMappings: revised.fieldMappings,
          unmappedSourceColumns: revised.unmappedSourceColumns,
          confidence: revised.confidence,
          notes: revised.notes,
          testStepMapping: revised.testStepMapping ?? null,
          folderMapping: revised.folderMapping ?? null,
          valueSuggestions: (revised.valueSuggestions ?? []).map(vs => ({
            field: vs.field,
            sourceValue: vs.sourceValue,
            suggestedTarget: vs.suggestedTarget,
            options: availableTargetsForField(vs.field, excelMappingSession!.metadata),
          })),
        },
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Excel: accept mapping (with optional value edits) → transform + validate ─
  app.post('/api/excel/accept', (req, res) => {
    if (!excelMappingSession) { res.status(400).json({ ok: false, error: 'No Excel mapping in progress.' }); return; }
    const s = loadSettings();
    const { valueEdits } = req.body as { valueEdits?: { field: string; sourceValue: string; target: string }[] };

    const { sheet, metadata, mapping } = excelMappingSession;

    // Apply user edits to the value suggestions, then re-resolve to IDs.
    if (valueEdits && mapping.valueSuggestions) {
      for (const edit of valueEdits) {
        const vs = mapping.valueSuggestions.find(v => v.field === edit.field && v.sourceValue === edit.sourceValue);
        if (vs) vs.suggestedTarget = edit.target;
      }
      processValueSuggestions(mapping, metadata);
    }

    // Transform + validate.
    const transform = createDataTransformer().transform(sheet.rows, mapping, metadata);
    const validation = createValidationEngine().validate(transform.testCases, metadata);

    // Apply root folder prefix.
    if (s.import.rootFolder) {
      const sep = mapping.folderMapping?.pathSeparator ?? '/';
      for (const tc of transform.testCases) {
        tc.folderPath = tc.folderPath ? `${s.import.rootFolder}${sep}${tc.folderPath}` : s.import.rootFolder;
      }
    }

    currentSession = {
      format: 'excel',
      sourcePath: excelMappingSession.sourcePath,
      metadata,
      testCases: transform.testCases,
      warnings: transform.warnings.map(w => `Row ${w.rowIndex}: ${w.message}`),
    };

    res.json({
      ok: true,
      plan: {
        testCaseCount: transform.testCases.length,
        stepCount: transform.testCases.reduce((n, tc) => n + tc.testSteps.length, 0),
        validationErrors: validation.stats.errorCount,
        validationWarnings: validation.stats.warningCount,
        transformErrors: transform.errors.length,
        testCases: transform.testCases.slice(0, 200).map(tc => ({
          name: tc.name,
          folder: tc.folderPath ?? '(root)',
          steps: tc.testSteps.length,
        })),
      },
    });
  });

  // ── Excel: export a SpiraProvisioner structure file ─────────────────────────
  // Returns the provisioner JSON plus a human-readable summary of what it adds.
  app.post('/api/excel/provisioner', async (req, res) => {
    if (!excelMappingSession) { res.status(400).json({ ok: false, error: 'No Excel mapping in progress.' }); return; }
    const { sheet, metadata, preAnalysis } = excelMappingSession;

    // New columns the heuristics/LLM couldn't map to anything in the template.
    const newColumns = extractColumnInfo(sheet.rows, preAnalysis.unresolvedColumns);

    // Existing list properties that are missing some of the source's values.
    const missingValues = findMissingListValues(
      sheet.rows,
      preAnalysis.resolvedMappings,
      metadata.customProperties,
      metadata.customLists,
    );

    if (newColumns.length === 0 && missingValues.length === 0) {
      res.json({ ok: true, empty: true, message: 'Nothing to provision — every column and value is already covered by the template.' });
      return;
    }

    let names: { programName: string; productName: string };
    try {
      const s = loadSettings();
      const client = createSpiraClient(spiraConfigFromSettings(s), createLogger());
      names = await resolveProvisionerNames(client);
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const config = generateProvisionerConfig({
      programName: names.programName,
      productName: names.productName,
      newColumns,
      missingValues,
    });

    // Build a readable summary for the UI (type inference + variability).
    const newFieldSummary = newColumns.map(col => {
      const { type, variabilityScore } = inferFieldType(col, 20);
      return {
        name: col.columnName,
        type,
        variability: Math.round(variabilityScore * 100),
        uniqueValues: col.uniqueValues.length,
      };
    });
    const missingValueSummary = missingValues.map(mv => ({
      property: mv.propertyName,
      added: mv.missingValues.length,
      sample: mv.missingValues.slice(0, 8),
    }));

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.json({
      ok: true,
      empty: false,
      filename: `spira-provisioner-${stamp}.json`,
      newFields: newFieldSummary,
      missingValues: missingValueSummary,
      config,
    });
  });

  // ── Zephyr: export a SpiraProvisioner structure file ────────────────────────
  // Uses the gaps collected during parse (new custom properties + missing list
  // values). Reuses the same generateProvisionerConfig/inferFieldType as Excel.
  app.post('/api/zephyr/provisioner', async (req, res) => {
    const session = currentSession;
    if (!session || session.format !== 'zephyr' || !session.zephyrGaps) {
      res.status(400).json({ ok: false, error: 'No Zephyr bundle parsed.' });
      return;
    }
    const gaps = session.zephyrGaps;

    if (gaps.newProperties.length === 0 && gaps.missingListValues.length === 0) {
      res.json({ ok: true, empty: true, message: 'Nothing to provision — every field and value is already in the template.' });
      return;
    }

    // Adapt Zephyr gaps to the provisioner module's input shapes.
    // The user can override list-vs-multilist per field via checkboxes. When no
    // override list is sent, fall back to what the data (and template) indicate.
    const { multiSelect, fieldTypes } = (req.body ?? {}) as {
      multiSelect?: string[];
      fieldTypes?: Record<string, FieldMode>;
    };
    const isMulti = (name: string, dataDefault: boolean) =>
      Array.isArray(multiSelect) ? multiSelect.includes(name) : dataDefault;

    const newColumns = gaps.newProperties.map(p => ({
      columnName: p.name,
      uniqueValues: p.uniqueValues,
      rowCount: p.rowCount,
      multiValued: isMulti(p.name, p.multiValued),
      forceType: fieldTypes?.[p.name] ?? ('auto' as FieldMode),
    }));
    const missingValues = gaps.missingListValues.map(m => ({
      propertyName: m.propertyName,
      existingValues: m.existingValues,
      missingValues: m.missingValues,
      multiValued: isMulti(m.propertyName, m.multiValued),
    }));

    let names: { programName: string; productName: string };
    try {
      const s = loadSettings();
      const client = createSpiraClient(spiraConfigFromSettings(s), createLogger());
      names = await resolveProvisionerNames(client);
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const config = generateProvisionerConfig({
      programName: names.programName,
      productName: names.productName,
      newColumns,
      missingValues,
    });

    const newFieldSummary = newColumns.map(col => {
      const { type, variabilityScore } = resolveNewFieldType(col, 20);
      return { name: col.columnName, type, variability: Math.round(variabilityScore * 100), uniqueValues: col.uniqueValues.length };
    });
    const missingValueSummary = missingValues.map(mv => ({
      property: mv.propertyName,
      type: mv.multiValued ? 'multilist' : 'list',
      added: mv.missingValues.length,
      sample: mv.missingValues.slice(0, 8),
    }));

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.json({
      ok: true,
      empty: false,
      filename: `spira-provisioner-${stamp}.json`,
      newFields: newFieldSummary,
      missingValues: missingValueSummary,
      missingComponents: gaps.missingComponents,
      unprovisionable: gaps.unprovisionableLookups,
      config,
    });
  });

  // ── Zephyr: APPLY template changes directly to Spira (no file export) ───────
  // Adds missing list values to existing properties and creates new properties,
  // using the Spira REST API. This is what the external SpiraProvisioner can't
  // do for already-existing fields.
  app.post('/api/zephyr/provision-apply', async (req, res) => {
    const session = currentSession;
    if (!session || session.format !== 'zephyr' || !session.zephyrGaps) {
      res.status(400).json({ ok: false, error: 'No Zephyr bundle parsed.' });
      return;
    }
    const gaps = session.zephyrGaps;
    const { multiSelect, fieldTypes, confirmShared } = (req.body ?? {}) as {
      multiSelect?: string[];
      fieldTypes?: Record<string, FieldMode>;
      /** The user has confirmed changing a template other products also use. */
      confirmShared?: boolean;
    };
    const typeOfId = (id: number) => (id === 1 ? 'text' : id === 6 ? 'list' : id === 7 ? 'multilist' : undefined);
    const typeChanges = gaps.sourceFields.filter(sf => {
      const mode = fieldTypes?.[sf.sourceName];
      return sf.spira && !sf.redirected && mode && mode !== 'auto' && mode !== typeOfId(sf.spira.typeId);
    });
    if (gaps.newProperties.length === 0 && gaps.missingListValues.length === 0 &&
        gaps.missingComponents.length === 0 && typeChanges.length === 0) {
      res.json({ ok: true, empty: true, message: 'Nothing to apply — every field and value is already in the template.' });
      return;
    }
    const logger = createLogger();
    try {
      const s = loadSettings();
      const client = createSpiraClient(spiraConfigFromSettings(s), logger);
      await client.authenticate();

      // Don't build on a template that's already broken.
      const before = await checkTemplateHealth(client);
      if (before.length > 0) {
        res.status(409).json({ ok: false, error: describeTemplateProblems(before, client.getTemplateId()) });
        return;
      }

      // Fields and lists belong to the TEMPLATE, not the product. If other
      // products share it, every change lands on them too — ask first.
      const others = (await client.getProductsUsingTemplate()).filter(p => p.productId !== s.spira.projectId);
      if (others.length > 0 && !confirmShared) {
        res.status(409).json({
          ok: false,
          needsSharedConfirm: true,
          templateId: client.getTemplateId(),
          products: others,
          error: `This product's template (#${client.getTemplateId()}) is also used by ${others.length} other product(s). ` +
            'Fields and lists created here will appear in all of them.',
        });
        return;
      }

      const result = await applyProvisioning(client, { gaps, metadata: session.metadata, multiSelect, fieldTypes }, logger);

      // Remember which source fields now go to replacement fields.
      if (Object.keys(result.redirects).length > 0) {
        saveFieldRedirects(s.spira.projectId, { ...loadFieldRedirects(s.spira.projectId), ...result.redirects });
      }

      // Re-check: if Spira stored a field we just created incorrectly, say so now,
      // before anyone imports into it.
      const after = await checkTemplateHealth(client);
      const templateBroken = after.length > 0 ? describeTemplateProblems(after, client.getTemplateId()) : undefined;

      // When fields need a manual single→multi conversion, hand back a deep link
      // to the Spira template's Test Case custom-properties admin page.
      const adminUrl = result.manualConversions.length || result.manualFields.length || templateBroken
        ? customPropertyAdminUrl(s.spira.baseUrl, client.getTemplateId())
        : undefined;
      res.json({ ok: true, empty: false, result, adminUrl, templateBroken });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Import (SSE progress) ───────────────────────────────────────────────────
  app.get('/api/import', async (req, res) => {
    const dryRun = req.query.dryRun === 'true';
    const session = currentSession;
    if (!session) {
      res.status(400).json({ ok: false, error: 'Nothing parsed yet.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (event: string, data: unknown) =>
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const s = loadSettings();
    const logger = createLogger();

    try {
      const client = createSpiraClient(spiraConfigFromSettings(s), logger);
      await client.authenticate();

      // A field redirect created since this parse means the parsed test cases
      // still point at the OLD field. Importing now would put values there.
      if (session.format === 'zephyr' &&
          session.redirectSnapshot !== JSON.stringify(loadFieldRedirects(s.spira.projectId))) {
        send('error', { message: 'Field types changed since this bundle was parsed. Parse it again, then import.' });
        return;
      }

      // Never import into a template with a broken custom field: Spira can't
      // open any test case in it. Checked fresh here (not from the parse), so it
      // also catches a field created by "Apply to Spira now" after the parse.
      const templateProblems = await checkTemplateHealth(client);
      if (templateProblems.length > 0) {
        send('error', { message: describeTemplateProblems(templateProblems, client.getTemplateId()) });
        return;
      }

      send('phase', { message: dryRun ? 'Dry-run: validating only' : 'Importing test cases' });

      const engine = createImportEngine({
        client,
        logger,
        customPropertyDefinitions: session.metadata.customProperties,
        existingFolders: session.metadata.existingFolders,
        pathSeparator: '/',
      });

      // The user's picks for priority/status values the template doesn't have.
      let toImport = session.testCases;
      if (session.lookupSources) {
        const picked = applyLookupChoices(
          session.testCases, session.lookupSources, parseLookupChoices(req.query.lookups), session.metadata,
        );
        toImport = picked.testCases;
        if (picked.applied > 0) send('phase', { message: `Applied your priority/status choices to ${picked.applied} value(s)` });
      }

      // Skip test cases / Test Sets already in this product (Zephyr only).
      let dupPlan: DuplicatePlan | undefined;
      if (session.format === 'zephyr' && session.keyToRowIndex) {
        send('phase', { message: 'Checking for test cases already in this product' });
        const existing = await loadExistingState(client);
        dupPlan = planDuplicates({
          testCases: toImport,
          keyToRowIndex: session.keyToRowIndex,
          testSets: session.bundle?.testSets ?? [],
          existing,
        });
        toImport = dupPlan.toImport;
      }

      const importResult = await engine.import(toImport, {
        dryRun,
        onProgress: (current, total, item) => send('progress', { current, total, item }),
      });

      // Attachments (Zephyr only — inline images from the bundle)
      let attachSummary: { uploaded: number; skipped: number; failed: number } | undefined;
      if (!dryRun && session.bundle && session.bundle.pendingAttachments.length > 0 && importResult.createdTestCases.size > 0) {
        send('phase', { message: 'Uploading inline images' });
        const pending: PendingAttachment[] = [];
        for (const ref of session.bundle.pendingAttachments) {
          const tcId = importResult.createdTestCases.get(ref.testCaseIndex);
          if (!tcId) continue;
          pending.push({
            testCaseId: tcId,
            sourceRowIndex: ref.testCaseIndex,
            filename: path.basename(ref.localPath),
            filePath: ref.localPath,
          });
        }
        if (pending.length > 0) {
          const ar = await uploadAttachments(pending, {
            client,
            logger,
            projectId: s.spira.projectId,
            baseDir: process.cwd(),
          });
          attachSummary = { uploaded: ar.successCount, skipped: ar.skippedCount, failed: ar.failureCount };
        }
      }

      // Test Sets (Zephyr only — one per test cycle). A nested-format project
      // can carry several cycles; each becomes its own Spira Test Set.
      const testSetSummaries: Array<{
        name: string;
        membersAdded: number;
        membersSkipped: number;
        deferred: number;
        ordered: boolean;
        error?: string;
      }> = [];
      // Test Sets created in this run, with any members that couldn't be linked yet.
      const createdForLinks: CreatedTestSetLinks[] = [];
      let linking: unknown;
      const testSets = dupPlan ? dupPlan.testSetsToCreate : (session.bundle?.testSets ?? []);
      if (testSets.length > 0 && session.keyToRowIndex) {
        // Skipped duplicates map to their existing id so members still link.
        const keyToTestCaseId = buildKeyToTestCaseId({
          keyToRowIndex: session.keyToRowIndex,
          createdByRow: importResult.createdTestCases,
          existingIdByKey: dupPlan?.existingIdByKey ?? new Map(),
          dryRun,
        });
        // Resolve test-set folders once and reuse across all sets so cycles
        // sharing a folder path don't each recreate it.
        const existingFolders = dryRun ? [] : await client.getTestSetFolders();
        const sharedFolderResolver = createTestSetFolderResolver(client, existingFolders, logger, '/');
        for (const testSet of testSets) {
          send('phase', { message: `Creating Test Set "${testSet.name}"` });
          const tsr = await importTestSet(
            { testSet, keyToTestCaseId },
            {
              client,
              logger,
              existingTestSetFolders: existingFolders,
              rootFolder: s.import.rootFolder,
              folderResolver: dryRun ? undefined : sharedFolderResolver,
            },
            { dryRun },
          );
          testSetSummaries.push({
            name: tsr.testSetName,
            membersAdded: tsr.membersAdded,
            membersSkipped: tsr.membersSkipped,
            deferred: tsr.deferredKeys.length,
            ordered: tsr.orderingApplied,
            error: tsr.error,
          });
          if (tsr.testSetId !== undefined && !tsr.error) {
            createdForLinks.push({
              testSetId: tsr.testSetId,
              testSetName: tsr.testSetName,
              orderedKeys: testSet.memberKeys,
              deferredKeys: tsr.deferredKeys,
            });
          }
        }

        if (dryRun) {
          // Nothing is created in a dry run, so just preview what would be deferred.
          linking = {
            preview: true,
            deferred: testSetSummaries
              .filter(t => t.deferred > 0)
              .map(t => ({ testSetName: t.name, count: t.deferred })),
          };
        } else {
          // Record deferred members in the product's link plan and complete
          // anything that can be linked now. A failure here must not fail the import.
          send('phase', { message: 'Checking the test set link plan' });
          try {
            const sync = await syncLinkPlan(client, logger, s.spira.projectId, createdForLinks);
            linking = {
              preview: false,
              deferred: sync.deferred.map(d => ({ testSetName: d.testSetName, count: d.keys.length })),
              linked: sync.resolved
                .filter(r => r.linked.length > 0)
                .map(r => ({ testSetName: r.testSetName, count: r.linked.length })),
              pendingTotal: sync.pendingTotal,
              warnings: sync.resolved.flatMap(r => r.warnings).slice(0, 10),
              errors: sync.resolved.filter(r => r.error).map(r => `${r.testSetName}: ${r.error}`),
            };
          } catch (err) {
            linking = { preview: false, error: err instanceof Error ? err.message : String(err) };
          }
        }
      }

      send('complete', {
        dryRun,
        totalAttempted: importResult.totalAttempted,
        successCount: importResult.successCount,
        failureCount: importResult.failureCount,
        foldersCreated: importResult.createdFolders.length,
        durationMs: importResult.duration,
        failures: importResult.failures.slice(0, 20),
        attachments: attachSummary,
        duplicates: dupPlan ? summariseDuplicates(dupPlan, s.spira.projectId) : undefined,
        testSets: testSetSummaries,
        linking,
        // Back-compat: expose the first set under the old key too.
        testSet: testSetSummaries[0],
      });
    } catch (err) {
      send('error', { message: err instanceof Error ? err.message : String(err) });
    } finally {
      res.end();
    }
  });

  // ── Test set link plan: members waiting for their test case to exist ────────
  // Summarises the plan for the product the app is currently bound to. Local
  // file only — no Spira call.
  const summarisePlan = (entries: ReturnType<typeof loadLinkPlan>['entries']) =>
    entries.map(e => ({
      testSetId: e.testSetId,
      testSetName: e.testSetName,
      pendingCount: e.pendingKeys.length,
      projects: [...new Set(e.pendingKeys.map(k => k.split('-')[0]))].sort(),
      sample: e.pendingKeys.slice(0, 8),
    }));

  app.get('/api/link-plan', (_req, res) => {
    const s = loadSettings();
    if (!isConfigured(s)) { res.json({ ok: true, entries: [], pendingTotal: 0 }); return; }
    const plan = loadLinkPlan(s.spira.projectId);
    res.json({
      ok: true,
      productId: s.spira.projectId,
      entries: summarisePlan(plan.entries),
      pendingTotal: plan.entries.reduce((n, e) => n + e.pendingKeys.length, 0),
    });
  });

  // Link whatever can be linked now (e.g. after the other project was imported).
  app.post('/api/link-plan/resolve', async (_req, res) => {
    const s = loadSettings();
    if (!isConfigured(s)) { res.status(400).json({ ok: false, error: 'Configure Spira settings first.' }); return; }
    const logger = createLogger();
    try {
      const client = createSpiraClient(spiraConfigFromSettings(s), logger);
      await client.authenticate();
      const outcome = await resolveLinkPlan(client, logger, loadLinkPlan(s.spira.projectId));
      saveLinkPlan(outcome.plan);
      res.json({
        ok: true,
        linked: outcome.results
          .filter(r => r.linked.length > 0)
          .map(r => ({ testSetName: r.testSetName, count: r.linked.length })),
        warnings: outcome.results.flatMap(r => r.warnings).slice(0, 10),
        errors: outcome.results.filter(r => r.error).map(r => `${r.testSetName}: ${r.error}`),
        entries: summarisePlan(outcome.plan.entries),
        pendingTotal: outcome.plan.entries.reduce((n, e) => n + e.pendingKeys.length, 0),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // SPA fallback
  app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  return app;
}

export function startServer(port = Number(process.env.WEB_PORT ?? 4321)) {
  const app = createServer(port);
  // Loopback only by default; WEB_HOST opts into other interfaces (there is no login).
  const host = process.env.WEB_HOST || '127.0.0.1';
  // Express 5 calls this callback with an error (e.g. port already in use)
  // instead of throwing. Ignoring it printed the "running" line and then quietly
  // exited, leaving whatever server already held the port answering requests.
  const server = app.listen(port, host, (err?: Error) => {
    if (err) return fail(err);
    process.stdout.write(`\n  Spira Importer UI → http://localhost:${port}\n\n`);
  });
  server.on('error', fail);

  function fail(err: Error & { code?: string }) {
    const msg = err.code === 'EADDRINUSE'
      ? `Port ${port} is already in use — another importer server is probably running. Stop it first, or set WEB_PORT to use a different port.`
      : `Could not start the web server: ${err.message}`;
    process.stderr.write(`\n  ✗ ${msg}\n\n`);
    process.exit(1);
  }
}
