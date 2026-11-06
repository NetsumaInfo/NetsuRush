import { nr } from "@/lib/bridge";

// A shot sorted on the phone in "sorting only" mode carries no media: the rush is already on this
// machine. It names the rush by its content signature (`nrident1`, see core/mediaIdent.js) and the
// shot by source frames, so the cut lands on the exact same images as on the phone.
export type PhoneSource = { path: string; in: number; out: number; inFrame: number; outFrame: number };

// Same string as core/mediaIdent.js#signature: `s1:<size>:<24 hex>`.
const SIGNATURE = /^s1:(\d{1,15}):[0-9a-f]{24}$/;

export async function resolvePhoneSource(fields: Record<string, unknown>): Promise<PhoneSource | null> {
  const { sourceSig, inFrame, outFrame, fps } = fields;
  const match = typeof sourceSig === "string" ? SIGNATURE.exec(sourceSig) : null;
  if (!match || typeof fps !== "number" || !(fps > 0)) return null;
  if (!Number.isInteger(inFrame) || !Number.isInteger(outFrame)) return null;
  const first = inFrame as number;
  const last = outFrame as number;
  if (first < 0 || last < first) return null;
  const found = await nr.collections?.findBySignature(sourceSig as string, Number(match[1]));
  if (!found?.path) return null;
  return { path: found.path, in: first / fps, out: (last + 1) / fps, inFrame: first, outFrame: last };
}
