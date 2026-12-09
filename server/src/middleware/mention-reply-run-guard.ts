import type { RequestHandler } from "express";
import { and, eq, or, sql } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import {
  ISSUE_MENTIONED_WAKE_REASON,
  mentionReplyRunRestriction,
} from "../services/issue-mention-wake.js";

export type MentionReplyRunLookup = {
  getRunWakeContext(runId: string): Promise<{ agentId: string; wakeReason: string | null } | null>;
  hasRunningMentionReplyRun(input: {
    companyId: string;
    agentId: string;
    issueRef: string | null;
  }): Promise<boolean>;
};

const wakeReasonSql = sql<string | null>`${heartbeatRuns.contextSnapshot}->>'wakeReason'`;
const contextIssueIdSql = sql`${heartbeatRuns.contextSnapshot}->>'issueId'`;

export function createMentionReplyRunLookup(db: Db): MentionReplyRunLookup {
  return {
    async getRunWakeContext(runId) {
      const [row] = await db
        .select({ agentId: heartbeatRuns.agentId, wakeReason: wakeReasonSql })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .limit(1);
      return row ?? null;
    },
    async hasRunningMentionReplyRun({ companyId, agentId, issueRef }) {
      const [row] = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            eq(heartbeatRuns.agentId, agentId),
            eq(heartbeatRuns.status, "running"),
            sql`${wakeReasonSql} = ${ISSUE_MENTIONED_WAKE_REASON}`,
            issueRef
              ? or(
                  sql`${contextIssueIdSql} = ${issueRef}`,
                  sql`${contextIssueIdSql} in (select ${issues.id}::text from ${issues} where ${issues.companyId} = ${companyId} and ${issues.identifier} = ${issueRef})`,
                )
              : undefined,
          ),
        )
        .limit(1);
      return Boolean(row);
    },
  };
}

function issueRefFromPath(path: string): string | null {
  const match = /(?:^|\/)issues\/([^/]+)/.exec(path);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Mounted ahead of every API router so a reply-only mention run cannot change
 * issues through any route (issue routes, headless queue routes, workspace
 * routes, and so on), not only through the issue router.
 *
 * A run token proves its run id. An agent API key does not: its run id is only
 * the client-sent header, so a mention run could omit it or name another run.
 * For those requests the guard also refuses while the agent has a running
 * mention reply run on the issue in the path (any issue, when the path names
 * none). It counts running runs only, so a queued mention run never restricts
 * the agent's other work; with concurrent runs of one agent on one issue, the
 * key cannot tell them apart and the restriction applies.
 */
export function mentionReplyRunGuard(lookup: MentionReplyRunLookup): RequestHandler {
  return async (req, res, next) => {
    try {
      const method = req.method;
      if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
      const actor = req.actor;
      if (actor.type !== "agent" || !actor.agentId) return next();

      let isMentionReplyRun = false;
      if (actor.runId) {
        const run = await lookup.getRunWakeContext(actor.runId);
        isMentionReplyRun =
          run !== null &&
          run.agentId === actor.agentId &&
          run.wakeReason === ISSUE_MENTIONED_WAKE_REASON;
      }
      if (!isMentionReplyRun && actor.source === "agent_key" && actor.companyId) {
        isMentionReplyRun = await lookup.hasRunningMentionReplyRun({
          companyId: actor.companyId,
          agentId: actor.agentId,
          issueRef: issueRefFromPath(req.path),
        });
      }
      if (!isMentionReplyRun) return next();

      const refusal = mentionReplyRunRestriction({
        method,
        path: req.path,
        body: req.body,
      });
      if (!refusal) return next();
      res.status(403).json({ error: refusal, code: "mention_reply_run_restricted" });
    } catch (err) {
      next(err);
    }
  };
}
