import type { Role } from "../auth/permissions";
import type { ChatMessageDto } from "../services/chat";
import type { MemberDto } from "../services/members";

export interface WorkspaceJoinPayload {
  workspaceId: string;
  /** An edit this client sent but never got an ack for (e.g. the connection dropped). */
  pendingEditId?: string | null;
}

export interface WorkspaceUpdatePayload {
  workspaceId: string;
  content: string;
  /** The version the client's text is based on. */
  version: number;
  /** Client-generated id, recorded so a lost ack can be resolved later. */
  editId?: string;
}

/** Acknowledgement sent back to the client for every workspace:update. */
export type UpdateAck =
  | { ok: true; version: number }
  | { ok: false; reason: "conflict"; content: string; version: number }
  | { ok: false; reason: "invalid" | "forbidden" | "error" }
  /** The user is a viewer: the edit was refused and must not be retried. */
  | { ok: false; reason: "read_only" }
  /** Not applied; safe to retry shortly. */
  | { ok: false; reason: "rate_limited" | "unavailable" };

export interface ChatSendPayload {
  workspaceId: string;
  text: string;
  /** Client-generated id; resending the same id never creates a duplicate. */
  clientId: string;
}

/** Acknowledgement for every chat:send. */
export type ChatAck =
  | { ok: true; message: ChatMessageDto }
  | { ok: false; reason: "invalid" | "forbidden" | "error" }
  /** Not stored; safe to retry shortly with the same clientId. */
  | { ok: false; reason: "rate_limited" | "unavailable" };

export interface CursorPayload {
  workspaceId: string;
  cursor: { x: number; y: number } | null;
}

export interface WorkspaceSyncPayload {
  workspaceId: string;
  /** The joining user's role, and everyone's, as of this sync. */
  role: Role;
  members: MemberDto[];
  content: string;
  version: number;
  updatedAt: string;
  /** Echo of the join's pendingEditId, with whether that edit was applied. */
  pendingEditId?: string;
  pendingEditApplied?: boolean;
  /** Latest activity, newest first; `activityCursor` fetches older entries via REST. */
  activity: {
    id: string;
    action: string;
    userId: string;
    userName: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
  }[];
  activityCursor: string | null;
  /** Latest chat messages, newest first; `chatCursor` fetches older ones via REST. */
  chat: ChatMessageDto[];
  chatCursor: string | null;
}

export interface PresenceUpdatePayload {
  workspaceId: string;
  users: { id: string; name: string }[];
}

export interface MembersPayload {
  workspaceId: string;
  members: MemberDto[];
}
