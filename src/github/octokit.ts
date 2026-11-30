import { Octokit } from '@octokit/rest';

/**
 * Creates an Octokit instance authenticated with a GitHub Actions GITHUB_TOKEN or Personal Access Token.
 */
export function createActionOctokit(token: string): Octokit {
  return new Octokit({
    auth: token,
    userAgent: 'ai-pr-review-bot-action/1.0.0'
  });
}


