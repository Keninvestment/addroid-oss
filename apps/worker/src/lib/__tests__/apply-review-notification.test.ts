import assert from "node:assert/strict";
import test from "node:test";
import type { SlackNotificationPayload } from "@addroid/config";
import { notifyIfApplyNeedsReview } from "../apply-review-notification.js";

async function run(
  findUnique: () => Promise<{ result: unknown } | null>,
  loadMeta: () => Promise<{ prNumber: number; repoFullName: string } | null> = async () => ({
    prNumber: 7,
    repoFullName: "example/ops",
  }),
) {
  const sent: SlackNotificationPayload[] = [];
  const notified = await notifyIfApplyNeedsReview({
    // Only a read is available: any write or re-execution attempt would throw.
    prisma: { applyJob: { findUnique } } as never,
    applyJobId: "apply_1",
    loadMeta,
    applyUrl: "http://localhost:3000/apply/apply_1",
    send: async (payload) => {
      sent.push(payload);
    },
  });
  return { notified, sent };
}

const quarantined = { result: { reason: "uncertain_previous_attempt", needsReview: true } };

test("quarantined apply sends one needs_review notification", async () => {
  const { notified, sent } = await run(async () => quarantined);
  assert.equal(notified, true);
  assert.deepEqual(sent, [
    {
      kind: "apply.needs_review",
      data: {
        applyJobId: "apply_1",
        prNumber: 7,
        repoFullName: "example/ops",
        applyUrl: "http://localhost:3000/apply/apply_1",
      },
    },
  ]);
});

test("missing PR metadata does not suppress the needs_review notification", async () => {
  const { notified, sent } = await run(
    async () => quarantined,
    async () => {
      throw new Error("db down");
    },
  );
  assert.equal(notified, true);
  assert.equal(sent.length, 1);
});

test("ordinary failures and missing rows fall through to the existing path", async () => {
  for (const find of [
    async () => ({ result: { reason: "loader_error" } }),
    async () => ({ result: null }),
    async () => null,
  ]) {
    const { notified, sent } = await run(find);
    assert.equal(notified, false);
    assert.equal(sent.length, 0);
  }
});

test("DB lookup failure propagates so queue redelivery can retry notification", async () => {
  await assert.rejects(
    () =>
      run(async () => {
        throw new Error("db down");
      }),
    /db down/,
  );
});
