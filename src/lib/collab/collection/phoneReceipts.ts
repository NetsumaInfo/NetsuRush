import { applyOperations } from "../client";

// The phone serves a shot's file only while this machine still needs it: it cannot see our disk, so
// it reads this mark in the shared document. `receivedHash` names the bytes held here; a new export
// of the shot gets a new hash, and the old mark no longer counts.

export type Receipt = { entryId: string; hash: string };

const RECEIVED_FIELD = "receivedHash";

/**
 * The receipt this entry needs, or null when it already tells the truth. Held: the mark names `hash`.
 * Not held (the file was deleted here): a mark naming `hash` is withdrawn, so the phone serves it again
 * on its next send instead of believing it delivered.
 */
export function receiptFor(entryId: string, fields: Record<string, unknown>, hash: string, held: boolean): Receipt | null {
  const marked = fields[RECEIVED_FIELD] === hash;
  if (held) return marked ? null : { entryId, hash };
  return marked ? { entryId, hash: "" } : null;
}

export async function markReceived(projectId: string, receipts: Receipt[]): Promise<void> {
  await applyOperations(projectId, receipts.map(({ entryId, hash }) => ({
    type: "surfaceSetEntry", entryId, kind: "collectionItem", fields: { [RECEIVED_FIELD]: hash },
  })));
}
