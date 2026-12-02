/**
 * otp-guard tests — an OTP_GUARD namespace whose objects run the real OtpGuardCore over an in-memory storage that
 * yields on every call (so interleaving shows up) and copies values (as Durable Object storage does).
 */
import { OtpGuardCore, type GuardStorage } from "../otp-guard";

export class MemoryGuardStorage implements GuardStorage {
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
  async deleteAll(): Promise<void> {
    this.data.clear();
  }
  async setAlarm(time: number): Promise<void> {
    this.alarm = time;
  }
}

export function fakeOtpGuardNamespace(clock: () => number = () => Date.now()) {
  const objects = new Map<string, OtpGuardCore>();
  const storages = new Map<string, MemoryGuardStorage>();
  const object = (name: string) => {
    let core = objects.get(name);
    if (!core) {
      const storage = new MemoryGuardStorage();
      storages.set(name, storage);
      core = new OtpGuardCore(storage, clock);
      objects.set(name, core);
    }
    return core;
  };
  return {
    idFromName: (name: string) => name,
    get: (id: unknown) => object(String(id)),
    object,
    storages,
  };
}
