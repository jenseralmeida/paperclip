import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, issues, type Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { mentionReplyRunGuard } from "../middleware/mention-reply-run-guard.js";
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
  let issueId: string;
  const mentionRunId = randomUUID();
  const normalRunId = randomUUID();

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("paperclip-mention-reply-guard");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
    companyId = randomUUID();
    assigneeId = randomUUID();
    mentionedId = randomUUID();
    issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Guard Co", issuePrefix: "GRD" });
    await db.insert(agents).values([
      { id: assigneeId, companyId, name: "owner-agent", role: "engineer", status: "idle", adapterType: "process" },
      { id: mentionedId, companyId, name: "mentioned-agent", role: "qa", status: "idle", adapterType: "process" },
    ]);
    await db.insert(issues).values({
      id: issueId, companyId, title: "Owned task", status: "todo", assigneeAgentId: assigneeId,
    });

    const heartbeat = {
      wakeup: vi.fn().mockResolvedValue(null),
      getRun: async (runId: string) => ({
        id: runId,
        companyId,
        agentId: mentionedId,
        contextSnapshot:
          runId === mentionRunId ? { wakeReason: "issue_mentioned", mentionReplyOnly: true } : { wakeReason: "issue_assigned" },
      }),
    } as unknown as ReturnType<typeof heartbeatService>;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        agentId: mentionedId,
        companyId,
        runId: req.header("x-paperclip-run-id") ?? undefined,
        source: "agent_key",
      };
      next();
    });
    const api = express.Router();
    api.use(mentionReplyRunGuard(heartbeat as never));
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

  const send = (method: string, path: string, runId: string, body: unknown = {}) =>
    fetch(`${apiBase}/api${path}`, {
      method,
      headers: { "content-type": "application/json", "x-paperclip-run-id": runId },
      body: JSON.stringify(body),
    });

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
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("mention_reply_run_restricted");
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row?.status).toBe("todo");
    expect(row?.assigneeAgentId).toBe(assigneeId);
  });

  it("refuses the company-wide task claim from a mention reply run", async () => {
    const res = await send("POST", `/companies/${companyId}/tasks/claim`, mentionRunId, {});
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("mention_reply_run_restricted");
  });

  it("does not stop the same route for a run that was not a mention reply", async () => {
    const res = await send("POST", `/issues/${issueId}/cancel`, normalRunId, { reason: "agent cancel" });
    expect((await res.json()).code).not.toBe("mention_reply_run_restricted");
  });
});
