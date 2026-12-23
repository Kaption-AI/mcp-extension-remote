/**
 * api-mode tests — an API_KEYS namespace whose objects run the real ApiAppsCore over an in-memory storage that yields
 * on every call and copies values (as Durable Object storage does).
 */
import { ApiAppsCore, type KeyStorage } from "../api-keys";
import { isApiToolName } from "../api-tools";
import { CustomSites } from "../custom-sites";

export class MemoryKeyStorage implements KeyStorage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    await Promise.resolve();
    const value = this.data.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }
  async put<T>(key: string, value: T): Promise<void> {
    await Promise.resolve();
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async list<T>(options: { prefix: string; reverse?: boolean; limit?: number }): Promise<Map<string, T>> {
    let keys = [...this.data.keys()].filter((k) => k.startsWith(options.prefix)).sort();
    if (options.reverse) keys.reverse();
    if (options.limit !== undefined) keys = keys.slice(0, options.limit);
    return new Map(keys.map((k) => [k, structuredClone(this.data.get(k)) as T]));
  }
  async deleteAll(): Promise<void> {
    this.data.clear();
  }
  async setAlarm(time: number): Promise<void> {
    this.alarm = time;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
}

/** The object surface api-mode.ts calls (as ApiKeys in api-keys-do.ts exposes it). */
function stub(core: ApiAppsCore, sites: CustomSites) {
  return {
    listSites: () => sites.list(),
    allowSite: (host: string) => sites.allow(host),
    removeSite: (host: string) => sites.remove(host),
    access: () => core.access(),
    setAccess: (on: boolean) => core.setAccess(on),
    createApp: (input: Record<string, unknown>) => core.createApp(input, isApiToolName),
    approveRequest: (request: Parameters<ApiAppsCore["approveRequest"]>[0], narrowing: Record<string, unknown>) =>
      core.approveRequest(structuredClone(request), structuredClone(narrowing), isApiToolName),
    listApps: () => core.listApps(),
    revokeApp: (id: string) => core.revokeApp(id),
    mintToken: (input: Parameters<ApiAppsCore["mintToken"]>[0]) => core.mintToken(input),
    authorizeCall: (input: Parameters<ApiAppsCore["authorizeCall"]>[0]) => core.authorizeCall(input),
    finish: (entry: Parameters<ApiAppsCore["finish"]>[0]) => core.finish(entry),
    auditLog: (clientId?: string, limit?: number) => core.auditLog(clientId, limit),
    openRequest: (rec: Parameters<ApiAppsCore["openRequest"]>[0]) => core.openRequest(structuredClone(rec)),
    readRequest: () => core.readRequest(),
    claimRequest: (accountRef: string) => core.claimRequest(accountRef),
    settleRequest: (outcome: Parameters<ApiAppsCore["settleRequest"]>[0]) => core.settleRequest(outcome),
    expire: () => core.expire(),
  };
}

export function fakeApiKeysNamespace(clock: () => number = () => Date.now()) {
  const objects = new Map<string, ReturnType<typeof stub>>();
  const storages = new Map<string, MemoryKeyStorage>();
  const object = (name: string) => {
    let obj = objects.get(name);
    if (!obj) {
      const storage = new MemoryKeyStorage();
      storages.set(name, storage);
      obj = stub(new ApiAppsCore(storage, clock), new CustomSites(storage, clock));
      objects.set(name, obj);
    }
    return obj;
  };
  return { idFromName: (name: string) => name, get: (id: unknown) => object(String(id)), object, storages };
}
