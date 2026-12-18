#!/usr/bin/env node
/**
 * CLI Entry Point — spira-import
 *
 * Parses command-line arguments via Commander.js, loads configuration
 * with environment variable fallbacks, and launches the import pipeline.
 */

import { Command } from 'commander';
import { loadConfig, ConfigValidationError, type CliArgs } from './config/index.js';
import { createLogger } from './logger/index.js';
import { runPipeline } from './pipeline.js';
import { runZephyrPipeline } from './pipeline-zephyr.js';
import { isZephyrBundle } from './parser/zephyr-bundle.js';
import { createStrategy, getSupportedArtifactTypes } from './strategies/index.js';

const program = new Command();

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

program
  .name('spira-import')
  .description('LLM-assisted artifact importer for Spira (test cases, requirements, and more)')
  .version('0.1.0')
  .option('--source-file <path>', 'Path to Excel file or Zephyr bundle directory (env: SOURCE_PATH)')
  .option('--provider <provider>', 'LLM provider: openai, anthropic, or bedrock (env: LLM_PROVIDER)')
  .option('--model <model>', 'LLM model name (env: LLM_MODEL)')
  .option('--spira-url <url>', 'Spira instance base URL (env: SPIRA_URL)')
  .option('--username <username>', 'Spira username (env: SPIRA_USERNAME)')
  .option('--api-key <key>', 'Spira API key (env: SPIRA_API_KEY)')
  .option('--project-id <id>', 'Spira project ID', parseInt)
  .option('--llm-api-key <key>', 'LLM provider API key (env: LLM_API_KEY)')
  .option('--region <region>', 'AWS region for Bedrock provider (env: AWS_REGION)')
  .option('--dry-run', 'Validate and transform without importing to Spira', false)
  .option('--allow-gaps', 'Zephyr: import even if the template is missing custom fields, list values or components (those values are left out)', false)
  .option('--provision', 'Zephyr: create the missing custom fields, lists, list values and components in Spira before importing (with --dry-run: show the plan only)', false)
  .option('--field-type <spec>', 'Zephyr, with --provision: type for a field, "<Zephyr field name>=<text|select|multiselect|auto>" (repeatable; default auto)', collectOption, [])
  .option('--confirm-shared', 'Zephyr, with --provision: allow changing a template that other products also use', false)
  .option('--log-file <path>', 'Custom log file output path')
  .option('--sheet <name>', 'Worksheet name to use (skips interactive selection)')
  .option('--root-folder <name>', 'Root folder for imported test cases (env: ROOT_FOLDER)')
  .option('--artifact-type <type>', `Artifact type to import: ${getSupportedArtifactTypes().join(', ')}`, 'test-case')
  .action(async (options) => {
    const logger = createLogger();
    logger.info(`Node ${process.version}`);

    try {
      const cliArgs: CliArgs = {
        spiraUrl: options.spiraUrl,
        username: options.username,
        apiKey: options.apiKey,
        projectId: options.projectId,
        provider: options.provider as 'openai' | 'anthropic' | 'bedrock',
        model: options.model,
        llmApiKey: options.llmApiKey,
        region: options.region,
        sourceFile: options.sourceFile,
        dryRun: options.dryRun,
        logFile: options.logFile,
        rootFolder: options.rootFolder,
        allowGaps: options.allowGaps,
        provision: options.provision,
        fieldType: options.fieldType,
        confirmShared: options.confirmShared,
      };

      const config = loadConfig(cliArgs);

      // Auto-detect source format: Zephyr bundle (directory) vs Excel (file)
      if (isZephyrBundle(config.sourceFile)) {
        logger.info(`Detected Zephyr Scale bundle: ${config.sourceFile}`);
        const exitCode = await runZephyrPipeline(config, logger);
        if (exitCode) process.exit(exitCode);
      } else {
        const strategy = createStrategy(options.artifactType);
        await runPipeline(config, logger, { strategy, sheetName: options.sheet });
      }
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        process.stderr.write(`\n❌ Configuration Error:\n${error.message}\n\n`);
        process.exit(1);
      }

      const message = error instanceof Error ? error.message : String(error);
      logger.error(`Fatal error: ${message}`);
      await logger.persist(options.logFile);
      process.stderr.write(`\n❌ Fatal Error: ${message}\n`);
      process.exit(1);
    }
  });

program.parse();
