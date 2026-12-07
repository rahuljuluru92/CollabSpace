import { before, describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config/env";
import { isEmail, isObjectId, isValidCursor } from "../src/utils/validation";
import { presenceJoin, presenceLeave, presenceReset } from "../src/sockets/presence";
import { shouldLogEdit } from "../src/services/activity";
import { drain, runExclusive } from "../src/sockets/lock";
import { tokenBucket } from "../src/sockets/rateLimit";
import { decodeCursor, encodeCursor, parseLimit } from "../src/utils/pagination";
import { rateLimit } from "../src/middleware/rateLimit";
import type { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { Types } from "mongoose";
import {
  ASSIGNABLE_ROLES,
  ROLES,
  can,
  canEditFilter,
  isAssignableRole,
  roleOf,
  type Permission,
  type Role
} from "../src/auth/permissions";
import { isValidChatText, LIMITS } from "../src/utils/validation";
import { metrics } from "../src/metrics";
import { signUser, verifyUserSession, verifyUserToken } from "../src/utils/jwt";

describe("loadConfig", () => {
  it("rejects a bad rate-limit setting", () => {
    assert.throws(
      () =>
        loadConfig({
          MONGO_URI: "m",
          JWT_SECRET: "x",
          AUTH_RATE_LIMIT_MAX: "0"
        } as NodeJS.ProcessEnv),
      /AUTH_RATE_LIMIT_MAX/
    );
  });

  it("requires MONGO_URI and JWT_SECRET", () => {
    assert.throws(() => loadConfig({ JWT_SECRET: "x" } as NodeJS.ProcessEnv), /MONGO_URI/);
    assert.throws(() => loadConfig({ MONGO_URI: "m" } as NodeJS.ProcessEnv), /JWT_SECRET/);
  });

  it("defaults CORS to localhost in development only", () => {
    const dev = loadConfig({ MONGO_URI: "m", JWT_SECRET: "x" } as NodeJS.ProcessEnv);
    assert.ok(dev.corsOrigins.includes("http://localhost:5173"));
    assert.throws(
      () =>
        loadConfig({
          MONGO_URI: "m",
          JWT_SECRET: "x".repeat(40),
          NODE_ENV: "production"
        } as NodeJS.ProcessEnv),
      /CLIENT_ORIGIN/
    );
  });

  it("rejects weak secrets and wildcard origins in production", () => {
    const base = { MONGO_URI: "m", NODE_ENV: "production", CLIENT_ORIGIN: "https://app.example" };
    assert.throws(() => loadConfig({ ...base, JWT_SECRET: "short" } as NodeJS.ProcessEnv), /32/);
    assert.throws(
      () =>
        loadConfig({
          ...base,
          JWT_SECRET: "x".repeat(40),
          CLIENT_ORIGIN: "*"
        } as NodeJS.ProcessEnv),
      /\*/
    );
    const ok = loadConfig({
      ...base,
      JWT_SECRET: "x".repeat(40),
      CLIENT_ORIGIN: "https://a.example, https://b.example"
    } as NodeJS.ProcessEnv);
    assert.deepEqual(ok.corsOrigins, ["https://a.example", "https://b.example"]);
  });
});

describe("validation", () => {
  it("accepts only 24-char hex object ids", () => {
    assert.equal(isObjectId("507f1f77bcf86cd799439011"), true);
    assert.equal(isObjectId("x"), false);
    assert.equal(isObjectId("aaaaaaaaaaaa"), false); // 12-char strings are "valid" to mongoose
    assert.equal(isObjectId({ $gt: "" }), false);
  });

  it("checks emails and cursors", () => {
    assert.equal(isEmail("a@b.co"), true);
    assert.equal(isEmail("nope"), false);
    assert.equal(isValidCursor(null), true);
    assert.equal(isValidCursor({ x: 1, y: 2 }), true);
    assert.equal(isValidCursor({ x: "1", y: 2 }), false);
    assert.equal(isValidCursor({ x: Infinity, y: 2 }), false);
  });
});

describe("presence", () => {
  beforeEach(() => presenceReset());

  it("dedupes users with several sockets and removes them on last leave", () => {
    presenceJoin("w", "s1", { id: "u1", name: "A" });
    let users = presenceJoin("w", "s2", { id: "u1", name: "A" });
    assert.equal(users.length, 1);
    users = presenceLeave("w", "s1");
    assert.equal(users.length, 1);
    users = presenceLeave("w", "s2");
    assert.equal(users.length, 0);
  });
});

describe("shouldLogEdit", () => {
  it("logs at most once per minute per user and workspace", () => {
    const t = 1_000_000;
    assert.equal(shouldLogEdit("w-unit", "u", t), true);
    assert.equal(shouldLogEdit("w-unit", "u", t + 1000), false);
    assert.equal(shouldLogEdit("w-unit", "other", t + 1000), true);
    assert.equal(shouldLogEdit("w-unit", "u", t + 61_000), true);
  });
});

describe("runExclusive", () => {
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("runs tasks for the same key one at a time, in order, even after a failure", async () => {
    const order: string[] = [];
    const a = runExclusive("k", async () => {
      await delay(30);
      order.push("a");
    });
    const b = runExclusive("k", async () => {
      order.push("b");
    });
    const c = runExclusive("k", async () => {
      throw new Error("boom");
    });
    const d = runExclusive("k", async () => {
      order.push("d");
      return 42;
    });
    await a;
    await b;
    await assert.rejects(c, /boom/);
    assert.equal(await d, 42);
    assert.deepEqual(order, ["a", "b", "d"]);
  });

  it("does not block other keys", async () => {
    const order: string[] = [];
    const slow = runExclusive("slow", async () => {
      await delay(30);
      order.push("slow");
    });
    const fast = runExclusive("fast", async () => {
      order.push("fast");
    });
    await Promise.all([slow, fast]);
    assert.deepEqual(order, ["fast", "slow"]);
  });
});

describe("rateLimit", () => {
  function hit(limiter: ReturnType<typeof rateLimit>, ip: string) {
    let status = 200;
    let passed = false;
    const res = {
      setHeader() {},
      status(code: number) {
        status = code;
        return { json() {} };
      }
    } as unknown as Response;
    limiter({ ip } as Request, res, () => {
      passed = true;
    });
    return passed ? 200 : status;
  }

  it("returns 429 after the limit, per IP", () => {
    const limiter = rateLimit({ windowMs: 60_000, max: 2 });
    assert.deepEqual(
      [hit(limiter, "1.1.1.1"), hit(limiter, "1.1.1.1"), hit(limiter, "1.1.1.1")],
      [200, 200, 429]
    );
    assert.equal(hit(limiter, "2.2.2.2"), 200);
  });
});

describe("drain", () => {
  it("waits for every queued task", async () => {
    let done = 0;
    for (const key of ["a", "b", "a"]) {
      void runExclusive(`drain-${key}`, async () => {
        await new Promise((r) => setTimeout(r, 20));
        done += 1;
      });
    }
    await drain();
    assert.equal(done, 3);
  });
});

describe("tokenBucket", () => {
  it("allows a burst, then refills over time", () => {
    let now = 0;
    const allow = tokenBucket(10, 3, () => now);
    assert.deepEqual([allow(), allow(), allow(), allow()], [true, true, true, false]);
    now += 100; // 0.1s at 10/s = one token
    assert.equal(allow(), true);
    assert.equal(allow(), false);
    now += 10_000; // never more than the burst
    assert.deepEqual([allow(), allow(), allow(), allow()], [true, true, true, false]);
  });
});

describe("pagination", () => {
  it("parses limits with a fallback and a cap", () => {
    assert.equal(parseLimit(undefined, 25, 100), 25);
    assert.equal(parseLimit("10", 25, 100), 10);
    assert.equal(parseLimit("1000", 25, 100), 100);
    assert.equal(parseLimit("-1", 25, 100), 25);
    assert.equal(parseLimit(["5"], 25, 100), 25);
  });

  it("round-trips cursors and rejects garbage", () => {
    const at = new Date("2026-01-02T03:04:05.678Z");
    const id = "507f1f77bcf86cd799439011";
    assert.deepEqual(decodeCursor(encodeCursor(at, id)), { at, id });
    assert.equal(decodeCursor("nonsense"), null);
    assert.equal(decodeCursor(""), null);
    assert.equal(decodeCursor(["x"]), null);
    assert.equal(
      decodeCursor(Buffer.from("abc:507f1f77bcf86cd799439011").toString("base64url")),
      null
    );
  });
});

describe("permissions (RBAC matrix)", () => {
  const expected: Record<Permission, Role[]> = {
    "workspace:read": ["owner", "editor", "viewer"],
    "document:edit": ["owner", "editor"],
    "chat:read": ["owner", "editor", "viewer"],
    "chat:send": ["owner", "editor", "viewer"],
    "members:manage": ["owner"],
    "workspace:delete": ["owner"],
    "workspace:leave": ["editor", "viewer"]
  };

  it("grants exactly the expected permissions to each role", () => {
    for (const [permission, allowed] of Object.entries(expected) as [Permission, Role[]][]) {
      for (const role of ROLES) {
        assert.equal(can(role, permission), allowed.includes(role), `${role} ${permission}`);
      }
    }
  });

  it("grants nothing to non-members", () => {
    for (const permission of Object.keys(expected) as Permission[]) {
      assert.equal(can(null, permission), false);
      assert.equal(can(undefined, permission), false);
    }
  });

  it("derives roles from the workspace document", () => {
    const owner = new Types.ObjectId();
    const editor = new Types.ObjectId();
    const viewer = new Types.ObjectId();
    const ws = { ownerId: owner, members: [owner, editor, viewer], viewers: [viewer] };
    assert.equal(roleOf(owner.toString(), ws), "owner");
    assert.equal(roleOf(editor.toString(), ws), "editor");
    assert.equal(roleOf(viewer.toString(), ws), "viewer");
    assert.equal(roleOf(new Types.ObjectId().toString(), ws), null);
    // Older documents have no `viewers` field: their members are editors.
    assert.equal(roleOf(editor.toString(), { ownerId: owner, members: [owner, editor] }), "editor");
    // A stale `viewers` entry without membership grants nothing.
    const stale = new Types.ObjectId();
    assert.equal(roleOf(stale.toString(), { ...ws, viewers: [viewer, stale] }), null);
  });

  it("only lets the owner hand out editor and viewer", () => {
    assert.deepEqual([...ASSIGNABLE_ROLES], ["editor", "viewer"]);
    assert.equal(isAssignableRole("viewer"), true);
    assert.equal(isAssignableRole("owner"), false);
    assert.equal(isAssignableRole({ $ne: 1 }), false);
  });

  it("builds an atomic edit filter that excludes viewers", () => {
    assert.deepEqual(canEditFilter("u1"), {
      $or: [{ ownerId: "u1" }, { members: "u1", viewers: { $ne: "u1" } }]
    });
  });
});

describe("chat validation", () => {
  it("accepts non-blank messages up to the limit", () => {
    assert.equal(isValidChatText("hi"), true);
    assert.equal(isValidChatText("  padded  "), true);
    assert.equal(isValidChatText("x".repeat(LIMITS.chatMessageMax)), true);
    assert.equal(isValidChatText("x".repeat(LIMITS.chatMessageMax + 1)), false);
    assert.equal(isValidChatText("   \n\t "), false);
    assert.equal(isValidChatText(""), false);
    assert.equal(isValidChatText(42), false);
    assert.equal(isValidChatText({ $gt: "" }), false);
  });
});

describe("metrics", () => {
  beforeEach(() => metrics.reset());

  it("counts by label and renders the Prometheus text format", () => {
    metrics.inc("syncspace_mongo_writes_total", { collection: "workspaces", op: "findAndModify" });
    metrics.inc("syncspace_mongo_writes_total", { op: "findAndModify", collection: "workspaces" });
    metrics.inc("syncspace_doc_edits_total", { outcome: "applied" }, 3);
    assert.equal(
      metrics.get("syncspace_mongo_writes_total", {
        collection: "workspaces",
        op: "findAndModify"
      }),
      2
    );
    const text = metrics.render();
    assert.match(text, /# TYPE syncspace_mongo_writes_total counter/);
    assert.match(
      text,
      /syncspace_mongo_writes_total\{collection="workspaces",op="findAndModify"\} 2/
    );
    assert.match(text, /syncspace_doc_edits_total\{outcome="applied"\} 3/);
    assert.match(text, /syncspace_socket_connections 0/);
  });
});

describe("jwt sessions", () => {
  before(() => {
    process.env.JWT_SECRET = "unit-secret";
  });

  it("returns the user and when the token expires", () => {
    const token = signUser({ id: "u1", name: "A", email: "a@b.co" });
    const session = verifyUserSession(token);
    assert.ok(session);
    assert.deepEqual(session.user, { id: "u1", name: "A", email: "a@b.co" });
    const sevenDays = 7 * 24 * 3600 * 1000;
    assert.ok(Math.abs(session.expiresAt - (Date.now() + sevenDays)) < 5000);
  });

  it("rejects expired, unsigned, wrongly signed and exp-less tokens", () => {
    const payload = { id: "u1", name: "A", email: "a@b.co" };
    const expired = jwt.sign(payload, "unit-secret", { algorithm: "HS256", expiresIn: -10 });
    const otherKey = jwt.sign(payload, "other", { algorithm: "HS256", expiresIn: 60 });
    const noExp = jwt.sign(payload, "unit-secret", { algorithm: "HS256" });
    const none = jwt.sign(payload, "", { algorithm: "none" });
    for (const token of [expired, otherKey, noExp, none, "garbage"]) {
      assert.equal(verifyUserToken(token), null);
    }
  });
});

describe("loadConfig: metrics", () => {
  it("leaves /metrics off by default and rejects short tokens", () => {
    const base = { MONGO_URI: "m", JWT_SECRET: "x" };
    assert.equal(loadConfig(base as NodeJS.ProcessEnv).metricsToken, null);
    assert.throws(
      () => loadConfig({ ...base, METRICS_TOKEN: "short" } as NodeJS.ProcessEnv),
      /METRICS_TOKEN/
    );
    const on = loadConfig({ ...base, METRICS_TOKEN: "x".repeat(20) } as NodeJS.ProcessEnv);
    assert.equal(on.metricsToken, "x".repeat(20));
  });
});
