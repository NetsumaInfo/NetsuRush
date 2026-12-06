import { useEffect, useRef, useState } from "react";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { nr, type Collection } from "@/lib/bridge";
import { api } from "@/lib/convexApi";
import { collectionApi } from "@/lib/collab/collection/session";
import { useSharedCollection } from "@/lib/collab/collection/useSharedCollection";
import { wrapKeyForNewDevice } from "./usePhonePairing";

// What the phone sends must land without anyone opening its collection: the shots' files and the
// whole rushes are fetched from the phone only while it is still serving them, often a few minutes.
// So every collection paired with a phone stays open here, in the background, for as long as the
// app runs. It renders nothing.

const RELIST_MS = 60_000;

export function PhoneInbox() {
  const phones = usePhoneCollections();
  return <>{phones.map((collection) => <PhoneWatcher key={collection.id} collection={collection} />)}</>;
}

function PhoneWatcher({ collection }: { collection: Collection }) {
  useSharedCollection(collection);
  const projectId = collection.collaboration?.projectId ?? null;
  useAnnounceToPhones(projectId);
  useWrapKeyForNewPhones(projectId);
  return null;
}

type ProjectDevice = { deviceId: string };

/** Tells the account which collection is the phone's, so a phone signed in to it links without a QR. */
function useAnnounceToPhones(projectId: string | null) {
  const { isAuthenticated } = useConvexAuth();
  const announce = useMutation(api.phoneLinks.announce);
  useEffect(() => {
    if (!projectId || !isAuthenticated) return;
    void nr.machineName()
      .catch(() => "")
      .then((label) => announce({ projectId: projectId as never, label }))
      .catch((error) => console.warn("[phone] announce failed", error));
  }, [projectId, isAuthenticated, announce]);
}

/**
 * A phone that links without the pairing dialog still needs the project key, and the desktop only
 * wraps it on open or on a checkpoint flush. So a device that shows up while the app runs triggers
 * a flush, the same one the dialog does.
 */
function useWrapKeyForNewPhones(projectId: string | null) {
  const { isAuthenticated } = useConvexAuth();
  const devices = useQuery(api.devices.listProjectDevices,
    projectId && isAuthenticated ? { projectId } : "skip") as ProjectDevice[] | undefined;
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!projectId || !devices) return;
    const ids = new Set(devices.map((device) => device.deviceId));
    const before = known.current;
    known.current = ids;
    if (!before || ![...ids].some((id) => !before.has(id))) return;
    let cancelled = false;
    void wrapKeyForNewDevice(projectId, () => cancelled)
      .catch((error) => console.warn("[phone] key not wrapped for the new device", error));
    return () => { cancelled = true; };
  }, [projectId, devices]);
}

function usePhoneCollections(): Collection[] {
  const [phones, setPhones] = useState<Collection[]>([]);
  useEffect(() => {
    let disposed = false;
    const relist = async () => {
      try {
        const metas = (await collectionApi().list()).filter((meta) => meta.phone && meta.collaboration?.projectId);
        const loaded = await Promise.all(metas.map((meta) => collectionApi().load(meta.id)));
        if (!disposed) setPhones(loaded.filter((c): c is Collection => Boolean(c)));
      } catch {
        // Collections or collaboration unavailable on this machine: nothing to watch.
      }
    };
    void relist();
    const timer = setInterval(() => void relist(), RELIST_MS);
    window.addEventListener("nr-collection-shared", relist);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener("nr-collection-shared", relist);
    };
  }, []);
  return phones;
}
