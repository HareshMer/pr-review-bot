import { describe, it, expect, beforeEach } from 'vitest';
import { ActionEnvSchema, getActionEnv, setActionTestEnv, resetActionEnv } from '../../src/config/env.js';

describe('GitHub Action Environment Validation (ActionEnvSchema)', () => {
  const minimalValidActionEnv = {
    GITHUB_TOKEN: 'ghp_mock_token_for_actions',
    GITHUB_REPOSITORY: 'owner/test-repo',
    GITHUB_EVENT_PATH: '/path/to/event.json',
    GEMINI_API_KEY: 'mock-gemini-key'
  };

  beforeEach(() => {
    resetActionEnv();
  });

  it('should successfully parse valid GitHub Actions environment variables with defaults', () => {
    const result = ActionEnvSchema.safeParse(minimalValidActionEnv);
    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.data.GITHUB_TOKEN).toBe('ghp_mock_token_for_actions');
    expect(result.data.GITHUB_REPOSITORY).toBe('owner/test-repo');
    expect(result.data.GITHUB_EVENT_PATH).toBe('/path/to/event.json');
    expect(result.data.GEMINI_API_KEY).toBe('mock-gemini-key');
    expect(result.data.GEMINI_MODEL).toBe('gemini-3.8-flash');
    expect(result.data.GEMINI_FALLBACK_MODELS).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash-lite']);
    expect(result.data.REVIEW_EVENT_VERDICT).toBe('COMMENT');
    expect(result.data.MAX_DIFF_LINES_PER_PR).toBe(15000);
    expect(result.data.MAX_FILE_SIZE_BYTES).toBe(500 * 1024);
  });

  it('should fail when GITHUB_TOKEN or GITHUB_EVENT_PATH is missing in action mode', () => {
    const result = ActionEnvSchema.safeParse({
      GITHUB_REPOSITORY: 'owner/test-repo',
      GEMINI_API_KEY: 'mock-gemini-key'
    });
    expect(result.success).toBe(false);
    if (result.success) return;

    const errorFields = Object.keys(result.error.flatten().fieldErrors);
    expect(errorFields).toContain('GITHUB_TOKEN');
    expect(errorFields).toContain('GITHUB_EVENT_PATH');
  });

  it('should reject when primary model is in fallback list for ActionEnvSchema', () => {
    const result = ActionEnvSchema.safeParse({
      ...minimalValidActionEnv,
      GEMINI_MODEL: 'gemini-3.8-flash',
      GEMINI_FALLBACK_MODELS: 'gemini-3.8-flash,gemini-3.6-flash'
    });
    expect(result.success).toBe(false);
  });

  it('should return singleton cached value in getActionEnv and allow reset', () => {
    setActionTestEnv({ GITHUB_TOKEN: 'custom-action-token' });
    const env1 = getActionEnv();
    expect(env1.GITHUB_TOKEN).toBe('custom-action-token');

    resetActionEnv();
  });
});
