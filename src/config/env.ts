import { z } from 'zod';
import dotenv from 'dotenv';
import { CONSTANTS } from './constants.js';

dotenv.config();

export const ActionEnvSchema = z.object({
  GITHUB_TOKEN: z.string().min(1, 'GITHUB_TOKEN is required in GitHub Actions mode'),
  GITHUB_REPOSITORY: z.string().min(1, 'GITHUB_REPOSITORY is required (e.g. owner/repo)'),
  GITHUB_EVENT_PATH: z.string().min(1, 'GITHUB_EVENT_PATH is required'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  // Gemini LLM
  GEMINI_API_KEY: z.string().min(1, 'GEMINI_API_KEY is required'),
  GEMINI_MODEL: z.string().min(1).default(CONSTANTS.DEFAULT_GEMINI_MODEL),
  GEMINI_FALLBACK_MODELS: z
    .string()
    .default(CONSTANTS.DEFAULT_GEMINI_FALLBACK_MODELS.join(','))
    .transform(val => {
      if (!val || val.trim().length === 0) return [];
      return Array.from(new Set(val.split(',').map(m => m.trim()).filter(Boolean)));
    }),
  GEMINI_TIMEOUT_MS: z.coerce.number().default(CONSTANTS.DEFAULT_GEMINI_TIMEOUT_MS),
  GEMINI_TOTAL_TIMEOUT_MS: z.coerce.number().default(CONSTANTS.DEFAULT_GEMINI_TOTAL_TIMEOUT_MS),
  GEMINI_MAX_RETRIES: z.coerce.number().default(CONSTANTS.DEFAULT_GEMINI_MAX_RETRIES),
  GEMINI_RETRY_BASE_DELAY_MS: z.coerce.number().default(CONSTANTS.DEFAULT_GEMINI_RETRY_BASE_DELAY_MS),
  GEMINI_RETRY_MAX_DELAY_MS: z.coerce.number().default(CONSTANTS.DEFAULT_GEMINI_RETRY_MAX_DELAY_MS),

  // Review Behaviour
  REVIEW_EVENT_VERDICT: z.enum(['COMMENT', 'REQUEST_CHANGES', 'APPROVE']).default(CONSTANTS.DEFAULT_REVIEW_VERDICT),
  MAX_DIFF_LINES_PER_PR: z.coerce.number().default(CONSTANTS.MAX_DIFF_LINES_PER_PR),
  MAX_FILE_SIZE_BYTES: z.coerce.number().default(CONSTANTS.MAX_FILE_SIZE_BYTES)
}).refine(
  data => !data.GEMINI_FALLBACK_MODELS.includes(data.GEMINI_MODEL),
  {
    message: 'Primary model (GEMINI_MODEL) must not be duplicated in GEMINI_FALLBACK_MODELS',
    path: ['GEMINI_FALLBACK_MODELS']
  }
);

export type ActionEnv = z.infer<typeof ActionEnvSchema>;

let cachedActionEnv: ActionEnv | null = null;

export function getActionEnv(): ActionEnv {
  if (cachedActionEnv) return cachedActionEnv;
  const parsed = ActionEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const formattedErrors = parsed.error.format();
    console.error('❌ Invalid GitHub Action environment configuration:', JSON.stringify(formattedErrors, null, 2));
    throw new Error(`Invalid GitHub Action environment configuration: ${JSON.stringify(formattedErrors, null, 2)}`);
  }
  cachedActionEnv = parsed.data;
  return cachedActionEnv;
}

export function setActionTestEnv(overrides: Partial<ActionEnv>): void {
  cachedActionEnv = {
    GITHUB_TOKEN: 'mock-gh-token',
    GITHUB_REPOSITORY: 'test-owner/test-repo',
    GITHUB_EVENT_PATH: '/mock/path/event.json',
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    GEMINI_API_KEY: 'mock-gemini-key',
    GEMINI_MODEL: CONSTANTS.DEFAULT_GEMINI_MODEL,
    GEMINI_FALLBACK_MODELS: [...CONSTANTS.DEFAULT_GEMINI_FALLBACK_MODELS],
    GEMINI_TIMEOUT_MS: CONSTANTS.DEFAULT_GEMINI_TIMEOUT_MS,
    GEMINI_TOTAL_TIMEOUT_MS: CONSTANTS.DEFAULT_GEMINI_TOTAL_TIMEOUT_MS,
    GEMINI_MAX_RETRIES: CONSTANTS.DEFAULT_GEMINI_MAX_RETRIES,
    GEMINI_RETRY_BASE_DELAY_MS: CONSTANTS.DEFAULT_GEMINI_RETRY_BASE_DELAY_MS,
    GEMINI_RETRY_MAX_DELAY_MS: CONSTANTS.DEFAULT_GEMINI_RETRY_MAX_DELAY_MS,
    REVIEW_EVENT_VERDICT: CONSTANTS.DEFAULT_REVIEW_VERDICT,
    MAX_DIFF_LINES_PER_PR: CONSTANTS.MAX_DIFF_LINES_PER_PR,
    MAX_FILE_SIZE_BYTES: CONSTANTS.MAX_FILE_SIZE_BYTES,
    ...overrides
  } as ActionEnv;
}

export function resetActionEnv(): void {
  cachedActionEnv = null;
}
