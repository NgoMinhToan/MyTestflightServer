import { randomBytes } from "node:crypto";
import type { ImportApkOptions } from "../apps-writer";

export const UPLOAD_TTL_SECONDS = 30 * 60;

interface PendingUpload {
  options: ImportApkOptions;
  expiresAt: number;
  busy: boolean;
}

export type ClaimResult =
  | { ok: true; options: ImportApkOptions }
  | { ok: false; reason: "unknown" | "busy" };

/**
 * One-time upload links created by `prepare_upload`. Kept in memory: links
 * live 30 minutes, and after a restart the model simply asks for a new one.
 * A link is burned only after a successful publish, so a failed attempt
 * (wrong file, metadata mismatch) can be retried with the same command.
 */
export class PendingUploads {
  private readonly pending = new Map<string, PendingUpload>();

  create(options: ImportApkOptions, ttlSeconds = UPLOAD_TTL_SECONDS): { id: string; expiresAt: Date } {
    this.prune();
    const id = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + ttlSeconds * 1000;
    this.pending.set(id, { options, expiresAt, busy: false });
    return { id, expiresAt: new Date(expiresAt) };
  }

  claim(id: string): ClaimResult {
    this.prune();
    const entry = this.pending.get(id);
    if (!entry) return { ok: false, reason: "unknown" };
    if (entry.busy) return { ok: false, reason: "busy" };
    entry.busy = true;
    return { ok: true, options: entry.options };
  }

  release(id: string): void {
    const entry = this.pending.get(id);
    if (entry) entry.busy = false;
  }

  complete(id: string): void {
    this.pending.delete(id);
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt < now && !entry.busy) this.pending.delete(id);
    }
  }
}
