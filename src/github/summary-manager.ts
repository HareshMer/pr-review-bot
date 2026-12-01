import { Octokit } from '@octokit/rest';
import { AggregatedFinding, ReviewAggregationResult } from '../analyzer/aggregator.js';
import { SkippedFile } from './diff-service.js';
import { ResolvedIssueSummary } from './thread-manager.js';
import { logger } from '../utils/logger.js';

export interface SummaryCommentOptions {
  skippedFiles?: SkippedFile[];
  isTruncated?: boolean;
  truncationReason?: string;
  totalFilesReturned?: number;
  totalChangedLines?: number;
  modelUsed?: string;
  isAiDegraded?: boolean;
  resolvedIssues?: ResolvedIssueSummary[];
}

export interface ExistingSummaryComment {
  commentId: number;
  previousCommitSha?: string;
}

export class SummaryCommentManager {
  public static readonly SUMMARY_MARKER = '<!-- ai-pr-review-overall-summary -->';
  private static readonly COMMIT_MARKER_REGEX = /<!--\s*ai-pr-review-bot-commit:\s*([a-fA-F0-9]+)\s*-->/;

  /**
   * Publishes or updates the single persistent PR overall summary comment.
   */
  public async publishOrUpdateSummary(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number,
    commitSha: string,
    result: ReviewAggregationResult,
    options?: SummaryCommentOptions
  ): Promise<number | null> {
    const markdown = this.buildSummaryMarkdown(result, commitSha, options);

    try {
      const existingCommentId = await this.findExistingSummaryComment(octokit, owner, repo, pullNumber);

      if (existingCommentId) {
        logger.info(
          { owner, repo, pullNumber, commentId: existingCommentId, commitSha },
          'Updating existing PR summary comment'
        );

        await octokit.rest.issues.updateComment({
          owner,
          repo,
          comment_id: existingCommentId,
          body: markdown
        });

        return existingCommentId;
      } else {
        logger.info(
          { owner, repo, pullNumber, commitSha },
          'Creating new persistent PR summary comment'
        );

        const { data: newComment } = await octokit.rest.issues.createComment({
          owner,
          repo,
          issue_number: pullNumber,
          body: markdown
        });

        return newComment.id;
      }
    } catch (err: any) {
      logger.error(
        { owner, repo, pullNumber, commitSha, err: err.message },
        'Failed to create or update persistent PR summary comment'
      );
      return null;
    }
  }

  /**
   * Searches for an existing summary comment containing the unique marker.
   */
  public async findExistingSummaryComment(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<number | null> {
    const details = await this.findExistingSummaryCommentDetails(octokit, owner, repo, pullNumber);
    return details ? details.commentId : null;
  }

  /**
   * Searches for an existing summary comment and extracts its ID and last reviewed commit SHA.
   */
  public async findExistingSummaryCommentDetails(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<ExistingSummaryComment | null> {
    const extractDetails = (c: { id: number; body?: string | null }): ExistingSummaryComment | null => {
      if (c.body && c.body.includes(SummaryCommentManager.SUMMARY_MARKER)) {
        const match = SummaryCommentManager.COMMIT_MARKER_REGEX.exec(c.body);
        return {
          commentId: c.id,
          previousCommitSha: match ? match[1] : undefined
        };
      }
      return null;
    };

    try {
      if (octokit.paginate && typeof octokit.paginate.iterator === 'function') {
        const iterator = octokit.paginate.iterator(octokit.rest.issues.listComments, {
          owner,
          repo,
          issue_number: pullNumber,
          per_page: 100
        });

        for await (const { data: comments } of iterator) {
          for (const c of comments) {
            const found = extractDetails(c);
            if (found) return found;
          }
        }
      } else {
        const { data: comments } = await octokit.rest.issues.listComments({
          owner,
          repo,
          issue_number: pullNumber,
          per_page: 100
        });

        for (const c of comments) {
          const found = extractDetails(c);
          if (found) return found;
        }
      }

      return null;
    } catch (err: any) {
      logger.warn({ owner, repo, pullNumber, err: err.message }, 'Failed to list PR comments for summary lookup');
      return null;
    }
  }

  /**
   * Builds the formatted markdown for the overall PR summary.
   */
  public buildSummaryMarkdown(
    result: ReviewAggregationResult,
    commitSha: string,
    options?: SummaryCommentOptions
  ): string {
    const totalFindings = result.validInlineFindings.length + result.outOfBoundsFindings.length;
    const criticalCount = result.validInlineFindings.filter(f => f.severity === 'CRITICAL').length;
    const warningCount = result.validInlineFindings.filter(f => f.severity === 'WARNING').length;
    const suggestionCount = result.validInlineFindings.filter(f => f.severity === 'SUGGESTION').length;
    const regressionCount = result.validInlineFindings.filter(f => f.isRegression).length;
    const resolvedCount = options?.resolvedIssues?.length ?? 0;

    let markdown = `${SummaryCommentManager.SUMMARY_MARKER}\n`;
    markdown += `<!-- ai-pr-review-bot-commit: ${commitSha} -->\n`;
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
      markdown += `> - **Skipped Files (Retrieved)**: ${skippedCount}\n\n`;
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
}

