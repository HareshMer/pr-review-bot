import { describe, it, expect, vi } from 'vitest';
import { ThreadManager, ReviewThread } from '../../src/github/thread-manager.js';
import { ReviewableFile } from '../../src/github/diff-service.js';

describe('ThreadManager', () => {
  it('should fetch and parse review threads via GraphQL with findingId and developer discussion detection', async () => {
    const threadManager = new ThreadManager();

    const mockGraphql = vi.fn().mockResolvedValue({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'THREAD_1',
                isResolved: false,
                isOutdated: false,
                path: 'src/index.ts',
                line: 10,
                comments: {
                  nodes: [
                    {
                      id: 'COMMENT_1',
                      databaseId: 101,
                      body: '<!-- ai-pr-finding-id: find-123 -->\n🚨 **CRITICAL** [SECURITY]: **Leaked Secret**\nFound secret.',
                      author: { login: 'ai-pr-reviewer[bot]' },
                      createdAt: '2026-11-26T00:00:00Z'
                    },
                    {
                      id: 'COMMENT_2',
                      databaseId: 102,
                      body: 'Thanks for catching this, fixing now.',
                      author: { login: 'developer1' },
                      createdAt: '2026-11-26T01:00:00Z'
                    }
                  ]
                }
              },
              {
                id: 'THREAD_2',
                isResolved: true,
                isOutdated: false,
                path: 'src/utils.ts',
                line: 25,
                comments: {
                  nodes: [
                    {
                      id: 'COMMENT_3',
                      databaseId: 103,
                      body: '<!-- ai-pr-finding-id: find-456 -->\n⚠️ **WARNING** [CODE_QUALITY]: **Unused Variable**',
                      author: { login: 'ai-pr-reviewer[bot]' },
                      createdAt: '2026-11-26T00:00:00Z'
                    }
                  ]
                }
              }
            ]
          }
        }
      }
    });

    const mockOctokit = {
      graphql: mockGraphql
    } as any;

    const threads = await threadManager.fetchReviewThreads(mockOctokit, 'owner', 'repo', 42, 'ai-pr-reviewer[bot]');

    expect(threads).toHaveLength(2);
    expect(threads[0].id).toBe('THREAD_1');
    expect(threads[0].findingId).toBe('find-123');
    expect(threads[0].isBotThread).toBe(true);
    expect(threads[0].isResolved).toBe(false);
    expect(threads[0].hasDeveloperDiscussion).toBe(true);

    expect(threads[1].id).toBe('THREAD_2');
    expect(threads[1].findingId).toBe('find-456');
    expect(threads[1].isResolved).toBe(true);
    expect(threads[1].hasDeveloperDiscussion).toBe(false);
  });

  it('should resolve a thread via GraphQL mutations with code changes diff block', async () => {
    const threadManager = new ThreadManager();
    const mockGraphql = vi.fn().mockResolvedValue({});

    const mockOctokit = {
      graphql: mockGraphql
    } as any;

    const thread: ReviewThread = {
      id: 'THREAD_1',
      isResolved: false,
      isOutdated: false,
      path: 'src/auth.ts',
      findingId: 'find-auth-key',
      isBotThread: true,
      hasDeveloperDiscussion: false,
      comments: [
        {
          id: 'C_1',
          databaseId: 201,
          body: '<!-- ai-pr-finding-id: find-auth-key -->\n🚨 **CRITICAL** [SECURITY]: **API Key Leaked**',
          createdAt: '2026-11-26T00:00:00Z'
        }
      ]
    };

    const resolvingDiff = '- const token = "raw_secret_key";\n+ const token = process.env.API_KEY;';

    const success = await threadManager.resolveThread(
      mockOctokit,
      'owner',
      'repo',
      12,
      thread,
      'a1b2c3d4e5f6',
      resolvingDiff
    );

    expect(success).toBe(true);
    expect(mockGraphql).toHaveBeenCalledTimes(2);

    // First call: Add reply with diff
    const firstCallArgs = mockGraphql.mock.calls[0];
    expect(firstCallArgs[1].threadId).toBe('THREAD_1');
    expect(firstCallArgs[1].body).toContain('✅ **Issue Resolved**');
    expect(firstCallArgs[1].body).toContain('- const token = "raw_secret_key";');
    expect(firstCallArgs[1].body).toContain('+ const token = process.env.API_KEY;');

    // Second call: Resolve thread mutation
    const secondCallArgs = mockGraphql.mock.calls[1];
    expect(secondCallArgs[1].threadId).toBe('THREAD_1');
  });

  it('should extract resolving diff from reviewable file patch', () => {
    const threadManager = new ThreadManager();

    const file: ReviewableFile = {
      filename: 'src/config.ts',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: `@@ -5,3 +5,3 @@\n export const config = {\n-  secret: "hardcoded-token",\n+  secret: process.env.TOKEN,\n   timeout: 5000\n };`
    };

    const diff = threadManager.extractResolvingDiffForFile(file, 6);
    expect(diff).toBeDefined();
    expect(diff).toContain('-  secret: "hardcoded-token",');
    expect(diff).toContain('+  secret: process.env.TOKEN,');
  });

  it('should extract title from thread root comment', () => {
    const threadManager = new ThreadManager();

    const thread: ReviewThread = {
      id: 'T1',
      isResolved: false,
      isOutdated: false,
      path: 'src/main.ts',
      isBotThread: true,
      hasDeveloperDiscussion: false,
      comments: [
        {
          id: 'C1',
          body: '🚨 **CRITICAL** [SECURITY]: **AWS Access Key Leaked**\nFound secret in file.',
          createdAt: '2026-11-26T00:00:00Z'
        }
      ]
    };

    const title = threadManager.extractTitleFromThread(thread);
    expect(title).toBe('AWS Access Key Leaked');
  });

  it('should extract the exact hunk matching targetLine when file has multiple hunks', () => {
    const threadManager = new ThreadManager();

    const file: ReviewableFile = {
      filename: 'src/multi.ts',
      additions: 2,
      deletions: 2,
      changes: 4,
      patch: [
        '@@ -1,2 +1,2 @@',
        ' const a = 1;',
        '-const oldFirst = true;',
        '+const newFirst = true;',
        '@@ -50,3 +50,3 @@',
        ' function verify() {',
        '-  return token === "hardcoded";',
        '+  return token === process.env.SECRET;',
        ' }'
      ].join('\n')
    };

    const diff = threadManager.extractResolvingDiffForFile(file, 51);
    expect(diff).toBeDefined();
    expect(diff).toContain('-  return token === "hardcoded";');
    expect(diff).toContain('+  return token === process.env.SECRET;');
    expect(diff).not.toContain('oldFirst');
  });

  it('should include developer discussion preservation note when resolving a thread with discussion', async () => {
    const threadManager = new ThreadManager();
    const mockGraphql = vi.fn().mockResolvedValue({});
    const mockOctokit = { graphql: mockGraphql } as any;

    const thread: ReviewThread = {
      id: 'THREAD_DISC',
      isResolved: false,
      isOutdated: false,
      path: 'src/auth.ts',
      findingId: 'find-disc',
      isBotThread: true,
      hasDeveloperDiscussion: true,
      comments: [
        {
          id: 'C_1',
          body: '<!-- ai-pr-finding-id: find-disc -->\n⚠️ **WARNING** [BUG]: **Null Check**',
          createdAt: '2026-11-26T00:00:00Z'
        }
      ]
    };

    await threadManager.resolveThread(mockOctokit, 'owner', 'repo', 10, thread, 'abc1234', '- x\n+ y');
    expect(mockGraphql.mock.calls[0][1].body).toContain('Existing developer discussion in this thread has been preserved.');
  });

  it('should reconstruct ResolvedIssueSummary from an already-resolved bot thread', () => {
    const threadManager = new ThreadManager();
    const thread: ReviewThread = {
      id: 'T_PREV',
      isResolved: true,
      isOutdated: true,
      path: 'src/db.ts',
      findingId: 'fp-prev-1',
      isBotThread: true,
      hasDeveloperDiscussion: false,
      comments: [
        {
          id: 'C_1',
          body: '<!-- ai-pr-finding-id: fp-prev-1 -->\n🚨 **CRITICAL** [SECURITY]: **SQL Injection**',
          createdAt: '2026-11-26T00:00:00Z'
        },
        {
          id: 'C_2',
          body: '✅ **Issue Resolved**: The identified issue has been addressed in commit `deadbeef`.',
          createdAt: '2026-11-26T01:00:00Z'
        }
      ]
    };

    const summary = threadManager.extractResolvedSummaryFromThread(thread);
    expect(summary).toEqual({
      findingId: 'fp-prev-1',
      path: 'src/db.ts',
      title: 'SQL Injection',
      resolvedInCommit: 'deadbeef',
      threadId: 'T_PREV'
    });
  });
});
