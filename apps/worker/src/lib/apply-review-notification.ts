import type { SlackNotificationPayload } from "@addroid/config";
import type { PrismaClient } from "@addroid/db";

/**
 * Sends `apply.needs_review` when the apply_job was quarantined with an unknown
 * outcome, and reports whether it was. Reads the persisted flag rather than the
 * run summary, so a redelivery after a crash between quarantine and
 * notification still reaches a human. Only notifies; never re-executes.
 */
export async function notifyIfApplyNeedsReview(opts: {
  prisma: PrismaClient;
  applyJobId: string;
  loadMeta: () => Promise<{ prNumber: number; repoFullName: string } | null>;
  applyUrl?: string;
  send: (payload: SlackNotificationPayload) => Promise<void>;
}): Promise<boolean> {
  // Let DB lookup failures propagate so the queue retries notification delivery
  // (replaySkipped prevents Meta re-execution on redelivery).
  const row = await opts.prisma.applyJob.findUnique({
    where: { id: opts.applyJobId },
    select: { result: true },
  });
  const result = row?.result as { needsReview?: unknown } | null | undefined;
  if (result?.needsReview !== true) return false;

  const meta = await opts.loadMeta().catch(() => null);
  await opts.send({
    kind: "apply.needs_review",
    data: {
      applyJobId: opts.applyJobId,
      ...(meta ? { prNumber: meta.prNumber } : {}),
      ...(meta?.repoFullName ? { repoFullName: meta.repoFullName } : {}),
      ...(opts.applyUrl ? { applyUrl: opts.applyUrl } : {}),
    },
  });
  return true;
}
