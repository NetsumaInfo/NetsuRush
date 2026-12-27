// Selection rules shared by the shot grids (Collections detail, Timeline Live), same semantics as the
// Derush grid (`toggleSel` in rushes/useCutActions.ts): click or Ctrl/Cmd+click toggles, Shift+click
// adds the range from the anchor, and the anchor is the last card clicked without Shift.
import type { KeyboardEvent } from "react";
import { isTyping } from "@/lib/shortcuts";

export type ToggleMods = { shift?: boolean; ctrl?: boolean };

export function nextSelection(
  prev: Iterable<string>,
  order: readonly string[],
  anchor: string | null,
  id: string,
  mods?: ToggleMods,
): { selection: Set<string>; anchor: string | null } {
  const selection = new Set(prev);
  if (mods?.shift && anchor != null) {
    const from = order.indexOf(anchor);
    const to = order.indexOf(id);
    if (from >= 0 && to >= 0) {
      const [lo, hi] = from < to ? [from, to] : [to, from];
      for (let i = lo; i <= hi; i++) selection.add(order[i]);
      return { selection, anchor };
    }
  }
  if (selection.has(id)) selection.delete(id); else selection.add(id);
  return { selection, anchor: id };
}

// Keyboard handler for a grid container: Ctrl/Cmd+A selects everything shown, Escape clears.
// Ignored while typing, and for events that only reach the grid through the React tree (a portaled
// popover or menu), which are not inside the grid in the DOM.
export function gridKeyHandler(opts: { selectAll: () => void; clear: () => void; hasSelection: boolean }) {
  return (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target as Element;
    if (!e.currentTarget.contains(target) || isTyping(target)) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      opts.selectAll();
    } else if (e.key === "Escape" && opts.hasSelection) {
      e.preventDefault();
      opts.clear();
    }
  };
}
