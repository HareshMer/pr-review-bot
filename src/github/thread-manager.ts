import { Octokit } from '@octokit/rest';
import { logger } from '../utils/logger.js';
import { ReviewableFile } from './diff-service.js';

export interface ReviewThreadComment {
  id: string;
  databaseId?: number;
  body: string;
  author?: {
    login: string;
  };
  createdAt: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line?: number;
  originalLine?: number;
  findingId?: string;
  isBotThread: boolean;
  hasDeveloperDiscussion: boolean;
  comments: ReviewThreadComment[];
}

export interface ResolvedIssueSummary {
  findingId: string;
  path: string;
  title?: string;
  resolvedInCommit: string;
  threadId: string;
}

export class ThreadManager {
  private static readonly FINDING_ID_REGEX = /<!--\s*ai-pr-finding-id:\s*([a-zA-Z0-9_-]+)\s*-->/;
  private static readonly TITLE_REGEX = /\]:\s*\*\*([^*]+)\*\*/;

  /**
   * Fetches all review threads for a pull request using GitHub GraphQL API.
   */
  public async fetchReviewThreads(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number,
    botLogin?: string
  ): Promise<ReviewThread[]> {
    const threads: ReviewThread[] = [];
    let hasNextPage = true;
    let endCursor: string | null = null;

    const query = `
      query GetReviewThreads($owner: String!, $repo: String!, $pullNumber: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $pullNumber) {
            reviewThreads(first: 50, after: $cursor) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                id
                isResolved
                isOutdated
                path
                line
                originalLine
                comments(first: 30) {
                  nodes {
                    id
                    databaseId
                    body
                    author {
                      login
                    }
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
    `;

    try {
      while (hasNextPage) {
        const response: any = await octokit.graphql(query, {
          owner,
          repo,
          pullNumber,
          cursor: endCursor
        });

        const threadNodes = response?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
        for (const node of threadNodes) {
          const comments: ReviewThreadComment[] = (node.comments?.nodes ?? []).map((c: any) => ({
            id: c.id,
            databaseId: c.databaseId,
            body: c.body || '',
            author: c.author ? { login: c.author.login } : undefined,
            createdAt: c.createdAt
          }));

          const rootComment = comments[0];
          const findingMatch = rootComment ? ThreadManager.FINDING_ID_REGEX.exec(rootComment.body) : null;
          const findingId = findingMatch ? findingMatch[1] : undefined;
          const isBotThread = Boolean(findingId);

          // Check if any comment in thread was written by a non-bot developer
          const hasDeveloperDiscussion = comments.some(c => {
            if (!c.author?.login) return false;
            if (botLogin && c.author.login === botLogin) return false;
            return !c.author.login.endsWith('[bot]') && c.author.login !== 'github-actions';
          });

          threads.push({
            id: node.id,
            isResolved: Boolean(node.isResolved),
            isOutdated: Boolean(node.isOutdated),
            path: node.path,
            line: node.line ?? undefined,
            originalLine: node.originalLine ?? undefined,
            findingId,
            isBotThread,
            hasDeveloperDiscussion,
            comments
          });
        }

        const pageInfo = response?.repository?.pullRequest?.reviewThreads?.pageInfo;
        hasNextPage = Boolean(pageInfo?.hasNextPage);
        endCursor = pageInfo?.endCursor ?? null;
      }

      logger.debug(
        { owner, repo, pullNumber, totalThreads: threads.length, botThreads: threads.filter(t => t.isBotThread).length },
        'Successfully fetched PR review threads via GraphQL'
      );
      return threads;
    } catch (err: any) {
      logger.warn(
        { owner, repo, pullNumber, err: err.message },
        'Failed to query PR review threads via GraphQL; proceeding without thread resolution'
      );
      return [];
    }
  }

  /**
   * Automatically resolves an open review thread whose issue was fixed by the developer.
   * Posts a reply containing the exact code changes and marks the thread resolved via GraphQL.
   */
  public async resolveThread(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number,
    thread: ReviewThread,
    commitSha: string,
    resolvingDiff?: string
  ): Promise<boolean> {
    try {
      const shortSha = commitSha.slice(0, 7);
      let replyBody = `✅ **Issue Resolved**: The identified issue has been addressed in commit \`${shortSha}\`.\n`;

      if (resolvingDiff && resolvingDiff.trim().length > 0) {
        replyBody += `\n<details>\n<summary>🔍 View Code Changes</summary>\n\n\`\`\`diff\n${resolvingDiff.trim()}\n\`\`\`\n</details>\n`;
      }

      replyBody += `\n> _Automatically resolved by AI PR Reviewer_`;

      // 1. Reply to the review thread
      let replied = false;
      const addReplyMutation = `
        mutation AddReviewThreadReply($threadId: ID!, $body: String!) {
          addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
            comment {
              id
            }
          }
        }
      `;

      try {
        await octokit.graphql(addReplyMutation, {
          threadId: thread.id,
          body: replyBody
        });
        replied = true;
      } catch (replyErr: any) {
        logger.debug(
          { threadId: thread.id, err: replyErr.message },
          'GraphQL thread reply failed; attempting REST fallback'
        );
        const rootDbId = thread.comments[0]?.databaseId;
        if (rootDbId && octokit.rest?.pulls?.createReplyForReviewComment) {
          try {
            await octokit.rest.pulls.createReplyForReviewComment({
              owner,
              repo,
              pull_number: pullNumber,
              comment_id: rootDbId,
              body: replyBody
            });
            replied = true;
          } catch (restErr: any) {
            logger.warn({ threadId: thread.id, err: restErr.message }, 'Failed to post resolution comment via REST fallback');
          }
        }
      }

      // 2. Mark thread resolved via GraphQL
      const resolveMutation = `
        mutation ResolveReviewThread($threadId: ID!) {
          resolveReviewThread(input: { threadId: $threadId }) {
            thread {
              id
              isResolved
            }
          }
        }
      `;

      await octokit.graphql(resolveMutation, {
        threadId: thread.id
      });

      logger.info(
        { threadId: thread.id, path: thread.path, replied, commitSha: shortSha },
        'Successfully resolved PR review thread'
      );
      return true;
    } catch (err: any) {
      logger.error(
        { threadId: thread.id, path: thread.path, err: err.message },
        'Failed to resolve PR review thread'
      );
      return false;
    }
  }

  /**
   * Extracts the diff patch / hunk changes (added and deleted lines) for a file from reviewable files.
   */
  public extractResolvingDiffForFile(
    file: ReviewableFile | undefined,
    targetLine?: number
  ): string | undefined {
    if (!file?.patch) return undefined;

    const patchLines = file.patch.split('\n');

    // If target line provided, try to extract hunk around that line
    if (targetLine !== undefined) {
      let currentHunk: string[] = [];
      let hunkFound = false;

      for (const line of patchLines) {
        if (line.startsWith('@@')) {
          if (hunkFound) break;
          currentHunk = [line];
          continue;
        }

        currentHunk.push(line);
        // Look for changed lines (+ or -)
        if (line.startsWith('+') || line.startsWith('-')) {
          hunkFound = true;
        }
      }

      // Filter only changed lines from hunk for compact presentation
      const changedOnly = currentHunk.filter(l => l.startsWith('+') || l.startsWith('-'));
      if (changedOnly.length > 0) {
        return changedOnly.slice(0, 15).join('\n');
      }
    }

    // Default: extract changed lines (+ and -) from the file's patch
    const changedLines = patchLines
      .filter(l => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'))
      .slice(0, 20);

    return changedLines.length > 0 ? changedLines.join('\n') : undefined;
  }

  /**
   * Extracts title from the root comment of a bot thread.
   */
  public extractTitleFromThread(thread: ReviewThread): string | undefined {
    const rootBody = thread.comments[0]?.body;
    if (!rootBody) return undefined;
    const match = ThreadManager.TITLE_REGEX.exec(rootBody);
    return match ? match[1] : undefined;
  }
}
