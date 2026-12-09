import { describe, expect, it } from "vitest";
import {
  buildIssueMentionWakeups,
  isMentionReplyContext,
  mentionReplyRunRestriction,
} from "../services/issue-mention-wake.js";

const board = { actorType: "user" as const, actorId: "local-board" };
const agent = { actorType: "agent" as const, actorId: "agent-1" };
const base = { issueId: "issue-1", comment: { id: "comment-1" }, assigneeAgentId: "assignee" };

describe("buildIssueMentionWakeups", () => {
  it("builds one reply-only wake per mentioned non-assignee agent", () => {
    const wakeups = buildIssueMentionWakeups({
      ...base, actor: board, mentionedAgentIds: ["a", "a", "assignee", "b"],
    });
    expect(wakeups.map((w) => w.agentId)).toEqual(["a", "b"]);
    expect(wakeups[0]?.wakeup).toMatchObject({
      reason: "issue_mentioned",
      requestedByActorType: "user",
      requestedByActorId: "local-board",
      payload: { issueId: "issue-1", commentId: "comment-1", mutation: "comment" },
      contextSnapshot: { wakeReason: "issue_mentioned", wakeCommentId: "comment-1" },
    });
  });

  it("never wakes for agent actors", () => {
    expect(buildIssueMentionWakeups({ ...base, actor: agent, mentionedAgentIds: ["a"] })).toEqual([]);
  });

  it.each([
    { authorAgentId: "agent-1" },
    { derivedAuthorAgentId: "agent-1" },
    { createdByRunId: "run-1" },
    { authorType: "agent" },
  ])("never wakes for a comment with agent provenance %j", (provenance) => {
    expect(buildIssueMentionWakeups({
      ...base, actor: board, comment: { id: "comment-1", ...provenance }, mentionedAgentIds: ["a"],
    })).toEqual([]);
  });

  it("wakes a mention on an unassigned issue", () => {
    const wakeups = buildIssueMentionWakeups({
      ...base, actor: board, assigneeAgentId: null, mentionedAgentIds: ["a"],
    });
    expect(wakeups).toHaveLength(1);
  });
});

describe("isMentionReplyContext", () => {
  it("matches only the mention wake reason", () => {
    expect(isMentionReplyContext({ wakeReason: "issue_mentioned" })).toBe(true);
    expect(isMentionReplyContext({ wakeReason: "issue_assigned" })).toBe(false);
    expect(isMentionReplyContext(null)).toBe(false);
    expect(isMentionReplyContext("issue_mentioned")).toBe(false);
  });
});

describe("mentionReplyRunRestriction", () => {
  const check = (method: string, path: string, body: unknown = {}) =>
    mentionReplyRunRestriction({ method, path, body });

  it.each<[string, string, unknown?]>([
    ["GET", "/issues/i1"],
    ["POST", "/issues/i1/comments"],
    ["POST", "/issues/i1/comments/"],
    ["PATCH", "/issues/i1", { comment: "hi", commentClientRequestId: "x" }],
    ["POST", "/issues/i1/read"],
    ["POST", "/companies/c1/issues"],
    ["POST", "/issues/i1/children"],
    ["POST", "/companies/c1/issues/i1/attachments"],
  ])("allows %s %s", (method, path, body) => {
    expect(check(method, path, body)).toBeNull();
  });

  it.each<[string, string, unknown?]>([
    ["POST", "/issues/i1/checkout"],
    ["POST", "/issues/i1/release"],
    ["PATCH", "/issues/i1", { status: "done" }],
    ["PATCH", "/issues/i1", { comment: "hi", assigneeAgentId: "x" }],
    ["POST", "/issues/i1/comments", { body: "hi", reopen: true }],
    ["POST", "/issues/i1/comments", { body: "hi", resume: true }],
    ["POST", "/issues/i1/comments", { body: "hi", interrupt: true }],
    ["PUT", "/issues/i1/documents/plan"],
    ["POST", "/issues/i1/interactions"],
    ["DELETE", "/issues/i1"],
  ])("refuses %s %s", (method, path, body) => {
    expect(check(method, path, body)).toEqual(expect.any(String));
  });

  it("allows a comment with control flags explicitly false", () => {
    expect(check("POST", "/issues/i1/comments", { body: "hi", reopen: false })).toBeNull();
  });
});
