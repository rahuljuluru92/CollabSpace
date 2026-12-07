import type { Socket } from "socket.io";
import { verifyUserSession } from "../utils/jwt";

/** Longest delay setTimeout accepts (about 24.8 days). */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Socket.IO handshake auth: every connection must present a valid JWT, so no
 * event handler ever runs for an anonymous socket. The connection is also
 * closed the moment the token expires, so a session cannot outlive its token
 * by keeping a socket open.
 */
export function socketAuth(socket: Socket, next: (err?: Error) => void) {
  const token: unknown = socket.handshake.auth?.token;

  if (typeof token !== "string" || !token) return next(new Error("NO_TOKEN"));

  const session = verifyUserSession(token);
  if (!session) return next(new Error("INVALID_TOKEN"));

  socket.user = session.user;
  const timer = setTimeout(
    () => {
      socket.emit("session:expired");
      socket.disconnect(true);
    },
    Math.min(Math.max(session.expiresAt - Date.now(), 0), MAX_TIMER_MS)
  );
  socket.once("disconnect", () => clearTimeout(timer));
  next();
}
