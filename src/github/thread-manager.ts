import { Octokit } from '@octokit/rest';
import parseDiff from 'parse-diff';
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
  private static readonly RESOLVED_COMMIT_REGEX = /Issue Resolved\*\*:\s*The identified issue has been addressed in commit `([a-fA-F0-9]+)`/;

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

      if (thread.hasDeveloperDiscussion) {
        replyBody += `\n> _Note: Existing developer discussion in this thread has been preserved._\n`;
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
   * Extracts the diff patch / hunk changes (added and deleted lines) for a file from reviewable files,
   * targeting the hunk closest to or containing `targetLine`.
   */
  public extractResolvingDiffForFile(
    file: ReviewableFile | undefined,
    targetLine?: number
  ): string | undefined {
    if (!file?.patch) return undefined;

    if (targetLine !== undefined) {
      try {
        const patchWithHeader = file.patch.startsWith('---')
          ? file.patch
          : `--- a/${file.filename}\n+++ b/${file.filename}\n${file.patch}`;
        const parsed = parseDiff(patchWithHeader);
        const chunks = parsed[0]?.chunks ?? [];

        if (chunks.length > 0) {
          // Find chunk containing targetLine (in new or old range), or nearest chunk
          let matchedChunk = chunks.find(c => {
            const newEnd = c.newStart + Math.max(0, c.newLines - 1);
            const oldEnd = c.oldStart + Math.max(0, c.oldLines - 1);
            return (
              (targetLine >= c.newStart && targetLine <= newEnd) ||
              (targetLine >= c.oldStart && targetLine <= oldEnd)
            );
          });

          if (!matchedChunk) {
            let bestDistance = Infinity;
            for (const c of chunks) {
              const dist = Math.min(
                Math.abs(targetLine - c.newStart),
                Math.abs(targetLine - c.oldStart)
              );
              if (dist < bestDistance) {
                bestDistance = dist;
                matchedChunk = c;
              }
            }
          }

          if (matchedChunk) {
            const changedOnly = matchedChunk.changes
              .filter(ch => ch.type === 'add' || ch.type === 'del')
              .map(ch => ch.content)
              .slice(0, 15);
            if (changedOnly.length > 0) {
              return changedOnly.join('\n');
            }
          }
        }
      } catch {
        // Fall through to line-based extraction if parseDiff fails
      }
    }

    // Default: extract changed lines (+ and -) from the file's patch
    const patchLines = file.patch.split('\n');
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

  /**
   * Reconstructs a ResolvedIssueSummary from an already-resolved bot thread.
   */
  public extractResolvedSummaryFromThread(thread: ReviewThread): ResolvedIssueSummary | null {
    if (!thread.findingId || !thread.isResolved) return null;

    let resolvedInCommit = 'previous';
    for (let i = thread.comments.length - 1; i >= 0; i--) {
      const match = ThreadManager.RESOLVED_COMMIT_REGEX.exec(thread.comments[i].body);
      if (match) {
        resolvedInCommit = match[1];
        break;
      }
    }

    return {
      findingId: thread.findingId,
      path: thread.path,
      title: this.extractTitleFromThread(thread),
      resolvedInCommit,
      threadId: thread.id
    };
  }
}
