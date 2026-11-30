import { describe, it, expect, vi } from 'vitest';
import { setupBranchProtection } from '../../scripts/setup-branch-protection.js';

describe('setupBranchProtection (Branch Protection Rules)', () => {
  it('should call octokit updateBranchProtection with required status checks and review requirements', async () => {
    const mockUpdateBranchProtection = vi.fn().mockResolvedValue({ status: 200 });

    const mockOctokit: any = {
      rest: {
        repos: {
          updateBranchProtection: mockUpdateBranchProtection
        }
      }
    };

    await setupBranchProtection(mockOctokit, {
      owner: 'my-org',
      repo: 'my-repo',
      branch: 'main',
      requiredChecks: ['AI PR Review', 'review'],
      requiredApprovals: 1,
      dismissStaleReviews: true,
      enforceAdmins: true
    });

    expect(mockUpdateBranchProtection).toHaveBeenCalledTimes(1);
    const args = mockUpdateBranchProtection.mock.calls[0][0];

    expect(args.owner).toBe('my-org');
    expect(args.repo).toBe('my-repo');
    expect(args.branch).toBe('main');
    expect(args.required_status_checks.strict).toBe(true);
    expect(args.required_status_checks.contexts).toEqual(['AI PR Review', 'review']);
    expect(args.required_pull_request_reviews.dismiss_stale_reviews).toBe(true);
    expect(args.required_pull_request_reviews.required_approving_review_count).toBe(1);
    expect(args.enforce_admins).toBe(true);
  });

  it('should use default values if optional config fields are omitted', async () => {
    const mockUpdateBranchProtection = vi.fn().mockResolvedValue({ status: 200 });

    const mockOctokit: any = {
      rest: {
        repos: {
          updateBranchProtection: mockUpdateBranchProtection
        }
      }
    };

    await setupBranchProtection(mockOctokit, {
      owner: 'test-org',
      repo: 'test-repo'
    });

    expect(mockUpdateBranchProtection).toHaveBeenCalledTimes(1);
    const args = mockUpdateBranchProtection.mock.calls[0][0];
    expect(args.branch).toBe('main');
    expect(args.required_status_checks.contexts).toEqual(['review', 'AI PR Review']);
    expect(args.required_pull_request_reviews.required_approving_review_count).toBe(1);
    expect(args.enforce_admins).toBe(true);
  });

  it('should rethrow errors when GitHub API rejects the branch protection call', async () => {
    const mockUpdateBranchProtection = vi.fn().mockRejectedValue(new Error('Admin permissions required'));

    const mockOctokit: any = {
      rest: {
        repos: {
          updateBranchProtection: mockUpdateBranchProtection
        }
      }
    };

    await expect(
      setupBranchProtection(mockOctokit, {
        owner: 'test-org',
        repo: 'test-repo'
      })
    ).rejects.toThrow('Admin permissions required');
  });
});

