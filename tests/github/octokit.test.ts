import { describe, it, expect } from 'vitest';
import { createActionOctokit } from '../../src/github/octokit.js';

describe('createActionOctokit', () => {
  it('should create an Octokit REST client authenticated with the provided token', () => {
    const client = createActionOctokit('ghp_test_token_123');
    expect(client).toBeDefined();
    expect(client.rest).toBeDefined();
    expect(client.rest.pulls).toBeDefined();
  });
});
