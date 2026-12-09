import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueComments } from "@paperclipai/db";

export const ISSUE_MENTIONED_WAKE_REASON = "issue_mentioned";

export type IssueMentionWakeup = {
  agentId: string;
  wakeup: {
    source: "automation";
    triggerDetail: "system";
    reason: typeof ISSUE_MENTIONED_WAKE_REASON;
    payload: Record<string, unknown>;
    requestedByActorType: "user";
    requestedByActorId: string;
    contextSnapshot: Record<string, unknown>;
  };
};

/**
 * Builds reply-only wakeups for agents @-mentioned in a person-authored
 * comment. Agent-authored comments never wake mentioned agents. The assignee is
 * skipped because it already receives the normal comment wake.
 */
export function buildIssueMentionWakeups(input: {
  actor: { actorType: "agent" | "user"; actorId: string };
  issueId: string;
  comment: {
    id: string;
    authorAgentId?: string | null;
    derivedAuthorAgentId?: string | null;
    createdByRunId?: string | null;
    authorType?: string | null;
  };
  assigneeAgentId: string | null;
  mentionedAgentIds: readonly string[];
}): IssueMentionWakeup[] {
  if (input.actor.actorType !== "user") return [];
  // Some adapters authenticate as the board while stamping the agent run that
  // wrote the comment; that provenance means an agent, not a person, wrote it.
  const { comment } = input;
  if (comment.authorAgentId || comment.derivedAuthorAgentId || comment.createdByRunId) return [];
  if (comment.authorType && comment.authorType !== "user") return [];
  const seen = new Set<string>();
  const wakeups: IssueMentionWakeup[] = [];
  for (const agentId of input.mentionedAgentIds) {
    if (seen.has(agentId)) continue;
    seen.add(agentId);
    if (agentId === input.assigneeAgentId) continue;
    wakeups.push({
      agentId,
      wakeup: {
        source: "automation",
        triggerDetail: "system",
        reason: ISSUE_MENTIONED_WAKE_REASON,
        payload: {
          issueId: input.issueId,
          commentId: input.comment.id,
          mutation: "comment",
        },
        requestedByActorType: "user",
        requestedByActorId: input.actor.actorId,
        contextSnapshot: {
          issueId: input.issueId,
          taskId: input.issueId,
          commentId: input.comment.id,
          wakeCommentId: input.comment.id,
          wakeReason: ISSUE_MENTIONED_WAKE_REASON,
          source: "comment.mention",
        },
      },
    });
  }
  return wakeups;
}

export function isMentionReplyContext(contextSnapshot: unknown): boolean {
  if (!contextSnapshot || typeof contextSnapshot !== "object") return false;
  return (contextSnapshot as Record<string, unknown>).wakeReason === ISSUE_MENTIONED_WAKE_REASON;
}

/**
 * A mention reply wake is trusted only while its comment still exists and was
 * written by a person. The wake reason string alone never qualifies, so an
 * agent cannot reach a task it does not own by forging the reason.
 */
export async function isVerifiedMentionReplyWake(
  dbOrTx: Pick<Db, "select">,
  input: { companyId: string; issueId: string; contextSnapshot: unknown; commentId: string | null },
): Promise<boolean> {
  if (!input.commentId || !isMentionReplyContext(input.contextSnapshot)) return false;
  const [comment] = await dbOrTx
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, input.companyId),
        eq(issueComments.issueId, input.issueId),
        eq(issueComments.id, input.commentId),
        isNull(issueComments.deletedAt),
        isNull(issueComments.authorAgentId),
        isNull(issueComments.derivedAuthorAgentId),
        isNull(issueComments.createdByRunId),
        sql`${issueComments.authorUserId} IS NOT NULL AND COALESCE(${issueComments.authorType}, 'user') = 'user'`,
      ),
    )
    .limit(1);
  return Boolean(comment);
}

const MENTION_REPLY_COMMENT_ONLY_PATCH_KEYS = new Set([
  "comment",
  "commentClientRequestId",
  "commentKvLabels",
  "commentSchemaBlocks",
  "attachmentIds",
  "onBehalfOfUserId",
]);

const MENTION_REPLY_CONTROL_FLAGS = ["reopen", "resume", "interrupt"] as const;

const MENTION_REPLY_ALLOWED_WRITES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/issues\/[^/]+\/read$/ },
  { method: "POST", path: /^\/companies\/[^/]+\/issues$/ },
  { method: "POST", path: /^\/issues\/[^/]+\/children$/ },
  { method: "POST", path: /^\/companies\/[^/]+\/issues\/[^/]+\/attachments$/ },
];

/**
 * A reply-only mention run may comment and create follow-up tasks. Every other
 * issue write (checkout, release, status, assignee, documents, interactions,
 * and so on) is refused. Returns the refusal message, or null when allowed.
 */
export function mentionReplyRunRestriction(input: {
  method: string;
  path: string;
  body: unknown;
}): string | null {
  const method = input.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  const path = input.path.replace(/\/+$/, "");
  const body =
    input.body && typeof input.body === "object" ? (input.body as Record<string, unknown>) : {};

  if (method === "POST" && /^\/issues\/[^/]+\/comments$/.test(path)) {
    const flag = MENTION_REPLY_CONTROL_FLAGS.find((key) => body[key] !== undefined && body[key] !== false);
    return flag
      ? `A mention reply run cannot use "${flag}"; it may only post a reply comment.`
      : null;
  }
  if (method === "PATCH" && /^\/issues\/[^/]+$/.test(path)) {
    const blocked = Object.keys(body).find((key) => !MENTION_REPLY_COMMENT_ONLY_PATCH_KEYS.has(key));
    return blocked
      ? `A mention reply run cannot change "${blocked}"; it may only post a reply comment.`
      : null;
  }
  if (MENTION_REPLY_ALLOWED_WRITES.some((rule) => rule.method === method && rule.path.test(path))) {
    return null;
  }
  return "A mention reply run may only comment and create follow-up tasks. It cannot check out, release, or change this task; only the assignee does the task's work.";
}
