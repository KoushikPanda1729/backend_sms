import { randomInt, randomUUID } from "crypto";
import bcrypt from "bcryptjs";
import { prisma } from "./prisma";
import { claimUsername, releaseUsername } from "./directory";

/**
 * Logins for every parent and teacher the school has on file, in one go. Nobody registers: the school creates the login and
 * the person only chooses their own password the first time they sign in (mustChangePassword, enforced by the server).
 *   Parent : username = admission number, first password = the guardian's 10-digit phone number.
 *   Teacher: username = their 10-digit phone number, first password = a random one the admin hands over (shown once).
 */
export type Audience = "PARENT" | "TEACHER";
export type Skipped = { name: string; reason: string };
export type Created = { name: string; username: string; password?: string };

/** The 10-digit Indian mobile number inside whatever was typed ("+91 98300-11111", "098300 11111"), or null. */
export function tenDigits(raw: string | null | undefined): string | null {
  let d = (raw ?? "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

const WORD = "abcdefghjkmnpqrstuvwxyz"; // no look-alikes (l, i, o)
/** 8 characters, letters and digits, easy to read aloud: meets the password rule. */
function randomPassword() {
  const pick = (set: string) => set[randomInt(set.length)];
  const chars = [pick(WORD), pick(WORD), pick(WORD), pick(WORD), pick("23456789"), pick("23456789"), pick(WORD), pick("23456789")];
  return chars.join("");
}

type Who = { id: string; label: string; username: string; password: string; role: Audience; link: { studentId?: string; staffId?: string }; displayName: string };

/** Who still has no login, and what it would be. People who cannot be given one are listed with the reason. */
async function plan(audience: Audience): Promise<{ todo: Who[]; skipped: Skipped[] }> {
  const todo: Who[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  const add = (w: Who) => (seen.has(w.username.toLowerCase()) ? skipped.push({ name: w.label, reason: "same username as someone else in this list" }) : (seen.add(w.username.toLowerCase()), todo.push(w)));

  if (audience === "PARENT") {
    const students = await prisma.student.findMany({
      where: { status: "ACTIVE", guardianUser: null },
      select: { id: true, name: true, admissionNo: true, guardianPhone: true, alternatePhone: true, class: { select: { name: true } }, section: { select: { name: true } } },
      orderBy: [{ class: { order: "asc" } }, { name: "asc" }],
    });
    for (const s of students) {
      const label = `${s.name} (${s.class.name} - ${s.section.name})`;
      const phone = tenDigits(s.guardianPhone) ?? tenDigits(s.alternatePhone);
      const username = s.admissionNo.trim();
      if (!phone) skipped.push({ name: label, reason: "no valid guardian phone number" });
      else if (!/^\S{3,40}$/.test(username)) skipped.push({ name: label, reason: "admission number can't be a username" });
      else add({ id: randomUUID(), label, username, password: phone, role: "PARENT", link: { studentId: s.id }, displayName: `Parent of ${s.name}` });
    }
  } else {
    const staff = await prisma.staff.findMany({ where: { status: "ACTIVE", isTeaching: true, user: null }, select: { id: true, name: true, phone: true }, orderBy: { name: "asc" } });
    for (const t of staff) {
      const phone = tenDigits(t.phone);
      if (!phone) skipped.push({ name: t.name, reason: "no valid phone number" });
      else add({ id: randomUUID(), label: t.name, username: phone, password: randomPassword(), role: "TEACHER", link: { staffId: t.id }, displayName: t.name });
    }
  }
  return { todo, skipped };
}

/** How many would be created and who would be left out, without changing anything. */
export async function previewLogins(audience: Audience) {
  const { todo, skipped } = await plan(audience);
  return { wouldCreate: todo.length, skipped };
}

export async function createLogins(audience: Audience, school: { id: string; code: string }) {
  const { todo, skipped } = await plan(audience);
  const created: Created[] = [];
  for (const w of todo) {
    // A name already used by a login in another school: add this school's code after it.
    let username = w.username;
    if (!(await claimUsername(school.id, w.id, username))) {
      username = `${w.username}.${school.code}`;
      if (!(await claimUsername(school.id, w.id, username))) {
        skipped.push({ name: w.label, reason: "username already taken" });
        continue;
      }
    }
    try {
      // The first password is temporary (cost 8 keeps hundreds of logins quick); it is hashed properly when the person changes it.
      const passwordHash = await bcrypt.hash(w.password, 8);
      await prisma.user.create({ data: { id: w.id, username, passwordHash, role: w.role, ...w.link, displayName: w.displayName, mustChangePassword: true } });
      created.push({ name: w.label, username, ...(audience === "TEACHER" ? { password: w.password } : {}) });
    } catch (e) {
      await releaseUsername(school.id, w.id);
      skipped.push({ name: w.label, reason: e instanceof Error ? "could not be saved" : "could not be saved" });
    }
  }
  return { created, skipped };
}
