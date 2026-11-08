import { useEffect, useState } from "react";
import { type Collection } from "@/lib/bridge";
import { collectionApi } from "@/lib/collab/collection/session";
import { useSharedCollection } from "@/lib/collab/collection/useSharedCollection";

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
  return null;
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
