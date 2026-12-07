import jwt from "jsonwebtoken";
import { UserPayload } from "../types/UserPayload";

const ALGORITHM = "HS256" as const;

function getSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET is not set");
  }
  return secret;
}

export function signUser(payload: UserPayload) {
  return jwt.sign({ id: payload.id, name: payload.name, email: payload.email }, getSecret(), {
    algorithm: ALGORITHM,
    expiresIn: "7d"
  });
}

/** Verifies a token and returns its user payload, or null if it is invalid/expired. */
export function verifyUserToken(token: string): UserPayload | null {
  return verifyUserSession(token)?.user ?? null;
}

/**
 * Like verifyUserToken, but also returns when the token expires (ms since
 * epoch), so long-lived socket connections can be closed at that moment.
 */
export function verifyUserSession(token: string): { user: UserPayload; expiresAt: number } | null {
  try {
    const decoded = jwt.verify(token, getSecret(), { algorithms: [ALGORITHM] });
    if (typeof decoded !== "object" || decoded === null) return null;
    const { id, name, email } = decoded as Partial<UserPayload>;
    if (typeof id !== "string" || typeof name !== "string" || typeof email !== "string") {
      return null;
    }
    // signUser always sets `exp`; a token without one is not ours.
    if (typeof decoded.exp !== "number") return null;
    return { user: { id, name, email }, expiresAt: decoded.exp * 1000 };
  } catch {
    return null;
  }
}
