import { Types } from "mongoose";
import { User } from "../models/User";
import { Workspace } from "../models/Workspace";
import { Role, roleOf, RoleSource } from "../auth/permissions";
import { getIo } from "../sockets/registry";

export type MemberDto = { id: string; name: string; email: string; role: Role };

const ROLE_ORDER: Record<Role, number> = { owner: 0, editor: 1, viewer: 2 };

/** Everyone in the workspace with their role: owner first, then by name. */
export async function memberDetails(workspace: RoleSource): Promise<MemberDto[]> {
  const ids = workspace.members.map((m) => new Types.ObjectId(m.toString()));
  const users = await User.find({ _id: { $in: ids } })
    .select("name email")
    .lean<{ _id: Types.ObjectId; name: string; email: string }[]>();
  return users
    .map((u) => {
      const id = u._id.toString();
      return { id, name: u.name, email: u.email, role: roleOf(id, workspace) ?? "viewer" };
    })
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.name.localeCompare(b.name));
}

/**
 * Pushes the current member list (with roles) to everyone in the workspace,
 * so each client sees role changes at once and switches its own editor
 * between editable and read-only.
 */
export async function broadcastMembers(workspaceId: string) {
  const io = getIo();
  if (!io) return;
  const workspace = await Workspace.findById(workspaceId).select("ownerId members viewers");
  if (!workspace) return;
  const members = await memberDetails(workspace);
  io.to(workspaceId).emit("workspace:members", { workspaceId, members });
}
