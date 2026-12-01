import { Router } from "express";
import { prisma } from "../lib/prisma";
import { requireFullAdmin } from "../middleware/auth";
import { CATALOG, ROLES, isKnownModule, parentOf } from "../lib/policy";
import { dropAuthCache } from "../lib/auth-core";

/**
 * The school's admin switches modules on or off for each role. It can only NARROW what the platform enabled for the school
 * and what the policy table allows (lib/policy.ts), never widen it, and ADMIN can't be narrowed (so nobody locks themselves out).
 */
export const rolesRouter = Router();
rolesRouter.use(requireFullAdmin);

rolesRouter.get("/permissions", async (req, res) => {
  const off = await prisma.rolePermission.findMany({ where: { enabled: false }, orderBy: [{ role: "asc" }, { module: "asc" }] });
  res.json({ roles: ROLES.filter((r) => r !== "ADMIN"), modules: req.school!.modules, catalog: CATALOG, off: off.map((o) => ({ role: o.role, module: o.module })) });
});

// Body: { role, module, enabled }
rolesRouter.put("/permissions", async (req, res) => {
  const { role, module, enabled } = (req.body ?? {}) as { role?: string; module?: string; enabled?: boolean };
  if (!role || !(ROLES as string[]).includes(role) || role === "ADMIN") return void res.status(400).json({ error: "role: Pick a role other than ADMIN" });
  // a sub-module the school has, or a whole module of which it has at least one
  const on = req.school!.modules;
  if (!module || !isKnownModule(module) || !(on.includes(module) || on.some((s) => parentOf(s) === module))) return void res.status(400).json({ error: "module: Not enabled for this school" });
  if (typeof enabled !== "boolean") return void res.status(400).json({ error: "enabled: true or false" });
  await prisma.rolePermission.upsert({ where: { role_module: { role: role as never, module } }, create: { role: role as never, module, enabled }, update: { enabled } });
  dropAuthCache();
  res.json({ ok: true });
});
