import { finishedIdleWake } from "../../idle-work-proof.js";

/** Command acceptance and board mirroring are final history; a staged control
 * publication or wakeup remains an independent obligation and must settle
 * before its receipt is quiet. */
export function completedDiscordAction(a: string): string {
  const uuidField = (field: string) =>
    `CASE WHEN (${a}.payload->>'${field}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (${a}.payload->>'${field}')::uuid END`;
  const issue = `EXISTS (SELECT 1 FROM issues issue WHERE issue.id = ${uuidField("issueId")}
    AND issue.company_id = ${a}.company_id AND (${a}.conversation_id IS NULL OR EXISTS (
      SELECT 1 FROM chat_conversations conversation WHERE conversation.id = ${a}.conversation_id
        AND conversation.company_id = issue.company_id AND conversation.issue_id = issue.id
        AND conversation.endpoint_id = ${a}.endpoint_id)))`;
  return `(${a}.kind = 'discord_native_command' AND ${a}.status = 'processed'
    AND ${a}.payload->>'version' = '1' AND ${a}.payload->'invocation'->>'schema' = 'paperclip.discord.native-command.v1'
    AND ${a}.payload->'invocation'->>'command' IN ('status', 'new', 'close', 'stop')
    AND ${a}.payload->'invocation'->>'digest' ~ '^[a-f0-9]{64}$'
    AND ${a}.provider_action_id = 'discord-native-command:' || (${a}.payload->'invocation'->>'interactionId')
    AND ${a}.result->>'kind' = 'discord_native_command_recorded' AND length(${a}.result->>'content') > 0
    AND EXISTS (SELECT 1 FROM chat_external_principals principal WHERE principal.id = ${a}.principal_id
      AND principal.company_id = ${a}.company_id AND principal.provider = 'discord'
      AND principal.external_id = ${a}.payload->'invocation'->>'actorExternalId')
    AND ((${a}.conversation_id IS NULL AND ${a}.payload->'target' = 'null'::jsonb)
      OR EXISTS (SELECT 1 FROM chat_conversations conversation WHERE conversation.id = ${a}.conversation_id
        AND conversation.company_id = ${a}.company_id AND conversation.endpoint_id = ${a}.endpoint_id
        AND conversation.id::text = ${a}.payload->'target'->>'conversationId'
        AND conversation.issue_id::text = ${a}.payload->'target'->>'issueId'
        AND conversation.session_generation::text = ${a}.payload->'target'->>'sessionGeneration'))
    AND (${a}.result->'publicationId' = 'null'::jsonb OR EXISTS (
      SELECT 1 FROM chat_publications publication WHERE publication.id::text = ${a}.result->>'publicationId'
        AND publication.company_id = ${a}.company_id AND publication.endpoint_id = ${a}.endpoint_id
        AND publication.conversation_id = ${a}.conversation_id
        AND ((publication.state = 'published' AND publication.published_at IS NOT NULL)
          OR (publication.state IN ('failed', 'cancelled') AND publication.next_attempt_at IS NULL)))))
    OR (${a}.kind = 'discord_board_message' AND ${issue} AND EXISTS (
      SELECT 1 FROM issue_comments comment JOIN chat_publications publication
        ON publication.comment_id = comment.id AND publication.company_id = comment.company_id
      WHERE comment.id = ${uuidField("commentId")} AND comment.company_id = ${a}.company_id
        AND comment.issue_id = ${uuidField("issueId")} AND comment.author_user_id = ${a}.payload->>'userId'
        AND publication.endpoint_id = ${a}.endpoint_id AND publication.conversation_id = ${a}.conversation_id
        AND ((publication.state = 'published' AND publication.published_at IS NOT NULL)
          OR (publication.state IN ('failed', 'cancelled') AND publication.next_attempt_at IS NULL)))
      AND ((${a}.status = 'cancelled' AND ${a}.result->>'code' = 'discord_board_work_not_authorized')
        OR (${a}.status = 'processed' AND (${a}.result IS NULL OR (${a}.result->>'resumeApplied' = 'true'
          AND EXISTS (SELECT 1 FROM agent_wakeup_requests wake WHERE wake.company_id = ${a}.company_id
            AND wake.idempotency_key = 'discord-board-comment:' || ${a}.id::text
            AND ${finishedIdleWake("wake")}))))))`;
}
