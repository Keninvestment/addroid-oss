import type { PrismaClient } from "@addroid/db";
import { Prisma } from "@addroid/db";
import type { GithubAdapter } from "@addroid/github-adapter";
import { createHash } from "node:crypto";
import cronParser from "cron-parser";
import type PgBoss from "pg-boss";
import {
  AUTOMATION_RULE_JOB_NAME,
  evaluateAutomationRule,
  evaluateAutomationCalibrationDrift,
  buildAutomationRuleCalibration,
  extractSpendThresholdFromConditions,
  resolveCronScheduleTimeZone,
  resolveDailyReportTimeZone,
  toDateStringInTimeZone,
  validateCronExpression,
  type AutomationDriftEvaluation,
  type AutomationMetricSubject,
  type AutomationPlannedAction,
  type AutomationRuleDsl,
  type AutomationRuleCalibration,
  type AutomationBaselineStats,
  type DailyReportInsightsProvider,
  type DailyReportInsightsRow,
} from "@addroid/queue";
import {
  loadAutomationRules,
  type AutomationRuleYaml,
} from "@addroid/ops-schemas";
import type { AutomationMutationExecutor } from "./automation-action-executor.js";
import {
  buildCurrentAutomationBaseline,
  readRuleCalibration,
} from "./automation-baseline-runtime.js";
import { resolveOpsRepoLocalDirForWorkspace } from "./ops-repo-local.js";
import {
  createAutomationProposal,
  type AutomationProposalReceipt,
  type AutomationProposalTarget,
} from "./automation-proposal-executor.js";

export interface RunAutomationRulesOnceOptions {
  prisma: PrismaClient;
  workspaceId: string;
  insightsProvider: DailyReportInsightsProvider;
  mutationExecutor: AutomationMutationExecutor | null;
  githubAdapter?: GithubAdapter | null;
  env?: NodeJS.ProcessEnv;
  fallbackTimeZone?: string | null;
  ruleKey?: string;
  now?: Date;
  scheduledFor?: string;
}

export interface ScheduledAutomationRulePayload {
  ruleId: string;
  ruleKey?: string;
  requestedBy?: string;
  requestedAt?: string;
  scheduledFor: string;
}

export interface AutomationRulesRunSummary {
  status: "succeeded" | "policy_missing" | "failed";
  rulesLoaded: number;
  rulesEvaluated: number;
  actionsPlanned: number;
  actionsExecuted: number;
  actionsBlocked: number;
  errors: string[];
}

export async function runAutomationRulesOnce(
  opts: RunAutomationRulesOnceOptions
): Promise<AutomationRulesRunSummary> {
  const env = opts.env ?? process.env;
  const resolved = await resolveOpsRepoLocalDirForWorkspace({
    prisma: opts.prisma as never,
    workspaceId: opts.workspaceId,
    env,
  }).catch(() => ({ rootDir: null }));
  if (!resolved.rootDir) {
    return emptySummary("policy_missing", ["ops repo local checkout is not configured"]);
  }
  const yaml = loadAutomationRules(resolved.rootDir);
  if (!yaml) {
    return emptySummary("policy_missing", ["workflows/automation-rules.yaml is missing or invalid"]);
  }

  const accounts = await opts.prisma.adAccount.findMany({
    where: { workspaceId: opts.workspaceId, active: true },
    select: {
      id: true,
      key: true,
      displayName: true,
      currency: true,
      timezoneName: true,
    },
    orderBy: { key: "asc" },
  });

  let rulesEvaluated = 0;
  let actionsPlanned = 0;
  let actionsExecuted = 0;
  let actionsBlocked = 0;
  const errors: string[] = [];

  for (const rule of yaml.rules) {
    if (opts.ruleKey && rule.id !== opts.ruleKey) continue;
    await upsertRuleRow(opts.prisma, opts.workspaceId, rule);
    if (!rule.enabled) continue;
    if (isProposalActionType(rule.action.type)) {
      if (normalizeRuleApprovalMode(rule) !== "proposal") {
        actionsBlocked += await recordUnsupportedRule(
          opts.prisma,
          opts.workspaceId,
          rule,
          `proposal action requires proposal mode; got ${normalizeRuleApprovalMode(rule)}`,
        );
        continue;
      }
      const proposalSummary = await runProposalRule({
        ...opts,
        accounts,
        rule,
        githubAdapter: opts.githubAdapter ?? null,
        now: opts.now ?? new Date(),
      });
      rulesEvaluated += proposalSummary.rulesEvaluated;
      actionsPlanned += proposalSummary.actionsPlanned;
      actionsBlocked += proposalSummary.actionsBlocked;
      errors.push(...proposalSummary.errors);
      continue;
    }
    const dsl = toExecutableDsl(rule);
    if (!dsl) {
      actionsBlocked += await recordUnsupportedRule(opts.prisma, opts.workspaceId, rule);
      continue;
    }
    for (const account of accounts) {
      if (dsl.scope.accounts?.length && !dsl.scope.accounts.includes(account.key)) continue;
      rulesEvaluated += 1;
      const policyMode = normalizeRuleApprovalMode(rule);
      const run = await opts.prisma.automationRun.create({
        data: {
          workspaceId: opts.workspaceId,
          ruleId: await automationRuleId(opts.prisma, opts.workspaceId, rule.id),
          status: "running",
        },
        select: { id: true },
      });
      try {
        const subjects = await loadSubjectsForRule({
          prisma: opts.prisma,
          account,
          rule: dsl,
          insightsProvider: opts.insightsProvider,
          fallbackTimeZone: opts.fallbackTimeZone,
        });
        const evaluation = evaluateAutomationRule(dsl, subjects);
        const calibration = readRuleCalibration(rule as unknown as Record<string, unknown>);
        const calibrationCheck = await evaluateCalibrationForRuntime({
          prisma: opts.prisma,
          account,
          rule,
          calibration,
          fallbackTimeZone: opts.fallbackTimeZone,
        });
        actionsPlanned += evaluation.plannedActions.length;
        const actionResults = [];
        let actionOrdinal = 0;
        let cumulativeDailyBudgetAffected = 0;
        for (const action of evaluation.plannedActions) {
          actionOrdinal += 1;
          const estimatedDailyBudgetAffected = estimateDailyBudgetAffected(action);
          const cooldownActive = await hasRecentAutomationAction({
            prisma: opts.prisma,
            ruleKey: rule.id,
            action,
            cooldownHours: rule.safety?.cooldownHours ?? calibration?.recommended.cooldownHours ?? null,
          });
          const gate = evaluateRuntimeGate(
            rule,
            action,
            Boolean(opts.mutationExecutor),
            actionOrdinal,
            {
              calibration,
              drift: calibrationCheck?.drift ?? null,
              suggestedCalibration: calibrationCheck?.suggestedCalibration ?? null,
              cooldownActive,
              cumulativeDailyBudgetAffected:
                cumulativeDailyBudgetAffected + estimatedDailyBudgetAffected,
            }
          );
          const row = await opts.prisma.automationAction.create({
            data: {
              runId: run.id,
              accountId: action.accountId,
              hierarchyId: action.hierarchyId,
              level: action.level,
              targetKey: action.targetKey,
              actionType: action.actionType,
              payload: {
                ...action.payload,
                observedMetrics: action.observedMetrics,
                reasons: action.reasons,
                gate,
                policyMode,
                estimatedDailyBudgetAffected,
              } as Prisma.InputJsonValue,
              status: gate.allowed ? "approved" : "blocked",
            },
            select: { id: true },
          });
          if (!gate.allowed) {
            actionsBlocked += 1;
            await opts.prisma.auditLog.create({
              data: {
                workspaceId: opts.workspaceId,
                actor: "cron:automation_rules",
                action: "automation.action.blocked",
                target: `automation_action:${row.id}`,
                ref: rule.id,
                metadata: {
                  accountKey: account.key,
                  target: `${action.level}:${action.targetKey}`,
                  reason: gate.reason,
                  policyMode,
                  details: gate.details ?? null,
                } as Prisma.InputJsonValue,
              },
            }).catch(() => undefined);
            actionResults.push({
              actionId: row.id,
              status: "blocked",
              reason: gate.reason,
              details: gate.details ?? null,
            });
	            continue;
	          }
          cumulativeDailyBudgetAffected += estimatedDailyBudgetAffected;
          const result = await opts.mutationExecutor!.execute(action);
          const executed = result.status === "success";
          if (executed) actionsExecuted += 1;
          else actionsBlocked += 1;
          await opts.prisma.automationAction.update({
            where: { id: row.id },
            data: {
              status: executed ? "executed" : "failed",
              executedAt: new Date(),
              payload: {
                ...action.payload,
                observedMetrics: action.observedMetrics,
                reasons: action.reasons,
                gate,
                policyMode,
                estimatedDailyBudgetAffected,
                execution: { status: result.status, message: result.message },
              } as Prisma.InputJsonValue,
            },
          });
          await opts.prisma.auditLog.create({
            data: {
              workspaceId: opts.workspaceId,
              actor: "cron:automation_rules",
              action: executed ? "automation.action.executed" : "automation.action.failed",
              target: `automation_action:${row.id}`,
              ref: rule.id,
              metadata: {
                accountKey: account.key,
                target: `${action.level}:${action.targetKey}`,
                actionType: action.actionType,
                status: result.status,
                message: result.message,
                policyMode,
              } as Prisma.InputJsonValue,
            },
          }).catch(() => undefined);
          actionResults.push({
            actionId: row.id,
            status: executed ? "executed" : "failed",
            message: result.message,
          });
        }
        await opts.prisma.automationRun.update({
          where: { id: run.id },
          data: {
            status: "succeeded",
            finishedAt: new Date(),
            evaluation: {
              ruleId: rule.id,
              accountKey: account.key,
              matched: evaluation.matched,
              plannedActions: evaluation.plannedActions.length,
              skipped: evaluation.skipped,
              actionResults,
            } as unknown as Prisma.InputJsonValue,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "automation rule failed";
        errors.push(`${rule.id}/${account.key}: ${message}`);
        await opts.prisma.automationRun.update({
          where: { id: run.id },
          data: { status: "failed", finishedAt: new Date(), errorMessage: message },
        }).catch(() => undefined);
      }
    }
  }

  return {
    status: errors.length ? "failed" : "succeeded",
    rulesLoaded: yaml.rules.length,
    rulesEvaluated,
    actionsPlanned,
    actionsExecuted,
    actionsBlocked,
    errors,
  };
}

export async function syncAndScheduleAutomationRules(opts: {
  prisma: PrismaClient;
  boss: PgBoss;
  workspaceId: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<{ loaded: number; scheduled: number }> {
  const env = opts.env ?? process.env;
  const resolved = await resolveOpsRepoLocalDirForWorkspace({
    prisma: opts.prisma as never,
    workspaceId: opts.workspaceId,
    env,
  }).catch(() => ({ rootDir: null }));
  if (!resolved.rootDir) return { loaded: 0, scheduled: 0 };
  const yaml = loadAutomationRules(resolved.rootDir);
  if (!yaml) return { loaded: 0, scheduled: 0 };

  for (const rule of yaml.rules) {
    await upsertRuleRow(opts.prisma, opts.workspaceId, rule);
  }

  const rows = await opts.prisma.automationRule.findMany({
    where: { workspaceId: opts.workspaceId },
    select: {
      id: true,
      key: true,
      enabled: true,
      schedule: true,
      scheduledJobId: true,
    },
  });
  const validRuleIds = new Set(yaml.rules.map((rule) => rule.id));
  let scheduled = 0;
  for (const row of rows) {
    if (!validRuleIds.has(row.key) || !row.enabled || !row.schedule.trim()) {
      if (row.scheduledJobId) {
        const cancelled = await opts.boss
          .cancel(AUTOMATION_RULE_JOB_NAME, row.scheduledJobId)
          .then(() => true)
          .catch(() => false);
        if (cancelled) {
          await opts.prisma.automationRule.update({
            where: { id: row.id },
            data: { scheduledJobId: null, nextRunAt: null },
          });
        }
      }
      continue;
    }
    const result = await scheduleAutomationRuleNextRun({
      prisma: opts.prisma,
      boss: opts.boss,
      workspaceId: opts.workspaceId,
      ruleId: row.id,
      ...(opts.now ? { now: opts.now } : {}),
    }).catch(() => null);
    if (result) scheduled += 1;
  }
  return { loaded: yaml.rules.length, scheduled };
}

/**
 * Ensures the rule has a reservation for its next slot. This runs on every
 * github_poll, so a reservation that still matches the rule is left untouched:
 * replacing one that is due or already running would drop that slot.
 */
export async function scheduleAutomationRuleNextRun(opts: {
  prisma: PrismaClient;
  boss: PgBoss;
  workspaceId: string;
  ruleId: string;
  now?: Date;
}): Promise<{ jobId: string | null; nextRunAt: Date } | null> {
  const rule = await opts.prisma.automationRule.findFirst({
    where: { id: opts.ruleId, workspaceId: opts.workspaceId },
    select: {
      id: true,
      key: true,
      enabled: true,
      schedule: true,
      scheduledJobId: true,
    },
  });
  if (!rule || !rule.enabled || !rule.schedule.trim()) return null;
  const now = opts.now ?? new Date();
  const nextRunAt = computeNextRunAt(rule.schedule, now);
  if (rule.scheduledJobId) {
    // A lookup failure propagates, so an unknown reservation is never cancelled.
    const job = await opts.boss.getJobById<ScheduledAutomationRulePayload>(
      AUTOMATION_RULE_JOB_NAME,
      rule.scheduledJobId
    );
    const reservedFor = job ? reusableReservationSlot(job, rule.schedule, now) : null;
    if (reservedFor) return { jobId: rule.scheduledJobId, nextRunAt: reservedFor };
    // Only cancel a live reservation, and let cancel errors propagate so we
    // never leave an old reservation active alongside a newly created one.
    if (
      job &&
      job.state !== "completed" &&
      job.state !== "failed" &&
      job.state !== "cancelled" &&
      job.state !== "expired"
    ) {
      await opts.boss.cancel(AUTOMATION_RULE_JOB_NAME, rule.scheduledJobId);
    }
  }
  const jobId = await opts.boss.send(
    AUTOMATION_RULE_JOB_NAME,
    {
      ruleId: rule.id,
      ruleKey: rule.key,
      requestedBy: "system:automation-rule-scheduler",
      requestedAt: new Date().toISOString(),
      scheduledFor: nextRunAt.toISOString(),
    } satisfies ScheduledAutomationRulePayload,
    { startAfter: nextRunAt, singletonKey: rule.id }
  );
  await opts.prisma.automationRule.update({
    where: { id: rule.id },
    data: { nextRunAt, scheduledJobId: jobId },
  });
  return { jobId, nextRunAt };
}

export async function runScheduledAutomationRuleJob(opts: RunAutomationRulesOnceOptions & {
  boss: PgBoss;
  ruleId: string;
  jobId?: string;
}): Promise<AutomationRulesRunSummary> {
  const rule = await opts.prisma.automationRule.findFirst({
    where: { id: opts.ruleId, workspaceId: opts.workspaceId },
    select: {
      id: true,
      key: true,
      enabled: true,
      scheduledJobId: true,
    },
  });
  if (!rule) throw new Error(`automation rule not found: ${opts.ruleId}`);
  if (!rule.enabled) throw new Error(`automation rule is disabled: ${rule.key}`);
  if (opts.jobId && rule.scheduledJobId && rule.scheduledJobId !== opts.jobId) {
    throw new Error(`automation rule job is stale: ${rule.key}`);
  }
  try {
    const summary = await runAutomationRulesOnce({ ...opts, ruleKey: rule.key });
    await opts.prisma.automationRule.update({
      where: { id: rule.id },
      data: {
        lastRunAt: new Date(),
        lastState: summary.status,
        scheduledJobId: null,
      },
    });
    await scheduleAutomationRuleNextRun({
      prisma: opts.prisma,
      boss: opts.boss,
      workspaceId: opts.workspaceId,
      ruleId: rule.id,
    }).catch(() => undefined);
    return summary;
  } catch (err) {
    await opts.prisma.automationRule.update({
      where: { id: rule.id },
      data: {
        lastRunAt: new Date(),
        lastState: "failed",
        scheduledJobId: null,
      },
    }).catch(() => undefined);
    await scheduleAutomationRuleNextRun({
      prisma: opts.prisma,
      boss: opts.boss,
      workspaceId: opts.workspaceId,
      ruleId: rule.id,
    }).catch(() => undefined);
    throw err;
  }
}

function reusableReservationSlot(
  job: PgBoss.JobWithMetadata<ScheduledAutomationRulePayload>,
  schedule: string,
  now: Date
): Date | null {
  const slot = new Date(job.data?.scheduledFor);
  if (Number.isNaN(slot.getTime())) return null;
  // The running job reserves the next slot itself, using the latest schedule.
  if (job.state === "active") return slot;
  if (job.state !== "created" && job.state !== "retry") return null;
  // Future slot: must be the next one. Due slot: must still be on the schedule.
  const from = Math.min(now.getTime(), slot.getTime() - 1);
  return computeNextRunAt(schedule, new Date(from)).getTime() === slot.getTime()
    ? slot
    : null;
}

function computeNextRunAt(cron: string, currentDate = new Date()): Date {
  const validation = validateCronExpression(cron);
  if (!validation.ok) throw new Error(`cron 式が不正です: ${validation.reason}`);
  return cronParser
    .parseExpression(cron, {
      currentDate,
      tz: resolveCronScheduleTimeZone(),
    })
    .next()
    .toDate();
}

function emptySummary(
  status: "policy_missing" | "failed",
  errors: string[]
): AutomationRulesRunSummary {
  return {
    status,
    rulesLoaded: 0,
    rulesEvaluated: 0,
    actionsPlanned: 0,
    actionsExecuted: 0,
    actionsBlocked: 0,
    errors,
  };
}

async function upsertRuleRow(
  prisma: PrismaClient,
  workspaceId: string,
  rule: AutomationRuleYaml
): Promise<void> {
  await prisma.automationRule.upsert({
    where: { workspaceId_key: { workspaceId, key: rule.id } },
    update: {
      displayName: rule.id,
      enabled: rule.enabled,
      schedule: rule.schedule ?? "",
      sourceText: typeof rule.sourceText === "string" ? rule.sourceText : null,
      dsl: rule as unknown as Prisma.InputJsonValue,
      safetyMode: normalizeRuleApprovalMode(rule),
    },
    create: {
      workspaceId,
      key: rule.id,
      displayName: rule.id,
      enabled: rule.enabled,
      schedule: rule.schedule ?? "",
      sourceText: typeof rule.sourceText === "string" ? rule.sourceText : null,
      dsl: rule as unknown as Prisma.InputJsonValue,
      safetyMode: normalizeRuleApprovalMode(rule),
      createdBy: "ops-repo",
    },
  });
}

async function automationRuleId(
  prisma: PrismaClient,
  workspaceId: string,
  key: string
): Promise<string> {
  const row = await prisma.automationRule.findUnique({
    where: { workspaceId_key: { workspaceId, key } },
    select: { id: true },
  });
  if (!row) throw new Error(`automation rule ${key} was not synced`);
  return row.id;
}

function toExecutableDsl(rule: AutomationRuleYaml): AutomationRuleDsl | null {
  if (rule.action.type !== "set_status" && rule.action.type !== "adjust_budget") return null;
  return {
    id: rule.id,
    ...(rule.schedule ? { schedule: rule.schedule } : {}),
    scope: {
      level: rule.scope.level,
      ...(rule.scope.accounts ? { accounts: rule.scope.accounts } : {}),
      ...(rule.scope.includePaused !== undefined ? { includePaused: rule.scope.includePaused } : {}),
    },
    window: {
      preset: rule.window.preset ?? "today",
      ...(rule.window.since ? { since: rule.window.since } : {}),
      ...(rule.window.until ? { until: rule.window.until } : {}),
      timezone: rule.window.timezone ?? "account",
    },
    metrics: rule.metrics,
    ...(rule.computed ? { computed: rule.computed } : {}),
    when: rule.when,
    action:
      rule.action.type === "set_status"
        ? {
            type: "set_status",
            status: rule.action.status ?? "PAUSED",
            ...(rule.action.targetLevel ? { targetLevel: rule.action.targetLevel } : {}),
          }
        : {
            type: "adjust_budget",
            operation: rule.action.operation ?? "set_amount",
            ...(rule.action.percent !== undefined ? { percent: rule.action.percent } : {}),
            ...(rule.action.amount !== undefined ? { amount: rule.action.amount } : {}),
            ...(rule.action.targetBudgetLevel
              ? { targetBudgetLevel: rule.action.targetBudgetLevel }
              : {}),
          },
    safety: { ...rule.safety, mode: normalizeRuleApprovalMode(rule) },
  };
}

function toProposalEvaluationDsl(rule: AutomationRuleYaml): AutomationRuleDsl {
  return {
    id: rule.id,
    ...(rule.schedule ? { schedule: rule.schedule } : {}),
    scope: {
      level: rule.scope.level,
      ...(rule.scope.accounts ? { accounts: rule.scope.accounts } : {}),
      ...(rule.scope.includePaused !== undefined ? { includePaused: rule.scope.includePaused } : {}),
    },
    window: {
      preset: rule.window.preset ?? "today",
      ...(rule.window.since ? { since: rule.window.since } : {}),
      ...(rule.window.until ? { until: rule.window.until } : {}),
      timezone: rule.window.timezone ?? "account",
    },
    metrics: rule.metrics,
    ...(rule.computed ? { computed: rule.computed } : {}),
    when: rule.when,
    // The rule engine needs an action to expose matching subjects. This
    // placeholder is never passed to the Meta mutation executor.
    action: { type: "set_status", status: "PAUSED" },
    safety: { ...rule.safety, mode: "proposal" },
  };
}

function isProposalActionType(actionType: string): boolean {
  return actionType === "proposal_pr" || actionType === "improvement_pr";
}

function proposalOperationIdentity(
  rule: AutomationRuleYaml,
  accountKey: string,
  scheduledForValue?: string,
): { key: string; scheduledFor: Date } {
  if (!scheduledForValue) {
    throw new Error("automation proposal scheduledFor is required for retry identity");
  }
  const scheduledFor = new Date(scheduledForValue);
  if (Number.isNaN(scheduledFor.getTime())) {
    throw new Error("automation proposal scheduledFor is invalid");
  }
  return {
    key: createHash("sha256")
      .update(`${rule.id}\0${accountKey}\0${scheduledFor.toISOString()}`)
      .digest("hex")
      .slice(0, 20),
    scheduledFor,
  };
}

function proposalTargetAuditKey(input: {
  accountId: string;
  level: string;
  targetKey: string;
}): string {
  const digest = createHash("sha256")
    .update(`${input.accountId}\0${input.level}\0${input.targetKey}`)
    .digest("hex")
    .slice(0, 24);
  return `automation_target:${digest}`;
}

async function runProposalRule(input: RunAutomationRulesOnceOptions & {
  accounts: Array<{
    id: string;
    key: string;
    displayName: string;
    currency: string | null;
    timezoneName: string | null;
  }>;
  rule: AutomationRuleYaml;
  githubAdapter: GithubAdapter | null;
  now: Date;
}): Promise<{
  rulesEvaluated: number;
  actionsPlanned: number;
  actionsBlocked: number;
  errors: string[];
}> {
  let rulesEvaluated = 0;
  let actionsPlanned = 0;
  let actionsBlocked = 0;
  const errors: string[] = [];
  const dsl = toProposalEvaluationDsl(input.rule);
  const ruleId = await automationRuleId(
    input.prisma,
    input.workspaceId,
    input.rule.id,
  );

  for (const account of input.accounts) {
    if (dsl.scope.accounts?.length && !dsl.scope.accounts.includes(account.key)) continue;
    rulesEvaluated += 1;
    const run = await input.prisma.automationRun.create({
      data: {
        workspaceId: input.workspaceId,
        ruleId,
        status: "running",
      },
      select: { id: true },
    });
    try {
      const subjects = await loadSubjectsForRule({
        prisma: input.prisma,
        account,
        rule: dsl,
        insightsProvider: input.insightsProvider,
        fallbackTimeZone: input.fallbackTimeZone,
        now: input.now,
      });
      const evaluation = evaluateAutomationRule(dsl, subjects);
      actionsPlanned += evaluation.plannedActions.length;
      if (!input.githubAdapter) {
        throw new Error("automation proposal GitHub adapter is not configured");
      }
      const operation = proposalOperationIdentity(
        input.rule,
        account.key,
        input.scheduledFor,
      );
      const maxTargets = input.rule.limits?.maxActionsPerRun ??
        input.rule.limits?.maxCampaignsPerRun ?? evaluation.plannedActions.length;
      const reevaluatedTargets = evaluation.plannedActions
        .slice(0, maxTargets)
        .map(toAutomationProposalTarget);
      const recovered = await createAutomationProposal({
        prisma: input.prisma,
        githubAdapter: input.githubAdapter,
        workspaceId: input.workspaceId,
        runId: run.id,
        operationKey: operation.key,
        rule: input.rule,
        accountKey: account.key,
        targets: reevaluatedTargets,
        now: operation.scheduledFor,
        createIfMissing: false,
      });
      if (recovered) {
        await persistProposalSuccess({
          ...input,
          runId: run.id,
          account,
          matched: evaluation.matched,
          selected: reevaluatedTargets,
          operationKey: operation.key,
          receipt: recovered,
        });
        continue;
      }
      const cooldownHours = input.rule.safety?.cooldownHours ?? null;
      const eligible: AutomationProposalTarget[] = [];
      for (const action of evaluation.plannedActions) {
        const cooldownActive = await hasRecentProposalAction({
          prisma: input.prisma,
          ruleKey: input.rule.id,
          accountId: action.accountId,
          level: action.level,
          targetKey: action.targetKey,
          cooldownHours,
          now: input.now,
        });
        if (cooldownActive) {
          actionsBlocked += 1;
          continue;
        }
        eligible.push(toAutomationProposalTarget(action));
      }
      const selected = eligible.slice(0, maxTargets);
      actionsBlocked += Math.max(0, eligible.length - selected.length);

      if (selected.length === 0) {
        const reason = evaluation.matched === 0
          ? "rule conditions matched no targets"
          : "all matching targets are within cooldown";
        await input.prisma.automationRun.update({
          where: { id: run.id },
          data: {
            status: "succeeded",
            finishedAt: input.now,
            evaluation: {
              outcome: "no_target",
              ruleId: input.rule.id,
              actionType: input.rule.action.type,
              accountKey: account.key,
              matched: evaluation.matched,
              eligibleTargets: 0,
              reason,
            } as Prisma.InputJsonValue,
          },
        });
        await input.prisma.auditLog.create({
          data: {
            workspaceId: input.workspaceId,
            actor: "cron:automation_rules",
            action: "automation.proposal.no_target",
            target: `automation_run:${run.id}`,
            ref: input.rule.id,
            metadata: {
              outcome: "no_target",
              accountKey: account.key,
              matched: evaluation.matched,
              reason,
            } as Prisma.InputJsonValue,
          },
        }).catch(() => undefined);
        continue;
      }

      const receipt = await createAutomationProposal({
        prisma: input.prisma,
        githubAdapter: input.githubAdapter,
        workspaceId: input.workspaceId,
        runId: run.id,
        operationKey: operation.key,
        rule: input.rule,
        accountKey: account.key,
        targets: selected,
        now: operation.scheduledFor,
      });
      if (!receipt) throw new Error("automation proposal creation returned no receipt");
      await persistProposalSuccess({
        ...input,
        runId: run.id,
        account,
        matched: evaluation.matched,
        selected,
        operationKey: operation.key,
        receipt,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "automation proposal failed";
      errors.push(`${input.rule.id}/${account.key}: ${message}`);
      await input.prisma.automationRun.update({
        where: { id: run.id },
        data: {
          status: "failed",
          finishedAt: input.now,
          errorMessage: message,
          evaluation: {
            outcome: "proposal_failed",
            ruleId: input.rule.id,
            actionType: input.rule.action.type,
            accountKey: account.key,
            reason: message,
          } as Prisma.InputJsonValue,
        },
      }).catch(() => undefined);
      await input.prisma.auditLog.create({
        data: {
          workspaceId: input.workspaceId,
          actor: "cron:automation_rules",
          action: "automation.proposal.failed",
          target: `automation_run:${run.id}`,
          ref: input.rule.id,
          metadata: {
            outcome: "proposal_failed",
            accountKey: account.key,
            reason: message,
          } as Prisma.InputJsonValue,
        },
      }).catch(() => undefined);
    }
  }
  return { rulesEvaluated, actionsPlanned, actionsBlocked, errors };
}

function toAutomationProposalTarget(action: AutomationPlannedAction): AutomationProposalTarget {
  return {
    accountId: action.accountId,
    level: action.level,
    targetKey: action.targetKey,
    hierarchyId: action.hierarchyId,
    observedMetrics: action.observedMetrics,
    reasons: action.reasons,
  };
}

async function persistProposalSuccess(input: {
  prisma: PrismaClient;
  workspaceId: string;
  rule: AutomationRuleYaml;
  now: Date;
  runId: string;
  account: { key: string };
  matched: number;
  selected: AutomationProposalTarget[];
  operationKey: string;
  receipt: AutomationProposalReceipt;
}): Promise<void> {
  await input.prisma.automationRun.update({
    where: { id: input.runId },
    data: {
      status: "succeeded",
      finishedAt: input.now,
      evaluation: {
        outcome: "proposal_created",
        ruleId: input.rule.id,
        actionType: input.rule.action.type,
        accountKey: input.account.key,
        matched: input.matched,
        selectedTargets: input.selected.length,
        proposal: input.receipt,
      } as unknown as Prisma.InputJsonValue,
    },
  });
  await input.prisma.auditLog.create({
    data: {
      workspaceId: input.workspaceId,
      actor: "cron:automation_rules",
      action: "automation.proposal.opened",
      target: `github_pull_request:${input.receipt.pullRequestId}`,
      ref: input.rule.id,
      metadata: {
        outcome: "proposal_created",
        runId: input.runId,
        accountKey: input.account.key,
        proposal: input.receipt,
      } as unknown as Prisma.InputJsonValue,
    },
  }).catch(() => undefined);
  for (const target of input.selected) {
    await input.prisma.auditLog.create({
      data: {
        workspaceId: input.workspaceId,
        actor: "cron:automation_rules",
        action: "automation.proposal.target",
        target: proposalTargetAuditKey(target),
        ref: input.rule.id,
        metadata: {
          outcome: "proposal_created",
          operationKey: input.operationKey,
          accountKey: input.account.key,
          actionType: input.rule.action.type,
          prUrl: input.receipt.prUrl,
        } as Prisma.InputJsonValue,
      },
    }).catch(() => undefined);
  }
}

async function loadSubjectsForRule(input: {
  prisma: PrismaClient;
  account: { id: string; key: string; timezoneName: string | null };
  rule: AutomationRuleDsl;
  insightsProvider: DailyReportInsightsProvider;
  fallbackTimeZone?: string | null;
  now?: Date;
}): Promise<AutomationMetricSubject[]> {
  const timeZone = resolveDailyReportTimeZone(
    input.account.timezoneName,
    input.fallbackTimeZone,
  );
  const metricDates = metricDatesForWindow(input.rule, input.now ?? new Date(), timeZone);
  if (metricDates.length > 1) {
    const nonAdditiveFields = referencedNonAdditiveMetrics(input.rule);
    if (nonAdditiveFields.length > 0) {
      throw new Error(
        `multi-day automation window does not support non-additive metric: ${[...new Set(nonAdditiveFields)].join(", ")}`,
      );
    }
  }
  const fetched = await Promise.all(metricDates.map((metricDate) =>
    input.insightsProvider.fetchInsights({
      accountKey: input.account.key,
      metricDate,
      includePriorPeriod: false,
      breakdownsPolicy: {
        fetchAccount: input.rule.scope.level === "account",
        fetchCampaign: input.rule.scope.level === "campaign",
        fetchAdset: input.rule.scope.level === "adset",
        fetchAd: input.rule.scope.level === "ad",
        synthesizeAccountFromCampaigns: input.rule.scope.level === "account",
      },
    })
  ));
  const rows = aggregateInsightsRows(
    fetched.flatMap((insights) => insights.current)
      .filter((row) => row.nodeType === input.rule.scope.level),
    metricDates.length > 1,
  );
  const hierarchy = await loadHierarchyIndex(input.prisma, input.account.id, rows);
  return rows.map((row) => toSubject(input.account.id, input.account.key, row, hierarchy));
}

function metricDatesForWindow(
  rule: AutomationRuleDsl,
  now: Date,
  timeZone: string,
): string[] {
  if (rule.window.since || rule.window.until) {
    throw new Error("automation proposal explicit since/until windows are unsupported");
  }
  const preset = rule.window.preset ?? "today";
  const days = preset === "last_7d" ? 7
    : preset === "last_14d" ? 14
      : preset === "last_30d" ? 30
        : 1;
  const startOffset = preset === "yesterday" ? 1 : 0;
  return Array.from({ length: days }, (_, index) =>
    toDateStringInTimeZone(
      new Date(now.getTime() - (startOffset + index) * 86_400_000),
      timeZone,
    )
  );
}

function referencedNonAdditiveMetrics(rule: AutomationRuleDsl): string[] {
  const found = new Set<string>();
  for (const [alias, metric] of Object.entries(rule.metrics ?? {})) {
    if (alias === "frequency" || alias === "reach") found.add(alias);
    if (metric.field === "frequency" || metric.field === "reach") found.add(metric.field);
  }
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (key === "metric" && (nested === "frequency" || nested === "reach")) {
        found.add(nested);
      }
      visit(nested);
    }
  };
  visit(rule.when);
  for (const expression of Object.values(rule.computed ?? {})) {
    for (const metric of ["frequency", "reach"] as const) {
      if (new RegExp(`\\b${metric}\\b`).test(expression)) found.add(metric);
    }
  }
  return [...found];
}

function aggregateInsightsRows(
  rows: DailyReportInsightsRow[],
  clearNonAdditive: boolean,
): DailyReportInsightsRow[] {
  const grouped = new Map<string, DailyReportInsightsRow>();
  for (const row of rows) {
    const key = `${row.nodeType}:${row.nodeKey}`;
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, {
        ...row,
        ...(clearNonAdditive ? { frequency: null, reach: null } : {}),
      });
      continue;
    }
    const totalImpressions = current.impressions + row.impressions;
    grouped.set(key, {
      ...current,
      spendMicros: current.spendMicros + row.spendMicros,
      impressions: totalImpressions,
      clicks: current.clicks + row.clicks,
      conversions: current.conversions + row.conversions,
      frequency: null,
      reach: null,
      linkClicks: sumNullable(current.linkClicks, row.linkClicks),
      videoThruPlays: sumNullable(current.videoThruPlays, row.videoThruPlays),
      video3SecViews: sumNullable(current.video3SecViews, row.video3SecViews),
      qualityRanking: row.qualityRanking ?? current.qualityRanking,
      engagementRateRanking:
        row.engagementRateRanking ?? current.engagementRateRanking,
      conversionRateRanking:
        row.conversionRateRanking ?? current.conversionRateRanking,
    });
  }
  return [...grouped.values()];
}

function sumNullable(left: number | null | undefined, right: number | null | undefined): number | null {
  if (left == null && right == null) return null;
  return (left ?? 0) + (right ?? 0);
}

async function loadHierarchyIndex(
  prisma: PrismaClient,
  accountId: string,
  rows: DailyReportInsightsRow[]
): Promise<Map<string, { id: string; externalId: string | null; status: string | null }>> {
  const keys = rows.map((row) => row.nodeKey);
  const nodes = await prisma.adsHierarchyNode.findMany({
    where: {
      accountId,
      nodeKey: { in: keys },
    },
    select: { id: true, nodeType: true, nodeKey: true, externalId: true, status: true },
  });
  return new Map(nodes.map((n) => [`${n.nodeType}:${n.nodeKey}`, n]));
}

function toSubject(
  accountId: string,
  accountKey: string,
  row: DailyReportInsightsRow,
  hierarchy: Map<string, { id: string; externalId: string | null; status: string | null }>
): AutomationMetricSubject {
  const node = hierarchy.get(`${row.nodeType}:${row.nodeKey}`);
  const spend = Number(row.spendMicros) / 1_000_000;
  const cv = row.conversions;
  return {
    accountId,
    accountKey,
    level: row.nodeType,
    targetKey: row.nodeKey,
    hierarchyId: node?.id ?? row.hierarchyId ?? null,
    displayName: row.displayName,
    status: node?.status ?? null,
    metrics: {
      spend,
      cv,
      conversions: cv,
      impressions: row.impressions,
      clicks: row.clicks,
      frequency: row.frequency ?? null,
      cpa: cv > 0 ? spend / cv : null,
    },
  };
}

function evaluateRuntimeGate(
  rule: AutomationRuleYaml,
  action: AutomationPlannedAction,
  executorConfigured: boolean,
  actionOrdinal: number,
  context: {
    calibration: AutomationRuleCalibration | null;
    drift: AutomationDriftEvaluation | null;
    suggestedCalibration: AutomationRuleCalibration | null;
    cooldownActive: boolean;
    cumulativeDailyBudgetAffected: number;
  }
): { allowed: boolean; reason: string; details?: Record<string, unknown> } {
  if (!executorConfigured) return { allowed: false, reason: "automation mutation executor is not configured" };
  if (normalizeRuleApprovalMode(rule) !== "auto_apply") {
    return { allowed: false, reason: "rule approval mode is not auto_apply" };
  }
  if (!context.calibration) {
    return { allowed: false, reason: "approved automation calibration is missing" };
  }
  if (!context.drift?.ok) {
    return {
      allowed: false,
      reason: context.drift?.reason ?? "automation calibration could not be evaluated",
      details: {
        ...(context.drift?.details ?? {}),
        suggestedCalibrationUpdate: context.suggestedCalibration,
      },
    };
  }
  if (context.cooldownActive) {
    return { allowed: false, reason: "cooldown is active for this target" };
  }
  if (action.actionType !== "set_status" && action.actionType !== "adjust_budget") {
    return {
      allowed: false,
      reason: `automation action is not auto-applicable: ${action.actionType}`,
    };
  }
  if (action.actionType === "set_status") {
    const status = action.payload.status;
    if (status !== "PAUSED" && status !== "ACTIVE") {
      return { allowed: false, reason: "set_status requires PAUSED or ACTIVE" };
    }
  }
  if (action.actionType === "adjust_budget") {
    const proposed = readNumber(action.payload.proposedDailyBudget);
    if (proposed === null || proposed <= 0) {
      return { allowed: false, reason: "adjust_budget requires a resolved proposedDailyBudget" };
    }
  }
  const max = rule.limits?.maxActionsPerRun ?? rule.limits?.maxCampaignsPerRun;
  if (max !== undefined && max < 1) return { allowed: false, reason: "rule maxActionsPerRun is invalid" };
  if (max !== undefined && actionOrdinal > max) {
    return { allowed: false, reason: `rule limit exceeded: action ${actionOrdinal} > max ${max}` };
  }
  const maxDailyBudgetAffected =
    rule.limits?.maxDailyBudgetAffected ??
    context.calibration.recommended.maxDailyBudgetAffected;
  if (
    maxDailyBudgetAffected !== undefined &&
    maxDailyBudgetAffected >= 0 &&
    context.cumulativeDailyBudgetAffected > maxDailyBudgetAffected
  ) {
    return {
      allowed: false,
      reason:
        `daily budget affected limit exceeded: ` +
        `${round2(context.cumulativeDailyBudgetAffected)} > ${round2(maxDailyBudgetAffected)}`,
      details: {
        cumulativeDailyBudgetAffected: round2(context.cumulativeDailyBudgetAffected),
        maxDailyBudgetAffected: round2(maxDailyBudgetAffected),
      },
    };
  }
  return { allowed: true, reason: "pre-approved automation policy matched" };
}

async function evaluateCalibrationForRuntime(input: {
  prisma: PrismaClient;
  account: {
    id: string;
    key: string;
    currency?: string | null;
    timezoneName: string | null;
  };
  rule: AutomationRuleYaml;
  calibration: AutomationRuleCalibration | null;
  fallbackTimeZone?: string | null;
}): Promise<{
  drift: AutomationDriftEvaluation;
  current: AutomationBaselineStats | null;
  suggestedCalibration: AutomationRuleCalibration | null;
} | null> {
  if (normalizeRuleApprovalMode(input.rule) !== "auto_apply") return null;
  if (!input.calibration) {
    return {
      drift: {
        ok: false,
        status: "missing",
        reason: "automation calibration is missing",
        details: {},
      },
      current: null,
      suggestedCalibration: null,
    };
  }
  try {
    const current = await buildCurrentAutomationBaseline({
      prisma: input.prisma,
      account: {
        id: input.account.id,
        key: input.account.key,
        currency: input.account.currency ?? null,
        timezoneName: input.account.timezoneName,
      },
      level: input.rule.scope.level,
      lookbackDays: input.calibration.lookbackDays,
      minSampleDays: input.calibration.minSampleDays,
      fallbackTimeZone: input.fallbackTimeZone,
    });
    const drift = evaluateAutomationCalibrationDrift({
      calibration: input.calibration,
      current,
      now: new Date(),
    });
    return {
      drift,
      current,
      suggestedCalibration: drift.ok
        ? null
        : buildAutomationRuleCalibration({
            baseline: current,
            minSampleDays: input.calibration.minSampleDays,
            requested: {
              requestedSpendMin:
                extractSpendThresholdFromConditions(input.rule.when) ??
                input.rule.safety?.minSpend ??
                null,
              requestedMaxActionsPerRun:
                input.rule.limits?.maxActionsPerRun ??
                input.rule.limits?.maxCampaignsPerRun ??
                null,
              requestedMaxDailyBudgetAffected:
                input.rule.limits?.maxDailyBudgetAffected ?? null,
              requestedCooldownHours: input.rule.safety?.cooldownHours ?? null,
            },
            drift: input.calibration.drift,
          }),
    };
  } catch (err) {
    return {
      drift: {
        ok: false,
        status: "missing",
        reason: `automation calibration evaluation failed: ${err instanceof Error ? err.message : "unknown error"}`,
        details: {},
      },
      current: null,
      suggestedCalibration: null,
    };
  }
}

async function hasRecentAutomationAction(input: {
  prisma: PrismaClient;
  ruleKey: string;
  action: AutomationPlannedAction;
  cooldownHours: number | null;
}): Promise<boolean> {
  if (!input.cooldownHours || input.cooldownHours <= 0) return false;
  const since = new Date(Date.now() - input.cooldownHours * 3_600_000);
  const row = await input.prisma.automationAction.findFirst({
    where: {
      accountId: input.action.accountId,
      actionType: input.action.actionType,
      level: input.action.level,
      targetKey: input.action.targetKey,
      status: { in: ["approved", "executed"] },
      createdAt: { gte: since },
      run: { rule: { key: input.ruleKey } },
    },
    select: { id: true },
  });
  return Boolean(row);
}

async function hasRecentProposalAction(input: {
  prisma: PrismaClient;
  ruleKey: string;
  accountId: string;
  level: string;
  targetKey: string;
  cooldownHours: number | null;
  now: Date;
}): Promise<boolean> {
  if (!input.cooldownHours || input.cooldownHours <= 0) return false;
  const since = new Date(input.now.getTime() - input.cooldownHours * 3_600_000);
  const row = await input.prisma.auditLog.findFirst({
    where: {
      action: "automation.proposal.target",
      target: proposalTargetAuditKey(input),
      ref: input.ruleKey,
      createdAt: { gte: since },
    },
    select: { id: true },
  });
  return Boolean(row);
}

function estimateDailyBudgetAffected(action: AutomationPlannedAction): number {
  const current = readNumber(action.payload.currentDailyBudget);
  const proposed = readNumber(action.payload.proposedDailyBudget);
  if (current !== null && proposed !== null) return Math.abs(proposed - current);
  if (current !== null) return current;
  const spend = readNumber(action.observedMetrics.spend);
  return spend ?? 0;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

async function recordUnsupportedRule(
  prisma: PrismaClient,
  workspaceId: string,
  rule: AutomationRuleYaml,
  reason = "action is stored as a pre-approved policy candidate but has no direct executor; use PR/apply path",
): Promise<number> {
  const rowId = await automationRuleId(prisma, workspaceId, rule.id);
  const run = await prisma.automationRun.create({
    data: {
      workspaceId,
      ruleId: rowId,
      status: "skipped",
      finishedAt: new Date(),
      evaluation: {
        outcome: "unsupported",
        ruleId: rule.id,
        actionType: rule.action.type,
        reason,
      } as Prisma.InputJsonValue,
    },
  });
  await prisma.executionLog.create({
    data: {
      workspaceId,
      kind: "cron",
      refType: "automation_run",
      refId: run.id,
      level: "warn",
      message: `automation rule ${rule.id} skipped: unsupported direct executor for ${rule.action.type}`,
    },
  }).catch(() => undefined);
  await prisma.auditLog.create({
    data: {
      workspaceId,
      actor: "cron:automation_rules",
      action: "automation.proposal.unsupported",
      target: `automation_run:${run.id}`,
      ref: rule.id,
      metadata: {
        outcome: "unsupported",
        actionType: rule.action.type,
        reason,
      } as Prisma.InputJsonValue,
    },
  }).catch(() => undefined);
  return 1;
}

function normalizeRuleApprovalMode(rule: AutomationRuleYaml): "report_only" | "proposal" | "auto_apply" {
  const approval = rule.approval?.mode;
  const safety = rule.safety?.mode;
  const raw = approval ?? safety;
  return raw === "auto_apply" || raw === "auto_apply_if_policy_matched" || raw === "auto_merge_if_policy_matched"
    ? "auto_apply"
    : raw === "report_only"
      ? "report_only"
      : "proposal";
}
