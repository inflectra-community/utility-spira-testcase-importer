/**
 * Configuration interfaces and Zod validation schemas for the importer tool.
 * Covers Spira connection settings, LLM provider configuration, and overall importer options.
 */

import { z } from 'zod';

// --- Zod Schemas ---

export const SpiraConfigSchema = z.object({
  baseUrl: z.url(),
  username: z.string().min(1, 'Username is required'),
  apiKey: z.string().min(1, 'API key is required'),
  projectId: z.number().int().positive('Project ID must be a positive integer'),
});

export const LLMConfigSchema = z.object({
  provider: z.enum(['openai', 'anthropic', 'bedrock']).optional(),
  model: z.string().optional(),
  apiKey: z.string().optional(),
  region: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
});

export const ImporterConfigSchema = z.object({
  spira: SpiraConfigSchema,
  llm: LLMConfigSchema,
  sourceFile: z.string().min(1, 'Source file path is required'),
  dryRun: z.boolean(),
  logFile: z.string().optional(),
  rootFolder: z.string().optional(),
  /** Zephyr CLI: import even when the template lacks fields/lists/components (values are dropped with warnings). */
  allowGaps: z.boolean().optional(),
  /** Zephyr CLI: create the missing fields/lists/values/components in Spira before importing. */
  provision: z.boolean().optional(),
  /** Zephyr CLI: per-field type choice (source field name -> mode), from --field-type. */
  fieldTypes: z.record(z.string(), z.enum(['auto', 'text', 'list', 'multilist'])).optional(),
  /** Zephyr CLI: allow provisioning a template other products also use. */
  confirmShared: z.boolean().optional(),
});

// --- TypeScript Interfaces (inferred from schemas) ---

export type SpiraConfig = z.infer<typeof SpiraConfigSchema>;
export type LLMConfig = z.infer<typeof LLMConfigSchema>;
export type ImporterConfig = z.infer<typeof ImporterConfigSchema>;
