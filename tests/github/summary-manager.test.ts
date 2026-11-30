import { describe, it, expect, vi } from 'vitest';
import { SummaryCommentManager } from '../../src/github/summary-manager.js';
import { ReviewAggregationResult } from '../../src/analyzer/aggregator.js';

describe('SummaryCommentManager', () => {
  it('should find existing summary comment by signature marker', async () => {
    const summaryManager = new SummaryCommentManager();

    const mockOctokit = {
      rest: {
        issues: {
          listComments: vi.fn().mockResolvedValue({
            data: [
              { id: 101, body: 'Regular developer comment' },
              { id: 202, body: `${SummaryCommentManager.SUMMARY_MARKER}\n## AI PR Review` }
            ]
          })
        }
      }
    } as any;

    const commentId = await summaryManager.findExistingSummaryComment(mockOctokit, 'owner', 'repo', 1);
    expect(commentId).toBe(202);
  });

  it('should update existing comment if summary already exists', async () => {
    const summaryManager = new SummaryCommentManager();

    const updateCommentMock = vi.fn().mockResolvedValue({});
    const createCommentMock = vi.fn().mockResolvedValue({ data: { id: 303 } });

    const mockOctokit = {
      rest: {
        issues: {
          listComments: vi.fn().mockResolvedValue({
            data: [
              { id: 202, body: `${SummaryCommentManager.SUMMARY_MARKER}\n## AI PR Review` }
            ]
          }),
          updateComment: updateCommentMock,
          createComment: createCommentMock
        }
      }
    } as any;

    const dummyResult: ReviewAggregationResult = {
      validInlineFindings: [
        {
          fingerprint: 'fp-1',
          path: 'src/app.ts',
          line: 5,
          severity: 'CRITICAL',
          category: 'SECURITY',
          title: 'Hardcoded Token',
          message: 'Found secret',
          source: 'RULE'
        }
      ],
      outOfBoundsFindings: [],
      summary: 'All checks performed.'
    };

    const commentId = await summaryManager.publishOrUpdateSummary(
      mockOctokit,
      'owner',
      'repo',
      1,
      'commit123',
      dummyResult
    );

    expect(commentId).toBe(202);
    expect(updateCommentMock).toHaveBeenCalledTimes(1);
    expect(createCommentMock).not.toHaveBeenCalled();
    expect(updateCommentMock.mock.calls[0][0].comment_id).toBe(202);
    expect(updateCommentMock.mock.calls[0][0].body).toContain(SummaryCommentManager.SUMMARY_MARKER);
    expect(updateCommentMock.mock.calls[0][0].body).toContain('Hardcoded Token');
  });

  it('should create new comment if no summary comment exists', async () => {
    const summaryManager = new SummaryCommentManager();

    const updateCommentMock = vi.fn().mockResolvedValue({});
    const createCommentMock = vi.fn().mockResolvedValue({ data: { id: 303 } });

    const mockOctokit = {
      rest: {
        issues: {
          listComments: vi.fn().mockResolvedValue({
            data: [{ id: 101, body: 'Just a regular comment' }]
          }),
          updateComment: updateCommentMock,
          createComment: createCommentMock
        }
      }
    } as any;

    const dummyResult: ReviewAggregationResult = {
      validInlineFindings: [],
      outOfBoundsFindings: [],
      summary: 'Code looks great!'
    };

    const commentId = await summaryManager.publishOrUpdateSummary(
      mockOctokit,
      'owner',
      'repo',
      1,
      'commit123',
      dummyResult
    );

    expect(commentId).toBe(303);
    expect(createCommentMock).toHaveBeenCalledTimes(1);
    expect(updateCommentMock).not.toHaveBeenCalled();
  });

  it('should format summary markdown with resolved issues history and regression alert', () => {
    const summaryManager = new SummaryCommentManager();

    const result: ReviewAggregationResult = {
      validInlineFindings: [
        {
          fingerprint: 'fp-reg',
          path: 'src/db.ts',
          line: 12,
          severity: 'CRITICAL',
          category: 'BUG',
          title: 'SQL Injection',
          message: 'Unsanitized input',
          source: 'AI',
          isRegression: true
        }
      ],
      outOfBoundsFindings: [],
      summary: 'Review completed with warnings.'
    };

    const markdown = summaryManager.buildSummaryMarkdown(result, 'commit-abc', {
      resolvedIssues: [
        {
          findingId: 'fp-old',
          path: 'src/auth.ts',
          title: 'Leaked Secret',
          resolvedInCommit: 'commit-prev',
          threadId: 'T_1'
        }
      ]
    });

    expect(markdown).toContain('Regression Alert');
    expect(markdown).toContain('🔄 **REGRESSION**');
    expect(markdown).toContain('### ✅ Resolved Issues History');
    expect(markdown).toContain('`src/auth.ts`');
    expect(markdown).toContain('Leaked Secret');
    expect(markdown).toContain('`commit-`');
  });
});

