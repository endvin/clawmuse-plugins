import { z } from "zod";

export const RESUME_NOTICE_KIND = "auto-resume-status";
export const RESUME_NOTICE_VERSION = 1;

export const ResumeNoticeStatusSchema = z.enum([
  "scheduled",
  "waiting",
  "paused",
  "continuing",
  "continued",
  "skipped",
  "canceled",
  "stopped",
]);

export type ResumeNoticeStatus = z.infer<typeof ResumeNoticeStatusSchema>;

export const ResumeNoticeReasonSchema = z.enum([
  "new-turn",
  "provider-off",
  "provider-unsupported",
  "account-changed",
  "model-changed",
  "agent-changed",
  "max-attempts",
  "retries-exhausted",
  "delivery-failed",
  "interrupted",
]);

export type ResumeNoticeReason = z.infer<typeof ResumeNoticeReasonSchema>;

export const ResumeNoticeDataSchema = z.object({
  status: ResumeNoticeStatusSchema,
  provider: z.string(),
  /** Detected provider quota reset instant when known. */
  resetAt: z.string().nullable(),
  /** Scheduled continue or next verification check time. */
  dueAt: z.string().nullable(),
  /** Present while waiting for authentication or quota verification. */
  waiting: z.enum(["auth", "usage"]).nullable(),
  /** 1-based retry index when retrying without an exhausted window. */
  retryAttempt: z.number().int().positive().nullable(),
  /** Total bounded retries in the retry sequence. */
  retryTotal: z.number().int().positive().nullable(),
  /** Structured explanation for canceled/stopped states; localized on the client. */
  reason: ResumeNoticeReasonSchema.nullable(),
  /** ISO timestamp of the latest status update. */
  updatedAt: z.string(),
});

export type ResumeNoticeData = z.infer<typeof ResumeNoticeDataSchema>;
