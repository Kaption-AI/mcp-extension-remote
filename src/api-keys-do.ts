/**
 * api-mode.STORE.1 (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — the ApiKeys Durable Object (binding
 * API_KEYS), one per account. Kept apart from api-keys.ts so the logic is tested without the Workers runtime.
 */
import { DurableObject } from "cloudflare:workers";
import { ApiKeysCore, type AuditEntry, type CreateInput, type KeyStorage, type Scope } from "./api-keys";
import { API_TOOLS } from "./api-keys";

export class ApiKeys extends DurableObject {
  private readonly core: ApiKeysCore;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.core = new ApiKeysCore(ctx.storage as unknown as KeyStorage);
  }

  /** api-mode.SCOPES.3 — a narrower tool list may only name tools API mode serves. */
  create(input: CreateInput) {
    return this.core.create(input, (name) => API_TOOLS.has(name));
  }
  list() {
    return this.core.list();
  }
  revoke(id: string) {
    return this.core.revoke(id);
  }
  authorize(input: { keyId: string; secret: string; ip: string; tool: string; needs: Scope }) {
    return this.core.authorize(input);
  }
  finish(entry: AuditEntry) {
    return this.core.finish(entry);
  }
  auditLog(keyId?: string, limit?: number) {
    return this.core.auditLog(keyId, limit);
  }
  async alarm(): Promise<void> {
    await this.core.expire();
  }
}
