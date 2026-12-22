import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runScheduledAutomationRuleJob, syncAndScheduleAutomationRules } from "../automation-rules-runtime.js";

// Minute-based schedules keep these slots independent of the host timezone.
const BEFORE = new Date("2026-09-09T06:07:00.000Z");
const SLOT = new Date("2026-09-09T06:15:00.000Z");

type Job = { id: string; state: string; data: { scheduledFor: string } };

function makeHarness(t: { after(fn: () => void): void }) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "addroid-rule-schedule-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(rootDir, "workflows"));
  const define = (schedule: string, enabled = true, gte = 1000) =>
    fs.writeFileSync(
      path.join(rootDir, "workflows/automation-rules.yaml"),
      `version: 1
rules:
  - id: rule_key
    enabled: ${enabled}
    schedule: "${schedule}"
    intent: review high spend
    scope:
      level: campaign
    window:
      preset: today
      timezone: account
    metrics:
      spend:
        field: spend
        unit: currency
    when:
      all:
        - metric: spend
          gte: ${gte}
    action:
      type: proposal_pr
      proposal: budget_review
    safety:
      mode: proposal
`,
      "utf8",
    );
  define("*/15 * * * *");

  const row: Record<string, unknown> = {
    id: "rule_1", key: "rule_key", enabled: true, schedule: "", scheduledJobId: null, nextRunAt: null,
  };
  const jobs = new Map<string, Job>();
  const calls = { send: 0, cancel: [] as string[] };
  let lookupError: Error | null = null;
  let cancelError: Error | null = null;
  const prisma = {
    automationRule: {
      async upsert(args: { update: { enabled: boolean; schedule: string } }) {
        row.enabled = args.update.enabled;
        row.schedule = args.update.schedule;
      },
      async findMany() { return [{ ...row }]; },
      async findFirst() { return { ...row }; },
      async findUnique() { return { id: row.id }; },
      async update(args: { data: Record<string, unknown> }) { Object.assign(row, args.data); },
    },
    adAccount: { async findMany() { return []; } },
    workspace: {
      async findUnique() {
        return { opsRepoId: "repo_1", opsRepo: { owner: "example", name: "ops", defaultBranch: "main" } };
      },
    },
    githubRepo: {
      async findUnique() {
        return { id: "repo_1", owner: "example", name: "ops", defaultBranch: "main" };
      },
    },
  };
  const boss = {
    async send(_name: string, data: Job["data"]) {
      calls.send += 1;
      const id = `job_${calls.send}`;
      jobs.set(id, { id, state: "created", data });
      return id;
    },
    async cancel(_name: string, id: string) {
      calls.cancel.push(id);
      if (cancelError) throw cancelError;
      const job = jobs.get(id);
      if (job) job.state = "cancelled";
    },
    async getJobById(_name: string, id: string) {
      if (lookupError) throw lookupError;
      return jobs.get(id) ?? null;
    },
  };
  const env = { ADDROID_OPS_REPO_LOCAL_DIR: rootDir };
  const base = { prisma: prisma as never, boss: boss as never, workspaceId: "ws_1", env };
  return {
    row, jobs, calls, define,
    failLookup: (err: Error | null) => { lookupError = err; },
    failCancel: (err: Error | null) => { cancelError = err; },
    sync: (now: Date) => syncAndScheduleAutomationRules({ ...base, now }),
    run: (jobId: string) => runScheduledAutomationRuleJob({
      ...base, ruleId: "rule_1", jobId, insightsProvider: {} as never, mutationExecutor: null,
      scheduledFor: jobs.get(jobId)!.data.scheduledFor,
    }),
  };
}

test("repeated syncs keep one reservation while the schedule is unchanged", async (t) => {
  const h = makeHarness(t);
  for (let minute = 0; minute < 8; minute += 2) {
    const result = await h.sync(new Date(BEFORE.getTime() + minute * 60_000));
    assert.deepEqual(result, { loaded: 1, scheduled: 1 });
  }
  // Conditions are read from YAML at run time, so they need no new reservation.
  h.define("*/15 * * * *", true, 2000);
  await h.sync(new Date("2026-09-09T06:14:59.999Z"));
  assert.equal(h.calls.send, 1);
  assert.deepEqual(h.calls.cancel, []);
  assert.equal(h.row.scheduledJobId, "job_1");
  assert.equal(h.jobs.get("job_1")!.data.scheduledFor, SLOT.toISOString());
});

for (const state of ["created", "retry", "active"]) {
  test(`sync overlapping the slot does not drop the run (${state})`, async (t) => {
    const h = makeHarness(t);
    await h.sync(BEFORE);
    h.jobs.get("job_1")!.state = state;
    await h.sync(SLOT);
    await h.sync(new Date(SLOT.getTime() + 30_000));
    assert.equal(h.calls.send, 1);
    assert.deepEqual(h.calls.cancel, []);

    const summary = await h.run("job_1");
    assert.equal(summary.status, "succeeded");
    assert.equal(h.row.lastState, "succeeded");
    assert.equal(h.calls.send, 2, "the finished run reserves the next slot");
    assert.equal(h.row.scheduledJobId, "job_2");
  });
}

test("changing the schedule replaces the pending reservation", async (t) => {
  const h = makeHarness(t);
  await h.sync(BEFORE);
  h.define("*/10 * * * *");
  await h.sync(BEFORE);
  assert.deepEqual(h.calls.cancel, ["job_1"]);
  assert.equal(h.row.scheduledJobId, "job_2");
  assert.equal(h.jobs.get("job_2")!.data.scheduledFor, "2026-09-09T06:10:00.000Z");
});

test("changing the schedule never cancels a running job", async (t) => {
  const h = makeHarness(t);
  await h.sync(BEFORE);
  h.jobs.get("job_1")!.state = "active";
  h.define("*/10 * * * *");
  await h.sync(SLOT);
  assert.deepEqual(h.calls.cancel, []);
  assert.equal(h.calls.send, 1);
});

test("disabling cancels the reservation and re-enabling creates a new one", async (t) => {
  const h = makeHarness(t);
  await h.sync(BEFORE);
  h.define("*/15 * * * *", false);
  await h.sync(BEFORE);
  assert.deepEqual(h.calls.cancel, ["job_1"]);
  assert.equal(h.row.scheduledJobId, null);
  h.define("*/15 * * * *");
  await h.sync(BEFORE);
  assert.equal(h.row.scheduledJobId, "job_2");
});

test("a finished, cancelled or missing reservation is recreated", async (t) => {
  for (const state of ["completed", "failed", "cancelled", null]) {
    const h = makeHarness(t);
    await h.sync(BEFORE);
    if (state) h.jobs.get("job_1")!.state = state;
    else h.jobs.delete("job_1");
    await h.sync(BEFORE);
    assert.equal(h.row.scheduledJobId, "job_2", String(state));
  }
});

test("a failed reservation lookup leaves the reservation untouched", async (t) => {
  const h = makeHarness(t);
  await h.sync(BEFORE);
  h.failLookup(new Error("db down"));
  assert.deepEqual(await h.sync(BEFORE), { loaded: 1, scheduled: 0 });
  assert.equal(h.calls.send, 1);
  assert.deepEqual(h.calls.cancel, []);
  assert.equal(h.row.scheduledJobId, "job_1");
});

test("a failed cancel during schedule change keeps the existing reservation without duplicating", async (t) => {
  const h = makeHarness(t);
  await h.sync(BEFORE);
  h.define("*/10 * * * *");
  h.failCancel(new Error("cancel failed"));
  assert.deepEqual(await h.sync(BEFORE), { loaded: 1, scheduled: 0 });
  assert.deepEqual(h.calls.cancel, ["job_1"]);
  assert.equal(h.calls.send, 1);
  assert.equal(h.row.scheduledJobId, "job_1");
  // Next sync succeeds once cancel recovers.
  h.failCancel(null);
  assert.deepEqual(await h.sync(BEFORE), { loaded: 1, scheduled: 1 });
  assert.equal(h.calls.send, 2);
  assert.equal(h.row.scheduledJobId, "job_2");
});

test("a failed cancel during disable keeps scheduledJobId until cancel succeeds", async (t) => {
  const h = makeHarness(t);
  await h.sync(BEFORE);
  h.define("*/15 * * * *", false);
  h.failCancel(new Error("cancel failed"));
  await h.sync(BEFORE);
  assert.deepEqual(h.calls.cancel, ["job_1"]);
  assert.equal(h.row.scheduledJobId, "job_1");
  // Next sync reconciles and clears scheduledJobId once cancel succeeds.
  h.failCancel(null);
  await h.sync(BEFORE);
  assert.equal(h.row.scheduledJobId, null);
});
