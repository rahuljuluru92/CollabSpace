import { useState } from "react";
import type { AssignableRole, Member, Role } from "../types";

type Props = {
  members: Member[];
  selfId: string;
  myRole: Role;
  /** Resolves with a status line to show. */
  onInvite: (email: string, role: AssignableRole) => Promise<string>;
  onChangeRole: (userId: string, role: AssignableRole) => Promise<void>;
  onRemove: (member: Member) => Promise<void>;
};

const ROLE_LABEL: Record<Role, string> = { owner: "Owner", editor: "Editor", viewer: "Viewer" };

export default function MembersPanel({
  members,
  selfId,
  myRole,
  onInvite,
  onChangeRole,
  onRemove
}: Props) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AssignableRole>("editor");
  const [inviting, setInviting] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isOwner = myRole === "owner";

  async function handleInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!email.trim()) return;
    setInviting(true);
    setStatus(null);
    try {
      setStatus(await onInvite(email.trim(), role));
      setEmail("");
    } catch (err) {
      setStatus((err as Error).message);
    } finally {
      setInviting(false);
    }
  }

  async function run(userId: string, action: () => Promise<void>) {
    setBusyId(userId);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="bg-white/5 border border-white/10 rounded-2xl p-6">
      <h2 className="font-display text-lg text-fog">Members</h2>
      <ul className="mt-4 grid gap-2 text-sm text-fog/80" aria-label="Members">
        {members.map((m) => (
          <li key={m.id} className="flex items-center justify-between gap-3">
            <span className="min-w-0 truncate">
              {m.name}
              {m.id === selfId && <span className="text-fog/40"> (you)</span>}
            </span>
            {isOwner && m.role !== "owner" ? (
              <span className="flex items-center gap-2 shrink-0">
                <select
                  aria-label={`Role for ${m.name}`}
                  className="h-8 rounded-md bg-white/10 border border-white/10 px-2 text-fog text-xs"
                  value={m.role}
                  disabled={busyId === m.id}
                  onChange={(event) =>
                    run(m.id, () => onChangeRole(m.id, event.target.value as AssignableRole))
                  }
                >
                  <option value="editor">Editor</option>
                  <option value="viewer">Viewer</option>
                </select>
                <button
                  type="button"
                  className="text-xs text-coral/80 hover:text-coral disabled:opacity-50"
                  aria-label={`Remove ${m.name}`}
                  disabled={busyId === m.id}
                  onClick={() => {
                    if (window.confirm(`Remove ${m.name} from this workspace?`)) {
                      void run(m.id, () => onRemove(m));
                    }
                  }}
                >
                  Remove
                </button>
              </span>
            ) : (
              <span className="text-xs uppercase tracking-[0.2em] text-fog/50 shrink-0">
                {ROLE_LABEL[m.role]}
              </span>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-3 text-sm text-coral">
          {error}
        </p>
      )}

      {isOwner ? (
        <form className="mt-5 grid gap-3" onSubmit={handleInvite}>
          <label className="grid gap-2 text-sm text-fog/80">
            Email
            <input
              type="email"
              className="h-11 rounded-lg bg-white/10 border border-white/10 px-4 text-fog focus:outline-none focus:ring-2 focus:ring-neon/40"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </label>
          <label className="grid gap-2 text-sm text-fog/80">
            Invite as
            <select
              className="h-11 rounded-lg bg-white/10 border border-white/10 px-3 text-fog"
              value={role}
              onChange={(event) => setRole(event.target.value as AssignableRole)}
            >
              <option value="editor">Editor (can edit)</option>
              <option value="viewer">Viewer (read-only)</option>
            </select>
          </label>
          <button
            className="h-11 rounded-lg bg-neon text-ink font-semibold hover:brightness-110 transition"
            disabled={inviting}
            type="submit"
          >
            {inviting ? "Inviting..." : "Invite"}
          </button>
          {status && (
            <p className="text-sm text-fog/70" role="status">
              {status}
            </p>
          )}
        </form>
      ) : (
        <p className="mt-4 text-sm text-fog/60">Only the workspace owner can manage members.</p>
      )}
    </div>
  );
}
