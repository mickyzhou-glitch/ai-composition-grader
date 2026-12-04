import type { AnalysisJobRecord } from "../jobs/analysis-job-repository";
import type {
  BatchReanalysisCommitItem,
  BatchReanalysisCommitOptions,
  BatchReanalysisCommitResult,
  BatchReanalysisPreview,
  PublicAnalysisJobView,
  RejectReviewInput,
  RejectReviewResult,
  RevisionRequestInput,
  RevisionRequestResult,
} from "./contracts";
import { ReanalysisRepository } from "./reanalysis-repository";

function toPublicJobView(job: AnalysisJobRecord): PublicAnalysisJobView {
  return {
    id: job.id,
    reviewId: job.reviewId,
    mode: job.mode,
    status: job.status,
    progressStage: job.progressStage,
    message: null,
    createdAt: job.createdAt.toISOString(),
    finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}

export class ReanalysisService {
  constructor(private readonly repository: ReanalysisRepository) {}

  preview(
    ownerId: string,
    reviewIds: string[],
    options?: { requireSavedFramework?: boolean },
  ): BatchReanalysisPreview {
    return this.repository.preview(ownerId, reviewIds, options);
  }

  rejectReview(
    ownerId: string,
    reviewId: string,
    input: RejectReviewInput,
  ): RejectReviewResult {
    return this.repository.rejectReview(ownerId, reviewId, input);
  }

  requestRevision(
    ownerId: string,
    reviewId: string,
    input: RevisionRequestInput,
  ): RevisionRequestResult {
    return {
      newlyQueued: true,
      job: toPublicJobView(this.repository.requestRevision(ownerId, reviewId, input)),
    };
  }

  commitBatch(
    ownerId: string,
    items: BatchReanalysisCommitItem[],
    options: BatchReanalysisCommitOptions = {},
  ): BatchReanalysisCommitResult {
    return this.repository.commitBatch(ownerId, items, options);
  }
}
