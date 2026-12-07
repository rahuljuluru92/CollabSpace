import { Request, Response } from "express";
import { Types } from "mongoose";
import { Workspace, WorkspaceDocument } from "../models/Workspace";
import { User } from "../models/User";
import { ActivityLog } from "../models/ActivityLog";
import { ChatMessage } from "../models/ChatMessage";
import { activityPage, logActivity } from "../services/activity";
import { chatPage } from "../services/chat";
import { broadcastMembers, memberDetails } from "../services/members";
import {
  PREVIEW_LENGTH,
  serializeWorkspace,
  serializeWorkspaceSummary
} from "../services/workspaceSerializer";
import { can, isAssignableRole, Permission, Role, roleOf } from "../auth/permissions";
import { evictFromWorkspace } from "../sockets/registry";
import {
  LIMITS,
  isEmail,
  isNonEmptyString,
  isObjectId,
  isValidContent,
  normalizeEmail
} from "../utils/validation";
import { afterCursor, decodeCursor, encodeCursor, parseLimit } from "../utils/pagination";

/**
 * Loads the workspace in `req.params.id` and checks that the signed-in user
 * has `permission` in it. Sends 404/403 and returns null otherwise.
 */
async function authorize(
  req: Request,
  res: Response,
  permission: Permission,
  fields = "ownerId members viewers"
): Promise<{ workspace: WorkspaceDocument; role: Role } | null> {
  const workspace = await Workspace.findById(req.params.id).select(fields);
  if (!workspace) {
    res.status(404).json({ error: "Workspace not found" });
    return null;
  }
  const role = roleOf(req.user!.id, workspace);
  if (!can(role, permission)) {
    res.status(403).json({ error: role ? "Your role does not allow this" : "Forbidden" });
    return null;
  }
  return { workspace, role: role! };
}

/** Reads ?before= (or ?cursor=) and ?limit=; sends 400 and returns undefined if invalid. */
function readPage(req: Request, res: Response, param: "before" | "cursor", fallback: number) {
  const limit = parseLimit(req.query.limit, fallback, 100);
  const raw = req.query[param];
  if (raw === undefined) return { limit, cursor: null };
  const cursor = decodeCursor(raw);
  if (!cursor) {
    res.status(400).json({ error: "Invalid cursor" });
    return undefined;
  }
  return { limit, cursor };
}

/** GET /api/workspaces?limit=&cursor= : newest first, with a cursor for the next page. */
export async function listWorkspaces(req: Request, res: Response) {
  const userId = req.user!.id;
  const page = readPage(req, res, "cursor", 30);
  if (!page) return;
  const { limit, cursor } = page;

  // The owner is always in `members`, so this covers owned and shared workspaces.
  const match: Record<string, unknown> = { members: new Types.ObjectId(userId) };
  if (cursor) {
    // Aggregation does not cast types, so the _id must be an ObjectId here.
    match.$or = [
      { updatedAt: { $lt: cursor.at } },
      { updatedAt: cursor.at, _id: { $lt: new Types.ObjectId(cursor.id) } }
    ];
  }

  const rows = await Workspace.aggregate<{
    _id: Types.ObjectId;
    name: string;
    ownerId: Types.ObjectId;
    members: Types.ObjectId[];
    viewers?: Types.ObjectId[];
    version: number;
    updatedAt: Date;
    preview: string;
  }>([
    { $match: match },
    { $sort: { updatedAt: -1, _id: -1 } },
    { $limit: limit + 1 },
    {
      $project: {
        name: 1,
        ownerId: 1,
        members: 1,
        viewers: 1,
        version: 1,
        updatedAt: 1,
        // Only a preview: a page of 200k-character documents would be megabytes.
        preview: { $substrCP: ["$content", 0, PREVIEW_LENGTH] }
      }
    }
  ]);

  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return res.json({
    workspaces: items.map((ws) => serializeWorkspaceSummary(ws, userId)),
    nextCursor:
      rows.length > limit && last ? encodeCursor(last.updatedAt, last._id.toString()) : null
  });
}

export async function createWorkspace(req: Request, res: Response) {
  const { id: userId, name: userName } = req.user!;
  const { name, content } = (req.body ?? {}) as Record<string, unknown>;

  if (!isNonEmptyString(name, LIMITS.workspaceNameMax)) {
    return res
      .status(400)
      .json({ error: `Name is required (max ${LIMITS.workspaceNameMax} characters)` });
  }
  if (content !== undefined && !isValidContent(content)) {
    return res.status(400).json({ error: "Invalid content" });
  }

  const workspace = await Workspace.create({
    name: name.trim(),
    ownerId: userId,
    members: [userId],
    viewers: [],
    content: content ?? "",
    version: 1
  });

  await logActivity({
    workspaceId: workspace._id,
    userId,
    userName,
    action: "workspace:created"
  });

  return res.status(201).json({ workspace: serializeWorkspaceSummary(workspace, userId) });
}

/** GET /api/workspaces/:id : the full workspace (content included) and your role. */
export async function getWorkspace(req: Request, res: Response) {
  const auth = await authorize(req, res, "workspace:read", "-recentEdits");
  if (!auth) return;
  return res.json({ workspace: serializeWorkspace(auth.workspace, req.user!.id) });
}

/** GET /api/workspaces/:id/activity?before=&limit= : older activity, newest first. */
export async function listActivity(req: Request, res: Response) {
  const auth = await authorize(req, res, "workspace:read");
  if (!auth) return;
  const page = readPage(req, res, "before", 25);
  if (!page) return;

  const filter = {
    workspaceId: auth.workspace._id,
    ...(page.cursor ? afterCursor("createdAt", page.cursor) : {})
  };
  return res.json(await activityPage(filter, page.limit));
}

/** GET /api/workspaces/:id/messages?before=&limit= : older chat messages, newest first. */
export async function listMessages(req: Request, res: Response) {
  const auth = await authorize(req, res, "chat:read");
  if (!auth) return;
  const page = readPage(req, res, "before", 30);
  if (!page) return;

  const filter = {
    workspaceId: auth.workspace._id,
    ...(page.cursor ? afterCursor("createdAt", page.cursor) : {})
  };
  return res.json(await chatPage(filter, page.limit));
}

/** GET /api/workspaces/:id/members : everyone in the workspace with their role. */
export async function listMembers(req: Request, res: Response) {
  const auth = await authorize(req, res, "workspace:read");
  if (!auth) return;
  return res.json({ members: await memberDetails(auth.workspace) });
}

/** POST /api/workspaces/:id/invite { email, role? } : owner adds someone as editor (default) or viewer. */
export async function inviteMember(req: Request, res: Response) {
  const { id: userId, name: userName } = req.user!;
  const { email, role = "editor" } = (req.body ?? {}) as Record<string, unknown>;

  if (!isEmail(email)) {
    return res.status(400).json({ error: "A valid email is required" });
  }
  if (!isAssignableRole(role)) {
    return res.status(400).json({ error: 'Role must be "editor" or "viewer"' });
  }

  const auth = await authorize(req, res, "members:manage");
  if (!auth) return;
  const { workspace } = auth;

  const user = await User.findOne({ email: normalizeEmail(email) });
  if (!user) {
    return res.status(404).json({ error: "User not found" });
  }

  // Atomic: the filter only matches if the user is not a member yet, so
  // concurrent invites cannot add duplicates. (modifiedCount can't be used:
  // timestamps make every matched update bump updatedAt.)
  const result = await Workspace.updateOne(
    { _id: workspace._id, members: { $ne: user._id } },
    {
      $push: { members: user._id },
      ...(role === "viewer"
        ? { $addToSet: { viewers: user._id } }
        : { $pull: { viewers: user._id } })
    }
  );
  const added = result.matchedCount > 0;

  if (added) {
    await logActivity({
      workspaceId: workspace._id,
      userId,
      userName,
      action: "member:invited",
      metadata: { invitedUserId: user.id, invitedName: user.name, invitedEmail: user.email, role }
    });
    await broadcastMembers(workspace.id);
  }

  const current = await Workspace.findById(workspace._id).select("ownerId members viewers");
  return res.json({
    added,
    member: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: current ? roleOf(user.id, current) : role
    }
  });
}

/** PATCH /api/workspaces/:id/members/:userId { role } : owner changes a member's role. */
export async function updateMemberRole(req: Request, res: Response) {
  const { id: userId, name: userName } = req.user!;
  const targetId = req.params.userId as string;
  const { role } = (req.body ?? {}) as Record<string, unknown>;

  if (!isObjectId(targetId)) {
    return res.status(404).json({ error: "Member not found" });
  }
  if (!isAssignableRole(role)) {
    return res.status(400).json({ error: 'Role must be "editor" or "viewer"' });
  }

  const auth = await authorize(req, res, "members:manage");
  if (!auth) return;
  const { workspace } = auth;
  if (targetId === workspace.ownerId.toString()) {
    return res.status(400).json({ error: "The owner's role cannot be changed" });
  }

  const target = new Types.ObjectId(targetId);
  const result = await Workspace.updateOne(
    { _id: workspace._id, ownerId: userId, members: target },
    role === "viewer" ? { $addToSet: { viewers: target } } : { $pull: { viewers: target } }
  );
  if (result.matchedCount === 0) {
    return res.status(404).json({ error: "Member not found" });
  }

  const user = await User.findById(target).select("name email");
  await logActivity({
    workspaceId: workspace._id,
    userId,
    userName,
    action: "member:role_changed",
    metadata: { targetUserId: targetId, targetName: user?.name, role }
  });
  await broadcastMembers(workspace.id);

  return res.json({
    member: { id: targetId, name: user?.name ?? "", email: user?.email ?? "", role }
  });
}

/** DELETE /api/workspaces/:id/members/:userId : owner removes a member. */
export async function removeMember(req: Request, res: Response) {
  const { id: userId, name: userName } = req.user!;
  const targetId = req.params.userId as string;
  if (!isObjectId(targetId)) {
    return res.status(404).json({ error: "Member not found" });
  }

  const auth = await authorize(req, res, "members:manage");
  if (!auth) return;
  const { workspace } = auth;
  if (targetId === workspace.ownerId.toString()) {
    return res.status(400).json({ error: "The owner cannot be removed" });
  }

  const target = new Types.ObjectId(targetId);
  const result = await Workspace.updateOne(
    { _id: workspace._id, ownerId: userId, members: target },
    { $pull: { members: target, viewers: target } }
  );
  if (result.matchedCount === 0) {
    return res.status(404).json({ error: "Member not found" });
  }

  const user = await User.findById(target).select("name");
  await evictFromWorkspace(workspace.id, targetId);
  await logActivity({
    workspaceId: workspace._id,
    userId,
    userName,
    action: "member:removed",
    metadata: { targetUserId: targetId, targetName: user?.name }
  });
  await broadcastMembers(workspace.id);

  return res.json({ success: true });
}

/** DELETE /api/workspaces/:id : the owner deletes the workspace; anyone else leaves it. */
export async function deleteWorkspace(req: Request, res: Response) {
  const { id: userId, name: userName } = req.user!;
  const workspaceId = req.params.id as string;

  const workspace = await Workspace.findById(workspaceId).select("ownerId members viewers");
  if (!workspace) {
    return res.status(404).json({ error: "Workspace not found" });
  }
  const role = roleOf(userId, workspace);

  if (can(role, "workspace:delete")) {
    await Workspace.deleteOne({ _id: workspace._id });
    await ActivityLog.deleteMany({ workspaceId: workspace._id });
    await ChatMessage.deleteMany({ workspaceId: workspace._id });
    await evictFromWorkspace(workspaceId);
    return res.json({ success: true, message: "Workspace deleted" });
  }

  if (can(role, "workspace:leave")) {
    // The filter only matches while they are still a member.
    const result = await Workspace.updateOne(
      { _id: workspace._id, members: userId },
      { $pull: { members: userId, viewers: userId } }
    );
    if (result.matchedCount > 0) {
      await evictFromWorkspace(workspaceId, userId);
      await logActivity({
        workspaceId: workspace._id,
        userId,
        userName,
        action: "member:left"
      });
      await broadcastMembers(workspaceId);
      return res.json({ success: true, message: "Left workspace" });
    }
  }

  return res.status(403).json({ error: "Not authorized to delete or leave this workspace" });
}
