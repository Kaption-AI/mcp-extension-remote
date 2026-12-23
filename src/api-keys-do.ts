/**
 * api-mode.STORE.1 (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — the ApiKeys Durable Object (binding
 * API_KEYS, migration v5, class name kept from phase 1). One object per account (`keys:<accountRef>`) holds its API apps,
 * switch, token hashes, replay caches, rate windows and audit log; one object per app request (`apireq:<id>`) holds that
 * request until it is decided (api-mode.LINK.3). Kept apart from api-keys.ts so the logic is tested without the Workers
 * runtime.
 */
import { DurableObject } from "cloudflare:workers";
import { ApiAppsCore, type AuditEntry, type CallInput, type KeyStorage, type MintInput, type RequestRecord } from "./api-keys";
import { isApiToolName } from "./api-tools";
import { CustomSites } from "./custom-sites";

export class ApiKeys extends DurableObject {
  private readonly core: ApiAppsCore;
  private readonly sites: CustomSites;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.core = new ApiAppsCore(ctx.storage as unknown as KeyStorage);
    this.sites = new CustomSites(ctx.storage);
  }

  access() {
    return this.core.access();
  }
  setAccess(on: boolean) {
    return this.core.setAccess(on);
  }
  createApp(input: Record<string, unknown>) {
    return this.core.createApp(input, isApiToolName);
  }
  approveRequest(request: RequestRecord, narrowing: Record<string, unknown>) {
    return this.core.approveRequest(request, narrowing, isApiToolName);
  }
  listApps() {
    return this.core.listApps();
  }
  revokeApp(clientId: string) {
    return this.core.revokeApp(clientId);
  }
  mintToken(input: MintInput) {
    return this.core.mintToken(input);
  }
  authorizeCall(input: CallInput) {
    return this.core.authorizeCall(input);
  }
  finish(entry: AuditEntry) {
    return this.core.finish(entry);
  }
  auditLog(clientId?: string, limit?: number) {
    return this.core.auditLog(clientId, limit);
  }
  openRequest(rec: RequestRecord) {
    return this.core.openRequest(rec);
  }
  readRequest() {
    return this.core.readRequest();
  }
  claimRequest(accountRef: string) {
    return this.core.claimRequest(accountRef);
  }
  settleRequest(outcome: { approved: string } | { denied: true } | { release: true }) {
    return this.core.settleRequest(outcome);
  }
  // mcp-custom-apps.STORE.1 — the websites this account allowed.
  listSites() {
    return this.sites.list();
  }
  allowSite(host: string) {
    return this.sites.allow(host);
  }
  removeSite(host: string) {
    return this.sites.remove(host);
  }
  async alarm(): Promise<void> {
    await this.core.expire();
  }
}
