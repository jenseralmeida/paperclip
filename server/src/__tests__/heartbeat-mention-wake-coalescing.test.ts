import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { ISSUE_MENTIONED_WAKE_REASON } from "../services/issue-mention-wake.js";

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, errorMessage: null })),
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("mention wake coalescing", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mention-wake-coalescing-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  // The agent is at its run limit because of an unrelated running run, so a
  // queued run on the task stays queued while wakes arrive.
  async function seed() {
    const companyId = randomUUID();
    const ownerUserId = `owner-${randomUUID()}`;
    const assigneeId = randomUUID();
    const mentionedId = randomUUID();
    const issueId = randomUUID();
    const busyIssueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: ownerUserId,
    });
    await db.insert(authUsers).values({
      id: ownerUserId, name: "Company owner", email: `${ownerUserId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: ownerUserId, membershipRole: "owner", status: "active",
    });
    await db.insert(agents).values([assigneeId, mentionedId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Owner" : "Mentioned", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Owned task", status: "todo", assigneeAgentId: assigneeId, responsibleUserId: ownerUserId },
      { id: busyIssueId, companyId, title: "Busy task", status: "in_progress", assigneeAgentId: mentionedId, responsibleUserId: ownerUserId },
    ]);
    await db.insert(heartbeatRuns).values({
      companyId, agentId: mentionedId, status: "running", startedAt: new Date(),
      contextSnapshot: { issueId: busyIssueId, wakeReason: "issue_assigned", responsibleUserId: ownerUserId },
    });
    return { companyId, ownerUserId, mentionedId, issueId };
  }

  const queuedRunsOn = async (agentId: string, issueId: string) =>
    (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .filter((run) => run.status === "queued" && run.contextSnapshot?.issueId === issueId);

  it("holds a mention wake behind a queued run with other work instead of turning that run into a mention reply", async () => {
    const { companyId, ownerUserId, mentionedId, issueId } = await seed();
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId, agentId: mentionedId, status: "queued",
      contextSnapshot: {
        issueId, taskId: issueId, wakeReason: "issue_blockers_resolved", responsibleUserId: ownerUserId,
      },
    }).returning();

    await heartbeat.wakeup(mentionedId, {
      source: "automation",
      triggerDetail: "system",
      reason: ISSUE_MENTIONED_WAKE_REASON,
      payload: { issueId, commentId: "c1", mutation: "comment" },
      requestedByActorType: "user",
      requestedByActorId: ownerUserId,
      contextSnapshot: {
        issueId, taskId: issueId, commentId: "c1", wakeCommentId: "c1",
        wakeReason: ISSUE_MENTIONED_WAKE_REASON, source: "comment.mention",
      },
    });

    const [original] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued.id));
    expect(original?.contextSnapshot?.wakeReason).toBe("issue_blockers_resolved");
    expect(original?.contextSnapshot?.wakeCommentId).toBeUndefined();
    const [mentionWake] = await db.select().from(agentWakeupRequests);
    expect(mentionWake).toMatchObject({ status: "deferred_issue_execution", runId: null });
    expect(mentionWake?.payload).toMatchObject({
      _paperclipWakeContext: { wakeReason: ISSUE_MENTIONED_WAKE_REASON },
    });
  });

  it("lets a later assignment wake lift the restriction of a queued mention reply run", async () => {
    const { companyId, ownerUserId, mentionedId, issueId } = await seed();
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId, agentId: mentionedId, status: "queued",
      contextSnapshot: {
        issueId, taskId: issueId, wakeReason: ISSUE_MENTIONED_WAKE_REASON, responsibleUserId: ownerUserId,
      },
    }).returning();

    await heartbeat.wakeup(mentionedId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId, mutation: "update" },
      requestedByActorType: "user",
      requestedByActorId: ownerUserId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned", source: "issue.update" },
    });

    const runs = await queuedRunsOn(mentionedId, issueId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(queued.id);
    expect(runs[0]!.contextSnapshot?.wakeReason).toBe("issue_assigned");
  });
});
