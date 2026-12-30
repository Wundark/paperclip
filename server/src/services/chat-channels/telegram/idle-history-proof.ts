function jsonTextAsUuid(expr: string): string {
  return `(CASE WHEN octet_length(${expr}) = 36 AND ((${expr}) COLLATE "C") LIKE '________-____-____-____-____________' AND translate(lower(${expr}), '0123456789abcdef', '') = '----' THEN lower(${expr})::uuid ELSE NULL END)`;
}

function completedTelegramConnectorAction(a: string): string {
  const principal = `EXISTS (SELECT 1 FROM chat_external_principals principal WHERE principal.id = ${a}.principal_id
    AND principal.company_id = ${a}.company_id AND principal.provider = 'telegram')`;
  const issue = `EXISTS (SELECT 1 FROM issues issue WHERE issue.id = ${jsonTextAsUuid(`${a}.payload->>'issueId'`)}
    AND issue.company_id = ${a}.company_id AND (${a}.conversation_id IS NULL OR EXISTS (
      SELECT 1 FROM chat_conversations conversation WHERE conversation.id = ${a}.conversation_id
        AND conversation.company_id = issue.company_id AND conversation.issue_id = issue.id
        AND conversation.endpoint_id = ${a}.endpoint_id)))`;
  return `(${a}.kind = 'telegram_private_source' AND ${a}.status = 'processed' AND ${a}.result IS NULL
      AND ${issue} AND ${principal} AND length(${a}.payload->>'chatId') > 0
      AND length(${a}.payload->>'requesterId') > 0
      AND ${a}.provider_action_id = 'telegram-private:' || (${a}.payload->>'issueId') || ':'
        || (${a}.payload->>'chatId') || ':' || (${a}.payload->>'requesterId'))
    OR (${a}.kind = 'telegram_tool_write'
      AND ${a}.status IN ('processed', 'failed')
      AND coalesce(${a}.result->>'retryable', 'false') <> 'true'
      AND jsonb_typeof(${a}.result) = 'object'
      AND ${a}.payload->>'name' IN (
        'telegram_open_dm', 'telegram_post_message', 'telegram_edit_message',
        'telegram_upload_file', 'telegram_set_reaction', 'telegram_create_forum_topic',
        'telegram_delete_message', 'telegram_pin_message', 'telegram_unpin_message'
      )
      AND ${a}.payload->>'hash' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${a}.payload->'args') = 'object'
      AND length(${a}.payload->>'userId') > 0 AND length(${a}.payload->>'revision') > 0
      AND ${a}.provider_action_id = 'telegram-tool:' || (${a}.payload->'binding'->>'issueId') || ':' || (${a}.payload->'args'->>'idempotencyKey')
      AND EXISTS (SELECT 1 FROM tool_invocations invocation JOIN heartbeat_runs run ON run.id = invocation.run_id
        AND run.company_id = invocation.company_id AND run.agent_id = invocation.agent_id
        WHERE invocation.id = ${jsonTextAsUuid(`${a}.payload->>'invocationId'`)} AND invocation.company_id = ${a}.company_id
          AND invocation.run_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'runId'`)}
          AND invocation.agent_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'agentId'`)}
          AND invocation.issue_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'issueId'`)}
          AND ${jsonTextAsUuid(`${a}.payload->'binding'->>'companyId'`)} = ${a}.company_id))`;
}

export function completedTelegramAction(a: string): string {
  return `(${a}.kind = 'telegram_stop_subscription' AND ${a}.status = 'processed'
      AND ${a}.result->>'code' = 'telegram_stop_subscription_confirmed' AND ${a}.payload->>'version' = '1'
      AND ${a}.payload->>'botUserId' ~ '^[1-9][0-9]{0,15}$'
      AND ${a}.payload->>'credentialFingerprint' ~ '^[a-f0-9]{64}$'
      AND ${a}.payload->>'webhookUrlSha256' ~ '^[a-f0-9]{64}$'
      AND ${a}.payload->>'runtimeGeneration' ~ '^[0-9]+$'
      AND ${a}.provider_action_id = 'telegram-stop-subscription:' || (${a}.payload->>'runtimeGeneration') || ':'
        || (${a}.payload->>'credentialFingerprint') || ':' || (${a}.payload->>'webhookUrlSha256'))
    OR (${a}.kind = 'telegram_maintenance' AND (
      (${a}.status = 'processed' AND (${a}.result->>'providerConfirmed' = 'true'
        OR ${a}.result->>'code' = 'telegram_stop_subscription_confirmed'))
      OR (${a}.status = 'cancelled' AND ${a}.result->>'code' = 'telegram_maintenance_credentials_superseded')
      OR (${a}.status = 'failed' AND ${a}.result->>'retryable' = 'false'
        AND ${a}.result->>'code' = 'telegram_maintenance_failed')))
    OR (${a}.kind = 'telegram_connect' AND ${a}.status = 'processed'
      AND ${a}.result->>'code' = 'telegram_identity_discovered')
    OR (${a}.kind IN ('telegram_card_control', 'telegram_reply_question', 'telegram_reply_prompt')
      AND ${a}.status IN ('processed', 'expired'))
    OR (${a}.kind = 'telegram_reply_question_dedupe' AND ${a}.status = 'processed')
    OR (${a}.kind = 'telegram_publication_draft' AND (
      (${a}.status = 'processed' AND ${a}.result->>'phase' = 'published' AND length(${a}.result->>'providerMessageId') > 0)
      OR (${a}.status = 'cancelled' AND (${a}.result->>'phase' IN ('stopped', 'aborted')
        OR ${a}.result->>'code' IN ('telegram_draft_presentation_stopped', 'telegram_draft_attempt_aborted')))))
    OR (${completedTelegramConnectorAction(a)})`;
}
