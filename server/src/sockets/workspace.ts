import { Server, Socket } from "socket.io";
import { Workspace, WorkspaceDocument } from "../models/Workspace";
import { activityPage, logActivity, shouldLogEdit } from "../services/activity";
import { chatPage, saveChatMessage } from "../services/chat";
import { memberDetails } from "../services/members";
import { can, canEditFilter, roleOf } from "../auth/permissions";
import { ChatAck, PresenceUpdatePayload, UpdateAck, WorkspaceSyncPayload } from "../types/events";
import { presenceJoin, presenceLeave, presenceUpdateCursor } from "./presence";
import { runExclusive } from "./lock";
import { tokenBucket } from "./rateLimit";
import {
  isEditId,
  isObjectId,
  isValidChatText,
  isValidContent,
  isValidCursor
} from "../utils/validation";
import { lifecycle } from "../lifecycle";
import { logger } from "../logger";
import { metrics } from "../metrics";

type Ack = (response: unknown) => void;

/** How many applied edit ids each workspace remembers for resolving lost acks. */
const RECENT_EDITS_KEPT = 20;

/**
 * Wraps an async socket handler so a thrown error (bad input, DB hiccup) is
 * logged and reported to the client instead of becoming an unhandled promise
 * rejection that would take the whole process down.
 */
function safeHandler(
  socket: Socket,
  event: string,
  handler: (payload: unknown, ack?: Ack) => Promise<void> | void
) {
  socket.on(event, async (payload: unknown, maybeAck?: unknown) => {
    const ack = typeof maybeAck === "function" ? (maybeAck as Ack) : undefined;
    try {
      await handler(payload, ack);
    } catch (err) {
      logger.error({ err, event, userId: socket.user?.id }, "Socket handler failed");
      ack?.({ ok: false, reason: "error" });
    }
  });
}

/** Extracts a valid workspaceId from an untrusted payload. */
function readWorkspaceId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { workspaceId } = payload as { workspaceId?: unknown };
  return isObjectId(workspaceId) ? workspaceId : null;
}

/** Everything a client needs after joining (or rejoining) a workspace. */
async function buildSync(
  workspace: WorkspaceDocument,
  userId: string,
  pendingEditId: string | null = null
): Promise<WorkspaceSyncPayload> {
  const [{ activity, nextCursor }, chat, members] = await Promise.all([
    activityPage({ workspaceId: workspace._id }, 25),
    chatPage({ workspaceId: workspace._id }, 30),
    memberDetails(workspace)
  ]);

  return {
    workspaceId: workspace.id,
    role: roleOf(userId, workspace)!,
    members,
    content: workspace.content,
    version: workspace.version,
    updatedAt: workspace.updatedAt.toISOString(),
    ...(pendingEditId
      ? {
          pendingEditId,
          pendingEditApplied: (workspace.recentEdits ?? []).some((e) => e.editId === pendingEditId)
        }
      : {}),
    activity,
    activityCursor: nextCursor,
    chat: chat.messages,
    chatCursor: chat.nextCursor
  };
}

export default function workspaceSocket(io: Server, socket: Socket) {
  socket.data.userId = socket.user.id;

  // Per-connection limits, far above what the real client sends (it batches
  // edits and sends one at a time, and throttles cursors to 20/s).
  const allowJoin = tokenBucket(1, 5);
  const allowUpdate = tokenBucket(10, 20);
  const allowCursor = tokenBucket(30, 30);
  const allowChat = tokenBucket(2, 8);

  safeHandler(socket, "workspace:join", async (payload) => {
    // While shutting down, the connection is about to close; the client rejoins elsewhere.
    if (lifecycle.isShuttingDown() || !allowJoin()) return;
    const workspaceId = readWorkspaceId(payload);
    if (!workspaceId) return;
    const rawPending = (payload as { pendingEditId?: unknown }).pendingEditId;
    const pendingEditId = isEditId(rawPending) ? rawPending : null;

    // Queued behind any edit already received for this workspace, so the sync
    // below reflects it (and pendingEditApplied is accurate).
    await runExclusive(workspaceId, async () => {
      if (!socket.connected) return;

      const workspace = await Workspace.findById(workspaceId);
      if (!workspace || !can(roleOf(socket.user.id, workspace), "workspace:read")) {
        socket.emit("workspace:removed", { workspaceId });
        return;
      }
      // The socket may have gone away while we were querying.
      if (!socket.connected) return;

      const firstJoin = !socket.rooms.has(workspaceId);
      socket.join(workspaceId);

      const users = presenceJoin(workspaceId, socket.id, {
        id: socket.user.id,
        name: socket.user.name
      });
      const presencePayload: PresenceUpdatePayload = { workspaceId, users };
      io.to(workspaceId).emit("presence:update", presencePayload);

      if (firstJoin) {
        await logActivity({
          workspaceId: workspace._id,
          userId: socket.user.id,
          userName: socket.user.name,
          action: "presence:joined"
        });
      }

      socket.emit("workspace:sync", await buildSync(workspace, socket.user.id, pendingEditId));
    });
  });

  safeHandler(socket, "workspace:update", async (payload, ack) => {
    // Known not applied, so the client can simply retry (here or on the next server).
    const reply = (response: UpdateAck) => {
      metrics.inc("syncspace_doc_edits_total", {
        outcome: response.ok ? "applied" : response.reason
      });
      ack?.(response);
    };
    if (lifecycle.isShuttingDown()) {
      reply({ ok: false, reason: "unavailable" });
      return;
    }
    if (!allowUpdate()) {
      reply({ ok: false, reason: "rate_limited" });
      return;
    }
    const workspaceId = readWorkspaceId(payload);
    const { content, version, editId } = (payload ?? {}) as {
      content?: unknown;
      version?: unknown;
      editId?: unknown;
    };
    if (
      !workspaceId ||
      !isValidContent(content) ||
      !Number.isInteger(version) ||
      (editId !== undefined && !isEditId(editId))
    ) {
      reply({ ok: false, reason: "invalid" });
      return;
    }

    const userId = socket.user.id;
    const baseVersion = version as number;

    const applied = await runExclusive(workspaceId, async () => {
      // Atomic compare-and-set: only applies if the client edited the latest
      // version AND (at this very moment) has a role that may edit. Two
      // concurrent writers cannot both win, even across several server
      // instances, and an edit cannot slip in after a demotion to viewer.
      const updated = await Workspace.findOneAndUpdate(
        {
          _id: workspaceId,
          version: baseVersion,
          ...canEditFilter(userId)
        },
        {
          $set: { content },
          $inc: { version: 1 },
          ...(editId
            ? {
                $push: {
                  recentEdits: {
                    $each: [{ editId, version: baseVersion + 1 }],
                    $slice: -RECENT_EDITS_KEPT
                  }
                }
              }
            : {})
        },
        { new: true }
      );

      if (!updated) {
        const current = await Workspace.findById(workspaceId);
        const role = current ? roleOf(userId, current) : null;
        if (!current || !can(role, "workspace:read")) {
          reply({ ok: false, reason: "forbidden" });
          return null;
        }
        if (!can(role, "document:edit")) {
          reply({ ok: false, reason: "read_only" });
          return null;
        }
        // Stale version: hand back the latest state so the client can rebase.
        if (ack) {
          reply({
            ok: false,
            reason: "conflict",
            content: current.content,
            version: current.version
          });
        } else {
          socket.emit("workspace:sync", await buildSync(current, userId));
        }
        return null;
      }

      reply({ ok: true, version: updated.version });

      // The sender already has this content; only others need it.
      socket.to(workspaceId).emit("workspace:update", {
        workspaceId,
        content: updated.content,
        version: updated.version,
        userId
      });
      return updated;
    });

    if (applied && shouldLogEdit(workspaceId, userId)) {
      await logActivity({
        workspaceId: applied._id,
        userId,
        userName: socket.user.name,
        action: "workspace:updated",
        metadata: { version: applied.version }
      });
    }
  });

  safeHandler(socket, "chat:send", async (payload, ack) => {
    const reply = (response: ChatAck) => {
      metrics.inc("syncspace_chat_messages_total", {
        outcome: response.ok ? "stored" : response.reason
      });
      ack?.(response);
    };
    if (lifecycle.isShuttingDown()) {
      reply({ ok: false, reason: "unavailable" });
      return;
    }
    if (!allowChat()) {
      reply({ ok: false, reason: "rate_limited" });
      return;
    }
    const workspaceId = readWorkspaceId(payload);
    const { text, clientId } = (payload ?? {}) as { text?: unknown; clientId?: unknown };
    if (!workspaceId || !isValidChatText(text) || !isEditId(clientId)) {
      reply({ ok: false, reason: "invalid" });
      return;
    }
    // Only sockets that passed the access check in workspace:join are in the
    // room; the role is checked again because it may have changed since.
    if (!socket.rooms.has(workspaceId)) {
      reply({ ok: false, reason: "forbidden" });
      return;
    }
    const workspace = await Workspace.findById(workspaceId).select("ownerId members viewers");
    if (!workspace || !can(roleOf(socket.user.id, workspace), "chat:send")) {
      reply({ ok: false, reason: "forbidden" });
      return;
    }

    const { message, created } = await saveChatMessage({
      workspaceId,
      userId: socket.user.id,
      userName: socket.user.name,
      text: text.trim(),
      clientId
    });
    reply({ ok: true, message });
    // A retry of a message that was already stored was already broadcast.
    if (created) socket.to(workspaceId).emit("chat:message", { workspaceId, message });
  });

  safeHandler(socket, "cursor:update", (payload) => {
    if (!allowCursor()) return;
    const workspaceId = readWorkspaceId(payload);
    const cursor = (payload as { cursor?: unknown } | null)?.cursor ?? null;
    // Only sockets that passed the membership check in workspace:join are in the room.
    if (!workspaceId || !socket.rooms.has(workspaceId) || !isValidCursor(cursor)) return;

    presenceUpdateCursor(workspaceId, socket.id, cursor);
    socket.to(workspaceId).emit("cursor:update", { userId: socket.user.id, cursor });
  });

  safeHandler(socket, "workspace:leave", async (payload) => {
    const workspaceId = readWorkspaceId(payload);
    if (!workspaceId || !socket.rooms.has(workspaceId)) return;

    socket.leave(workspaceId);

    const users = presenceLeave(workspaceId, socket.id);
    const presencePayload: PresenceUpdatePayload = { workspaceId, users };
    io.to(workspaceId).emit("presence:update", presencePayload);

    await logActivity({
      workspaceId,
      userId: socket.user.id,
      userName: socket.user.name,
      action: "presence:left"
    });
  });

  socket.on("disconnecting", () => {
    const rooms = Array.from(socket.rooms).filter((room) => room !== socket.id);
    for (const workspaceId of rooms) {
      const users = presenceLeave(workspaceId, socket.id);
      const presencePayload: PresenceUpdatePayload = { workspaceId, users };
      socket.to(workspaceId).emit("presence:update", presencePayload);
    }
  });
}
