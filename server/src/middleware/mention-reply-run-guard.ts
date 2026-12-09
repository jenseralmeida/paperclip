import type { RequestHandler } from "express";
import {
  isMentionReplyContext,
  mentionReplyRunRestriction,
} from "../services/issue-mention-wake.js";

/**
 * Mounted ahead of every API router so a reply-only mention run cannot change
 * issues through any route (issue routes, headless queue routes, workspace
 * routes, and so on), not only through the issue router.
 */
export function mentionReplyRunGuard(heartbeat: {
  getRun: (runId: string) => Promise<{ agentId: string; contextSnapshot?: unknown } | null | undefined>;
}): RequestHandler {
  return async (req, res, next) => {
    try {
      const method = req.method;
      if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
      if (req.actor.type !== "agent" || !req.actor.runId || !req.actor.agentId) return next();
      const run = await heartbeat.getRun(req.actor.runId);
      if (
        !run ||
        run.agentId !== req.actor.agentId ||
        !isMentionReplyContext(run.contextSnapshot)
      ) {
        return next();
      }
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
