import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatSession,
  mergeMessages,
  MAX_CHAT_LENGTH,
  type ChatAck,
  type ChatState
} from "./chatSession";
import type { ChatMessage } from "../types";

type Sent = {
  message: { clientId: string; text: string };
  done: (err: Error | null, ack?: ChatAck) => void;
};

let seq = 0;
function msg(text: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  seq += 1;
  return {
    id: `m${String(seq).padStart(4, "0")}`,
    workspaceId: "w",
    userId: "other",
    userName: "Other",
    text,
    clientId: `remote-${seq}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
    ...overrides
  };
}

function setup() {
  let ids = 0;
  const sent: Sent[] = [];
  let state: ChatState = { messages: [], pending: [], olderCursor: null };
  const chat = new ChatSession(
    { send: (message, done) => sent.push({ message, done }) },
    (s) => {
      state = s;
    },
    { selfId: "me", retryDelayMs: 1000, createId: () => `c${++ids}` }
  );
  const confirm = (s: Sent): ChatMessage =>
    msg(s.message.text, { userId: "me", userName: "Me", clientId: s.message.clientId });
  return {
    chat,
    sent,
    confirm,
    get state() {
      return state;
    },
    texts: () => state.messages.map((m) => m.text)
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("mergeMessages", () => {
  it("keeps messages oldest first without duplicates", () => {
    const a = msg("a");
    const b = msg("b");
    const c = msg("c");
    expect(mergeMessages([b, a], [c, b]).map((m) => m.text)).toEqual(["a", "b", "c"]);
  });
});

describe("ChatSession", () => {
  it("shows a message as sending, then confirmed on ack", () => {
    const t = setup();
    t.chat.load([], null);
    expect(t.chat.send("  hello  ")).toBeNull();
    expect(t.state.pending).toEqual([{ clientId: "c1", text: "hello", status: "sending" }]);
    expect(t.sent[0].message).toEqual({ clientId: "c1", text: "hello" });

    t.sent[0].done(null, { ok: true, message: t.confirm(t.sent[0]) });
    expect(t.state.pending).toEqual([]);
    expect(t.texts()).toEqual(["hello"]);
  });

  it("rejects blank and over-long messages without sending", () => {
    const t = setup();
    t.chat.load([], null);
    expect(t.chat.send("   ")).toMatch(/Type a message/);
    expect(t.chat.send("x".repeat(MAX_CHAT_LENGTH + 1))).toMatch(/at most/);
    expect(t.sent).toHaveLength(0);
    expect(t.state.pending).toHaveLength(0);
  });

  it("loads history newest-first from the server and shows it oldest first", () => {
    const t = setup();
    const [a, b, c] = [msg("a"), msg("b"), msg("c")];
    t.chat.load([c, b, a], "cursor-1");
    expect(t.texts()).toEqual(["a", "b", "c"]);
    expect(t.state.olderCursor).toBe("cursor-1");

    const older = [msg("older-2", { createdAt: "2025-12-31T00:00:02.000Z" })];
    t.chat.addOlder(older, null);
    expect(t.texts()).toEqual(["older-2", "a", "b", "c"]);
    expect(t.state.olderCursor).toBeNull();
  });

  it("adds messages from others as they arrive", () => {
    const t = setup();
    t.chat.load([], null);
    const m = msg("hi");
    t.chat.receive(m);
    t.chat.receive(m); // duplicates are ignored
    expect(t.texts()).toEqual(["hi"]);
  });

  it("waits for the sync before sending, then sends what was queued", () => {
    const t = setup();
    t.chat.send("early");
    expect(t.sent).toHaveLength(0);
    expect(t.state.pending[0].status).toBe("sending");
    t.chat.load([], null);
    expect(t.sent.map((s) => s.message.text)).toEqual(["early"]);
  });

  it("resends with the same id after a timeout, so the server can dedupe", () => {
    const t = setup();
    t.chat.load([], null);
    t.chat.send("hello");
    t.sent[0].done(new Error("operation has timed out"));
    expect(t.state.pending[0].status).toBe("sending");
    vi.advanceTimersByTime(999);
    expect(t.sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(t.sent[1].message).toEqual({ clientId: "c1", text: "hello" });
  });

  it("retries later when the server is busy or restarting", () => {
    for (const reason of ["rate_limited", "unavailable"] as const) {
      const t = setup();
      t.chat.load([], null);
      t.chat.send("x");
      t.sent[0].done(null, { ok: false, reason });
      vi.advanceTimersByTime(1000);
      expect(t.sent).toHaveLength(2);
      expect(t.sent[1].message.clientId).toBe(t.sent[0].message.clientId);
    }
  });

  it("settles a message whose ack was lost when the next sync contains it", () => {
    const t = setup();
    t.chat.load([], null);
    t.chat.send("did it land?");
    const first = t.sent[0];
    t.chat.disconnected();
    first.done(new Error("socket has been disconnected")); // ignored: old connection

    t.chat.load([t.confirm(first)], null);
    expect(t.state.pending).toEqual([]);
    expect(t.texts()).toEqual(["did it land?"]);
    expect(t.sent).toHaveLength(1); // not resent
  });

  it("resends after reconnecting when the message did not land", () => {
    const t = setup();
    t.chat.load([], null);
    t.chat.send("again");
    t.chat.disconnected();
    t.chat.load([], null);
    expect(t.sent.map((s) => s.message.clientId)).toEqual(["c1", "c1"]);
    // A late ack from the first connection is ignored; the second one settles it.
    t.sent[0].done(null, { ok: true, message: t.confirm(t.sent[0]) });
    t.sent[1].done(null, { ok: true, message: t.confirm(t.sent[1]) });
    expect(t.state.pending).toEqual([]);
  });

  it("marks hard failures and lets the user retry or discard", () => {
    const t = setup();
    t.chat.load([], null);
    t.chat.send("nope");
    t.sent[0].done(null, { ok: false, reason: "forbidden" });
    expect(t.state.pending[0]).toMatchObject({ status: "failed", error: expect.any(String) });
    vi.advanceTimersByTime(5000);
    expect(t.sent).toHaveLength(1); // no automatic retry

    t.chat.retry("c1");
    expect(t.sent).toHaveLength(2);
    t.sent[1].done(null, { ok: false, reason: "invalid" });
    t.chat.discard("c1");
    expect(t.state.pending).toEqual([]);
  });

  it("does not settle its pending message with someone else's message of the same id", () => {
    const t = setup();
    t.chat.load([], null);
    t.chat.send("mine");
    t.chat.receive(msg("theirs", { clientId: "c1", userId: "other" }));
    expect(t.state.pending).toHaveLength(1);
  });

  it("starts from the latest page when a long disconnect would leave a gap", () => {
    const t = setup();
    const old = msg("old");
    t.chat.load([old], null);
    t.chat.disconnected();
    const first = msg("new 1");
    const second = msg("new 2");
    t.chat.load([second, first], "more-in-between"); // newest first, as the server sends
    expect(t.texts()).toEqual(["new 1", "new 2"]);
    expect(t.texts()).not.toContain("old");
    expect(t.state.olderCursor).toBe("more-in-between");
  });

  it("stops after dispose", () => {
    const t = setup();
    t.chat.load([], null);
    t.chat.dispose();
    expect(t.chat.send("x")).toMatch(/closed/);
    expect(t.sent).toHaveLength(0);
  });
});
