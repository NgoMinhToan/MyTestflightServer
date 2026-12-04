import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Stateless signed tokens for the MCP connector (OAuth clients, codes, access
 * and refresh tokens). The signing secret is derived from the
 * management key, so rotating `management_key` in config.json revokes every
 * token at once without any extra storage on the volume.
 */

export type TokenKind = "client" | "code" | "access" | "refresh";

export interface TokenPayload {
  /** Kind of token; a token of one kind is never accepted as another. */
  k: TokenKind;
  /** Unique id, used for single-use checks. */
  j: string;
  /** Expiry, seconds since epoch. Absent = no expiry (registered clients). */
  e?: number;
  [field: string]: unknown;
}

const PREFIX = "tf1";

function secretFor(managementKey: string): Buffer {
  return createHmac("sha256", managementKey).update("mytestflight-mcp-token-v1").digest();
}

function sign(secret: Buffer, body: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function issueToken(
  managementKey: string,
  kind: TokenKind,
  fields: Record<string, unknown>,
  ttlSeconds?: number,
): { token: string; payload: TokenPayload } {
  const payload: TokenPayload = {
    ...fields,
    k: kind,
    j: randomBytes(12).toString("base64url"),
  };
  if (ttlSeconds !== undefined) payload.e = nowSeconds() + ttlSeconds;
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const token = `${PREFIX}.${body}.${sign(secretFor(managementKey), body)}`;
  return { token, payload };
}

/** Returns the payload when the token is well formed, signed, unexpired and of `kind`. */
export function verifyToken(
  managementKey: string,
  kind: TokenKind,
  token: unknown,
): TokenPayload | null {
  if (typeof token !== "string" || token.length > 8192) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const [, body, signature] = parts as [string, string, string];
  const expected = Buffer.from(sign(secretFor(managementKey), body));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const record = payload as TokenPayload;
  if (record.k !== kind || typeof record.j !== "string") return null;
  if (record.e !== undefined && (typeof record.e !== "number" || record.e < nowSeconds())) {
    return null;
  }
  return record;
}

/** Timing-safe comparison of a presented secret with the management key. */
export function matchesManagementKey(managementKey: string, provided: string): boolean {
  const expected = createHash("sha256").update(managementKey, "utf8").digest();
  const actual = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expected, actual);
}

/**
 * Remembers consumed single-use token ids (authorization codes)
 * until they expire. In memory only: a restart lets an unexpired link be used
 * once more, which the short lifetimes keep acceptable.
 */
export class UsedTokenRegistry {
  private readonly used = new Map<string, number>();

  isUsed(id: string): boolean {
    this.prune();
    return this.used.has(id);
  }

  /** Marks `id` used; returns false when it was already consumed. */
  consume(id: string, expiresAt: number | undefined): boolean {
    this.prune();
    if (this.used.has(id)) return false;
    this.used.set(id, expiresAt ?? nowSeconds() + 86_400);
    return true;
  }

  private prune(): void {
    const now = nowSeconds();
    for (const [id, expiry] of this.used) {
      if (expiry < now) this.used.delete(id);
    }
  }
}
