/**
 * Workspace-level role-based access control.
 *
 * Every authorization decision in the REST controllers and the socket
 * handlers goes through `can(role, permission)`, so this table is the single
 * place that says who may do what.
 *
 * Roles are stored on the workspace itself:
 *   - owner:  `ownerId` (also listed in `members`)
 *   - viewer: in `members` and in `viewers`
 *   - editor: in `members` but not in `viewers`
 * Storing them this way lets MongoDB check the role inside the same atomic
 * update that applies an edit (see `canEditFilter`).
 */

export const ROLES = ["owner", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

/** Roles the owner can give to other members. */
export const ASSIGNABLE_ROLES = ["editor", "viewer"] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

const PERMISSIONS = {
  /** Open the workspace, read the document, presence, activity and members. */
  "workspace:read": ["owner", "editor", "viewer"],
  /** Change the document. */
  "document:edit": ["owner", "editor"],
  /** Read and post chat messages. */
  "chat:read": ["owner", "editor", "viewer"],
  "chat:send": ["owner", "editor", "viewer"],
  /** Invite people, change their role, remove them. */
  "members:manage": ["owner"],
  /** Delete the whole workspace. */
  "workspace:delete": ["owner"],
  /** Leave a workspace someone else owns. */
  "workspace:leave": ["editor", "viewer"]
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role | null | undefined, permission: Permission): boolean {
  return !!role && (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export function isAssignableRole(value: unknown): value is AssignableRole {
  return typeof value === "string" && (ASSIGNABLE_ROLES as readonly string[]).includes(value);
}

type Id = { toString(): string };
export type RoleSource = { ownerId: Id; members: Id[]; viewers?: Id[] | null };

/** The user's role in the workspace, or null if they are not a member. */
export function roleOf(userId: string, workspace: RoleSource): Role | null {
  if (workspace.ownerId.toString() === userId) return "owner";
  if (!workspace.members.some((m) => m.toString() === userId)) return null;
  return (workspace.viewers ?? []).some((v) => v.toString() === userId) ? "viewer" : "editor";
}

/**
 * MongoDB filter matching only workspaces where `userId` may edit the
 * document. Used inside the edit's compare-and-set, so a role change and an
 * edit can never race: the edit either sees the old role or the new one.
 */
export function canEditFilter(userId: string) {
  return { $or: [{ ownerId: userId }, { members: userId, viewers: { $ne: userId } }] };
}

/** MongoDB filter matching workspaces the user can read. */
export function canReadFilter(userId: string) {
  return { $or: [{ ownerId: userId }, { members: userId }] };
}
