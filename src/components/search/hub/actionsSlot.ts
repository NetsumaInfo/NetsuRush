import { createContext } from "react";

// Each Faces-hub tab portals its actions into the dialog header, next to the tabs: on a row of
// their own they sat alone at the far right, under the close button, and read as stray icons.
export const HubActionsSlot = createContext<HTMLElement | null>(null);
