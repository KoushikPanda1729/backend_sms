import bcrypt from "bcryptjs";
import { check, client, clearLimits, cookieOf, section, startServer, summary, PASS, SUPER_PASS, SUPER_USER } from "./helpers";
import { platformDb } from "../../src/lib/registry";
import { createSchool, deleteSchool, setModules } from "../../src/lib/school-admin";
import { getSchool } from "../../src/lib/schools";
import { claimUsername } from "../../src/lib/directory";
import { ALL_MODULES, POLICY, type Role } from "../../src/lib/policy";
import { prisma } from "../../src/lib/prisma";
import { runAsSchool, schoolRef } from "../../src/lib/tenant";
import { totpCode } from "../../src/lib/auth-core";

/**
 * Who may do what: every role against every resource (read and write, including upper-case and encoded paths), disabled
 * modules, token cross-use, refresh-token reuse, rate limits, and attempts to create or escalate users.
 */
const S = "chks";
const db = platformDb();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { base, stop } = await startServer();
  const call = client(base);
  try {
    if (await getSchool(S)) await deleteSchool(S, S);
    clearLimits();
    const { school, deviceKey } = await createSchool({ code: S, name: "Security Check", adminUsername: "admin_chks", adminPassword: PASS });
    const ref = schoolRef(S);

    // Logins for every role, made directly in the school (they exist before the API is exercised).
    const ids: Record<string, string> = {};
    const mk = async (username: string, role: Role, extra: Record<string, unknown> = {}) =>
      runAsSchool(ref, async () => {
        const u = await prisma.user.create({ data: { username, passwordHash: await bcrypt.hash(PASS, 4), role, ...extra } });
        await claimUsername(school.id, u.id, username);
        ids[username] = u.id;
        return u;
      });
    const klass = await runAsSchool(ref, () => prisma.class.findFirstOrThrow({ include: { sections: true } }));
    const stu = (n: string, adm: string) =>
      runAsSchool(ref, () => prisma.student.create({ data: { name: n, admissionNo: adm, classId: klass.id, sectionId: klass.sections[0].id, guardianPhone: "9000000000" } }));
    const [kid, other] = [await stu("Kid", "CHK001"), await stu("Other Kid", "CHK002")];
    await mk("acct_chks", "ACCOUNTANT");
    await mk("teach_chks", "TEACHER");
    await mk("recep_chks", "RECEPTIONIST");
    await mk("parent_chks", "PARENT", { studentId: kid.id });
    await mk("limited_chks", "ADMIN", { pageAccess: ["Dashboard"] });
    const login = async (u: string) => (await call("POST", "/auth/login", { body: { username: u, password: PASS } })).body.token as string;
    const T: Record<string, string> = { ADMIN: await login("admin_chks"), ACCOUNTANT: await login("acct_chks"), TEACHER: await login("teach_chks"), RECEPTIONIST: await login("recep_chks"), PARENT: await login("parent_chks"), LIMITED: await login("limited_chks") };
    check("every role can log in", Object.values(T).every(Boolean));

    section("Policy table: every role x every resource, read and write");
    const roles: Role[] = ["ACCOUNTANT", "TEACHER", "RECEPTIONIST"];
    let wrong: string[] = [];
    for (const res of Object.keys(POLICY)) {
      for (const role of roles) {
        const r = await call("GET", res === "users" ? "/users/me" : `/${res}`, { token: T[role] }); // /users itself is full-admin only, in the route
        if ((r.status === 403) !== !POLICY[res].read.includes(role)) wrong.push(`GET /${res} as ${role} -> ${r.status}`);
        if (res === "users") continue; // its writes are checked in the users routes (full admin only), below
        const w = await call("DELETE", `/${res}/zz-no-such-id`, { token: T[role] });
        if ((w.status === 403) !== !POLICY[res].write.includes(role)) wrong.push(`DELETE /${res} as ${role} -> ${w.status}`);
      }
    }
    check(`${Object.keys(POLICY).length} resources x 3 roles x read/write all match the table`, wrong.length === 0, wrong.slice(0, 6));
    wrong = [];
    for (const res of Object.keys(POLICY)) if ((await call("GET", `/${res}`, { token: T.ADMIN })).status === 403) wrong.push(res);
    check("ADMIN is never refused on a listed resource", wrong.length === 0, wrong);
    check("default deny: an unlisted path is ADMIN only", (await call("GET", "/totally-unlisted", { token: T.TEACHER })).status === 403 && (await call("GET", "/totally-unlisted", { token: T.ADMIN })).status === 404);

    section("Case variants and encoded paths cannot slip past");
    for (const p of ["/Fee-Records", "/FEE-RECORDS", "/fee-RECORDS", "/%66ee-records", "/%46EE-records"]) {
      check(`TEACHER on ${p} is refused`, (await call("GET", p, { token: T.TEACHER })).status === 403);
      check(`ACCOUNTANT on ${p} is allowed`, (await call("GET", p, { token: T.ACCOUNTANT })).status !== 403);
    }
    check("TEACHER writing /STUDENTS is refused", (await call("DELETE", "/STUDENTS/x", { token: T.TEACHER })).status === 403);
    check("TEACHER on /Accounts is refused", (await call("GET", "/Accounts", { token: T.TEACHER })).status === 403);

    section("Modules: the platform switches them per school");
    await setModules(S, ALL_MODULES.filter((m) => !m.startsWith("fees.")));
    for (const p of ["/fee-records", "/Fee-Records", "/FEE-HEADS"]) check(`fees off: ADMIN on ${p} refused`, (await call("GET", p, { token: T.ADMIN })).status === 403);
    check("other modules still work", (await call("GET", "/students", { token: T.ADMIN })).status === 200);
    await setModules(S, ALL_MODULES);
    check("fees back on", (await call("GET", "/fee-records", { token: T.ADMIN })).status !== 403);

    section("Sub-modules: pick pieces of a module");
    const pagesOff = async () => (await call("GET", "/users/me", { token: T.ADMIN })).body.disabledPages as string[];
    check("everything on: no page is hidden", (await pagesOff()).length === 0);
    await setModules(S, ALL_MODULES.filter((m) => m !== "fees.annual"));
    check("only 'annual program & extra fees' off: its API is refused", (await call("GET", "/additional-fees", { token: T.ADMIN })).status === 403 && (await call("GET", "/Additional-Fees", { token: T.ADMIN })).status === 403);
    check("…but the rest of fees still works", (await call("GET", "/fee-records", { token: T.ADMIN })).status !== 403 && (await call("GET", "/fee-heads", { token: T.ADMIN })).status !== 403);
    const hidden = await pagesOff();
    check("…and exactly its page is hidden from the sidebar", hidden.length === 1 && hidden[0] === "/fee-master-additional-fees", hidden);
    await setModules(S, ["fees.annual"]);
    const st = await call("GET", "/users/me", { token: T.ADMIN });
    check("choosing a sub-module also turns on what it needs (collection, fee heads)", (await call("GET", "/fee-records", { token: T.ADMIN })).status !== 403 && (await call("GET", "/fee-heads", { token: T.ADMIN })).status !== 403 && !st.body.disabledPages.includes("/students-fees"), st.body.disabledPages);
    check("…and nothing else is on (attendance refused)", (await call("GET", "/attendance", { token: T.ADMIN })).status === 403);
    await setModules(S, ["exams"]);
    check("an old whole-module name still means all its sub-modules", (await call("GET", "/marks", { token: T.ADMIN })).status !== 403 && (await call("GET", "/results", { token: T.ADMIN })).status !== 403 && (await call("GET", "/exam-routine", { token: T.ADMIN })).status !== 403);
    check("always-on paths stay on whatever is chosen", (await call("GET", "/students", { token: T.ADMIN })).status === 200 && (await call("GET", "/classes", { token: T.ADMIN })).status === 200 && (await call("GET", "/users/me", { token: T.ADMIN })).status === 200);
    await setModules(S, ALL_MODULES);

    section("Modules: the school's admin narrows them per role (never widens)");
    const put = (body: unknown, token = T.ADMIN) => call("PUT", "/roles/permissions", { token, body });
    check("admin switches ONE sub-module (marks entry) off for TEACHER", (await put({ role: "TEACHER", module: "exams.marks", enabled: false })).status === 200 && (await call("GET", "/marks", { token: T.TEACHER })).status === 403 && (await call("GET", "/exam-setups", { token: T.TEACHER })).status !== 403);
    check("…and TEACHER's sidebar hides just that page", ((await call("GET", "/users/me", { token: T.TEACHER })).body.disabledPages as string[]).includes("/exam-marks-entry"));
    await put({ role: "TEACHER", module: "exams.marks", enabled: true });
    check("admin switches attendance off for TEACHER", (await put({ role: "TEACHER", module: "attendance", enabled: false })).status === 200);
    check("TEACHER is then refused, also in upper case", (await call("GET", "/attendance", { token: T.TEACHER })).status === 403 && (await call("GET", "/ATTENDANCE", { token: T.TEACHER })).status === 403);
    check("RECEPTIONIST is not affected", (await call("GET", "/attendance", { token: T.RECEPTIONIST })).status !== 403);
    check("switching it back on restores TEACHER", (await put({ role: "TEACHER", module: "attendance", enabled: true })).status === 200 && (await call("GET", "/attendance", { token: T.TEACHER })).status !== 403);
    await put({ role: "TEACHER", module: "fees", enabled: true });
    check("enabling a module does NOT widen the policy (TEACHER still refused on fees)", (await call("GET", "/fee-records", { token: T.TEACHER })).status === 403);
    check("ADMIN can't be narrowed", (await put({ role: "ADMIN", module: "fees", enabled: false })).status === 400);
    check("a module the platform did not enable can't be switched", (await put({ role: "TEACHER", module: "nonsense", enabled: false })).status === 400);
    check("a TEACHER can't change permissions", (await put({ role: "TEACHER", module: "fees", enabled: true }, T.TEACHER)).status === 403);
    check("a page-limited admin can't change permissions", (await put({ role: "TEACHER", module: "fees", enabled: true }, T.LIMITED)).status === 403);

    section("Parent logins: an explicit allowlist");
    check("own child's record", (await call("GET", `/students/${kid.id}`, { token: T.PARENT })).status === 200);
    check("another child's record refused", (await call("GET", `/students/${other.id}`, { token: T.PARENT })).status === 403);
    check("the student list refused", (await call("GET", "/students", { token: T.PARENT })).status === 403);
    check("shared notices readable, in any case", (await call("GET", "/notices", { token: T.PARENT })).status === 200 && (await call("GET", "/NOTICES", { token: T.PARENT })).status === 200);
    check("fees readable (own child only), also upper case", (await call("GET", "/fee-records", { token: T.PARENT })).status === 200 && (await call("GET", "/FEE-RECORDS", { token: T.PARENT })).status === 200);
    check("a parent can't read another child through ?studentId", (await call("GET", `/fee-records?studentId=${other.id}`, { token: T.PARENT })).body.every?.((r: any) => r.studentId === kid.id) ?? true);
    check("any write is refused", (await call("POST", "/notices", { token: T.PARENT, body: {} })).status === 403 && (await call("DELETE", "/notices/x", { token: T.PARENT })).status === 403);
    check("accounts refused in any case", (await call("GET", "/Accounts", { token: T.PARENT })).status === 403);

    section("Tokens: tenant and platform tokens are not interchangeable");
    const sup = await call("POST", "/super/login", { body: { username: SUPER_USER, password: SUPER_PASS } });
    check("platform login works", sup.status === 200);
    const one = await call("POST", "/auth/login", { body: { username: SUPER_USER.toUpperCase(), password: SUPER_PASS } });
    check("the platform admin signs in through the ONE login form (/auth/login)", one.status === 200 && one.body.kind === "super" && one.body.user.role === "SUPER", one.body);
    check("…and that token works on /super but not inside a school", (await call("GET", "/super/schools", { token: one.body.token })).status === 200 && (await call("GET", "/students", { token: one.body.token })).status === 401);
    check("a wrong platform password through the same form is refused", (await call("POST", "/auth/login", { body: { username: SUPER_USER, password: "wrong-wrong-1" } })).status === 401);
    clearLimits();
    check("a school can't take the platform admin's username", (await call("POST", "/users", { token: T.ADMIN, body: { username: SUPER_USER, password: "Passw0rdX", role: "TEACHER", staffId: "none" } })).status !== 201);
    check("a school token is refused on /super", (await call("GET", "/super/schools", { token: T.ADMIN })).status === 401);
    check("a platform token is refused inside a school", (await call("GET", "/students", { token: sup.body.token })).status === 401 && (await call("GET", "/users/me", { token: sup.body.token })).status === 401);
    check("a tampered token is refused", (await call("GET", "/users/me", { token: T.ADMIN.slice(0, -3) + "abc" })).status === 401);
    check("no token is refused", (await call("GET", "/students")).status === 401);

    section("Refresh tokens rotate; reuse closes the session");
    clearLimits();
    const l1 = await call("POST", "/auth/login", { body: { username: "admin_chks", password: PASS } });
    const c1 = cookieOf(l1, "refresh")!;
    check("login sets an httpOnly refresh cookie on /auth", !!c1 && l1.cookies.some((c) => /HttpOnly/i.test(c) && /Path=\/auth/.test(c)));
    check("the access token is not in a cookie, and lasts 15 minutes", l1.body.expiresIn === 900 && !l1.cookies.some((c) => c.includes(l1.body.token)));
    const r1 = await call("POST", "/auth/refresh", { cookie: c1 });
    const c2 = cookieOf(r1, "refresh")!;
    check("refresh gives a new access token and a NEW refresh token", r1.status === 200 && !!c2 && c2 !== c1 && r1.body.token);
    check("the refreshed access token works", (await call("GET", "/users/me", { token: r1.body.token })).status === 200);
    const twin = await call("POST", "/auth/refresh", { cookie: c1 }); // a second tab with the same cookie, right away
    check("the just-replaced token, within seconds: new access token, no new cookie, session stays", twin.status === 200 && !!twin.body.token && !cookieOf(twin, "refresh") && (await call("GET", "/users/me", { token: r1.body.token })).status === 200, twin.status);
    const l3 = await call("POST", "/auth/login", { body: { username: "admin_chks", password: PASS } });
    const both = await Promise.all([1, 2].map(() => call("POST", "/auth/refresh", { cookie: cookieOf(l3, "refresh")! })));
    check("two refreshes at the same moment both succeed", both.every((r) => r.status === 200), both.map((r) => r.status));
    await db.$executeRawUnsafe(`UPDATE public."Session" SET "rotatedAt" = now() - interval '1 minute' WHERE "schoolId" = $1`, school.id);
    const reuse = await call("POST", "/auth/refresh", { cookie: c1 });
    check("using the OLD refresh token again is refused", reuse.status === 401, reuse.status);
    check("…which also closes the session (the new refresh token is dead)", (await call("POST", "/auth/refresh", { cookie: c2 })).status === 401);
    check("…and the session's access token stops working", (await call("GET", "/users/me", { token: r1.body.token })).status === 401);
    const m = await call("POST", "/auth/login", { body: { username: "admin_chks", password: PASS }, headers: { "x-client": "mobile" } });
    check("mobile gets the refresh token in the body, no cookie", !!m.body.refreshToken && !cookieOf(m, "refresh"));
    const m2 = await call("POST", "/auth/refresh", { body: { refreshToken: m.body.refreshToken }, headers: { "x-client": "mobile" } });
    check("mobile refresh works and rotates", m2.status === 200 && m2.body.refreshToken && m2.body.refreshToken !== m.body.refreshToken);
    const lo = await call("POST", "/auth/login", { body: { username: "admin_chks", password: PASS } });
    await call("POST", "/auth/logout", { cookie: cookieOf(lo, "refresh")! });
    check("logout closes the session", (await call("GET", "/users/me", { token: lo.body.token })).status === 401);

    section("Origin guard");
    check("a browser POST from another website is refused", (await call("POST", "/auth/login", { body: { username: "x", password: "y" }, headers: { origin: "http://evil.example" } })).status === 403);
    check("from the web app's own address it goes through", (await call("POST", "/auth/login", { body: { username: "x", password: "y" }, headers: { origin: "http://localhost:3000" } })).status === 401);

    section("Users: creating and escalating");
    const staff = (n: string, phone: string) => runAsSchool(ref, () => prisma.staff.create({ data: { name: n, role: "Teacher", department: "X", phone, email: `${n}@x.test`, isTeaching: true } }));
    const [s1, s2, s3] = [await staff("StaffOne", "9100000001"), await staff("StaffTwo", "9100000002"), await staff("StaffThree", "9100000003")];
    const mkUser = (body: unknown, token = T.ADMIN) => call("POST", "/users", { token, body });
    check("a TEACHER can't create users", (await mkUser({ username: "evil1", password: "Passw0rdX", role: "ADMIN", staffId: s1.id }, T.TEACHER)).status === 403);
    check("a page-limited admin can't create users", (await mkUser({ username: "evil2", password: "Passw0rdX", role: "ADMIN", staffId: s1.id }, T.LIMITED)).status === 403);
    check("an unknown role is refused", (await mkUser({ username: "evil3", password: "Passw0rdX", role: "SUPERUSER", staffId: s1.id })).status === 400);
    check("a weak password is refused", (await mkUser({ username: "weak1", password: "abc", role: "TEACHER", staffId: s1.id })).status === 400 && (await mkUser({ username: "weak2", password: "abcdefghij", role: "TEACHER", staffId: s1.id })).status === 400);
    check("a bad username is refused", (await mkUser({ username: "a b", password: "Passw0rdX", role: "TEACHER", staffId: s1.id })).status === 400);
    const c = await mkUser({ username: "Teacher_One", password: "Passw0rdX", role: "TEACHER", staffId: s1.id });
    check("admin creates a TEACHER login", c.status === 201 && c.body.role === "TEACHER" && !c.body.passwordHash, c.body);
    check("the new login works", (await call("POST", "/auth/login", { body: { username: "teacher_one", password: "Passw0rdX" } })).status === 200);
    check("a username differing only in case is taken (409)", (await mkUser({ username: "TEACHER_ONE", password: "Passw0rdX", role: "TEACHER", staffId: s2.id })).status === 409);
    check("one employee can't get two logins", (await mkUser({ username: "teacher_dup", password: "Passw0rdX", role: "TEACHER", staffId: s1.id })).status === 409);
    check("a PARENT login needs a student", (await mkUser({ username: "par_x", password: "Passw0rdX", role: "PARENT" })).status === 400);
    const uid = c.body.id as string;

    const tok1 = await login2("teacher_one", "Passw0rdX");
    check("before the change the login works", (await call("GET", "/users/me", { token: tok1 })).status === 200);
    check("admin can't escalate someone into a PARENT", (await call("PUT", `/users/${uid}`, { token: T.ADMIN, body: { role: "PARENT" } })).status === 400);
    check("admin changes the role", (await call("PUT", `/users/${uid}`, { token: T.ADMIN, body: { role: "RECEPTIONIST" } })).status === 200);
    check("…which signs that person out everywhere", (await call("GET", "/users/me", { token: tok1 })).status === 401);
    const tok2 = await login2("teacher_one", "Passw0rdX");
    await call("PUT", `/users/${uid}`, { token: T.ADMIN, body: { password: "NewPassw0rd9" } });
    check("a password change signs them out too", (await call("GET", "/users/me", { token: tok2 })).status === 401);
    check("and the old password no longer works", (await call("POST", "/auth/login", { body: { username: "teacher_one", password: "Passw0rdX" } })).status === 401);
    const tok3 = await login2("teacher_one", "NewPassw0rd9");
    await call("PUT", `/users/${uid}`, { token: T.ADMIN, body: { status: "INACTIVE" } });
    check("turning a login off ends its session and blocks login", (await call("GET", "/users/me", { token: tok3 })).status === 401 && (await call("POST", "/auth/login", { body: { username: "teacher_one", password: "NewPassw0rd9" } })).status === 403);
    await call("PUT", `/users/${uid}`, { token: T.ADMIN, body: { status: "ACTIVE" } });

    const me = (await call("GET", "/users/me", { token: T.ADMIN })).body;
    const myId = ids["admin_chks"] ?? (await runAsSchool(ref, () => prisma.user.findFirstOrThrow({ where: { username: "admin_chks" } }))).id;
    check("admin can't turn off their own login", (await call("PUT", `/users/${myId}`, { token: T.ADMIN, body: { status: "INACTIVE" } })).status === 400);
    check("admin can't demote themselves", (await call("PUT", `/users/${myId}`, { token: T.ADMIN, body: { role: "TEACHER" } })).status === 400);
    check("admin can't limit or rename themselves", (await call("PUT", `/users/${myId}`, { token: T.ADMIN, body: { pageAccess: ["Dashboard"] } })).status === 400 && (await call("PUT", `/users/${myId}`, { token: T.ADMIN, body: { username: "renamed" } })).status === 400);
    check("admin can't delete themselves", (await call("DELETE", `/users/${myId}`, { token: T.ADMIN })).status === 400);
    void me;

    // Two-step login
    const set = await call("POST", "/auth/2fa/setup", { token: await login2("teacher_one", "NewPassw0rd9") });
    check("2FA setup returns a secret", set.status === 200 && /^[A-Z2-7]{32}$/.test(set.body.secret), set.body);
    const t2 = await login2("teacher_one", "NewPassw0rd9");
    await call("POST", "/auth/2fa/enable", { token: t2, body: { code: totpCode(set.body.secret) } });
    clearLimits();
    const no = await call("POST", "/auth/login", { body: { username: "teacher_one", password: "NewPassw0rd9" } });
    check("with 2FA on, login without a code is refused and asks for it", no.status === 401 && no.body.totpRequired === true);
    check("a wrong code is refused", (await call("POST", "/auth/login", { body: { username: "teacher_one", password: "NewPassw0rd9", totp: "000000" } })).status === 401);
    check("the right code lets them in", (await call("POST", "/auth/login", { body: { username: "teacher_one", password: "NewPassw0rd9", totp: totpCode(set.body.secret) } })).status === 200);
    check("admin can reset someone's 2FA", (await call("POST", `/users/${uid}/reset-2fa`, { token: T.ADMIN })).status === 200 && (await call("POST", "/auth/login", { body: { username: "teacher_one", password: "NewPassw0rd9" } })).status === 200);

    check("admin deletes a login", (await call("DELETE", `/users/${uid}`, { token: T.ADMIN })).status === 204);
    check("…its username is released and can be used again", (await mkUser({ username: "teacher_one", password: "Passw0rdX", role: "TEACHER", staffId: s3.id })).status === 201);

    section("Generic CRUD: nothing nested, no ids, no prototype keys");
    const evil = JSON.parse(`{"title":"crud-test","message":"m","audienceLabel":"All","date":"2026-12-01","priority":"NORMAL","id":"forced-id","createdAt":"2000-01-01","__proto__":{"admin":true},"nested":{"connect":{"id":"x"}}}`);
    const n = await call("POST", "/notices", { token: T.ADMIN, body: evil });
    check("a notice with id / nested / __proto__ fields is created without them", n.status === 201 && n.body.id !== "forced-id" && (({}) as any).admin === undefined, n.body);

    section("Audit trail inside the school");
    await call("DELETE", `/notices/${n.body.id}`, { token: T.ADMIN });
    await wait(600);
    const rows = await runAsSchool(ref, () => prisma.auditLog.findMany());
    check("the delete is recorded", rows.some((r) => r.method === "DELETE" && r.path === `/notices/${n.body.id}`), rows.map((r) => r.method + " " + r.path));
    check("creating a user is recorded", rows.some((r) => r.method === "POST" && r.path === "/users"));
    check("a plain read is not recorded", !rows.some((r) => r.method === "GET"));
    check("passwords and values are never stored", !JSON.stringify(rows).includes("Passw0rdX") && !JSON.stringify(rows).includes("NewPassw0rd9"));

    section("Machine key");
    check("a wrong machine key is refused", (await call("POST", "/device/ping", { headers: { "x-device-key": "nope" }, body: {} })).status === 401);
    check("no machine key is refused", (await call("POST", "/device/ping", { body: {} })).status === 401);
    check("the school's key works and reaches only that school", (await call("POST", "/device/ping", { headers: { "x-device-key": deviceKey }, body: {} })).status === 200 && (await runAsSchool(ref, () => prisma.deviceState.count())) === 1);

    section("Rate limits");
    clearLimits();
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) codes.push((await call("POST", "/auth/login", { body: { username: "ratelimit_user", password: "wrong" } })).status);
    check("per-username limit: the 9th wrong try gets 429", codes.slice(0, 8).every((c) => c === 401) && codes[8] === 429, codes);
    clearLimits();
    let hit = 0;
    for (let i = 0; i < 32; i++) if ((await call("POST", "/auth/login", { body: { username: `ip_user_${i}`, password: "wrong" } })).status === 429) hit++;
    check("per-IP limit: after 30 tries from one address, 429", hit >= 1, hit);
    clearLimits();
    const sc: number[] = [];
    for (let i = 0; i < 7; i++) sc.push((await call("POST", "/super/login", { body: { username: SUPER_USER, password: "wrong-wrong-1" } })).status);
    check("platform login is limited too", sc.includes(429), sc);
    clearLimits();
    check("a correct login still works after the limits reset", (await call("POST", "/auth/login", { body: { username: "admin_chks", password: PASS } })).status === 200);

    async function login2(u: string, p: string) {
      clearLimits();
      return (await call("POST", "/auth/login", { body: { username: u, password: p } })).body.token as string;
    }
  } finally {
    await deleteSchool(S, S).catch(() => {});
    await stop();
    await db.$disconnect();
  }
}
main()
  .then(() => process.exit(summary("security") ? 0 : 1))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
