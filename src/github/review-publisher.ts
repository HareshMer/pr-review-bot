import { Octokit } from '@octokit/rest';
import { AggregatedFinding, ReviewAggregationResult, computeFindingFingerprint } from '../analyzer/aggregator.js';
import { SkippedFile } from './diff-service.js';
import { ResolvedIssueSummary } from './thread-manager.js';
import { getEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';

interface GitHubReviewComment {
  path: string;
  line: number;
  side: 'RIGHT';
  body: string;
}

export interface ReviewMetadataOptions {
  skippedFiles?: SkippedFile[];
  isTruncated?: boolean;
  truncationReason?: string;
  totalFilesReturned?: number;
  totalChangedLines?: number;
  modelUsed?: string;
  isAiDegraded?: boolean;
  eventOverride?: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
  activeOpenFindingIds?: Set<string>;
  resolvedIssues?: ResolvedIssueSummary[];
  forcePublish?: boolean;
  useLightweightReviewBody?: boolean;
}

export interface ReviewPublishResult {
  published: boolean;
  verdict: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
  commentsCount: number;
  reviewId?: number;
  reason?: string;
}

export class ReviewPublisher {
  /**
   * Checks whether the authenticated bot has already posted a review for this exact commit SHA.
   * Matches both bot identity (via login or type) and the structural commit marker in the review body.
   */
  public async hasReviewForCommit(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number,
    commitSha: string
  ): Promise<boolean> {
    try {
      let botLogin: string | undefined;
      try {
        const { data: user } = await octokit.rest.users.getAuthenticated();
        botLogin = user?.login;
      } catch {
        // Fallback if token scope does not support getAuthenticated
      }

      const marker = `<!-- ai-pr-review-bot-commit: ${commitSha} -->`;

      if (octokit.paginate && typeof octokit.paginate.iterator === 'function' && octokit.rest?.pulls?.listReviews) {
        const iterator = octokit.paginate.iterator(octokit.rest.pulls.listReviews, {
          owner,
          repo,
          pull_number: pullNumber,
          per_page: 100
        });

        for await (const response of iterator) {
          for (const review of response.data) {
            const matchesAuthor = botLogin
              ? review.user?.login === botLogin
              : (review.user?.type === 'Bot' || review.user?.login?.endsWith('[bot]'));

            const matchesCommit = review.commit_id === commitSha;
            const hasMarker = Boolean(review.body?.includes(marker));

            if (matchesAuthor && matchesCommit && hasMarker) {
              return true;
            }
          }
        }
      } else if (octokit.rest?.pulls?.listReviews) {
        const response = await octokit.rest.pulls.listReviews({
          owner,
          repo,
          pull_number: pullNumber,
          per_page: 100
        });

        for (const review of response.data) {
          const matchesAuthor = botLogin
            ? review.user?.login === botLogin
            : (review.user?.type === 'Bot' || review.user?.login?.endsWith('[bot]'));

          const matchesCommit = review.commit_id === commitSha;
          const hasMarker = Boolean(review.body?.includes(marker));

          if (matchesAuthor && matchesCommit && hasMarker) {
            return true;
          }
        }
      }

      return false;
    } catch (err: any) {
      logger.warn(
        { owner, repo, pullNumber, commitSha, err: err.message },
        'Failed to query existing PR reviews; proceeding with review'
      );
      return false;
    }
  }

  /**
   * Retrieves the latest review verdict submitted by this bot for a given PR.
   * Returns 'REQUEST_CHANGES' | 'APPROVE' | 'COMMENT' | null if no bot review exists.
   */
  public async getLatestReviewState(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<'REQUEST_CHANGES' | 'APPROVE' | 'COMMENT' | null> {
    try {
      if (!octokit.rest?.pulls?.listReviews) {
        return null;
      }

      let botLogin: string | undefined;
      try {
        const { data: user } = await octokit.rest.users.getAuthenticated();
        botLogin = user?.login;
      } catch {
        // Fallback if token scope does not support getAuthenticated
      }

      const reviews: any[] = [];
      if (octokit.paginate && typeof octokit.paginate.iterator === 'function') {
        const iterator = octokit.paginate.iterator(octokit.rest.pulls.listReviews, {
          owner,
          repo,
          pull_number: pullNumber,
          per_page: 100
        });
        for await (const response of iterator) {
          reviews.push(...response.data);
        }
      } else {
        const response = await octokit.rest.pulls.listReviews({
          owner,
          repo,
          pull_number: pullNumber,
          per_page: 100
        });
        reviews.push(...response.data);
      }

      const botReviews = reviews.filter(review => {
        return botLogin
          ? review.user?.login === botLogin
          : (review.user?.type === 'Bot' || review.user?.login?.endsWith('[bot]'));
      });

      if (botReviews.length === 0) {
        return null;
      }

      // Latest review is the last in chronological order
      const latestReview = botReviews[botReviews.length - 1];
      const state = latestReview.state;

      if (state === 'CHANGES_REQUESTED') return 'REQUEST_CHANGES';
      if (state === 'APPROVED') return 'APPROVE';
      if (state === 'COMMENTED') return 'COMMENT';
      return null;
    } catch (err: any) {
      logger.warn(
        { owner, repo, pullNumber, err: err.message },
        'Failed to query latest review state for PR; defaulting to null'
      );
      return null;
    }
  }

  /**
   * Publishes a pull request review with inline comments and an overall summary.
   * If GitHub rejects inline comments with HTTP 422 (comment position error), applies a
   * single targeted fallback that publishes all actionable findings inside the review body.
   */
  public async publishReview(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number,
    commitSha: string,
    result: ReviewAggregationResult,
    options?: ReviewMetadataOptions
  ): Promise<ReviewPublishResult> {
    const env = getEnv();

    // 1. Format individual inline comments, filtering out findings that already have an open unresolved thread
    const findingsToComment = result.validInlineFindings.filter(finding => {
      // Skip if this finding (including an already-flagged regression) already has an active open thread
      const fp = finding.fingerprint || computeFindingFingerprint(finding);
      if (options?.activeOpenFindingIds?.has(fp)) {
        logger.debug(
          { file: finding.path, line: finding.line, fingerprint: fp, isRegression: Boolean(finding.isRegression) },
          'Skipping inline comment for finding with active open thread'
        );
        return false;
      }
      return true;
    });

    const comments: GitHubReviewComment[] = findingsToComment.map(finding => ({
      path: finding.path,
      line: finding.line,
      side: 'RIGHT',
      body: this.formatInlineComment(finding)
    }));

    // 2. Format top-level PR review body with commit marker.
    // When useLightweightReviewBody is true, the single persistent summary comment is maintained
    // separately by SummaryCommentManager, so the review body stays concise and avoids duplication.
    const summaryMarkdown = options?.useLightweightReviewBody
      ? this.buildLightweightReviewBody(commitSha, comments.length, options)
      : this.buildSummaryMarkdown(result, commitSha, options);

    // 3. Determine GitHub Review Event ('COMMENT', 'REQUEST_CHANGES', 'APPROVE')
    let reviewEvent = options?.eventOverride ?? env.REVIEW_EVENT_VERDICT;

    const hasCriticalFinding = result.validInlineFindings.some(f => f.severity === 'CRITICAL');
    const hasWarningFinding = result.validInlineFindings.some(f => f.severity === 'WARNING');

    // Precedence rule 1: Both Critical and Warning (medium-severity) findings must request changes
    if (hasCriticalFinding || hasWarningFinding) {
      reviewEvent = 'REQUEST_CHANGES';
    } else if (options?.isAiDegraded) {
      // Precedence rule 2: If AI failed / degraded, never allow APPROVE
      if (reviewEvent === 'APPROVE') {
        reviewEvent = 'COMMENT';
      }
    }

    // 4. Report Generation Gate:
    // Avoid generating a new review report on every review.
    // Generate a new review only when adding comments or changing the verdict,
    // otherwise update only the persistent summary comment and skip submitting a new review.
    const previousVerdict = await this.getLatestReviewState(octokit, owner, repo, pullNumber);
    const isVerdictChanged = previousVerdict === null || previousVerdict !== reviewEvent;
    const hasNewComments = comments.length > 0;

    if (!hasNewComments && !isVerdictChanged && !options?.forcePublish) {
      logger.info(
        {
          owner,
          repo,
          pullNumber,
          commitSha,
          reviewEvent,
          previousVerdict,
          commentsCount: 0
        },
        'Skipping new review report creation: no new comments to post and review verdict unchanged. Existing summary report updated.'
      );
      return {
        published: false,
        verdict: reviewEvent,
        commentsCount: 0,
        reason: 'UNMODIFIED_VERDICT_NO_NEW_COMMENTS'
      };
    }

    logger.info(
      {
        owner,
        repo,
        pullNumber,
        commitSha,
        event: reviewEvent,
        inlineCommentsCount: comments.length
      },
      'Submitting review to GitHub'
    );

    try {
      const response = await octokit.rest.pulls.createReview({
        owner,
        repo,
        pull_number: pullNumber,
        commit_id: commitSha,
        event: reviewEvent,
        body: summaryMarkdown,
        comments
      });

      logger.info({ owner, repo, pullNumber }, 'Successfully published GitHub pull request review');
      return {
        published: true,
        verdict: reviewEvent,
        commentsCount: comments.length,
        reviewId: response?.data?.id
      };
    } catch (error: any) {
      const isCommentPositionErr = this.isCommentPositionError(error);

      if (isCommentPositionErr && comments.length > 0) {
        logger.warn(
          {
            owner,
            repo,
            pullNumber,
            commitSha,
            err: error.message,
            responseData: error.response?.data
          },
          'GitHub rejected inline comments with 422 Unprocessable Entity (comment position error). Attempting per-comment recovery or fallback.'
        );

        // If multiple comments were submitted and createReviewComment is available,
        // submit the review verdict without comments and post valid inline comments individually.
        if (comments.length > 1 && typeof octokit.rest?.pulls?.createReviewComment === 'function') {
          let postedCount = 0;
          const failedFindings: AggregatedFinding[] = [];

          for (let i = 0; i < comments.length; i++) {
            const c = comments[i];
            try {
              await octokit.rest.pulls.createReviewComment({
                owner,
                repo,
                pull_number: pullNumber,
                commit_id: commitSha,
                path: c.path,
                line: c.line,
                side: c.side,
                body: c.body
              });
              postedCount++;
            } catch {
              failedFindings.push(findingsToComment[i]);
            }
          }

          if (postedCount > 0) {
            const recoveryBody = failedFindings.length === 0
              ? summaryMarkdown
              : this.buildFallbackSummaryMarkdown(
                  {
                    ...result,
                    validInlineFindings: failedFindings
                  },
                  commitSha,
                  options
                );

            const recoveryResponse = await octokit.rest.pulls.createReview({
              owner,
              repo,
              pull_number: pullNumber,
              commit_id: commitSha,
              event: reviewEvent,
              body: recoveryBody,
              comments: []
            });

            return {
              published: true,
              verdict: reviewEvent,
              commentsCount: postedCount,
              reviewId: recoveryResponse?.data?.id,
              reason: failedFindings.length > 0 ? 'PARTIAL_INLINE_FALLBACK' : 'INDIVIDUAL_INLINE_RECOVERY'
            };
          }
        }

        // Format standalone fallback review body containing all findings and suggestions
        const fallbackSummaryMarkdown = this.buildFallbackSummaryMarkdown(result, commitSha, options);

        try {
          const fallbackResponse = await octokit.rest.pulls.createReview({
            owner,
            repo,
            pull_number: pullNumber,
            commit_id: commitSha,
            event: reviewEvent,
            body: fallbackSummaryMarkdown,
            comments: [] // No inline comments; everything captured in body
          });

          logger.info(
            { owner, repo, pullNumber, commitSha },
            'Successfully published fallback GitHub review without inline comments'
          );
          return {
            published: true,
            verdict: reviewEvent,
            commentsCount: 0,
            reviewId: fallbackResponse?.data?.id,
            reason: 'FALLBACK_REVIEW_BODY'
          };
        } catch (fallbackError: any) {
          logger.error(
            {
              owner,
              repo,
              pullNumber,
              commitSha,
              originalError: error.message,
              originalStatus: error.status || error.statusCode,
              fallbackError: fallbackError.message,
              fallbackStatus: fallbackError.status || fallbackError.statusCode
            },
            'Failed both initial review and fallback review publication'
          );
          throw new Error(
            `Failed to publish PR review: Initial error (${error.message}); Fallback error (${fallbackError.message})`
          );
        }
      }

      // If not a recoverable comment position error, log and rethrow immediately
      logger.error(
        { owner, repo, pullNumber, status: error.status || error.statusCode, err: error.message },
        'Failed to submit review via Octokit'
      );
      throw error;
    }
  }

  public isCommentPositionError(error: any): boolean {
    if (!error) return false;
    const status = error.status || error.statusCode || error.response?.status;
    if (status !== 422) return false;

    const message = (error.message || '').toLowerCase();
    const responseData = error.response?.data;
    const responseMessage = (responseData?.message || '').toLowerCase();
    const errorList = Array.isArray(responseData?.errors) ? responseData.errors : [];

    // Specific phrases from GitHub for inline comment position / diff range errors
    const positionPhrases = [
      'part of the diff',
      'not in diff',
      'could not be anchored',
      'position is not part of the pull request',
      'diff range',
      'outside the diff',
      'diff_position_invalid',
      'line must be part of the diff',
      'pull_request_review_thread',
      'diff hunk'
    ];

    // Check if error message indicates an inline diff/position issue
    const combinedMessage = `${message} ${responseMessage}`;
    if (positionPhrases.some(phrase => combinedMessage.includes(phrase))) {
      return true;
    }

    // Inspect structured errors array
    for (const errItem of errorList) {
      if (typeof errItem === 'string') {
        const lowerItem = errItem.toLowerCase();
        if (positionPhrases.some(phrase => lowerItem.includes(phrase))) {
          return true;
        }
      } else if (typeof errItem === 'object' && errItem !== null) {
        const field = (errItem.field || '').toLowerCase();
        const code = (errItem.code || '').toLowerCase();
        const itemMsg = (errItem.message || '').toLowerCase();

        // Target field errors on line/position/side/diff_hunk
        if (['line', 'position', 'side', 'diff_hunk'].includes(field)) {
          return true;
        }

        if (positionPhrases.some(phrase => itemMsg.includes(phrase) || code.includes(phrase))) {
          return true;
        }
      }
    }

    return false;
  }

  private formatInlineComment(finding: AggregatedFinding): string {
    const severityBadge = {
      CRITICAL: '🚨 **CRITICAL**',
      WARNING: '⚠️ **WARNING**',
      SUGGESTION: '💡 **SUGGESTION**'
    }[finding.severity];

    const fp = finding.fingerprint || computeFindingFingerprint(finding);
    let markdown = `<!-- ai-pr-finding-id: ${fp} -->\n`;

    if (finding.isRegression) {
      markdown += `> [!CAUTION]\n`;
      const prevRef = finding.previousThreadId ? ` (previously resolved thread: \`${finding.previousThreadId}\`)` : '';
      markdown += `> 🔄 **REGRESSION ALERT**: This issue was previously fixed in an earlier commit${prevRef}, but has reappeared in this update!\n\n`;
    }

    markdown += `${severityBadge} [${finding.category}]: **${finding.title}**\n\n${finding.message}\n`;

    if (finding.suggestion && finding.suggestion.trim().length > 0) {
      markdown += `\n\`\`\`suggestion\n${finding.suggestion}\n\`\`\`\n`;
    }

    markdown += `\n> _Reviewed by AI PR Reviewer (${finding.source === 'RULE' ? 'Deterministic Rule' : 'Gemini AI'})_`;

    return markdown;
  }

  private buildLightweightReviewBody(
    commitSha: string,
    inlineCommentsCount: number,
    options?: ReviewMetadataOptions
  ): string {
    const shortSha = commitSha.slice(0, 7);
    let markdown = `<!-- ai-pr-review-bot-commit: ${commitSha} -->\n`;
    markdown += `### 🔍 Inline Code Review (\`${shortSha}\`)\n\n`;

    if (inlineCommentsCount > 0) {
      markdown += `Posted **${inlineCommentsCount}** inline comment(s) on changed lines. See the persistent **🤖 AI Pull Request Review** summary comment for the full overview and resolved issues history.`;
    } else {
      markdown += `Review status updated for commit \`${shortSha}\`. See the persistent **🤖 AI Pull Request Review** summary comment for details.`;
    }

    if (options?.isAiDegraded) {
      markdown += `\n\n> _Deterministic Rules Only; Gemini AI Unavailable_`;
    }

    return markdown;
  }

  private buildSummaryMarkdown(
    result: ReviewAggregationResult,
    commitSha: string,
    options?: ReviewMetadataOptions
  ): string {
    const totalFindings = result.validInlineFindings.length + result.outOfBoundsFindings.length;
    const criticalCount = result.validInlineFindings.filter(f => f.severity === 'CRITICAL').length;
    const warningCount = result.validInlineFindings.filter(f => f.severity === 'WARNING').length;
    const suggestionCount = result.validInlineFindings.filter(f => f.severity === 'SUGGESTION').length;
    const regressionCount = result.validInlineFindings.filter(f => f.isRegression).length;
    const resolvedCount = options?.resolvedIssues?.length ?? 0;

    let markdown = `<!-- ai-pr-review-bot-commit: ${commitSha} -->\n`;
    markdown += `## 🤖 AI Pull Request Review\n\n`;

    if (regressionCount > 0) {
      markdown += `> [!CAUTION]\n`;
      markdown += `> **Regression Alert**: ${regressionCount} previously fixed issue(s) have reappeared in commit \`${commitSha.slice(0, 7)}\`!\n\n`;
    }

    if (options?.isTruncated) {
      const skippedCount = options.skippedFiles?.length ?? 0;
      const returnedCount = options.totalFilesReturned ?? 0;
      const processedCount = Math.max(0, returnedCount - skippedCount);

      markdown += `> [!WARNING]\n`;
      markdown += `> **Incomplete Review**: PR analysis was truncated because it exceeded thresholds (${options.truncationReason}).\n`;
      markdown += `> - **Processed & Analyzed Files**: ${processedCount}\n`;
      markdown += `> - **Skipped Files (Retrieved)**: ${skippedCount}\n`;
      markdown += `> - **Unfetched Files**: Additional changed files in this PR were not fetched or analyzed (exact remaining count unknown from paginated stream).\n\n`;
    }

    markdown += `${result.summary}\n\n`;

    markdown += `### 📊 Review Overview\n`;
    markdown += `- **Active Issues Identified**: ${totalFindings}\n`;
    markdown += `- **Critical**: ${criticalCount} 🚨\n`;
    markdown += `- **Warnings**: ${warningCount} ⚠️\n`;
    markdown += `- **Suggestions**: ${suggestionCount} 💡\n`;
    if (resolvedCount > 0) {
      markdown += `- **Resolved Issues**: ${resolvedCount} ✅\n`;
    }
    if (regressionCount > 0) {
      markdown += `- **Regressions**: ${regressionCount} 🔄🚨\n`;
    }
    markdown += `\n`;

    if (result.validInlineFindings.length > 0) {
      markdown += `### 🔍 Actionable Findings Summary\n\n`;
      markdown += `| File | Line | Severity | Category | Title | Status |\n`;
      markdown += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;

      for (const f of result.validInlineFindings) {
        const icon = f.severity === 'CRITICAL' ? '🚨' : f.severity === 'WARNING' ? '⚠️' : '💡';
        const status = f.isRegression ? '🔄 **REGRESSION**' : 'Active';
        markdown += `| \`${f.path}\` | \`${f.line}\` | ${icon} ${f.severity} | ${f.category} | ${f.title} | ${status} |\n`;
      }
      markdown += `\n`;
    }

    if (options?.resolvedIssues && options.resolvedIssues.length > 0) {
      markdown += `### ✅ Resolved Issues History\n\n`;
      markdown += `| File | Issue | Resolved In |\n`;
      markdown += `| :--- | :--- | :--- |\n`;
      for (const r of options.resolvedIssues) {
        markdown += `| \`${r.path}\` | ${r.title || 'Addressed'} | \`${r.resolvedInCommit.slice(0, 7)}\` |\n`;
      }
      markdown += `\n`;
    }

    if (result.outOfBoundsFindings.length > 0) {
      markdown += `> [!NOTE]\n`;
      markdown += `> ${result.outOfBoundsFindings.length} observation(s) targeted lines outside the changed diff hunks and were excluded from inline comments.\n\n`;
    }

    if (options?.skippedFiles && options.skippedFiles.length > 0) {
      markdown += `### 📁 Skipped Files Details\n`;
      markdown += `> [!NOTE]\n`;
      markdown += `> ${options.skippedFiles.length} file(s) were excluded from review:\n`;
      for (const sf of options.skippedFiles.slice(0, 15)) {
        markdown += `> - \`${sf.filename}\`: ${sf.details || sf.reason}\n`;
      }
      if (options.skippedFiles.length > 15) {
        markdown += `> - ...and ${options.skippedFiles.length - 15} more files\n`;
      }
      markdown += `\n`;
    }

    if (options?.isAiDegraded) {
      markdown += `---\n*Automated review powered by Fastify & Octokit (Deterministic Rules Only; Gemini AI Unavailable).*`;
    } else if (options?.modelUsed) {
      markdown += `---\n*Automated review powered by Fastify, Octokit & Google Gemini (${options.modelUsed}).*`;
    } else {
      markdown += `---\n*Automated review powered by Fastify, Octokit & Google Gemini.*`;
    }

    return markdown;
  }

  private buildFallbackSummaryMarkdown(
    result: ReviewAggregationResult,
    commitSha: string,
    options?: ReviewMetadataOptions
  ): string {
    let markdown = `<!-- ai-pr-review-bot-commit: ${commitSha} -->\n`;
    markdown += `## 🤖 AI Pull Request Review (Fallback Summary)\n\n`;

    markdown += `> [!WARNING]\n`;
    markdown += `> **Inline Placement Failed (HTTP 422)**: GitHub rejected one or more inline review comments because targeted lines shifted or could not be anchored to diff hunks. All actionable findings and code suggestions are detailed below.\n\n`;

    if (options?.isTruncated) {
      const skippedCount = options.skippedFiles?.length ?? 0;
      const returnedCount = options.totalFilesReturned ?? 0;
      const processedCount = Math.max(0, returnedCount - skippedCount);

      markdown += `> [!WARNING]\n`;
      markdown += `> **Incomplete Review**: PR analysis was truncated (${options.truncationReason}).\n`;
      markdown += `> - **Processed & Analyzed Files**: ${processedCount}\n`;
      markdown += `> - **Skipped Files (Retrieved)**: ${skippedCount}\n`;
      markdown += `> - **Unfetched Files**: Additional changed files in this PR were not fetched or analyzed (exact remaining count unknown from paginated stream).\n\n`;
    }

    markdown += `${result.summary}\n\n`;

    if (result.validInlineFindings.length > 0) {
      markdown += `### 🔍 Actionable Findings Detail\n\n`;

      for (let i = 0; i < result.validInlineFindings.length; i++) {
        const f = result.validInlineFindings[i];
        const icon = f.severity === 'CRITICAL' ? '🚨' : f.severity === 'WARNING' ? '⚠️' : '💡';

        markdown += `#### ${i + 1}. [${icon} ${f.severity}] \`${f.path}:${f.line}\` (${f.category})\n`;
        markdown += `**${f.title}**\n\n`;
        markdown += `${f.message}\n`;

        if (f.suggestion && f.suggestion.trim().length > 0) {
          markdown += `\n\`\`\`suggestion\n${f.suggestion}\n\`\`\`\n`;
        }

        markdown += `\n---\n`;
      }
    }

    if (options?.skippedFiles && options.skippedFiles.length > 0) {
      markdown += `### 📁 Skipped Files Details\n`;
      markdown += `> [!NOTE]\n`;
      markdown += `> ${options.skippedFiles.length} file(s) were excluded from review:\n`;
      for (const sf of options.skippedFiles.slice(0, 15)) {
        markdown += `> - \`${sf.filename}\`: ${sf.details || sf.reason}\n`;
      }
      markdown += `\n`;
    }

    if (options?.isAiDegraded) {
      markdown += `*Automated review powered by Fastify & Octokit (Deterministic Rules Only; Gemini AI Unavailable).*`;
    } else if (options?.modelUsed) {
      markdown += `*Automated review powered by Fastify, Octokit & Google Gemini (${options.modelUsed}).*`;
    } else {
      markdown += `*Automated review powered by Fastify, Octokit & Google Gemini.*`;
    }

    return markdown;
  }
}


