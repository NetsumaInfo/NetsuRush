import { mutation, query, type QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { authComponent } from "./auth";

const MAX_LABEL = 64;
const MAX_LINKS = 10;

async function isOwner(ctx: QueryCtx, projectId: Id<"projects">, userId: string): Promise<boolean> {
  const project = await ctx.db.get(projectId);
  return project?.ownerId === userId;
}

/**
 * The desktop says, each time it opens the phone's collection, that this project is the phone's on
 * this account. Only the owner can: a member of someone else's project cannot advertise it.
 */
export const announce = mutation({
  args: { projectId: v.id("projects"), label: v.string() },
  handler: async (ctx, { projectId, label }) => {
    const user = await authComponent.safeGetAuthUser(ctx);
    if (!user) throw new Error("not signed in");
    if (!(await isOwner(ctx, projectId, user._id))) throw new Error("not the owner of this project");
    const name = label.trim().slice(0, MAX_LABEL) || "PC";
    const existing = await ctx.db
      .query("phoneLinks")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, { label: name, updatedAt: Date.now() });
    } else {
      await ctx.db.insert("phoneLinks", { userId: user._id, projectId, label: name, updatedAt: Date.now() });
    }
  },
});

/** The desktops of this account a phone can link to, most recently seen first. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const user = await authComponent.safeGetAuthUser(ctx);
    if (!user) return [];
    const links = await ctx.db
      .query("phoneLinks")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .take(MAX_LINKS);
    const live = [];
    for (const link of links) {
      if (await isOwner(ctx, link.projectId, user._id)) {
        live.push({ projectId: link.projectId, label: link.label, updatedAt: link.updatedAt });
      }
    }
    return live.sort((a, b) => b.updatedAt - a.updatedAt);
  },
});
