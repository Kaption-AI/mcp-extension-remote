/**
 * otp-guard.STORE.1 — the OtpGuard Durable Object (binding OTP_GUARD). Kept apart from otp-guard.ts so the Next.js
 * routes that call it never import the Workers runtime module.
 */
import { DurableObject } from "cloudflare:workers";
import { OtpGuardCore, type GuardStorage, type SendAnswer, type TakeAnswer, type VerifyAnswer, type WindowPolicy } from "./otp-guard";

/** The Durable Object (binding OTP_GUARD). otp-guard.STORE.1 */
export class OtpGuard extends DurableObject {
  private readonly core: OtpGuardCore;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.core = new OtpGuardCore(ctx.storage as unknown as GuardStorage);
  }

  send(kind: "send" | "resend", code: string): Promise<SendAnswer> {
    return this.core.send(kind, code);
  }
  verify(guess: string): Promise<VerifyAnswer> {
    return this.core.verify(guess);
  }
  clear(): Promise<void> {
    return this.core.clear();
  }
  lockState() {
    return this.core.lockState();
  }
  take(policy: WindowPolicy): Promise<TakeAnswer> {
    return this.core.take(policy);
  }
  refund(policy: WindowPolicy): Promise<void> {
    return this.core.refund(policy);
  }
  async alarm(): Promise<void> {
    await this.core.expire();
  }
}

