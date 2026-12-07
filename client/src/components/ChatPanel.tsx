import { useEffect, useRef, useState } from "react";
import { MAX_CHAT_LENGTH, type ChatState } from "../lib/chatSession";

type Props = {
  state: ChatState;
  selfId: string;
  /** False until the workspace has synced. */
  ready: boolean;
  /** Returns an error to show, or null when the message was queued. */
  onSend: (text: string) => string | null;
  onRetry: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
  onLoadOlder: () => void;
  loadingOlder: boolean;
};

function time(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export default function ChatPanel({
  state,
  selfId,
  ready,
  onSend,
  onRetry,
  onDiscard,
  onLoadOlder,
  loadingOlder
}: Props) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const stickToBottom = useRef(true);
  const count = state.messages.length + state.pending.length;
  const newest = state.messages[state.messages.length - 1]?.id;

  // Follow new messages, unless the user scrolled up to read older ones.
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [count, newest]);

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const problem = onSend(draft);
    setError(problem);
    if (!problem) {
      setDraft("");
      stickToBottom.current = true;
    }
  }

  return (
    <div className="bg-white/5 border border-white/10 rounded-2xl p-6 flex flex-col">
      <h2 className="font-display text-lg text-fog">Chat</h2>
      {state.olderCursor && (
        <button
          type="button"
          className="mt-3 self-start text-xs uppercase tracking-[0.2em] text-neon disabled:opacity-50"
          onClick={onLoadOlder}
          disabled={loadingOlder}
        >
          {loadingOlder ? "Loading..." : "Load older messages"}
        </button>
      )}
      <ul
        ref={listRef}
        aria-label="Chat messages"
        aria-live="polite"
        className="mt-3 grid gap-3 text-sm max-h-[280px] overflow-y-auto pr-2 content-start"
        onScroll={(event) => {
          const el = event.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {count === 0 && <li className="text-fog/60">No messages yet. Say hello!</li>}
        {state.messages.map((m) => (
          <li key={m.id} className={m.userId === selfId ? "text-right" : ""}>
            <p className="text-xs text-fog/50">
              {m.userId === selfId ? "You" : m.userName} · {time(m.createdAt)}
            </p>
            <p
              className={`inline-block mt-1 px-3 py-2 rounded-xl whitespace-pre-wrap break-words max-w-full text-left ${
                m.userId === selfId ? "bg-neon/20 text-fog" : "bg-white/10 text-fog/90"
              }`}
            >
              {m.text}
            </p>
          </li>
        ))}
        {state.pending.map((p) => (
          <li key={p.clientId} className="text-right">
            <p className="text-xs text-fog/50">
              You · {p.status === "sending" ? "Sending..." : "Not sent"}
            </p>
            <p className="inline-block mt-1 px-3 py-2 rounded-xl whitespace-pre-wrap break-words max-w-full text-left bg-neon/10 text-fog/60">
              {p.text}
            </p>
            {p.status === "failed" && (
              <p className="mt-1 text-xs text-coral">
                {p.error}{" "}
                <button type="button" className="underline" onClick={() => onRetry(p.clientId)}>
                  Retry
                </button>{" "}
                <button type="button" className="underline" onClick={() => onDiscard(p.clientId)}>
                  Discard
                </button>
              </p>
            )}
          </li>
        ))}
      </ul>
      <form className="mt-4 flex gap-2" onSubmit={handleSubmit}>
        <input
          aria-label="Message"
          className="flex-1 min-w-0 h-11 rounded-lg bg-white/10 border border-white/10 px-4 text-fog focus:outline-none focus:ring-2 focus:ring-neon/40"
          placeholder={ready ? "Message the team" : "Connecting..."}
          value={draft}
          maxLength={MAX_CHAT_LENGTH}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button
          type="submit"
          className="h-11 px-5 rounded-lg bg-neon text-ink font-semibold hover:brightness-110 transition disabled:opacity-50"
          disabled={!draft.trim()}
        >
          Send
        </button>
      </form>
      {error && (
        <p role="alert" className="mt-2 text-sm text-coral">
          {error}
        </p>
      )}
    </div>
  );
}
