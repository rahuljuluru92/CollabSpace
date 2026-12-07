import { Types } from "mongoose";
import { ChatMessage, ChatMessageDocument } from "../models/ChatMessage";
import { encodeCursor } from "../utils/pagination";
import { isDuplicateKeyError } from "../utils/validation";

export type ChatMessageDto = {
  id: string;
  workspaceId: string;
  userId: string;
  userName: string;
  text: string;
  clientId: string;
  createdAt: string;
};

type ChatLike = Pick<
  ChatMessageDocument,
  "_id" | "workspaceId" | "userId" | "userName" | "text" | "clientId" | "createdAt"
>;

export function serializeChatMessage(m: ChatLike): ChatMessageDto {
  return {
    id: m._id.toString(),
    workspaceId: m.workspaceId.toString(),
    userId: m.userId.toString(),
    userName: m.userName,
    text: m.text,
    clientId: m.clientId,
    createdAt: m.createdAt.toISOString()
  };
}

/** One page of chat, newest first, plus a cursor for the next (older) page. */
export async function chatPage(
  filter: Record<string, unknown>,
  limit: number
): Promise<{ messages: ChatMessageDto[]; nextCursor: string | null }> {
  const rows = await ChatMessage.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean<ChatLike[]>();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    messages: page.map(serializeChatMessage),
    nextCursor:
      rows.length > limit && last ? encodeCursor(last.createdAt, last._id.toString()) : null
  };
}

/**
 * Stores a message. Sending the same `clientId` twice (a retry after a lost
 * ack) returns the original message with `created: false` instead of storing
 * a duplicate.
 */
export async function saveChatMessage(params: {
  workspaceId: string;
  userId: string;
  userName: string;
  text: string;
  clientId: string;
}): Promise<{ message: ChatMessageDto; created: boolean }> {
  try {
    const doc = await ChatMessage.create(params);
    return { message: serializeChatMessage(doc), created: true };
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const existing = await ChatMessage.findOne({
      workspaceId: new Types.ObjectId(params.workspaceId),
      userId: new Types.ObjectId(params.userId),
      clientId: params.clientId
    }).lean<ChatLike>();
    if (!existing) throw err;
    return { message: serializeChatMessage(existing), created: false };
  }
}
