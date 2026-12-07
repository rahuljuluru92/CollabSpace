export type User = {
  id: string;
  name: string;
  email: string;
};

/** Your access level in a workspace (see server/src/auth/permissions.ts). */
export type Role = "owner" | "editor" | "viewer";
/** Roles the owner can give to others. */
export type AssignableRole = Exclude<Role, "owner">;

export type Member = {
  id: string;
  name: string;
  email: string;
  role: Role;
};

/** Dashboard entry. */
export type WorkspaceSummary = {
  id: string;
  name: string;
  ownerId: string;
  members: string[];
  /** The signed-in user's role. */
  role: Role;
  /** First few hundred characters of the document. */
  preview: string;
  version: number;
  updatedAt: string;
};

/** Full workspace, as returned by GET /api/workspaces/:id. */
export type Workspace = Omit<WorkspaceSummary, "preview"> & {
  content: string;
};

export type ActivityLog = {
  id: string;
  action: string;
  userId: string;
  userName: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type PresenceUser = {
  id: string;
  name: string;
  color?: string;
  cursor?: { x: number; y: number } | null;
};

export type ChatMessage = {
  id: string;
  workspaceId: string;
  userId: string;
  userName: string;
  text: string;
  /** Id the sender's client chose; lets a retried send be matched to its message. */
  clientId: string;
  createdAt: string;
};
