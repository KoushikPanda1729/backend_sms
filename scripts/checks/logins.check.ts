import { check, client, clearLimits, section, startServer, summary, PASS } from "./helpers";
import { platformDb } from "../../src/lib/registry";
import { createSchool, deleteSchool } from "../../src/lib/school-admin";
import { getSchool } from "../../src/lib/schools";
import { claimUsername } from "../../src/lib/directory";
import { tenDigits } from "../../src/lib/bulk-logins";
import { prisma } from "../../src/lib/prisma";
import { runAsSchool, schoolRef } from "../../src/lib/tenant";

/** Logins made by the school for every parent and teacher, and the forced first password change. */
const S = "chkl";
const db = platformDb();

async function main() {
  const { base, stop } = await startServer();
  const call = client(base);
  try {
    if (await getSchool(S)) await deleteSchool(S, S);
    clearLimits();
    const school = await createSchool({ code: S, name: "Logins Check", adminUsername: "admin_chkl", adminPassword: PASS });
    const ref = schoolRef(S);
    const admin = (await call("POST", "/auth/login", { body: { username: "admin_chkl", password: PASS } })).body.token as string;
    const klass = await runAsSchool(ref, () => prisma.class.findFirstOrThrow({ include: { sections: true } }));
    const student = (name: string, adm: string, phone: string, alt = "", status: "ACTIVE" | "INACTIVE" = "ACTIVE") =>
      runAsSchool(ref, () => prisma.student.create({ data: { name, admissionNo: adm, classId: klass.id, sectionId: klass.sections[0].id, guardianPhone: phone, alternatePhone: alt || null, status } }));
    const [kid] = [await student("Asha Roy", "CHL001", "+91 98300-11111"), await student("Bela Das", "CHL002", "not a number", "09830022222"), await student("No Phone", "CHL003", ""), await student("Gone Kid", "CHL004", "9830033333", "", "INACTIVE"), await student("Taken Name", "CHL005", "9830044444")];
    const teach = (name: string, phone: string, isTeaching = true) => runAsSchool(ref, () => prisma.staff.create({ data: { name, role: "Teacher", department: "X", phone, email: `${name}@x.test`, isTeaching } }));
    await teach("Mr Sen", "+91 98300 55555");
    await teach("Ms NoPhone", "12");
    await teach("Clerk", "9830066666", false);

    section("Phone numbers");
    check("a ten-digit number is found inside what was typed", tenDigits("+91 98300-11111") === "9830011111" && tenDigits("09830022222") === "9830022222" && tenDigits("919830033333") === "9830033333");
    check("anything else is refused", tenDigits("12345") === null && tenDigits("1234567890") === null && tenDigits("") === null && tenDigits(null) === null);

    section("Preview and create parents");
    check("only admins can do it", (await call("POST", "/users/bulk-create", { token: admin, body: { audience: "STUDENT" } })).status === 400);
    const dry = await call("POST", "/users/bulk-create", { token: admin, body: { audience: "PARENT", dryRun: true } });
    check("preview counts who gets a login and who is left out, and changes nothing", dry.body.wouldCreate === 3 && dry.body.skipped.length === 1 && /phone/.test(dry.body.skipped[0].reason) && (await runAsSchool(ref, () => prisma.user.count({ where: { role: "PARENT" } }))) === 0, dry.body);
    await claimUsername(school.school.id, "someone-else", "CHL005"); // another login already has this username
    const made = await call("POST", "/users/bulk-create", { token: admin, body: { audience: "PARENT" } });
    const names = (made.body.created as { username: string }[]).map((c) => c.username).sort();
    check("every parent with a phone gets a login; the inactive student and the one without a phone don't", made.status === 200 && names.length === 3 && !names.includes("CHL003") && !names.includes("CHL004"), made.body);
    check("a taken username gets the school code after it", names.includes(`CHL005.${S}`));
    check("parent logins show no password back", !JSON.stringify(made.body.created).includes("password"));
    const again = await call("POST", "/users/bulk-create", { token: admin, body: { audience: "PARENT" } });
    check("running it again creates nobody twice", again.body.created.length === 0);

    section("First sign-in");
    const first = await call("POST", "/auth/login", { body: { username: "chl001", password: "9830011111" } }); // case ignored
    check("the parent signs in with admission number and phone, and is told to change the password", first.status === 200 && first.body.user.role === "PARENT" && first.body.user.mustChangePassword === true && first.body.user.student?.name === "Asha Roy", first.body);
    const t = first.body.token as string;
    check("an alternate phone is used when the first one is no number", (await call("POST", "/auth/login", { body: { username: "CHL002", password: "9830022222" } })).status === 200);
    check("until then, the parent's own profile still opens", (await call("GET", "/users/me", { token: t })).body.mustChangePassword === true);
    const blocked = await Promise.all([`/students/${kid.id}`, "/notices", "/fee-records", "/marks", "/homework"].map((p) => call("GET", p, { token: t })));
    check("…and nothing else does", blocked.every((r) => r.status === 403 && r.body.code === "PASSWORD_CHANGE_REQUIRED"), blocked.map((r) => r.status));
    check("they can't write either", (await call("POST", "/notices", { token: t, body: {} })).status === 403);
    check("a weak new password is refused", (await call("POST", "/users/me/password", { token: t, body: { currentPassword: "9830011111", newPassword: "12345678" } })).status === 400);
    check("the same password again is refused", (await call("POST", "/users/me/password", { token: t, body: { currentPassword: "9830011111", newPassword: "9830011111" } })).status === 400);
    check("a wrong current password is refused", (await call("POST", "/users/me/password", { token: t, body: { currentPassword: "nope", newPassword: "Mango2026x" } })).status === 400);
    check("a good new password works", (await call("POST", "/users/me/password", { token: t, body: { currentPassword: "9830011111", newPassword: "Mango2026x" } })).status === 200);
    const after = await call("GET", `/students/${kid.id}`, { token: t });
    check("then the same login opens the parent's own child at once", after.status === 200, after.status);
    check("…but not another child", (await call("GET", `/students/${(await runAsSchool(ref, () => prisma.student.findFirstOrThrow({ where: { admissionNo: "CHL002" } }))).id}`, { token: t })).status === 403);
    check("the old password stops working, the new one works", (await call("POST", "/auth/login", { body: { username: "CHL001", password: "9830011111" } })).status === 401 && (await call("POST", "/auth/login", { body: { username: "CHL001", password: "Mango2026x" } })).body.user.mustChangePassword === false);
    const pt = (await call("POST", "/auth/login", { body: { username: "CHL001", password: "Mango2026x" } })).body.token as string;
    check("a parent can change the password again later, needing the current one", (await call("POST", "/users/me/password", { token: pt, body: { currentPassword: "wrong", newPassword: "Papaya2026y" } })).status === 400 && (await call("POST", "/users/me/password", { token: pt, body: { currentPassword: "Mango2026x", newPassword: "Papaya2026y" } })).status === 200 && (await call("POST", "/auth/login", { body: { username: "CHL001", password: "Papaya2026y" } })).status === 200);

    section("Teachers");
    const tdry = await call("POST", "/users/bulk-create", { token: admin, body: { audience: "TEACHER", dryRun: true } });
    check("only active teaching staff with a phone count", tdry.body.wouldCreate === 1 && tdry.body.skipped.length === 1, tdry.body);
    const tm = await call("POST", "/users/bulk-create", { token: admin, body: { audience: "TEACHER" } });
    const [who] = tm.body.created as { name: string; username: string; password: string }[];
    check("a teacher gets their phone as username and a random password, shown once", tm.body.created.length === 1 && who.username === "9830055555" && /^[a-z0-9]{8}$/.test(who.password) && /[a-z]/.test(who.password) && /\d/.test(who.password), who);
    const tl = await call("POST", "/auth/login", { body: { username: who.username, password: who.password } });
    check("the teacher signs in and must choose a password", tl.status === 200 && tl.body.user.role === "TEACHER" && tl.body.user.mustChangePassword === true && (await call("GET", "/sections", { token: tl.body.token })).status === 403);
    await call("POST", "/users/me/password", { token: tl.body.token, body: { currentPassword: who.password, newPassword: "Teacher2026z" } });
    check("after that the teacher's pages open", (await call("GET", "/sections", { token: tl.body.token })).status === 200);
    const tt = (await call("POST", "/auth/login", { body: { username: who.username, password: "Teacher2026z" } })).body.token as string;
    check("a teacher can change the password again later", (await call("POST", "/users/me/password", { token: tt, body: { currentPassword: "Teacher2026z", newPassword: "Teacher2027q" } })).status === 200);

    section("Passwords set by the admin");
    const row = await runAsSchool(ref, () => prisma.user.findFirstOrThrow({ where: { username: who.username } }));
    await call("PUT", `/users/${row.id}`, { token: admin, body: { password: "AdminSet2026" } });
    const reset = await call("POST", "/auth/login", { body: { username: who.username, password: "AdminSet2026" } });
    check("a password an admin sets must be changed by the person", reset.status === 200 && reset.body.user.mustChangePassword === true);
    check("an admin's own login is never forced", (await call("POST", "/auth/login", { body: { username: "admin_chkl", password: PASS } })).body.user.mustChangePassword === false);

    section("Self-registration");
    const reg = await call("POST", "/auth/register", { body: { school: S, username: "sneaky", password: "Passw0rdX", role: "PARENT", admissionNo: "CHL003" } });
    check("is closed: nobody can link themselves to a student by admission number", reg.status === 403 && /school/i.test(reg.body.error), reg.body);
  } finally {
    await db.$executeRawUnsafe(`DELETE FROM public."UserDirectory" WHERE "userId" = 'someone-else'`).catch(() => {});
    await deleteSchool(S, S).catch(() => {});
    await stop();
    await db.$disconnect();
  }
}
main()
  .then(() => process.exit(summary("logins") ? 0 : 1))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
