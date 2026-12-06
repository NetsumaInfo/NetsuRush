import { useEffect, useState } from "react";
import { createPairingCode } from "@/lib/collab/collection/phonePairing";

// Renewed a minute before it lapses, so the QR on screen always signs the phone in.
const RENEW_MARGIN_MS = 60_000;
const RETRY_MS = 10_000;

export type PairingCodeState = { code: string | null; failed: boolean };

/** The one-time code shown in the QR while [active]; null until the first one arrives. */
export function usePairingCode(active: boolean): PairingCodeState {
  const [state, setState] = useState<PairingCodeState>({ code: null, failed: false });

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const renew = async () => {
      try {
        const next = await createPairingCode();
        if (cancelled) return;
        setState({ code: next.code, failed: false });
        timer = setTimeout(renew, Math.max(RETRY_MS, next.expiresAt - Date.now() - RENEW_MARGIN_MS));
      } catch (error) {
        if (cancelled) return;
        console.warn("[phone] pairing code refused", error);
        setState((previous) => ({ code: previous.code, failed: true }));
        timer = setTimeout(renew, RETRY_MS);
      }
    };
    void renew();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [active]);

  return state;
}
