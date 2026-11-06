import i18n from "@/i18n";
import { nr } from "@/lib/bridge";

// "Originals" mode: the phone sends a rush WHOLE, as an entry with `wholeRush: true` and the file as
// its `primary` media. It is a rush, not a shot: it never appears in the collection grid. Once its
// bytes are in the local blob store it is filed once in the rush Library (folder "Phone"), copied out
// of the store so deleting the shared project never deletes the rush (`core/phoneRushes.js`).

export type PhoneRushArrival = { entryId: string; path: string; name: string; sig?: string };

const filedKey = (projectId: string) => `nr.collection.phoneRushes.${projectId}`;

export const isWholeRush = (fields: Record<string, unknown>) => fields.wholeRush === true;

function filedIds(projectId: string): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(filedKey(projectId)) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
  } catch { return new Set(); }
}

function rememberFiled(projectId: string, entryId: string) {
  const filed = filedIds(projectId); filed.add(entryId);
  localStorage.setItem(filedKey(projectId), JSON.stringify([...filed]));
}

// One copy at a time: a rush is gigabytes, and two copies would only fight over the same disk.
let queue: Promise<void> = Promise.resolve();
const pending = new Set<string>();
const refused = new Set<string>();

async function fileOne(projectId: string, arrival: PhoneRushArrival): Promise<void> {
  const result = await nr.collections?.importPhoneRush({
    sourcePath: arrival.path, name: arrival.name, sig: arrival.sig, folderName: i18n.t("collections:phone.name"),
  });
  if (!result?.ok) throw new Error(result?.error || "the rush could not be filed");
  rememberFiled(projectId, arrival.entryId);
}

/**
 * Files every arrival not filed yet. `onFiled` fires after each one (the shots of that rush can now be
 * resolved by signature); `onFailed` after a refusal, which is not retried until the view is reopened.
 */
export function receivePhoneRushes(projectId: string, arrivals: PhoneRushArrival[],
  onFiled: () => void, onFailed: (cause: unknown) => void) {
  const filed = filedIds(projectId);
  for (const arrival of arrivals) {
    const key = `${projectId}/${arrival.entryId}`;
    if (filed.has(arrival.entryId) || pending.has(key) || refused.has(key)) continue;
    pending.add(key);
    queue = queue.then(async () => {
      try { await fileOne(projectId, arrival); onFiled(); }
      catch (cause) { refused.add(key); onFailed(cause); }
      finally { pending.delete(key); }
    });
  }
}

export function forgetRefusedPhoneRushes(projectId: string) {
  for (const key of [...refused]) if (key.startsWith(`${projectId}/`)) refused.delete(key);
}
