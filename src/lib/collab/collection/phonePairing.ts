import i18n from "@/i18n";
import { convexCloudUrl, convexSiteUrl } from "@/lib/convexEnv";
import { collectionApi, shareCollection } from "./session";

// The phone parses this exact shape (`docs/collab.md`, "Pairing a phone"): change it there too.
const PAIRING_SCHEME = "netsurush://pair";
const PAIRING_VERSION = 1;

export function pairingPayload(projectId: string): string {
  const query = [
    `v=${PAIRING_VERSION}`,
    `p=${encodeURIComponent(projectId)}`,
    `c=${encodeURIComponent(convexCloudUrl)}`,
    `s=${encodeURIComponent(convexSiteUrl)}`,
  ].join("&");
  return `${PAIRING_SCHEME}?${query}`;
}

async function phoneFolderId(name: string): Promise<string> {
  const folders = await collectionApi().listFolders();
  const existing = folders.find((folder) => folder.name === name && !folder.parentId);
  if (existing) return existing.id;
  const saved = await collectionApi().saveFolder({ name, parentId: null });
  if (!saved.ok || !saved.id) throw new Error(saved.error || "could not create the phone folder");
  return saved.id;
}

async function phoneCollectionId(name: string, folderId: string): Promise<string> {
  const phones = (await collectionApi().list()).filter((collection) => collection.phone);
  // The shared one first: it is the project the phone already knows.
  const existing = phones.find((collection) => collection.collaboration?.projectId) ?? phones[0];
  if (existing) return existing.id;
  const saved = await collectionApi().save({ name, folderId, phone: { pairedAt: Date.now() } });
  if (!saved.ok || !saved.id) throw new Error(saved.error || "could not create the phone collection");
  return saved.id;
}

/**
 * Finds or creates the collection reserved for the phone, in its own folder, and shares it.
 * Reusing the existing one keeps a single project per account: pairing a second phone shows the
 * same code instead of splitting what the phones sort across two collections.
 */
export function preparePhoneCollection(): Promise<{ collectionId: string; projectId: string }> {
  // One preparation at a time: the dialog's effect can fire twice (React development mode), and two
  // concurrent runs each found no phone folder and created one.
  preparing ??= prepare().finally(() => { preparing = null; });
  return preparing;
}

let preparing: Promise<{ collectionId: string; projectId: string }> | null = null;

async function prepare() {
  const name = i18n.t("collections:phone.name");
  const collectionId = await phoneCollectionId(name, await phoneFolderId(name));
  const { projectId } = await shareCollection(collectionId);
  return { collectionId, projectId };
}
