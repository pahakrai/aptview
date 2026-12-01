import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { eq, desc } from 'drizzle-orm';
import { db } from '../../database/client';
import { pendingReviews, pendingTestReviews } from '../../database/schema';
import type { ReviewJobData } from './review.processor';
import { ExperimentsService } from '../experiments/experiments.service';
import type { ReviewDeciderRole } from '@aigov/shared-types';

/**
 * ReviewsService — Manages HITL review threads and state.
 *
 * Review state lifecycle:
 *   fetching → reviewing → awaiting_approval → posting → done
 *                                                  ↘ cancelled
 *
 * Revision loop:
 *   awaiting_approval → (revise) → reviewing → awaiting_approval (up to 3 rounds)
 *
 * Test generation (Phase 2):
 *   done (code review) → generating → reviewing_tests → awaiting_approval → posting → done
 *
 * State is persisted in Postgres (pending_reviews / pending_test_reviews) so a
 * review survives a restart and is shared across worker replicas. The
 * thread→arm mapping (experimentId + variantId) rides on the same rows for
 * A/B attribution.
 */

export interface PendingReview {
  threadId: string;
  prNumber: number;
  prTitle: string;
  owner: string;
  repo: string;
  sourceBranch: string;
  targetBranch: string;
  author: string;
  reviewText: string;
  diffContent?: string;
  taskDescription?: string;
  guidelines?: string;
  contextRetrieved?: Record<string, unknown>;
  status: 'awaiting_approval' | 'posting' | 'done' | 'cancelled';
  revisionCount: number;
  experimentId?: string;
  variantId?: string;
  createdAt: string;
}

export interface PendingTestReview {
  threadId: string;
  prNumber: number;
  prTitle: string;
  owner: string;
  repo: string;
  sourceBranch: string;
  targetBranch: string;
  author: string;
  generatedTestsContent: string;
  testReviewText: string;
  testTypes: string[];
  status: 'awaiting_approval' | 'posting' | 'done' | 'cancelled';
  experimentId?: string;
  variantId?: string;
  createdAt: string;
}

const MAX_REVISIONS = 3;

type ReviewStatus = PendingReview['status'];

function toPendingReview(row: typeof pendingReviews.$inferSelect): PendingReview {
  return {
    threadId: row.threadId,
    prNumber: row.prNumber,
    prTitle: row.prTitle ?? '',
    owner: row.owner,
    repo: row.repo,
    sourceBranch: row.sourceBranch ?? '',
    targetBranch: row.targetBranch ?? '',
    author: row.author ?? '',
    reviewText: row.reviewText,
    diffContent: row.diffContent ?? undefined,
    taskDescription: row.taskDescription ?? undefined,
    guidelines: row.guidelines ?? undefined,
    contextRetrieved: row.contextRetrieved ?? undefined,
    status: row.status as ReviewStatus,
    revisionCount: row.revisionCount,
    experimentId: row.experimentId ?? undefined,
    variantId: row.variantId ?? undefined,
    createdAt: row.createdAt.toISOString(),
  };
}

function toPendingTestReview(
  row: typeof pendingTestReviews.$inferSelect,
): PendingTestReview {
  return {
    threadId: row.threadId,
    prNumber: row.prNumber,
    prTitle: row.prTitle ?? '',
    owner: row.owner,
    repo: row.repo,
    sourceBranch: row.sourceBranch ?? '',
    targetBranch: row.targetBranch ?? '',
    author: row.author ?? '',
    generatedTestsContent: row.generatedTestsContent,
    testReviewText: row.testReviewText,
    testTypes: row.testTypes ?? [],
    status: row.status as ReviewStatus,
    experimentId: row.experimentId ?? undefined,
    variantId: row.variantId ?? undefined,
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class ReviewsService {
  private webSocketServer: { emit: (event: string, data: unknown) => void } | null = null;

  constructor(
    @InjectQueue('reviews') private readonly reviewQueue: Queue,
    private readonly experimentsService: ExperimentsService,
  ) {}

  setServer(server: { emit: (event: string, data: unknown) => void }) {
    this.webSocketServer = server;
  }

  /**
   * Enqueue a review analysis job.
   */
  async startReview(data: Omit<ReviewJobData, 'threadId'>): Promise<{ threadId: string }> {
    const threadId = randomUUID();
    await this.reviewQueue.add('review-analyze', { ...data, threadId });
    return { threadId };
  }

  /**
   * Save (upsert) a pending code review and notify WebSocket clients.
   */
  async savePendingReview(
    threadId: string,
    review: Omit<PendingReview, 'threadId' | 'createdAt' | 'revisionCount'> & { revisionCount?: number },
  ): Promise<void> {
    const values = {
      prNumber: review.prNumber,
      prTitle: review.prTitle,
      owner: review.owner,
      repo: review.repo,
      sourceBranch: review.sourceBranch,
      targetBranch: review.targetBranch,
      author: review.author,
      reviewText: review.reviewText,
      diffContent: review.diffContent ?? null,
      taskDescription: review.taskDescription ?? null,
      guidelines: review.guidelines ?? null,
      contextRetrieved: review.contextRetrieved ?? null,
      status: review.status,
      revisionCount: review.revisionCount ?? 0,
      experimentId: review.experimentId ?? null,
      variantId: review.variantId ?? null,
    };

    await db
      .insert(pendingReviews)
      .values({ threadId, ...values })
      .onConflictDoUpdate({
        target: pendingReviews.threadId,
        set: { ...values, updatedAt: new Date() },
      });

    if (this.webSocketServer) {
      this.webSocketServer.emit('review:complete', {
        threadId,
        prNumber: review.prNumber,
        prTitle: review.prTitle,
        owner: review.owner,
        repo: review.repo,
        sourceBranch: review.sourceBranch,
        targetBranch: review.targetBranch,
        author: review.author,
        reviewText: review.reviewText,
        status: review.status,
        revisionCount: review.revisionCount ?? 0,
      });
    }
  }

  /**
   * Save (upsert) a pending test review (Phase 2) and notify clients.
   */
  async savePendingTestReview(
    threadId: string,
    review: Omit<PendingTestReview, 'threadId' | 'createdAt'>,
  ): Promise<void> {
    const values = {
      prNumber: review.prNumber,
      prTitle: review.prTitle,
      owner: review.owner,
      repo: review.repo,
      sourceBranch: review.sourceBranch,
      targetBranch: review.targetBranch,
      author: review.author,
      generatedTestsContent: review.generatedTestsContent,
      testReviewText: review.testReviewText,
      testTypes: review.testTypes,
      status: review.status,
      experimentId: review.experimentId ?? null,
      variantId: review.variantId ?? null,
    };

    await db
      .insert(pendingTestReviews)
      .values({ threadId, ...values })
      .onConflictDoUpdate({
        target: pendingTestReviews.threadId,
        set: { ...values, updatedAt: new Date() },
      });

    if (this.webSocketServer) {
      this.webSocketServer.emit('review:complete', {
        threadId,
        prNumber: review.prNumber,
        prTitle: review.prTitle,
        owner: review.owner,
        repo: review.repo,
        phase: 'tests',
        generatedTestsContent: review.generatedTestsContent,
        testReviewText: review.testReviewText,
        testTypes: review.testTypes,
        status: review.status,
      });
    }
  }

  async getReview(threadId: string): Promise<PendingReview | null> {
    const [row] = await db
      .select()
      .from(pendingReviews)
      .where(eq(pendingReviews.threadId, threadId))
      .limit(1);
    return row ? toPendingReview(row) : null;
  }

  async getTestReview(threadId: string): Promise<PendingTestReview | null> {
    const [row] = await db
      .select()
      .from(pendingTestReviews)
      .where(eq(pendingTestReviews.threadId, threadId))
      .limit(1);
    return row ? toPendingTestReview(row) : null;
  }

  async listPending(): Promise<PendingReview[]> {
    const rows = await db
      .select()
      .from(pendingReviews)
      .where(eq(pendingReviews.status, 'awaiting_approval'))
      .orderBy(desc(pendingReviews.createdAt));
    return rows.map(toPendingReview);
  }

  async listPendingTestReviews(): Promise<PendingTestReview[]> {
    const rows = await db
      .select()
      .from(pendingTestReviews)
      .where(eq(pendingTestReviews.status, 'awaiting_approval'))
      .orderBy(desc(pendingTestReviews.createdAt));
    return rows.map(toPendingTestReview);
  }

  /**
   * Request a code review revision.
   */
  async reviseReview(
    threadId: string,
    feedback: string,
    starRating?: number,
    deciderRole?: ReviewDeciderRole,
    deciderId?: string,
  ): Promise<{ revisionCount: number; remaining: number }> {
    const review = await this.getReview(threadId);
    if (!review) throw new Error(`Review ${threadId} not found`);
    if (review.status !== 'awaiting_approval') {
      throw new Error(`Review ${threadId} is not awaiting approval (current: ${review.status})`);
    }

    const newCount = review.revisionCount + 1;
    if (newCount > MAX_REVISIONS) {
      throw new Error(`Maximum revision rounds (${MAX_REVISIONS}) reached. Please approve or cancel.`);
    }

    await db
      .update(pendingReviews)
      .set({ revisionCount: newCount, status: 'posting', updatedAt: new Date() })
      .where(eq(pendingReviews.threadId, threadId));

    await this.reviewQueue.add('review-revise', { threadId, feedback });

    await this.experimentsService.recordHumanDecision({
      threadId,
      repositoryFullName: `${review.owner}/${review.repo}`,
      prNumber: review.prNumber,
      action: 'revise',
      revisionCount: newCount,
      note: feedback,
      deciderRole: deciderRole ?? 'author',
      deciderId: deciderId ?? null,
      starRating: starRating ?? null,
      aiReviewOutput: review.reviewText,
      modifiedReview: feedback,
      codeSnippet: review.diffContent ?? null,
      contextRetrieved: review.contextRetrieved ?? null,
      taskDescription: review.taskDescription ?? null,
      codeStandards: review.guidelines ? { guidelines: review.guidelines } : null,
    });

    if (this.webSocketServer) {
      this.webSocketServer.emit('review:status', {
        threadId, status: 'reviewing', revisionCount: newCount, remaining: MAX_REVISIONS - newCount,
      });
    }

    return { revisionCount: newCount, remaining: MAX_REVISIONS - newCount };
  }

  /**
   * Approve code review. Optionally triggers Phase 2 test generation.
   */
  async approveReview(
    threadId: string,
    notes?: string,
    generateTests?: boolean,
    testTypes?: string[],
    starRating?: number,
    deciderRole?: ReviewDeciderRole,
    deciderId?: string,
  ): Promise<void> {
    const review = await this.getReview(threadId);
    if (!review) throw new Error(`Review ${threadId} not found`);

    await db
      .update(pendingReviews)
      .set({ status: 'posting', updatedAt: new Date() })
      .where(eq(pendingReviews.threadId, threadId));

    await this.experimentsService.recordHumanDecision({
      threadId,
      repositoryFullName: `${review.owner}/${review.repo}`,
      prNumber: review.prNumber,
      action: 'approve',
      revisionCount: review.revisionCount,
      note: notes,
      deciderRole: deciderRole ?? 'author',
      deciderId: deciderId ?? null,
      starRating: starRating ?? null,
      aiReviewOutput: review.reviewText,
      modifiedReview: notes ?? null,
      codeSnippet: review.diffContent ?? null,
      contextRetrieved: review.contextRetrieved ?? null,
      taskDescription: review.taskDescription ?? null,
      codeStandards: review.guidelines ? { guidelines: review.guidelines } : null,
    });

    await this.reviewQueue.add('review-post', { threadId, notes, generateTests, testTypes });
  }

  /**
   * Approve generated tests (Phase 2) — post to GitHub.
   */
  async approveTestsReview(threadId: string): Promise<void> {
    const review = await this.getTestReview(threadId);
    if (!review) throw new Error(`Test review ${threadId} not found`);

    await db
      .update(pendingTestReviews)
      .set({ status: 'posting', updatedAt: new Date() })
      .where(eq(pendingTestReviews.threadId, threadId));

    await this.reviewQueue.add('test-post', { threadId });

    if (this.webSocketServer) {
      this.webSocketServer.emit('review:status', { threadId, status: 'posting', phase: 'tests' });
    }
  }

  async cancelReview(
    threadId: string,
    starRating?: number,
    deciderRole?: ReviewDeciderRole,
    deciderId?: string,
  ): Promise<void> {
    const review = await this.getReview(threadId);
    if (!review) throw new Error(`Review ${threadId} not found`);

    await db
      .update(pendingReviews)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(pendingReviews.threadId, threadId));

    await this.experimentsService.recordHumanDecision({
      threadId,
      repositoryFullName: `${review.owner}/${review.repo}`,
      prNumber: review.prNumber,
      action: 'cancel',
      revisionCount: review.revisionCount,
      deciderRole: deciderRole ?? 'author',
      deciderId: deciderId ?? null,
      starRating: starRating ?? null,
      aiReviewOutput: review.reviewText,
      codeSnippet: review.diffContent ?? null,
      contextRetrieved: review.contextRetrieved ?? null,
      taskDescription: review.taskDescription ?? null,
      codeStandards: review.guidelines ? { guidelines: review.guidelines } : null,
    });
  }

  /**
   * Cancel a pending test review.
   */
  async cancelTestReview(threadId: string): Promise<void> {
    const review = await this.getTestReview(threadId);
    if (!review) throw new Error(`Test review ${threadId} not found`);

    await db
      .update(pendingTestReviews)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(pendingTestReviews.threadId, threadId));
  }

  async updateReviewStatus(threadId: string, status: PendingReview['status']): Promise<void> {
    await db
      .update(pendingReviews)
      .set({ status, updatedAt: new Date() })
      .where(eq(pendingReviews.threadId, threadId));

    // Notify desktop in real-time — avoids waiting for polling cycle
    if (this.webSocketServer) {
      this.webSocketServer.emit('review:status', { threadId, status });
    }
  }
}
