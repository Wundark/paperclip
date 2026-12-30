import {
  assets,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatPublications,
  issueAttachments,
  issueComments,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import { forbidden, notFound } from "../../errors.js";
import { getStorageService } from "../../storage/index.js";
import type { TelegramTaskAuthority } from "./telegram-authority.js";
import {
  enforceAndRecordTelegramPrivateSource,
  telegramBotApiCall,
  verifyTelegramChatMembership,
  type TelegramChatMemberInfo,
} from "./telegram-access.js";

const MAX_INLINE_TEXT_BYTES = 256 * 1024;

function isUtf8TextContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  return (
    lower.startsWith("text/") ||
    lower === "application/json" ||
    lower === "application/xml" ||
    lower === "application/javascript" ||
    lower === "application/typescript" ||
    lower === "application/x-yaml" ||
    lower === "application/yaml"
  );
}

export async function executeTelegramDelivery(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { actionId: string },
) {
  const [action] = await db
    .select()
    .from(chatActions)
    .where(
      and(
        eq(chatActions.id, args.actionId),
        eq(chatActions.companyId, authority.endpoint.companyId),
        eq(chatActions.endpointId, authority.endpoint.id),
        eq(chatActions.kind, "telegram_tool_write"),
      ),
    )
    .limit(1);
  if (!action) {
    throw notFound("Telegram operation receipt not found");
  }
  const deliveryState =
    action.status === "processed"
      ? "delivered"
      : action.status === "failed"
        ? "failed"
        : action.status === "uncertain"
          ? "uncertain"
          : "queued";
  return {
    actionId: action.id,
    tool: action.payload.name,
    deliveryState,
    status: action.status,
    result: action.result,
  };
}

export async function executeTelegramChats(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { cursor?: string; limit?: number },
) {
  const limit = args.limit ?? 25;
  const offset = args.cursor ? Math.max(0, Number.parseInt(args.cursor, 10) || 0) : 0;

  const [resources, conversations] = await Promise.all([
    db
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, authority.endpoint.companyId),
          eq(chatEndpointResources.endpointId, authority.endpoint.id),
        ),
      ),
    db
      .select()
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, authority.endpoint.companyId),
          eq(chatConversations.endpointId, authority.endpoint.id),
        ),
      ),
  ]);

  const items = new Map<
    string,
    {
      chatId: string;
      title: string | null;
      type: string;
      writeAllowed: boolean;
      forumTopicIds: number[];
    }
  >();

  // Always include the linked requester's own 1:1 DM.
  items.set(authority.telegramUserId, {
    chatId: authority.telegramUserId,
    title: "Direct Message (linked requester)",
    type: "private",
    writeAllowed: authority.endpoint.allowDirectMessages,
    forumTopicIds: [],
  });

  for (const res of resources) {
    if (res.type === "direct_message" && res.providerResourceId !== authority.telegramUserId) {
      continue;
    }
    items.set(res.providerResourceId, {
      chatId: res.providerResourceId,
      title: res.label ?? null,
      type: res.type,
      writeAllowed:
        res.type === "direct_message"
          ? authority.endpoint.allowDirectMessages
          : authority.endpoint.allowGroupChats && res.enabled && res.availability === "available",
      forumTopicIds: [],
    });
  }

  for (const conv of conversations) {
    if (conv.isDirectMessage && conv.externalConversationId !== authority.telegramUserId) {
      continue;
    }
    const existing = items.get(conv.externalConversationId);
    const threadNum =
      conv.externalThreadId && /^[1-9][0-9]*$/.test(conv.externalThreadId)
        ? Number(conv.externalThreadId)
        : null;
    if (existing) {
      if (threadNum && !existing.forumTopicIds.includes(threadNum)) {
        existing.forumTopicIds.push(threadNum);
      }
    } else {
      items.set(conv.externalConversationId, {
        chatId: conv.externalConversationId,
        title: null,
        type: conv.isDirectMessage ? "private" : "group",
        writeAllowed: conv.isDirectMessage
          ? authority.endpoint.allowDirectMessages
          : false,
        forumTopicIds: threadNum ? [threadNum] : [],
      });
    }
  }

  const all = [...items.values()];
  const slice = all.slice(offset, offset + limit);
  const nextCursor = offset + limit < all.length ? String(offset + limit) : null;

  return {
    chats: slice,
    nextCursor,
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramChatInfo(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { chatId: string },
  fetchImpl: typeof fetch = fetch,
) {
  const { chat, isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const [resource] = await db
    .select()
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, authority.endpoint.companyId),
        eq(chatEndpointResources.endpointId, authority.endpoint.id),
        eq(chatEndpointResources.providerResourceId, args.chatId),
      ),
    )
    .limit(1);

  return {
    chatId: String(chat.id),
    type: chat.type,
    title: chat.title ?? null,
    username: chat.username ?? null,
    isForum: Boolean(chat.is_forum),
    description: chat.description ?? null,
    isPrivateSource,
    writeAllowed:
      chat.type === "private"
        ? authority.endpoint.allowDirectMessages
        : Boolean(
            authority.endpoint.allowGroupChats &&
              resource?.enabled &&
              resource.availability === "available",
          ),
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramChatMember(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { chatId: string; userId: string },
  fetchImpl: typeof fetch = fetch,
) {
  const { isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const member = await telegramBotApiCall<TelegramChatMemberInfo>(
    authority.botToken,
    "getChatMember",
    { chat_id: args.chatId, user_id: Number(args.userId) },
    fetchImpl,
  );

  return {
    chatId: args.chatId,
    status: member.status,
    user: {
      id: String(member.user.id),
      isBot: Boolean(member.user.is_bot),
      firstName: member.user.first_name ?? null,
      lastName: member.user.last_name ?? null,
      username: member.user.username ?? null,
    },
    customTitle: member.custom_title ?? null,
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramChatAdmins(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { chatId: string },
  fetchImpl: typeof fetch = fetch,
) {
  const { chat, isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  if (chat.type === "private") {
    throw forbidden("getChatAdministrators is only supported for groups and supergroups", {
      code: "telegram_admins_group_only",
    });
  }
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const admins = await telegramBotApiCall<TelegramChatMemberInfo[]>(
    authority.botToken,
    "getChatAdministrators",
    { chat_id: args.chatId },
    fetchImpl,
  );

  return {
    chatId: args.chatId,
    administrators: admins.map((a) => ({
      status: a.status,
      customTitle: a.custom_title ?? null,
      user: {
        id: String(a.user.id),
        isBot: Boolean(a.user.is_bot),
        firstName: a.user.first_name ?? null,
        lastName: a.user.last_name ?? null,
        username: a.user.username ?? null,
      },
    })),
    sourceTrust: "untrusted" as const,
  };
}

type AdmittedMessage = {
  id: string;
  direction: "inbound" | "outbound";
  chatId: string;
  messageThreadId: number | null;
  providerMessageId: string | null;
  authorId: string | null;
  text: string;
  createdAt: string;
};

async function loadAdmittedMessages(
  db: Db,
  authority: TelegramTaskAuthority,
  chatId: string,
  opts?: { messageThreadId?: number; oldest?: string; latest?: string },
): Promise<AdmittedMessage[]> {
  const convs = await db
    .select()
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.companyId, authority.endpoint.companyId),
        eq(chatConversations.endpointId, authority.endpoint.id),
        eq(chatConversations.externalConversationId, chatId),
      ),
    );
  const filteredConvs = opts?.messageThreadId
    ? convs.filter((c) => c.externalThreadId === String(opts.messageThreadId))
    : convs;
  if (filteredConvs.length === 0) return [];

  const convIds = filteredConvs.map((c) => c.id);
  const convById = new Map(filteredConvs.map((c) => [c.id, c]));

  const [deliveries, publications] = await Promise.all([
    db
      .select()
      .from(chatDeliveries)
      .where(
        and(
          eq(chatDeliveries.companyId, authority.endpoint.companyId),
          eq(chatDeliveries.endpointId, authority.endpoint.id),
          inArray(chatDeliveries.conversationId, convIds),
        ),
      )
      .orderBy(desc(chatDeliveries.createdAt)),
    db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.companyId, authority.endpoint.companyId),
          eq(chatPublications.endpointId, authority.endpoint.id),
          inArray(chatPublications.conversationId, convIds),
          eq(chatPublications.state, "published"),
        ),
      )
      .orderBy(desc(chatPublications.createdAt)),
  ]);

  const issueIds = [
    ...new Set(
      filteredConvs
        .map((c) => c.issueId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const comments =
    issueIds.length > 0
      ? await db
          .select()
          .from(issueComments)
          .where(
            and(
              eq(issueComments.companyId, authority.endpoint.companyId),
              inArray(issueComments.issueId, issueIds),
            ),
          )
      : [];
  const commentById = new Map(comments.map((c) => [c.id, c]));
  const commentsByIssueId = new Map<string, Array<(typeof comments)[number]>>();
  for (const c of comments) {
    const list = commentsByIssueId.get(c.issueId) ?? [];
    list.push(c);
    commentsByIssueId.set(c.issueId, list);
  }

  const messages: AdmittedMessage[] = [];
  for (const d of deliveries) {
    const conv = d.conversationId ? convById.get(d.conversationId) : undefined;
    const issueCommentList = conv?.issueId
      ? commentsByIssueId.get(conv.issueId) ?? []
      : [];
    const matchedComment = issueCommentList[0];
    const text = matchedComment?.body || "";
    if (!text) continue;
    const threadId =
      conv?.externalThreadId && /^[1-9][0-9]*$/.test(conv.externalThreadId)
        ? Number(conv.externalThreadId)
        : null;
    messages.push({
      id: d.id,
      direction: "inbound",
      chatId,
      messageThreadId: threadId,
      providerMessageId: d.providerEventId,
      authorId: d.principalId,
      text,
      createdAt: d.createdAt.toISOString(),
    });
  }

  for (const p of publications) {
    const conv = convById.get(p.conversationId);
    const text =
      (typeof p.payload.text === "string" ? p.payload.text : "") ||
      (p.commentId ? commentById.get(p.commentId)?.body ?? "" : "");
    if (!text) continue;
    const threadId =
      conv?.externalThreadId && /^[1-9][0-9]*$/.test(conv.externalThreadId)
        ? Number(conv.externalThreadId)
        : null;
    messages.push({
      id: p.id,
      direction: "outbound",
      chatId,
      messageThreadId: threadId,
      providerMessageId: p.providerMessageId,
      authorId: authority.botUserId,
      text,
      createdAt: (p.publishedAt ?? p.createdAt).toISOString(),
    });
  }

  const oldestMs = opts?.oldest ? Date.parse(opts.oldest) : null;
  const latestMs = opts?.latest ? Date.parse(opts.latest) : null;

  return messages
    .filter((m) => {
      const ts = Date.parse(m.createdAt);
      if (oldestMs !== null && ts < oldestMs) return false;
      if (latestMs !== null && ts > latestMs) return false;
      return true;
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export async function executeTelegramHistory(
  db: Db,
  authority: TelegramTaskAuthority,
  args: {
    chatId: string;
    messageThreadId?: number;
    oldest?: string;
    latest?: string;
    cursor?: string;
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch,
) {
  const { isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const limit = args.limit ?? 25;
  const offset = args.cursor ? Math.max(0, Number.parseInt(args.cursor, 10) || 0) : 0;
  const all = await loadAdmittedMessages(db, authority, args.chatId, {
    messageThreadId: args.messageThreadId,
    oldest: args.oldest,
    latest: args.latest,
  });

  const slice = all.slice(offset, offset + limit);
  const nextCursor = offset + limit < all.length ? String(offset + limit) : null;

  return {
    chatId: args.chatId,
    messageThreadId: args.messageThreadId ?? null,
    messages: slice,
    nextCursor,
    coverage:
      "Telegram Bot API does not provide arbitrary chat history; only Paperclip-admitted messages (deliveries and published bot replies) are stored and returned.",
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramSearch(
  db: Db,
  authority: TelegramTaskAuthority,
  args: {
    chatIds: string[];
    query?: string;
    fromUserId?: string;
    oldest?: string;
    latest?: string;
    cursor?: string;
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch,
) {
  const perChatLimit = args.limit ?? 20;
  const queryLower = args.query?.toLowerCase();
  const results: Array<{
    chatId: string;
    scannedCount: number;
    matches: AdmittedMessage[];
  }> = [];

  for (const chatId of args.chatIds) {
    const { isPrivateSource } = await verifyTelegramChatMembership(
      authority,
      chatId,
      fetchImpl,
    );
    await enforceAndRecordTelegramPrivateSource(db, authority, chatId, isPrivateSource);

    const all = await loadAdmittedMessages(db, authority, chatId, {
      oldest: args.oldest,
      latest: args.latest,
    });
    const matched = all.filter((m) => {
      if (args.fromUserId && m.authorId !== args.fromUserId) return false;
      if (queryLower && !m.text.toLowerCase().includes(queryLower)) return false;
      return true;
    });
    results.push({
      chatId,
      scannedCount: all.length,
      matches: matched.slice(0, perChatLimit),
    });
  }

  return {
    results,
    coverage:
      "Bounded search over Paperclip-admitted Telegram transcripts only (up to 5 chats, <=20 matches per chat). Telegram Bot API has no arbitrary history search; results are not exhaustive.",
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramFile(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { attachmentId: string },
) {
  const [row] = await db
    .select({
      attachment: issueAttachments,
      asset: assets,
    })
    .from(issueAttachments)
    .innerJoin(
      assets,
      and(
        eq(assets.id, issueAttachments.assetId),
        eq(assets.companyId, authority.endpoint.companyId),
      ),
    )
    .where(
      and(
        eq(issueAttachments.id, args.attachmentId),
        eq(issueAttachments.companyId, authority.endpoint.companyId),
        eq(issueAttachments.issueId, authority.issueId),
      ),
    )
    .limit(1);

  if (!row) {
    throw notFound("Attachment not found on this task");
  }

  const contentType = row.asset.contentType;
  const byteSize = row.asset.byteSize;
  const filename = row.asset.originalFilename ?? "attachment";

  if (!isUtf8TextContentType(contentType) || byteSize > MAX_INLINE_TEXT_BYTES) {
    return {
      attachmentId: row.attachment.id,
      filename,
      contentType,
      byteSize,
      content: null,
      limitation:
        byteSize > MAX_INLINE_TEXT_BYTES
          ? `Metadata only: file exceeds ${MAX_INLINE_TEXT_BYTES} bytes inline UTF-8 limit; do not claim to have read its contents.`
          : `Metadata only: binary content type (${contentType}) cannot be inlined as UTF-8 text; do not claim to have read its contents.`,
      sourceTrust: "untrusted" as const,
    };
  }

  const storage = getStorageService();
  const obj = await storage.getObject(authority.endpoint.companyId, row.asset.objectKey);
  const chunks: Buffer[] = [];
  for await (const chunk of obj.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const content = Buffer.concat(chunks).toString("utf8");

  return {
    attachmentId: row.attachment.id,
    filename,
    contentType,
    byteSize,
    content,
    limitation: null,
    sourceTrust: "untrusted" as const,
  };
}
