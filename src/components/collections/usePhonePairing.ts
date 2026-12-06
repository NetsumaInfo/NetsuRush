import { useEffect, useState } from "react";
import { useConvexAuth, useQuery } from "convex/react";
import { api } from "@/lib/convexApi";
import { closeProject, flushCheckpoint, openProject } from "@/lib/collab/client";
import { collabErrorText } from "@/lib/collab/errors";
import { preparePhoneCollection } from "@/lib/collab/collection/phonePairing";

type ProjectDevice = { deviceId: string };

export type PhonePairing =
  | { status: "preparing" }
  | { status: "failed"; message: string }
  | { status: "waiting"; projectId: string }
  | { status: "paired"; projectId: string };

const WRAP_ATTEMPTS = 3;
const WRAP_RETRY_MS = 4000;

/**
 * The desktop only wraps the project key for a device when the project is opened or a checkpoint is
 * flushed (`collab-core/src/service.rs`, `ensure_key_epoch`), never on a timer. So while the dialog
 * is up the project stays open, and a device that was not there at the start triggers a flush.
 */
export async function wrapKeyForNewDevice(projectId: string, isCancelled: () => boolean) {
  for (let attempt = 0; attempt < WRAP_ATTEMPTS && !isCancelled(); attempt++) {
    try { await flushCheckpoint(projectId); return; }
    catch (error) {
      if (attempt === WRAP_ATTEMPTS - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, WRAP_RETRY_MS));
    }
  }
}

export function usePhonePairing(active: boolean): PhonePairing {
  const { isAuthenticated } = useConvexAuth();
  const [state, setState] = useState<PhonePairing>({ status: "preparing" });
  const [baseline, setBaseline] = useState<Set<string> | null>(null);
  const projectId = state.status === "waiting" || state.status === "paired" ? state.projectId : null;
  const devices = useQuery(api.devices.listProjectDevices,
    projectId && isAuthenticated ? { projectId } : "skip") as ProjectDevice[] | undefined;

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let held: { projectId: string; leaseId: string } | null = null;
    setState({ status: "preparing" }); setBaseline(null);
    (async () => {
      const prepared = await preparePhoneCollection();
      const session = await openProject(prepared.projectId, prepared.collectionId, "collection", "editor");
      if (cancelled) { await closeProject(prepared.projectId, session.leaseId).catch(() => {}); return; }
      held = { projectId: prepared.projectId, leaseId: session.leaseId };
      setState({ status: "waiting", projectId: prepared.projectId });
    })().catch((error) => { if (!cancelled) setState({ status: "failed", message: collabErrorText(error) }); });
    return () => {
      cancelled = true;
      if (held) void closeProject(held.projectId, held.leaseId).catch(() => {});
    };
  }, [active]);

  useEffect(() => {
    if (state.status === "waiting" && devices && !baseline) setBaseline(new Set(devices.map((device) => device.deviceId)));
  }, [state.status, devices, baseline]);

  const newDeviceArrived = !!baseline && !!devices?.some((device) => !baseline.has(device.deviceId));
  useEffect(() => {
    if (state.status !== "waiting" || !newDeviceArrived) return;
    const waitingProject = state.projectId;
    let cancelled = false;
    wrapKeyForNewDevice(waitingProject, () => cancelled)
      .then(() => { if (!cancelled) setState({ status: "paired", projectId: waitingProject }); })
      .catch((error) => { if (!cancelled) setState({ status: "failed", message: collabErrorText(error) }); });
    return () => { cancelled = true; };
  }, [state, newDeviceArrived]);

  return state;
}
