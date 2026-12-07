import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  api,
  connectSocket,
  joinWorkspace,
  METRICS_TOKEN,
  once,
  registerUser,
  startTestServer,
  TestContext,
  tokenFor,
  workspaceWith
} from "./helpers";
import { metrics } from "../src/metrics";

let ctx: TestContext;

before(async () => {
  ctx = await startTestServer();
});
after(async () => {
  await ctx.close();
});

/** MongoDB write commands sent so far, per collection, as counted by the driver. */
function writes(collection: string, op: string) {
  return metrics.get("syncspace_mongo_writes_total", { collection, op });
}

describe("MongoDB write volume", () => {
  it("writes the document once per accepted edit and the activity log at most once a minute", async () => {
    const owner = await registerUser(ctx, "Writer");
    const workspaceId = await workspaceWith(ctx, owner);
    const { socket } = await joinWorkspace(ctx, owner.token, workspaceId);

    const docBefore = writes("workspaces", "findAndModify");
    const logBefore = writes("activitylogs", "insert");
    // 15 edits: within the per-socket burst limit (20), so none are rate-limited.
    for (let v = 1; v <= 15; v++) {
      const ack = await socket
        .timeout(2000)
        .emitWithAck("workspace:update", { workspaceId, content: `text ${v}`, version: v });
      assert.deepEqual(ack, { ok: true, version: v + 1 });
    }
    // One atomic findOneAndUpdate per edit: no read-modify-write, no extra saves.
    assert.equal(writes("workspaces", "findAndModify") - docBefore, 15);
    // Activity for those 15 edits is throttled to a single entry.
    assert.equal(writes("activitylogs", "insert") - logBefore, 1);
    socket.disconnect();
  });

  it("changes nothing for refused edits", async () => {
    const owner = await registerUser(ctx, "Owner");
    const viewer = await registerUser(ctx, "Viewer");
    const workspaceId = await workspaceWith(ctx, owner, [{ user: viewer.user, role: "viewer" }]);
    const { socket } = await joinWorkspace(ctx, viewer.token, workspaceId);

    const before = writes("activitylogs", "insert");
    const ack = await socket
      .timeout(2000)
      .emitWithAck("workspace:update", { workspaceId, content: "nope", version: 1 });
    assert.deepEqual(ack, { ok: false, reason: "read_only" });
    const invalid = await socket
      .timeout(2000)
      .emitWithAck("workspace:update", { workspaceId, content: 5, version: 1 });
    assert.deepEqual(invalid, { ok: false, reason: "invalid" });
    assert.equal(writes("activitylogs", "insert"), before);
    const ws = await api(ctx, `/api/workspaces/${workspaceId}`, { token: owner.token });
    assert.equal(ws.body.workspace.version, 1);
    socket.disconnect();
  });
});

describe("GET /metrics", () => {
  it("needs the metrics token", async () => {
    assert.equal((await fetch(`${ctx.baseUrl}/metrics`)).status, 401);
    const wrong = await fetch(`${ctx.baseUrl}/metrics`, {
      headers: { Authorization: "Bearer not-the-token" }
    });
    assert.equal(wrong.status, 401);
  });

  it("reports MongoDB writes, edits and connections in Prometheus format", async () => {
    const owner = await registerUser(ctx, "Metrics");
    const workspaceId = await workspaceWith(ctx, owner);
    const { socket } = await joinWorkspace(ctx, owner.token, workspaceId);
    await socket
      .timeout(2000)
      .emitWithAck("workspace:update", { workspaceId, content: "x", version: 1 });

    const res = await fetch(`${ctx.baseUrl}/metrics`, {
      headers: { Authorization: `Bearer ${METRICS_TOKEN}` }
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    const text = await res.text();
    assert.match(
      text,
      /syncspace_mongo_writes_total\{collection="workspaces",op="findAndModify"\} \d+/
    );
    assert.match(text, /syncspace_mongo_writes_total\{collection="users",op="insert"\} \d+/);
    assert.match(text, /syncspace_doc_edits_total\{outcome="applied"\} \d+/);
    const open = Number(/syncspace_socket_connections (\d+)/.exec(text)?.[1]);
    assert.ok(open >= 1);
    socket.disconnect();
  });
});

describe("socket sessions", () => {
  it("refuses an expired token at the handshake", async () => {
    const { user } = await registerUser(ctx, "Late");
    await assert.rejects(connectSocket(ctx, tokenFor(user, "Late", -1)), /INVALID_TOKEN/);
  });

  it("closes a connection when its token expires", async () => {
    const { user } = await registerUser(ctx, "Brief");
    const socket = await connectSocket(ctx, tokenFor(user, "Brief", 2));
    const expired = once(socket, "session:expired", 5000);
    const closed = once<string>(socket, "disconnect", 5000);
    await expired;
    assert.equal(await closed, "io server disconnect");
  });
});
