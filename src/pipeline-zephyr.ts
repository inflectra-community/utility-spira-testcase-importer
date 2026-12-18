/**
 * Zephyr Bundle Pipeline
 *
 * A streamlined pipeline path for importing Zephyr Scale JSON bundles.
 * Skips heuristics/LLM entirely — the data is already structured.
 *
 * Flow:
 *   Phase 1: Authenticate against Spira + fetch metadata
 *   Phase 2: Parse Zephyr bundle → TransformedTestCase[]
 *   Phase 3: Resolve Zephyr names (priority, status, component, custom properties) to Spira IDs
 *   Phase 4: Validate
 *   Phase 5: User approval
 *   Phase 6: Import (folders + test cases + test steps)
 *   Phase 7: Upload inline image attachments
 *   Phase 8: Summary + persist log
 */

import { select } from '@inquirer/prompts';
import * as path from 'node:path';
import type { ImporterConfig } from './types/config.js';
import type { Logger } from './logger/index.js';
import type { TemplateMetadata } from './types/spira.js';
import type { TransformedTestCase } from './types/transform.js';
import { createSpiraClient } from './spira/client.js';
import { fetchAllMetadata } from './spira/metadata.js';
import { createValidationEngine } from './validator/index.js';
import { createImportEngine } from './importer/index.js';
import { parseZephyrBundle, type ZephyrBundleResult, type ZephyrAttachmentRef } from './parser/zephyr-bundle.js';
import { uploadAttachments, type PendingAttachment } from './importer/attachment-handler.js';
import { importTestSet, type TestSetImportResult } from './importer/test-set-importer.js';
import { createTestSetFolderResolver } from './importer/test-set-folder-resolver.js';
import { syncLinkPlan, type CreatedTestSetLinks } from './importer/link-plan.js';
import { applyFieldRedirects, loadFieldRedirects } from './importer/field-redirects.js';
import { checkTemplateHealth, describeTemplateProblems } from './spira/template-health.js';
import { evaluateGapGuard, type GapGuardDecision } from './importer/gap-guard.js';
import type { SpiraApiClient } from './spira/client.js';
import { resolveFieldTypeNames, FieldTypeArgError } from './provisioner/field-type-args.js';
import {
  runZephyrProvisioning, hasProvisioningWork, provisioningFailures,
  planLines, resultLines, manualFieldsLines, sharedTemplateRefusalLines,
  SHARED_REFUSAL_HEADLINE, MANUAL_FIELDS_HEADLINE,
} from './provisioner/zephyr-provision.js';
import {
  loadExistingState, planDuplicates, buildKeyToTestCaseId,
  skippedMessage, skippedListLines, skippedTestSetMessage, nothingToDoMessage,
} from './importer/duplicates.js';

/** Prints a titled box of plain-text lines in the CLI's box style. */
function writeBox(stream: NodeJS.WriteStream, colour: string, title: string, lines: string[]): void {
  const BOLD = '\x1b[1m';
  const RESET = '\x1b[0m';
  const width = 63;
  stream.write(`\n${colour}${BOLD}┌${'─'.repeat(width)}┐${RESET}\n`);
  stream.write(`${BOLD}│  ${title}${RESET}\n`);
  stream.write(`├${'─'.repeat(width)}┤${RESET}\n`);
  for (const line of lines) stream.write(`│${RESET}  ${line}\n`);
  stream.write(`${BOLD}└${'─'.repeat(width)}┘${RESET}\n\n`);
}

function printGapGuard(decision: GapGuardDecision): void {
  const DIM = '\x1b[2m';
  const YELLOW = '\x1b[33m';
  const RED = '\x1b[31m';
  const RESET = '\x1b[0m';
  if (decision.action === 'block') {
    writeBox(process.stderr, RED, decision.headline, decision.lines);
  } else if (decision.action !== 'none') {
    writeBox(process.stdout, YELLOW, decision.headline, decision.lines);
  }
  for (const line of decision.info) process.stdout.write(`  ${DIM}${line}${RESET}\n`);
  if (decision.info.length > 0) process.stdout.write('\n');
}

/**
 * --provision: creates what the template lacks (the same logic as the web UI's
 * "Apply to Spira now"). Returns an exit code when the run must stop here, or
 * `applied: true` when Spira changed and the metadata has to be fetched again.
 * With --dry-run it only prints the plan and writes nothing.
 */
async function provisionFromCli(
  config: ImporterConfig,
  client: SpiraApiClient,
  gaps: ZephyrGapAnalysis,
  metadata: TemplateMetadata,
  logger: Logger,
): Promise<{ exitCode?: number; applied?: boolean }> {
  const GREEN = '\x1b[32m';
  const YELLOW = '\x1b[33m';
  const RED = '\x1b[31m';
  const stop = (headline: string, lines: string[]) => {
    logger.error(headline);
    for (const line of lines) logger.error(line);
    writeBox(process.stderr, RED, headline, lines);
    return { exitCode: 1 };
  };

  let fieldTypes;
  try {
    fieldTypes = resolveFieldTypeNames(config.fieldTypes ?? {}, gaps.sourceFields.map(s => s.sourceName));
  } catch (err) {
    if (err instanceof FieldTypeArgError) return stop('Invalid --field-type', [err.message, 'Nothing was changed and nothing was imported.']);
    throw err;
  }

  if (!hasProvisioningWork(gaps, fieldTypes)) {
    logger.info('--provision: nothing to provision.');
    process.stdout.write('--provision: nothing to provision. Every field, list value and component the bundle uses is already in the template.\n\n');
    return {};
  }

  logger.info(`--provision: ${config.dryRun ? 'planning' : 'provisioning'} the template of product ${config.spira.projectId}...`);
  let outcome;
  try {
    outcome = await runZephyrProvisioning(client, {
      gaps, metadata, fieldTypes,
      productId: config.spira.projectId,
      baseUrl: config.spira.baseUrl,
      confirmShared: config.confirmShared ?? false,
      dryRun: config.dryRun,
    }, logger);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return stop('Provisioning failed', [
      message,
      'Spira rejected or did not answer a provisioning request. Nothing was imported.',
      'What was created before the error stays in Spira; run the command again to continue (existing fields and lists are reused).',
    ]);
  }

  switch (outcome.kind) {
    case 'template-broken':
      return stop('Provisioning stopped: the template has a broken custom field', [outcome.error]);
    case 'needs-shared-confirm':
      return stop(SHARED_REFUSAL_HEADLINE, sharedTemplateRefusalLines(config.spira.projectId, outcome.templateId, outcome.products));
    case 'dry-run': {
      const lines = planLines(outcome.plan, outcome.otherProducts, config.confirmShared ?? false);
      logger.info('--provision --dry-run: ' + lines.join(' | '));
      writeBox(process.stdout, YELLOW, '--provision (dry run): what would be set up in the template', lines);
      return {};
    }
    case 'applied': {
      const { result } = outcome;
      const lines = resultLines(result);
      logger.info('Provisioning: ' + lines.join(' | '));
      writeBox(process.stdout, GREEN, `Provisioned the template of product ${config.spira.projectId}`, lines);
      const failures = provisioningFailures(result);
      if (failures.length > 0) {
        return stop('Provisioning failed, nothing was imported', [
          ...failures,
          'Nothing is rolled back beyond removing a field Spira stored incorrectly. Fix the cause and run the command again;',
          'what already exists is reused.',
        ]);
      }
      if (outcome.templateBroken) return stop('Provisioning left a broken custom field', [outcome.templateBroken]);
      if (result.manualFields.length > 0) {
        return stop(MANUAL_FIELDS_HEADLINE, manualFieldsLines(result, outcome.adminUrl!));
      }
      return { applied: true };
    }
  }
}

/**
 * Runs the Zephyr bundle import pipeline.
 * Returns the process exit code: 0 normally, 1 when a real import is stopped
 * because the template is missing fields/lists/components (see --allow-gaps and
 * --provision), or when provisioning could not finish.
 */
export async function runZephyrPipeline(
  config: ImporterConfig,
  logger: Logger,
): Promise<number> {
  // ANSI codes
  const DIM = '\x1b[2m';
  const BOLD = '\x1b[1m';
  const CYAN = '\x1b[36m';
  const GREEN = '\x1b[32m';
  const YELLOW = '\x1b[33m';
  const RED = '\x1b[31m';
  const RESET = '\x1b[0m';

  // Configuration banner
  process.stdout.write(`\n${CYAN}${BOLD}─── Spira Import (Zephyr Bundle) ───${RESET}\n`);
  process.stdout.write(`  ${BOLD}Spira URL:${RESET}     ${config.spira.baseUrl}\n`);
  process.stdout.write(`  ${BOLD}Project ID:${RESET}    ${config.spira.projectId}\n`);
  process.stdout.write(`  ${BOLD}Username:${RESET}      ${config.spira.username}\n`);
  process.stdout.write(`  ${BOLD}API Key:${RESET}       ${DIM}(hidden)${RESET}\n`);
  process.stdout.write(`  ${BOLD}Source:${RESET}        ${config.sourceFile} ${DIM}(Zephyr Scale bundle)${RESET}\n`);
  process.stdout.write(`  ${BOLD}Dry Run:${RESET}       ${config.dryRun ? 'Yes' : 'No'}\n`);
  if (config.rootFolder) {
    process.stdout.write(`  ${BOLD}Root Folder:${RESET}   ${config.rootFolder}\n`);
  }
  process.stdout.write(`${CYAN}${'─'.repeat(37)}${RESET}\n\n`);

  // Phase 1: Connect & Authenticate
  logger.info('Phase 1: Connecting to Spira...');
  const spiraClient = createSpiraClient(config.spira, logger);
  await spiraClient.authenticate();

  // Phase 1b: Retrieve Template Metadata
  logger.info('Phase 1b: Retrieving template metadata...');
  const metadataResult = await fetchAllMetadata(spiraClient, config.spira, spiraClient.getTemplateId(), logger);
  let metadata: TemplateMetadata = metadataResult.metadata;
  if (metadataResult.failures.length > 0) {
    logger.warn(`Some metadata could not be retrieved: ${metadataResult.failures.map(f => f.field).join(', ')}`);
  }
  logger.info(`Retrieved metadata: ${metadata.customProperties.length} custom properties, ` +
    `${metadata.priorities.length} priorities, ${metadata.statuses.length} statuses`);

  // A broken custom field makes every test case in the product unopenable, so
  // importing would only add more of them. Stop here.
  const templateProblems = await checkTemplateHealth(spiraClient);
  if (templateProblems.length > 0) {
    const message = describeTemplateProblems(templateProblems, spiraClient.getTemplateId());
    logger.error(message);
    process.stderr.write(`\n❌ ${message}\n`);
    await logger.persist(config.logFile);
    return 0;
  }

  // Phase 2: Parse Zephyr Bundle
  logger.info('Phase 2: Parsing Zephyr Scale bundle...');
  const bundleResult: ZephyrBundleResult = parseZephyrBundle(config.sourceFile);
  logger.info(`Parsed ${bundleResult.testCases.length} test case(s) from bundle.`);

  if (bundleResult.manifest) {
    process.stdout.write(`${DIM}${bundleResult.manifest.trim()}${RESET}\n\n`);
  }

  if (bundleResult.testCases.length === 0) {
    logger.error('No test cases found in bundle.');
    process.stderr.write('\n❌ The bundle contains no test cases. Nothing to import.\n');
    return 0;
  }

  // Capture Zephyr key → sourceRowIndex BEFORE resolution (which deletes _zephyrMeta).
  // Needed to link test set members to their created Spira test case IDs later.
  const keyToRowIndex = new Map<string, number>();
  for (const tc of bundleResult.testCases) {
    const key = (tc as any)._zephyrMeta?.key as string | undefined;
    if (key) keyToRowIndex.set(key, tc.sourceRowIndex);
  }

  // Source fields replaced by a field of a different type (set up in the web UI)
  // send their values to the replacement field.
  const redirected = applyFieldRedirects(bundleResult.testCases, loadFieldRedirects(config.spira.projectId), metadata);
  for (const m of redirected.missing) {
    logger.warn(`"${m.source}" was set to go to replacement field "${m.target}", which isn't in Spira yet (create it in Administration → Custom Properties) — using normal matching for now.`);
  }

  // Gap guard. The web UI can create missing fields, list values and components;
  // the CLI cannot, and importing without them drops those values from every
  // test case. Analysed BEFORE resolution, which strips the data it needs.
  let gaps = analyzeZephyrGaps(bundleResult.testCases, metadata);

  // --provision: create what is missing, then carry on with fresh metadata so
  // the new fields, lists and components resolve.
  if (config.provision) {
    const provisioned = await provisionFromCli(config, spiraClient, gaps, metadata, logger);
    if (provisioned.exitCode) {
      await logger.persist(config.logFile);
      return provisioned.exitCode;
    }
    if (provisioned.applied) {
      metadata = (await fetchAllMetadata(spiraClient, config.spira, spiraClient.getTemplateId(), logger)).metadata;
      const again = applyFieldRedirects(bundleResult.testCases, loadFieldRedirects(config.spira.projectId), metadata);
      for (const m of again.missing) {
        logger.warn(`"${m.source}" was set to go to replacement field "${m.target}", which isn't in Spira yet — using normal matching for now.`);
      }
      gaps = analyzeZephyrGaps(bundleResult.testCases, metadata);
    }
  }

  const guard = evaluateGapGuard({
    gaps,
    dryRun: config.dryRun,
    allowGaps: config.allowGaps ?? false,
    productId: config.spira.projectId,
  });
  printGapGuard(guard);
  if (guard.action === 'block') {
    logger.error(guard.headline);
    for (const line of guard.lines) logger.error(line);
    await logger.persist(config.logFile);
    return 1;
  }
  if (guard.action !== 'none') logger.warn(guard.headline);

  // Phase 3: Resolve Zephyr names to Spira IDs
  logger.info('Phase 3: Resolving Zephyr field values to Spira IDs...');
  const resolutionWarnings = resolveZephyrMetadata(bundleResult.testCases, metadata);
  for (const warn of resolutionWarnings) {
    logger.warn(warn);
  }

  // Apply root folder prefix if configured
  if (config.rootFolder) {
    for (const tc of bundleResult.testCases) {
      if (tc.folderPath) {
        tc.folderPath = `${config.rootFolder}/${tc.folderPath}`.replace(/\/+/g, '/');
      } else {
        tc.folderPath = config.rootFolder;
      }
    }
    logger.info(`Root folder: "${config.rootFolder}" — all test cases will be imported under this folder.`);
  }

  // Phase 4: Validate
  logger.info('Phase 4: Validating transformed data...');
  const validator = createValidationEngine();
  const validationResult = validator.validate(bundleResult.testCases, metadata);
  logger.info(`Validation: ${validationResult.stats.validTestCases}/${validationResult.stats.totalTestCases} valid, ` +
    `${validationResult.stats.errorCount} errors, ${validationResult.stats.warningCount} warnings`);

  // Duplicate check: skip test cases (and Test Sets) already in this product.
  // Matches on the [Source: KEY] tag; reads only (GET).
  logger.info('Reading existing test cases and test sets to detect duplicates...');
  const existing = await loadExistingState(spiraClient);
  const dup = planDuplicates({
    testCases: bundleResult.testCases,
    keyToRowIndex,
    testSets: bundleResult.testSets,
    existing,
  });
  const importable = dup.toImport;
  if (dup.skipped.length > 0) {
    logger.info(skippedMessage(dup.skipped.length, config.dryRun));
    process.stdout.write(`\n${YELLOW}${skippedMessage(dup.skipped.length, config.dryRun)}${RESET}\n`);
    for (const line of skippedListLines(dup.skipped)) process.stdout.write(`  ${DIM}${line}${RESET}\n`);
  }
  if (dup.testSetsSkipped.length > 0) {
    logger.info(skippedTestSetMessage(dup.testSetsSkipped, config.dryRun));
    process.stdout.write(`\n${YELLOW}${skippedTestSetMessage(dup.testSetsSkipped, config.dryRun)}${RESET}\n`);
  }
  if (dup.nothingToDo) {
    logger.info(nothingToDoMessage(config.spira.projectId));
    process.stdout.write(`\n${GREEN}${nothingToDoMessage(config.spira.projectId)}${RESET}\n`);
    await logger.persist(config.logFile);
    return 0;
  }

  // Display summary
  process.stdout.write(`\n${CYAN}${BOLD}┌─────────────────────────────────────────────────────────────┐${RESET}\n`);
  process.stdout.write(`${CYAN}${BOLD}│  Zephyr Bundle Import Summary                               │${RESET}\n`);
  process.stdout.write(`${CYAN}├─────────────────────────────────────────────────────────────┤${RESET}\n`);
  process.stdout.write(`│  Test cases:        ${BOLD}${importable.length}${RESET}${dup.skipped.length > 0 ? ` ${DIM}(${dup.skipped.length} already exist, skipped)${RESET}` : ''}\n`);
  process.stdout.write(`│  Total test steps:  ${BOLD}${importable.reduce((sum, tc) => sum + tc.testSteps.length, 0)}${RESET}\n`);
  process.stdout.write(`│  Inline images:     ${BOLD}${bundleResult.pendingAttachments.length}${RESET}\n`);
  if (dup.testSetsToCreate.length === 1) {
    const ts = dup.testSetsToCreate[0];
    process.stdout.write(`│  Test set:          ${BOLD}${ts.name.slice(0, 40)}${RESET} ${DIM}(${ts.memberKeys.length} members)${RESET}\n`);
  } else if (dup.testSetsToCreate.length > 1) {
    process.stdout.write(`│  Test sets:         ${BOLD}${dup.testSetsToCreate.length}${RESET} ${DIM}(one per cycle)${RESET}\n`);
  }
  process.stdout.write(`│  Validation:        ${validationResult.isValid ? GREEN + 'PASS' : RED + validationResult.stats.errorCount + ' errors'}${RESET}\n`);

  if (resolutionWarnings.length > 0) {
    process.stdout.write(`│  Warnings:          ${YELLOW}${resolutionWarnings.length}${RESET}\n`);
    for (const w of resolutionWarnings.slice(0, 5)) {
      process.stdout.write(`│    ${DIM}${w.slice(0, 55)}${RESET}\n`);
    }
    if (resolutionWarnings.length > 5) {
      process.stdout.write(`│    ${DIM}... and ${resolutionWarnings.length - 5} more${RESET}\n`);
    }
  }

  // List test cases
  process.stdout.write(`${CYAN}├─────────────────────────────────────────────────────────────┤${RESET}\n`);
  const keyByRow = new Map([...keyToRowIndex].map(([k, r]) => [r, k] as const));
  for (const tc of importable) {
    const key = keyByRow.get(tc.sourceRowIndex) ?? '?';
    const steps = tc.testSteps.length;
    process.stdout.write(`│  ${GREEN}${key}${RESET}  ${tc.name.slice(0, 40)}${tc.name.length > 40 ? '...' : ''} ${DIM}(${steps} steps)${RESET}\n`);
  }
  process.stdout.write(`${CYAN}${BOLD}└─────────────────────────────────────────────────────────────┘${RESET}\n\n`);

  // Phase 5: Approval
  const approvalChoice = await select({
    message: validationResult.isValid
      ? `Import ${importable.length} test cases?`
      : `There are ${validationResult.stats.errorCount} validation errors. Proceed anyway?`,
    choices: [
      { name: config.dryRun ? 'Proceed (dry-run mode)' : 'Proceed with import', value: 'proceed' },
      { name: 'Abort import', value: 'abort' },
    ],
  });

  if (approvalChoice === 'abort') {
    logger.info('Import aborted by user.');
    process.stdout.write('\nImport aborted.\n');
    await logger.persist(config.logFile);
    return 0;
  }

  // Phase 6: Import
  if (config.dryRun) {
    logger.info('Dry-run mode: skipping actual import.');
    process.stdout.write('\n🔍 DRY-RUN MODE: No data was sent to Spira.\n');
  }

  logger.info(`Phase 6: ${config.dryRun ? 'Dry-run' : 'Importing'} ${importable.length} test cases...`);

  const importEngine = createImportEngine({
    client: spiraClient,
    logger,
    customPropertyDefinitions: metadata.customProperties,
    existingFolders: metadata.existingFolders,
    pathSeparator: '/',
  });

  const importResult = await importEngine.import(importable, {
    dryRun: config.dryRun,
    onProgress: (current, total, item) => {
      process.stdout.write(`\r  [${current}/${total}] ${item}`);
    },
  });

  process.stdout.write('\n\n');

  // Phase 7: Upload inline image attachments
  if (!config.dryRun && bundleResult.pendingAttachments.length > 0 && importResult.createdTestCases.size > 0) {
    logger.info(`Phase 7: Uploading ${bundleResult.pendingAttachments.length} inline image(s)...`);

    const pendingUploads: PendingAttachment[] = [];
    for (const ref of bundleResult.pendingAttachments) {
      const testCaseId = importResult.createdTestCases.get(ref.testCaseIndex);
      if (!testCaseId) continue;

      pendingUploads.push({
        testCaseId,
        sourceRowIndex: ref.testCaseIndex,
        filename: path.basename(ref.localPath),
        filePath: ref.localPath,
      });
    }

    if (pendingUploads.length > 0) {
      const attachResult = await uploadAttachments(pendingUploads, {
        client: spiraClient,
        logger,
        projectId: config.spira.projectId,
        baseDir: process.cwd(),
      });
      process.stdout.write(`  Attachments: ${attachResult.successCount} uploaded, ${attachResult.skippedCount} skipped, ${attachResult.failureCount} failed\n`);
    }
  }

  // Phase 7.5: Create Test Sets from the Zephyr cycle(s). A nested-format
  // project may contain several cycles; each becomes its own Spira Test Set.
  const testSetResults: TestSetImportResult[] = [];
  const createdForLinks: CreatedTestSetLinks[] = [];
  if (dup.testSetsToCreate.length > 0) {
    // Build Zephyr key → created Spira test case ID.
    // In dry-run no test cases are created, so use the row index as a placeholder
    // ID purely to let the planner show which members (and order) would be mapped.
    // Test cases skipped as duplicates map to their EXISTING id, so a partial
    // earlier import can be completed by re-running.
    const keyToTestCaseId = buildKeyToTestCaseId({
      keyToRowIndex,
      createdByRow: importResult.createdTestCases,
      existingIdByKey: dup.existingIdByKey,
      dryRun: config.dryRun,
    });

    const existingTestSetFolders = config.dryRun ? [] : await spiraClient.getTestSetFolders();
    // Share one folder resolver across all sets so a shared folder path isn't
    // recreated for each cycle.
    const sharedFolderResolver = config.dryRun
      ? undefined
      : createTestSetFolderResolver(spiraClient, existingTestSetFolders, logger, '/');

    logger.info(`Phase 7.5: Creating ${dup.testSetsToCreate.length} Test Set(s)...`);

    for (const testSet of dup.testSetsToCreate) {
      const testSetResult = await importTestSet(
        { testSet, keyToTestCaseId },
        {
          client: spiraClient,
          logger,
          existingTestSetFolders,
          rootFolder: config.rootFolder,
          folderResolver: sharedFolderResolver,
        },
        { dryRun: config.dryRun },
      );
      testSetResults.push(testSetResult);

      for (const w of testSetResult.warnings) logger.warn(w);
      if (testSetResult.error) {
        process.stdout.write(`  ${RED}Test Set "${testSetResult.testSetName}" failed: ${testSetResult.error}${RESET}\n`);
      } else if (config.dryRun) {
        process.stdout.write(`  ${DIM}Would create Test Set:${RESET} "${testSetResult.testSetName}"\n`);
        const members = testSetResult.plannedMembers ?? [];
        members.forEach((key, i) => {
          process.stdout.write(`    ${DIM}${i + 1}. ${key}${RESET}\n`);
        });
        if (testSetResult.membersSkipped > 0) {
          process.stdout.write(`    ${YELLOW}${testSetResult.membersSkipped} member(s) would be deferred to the link plan${RESET}\n`);
        }
      } else {
        process.stdout.write(`  Test Set: "${testSetResult.testSetName}" created ` +
          `(${testSetResult.membersAdded} members` +
          `${testSetResult.membersSkipped > 0 ? `, ${testSetResult.membersSkipped} to link later` : ''}` +
          `${testSetResult.orderingApplied ? ', ordered' : ''})\n`);
      }

      if (testSetResult.testSetId !== undefined && !testSetResult.error) {
        createdForLinks.push({
          testSetId: testSetResult.testSetId,
          testSetName: testSetResult.testSetName,
          orderedKeys: testSet.memberKeys,
          deferredKeys: testSetResult.deferredKeys,
        });
      }
    }

    // Members whose test case isn't in this run (e.g. another project's) are not
    // dropped: save them to the product's link plan and link whatever already exists.
    if (!config.dryRun) {
      try {
        const sync = await syncLinkPlan(spiraClient, logger, config.spira.projectId, createdForLinks);
        const linked = sync.resolved.reduce((n, r) => n + r.linked.length, 0);
        if (linked > 0) {
          process.stdout.write(`  ${GREEN}Linked ${linked} test set member(s) to test cases already in this product.${RESET}\n`);
        }
        if (sync.pendingTotal > 0) {
          process.stdout.write(
            `  ${YELLOW}${sync.pendingTotal} test set member(s) are waiting for their test case. ` +
            `They will be linked on the next import into this product.${RESET}\n` +
            `  ${DIM}Link plan: ${sync.planFile}${RESET}\n`,
          );
        }
      } catch (err) {
        logger.warn(`Could not update the test set link plan: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      const deferredCount = testSetResults.reduce((n, r) => n + r.deferredKeys.length, 0);
      if (deferredCount > 0) {
        process.stdout.write(
          `  ${YELLOW}${deferredCount} test set member(s) belong to test cases not in this bundle; ` +
          `a real import saves them to a link plan.${RESET}\n`,
        );
      }
    }
  }

  // Phase 8: Summary
  const mode = config.dryRun ? 'DRY-RUN ' : '';
  process.stdout.write(`${CYAN}${BOLD}${'='.repeat(63)}${RESET}\n`);
  process.stdout.write(`  ${BOLD}${mode}Import Summary (Zephyr Bundle)${RESET}\n`);
  process.stdout.write(`${CYAN}${BOLD}${'='.repeat(63)}${RESET}\n`);
  process.stdout.write(`  Total attempted:  ${BOLD}${importResult.totalAttempted}${RESET}\n`);
  process.stdout.write(`  Successful:       ${GREEN}${BOLD}${importResult.successCount}${RESET}\n`);
  process.stdout.write(`  Failed:           ${importResult.failureCount > 0 ? RED + BOLD : DIM}${importResult.failureCount}${RESET}\n`);
  process.stdout.write(`  Folders created:  ${importResult.createdFolders.length}\n`);
  const createdSets = testSetResults.filter(r => !r.error);
  if (createdSets.length === 1) {
    const r = createdSets[0];
    process.stdout.write(`  Test set:         ${GREEN}${BOLD}${r.membersAdded}${RESET} member(s)${r.orderingApplied ? ' (ordered)' : ''}\n`);
  } else if (createdSets.length > 1) {
    const totalMembers = createdSets.reduce((n, r) => n + r.membersAdded, 0);
    process.stdout.write(`  Test sets:        ${GREEN}${BOLD}${createdSets.length}${RESET} (${totalMembers} member(s) total)\n`);
  }
  if (dup.skipped.length > 0) {
    process.stdout.write(`  Skipped (exist):  ${YELLOW}${BOLD}${dup.skipped.length}${RESET} ${DIM}(already in this product)${RESET}\n`);
  }
  if (dup.testSetsSkipped.length > 0) {
    process.stdout.write(`  Test sets skipped: ${YELLOW}${BOLD}${dup.testSetsSkipped.length}${RESET} ${DIM}(already in this product)${RESET}\n`);
  }
  process.stdout.write(`  Duration:         ${(importResult.duration / 1000).toFixed(1)}s\n`);

  if (importResult.failures.length > 0) {
    process.stdout.write(`\n  ${RED}${BOLD}Failures:${RESET}\n`);
    for (const f of importResult.failures.slice(0, 10)) {
      process.stdout.write(`    ${RED}x${RESET} "${f.testCaseName}": ${DIM}${f.error}${RESET}\n`);
    }
    if (importResult.failures.length > 10) {
      process.stdout.write(`    ${DIM}... and ${importResult.failures.length - 10} more (see log file)${RESET}\n`);
    }
  }

  process.stdout.write(`${CYAN}${BOLD}${'='.repeat(63)}${RESET}\n`);

  await logger.persist(config.logFile);
  logger.info(`Log persisted to: ${config.logFile ?? 'import-log-<timestamp>.json'}`);
  return 0;
}

// --- Internal: Name-to-ID resolution ---

/**
 * Fuzzy name matching for resolving source values to Spira entries.
 * Cascading strategy:
 *   1. Exact match (case-insensitive)
 *   2. Contains match — target name contains source value (e.g. "2 - High" contains "High")
 *   3. Source contains target — source value contains target name stripped of prefix
 *   4. Numeric prefix strip — remove "1 - ", "2 - " etc. and compare remainder
 *
 * Returns the first match found, or undefined if nothing matches.
 */
export function fuzzyMatchName<T>(
  sourceValue: string,
  candidates: T[],
  getName: (item: T) => string,
  isActive?: (item: T) => boolean,
): T | undefined {
  const source = sourceValue.toLowerCase().trim();

  // Filter to active only if predicate provided
  const pool = isActive ? candidates.filter(isActive) : candidates;

  // 1. Exact match
  const exact = pool.find(c => getName(c).toLowerCase().trim() === source);
  if (exact) return exact;

  // 2. Target contains source (e.g. "2 - High" contains "High")
  const containsMatch = pool.find(c => getName(c).toLowerCase().includes(source));
  if (containsMatch) return containsMatch;

  // 3. Source contains target (e.g. "Country Code" contains "Country")
  const sourceContainsTarget = pool.find(c => {
    const target = getName(c).toLowerCase().trim();
    return target.length >= 3 && source.includes(target);
  });
  if (sourceContainsTarget) return sourceContainsTarget;

  // 4. Strip common suffixes ("Code", "ID", "Name", "Value") from source and compare
  const stripSuffix = (s: string) => s.replace(/\s*(code|id|name|value|number|num|no)$/i, '').trim().toLowerCase();
  const strippedSource = stripSuffix(sourceValue);
  if (strippedSource !== source) {
    const suffixMatch = pool.find(c => getName(c).toLowerCase().trim() === strippedSource);
    if (suffixMatch) return suffixMatch;
  }

  // 5. Strip numeric prefix pattern "N - " from target and compare
  const stripPrefix = (s: string) => s.replace(/^\d+\s*[-–—]\s*/, '').toLowerCase().trim();
  const strippedMatch = pool.find(c => stripPrefix(getName(c)) === source);
  if (strippedMatch) return strippedMatch;

  // 6. Source contains stripped target
  const reverseContains = pool.find(c => {
    const stripped = stripPrefix(getName(c));
    return stripped.length >= 3 && source.includes(stripped);
  });
  if (reverseContains) return reverseContains;

  return undefined;
}

/**
 * Canonical comparison key for a list value: case-insensitive, whitespace-collapsed,
 * and with spaces around "/" removed — so "FB03/ VL03N" and "FB03/VL03N", or
 * "ME21N" and "ME21n", compare equal. Used to match AND to de-duplicate values.
 */
export function listValueKey(s: string): string {
  return s
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*\/\s*/g, '/')
    .toLowerCase();
}

/**
 * Strict matcher for custom LIST values (as opposed to field names / priorities,
 * where the looser fuzzyMatchName cascade is what we want).
 *
 * List values are often codes: "VL02N" and "VL02" are different SAP transactions,
 * so the "contains" shortcuts in fuzzyMatchName are wrong here — they silently
 * mapped VL02N onto VL02 and never flagged it as missing. Only two rules apply:
 *   1. same value after normalisation (case / whitespace)
 *   2. the list entry carries a numeric ordering prefix, e.g. "2 - High" ↔ "High"
 */
export function matchListValue<T>(
  value: string,
  candidates: T[],
  getName: (item: T) => string,
  isActive?: (item: T) => boolean,
): T | undefined {
  const key = listValueKey(value);
  const pool = isActive ? candidates.filter(isActive) : candidates;

  const exact = pool.find(c => listValueKey(getName(c)) === key);
  if (exact) return exact;

  const stripPrefix = (s: string) => listValueKey(s.replace(/^\s*\d+\s*[-–—]\s*/, ''));
  return pool.find(c => stripPrefix(getName(c)) === key);
}

/**
 * Splits a Zephyr custom-field value into individual values for list resolution.
 *
 * Zephyr stores multi-value list fields as a single comma-separated string
 * (e.g. "DE, HU, CH"). This splits on commas, trims whitespace, and drops empty
 * entries. A value with no commas yields a single-element array. Non-string
 * values (numbers, booleans) are returned as a single-element array unchanged.
 *
 * Note: list values themselves are assumed not to contain commas. Zephyr list
 * entries are short codes/labels, so this holds for the data we import.
 */
export function splitMultiValue(value: string | number | boolean | number[] | null): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(String);
  const str = String(value);
  if (!str.includes(',')) {
    const trimmed = str.trim();
    return trimmed === '' ? [] : [trimmed];
  }
  return str
    .split(',')
    .map(s => s.trim())
    .filter(s => s !== '');
}

/**
 * Resolves Zephyr name-based values (priority, status, component, custom properties)
 * to Spira numeric IDs using the template metadata.
 *
 * Uses fuzzy matching (contains, prefix-strip) to handle naming differences
 * between Zephyr ("High") and Spira ("2 - High").
 *
 * Mutates testCases in-place. Returns an array of warning messages for unresolved values.
 */
export function resolveZephyrMetadata(
  testCases: TransformedTestCase[],
  metadata: TemplateMetadata,
): string[] {
  const warnings: string[] = [];

  for (const tc of testCases) {
    const meta = (tc as any)._zephyrMeta as {
      priority?: string;
      status?: string;
      component?: string;
      key?: string;
    } | undefined;

    if (!meta) continue;

    // Resolve priority by name (fuzzy)
    if (meta.priority) {
      const match = fuzzyMatchName(
        meta.priority,
        metadata.priorities,
        p => p.name,
        p => p.active,
      );
      if (match) {
        tc.testCasePriorityId = match.priorityId;
      } else {
        warnings.push(`[${meta.key}] Priority "${meta.priority}" not found in Spira template`);
      }
    }

    // Resolve status by name (fuzzy)
    if (meta.status) {
      const match = fuzzyMatchName(
        meta.status,
        metadata.statuses,
        s => s.name,
        s => s.active,
      );
      if (match) {
        tc.testCaseStatusId = match.testCaseStatusId;
      } else {
        warnings.push(`[${meta.key}] Status "${meta.status}" not found in Spira template`);
      }
    }

    // Resolve component by name (fuzzy)
    if (meta.component) {
      const match = fuzzyMatchName(
        meta.component,
        metadata.components,
        c => c.name,
        c => c.active,
      );
      if (match) {
        tc.componentIds = [match.componentId];
      } else {
        warnings.push(`[${meta.key}] Component "${meta.component}" not found in Spira template`);
      }
    }

    // Resolve custom properties by name
    if (tc.customProperties.length > 0) {
      const resolvedCPs: typeof tc.customProperties = [];

      for (const cp of tc.customProperties) {
        const cpWithName = cp as any;
        const cpName: string | undefined = cpWithName.name;

        if (!cpName) {
          resolvedCPs.push(cp);
          continue;
        }

        // An empty source value means "not set": drop it. Passing "" on to a
        // list field stored it as list entry 0, which doesn't exist.
        if (cp.value == null || (typeof cp.value === 'string' && cp.value.trim() === '')) continue;

        // Find the custom property definition by name (fuzzy)
        const cpDef = fuzzyMatchName(
          cpName,
          metadata.customProperties,
          d => d.name,
        );

        if (!cpDef) {
          warnings.push(`[${meta.key}] Custom property "${cpName}" not found in Spira template`);
          continue;
        }

        const isList = cpDef.customPropertyTypeId === 6;
        const isMultiList = cpDef.customPropertyTypeId === 7;

        if ((isList || isMultiList) && cpDef.customListId) {
          const listValues = metadata.customLists.get(cpDef.customListId);
          // A single Zephyr field may carry several comma-separated values
          // (e.g. "DE, HU, CH"). Split and resolve each against the list.
          const rawValues = splitMultiValue(cp.value);

          const resolvedIds: number[] = [];
          for (const raw of rawValues) {
            const valueMatch = listValues
              ? matchListValue(raw, listValues, v => v.name, v => v.active)
              : undefined;
            if (valueMatch) {
              resolvedIds.push(valueMatch.customPropertyValueId);
            } else {
              warnings.push(`[${meta.key}] Custom property "${cpName}" value "${raw}" not in list`);
            }
          }

          if (resolvedIds.length === 0) {
            // Nothing resolved — fall back to the raw text so the data isn't lost.
            resolvedCPs.push({ propertyNumber: cpDef.propertyNumber, value: cp.value });
          } else if (isMultiList) {
            // Multi-select: store all resolved IDs as an array.
            resolvedCPs.push({ propertyNumber: cpDef.propertyNumber, value: resolvedIds });
          } else {
            // Single-select list with multiple source values: only one fits.
            resolvedCPs.push({ propertyNumber: cpDef.propertyNumber, value: resolvedIds[0] });
            if (rawValues.length > 1) {
              warnings.push(
                `[${meta.key}] Custom property "${cpName}" is single-select but had ` +
                `${rawValues.length} values ("${cp.value}"); kept the first. ` +
                `Make it a multi-select list in Spira to keep all values.`,
              );
            }
          }
        } else {
          // Text, integer, etc. — store directly
          resolvedCPs.push({
            propertyNumber: cpDef.propertyNumber,
            value: cp.value,
          });
        }
      }

      tc.customProperties = resolvedCPs;
    }

    // Clean up internal metadata
    delete (tc as any)._zephyrMeta;
  }

  return warnings;
}

// --- Exported: Zephyr gap analysis for SpiraProvisioner export ---

/**
 * A new custom property the Zephyr data references but the template lacks,
 * together with the values seen for it (used to infer list-vs-text + seed a list).
 */
export interface ZephyrNewProperty {
  name: string;
  /** Distinct non-empty values observed across all test cases */
  uniqueValues: string[];
  /**
   * How many values were observed for this property across all test cases,
   * counting repeats (a cell like "DE, HU" contributes two). Together with
   * uniqueValues this gives the cardinality ratio used to tell a controlled
   * vocabulary (few distinct values, seen often) from free text.
   */
  rowCount: number;
  /**
   * True if any source row held more than one value for this property
   * (a comma-separated string, e.g. "DE, HU, CH"). Signals the field should
   * be provisioned as a multi-select list rather than single-select.
   */
  multiValued: boolean;
}

/**
 * An existing list-type custom property that is missing some of the values the
 * Zephyr data uses.
 */
export interface ZephyrMissingListValues {
  propertyName: string;
  existingValues: string[];
  missingValues: string[];
  /** True if any source row held more than one value for this property. */
  multiValued: boolean;
}

/**
 * Values that differ only by case or spacing ("ME21N" / "ME21n", "FB03/ VL03N" /
 * "FB03/VL03N") — near-duplicates that would otherwise become separate list entries.
 */
export interface ZephyrDuplicateGroup {
  /** The Spira field (or new field) the values belong to. */
  property: string;
  /**
   * `source`   — the Zephyr data spells the same value more than one way
   *              (these are merged into one list entry when provisioning).
   * `template` — the Spira list ALREADY contains near-duplicate entries
   *              (reported only; never changed).
   */
  where: 'source' | 'template';
  /** The distinct spellings, e.g. ["ME21N", "ME21n"]. */
  values: string[];
}

/**
 * Every custom field the source uses, and the Spira field its values go to.
 * Drives the per-field type choice in the UI.
 */
export interface ZephyrSourceField {
  /** Field name as it appears in the Zephyr data. */
  sourceName: string;
  /** The existing Spira field the values go to, if there is one. */
  spira?: {
    id: number;
    name: string;
    typeId: number;
    typeName: string;
    customListId?: number;
  };
  /** True when the values go to a replacement field the importer created. */
  redirected: boolean;
  /** Distinct values (comma-split, case/space-normalised; first spelling wins). */
  uniqueValues: string[];
  /** Values observed, with repeats. */
  rowCount: number;
  /** True if any row held more than one comma-separated value. */
  multiValuedInData: boolean;
}

export interface ZephyrGapAnalysis {
  /** Every source custom field and where it lands in Spira. */
  sourceFields: ZephyrSourceField[];
  /** Near-duplicate values found in the source data and in existing Spira lists. */
  duplicates: ZephyrDuplicateGroup[];
  newProperties: ZephyrNewProperty[];
  missingListValues: ZephyrMissingListValues[];
  /**
   * Component names the Zephyr data uses that aren't in the Spira Components
   * field. Components are a built-in artifact field (not a custom field), so the
   * exported SpiraProvisioner file can't express them — but the direct "Apply to
   * Spira" path creates them via the REST API. Surfaced distinctly (deduplicated).
   */
  missingComponents: string[];
  /** Priority/status names not found — informational only (not provisionable). */
  unprovisionableLookups: string[];
}

/**
 * Inspects a freshly-parsed Zephyr bundle against the template metadata and
 * collects the structural gaps, WITHOUT mutating the test cases.
 *
 * Must be called BEFORE resolveZephyrMetadata(), while test cases still carry
 * their `_zephyrMeta` and named custom properties.
 *
 * Mirrors the matching logic in resolveZephyrMetadata so the gaps reported here
 * are exactly the ones resolution would warn about.
 */
export function analyzeZephyrGaps(
  testCases: TransformedTestCase[],
  metadata: TemplateMetadata,
): ZephyrGapAnalysis {
  // Accumulate, per unmatched CP name, the set of values seen.
  // Distinct values per new property, keyed by listValueKey so "ME21N"/"ME21n" or
  // "FB03/ VL03N"/"FB03/VL03N" collapse to one entry (first spelling wins).
  const newProps = new Map<string, Map<string, string>>();
  // Total values observed (with repeats) per new property, for the cardinality ratio.
  const newPropOccurrences = new Map<string, number>();
  // Tracks whether ANY row's raw value for a property name was comma-separated.
  const multiValuedProps = new Set<string>();
  // Every spelling seen per list-like property, grouped by normalised key — a group
  // with more than one spelling is a near-duplicate in the source data.
  const spellings = new Map<string, Map<string, Set<string>>>();
  const noteSpelling = (prop: string, value: string) => {
    if (!spellings.has(prop)) spellings.set(prop, new Map());
    const byKey = spellings.get(prop)!;
    const k = listValueKey(value);
    if (!byKey.has(k)) byKey.set(k, new Set());
    byKey.get(k)!.add(value);
  };
  // Existing list properties the source touches, so their lists can be checked too.
  const touchedLists = new Map<string, number>(); // property name → customListId
  // Per existing list CP name, the set of values seen that aren't in the list.
  const missingByProp = new Map<string, { def: typeof metadata.customProperties[number]; missing: Map<string, string> }>();
  const missingComponents = new Set<string>();
  const unprovisionable = new Set<string>();
  // Per source field (keyed by its Zephyr name): where it lands and its values.
  const sources = new Map<string, {
    def?: typeof metadata.customProperties[number];
    redirected: boolean;
    values: Map<string, string>;
    occurrences: number;
    multi: boolean;
  }>();

  for (const tc of testCases) {
    const meta = (tc as any)._zephyrMeta as { priority?: string; status?: string; component?: string } | undefined;

    // Priority / status gaps — informational (can't be provisioned).
    if (meta?.priority && !fuzzyMatchName(meta.priority, metadata.priorities, p => p.name, p => p.active)) {
      unprovisionable.add(`Priority: ${meta.priority}`);
    }
    if (meta?.status && !fuzzyMatchName(meta.status, metadata.statuses, s => s.name, s => s.active)) {
      unprovisionable.add(`Status: ${meta.status}`);
    }
    // Component gaps — surfaced distinctly; the admin adds these to the Spira
    // Components field manually (SpiraProvisioner can't create components).
    if (meta?.component && !fuzzyMatchName(meta.component, metadata.components, c => c.name, c => c.active)) {
      missingComponents.add(meta.component);
    }

    for (const cp of tc.customProperties) {
      const cpName: string | undefined = (cp as any).name;
      if (!cpName) continue;
      // Split comma-separated multi-values so each is analysed individually.
      const values = splitMultiValue(cp.value);

      const cpDef = fuzzyMatchName(cpName, metadata.customProperties, d => d.name);

      // Record the source field (by its original Zephyr name, even if redirected).
      const sourceName: string = (cp as any).sourceName ?? cpName;
      if (!sources.has(sourceName)) {
        sources.set(sourceName, {
          def: cpDef,
          redirected: (cp as any).sourceName !== undefined,
          values: new Map(),
          occurrences: 0,
          multi: false,
        });
      }
      const src = sources.get(sourceName)!;
      for (const v of values) {
        const k = listValueKey(v);
        if (!src.values.has(k)) src.values.set(k, v);
      }
      src.occurrences += values.length;
      if (values.length > 1) src.multi = true;

      // Key by the matched Spira field name (e.g. source "Country Code" → Spira
      // "Country") so the flag lines up with how gaps are reported below.
      const propKey = cpDef ? cpDef.name : cpName;
      if (values.length > 1) multiValuedProps.add(propKey);
      // A field that's already multi-select in the template stays multi-select.
      if (cpDef?.customPropertyTypeId === 7) multiValuedProps.add(propKey);
      // Record spellings for list-like fields: brand-new fields (which may become
      // lists) and existing list / multi-list fields.
      const listLike = !cpDef || cpDef.customPropertyTypeId === 6 || cpDef.customPropertyTypeId === 7;
      if (listLike) for (const v of values) noteSpelling(propKey, v);
      if (cpDef && listLike && cpDef.customListId) touchedLists.set(cpDef.name, cpDef.customListId);

      if (!cpDef) {
        // New property — accumulate each of its values.
        if (!newProps.has(cpName)) newProps.set(cpName, new Map());
        for (const v of values) {
          const k = listValueKey(v);
          if (!newProps.get(cpName)!.has(k)) newProps.get(cpName)!.set(k, v);
        }
        newPropOccurrences.set(cpName, (newPropOccurrences.get(cpName) ?? 0) + values.length);
        continue;
      }

      // Existing list / multi-list property — check each value against the list.
      const isListType = cpDef.customPropertyTypeId === 6 || cpDef.customPropertyTypeId === 7;
      if (isListType && cpDef.customListId) {
        const listValues = metadata.customLists.get(cpDef.customListId);
        for (const value of values) {
          const inList = listValues && matchListValue(value, listValues, v => v.name, v => v.active);
          if (!inList) {
            if (!missingByProp.has(cpDef.name)) {
              missingByProp.set(cpDef.name, { def: cpDef, missing: new Map() });
            }
            const missing = missingByProp.get(cpDef.name)!.missing;
            const k = listValueKey(value);
            if (!missing.has(k)) missing.set(k, value);
          }
        }
      }
    }
  }

  const newProperties: ZephyrNewProperty[] = [...newProps.entries()].map(([name, values]) => ({
    name,
    uniqueValues: [...values.values()],
    rowCount: newPropOccurrences.get(name) ?? values.size,
    multiValued: multiValuedProps.has(name),
  }));

  const missingListValues: ZephyrMissingListValues[] = [...missingByProp.values()].map(({ def, missing }) => {
    const listValues = def.customListId ? metadata.customLists.get(def.customListId) ?? [] : [];
    return {
      propertyName: def.name,
      existingValues: listValues.map(v => v.name),
      missingValues: [...missing.values()],
      multiValued: multiValuedProps.has(def.name),
    };
  });

  // Near-duplicate detection.
  const duplicates: ZephyrDuplicateGroup[] = [];
  //  - in the source: one value spelled more than one way
  for (const [property, byKey] of spellings) {
    for (const forms of byKey.values()) {
      if (forms.size > 1) duplicates.push({ property, where: 'source', values: [...forms].sort() });
    }
  }
  //  - in Spira: the existing list already holds near-duplicate entries
  for (const [property, listId] of touchedLists) {
    const groups = new Map<string, string[]>();
    for (const v of metadata.customLists.get(listId) ?? []) {
      const k = listValueKey(v.name);
      groups.set(k, [...(groups.get(k) ?? []), v.name]);
    }
    for (const forms of groups.values()) {
      if (forms.length > 1) duplicates.push({ property, where: 'template', values: [...forms].sort() });
    }
  }

  const sourceFields: ZephyrSourceField[] = [...sources.entries()].map(([sourceName, s]) => ({
    sourceName,
    spira: s.def
      ? {
          id: s.def.customPropertyId,
          name: s.def.name,
          typeId: s.def.customPropertyTypeId,
          typeName: s.def.customPropertyTypeName,
          customListId: s.def.customListId,
        }
      : undefined,
    redirected: s.redirected,
    uniqueValues: [...s.values.values()],
    rowCount: s.occurrences,
    multiValuedInData: s.multi,
  }));

  return {
    sourceFields,
    duplicates,
    newProperties,
    missingListValues,
    missingComponents: [...missingComponents].sort(),
    unprovisionableLookups: [...unprovisionable],
  };
}
