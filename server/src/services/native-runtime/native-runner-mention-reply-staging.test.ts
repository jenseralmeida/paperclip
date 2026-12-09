import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";

import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import { stageNativeRunnerWakeAttachments } from "./native-runner-file-handoff.js";

describe("native attachment staging for a run on another agent's task", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let storage: ReturnType<typeof createStorageService>;
  let workspaceRoot: string;

  const companyId = "10000000-0000-4000-8000-000000000301";
  const ownerAgentId = "10000000-0000-4000-8000-000000000302";
  const otherAgentId = "10000000-0000-4000-8000-000000000303";
  const issueId = "10000000-0000-4000-8000-000000000304";
  const mentionRunId = "10000000-0000-4000-8000-000000000305";
  const plainRunId = "10000000-0000-4000-8000-000000000306";
  const commentId = "10000000-0000-4000-8000-000000000307";
  const commentAttachmentId = "10000000-0000-4000-8000-000000000308";

  const stageFor = (runId: string) => stageNativeRunnerWakeAttachments({
    db,
    storage,
    binding: { companyId, agentId: otherAgentId, issueId, runId, workspaceRoot, executionTargetKind: "local" },
  });

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-mention-staging-");
    db = createDb(temporary.connectionString);
    workspaceRoot = await mkdtemp(path.join(tmpdir(), "paperclip-mention-staging-workspace-"));
    storage = createStorageService(
      createLocalDiskStorageProvider(await mkdtemp(path.join(tmpdir(), "paperclip-mention-staging-storage-"))),
    );
    await db.insert(companies).values({ id: companyId, name: "Mention staging", issuePrefix: "NMS", issueCounter: 1 });
    for (const [id, name] of [[ownerAgentId, "Owner agent"], [otherAgentId, "Mentioned native agent"]] as const) {
      await db.insert(agents).values({
        id,
        companyId,
        name,
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx" },
        runtimeConfig: {},
        status: "active",
      });
    }
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "NMS-1",
      title: "Sort this list",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: ownerAgentId,
    });
    for (const [id, wakeReason] of [[mentionRunId, "issue_mentioned"], [plainRunId, "issue_commented"]] as const) {
      await db.insert(heartbeatRuns).values({
        id,
        companyId,
        agentId: otherAgentId,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: issueId,
        invocationSource: "automation",
        triggerDetail: "system",
        contextSnapshot: {
          wakeReason,
          paperclipWake: { comments: [{ id: commentId, attachments: [{ id: commentAttachmentId }] }] },
        },
      });
    }
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  it("starts a person's mention reply without an attachment staging failure and stages no files", async () => {
    const staged = await stageFor(mentionRunId);
    try {
      expect(staged.attachments).toEqual([]);
    } finally {
      await staged.cleanup();
    }
  });

  it("still refuses a non-assignee run that is not a mention reply", async () => {
    await expect(stageFor(plainRunId)).rejects.toThrow("paperclip_runner_attachment_staging_not_authorized");
  });
});
