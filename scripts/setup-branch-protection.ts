import { Octokit } from '@octokit/rest';
import dotenv from 'dotenv';
import { logger } from '../src/utils/logger.js';

dotenv.config();

export interface BranchProtectionConfig {
  owner: string;
  repo: string;
  branch?: string;
  requiredChecks?: string[];
  requiredApprovals?: number;
  dismissStaleReviews?: boolean;
  enforceAdmins?: boolean;
}

/**
 * Applies GitHub branch protection rules to prevent merging pull requests
 * when required checks fail or changes are requested.
 */
export async function setupBranchProtection(
  octokit: Octokit,
  config: BranchProtectionConfig
): Promise<void> {
  const branch = config.branch || 'main';
  const requiredChecks = config.requiredChecks || ['review', 'AI PR Review'];
  const requiredApprovals = config.requiredApprovals ?? 1;
  const dismissStaleReviews = config.dismissStaleReviews ?? true;
  const enforceAdmins = config.enforceAdmins ?? true;

  logger.info(
    {
      owner: config.owner,
      repo: config.repo,
      branch,
      requiredChecks,
      requiredApprovals
    },
    'Applying branch protection rules to repository'
  );

  try {
    await octokit.rest.repos.updateBranchProtection({
      owner: config.owner,
      repo: config.repo,
      branch,
      required_status_checks: {
        strict: true,
        contexts: requiredChecks
      },
      enforce_admins: enforceAdmins,
      required_pull_request_reviews: {
        dismiss_stale_reviews: dismissStaleReviews,
        require_code_owner_reviews: false,
        required_approving_review_count: requiredApprovals
      },
      restrictions: null
    });

    logger.info(
      { owner: config.owner, repo: config.repo, branch },
      '✅ Branch protection rules successfully applied! PRs cannot be merged when required checks fail or changes are requested.'
    );
  } catch (err: any) {
    logger.error(
      {
        owner: config.owner,
        repo: config.repo,
        branch,
        status: err.status || err.statusCode,
        message: err.message
      },
      'Failed to apply branch protection rules. Ensure GITHUB_TOKEN has administration/repo write permissions.'
    );
    throw err;
  }
}

// CLI Execution Support
if (
  process.argv[1] &&
  (process.argv[1].endsWith('setup-branch-protection.ts') || process.argv[1].endsWith('setup-branch-protection.js'))
) {
  const token = process.env.GITHUB_TOKEN || process.env.GITHUB_ADMIN_TOKEN;
  const repoSlug = process.env.GITHUB_REPOSITORY;
  const branch = process.env.BRANCH_NAME || process.argv[2] || 'main';

  if (!token) {
    console.error('❌ GITHUB_TOKEN or GITHUB_ADMIN_TOKEN environment variable is required.');
    process.exit(1);
  }

  if (!repoSlug || !repoSlug.includes('/')) {
    console.error('❌ GITHUB_REPOSITORY (e.g. owner/repo) environment variable is required.');
    process.exit(1);
  }

  const [owner, repo] = repoSlug.split('/');
  const octokit = new Octokit({ auth: token });

  setupBranchProtection(octokit, {
    owner,
    repo,
    branch,
    requiredChecks: ['review', 'AI PR Review']
  })
    .then(() => {
      console.log(`✅ Branch protection configured on ${repoSlug}:${branch}`);
      process.exit(0);
    })
    .catch(err => {
      console.error('❌ Error configuring branch protection:', err.message);
      process.exit(1);
    });
}

