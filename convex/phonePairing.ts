import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";

// The desktop puts this code in the pairing QR; the phone trades it for a session of its own on the
// same account, so pairing needs no e-mail code. Unlike Better Auth's one-time-token plugin, which
// hands back the desktop's own session, redeeming creates a new session: signing the phone out, or
// revoking it, never touches the desktop.
const CODE_LENGTH = 32;
const CODE_TTL_MS = 5 * 60 * 1000;
const IDENTIFIER_PREFIX = "phone-pairing:";

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Stored hashed: reading the verification table does not give a usable code. */
async function identifierOf(code: string): Promise<string> {
  return IDENTIFIER_PREFIX + (await sha256Hex(code));
}

export const phonePairing = () => ({
  id: "phone-pairing",
  endpoints: {
    createPhonePairingCode: createAuthEndpoint("/phone-pairing/create", {
      method: "POST",
      use: [sessionMiddleware],
    }, async (ctx) => {
      const code = generateRandomString(CODE_LENGTH);
      const expiresAt = new Date(Date.now() + CODE_TTL_MS);
      await ctx.context.internalAdapter.createVerificationValue({
        identifier: await identifierOf(code),
        value: ctx.context.session.user.id,
        expiresAt,
      });
      return ctx.json({ code, expiresAt: expiresAt.getTime() });
    }),
    redeemPhonePairingCode: createAuthEndpoint("/phone-pairing/redeem", {
      method: "POST",
    }, async (ctx) => {
      const body = ctx.body as { code?: unknown } | undefined;
      const code = typeof body?.code === "string" ? body.code : "";
      if (code.length !== CODE_LENGTH) throw ctx.error("BAD_REQUEST", { message: "Invalid pairing code" });
      // Consumed before anything else: a code works once, even if the rest fails.
      const entry = await ctx.context.internalAdapter.consumeVerificationValue(await identifierOf(code));
      if (!entry || entry.expiresAt < new Date()) throw ctx.error("BAD_REQUEST", { message: "Invalid pairing code" });
      const user = await ctx.context.internalAdapter.findUserById(entry.value);
      if (!user) throw ctx.error("BAD_REQUEST", { message: "Invalid pairing code" });
      const session = await ctx.context.internalAdapter.createSession(user.id);
      await setSessionCookie(ctx, { session, user });
      return ctx.json({ token: session.token, user: { id: user.id, email: user.email } });
    }),
  },
}) satisfies BetterAuthPlugin;
