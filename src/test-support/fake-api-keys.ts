/**
 * api-mode tests — an API_KEYS namespace whose objects run the real ApiKeysCore over an in-memory storage that yields
 * on every call and copies values (as Durable Object storage does).
 */
import { API_TOOLS, ApiKeysCore, type CreateInput, type KeyStorage } from "../api-keys";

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
}

/** The object surface api-mode.ts calls (as ApiKeys in api-keys-do.ts exposes it). */
function stub(core: ApiKeysCore) {
  return {
    create: (input: CreateInput) => core.create(input, (name) => API_TOOLS.has(name)),
    list: () => core.list(),
    revoke: (id: string) => core.revoke(id),
    authorize: (input: Parameters<ApiKeysCore["authorize"]>[0]) => core.authorize(input),
    finish: (entry: Parameters<ApiKeysCore["finish"]>[0]) => core.finish(entry),
    auditLog: (keyId?: string, limit?: number) => core.auditLog(keyId, limit),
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
      obj = stub(new ApiKeysCore(storage, clock));
      objects.set(name, obj);
    }
    return obj;
  };
  return { idFromName: (name: string) => name, get: (id: unknown) => object(String(id)), object, storages };
}
