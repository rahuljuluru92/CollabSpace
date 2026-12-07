import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import {
  api,
  joinWorkspace,
  notReceived,
  once,
  registerUser,
  startTestServer,
  TestContext,
  tokenFor,
  workspaceWith
} from "./helpers";

let ctx: TestContext;

before(async () => {
  ctx = await startTestServer();
});
after(async () => {
  await ctx.close();
});

/** Owner, an editor, a viewer and an outsider, with one shared workspace. */
async function team() {
  const owner = await registerUser(ctx, "Owner");
  const editor = await registerUser(ctx, "Editor");
  const viewer = await registerUser(ctx, "Viewer");
  const outsider = await registerUser(ctx, "Outsider");
  const workspaceId = await workspaceWith(ctx, owner, [
    { user: editor.user, role: "editor" },
    { user: viewer.user, role: "viewer" }
  ]);
  return { owner, editor, viewer, outsider, workspaceId };
}

describe("authentication on every route", () => {
  it("rejects missing, malformed, wrongly signed and expired tokens on every protected route", async () => {
    const owner = await registerUser(ctx, "Owner");
    const id = await workspaceWith(ctx, owner);
    const userId = new Types.ObjectId().toString();
    const routes: [string, string][] = [
      ["GET", "/api/workspaces"],
      ["POST", "/api/workspaces"],
      ["GET", `/api/workspaces/${id}`],
      ["DELETE", `/api/workspaces/${id}`],
      ["GET", `/api/workspaces/${id}/activity`],
      ["GET", `/api/workspaces/${id}/messages`],
      ["GET", `/api/workspaces/${id}/members`],
      ["POST", `/api/workspaces/${id}/invite`],
      ["PATCH", `/api/workspaces/${id}/members/${userId}`],
      ["DELETE", `/api/workspaces/${id}/members/${userId}`]
    ];
    const expired = tokenFor(owner.user, "Owner", -60);
    const forged = owner.token.slice(0, -4) + "AAAA";
    for (const [method, path] of routes) {
      for (const token of [undefined, "garbage", forged, expired]) {
        const body = method === "GET" ? undefined : {};
        const res = await api(ctx, path, { method, token, body });
        assert.equal(res.status, 401, `${method} ${path} with ${token ?? "no token"}`);
      }
    }
  });
});

describe("workspace roles over REST", () => {
  it("reports each person's role", async () => {
    const { owner, editor, viewer, outsider, workspaceId } = await team();
    for (const [who, role] of [
      [owner, "owner"],
      [editor, "editor"],
      [viewer, "viewer"]
    ] as const) {
      const res = await api(ctx, `/api/workspaces/${workspaceId}`, { token: who.token });
      assert.equal(res.status, 200);
      assert.equal(res.body.workspace.role, role);
      const list = await api(ctx, "/api/workspaces", { token: who.token });
      assert.equal(list.body.workspaces.find((w: any) => w.id === workspaceId).role, role);
    }
    const denied = await api(ctx, `/api/workspaces/${workspaceId}`, { token: outsider.token });
    assert.equal(denied.status, 403);

    const members = await api(ctx, `/api/workspaces/${workspaceId}/members`, {
      token: viewer.token
    });
    assert.equal(members.status, 200);
    assert.deepEqual(
      members.body.members.map((m: any) => [m.name, m.role]),
      [
        ["Owner", "owner"],
        ["Editor", "editor"],
        ["Viewer", "viewer"]
      ]
    );
  });

  it("lets only the owner invite, change roles and remove members", async () => {
    const { owner, editor, viewer, outsider, workspaceId } = await team();
    const base = `/api/workspaces/${workspaceId}`;
    const newcomer = await registerUser(ctx, "Newcomer");

    // Editors and viewers can't manage members.
    for (const who of [editor, viewer, outsider]) {
      const invite = await api(ctx, `${base}/invite`, {
        method: "POST",
        token: who.token,
        body: { email: newcomer.user.email }
      });
      assert.equal(invite.status, 403);
      const promote = await api(ctx, `${base}/members/${viewer.user.id}`, {
        method: "PATCH",
        token: who.token,
        body: { role: "editor" }
      });
      assert.equal(promote.status, 403);
      const kick = await api(ctx, `${base}/members/${editor.user.id}`, {
        method: "DELETE",
        token: who.token
      });
      assert.equal(kick.status, 403);
    }

    // Owner invites as viewer, promotes, demotes, removes.
    const invited = await api(ctx, `${base}/invite`, {
      method: "POST",
      token: owner.token,
      body: { email: newcomer.user.email, role: "viewer" }
    });
    assert.equal(invited.status, 200);
    assert.equal(invited.body.member.role, "viewer");
    const asNewcomer = () => api(ctx, base, { token: newcomer.token });
    assert.equal((await asNewcomer()).body.workspace.role, "viewer");

    const promoted = await api(ctx, `${base}/members/${newcomer.user.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "editor" }
    });
    assert.equal(promoted.status, 200);
    assert.equal((await asNewcomer()).body.workspace.role, "editor");

    const removed = await api(ctx, `${base}/members/${newcomer.user.id}`, {
      method: "DELETE",
      token: owner.token
    });
    assert.equal(removed.status, 200);
    assert.equal((await asNewcomer()).status, 403);

    // Removed members are not "found" any more.
    const again = await api(ctx, `${base}/members/${newcomer.user.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "viewer" }
    });
    assert.equal(again.status, 404);

    const activity = await api(ctx, `${base}/activity`, { token: owner.token });
    const actions = activity.body.activity.map((a: any) => a.action);
    assert.ok(actions.includes("member:role_changed"));
    assert.ok(actions.includes("member:removed"));
  });

  it("validates roles and protects the owner", async () => {
    const { owner, editor, workspaceId } = await team();
    const base = `/api/workspaces/${workspaceId}`;
    for (const role of ["owner", "admin", "", { $ne: 1 }]) {
      const res = await api(ctx, `${base}/members/${editor.user.id}`, {
        method: "PATCH",
        token: owner.token,
        body: { role }
      });
      assert.equal(res.status, 400, JSON.stringify(role));
      const invite = await api(ctx, `${base}/invite`, {
        method: "POST",
        token: owner.token,
        body: { email: editor.user.email, role }
      });
      assert.equal(invite.status, 400, JSON.stringify(role));
    }
    const demoteOwner = await api(ctx, `${base}/members/${owner.user.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "viewer" }
    });
    assert.equal(demoteOwner.status, 400);
    const removeOwner = await api(ctx, `${base}/members/${owner.user.id}`, {
      method: "DELETE",
      token: owner.token
    });
    assert.equal(removeOwner.status, 400);
    const badId = await api(ctx, `${base}/members/not-an-id`, {
      method: "DELETE",
      token: owner.token
    });
    assert.equal(badId.status, 404);
  });

  it("lets editors and viewers leave but only the owner delete", async () => {
    const { owner, editor, viewer, outsider, workspaceId } = await team();
    const base = `/api/workspaces/${workspaceId}`;
    assert.equal((await api(ctx, base, { method: "DELETE", token: outsider.token })).status, 403);
    for (const who of [editor, viewer]) {
      const res = await api(ctx, base, { method: "DELETE", token: who.token });
      assert.equal(res.body.message, "Left workspace");
      assert.equal((await api(ctx, base, { token: who.token })).status, 403);
    }
    const deleted = await api(ctx, base, { method: "DELETE", token: owner.token });
    assert.equal(deleted.body.message, "Workspace deleted");
  });
});

describe("workspace roles over Socket.IO", () => {
  it("lets viewers watch, chat and point, but not edit", async () => {
    const { owner, viewer, workspaceId } = await team();
    const o = await joinWorkspace(ctx, owner.token, workspaceId);
    const v = await joinWorkspace(ctx, viewer.token, workspaceId);
    assert.equal(v.sync.role, "viewer");
    assert.equal(o.sync.role, "owner");
    assert.equal(v.sync.members.length, 3);

    const denied = await v.socket.timeout(2000).emitWithAck("workspace:update", {
      workspaceId,
      content: "viewer was here",
      version: 1
    });
    assert.deepEqual(denied, { ok: false, reason: "read_only" });

    // The owner's edits still reach the viewer.
    const seen = once(v.socket, "workspace:update");
    const ok = await o.socket
      .timeout(2000)
      .emitWithAck("workspace:update", { workspaceId, content: "owner text", version: 1 });
    assert.deepEqual(ok, { ok: true, version: 2 });
    assert.equal((await seen).content, "owner text");

    const cursor = once(o.socket, "cursor:update");
    v.socket.emit("cursor:update", { workspaceId, cursor: { x: 3, y: 4 } });
    assert.deepEqual((await cursor).cursor, { x: 3, y: 4 });

    const chat = await v.socket
      .timeout(2000)
      .emitWithAck("chat:send", { workspaceId, text: "looks good", clientId: "v-1" });
    assert.equal(chat.ok, true);

    const ws = await api(ctx, `/api/workspaces/${workspaceId}`, { token: owner.token });
    assert.equal(ws.body.workspace.content, "owner text");
    o.socket.disconnect();
    v.socket.disconnect();
  });

  it("applies a role change to a connected user immediately", async () => {
    const { owner, editor, workspaceId } = await team();
    const o = await joinWorkspace(ctx, owner.token, workspaceId);
    const e = await joinWorkspace(ctx, editor.token, workspaceId);
    assert.equal(e.sync.role, "editor");
    const edit = (content: string, version: number) =>
      e.socket.timeout(2000).emitWithAck("workspace:update", { workspaceId, content, version });

    assert.deepEqual(await edit("v2", 1), { ok: true, version: 2 });

    // Demote: everyone in the room is told, and the next edit is refused.
    const notice = once(e.socket, "workspace:members");
    const demoted = await api(ctx, `/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "viewer" }
    });
    assert.equal(demoted.status, 200);
    const { members } = await notice;
    assert.equal(members.find((m: any) => m.id === editor.user.id).role, "viewer");
    assert.deepEqual(await edit("v3", 2), { ok: false, reason: "read_only" });

    // Promote again: editing works without reconnecting.
    await api(ctx, `/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "editor" }
    });
    assert.deepEqual(await edit("v3", 2), { ok: true, version: 3 });
    o.socket.disconnect();
    e.socket.disconnect();
  });

  it("never applies an edit that races with a demotion after the demotion", async () => {
    const { owner, editor, workspaceId } = await team();
    const e = await joinWorkspace(ctx, editor.token, workspaceId);
    const results = await Promise.all([
      e.socket
        .timeout(2000)
        .emitWithAck("workspace:update", { workspaceId, content: "race", version: 1 }),
      api(ctx, `/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
        method: "PATCH",
        token: owner.token,
        body: { role: "viewer" }
      })
    ]);
    const ack = results[0];
    const ws = await api(ctx, `/api/workspaces/${workspaceId}`, { token: owner.token });
    // Either the edit landed before the demotion, or it was refused: never half of each.
    if (ack.ok) assert.equal(ws.body.workspace.content, "race");
    else {
      assert.equal(ack.reason, "read_only");
      assert.equal(ws.body.workspace.content, "");
    }
    e.socket.disconnect();
  });

  it("disconnects a removed member from the workspace at once", async () => {
    const { owner, editor, workspaceId } = await team();
    const o = await joinWorkspace(ctx, owner.token, workspaceId);
    const e = await joinWorkspace(ctx, editor.token, workspaceId);

    const removed = once(e.socket, "workspace:removed");
    await api(ctx, `/api/workspaces/${workspaceId}/members/${editor.user.id}`, {
      method: "DELETE",
      token: owner.token
    });
    await removed;

    const edit = await e.socket
      .timeout(2000)
      .emitWithAck("workspace:update", { workspaceId, content: "after removal", version: 1 });
    assert.deepEqual(edit, { ok: false, reason: "forbidden" });
    const chat = await e.socket
      .timeout(2000)
      .emitWithAck("chat:send", { workspaceId, text: "hello?", clientId: "late-1" });
    assert.deepEqual(chat, { ok: false, reason: "forbidden" });
    const noCursor = notReceived(o.socket, "cursor:update");
    e.socket.emit("cursor:update", { workspaceId, cursor: { x: 1, y: 1 } });
    assert.equal(await noCursor, true);

    const refused = once(e.socket, "workspace:removed");
    e.socket.emit("workspace:join", { workspaceId });
    await refused;
    o.socket.disconnect();
    e.socket.disconnect();
  });
});
