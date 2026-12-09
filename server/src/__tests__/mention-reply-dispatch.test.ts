import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issues,
  issueTreeHolds,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { truncateTablesWithDeadlockRetry } from "./helpers/truncate-with-deadlock-retry.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { buildIssueMentionWakeups } from "../services/issue-mention-wake.ts";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_context: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Mention reply dispatch test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres mention reply dispatch tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const BOARD_USER_ID = "mention-reply-board-user";

describeEmbeddedPostgres("mention reply run dispatch", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mention-reply-dispatch-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await truncateTablesWithDeadlockRetry(
      db,
      `
        TRUNCATE TABLE
          "issue_comments",
          "issues",
          "heartbeat_run_events",
          "activity_log",
          "heartbeat_runs",
          "agent_wakeup_requests",
          "agent_runtime_state",
          "agents",
          "companies"
        RESTART IDENTITY CASCADE
      `,
      { attempts: 10, delayMs: () => 100 },
    );
    await db.delete(authUsers).where(eq(authUsers.id, BOARD_USER_ID));
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: BOARD_USER_ID,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: BOARD_USER_ID,
      name: "Board user",
      email: "mention-reply-board@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: BOARD_USER_ID,
      status: "active",
      membershipRole: "member",
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string) {
    const [agent] = await db.insert(agents).values({
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    }).returning();
    return agent;
  }

  async function mentionAgent(input: {
    companyId: string;
    issueId: string;
    mentionedAgentId: string;
    assigneeAgentId: string | null;
    commentAuthor: "person" | "agent";
    commentAgentId?: string;
    pausedTree?: boolean;
  }) {
    const [comment] = await db.insert(issueComments).values({
      companyId: input.companyId,
      issueId: input.issueId,
      body: `[@Agent M](agent://${input.mentionedAgentId}) what do you think about this?`,
      ...(input.commentAuthor === "person"
        ? { authorUserId: BOARD_USER_ID, authorType: "user" }
        : { authorAgentId: input.commentAgentId ?? null, authorType: "agent" }),
    }).returning();
    // The route turns a person's comment into these wake requests; reuse its builder so the test queues what the route queues.
    const [mention] = buildIssueMentionWakeups({
      actor: { actorType: "user", actorId: BOARD_USER_ID },
      issueId: input.issueId,
      comment: { id: comment.id },
      assigneeAgentId: input.assigneeAgentId,
      mentionedAgentIds: [input.mentionedAgentId],
    });
    expect(mention).toBeTruthy();
    if (input.pausedTree) {
      await db.insert(issueTreeHolds).values({
        companyId: input.companyId,
        rootIssueId: input.issueId,
        mode: "pause",
        status: "active",
        reason: "Investigating a regression",
      });
    }
    const run = await heartbeat.wakeup(mention.agentId, mention.wakeup);
    await heartbeat.drainActiveRunExecutions();
    const [finished] = run
      ? await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id))
      : [null];
    return { comment, run: finished };
  }

  const executedRunIds = () => mockAdapterExecute.mock.calls.map(([context]) => context.runId);

  it("starts the mentioned agent when the task is assigned to a person", async () => {
    const companyId = await seedCompany();
    const mentioned = await seedAgent(companyId, "Agent M");
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Task owned by a person",
      status: "in_progress",
      assigneeUserId: BOARD_USER_ID,
    }).returning();

    const { comment, run } = await mentionAgent({
      companyId,
      issueId: issue.id,
      mentionedAgentId: mentioned.id,
      assigneeAgentId: null,
      commentAuthor: "person",
    });

    expect(run).toMatchObject({ status: "succeeded", errorCode: null });
    expect(executedRunIds()).toEqual([run!.id]);
    expect(run!.contextSnapshot).toMatchObject({ wakeReason: "issue_mentioned", wakeCommentId: comment.id });
    const [after] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(after).toMatchObject({ status: "in_progress", assigneeUserId: BOARD_USER_ID, assigneeAgentId: null });
  });

  it("starts the mentioned agent when the task is assigned to another agent", async () => {
    const companyId = await seedCompany();
    const mentioned = await seedAgent(companyId, "Agent M");
    const assignee = await seedAgent(companyId, "Agent A");
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Task owned by another agent",
      status: "in_progress",
      assigneeAgentId: assignee.id,
    }).returning();

    const { run } = await mentionAgent({
      companyId,
      issueId: issue.id,
      mentionedAgentId: mentioned.id,
      assigneeAgentId: assignee.id,
      commentAuthor: "person",
    });

    expect(run).toMatchObject({ status: "succeeded", errorCode: null });
    expect(executedRunIds()).toEqual([run!.id]);
    const [after] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(after.assigneeAgentId).toBe(assignee.id);
  });

  it("still cancels a mention wake whose comment was not written by a person", async () => {
    const companyId = await seedCompany();
    const mentioned = await seedAgent(companyId, "Agent M");
    const author = await seedAgent(companyId, "Agent B");
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Task owned by a person",
      status: "in_progress",
      assigneeUserId: BOARD_USER_ID,
    }).returning();

    const { run } = await mentionAgent({
      companyId,
      issueId: issue.id,
      mentionedAgentId: mentioned.id,
      assigneeAgentId: null,
      commentAuthor: "agent",
      commentAgentId: author.id,
    });

    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(executedRunIds()).toEqual([]);
  });

  it("does not start a mention reply while the task tree is paused", async () => {
    const companyId = await seedCompany();
    const mentioned = await seedAgent(companyId, "Agent M");
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Task owned by a person",
      status: "in_progress",
      assigneeUserId: BOARD_USER_ID,
    }).returning();

    await mentionAgent({
      companyId,
      issueId: issue.id,
      mentionedAgentId: mentioned.id,
      assigneeAgentId: null,
      commentAuthor: "person",
      pausedTree: true,
    });

    expect(executedRunIds()).toEqual([]);
  });
});
