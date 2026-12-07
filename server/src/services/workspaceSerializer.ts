import { Types } from "mongoose";
import { roleOf } from "../auth/permissions";

/** Characters of content shown on the dashboard instead of the full document. */
export const PREVIEW_LENGTH = 280;

type WorkspaceLike = {
  _id: Types.ObjectId;
  name: string;
  ownerId: Types.ObjectId;
  members: Types.ObjectId[];
  viewers?: Types.ObjectId[];
  content: string;
  version: number;
  updatedAt: Date;
};

type ActivityLike = {
  _id: Types.ObjectId;
  action: string;
  userId: Types.ObjectId;
  userName?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
};

/** Full workspace, including its content, as seen by `userId` (their `role` included). */
export function serializeWorkspace(ws: WorkspaceLike, userId: string) {
  return {
    id: ws._id.toString(),
    name: ws.name,
    ownerId: ws.ownerId.toString(),
    members: ws.members.map((m) => m.toString()),
    role: roleOf(userId, ws),
    content: ws.content,
    version: ws.version,
    updatedAt: ws.updatedAt.toISOString()
  };
}

/** Dashboard entry: a short preview instead of the whole document. */
export function serializeWorkspaceSummary(
  ws: Omit<WorkspaceLike, "content"> & { preview?: string; content?: string },
  userId: string
) {
  return {
    id: ws._id.toString(),
    name: ws.name,
    ownerId: ws.ownerId.toString(),
    members: ws.members.map((m) => m.toString()),
    role: roleOf(userId, ws),
    preview: ws.preview ?? (ws.content ?? "").slice(0, PREVIEW_LENGTH),
    version: ws.version,
    updatedAt: ws.updatedAt.toISOString()
  };
}

export function serializeActivity(log: ActivityLike) {
  return {
    id: log._id.toString(),
    action: log.action,
    userId: log.userId.toString(),
    userName: log.userName ?? null,
    metadata: (log.metadata ?? {}) as Record<string, unknown>,
    createdAt: log.createdAt.toISOString()
  };
}
