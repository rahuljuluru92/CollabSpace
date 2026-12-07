import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  api,
  connectSocket,
  joinWorkspace,
  notReceived,
  once,
  registerUser,
  startTestServer,
  TestContext,
  workspaceWith
} from "./helpers";
import { ChatMessage } from "../src/models/ChatMessage";
import { lifecycle } from "../src/lifecycle";

let ctx: TestContext;

before(async () => {
  ctx = await startTestServer();
});
after(async () => {
  await ctx.close();
});

async function pair() {
  const owner = await registerUser(ctx, "Alice");
  const member = await registerUser(ctx, "Bob");
  const outsider = await registerUser(ctx, "Mallory");
  const workspaceId = await workspaceWith(ctx, owner, [{ user: member.user, role: "editor" }]);
  return { owner, member, outsider, workspaceId };
}

describe("live chat", () => {
  it("delivers a message to everyone else in the workspace and stores it", async () => {
    const { owner, member, workspaceId } = await pair();
    const a = await joinWorkspace(ctx, owner.token, workspaceId);
    const b = await joinWorkspace(ctx, member.token, workspaceId);
    assert.deepEqual(a.sync.chat, []);

    const received = once(b.socket, "chat:message");
    const noEcho = notReceived(a.socket, "chat:message");
    const ack = await a.socket
      .timeout(2000)
      .emitWithAck("chat:send", { workspaceId, text: "  Hi Bob!  ", clientId: "c-1" });
    assert.equal(ack.ok, true);
    assert.equal(ack.message.text, "Hi Bob!"); // trimmed
    assert.equal(ack.message.userName, "Alice");
    assert.equal(ack.message.userId, owner.user.id);
    assert.equal(ack.message.clientId, "c-1");

    const { message } = await received;
    assert.deepEqual(message, ack.message);
    assert.equal(await noEcho, true); // the sender has it from the ack

    // Someone joining later gets it in the sync.
    const late = await joinWorkspace(ctx, member.token, workspaceId);
    assert.equal(late.sync.chat[0].text, "Hi Bob!");
    a.socket.disconnect();
    b.socket.disconnect();
    late.socket.disconnect();
  });

  it("does not duplicate a message when the client retries after a lost ack", async () => {
    const { owner, member, workspaceId } = await pair();
    const a = await joinWorkspace(ctx, owner.token, workspaceId);
    const b = await joinWorkspace(ctx, member.token, workspaceId);

    const broadcasts: string[] = [];
    b.socket.on("chat:message", ({ message }: { message: { id: string } }) =>
      broadcasts.push(message.id)
    );
    const first = await a.socket
      .timeout(2000)
      .emitWithAck("chat:send", { workspaceId, text: "once", clientId: "retry-1" });
    const retry = await a.socket
      .timeout(2000)
      .emitWithAck("chat:send", { workspaceId, text: "once", clientId: "retry-1" });
    assert.equal(retry.ok, true);
    assert.equal(retry.message.id, first.message.id);
    assert.equal(await ChatMessage.countDocuments({ workspaceId, clientId: "retry-1" }), 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(broadcasts, [first.message.id]); // broadcast once, not on the retry
    a.socket.disconnect();
    b.socket.disconnect();
  });

  it("rejects invalid messages", async () => {
    const { owner, workspaceId } = await pair();
    const a = await joinWorkspace(ctx, owner.token, workspaceId);
    const send = (payload: unknown) => a.socket.timeout(2000).emitWithAck("chat:send", payload);
    for (const payload of [
      { workspaceId, text: "   ", clientId: "x1" },
      { workspaceId, text: "x".repeat(2001), clientId: "x2" },
      { workspaceId, text: 42, clientId: "x3" },
      { workspaceId, text: "hi", clientId: "bad id!" },
      { workspaceId, text: "hi" },
      { workspaceId: "nope", text: "hi", clientId: "x4" },
      null
    ]) {
      assert.deepEqual(
        await send(payload),
        { ok: false, reason: "invalid" },
        JSON.stringify(payload)
      );
    }
    assert.equal(await ChatMessage.countDocuments({ workspaceId }), 0);
    a.socket.disconnect();
  });

  it("refuses outsiders and sockets that have not joined", async () => {
    const { owner, outsider, workspaceId } = await pair();
    const a = await joinWorkspace(ctx, owner.token, workspaceId);

    const x = await connectSocket(ctx, outsider.token);
    const refused = once(x, "workspace:removed");
    x.emit("workspace:join", { workspaceId });
    await refused;
    const noLeak = notReceived(a.socket, "chat:message");
    const denied = await x
      .timeout(2000)
      .emitWithAck("chat:send", { workspaceId, text: "let me in", clientId: "m-1" });
    assert.deepEqual(denied, { ok: false, reason: "forbidden" });
    assert.equal(await noLeak, true);

    // Even a member must join first.
    const notJoined = await connectSocket(ctx, owner.token);
    const early = await notJoined
      .timeout(2000)
      .emitWithAck("chat:send", { workspaceId, text: "early", clientId: "e-1" });
    assert.deepEqual(early, { ok: false, reason: "forbidden" });

    const history = await api(ctx, `/api/workspaces/${workspaceId}/messages`, {
      token: outsider.token
    });
    assert.equal(history.status, 403);
    assert.equal(await ChatMessage.countDocuments({ workspaceId }), 0);
    a.socket.disconnect();
    x.disconnect();
    notJoined.disconnect();
  });

  it("rate-limits a client that floods the chat", async () => {
    const { owner, workspaceId } = await pair();
    const a = await joinWorkspace(ctx, owner.token, workspaceId);
    const acks = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        a.socket
          .timeout(5000)
          .emitWithAck("chat:send", { workspaceId, text: `spam ${i}`, clientId: `s-${i}` })
      )
    );
    const stored = acks.filter((x) => x.ok).length;
    const limited = acks.filter((x) => !x.ok && x.reason === "rate_limited").length;
    assert.ok(limited >= 10, `expected most to be rate-limited, got ${limited}`);
    assert.equal(stored + limited, 20);
    assert.equal(await ChatMessage.countDocuments({ workspaceId }), stored);
    a.socket.disconnect();
  });

  it("refuses messages while shutting down, so clients can retry", async () => {
    const { owner, workspaceId } = await pair();
    const a = await joinWorkspace(ctx, owner.token, workspaceId);
    lifecycle.beginShutdown();
    try {
      const ack = await a.socket
        .timeout(2000)
        .emitWithAck("chat:send", { workspaceId, text: "bye", clientId: "late-1" });
      assert.deepEqual(ack, { ok: false, reason: "unavailable" });
    } finally {
      lifecycle.reset();
    }
    a.socket.disconnect();
  });

  it("pages through history newest first and deletes it with the workspace", async () => {
    const { owner, workspaceId } = await pair();
    const a = await joinWorkspace(ctx, owner.token, workspaceId);
    for (let i = 1; i <= 5; i++) {
      const ack = await a.socket
        .timeout(2000)
        .emitWithAck("chat:send", { workspaceId, text: `m${i}`, clientId: `p-${i}` });
      assert.equal(ack.ok, true);
    }
    const base = `/api/workspaces/${workspaceId}/messages`;
    const first = await api(ctx, `${base}?limit=2`, { token: owner.token });
    assert.deepEqual(
      first.body.messages.map((m: any) => m.text),
      ["m5", "m4"]
    );
    const second = await api(ctx, `${base}?limit=2&before=${first.body.nextCursor}`, {
      token: owner.token
    });
    assert.deepEqual(
      second.body.messages.map((m: any) => m.text),
      ["m3", "m2"]
    );
    const third = await api(ctx, `${base}?limit=2&before=${second.body.nextCursor}`, {
      token: owner.token
    });
    assert.deepEqual(
      third.body.messages.map((m: any) => m.text),
      ["m1"]
    );
    assert.equal(third.body.nextCursor, null);
    assert.equal((await api(ctx, `${base}?before=zzz`, { token: owner.token })).status, 400);

    await api(ctx, `/api/workspaces/${workspaceId}`, { method: "DELETE", token: owner.token });
    assert.equal(await ChatMessage.countDocuments({ workspaceId }), 0);
    a.socket.disconnect();
  });
});
