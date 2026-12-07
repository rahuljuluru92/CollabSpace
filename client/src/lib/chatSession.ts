import type { ChatMessage } from "../types";

/** Mirrors the server's limit (characters, after trimming). */
export const MAX_CHAT_LENGTH = 2_000;

/** Server's reply to a chat:send. */
export type ChatAck =
  | { ok: true; message: ChatMessage }
  | { ok: false; reason: "invalid" | "forbidden" | "error" }
  /** Not stored; safe to retry with the same clientId. */
  | { ok: false; reason: "rate_limited" | "unavailable" };

/** A message the user sent that the server has not confirmed yet. */
export type PendingMessage = {
  clientId: string;
  text: string;
  status: "sending" | "failed";
  error?: string;
};

export type ChatState = {
  /** Confirmed messages, oldest first. */
  messages: ChatMessage[];
  pending: PendingMessage[];
  /** Fetches older history via REST; null when everything is loaded. */
  olderCursor: string | null;
};

export interface ChatTransport {
  /** Send one message; `done` gets the ack, or an error if none arrived (timeout/disconnect). */
  send(
    message: { clientId: string; text: string },
    done: (err: Error | null, ack?: ChatAck) => void
  ): void;
}

export type ChatSessionOptions = {
  /** The signed-in user: only their messages can settle their pending ones. */
  selfId?: string;
  /** Wait this long before resending after a timeout or "retry later". */
  retryDelayMs?: number;
  createId?: () => string;
};

function defaultId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Oldest first; ties broken by id (ObjectIds sort by creation). */
function byTime(a: ChatMessage, b: ChatMessage) {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** Adds messages to an oldest-first list without duplicates. */
export function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return Array.from(byId.values()).sort(byTime);
}

/**
 * Client side of the workspace chat.
 *
 * - Messages show up at once as "sending", then move to the list when the
 *   server acknowledges them.
 * - Every message carries a client id, and the server stores each id once,
 *   so resending after a lost ack (timeout, dropped connection) is safe:
 *   nothing is lost and nothing is duplicated.
 * - Sending waits for the workspace sync after each (re)connection, because
 *   the server only accepts chat from sockets that have joined.
 */
export class ChatSession {
  private messages: ChatMessage[] = [];
  private pending: PendingMessage[] = [];
  private olderCursor: string | null = null;
  private ready = false;
  /** Bumped on every disconnect, so acks from an old connection are ignored. */
  private connection = 0;
  private inFlight = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly retryDelayMs: number;
  private readonly createId: () => string;
  private readonly selfId: string | undefined;

  constructor(
    private readonly transport: ChatTransport,
    private readonly onChange: (state: ChatState) => void,
    options: ChatSessionOptions = {}
  ) {
    this.retryDelayMs = options.retryDelayMs ?? 1_000;
    this.selfId = options.selfId;
    this.createId = options.createId ?? defaultId;
  }

  get state(): ChatState {
    return { messages: this.messages, pending: this.pending, olderCursor: this.olderCursor };
  }

  /**
   * The workspace sync arrived: the latest messages (newest first, as the
   * server sends them). Pending messages the server already has are settled;
   * the rest are (re)sent.
   */
  load(latest: ChatMessage[], olderCursor: string | null) {
    if (this.disposed) return;
    const known = new Set(this.messages.map((m) => m.id));
    // The page connects to what we already show if it overlaps it or is the whole history.
    const contiguous = olderCursor === null || latest.some((m) => known.has(m.id));
    if (this.messages.length > 0 && contiguous) {
      this.messages = mergeMessages(this.messages, latest);
    } else {
      // First load, or so much was said while we were away that there would be a gap:
      // start from the latest page; older messages are one "load older" away.
      this.messages = mergeMessages([], latest);
      this.olderCursor = olderCursor;
    }
    this.settle(latest);
    this.ready = true;
    this.emit();
    this.flush();
  }

  /** Older history fetched via REST (newest first). */
  addOlder(older: ChatMessage[], olderCursor: string | null) {
    if (this.disposed) return;
    this.messages = mergeMessages(this.messages, older);
    this.olderCursor = olderCursor;
    this.emit();
  }

  /** Someone else's message, broadcast by the server. */
  receive(message: ChatMessage) {
    if (this.disposed) return;
    this.messages = mergeMessages(this.messages, [message]);
    this.settle([message]);
    this.emit();
  }

  /** The connection dropped: hold messages until the next sync. */
  disconnected() {
    this.ready = false;
    this.connection += 1;
    this.inFlight.clear();
    this.clearRetry();
  }

  /** Returns an error to show instead of sending, or null if the message was queued. */
  send(text: string): string | null {
    if (this.disposed) return "Chat is closed.";
    const trimmed = text.trim();
    if (!trimmed) return "Type a message first.";
    if (trimmed.length > MAX_CHAT_LENGTH) {
      return `Messages can be at most ${MAX_CHAT_LENGTH} characters.`;
    }
    this.pending = [
      ...this.pending,
      { clientId: this.createId(), text: trimmed, status: "sending" }
    ];
    this.emit();
    this.flush();
    return null;
  }

  /** Try a failed message again. */
  retry(clientId: string) {
    this.update(clientId, { status: "sending", error: undefined });
    this.flush();
  }

  /** Give up on a failed message. */
  discard(clientId: string) {
    this.pending = this.pending.filter((p) => p.clientId !== clientId);
    this.emit();
  }

  dispose() {
    this.disposed = true;
    this.clearRetry();
  }

  private flush() {
    if (this.disposed || !this.ready) return;
    for (const p of this.pending) {
      if (p.status !== "sending" || this.inFlight.has(p.clientId)) continue;
      this.inFlight.add(p.clientId);
      const connection = this.connection;
      this.transport.send({ clientId: p.clientId, text: p.text }, (err, ack) => {
        // A reply from an earlier connection: the next sync resolves that message.
        if (connection !== this.connection || this.disposed) return;
        this.inFlight.delete(p.clientId);
        this.handleAck(p.clientId, err, ack);
      });
    }
  }

  private handleAck(clientId: string, err: Error | null, ack?: ChatAck) {
    if (!this.pending.some((p) => p.clientId === clientId)) return; // already settled
    if (ack?.ok) {
      this.messages = mergeMessages(this.messages, [ack.message]);
      this.pending = this.pending.filter((p) => p.clientId !== clientId);
      this.emit();
      return;
    }
    if (err || !ack || ack.reason === "rate_limited" || ack.reason === "unavailable") {
      // Unknown outcome or "later": resend with the same id; the server dedupes.
      this.scheduleRetry();
      return;
    }
    this.update(clientId, {
      status: "failed",
      error:
        ack.reason === "forbidden"
          ? "You can't post in this workspace any more."
          : ack.reason === "invalid"
            ? "This message can't be sent."
            : "Couldn't send. Try again."
    });
  }

  /** Pending messages that arrived confirmed (e.g. in a sync after a lost ack) are done. */
  private settle(confirmed: ChatMessage[]) {
    const ids = new Set(
      confirmed.filter((m) => !this.selfId || m.userId === this.selfId).map((m) => m.clientId)
    );
    const before = this.pending.length;
    this.pending = this.pending.filter((p) => !ids.has(p.clientId));
    if (this.pending.length !== before) {
      for (const id of ids) this.inFlight.delete(id);
    }
  }

  private update(clientId: string, patch: Partial<PendingMessage>) {
    this.pending = this.pending.map((p) => (p.clientId === clientId ? { ...p, ...patch } : p));
    this.emit();
  }

  private scheduleRetry() {
    if (this.retryTimer || this.disposed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flush();
    }, this.retryDelayMs);
  }

  private clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private emit() {
    if (!this.disposed) this.onChange(this.state);
  }
}
