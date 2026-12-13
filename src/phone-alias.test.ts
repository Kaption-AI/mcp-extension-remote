/** phone-alias.AR.1-4 — Argentine mobiles with and without the 9; Brazilian forms (mcp.CLOUD_RELAY.17) unchanged. */
import { describe, expect, it, vi } from "vitest";
import { deriveAccountRef } from "./otp";
import {
  accountRefsForPhone,
  aliasKey,
  argentinaMobileVariant,
  brazilMobileVariant,
  manageFeaturesWithAlias,
  meteringPhoneWithAlias,
  phoneVariant,
  relayWithAlias,
  relayWithAliasSettled,
  rememberPhoneAlias,
} from "./phone-alias";
import { FakeKV } from "./test-support/fake-kv";
import arFixture from "./test-support/phone-ar-mobile.json";
import type { Env } from "./types";

const SECRET = "test-phone-ref-secret-0123456789abcdef";
const AR_WITH_9 = "5492975486455";
const AR_WITHOUT_9 = "542975486455";
const BR_WITH_9 = "5511987654321";
const BR_WITHOUT_9 = "551187654321";

describe("phone-alias.AR.1 the other written form", () => {
  it("phone-alias.AR.1 maps 549 + N ⇄ 54 + N for 10-digit national numbers", () => {
    expect(argentinaMobileVariant(AR_WITH_9)).toBe(AR_WITHOUT_9);
    expect(argentinaMobileVariant(AR_WITHOUT_9)).toBe(AR_WITH_9);
    expect(argentinaMobileVariant("+54 9 297 548-6455")).toBe(AR_WITHOUT_9);
    expect(argentinaMobileVariant("+54 11 5555-1234")).toBe("5491155551234"); // Buenos Aires
    expect(argentinaMobileVariant("5491155551234")).toBe("541155551234");
    expect(argentinaMobileVariant("5493514567890")).toBe("543514567890"); // Córdoba
  });

  it("phone-alias.AR.1 leaves wrong lengths and impossible area codes alone", () => {
    expect(argentinaMobileVariant("54929754864")).toBeNull(); // too short
    expect(argentinaMobileVariant("54929754864555")).toBeNull(); // too long
    expect(argentinaMobileVariant("540297548645")).toBeNull(); // area code can't start with 0
    expect(argentinaMobileVariant("544297548645")).toBeNull(); // nor 4–9
  });

  it("phone-alias.AR.4 does not alias the legacy 15 prefix", () => {
    expect(argentinaMobileVariant("54297155486455")).toBeNull();
  });

  it("phone-alias.AR.1 Brazilian forms unchanged; other countries have one form", () => {
    expect(phoneVariant(BR_WITH_9)).toBe(BR_WITHOUT_9);
    expect(phoneVariant(BR_WITHOUT_9)).toBe(BR_WITH_9);
    expect(brazilMobileVariant(AR_WITH_9)).toBeNull();
    expect(argentinaMobileVariant(BR_WITH_9)).toBeNull();
    expect(phoneVariant(AR_WITHOUT_9)).toBe(AR_WITH_9);
    for (const other of ["14155551234", "5215512345678", "34612345678", "447911123456", "555132345678", "56912345678"]) {
      expect(phoneVariant(other), other).toBeNull();
    }
  });
});

describe("phone-alias.AR.2 routing, ledger and listing follow the Argentine alias", () => {
  it("phone-alias.AR.2 accountRefsForPhone returns both forms' refs (own first)", async () => {
    const withRef = (await deriveAccountRef(AR_WITH_9, SECRET))!;
    const withoutRef = (await deriveAccountRef(AR_WITHOUT_9, SECRET))!;
    expect(await accountRefsForPhone(AR_WITH_9, SECRET)).toEqual([withRef, withoutRef]);
    expect(await accountRefsForPhone(AR_WITHOUT_9, SECRET)).toEqual([withoutRef, withRef]);
    expect(await accountRefsForPhone("14155551234", SECRET)).toHaveLength(1);
  });

  it("phone-alias.AR.3 a 9-less ChatGPT connection reaches the extension signed in with the 9 (conv 2727)", async () => {
    const kv = new FakeKV();
    const withRef = (await deriveAccountRef(AR_WITH_9, SECRET))!;
    const withoutRef = (await deriveAccountRef(AR_WITHOUT_9, SECRET))!;
    // The extension signs in with WhatsApp's form (with the 9) and joins that room.
    await rememberPhoneAlias(kv as unknown as KVNamespace, AR_WITH_9, withRef, SECRET);
    expect(await kv.get(aliasKey(withoutRef))).toBe(withRef);

    const offline = new Error("Extension not connected. Open WhatsApp Web…");
    const rooms: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> = {
      [withoutRef]: {
        handleMcpRequest: async () => { throw offline; },
        handleMcpRequestSettled: async () => ({ ok: false, message: offline.message, code: "offline" }),
        watchManage: async () => null,
        meteringPhone: async () => null,
      },
      [withRef]: {
        handleMcpRequest: async (method) => ({ answeredBy: "extension", method }),
        handleMcpRequestSettled: async (method) => ({ ok: true, result: { answeredBy: "extension", method } }),
        watchManage: async () => ({ families: ["labels"] }),
        meteringPhone: async () => AR_WITH_9,
      },
    };
    const env = {
      OAUTH_KV: kv,
      RELAY_ROOM: { idFromName: (name: string) => name, get: (id: string) => rooms[id] },
    } as unknown as Env;
    expect(await relayWithAlias(env, withoutRef, "query", {})).toEqual({ answeredBy: "extension", method: "query" });
    expect(await relayWithAliasSettled(env, withoutRef, "query", {})).toEqual({ answeredBy: "extension", method: "query" });
    expect(await manageFeaturesWithAlias(env, withoutRef, "w1")).toEqual({ families: ["labels"] });
    expect(await meteringPhoneWithAlias(env, withoutRef)).toBe(AR_WITH_9);
  });

  it("phone-alias.AR.3 the alias is written once and renewed only when it changes", async () => {
    const kv = new FakeKV();
    const withRef = (await deriveAccountRef(AR_WITH_9, SECRET))!;
    const put = vi.spyOn(kv, "put");
    await rememberPhoneAlias(kv as unknown as KVNamespace, AR_WITH_9, withRef, SECRET);
    await rememberPhoneAlias(kv as unknown as KVNamespace, AR_WITH_9, withRef, SECRET);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("phone-alias.AR.1 a non-AR, non-BR extension writes no alias", async () => {
    const kv = new FakeKV();
    const ref = (await deriveAccountRef("14155551234", SECRET))!;
    await rememberPhoneAlias(kv as unknown as KVNamespace, "14155551234", ref, SECRET);
    const listed = await (kv as unknown as KVNamespace).list({ prefix: "ref-alias:" });
    expect(listed.keys).toEqual([]);
  });
});

/**
 * phone-alias.AR.6 (phone-ar-mobile.RELAY.2 in the Kaption-AI monorepo) — the relay's Argentine variant agrees with the
 * monorepo's shared normalizer fixture (kaption-core/fixtures/mcp/phone-ar-mobile.json, copied to test-support).
 */
describe("phone-alias.AR.6 agrees with the shared Argentine fixture", () => {
  const pairs = arFixture.normalize.filter((c) => c.forms.length === 2).map((c) => [c.input, c.forms] as const);
  it.each(pairs)("phone-alias.AR.6 the two forms of %j are each other's variant", (_input, forms) => {
    expect(argentinaMobileVariant(forms[0])).toBe(forms[1]);
    expect(argentinaMobileVariant(forms[1])).toBe(forms[0]);
  });
});
