import { check, client, clearLimits, cookieOf, section, startServer, summary, PASS, SUPER_PASS, SUPER_USER } from "./helpers";
import bcrypt from "bcryptjs";
import { claimUsername } from "../../src/lib/directory";
import { platformDb } from "../../src/lib/registry";
import { addMonths, createSchool, deleteSchool, setModules } from "../../src/lib/school-admin";
import { ALL_MODULES } from "../../src/lib/policy";
import { getSchool, today } from "../../src/lib/schools";
import { prisma } from "../../src/lib/prisma";
import { runAsSchool, schoolRef } from "../../src/lib/tenant";

/** The platform admin's extras: plan and billing, branding, logins, announcements and the support role. */
const S = "chkp";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = platformDb();
const day = (offset: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

async function main() {
  const { base, stop } = await startServer();
  const call = client(base);
  try {
    if (await getSchool(S)) await deleteSchool(S, S);
    await db.$executeRawUnsafe(`DELETE FROM public."SuperAdmin" WHERE username = 'chk_support'`);
    clearLimits();
    await createSchool({ code: S, name: "Platform Check", adminUsername: "admin_chkp", adminPassword: PASS });
    const ref = schoolRef(S);
    const login = (u: string, p: string) => call("POST", "/auth/login", { body: { username: u, password: p } });
    const sup = (await login(SUPER_USER, SUPER_PASS)).body.token as string;
    let T = (await login("admin_chkp", PASS)).body.token as string;
    const path_ = `/super/schools/${S}`;
    const klass = await runAsSchool(ref, () => prisma.class.findFirstOrThrow({ include: { sections: true } }));
    const addStudent = (n: string) => runAsSchool(ref, () => prisma.student.create({ data: { name: n, admissionNo: n, classId: klass.id, sectionId: klass.sections[0].id, guardianPhone: "9000000000" } }));

    section("Plan, student limit and payments");
    check("bad limit and date are refused", (await call("PATCH", path_, { token: sup, body: { studentLimit: -1 } })).status === 400 && (await call("PATCH", path_, { token: sup, body: { expiresOn: "tomorrow" } })).status === 400);
    await addStudent("LIM1");
    await call("PATCH", path_, { token: sup, body: { studentLimit: 1, plan: "Basic" } });
    const full = await call("POST", "/students", { token: T, body: {} });
    check("at the limit a new admission is refused, also in upper case", full.status === 403 && /plan allows 1/.test(full.body.error) && (await call("POST", "/STUDENTS", { token: T, body: {} })).status === 403, full);
    await call("PATCH", path_, { token: sup, body: { studentLimit: null } });
    check("without a limit it reaches normal validation", (await call("POST", "/students", { token: T, body: {} })).status === 400);
    await call("PATCH", path_, { token: sup, body: { expiresOn: day(0) } });
    check("works on the expiry day itself", (await call("GET", "/notices", { token: T })).status === 200);
    await call("PATCH", path_, { token: sup, body: { expiresOn: day(-1) } });
    check("expired: the open session is refused at once", (await call("GET", "/notices", { token: T })).status === 403);
    check("the refusal says the school is locked, so the app can show itself locked", (await call("GET", "/users/me", { token: T })).body.code === "SCHOOL_LOCKED");
    const late = await login("admin_chkp", PASS);
    check("expired: sign-in works but is locked and gets no data", late.status === 200 && /expired/.test(late.body.locked) && (await call("GET", "/notices", { token: late.body.token })).status === 403);
    check("expired: the platform admin can still enter", await call("POST", `${path_}/impersonate`, { token: sup }).then(async (r) => r.status === 200 && (await call("GET", "/notices", { token: r.body.token })).status === 200));
    check("a bad payment records nothing", (await call("POST", `${path_}/payments`, { token: sup, body: { amount: 500, paidOn: today(), extendTo: "x" } })).status === 400);
    check("a payment can extend the plan", (await call("POST", `${path_}/payments`, { token: sup, body: { amount: 500, paidOn: today(), mode: "UPI", extendTo: day(30) } })).status === 201);
    T = (await login("admin_chkp", PASS)).body.token;
    const ov = (await call("GET", path_, { token: sup })).body;
    check("overview shows plan, payment and health", ov.billing.expiresOn === day(30) && ov.billing.payments.length === 1 && ov.billing.payments[0].amount === 500 && ov.health.dbBytes > 0 && !!T, ov.billing);

    section("Plan templates");
    await db.$executeRawUnsafe(`DELETE FROM public."Plan" WHERE name LIKE 'check-%'`);
    const tpl = { name: "check-plan", price: 700, months: 12, studentLimit: 50, modules: ["fees.annual"] };
    check("a plan without modules or length is refused", (await call("POST", "/super/plans", { token: sup, body: { ...tpl, modules: [] } })).status === 400 && (await call("POST", "/super/plans", { token: sup, body: { ...tpl, months: 0 } })).status === 400);
    check("a plan is saved; the same name in another case is refused", (await call("POST", "/super/plans", { token: sup, body: tpl })).status === 200 && (await call("POST", "/super/plans", { token: sup, body: { ...tpl, name: "CHECK-PLAN" } })).status === 409);
    const planId = ((await call("GET", "/super/plans", { token: sup })).body as { id: string; name: string }[]).find((p) => p.name === "check-plan")!.id;
    const applied = await call("POST", `${path_}/apply-plan`, { token: sup, body: { planId, recordPayment: true, mode: "Cash" } });
    const on = (await call("GET", path_, { token: sup })).body;
    check("applying sets limit, modules and records the price", applied.status === 200 && on.billing.plan === "check-plan" && on.billing.studentLimit === 50 && on.school.modules.includes("fees.collection") && !on.school.modules.includes("attendance.records") && on.billing.payments.some((p: any) => p.amount === 700), on.billing);
    const total = (rows: { amount: number }[]) => rows.reduce((n, r) => n + r.amount, 0);
    check("applying bills the price: nothing due after paying it", on.billing.charges.length === 1 && total(on.billing.charges) === 700 && total(on.billing.payments) === 500 + 700);
    check("a bad charge is refused", (await call("POST", `${path_}/charges`, { token: sup, body: { amount: -5 } })).status === 400);
    await call("POST", `${path_}/charges`, { token: sup, body: { amount: 900, note: "old balance" } });
    const added = (await call("GET", path_, { token: sup })).body.billing.charges as { id: string; amount: number }[];
    check("a charge can be added and removed", total(added) === 1600 && (await call("DELETE", `${path_}/charges/${added.find((c) => c.amount === 900)!.id}`, { token: sup })).status === 204 && total((await call("GET", path_, { token: sup })).body.billing.charges) === 700);
    check("it extends from the current expiry", applied.body.expiresOn === addMonths(day(30), 12), applied.body);
    check("month ends are kept inside the month", addMonths("2027-01-31", 1) === "2027-02-28" && addMonths("2026-12-15", 1) === "2027-01-15");
    check("deleting a plan leaves the school as it was", (await call("DELETE", `/super/plans/${planId}`, { token: sup })).status === 200 && (await call("GET", path_, { token: sup })).body.billing.plan === "check-plan");
    await setModules(S, ALL_MODULES);
    await call("PATCH", path_, { token: sup, body: { studentLimit: null, expiresOn: day(30) } });

    section("Opening a school in a new tab");
    const tab = await call("POST", `${path_}/impersonate`, { token: sup, body: { tab: true } });
    check("a tab visit gets no refresh token and leaves cookies alone", tab.status === 200 && !tab.body.refreshToken && tab.cookies.length === 0, tab.cookies);
    const sidOf = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).sid as string;
    const visit = sidOf(tab.body.token);
    const renewed = await call("POST", `${path_}/renew`, { token: sup, body: { sid: visit } });
    check("it can be renewed, same visit", renewed.status === 200 && sidOf(renewed.body.token) === visit && (await call("GET", "/notices", { token: renewed.body.token })).status === 200, renewed.status);
    check("a school's own session can't be renewed this way", (await call("POST", `${path_}/renew`, { token: sup, body: { sid: sidOf(T) } })).status === 401);
    check("a school login can't call renew", (await call("POST", `${path_}/renew`, { token: T, body: { sid: visit } })).status === 401);
    await call("POST", `${path_}/close-view`, { token: sup, body: { sid: visit } });
    check("closing the view ends it", (await call("GET", "/notices", { token: renewed.body.token })).status === 401 && (await call("POST", `${path_}/renew`, { token: sup, body: { sid: visit } })).status === 401);
    const fresh = await call("POST", "/auth/login", { body: { username: SUPER_USER, password: SUPER_PASS } });
    const tab2 = (await call("POST", `${path_}/impersonate`, { token: fresh.body.token, body: { tab: true } })).body.token as string;
    await call("POST", "/super/logout", { cookie: cookieOf(fresh, "super_refresh")! });
    check("signing out of the platform closes open school views", (await call("GET", "/notices", { token: tab2 })).status === 401);

    section("Branding");
    const png = "data:image/png;base64,iVBORw0KGgo=";
    check("only pictures are accepted", (await call("PUT", `${path_}/branding`, { token: sup, body: { logo: "https://x.test/a.png" } })).status === 400 && (await call("PUT", `${path_}/branding`, { token: sup, body: { logo: "data:image/svg+xml;base64,AAAA" } })).status === 400);
    check("a logo over the normal body size is accepted", (await call("PUT", `${path_}/branding`, { token: sup, body: { logo: png + "A".repeat(200_000), address: "Check Town" } })).status === 200);
    const pub = await call("GET", `/auth/branding?school=${S}`);
    check("login page can read name, address, logo and nothing else", pub.status === 200 && pub.body.address === "Check Town" && Object.keys(pub.body).sort().join() === "address,code,loginImage,logo,name", Object.keys(pub.body));
    check("/users/me carries the school's own branding", (await call("GET", "/users/me", { token: T })).body.school.name === "Platform Check");
    check("a school login can't change branding", (await call("PUT", `${path_}/branding`, { token: T, body: { address: "x" } })).status === 401);

    section("A school's logins from the platform");
    const uid = ov.users[0].id as string;
    check("turning a login off ends its session", (await call("PATCH", `${path_}/users/${uid}`, { token: sup, body: { status: "INACTIVE" } })).status === 200 && (await call("GET", "/notices", { token: T })).status === 401);
    check("a weak password is refused", (await call("PATCH", `${path_}/users/${uid}`, { token: sup, body: { password: "abc" } })).status === 400);
    await call("PATCH", `${path_}/users/${uid}`, { token: sup, body: { status: "ACTIVE", password: "Another12345" } });
    check("the new password works", (await login("admin_chkp", "Another12345")).status === 200);
    clearLimits();
    T = (await login("admin_chkp", "Another12345")).body.token;
    await call("POST", `${path_}/sign-out`, { token: sup });
    check("sign out everyone works", (await call("GET", "/notices", { token: T })).status === 401);
    T = (await login("admin_chkp", "Another12345")).body.token;

    section("Announcements");
    const made = await call("POST", "/super/announcements", { token: sup, body: { message: "check-only-chkp", schools: [S] } });
    const mine = async () => ((await call("GET", "/users/me", { token: T })).body.announcements as { id: string; message: string }[]).filter((a) => a.message.startsWith("check-"));
    check("the chosen school sees it", made.status === 201 && (await mine()).length === 1);
    await call("POST", "/super/announcements", { token: sup, body: { message: "check-future", schools: [S], startsOn: day(3) } });
    check("a future one is not shown yet", (await mine()).length === 1);
    const teacherId = "chkp-teacher";
    await runAsSchool(ref, async () => prisma.user.create({ data: { id: teacherId, username: "teach_chkp", passwordHash: await bcrypt.hash(PASS, 4), role: "TEACHER" } }));
    await claimUsername(`sch_${S}`, teacherId, "teach_chkp");
    const teacher = (await login("teach_chkp", PASS)).body.token as string;
    await call("POST", "/super/announcements", { token: sup, body: { message: "check-admins-only payment due", schools: [S], audience: "ADMIN" } });
    const seenBy = async (token: string) => ((await call("GET", "/users/me", { token })).body.announcements as { message: string }[]).map((a) => a.message).filter((m) => m.startsWith("check-"));
    check("an admins-only notice reaches the admin", (await seenBy(T)).includes("check-admins-only payment due"));
    check("…and not a teacher, who still sees the general one", await seenBy(teacher).then((m) => !m.includes("check-admins-only payment due") && m.includes("check-only-chkp")));

    section("Support role and platform admins");
    check("a weak admin password is refused", (await call("POST", "/super/admins", { token: sup, body: { username: "chk_support", password: "short1", role: "SUPPORT" } })).status === 400);
    check("a school username can't become a platform admin", (await call("POST", "/super/admins", { token: sup, body: { username: "ADMIN_CHKP", password: "Support123456", role: "SUPPORT" } })).status === 409);
    await call("POST", "/super/admins", { token: sup, body: { username: "chk_support", password: "Support123456", role: "SUPPORT" } });
    clearLimits();
    const help = (await login("chk_support", "Support123456")).body.token as string;
    check("support can look", (await call("GET", "/super/schools", { token: help })).status === 200 && (await call("GET", path_, { token: help })).status === 200);
    const tries = await Promise.all([
      call("PATCH", path_, { token: help, body: { status: "SUSPENDED" } }),
      call("POST", `${path_}/impersonate`, { token: help }),
      call("DELETE", path_, { token: help, body: { confirm: S } }),
      call("POST", "/super/admins", { token: help, body: { username: "chk_more", password: "Support123456", role: "OWNER" } }),
    ]);
    check("support can't change, enter, delete or add admins", tries.every((r) => r.status === 403), tries.map((r) => r.status));
    const admins = (await call("GET", "/super/admins", { token: sup })).body as { id: string; username: string }[];
    check("no password hashes in the admin list", !JSON.stringify(admins).includes("$2"));
    check("an owner can't remove themself", (await call("DELETE", `/super/admins/${admins.find((a) => a.username === SUPER_USER)!.id}`, { token: sup })).status === 400);
    check("support can set up its own two-step sign-in (QR included)", await call("POST", "/super/2fa/setup", { token: help }).then((r) => r.status === 200 && String(r.body.qr).startsWith("data:image/png")));
    const help2 = (await login("chk_support", "Support123456")).body.token as string;
    const seats = (await call("GET", "/super/me/sessions", { token: help2 })).body as { id: string; current: boolean }[];
    check("own sessions are listed without secrets, current one marked", seats.length === 2 && seats.filter((s) => s.current).length === 1 && !JSON.stringify(seats).toLowerCase().includes("hash"), seats);
    const ownerSid = ((await call("GET", "/super/me/sessions", { token: sup })).body as { id: string; current: boolean }[]).find((s) => s.current)!.id;
    await call("POST", `/super/me/sessions/${ownerSid}/sign-out`, { token: help2 });
    check("nobody can sign out another admin's session this way", (await call("GET", "/super/me", { token: sup })).status === 200);
    await call("POST", "/super/me/sessions/sign-out-others", { token: help2 });
    check("sign out others keeps only this one", (await call("GET", "/super/me", { token: help })).status === 401 && (await call("GET", "/super/me", { token: help2 })).status === 200);
    const helpId = admins.find((a) => a.username === "chk_support")!.id;
    const meId = admins.find((a) => a.username === SUPER_USER)!.id;
    const change = (id: string, body: unknown, token = sup) => call("PATCH", `/super/admins/${id}`, { token, body });
    check("bad role, weak password and own login are refused", (await change(helpId, { role: "ROOT" })).status === 400 && (await change(helpId, { password: "short1" })).status === 400 && (await change(meId, { status: "INACTIVE" })).status === 400);
    check("support can't change any admin", (await change(meId, { status: "INACTIVE" }, help2)).status === 403);
    await change(helpId, { status: "INACTIVE" });
    clearLimits();
    check("a turned-off admin is signed out and can't sign in", (await call("GET", "/super/me", { token: help2 })).status === 401 && (await login("chk_support", "Support123456")).status === 401);
    await change(helpId, { status: "ACTIVE", password: "NewSupport12345" });
    clearLimits();
    const again = await login("chk_support", "NewSupport12345");
    check("turned on with a new password it works", again.status === 200, again.status);
    check("the list shows two-step and devices, never hashes", (await call("GET", "/super/admins", { token: sup })).body.every((a: any) => typeof a.twoStep === "boolean" && typeof a.devices === "number" && !("passwordHash" in a)));
    const help3 = again.body.token as string;
    check("removing an admin ends their session", (await call("DELETE", `/super/admins/${admins.find((a) => a.username === "chk_support")!.id}`, { token: sup })).status === 204 && (await call("GET", "/super/schools", { token: help3 })).status === 401);

    section("Contact support");
    await call("PATCH", path_, { token: sup, body: { status: "SUSPENDED" } });
    clearLimits();
    const shut = (await login("admin_chkp", "Another12345")).body.token as string;
    const note = { name: "Check Person", phone: "98765 43210", message: "check-please help us" };
    check("a locked school can still send a message", (await call("POST", "/support", { token: shut, body: note })).status === 201);
    check("…but gets no data", (await call("GET", "/notices", { token: shut })).status === 403);
    check("bad input and no login are refused", (await call("POST", "/support", { token: shut, body: { ...note, phone: "abc" } })).status === 400 && (await call("POST", "/support", { body: note })).status === 401 && (await call("POST", "/support", { token: sup, body: note })).status === 401);
    const inbox = async () => ((await call("GET", "/super/support", { token: sup })).body as { id: string; schoolId: string; phone: string; status: string }[]).filter((m) => m.schoolId === `sch_${S}`);
    const [msg] = await inbox();
    check("the platform admin sees it", !!msg && msg.status === "OPEN" && msg.phone === "98765 43210", msg);
    const myNote = await call("GET", "/support/mine", { token: shut });
    check("the school sees that its message is waiting, without phone or text", myNote.body.waiting?.name === "Check Person" && !JSON.stringify(myNote.body).includes("98765") && !JSON.stringify(myNote.body).includes("help us"), myNote.body);
    check("a second message while one waits is refused", (await call("POST", "/support", { token: shut, body: note })).status === 409 && (await inbox()).length === 1);
    check("a school login can't read messages", (await call("GET", "/super/support", { token: shut })).status === 401);
    await call("PATCH", `/super/support/${msg.id}`, { token: sup, body: { note: "spoke on phone" } });
    const noted = (await inbox())[0] as any;
    check("a private note is saved without closing the message, and the school never sees it", noted.note === "spoke on phone" && noted.status === "OPEN" && !JSON.stringify((await call("GET", "/support/mine", { token: shut })).body).includes("spoke"), noted);
    check("an empty change is refused", (await call("PATCH", `/super/support/${msg.id}`, { token: sup, body: {} })).status === 400);
    await call("PATCH", `/super/support/${msg.id}`, { token: sup, body: { status: "DONE" } });
    const closed = (await inbox())[0] as any;
    check("marking done records who and when, and keeps the note", closed.handledBy === SUPER_USER && !!closed.handledAt && closed.note === "spoke on phone");
    check("it can be marked done and deleted", (await inbox())[0].status === "DONE" && (await call("DELETE", `/super/support/${msg.id}`, { token: sup })).status === 204 && (await inbox()).length === 0);
    const sent: number[] = [];
    for (let i = 0; i < 6; i++) sent.push((await call("POST", "/support", { token: shut, body: note })).status);
    check("once done, one more can be sent", sent[0] === 201 && sent[1] === 409, sent);
    check("too many messages are refused", sent.includes(429), sent);
    await call("PATCH", path_, { token: sup, body: { status: "ACTIVE" } });
    T = (await login("admin_chkp", "Another12345")).body.token;

    section("Usage insights");
    const usageOf = async () => (await call("GET", "/super/insights?days=7", { token: sup })).body;
    const mineNow = async () => (await usageOf()).schools.find((s: any) => s.code === S);
    const before = await mineNow();
    await call("GET", "/notices", { token: T });
    await call("POST", "/notices", { token: T, body: { title: "usage", message: "m", audienceLabel: "All", date: today(), priority: "NORMAL" } });
    await wait(200);
    const after = await mineNow();
    check("a school's reads and changes are counted", after.requests === before.requests + 2 && after.writes === before.writes + 1, { before: before.requests, after: after.requests });
    const inside = (await call("POST", `${path_}/impersonate`, { token: sup })).body.token;
    await call("GET", "/notices", { token: inside });
    await wait(200);
    check("the platform admin's own visits are not counted", (await mineNow()).requests === after.requests);
    const all = await usageOf();
    const notices = all.modules.find((m: any) => m.key === "academics.notices");
    check("modules, records, roles and days are reported", all.modules.length === 27 && notices.writes >= 1 && all.records.some((r: any) => r.label === "Notices" && r.total >= 1) && all.roles.some((r: any) => r.role === "ADMIN") && all.daily.length === 7);
    check("a school login can't read insights", (await call("GET", "/super/insights", { token: T })).status === 401);

    section("Audit filters and charts");
    const au = (await call("GET", `/super/audit?school=${S}&action=payment.add&from=${today()}`, { token: sup })).body;
    check("audit filters by school and action", au.rows.length >= 1 && au.rows.every((r: any) => r.action === "payment.add" && r.schoolId === `sch_${S}`), au.rows?.length);
    check("a hostile filter value is only a value", (await call("GET", `/super/audit?school=${encodeURIComponent("x' OR '1'='1")}`, { token: sup })).body.rows.length === 0);
    const st = await call("GET", "/super/stats", { token: sup });
    check("stats: 12 months, 14 days", st.status === 200 && st.body.students.length === 12 && st.body.logins.length === 14, st.status);
  } finally {
    await db.$executeRawUnsafe(`DELETE FROM public."Announcement" WHERE message LIKE 'check-%'`).catch(() => {});
    await db.$executeRawUnsafe(`DELETE FROM public."SuperAdmin" WHERE username = 'chk_support'`).catch(() => {});
    await deleteSchool(S, S).catch(() => {});
    await stop();
    await db.$disconnect();
  }
}
main()
  .then(() => process.exit(summary("super") ? 0 : 1))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
