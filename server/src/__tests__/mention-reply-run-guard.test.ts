import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { createMentionReplyRunLookup, mentionReplyRunGuard } from "../middleware/mention-reply-run-guard.js";
import { headlessQueuesEventsRoutes } from "../routes/headless-queues-events.js";
import { taskWorkspaceRoutes } from "../routes/task-workspaces.js";
import type { heartbeatService } from "../services/heartbeat.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home-mention-reply-guard";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest-mention-reply-guard";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home-mention-reply-guard/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("mention reply run guard across routers", () => {
  let stopDb: (() => Promise<void>) | undefined;
  let db: Db;
  let server: HttpServer;
  let apiBase: string;
  let companyId: string;
  let assigneeId: string;
  let mentionedId: string;
  let queuedOnlyId: string;
  let cleanId: string;
  let issueId: string;
  let otherIssueId: string;
  const mentionRunId = randomUUID();
  const normalRunId = randomUUID();
  const agentIds = new Map<string, string>();

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("paperclip-mention-reply-guard");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
    companyId = randomUUID();
    assigneeId = randomUUID();
    mentionedId = randomUUID();
    queuedOnlyId = randomUUID();
    cleanId = randomUUID();
    issueId = randomUUID();
    otherIssueId = randomUUID();
    agentIds.set("mentioned", mentionedId);
    agentIds.set("queuedOnly", queuedOnlyId);
    agentIds.set("clean", cleanId);
    await db.insert(companies).values({ id: companyId, name: "Guard Co", issuePrefix: "GRD" });
    await db.insert(agents).values([
      { id: assigneeId, companyId, name: "owner-agent", role: "engineer", status: "idle", adapterType: "process" },
      { id: mentionedId, companyId, name: "mentioned-agent", role: "qa", status: "idle", adapterType: "process" },
      { id: queuedOnlyId, companyId, name: "queued-agent", role: "qa", status: "idle", adapterType: "process" },
      { id: cleanId, companyId, name: "clean-agent", role: "qa", status: "idle", adapterType: "process" },
    ]);
    await db.insert(issues).values([
      { id: issueId, companyId, identifier: "GRD-1", title: "Owned task", status: "todo", assigneeAgentId: assigneeId },
      { id: otherIssueId, companyId, identifier: "GRD-2", title: "Other task", status: "todo", assigneeAgentId: assigneeId },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: mentionRunId, companyId, agentId: mentionedId, status: "running",
        contextSnapshot: { issueId, wakeReason: "issue_mentioned" },
      },
      {
        id: normalRunId, companyId, agentId: mentionedId, status: "running",
        contextSnapshot: { issueId: otherIssueId, wakeReason: "issue_assigned" },
      },
      {
        id: randomUUID(), companyId, agentId: queuedOnlyId, status: "queued",
        contextSnapshot: { issueId, wakeReason: "issue_mentioned" },
      },
    ]);

    const heartbeat = {
      wakeup: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof heartbeatService>;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        agentId: agentIds.get(req.header("x-test-agent") ?? "mentioned"),
        companyId,
        runId: req.header("x-paperclip-run-id") ?? undefined,
        source: (req.header("x-test-source") ?? "agent_key") as "agent_key" | "agent_jwt",
      };
      next();
    });
    const api = express.Router();
    api.use(mentionReplyRunGuard(createMentionReplyRunLookup(db)));
    api.use(headlessQueuesEventsRoutes(db, { heartbeat }));
    api.use(taskWorkspaceRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
    apiBase = `http://127.0.0.1:${addr.port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await stopDb?.();
  });

  const send = (
    method: string,
    path: string,
    runId: string | null,
    body: unknown = {},
    extraHeaders: Record<string, string> = {},
  ) =>
    fetch(`${apiBase}/api${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(runId ? { "x-paperclip-run-id": runId } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });

  const expectRestricted = async (res: Response) => {
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("mention_reply_run_restricted");
  };
  const expectNotRestricted = async (res: Response) => {
    expect((await res.json()).code).not.toBe("mention_reply_run_restricted");
  };

  it.each([
    ["POST", "/cancel", { reason: "no longer needed" }],
    ["POST", "/assign", { assignee: "@mentioned-agent" }],
    ["POST", "/handoff", { to: "@mentioned-agent" }],
    ["POST", "/reopen", {}],
    ["POST", "/claim/renew", {}],
    ["POST", "/claim/release", {}],
    ["POST", "/claim/complete", {}],
    ["POST", "/dependencies", {}],
    ["PUT", "/workspace", { executionWorkspaceId: null }],
  ])("refuses %s %s from a mention reply run and leaves the issue unchanged", async (method, suffix, body) => {
    const res = await send(method, `/issues/${issueId}${suffix}`, mentionRunId, body);
    await expectRestricted(res);
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row?.status).toBe("todo");
    expect(row?.assigneeAgentId).toBe(assigneeId);
  });

  it("refuses the company-wide task claim from a mention reply run", async () => {
    await expectRestricted(await send("POST", `/companies/${companyId}/tasks/claim`, mentionRunId, {}));
  });

  it("does not stop the same route for a run token whose run was not a mention reply", async () => {
    const res = await send("POST", `/issues/${otherIssueId}/cancel`, normalRunId, { reason: "agent cancel" }, {
      "x-test-source": "agent_jwt",
    });
    await expectNotRestricted(res);
  });

  it("refuses an agent API key that sends no run header while its mention run is running on the issue", async () => {
    await expectRestricted(await send("POST", `/issues/${issueId}/cancel`, null, { reason: "x" }));
    await expectRestricted(await send("POST", `/issues/GRD-1/cancel`, null, { reason: "x" }));
    await expectRestricted(await send("POST", `/companies/${companyId}/tasks/claim`, null, {}));
  });

  it("refuses an agent API key that names another run while its mention run is running on the issue", async () => {
    await expectRestricted(await send("POST", `/issues/${issueId}/cancel`, normalRunId, { reason: "x" }));
    await expectRestricted(await send("POST", `/issues/${issueId}/cancel`, randomUUID(), { reason: "x" }));
  });

  it("does not restrict an agent API key acting on an issue other than its mention run's", async () => {
    await expectNotRestricted(await send("POST", `/issues/${otherIssueId}/cancel`, null, { reason: "x" }));
    await expectNotRestricted(await send("POST", `/issues/GRD-2/cancel`, normalRunId, { reason: "x" }));
  });

  it("lets a run token of the same agent act on the issue when its own run is not a mention reply", async () => {
    const res = await send("POST", `/issues/${issueId}/cancel`, normalRunId, { reason: "x" }, {
      "x-test-source": "agent_jwt",
    });
    await expectNotRestricted(res);
  });

  it("does not restrict an agent API key whose mention run is only queued", async () => {
    await expectNotRestricted(
      await send("POST", `/issues/${issueId}/cancel`, null, { reason: "x" }, { "x-test-agent": "queuedOnly" }),
    );
  });

  it("does not restrict an agent API key with no mention run", async () => {
    await expectNotRestricted(
      await send("POST", `/issues/${issueId}/cancel`, null, { reason: "x" }, { "x-test-agent": "clean" }),
    );
  });
});
