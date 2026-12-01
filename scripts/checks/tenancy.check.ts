import { check, client, clearLimits, section, startServer, summary, PASS, SUPER_PASS, SUPER_USER } from "./helpers";
import { platformDb } from "../../src/lib/registry";
import { createSchool, deleteSchool, setStatus, SchoolError } from "../../src/lib/school-admin";
import { getSchool } from "../../src/lib/schools";
import { prisma } from "../../src/lib/prisma";
import { requireSchool, runAsSchool, schoolRef } from "../../src/lib/tenant";

/**
 * Two schools, side by side: A can never read or write B's rows through any route, there is no default school,
 * a suspended school is refused at once, and a deleted school is gone completely.
 */
const A = "chka";
const B = "chkb";
const db = platformDb();
const schemaExists = async (s: string) => ((await db.$queryRawUnsafe<{ n: bigint }[]>(`select count(*) n from information_schema.schemata where schema_name = '${s}'`))[0].n as bigint) > 0n;

async function main() {
  const { base, stop } = await startServer();
  const call = client(base);
  try {
    for (const c of [A, B]) if (await getSchool(c)) await deleteSchool(c, c);
    clearLimits();

    section("Setup: two schools");
    const a = await createSchool({ code: A, name: "Check School A", adminUsername: "admin_chka", adminPassword: PASS });
    const b = await createSchool({ code: B, name: "Check School B", adminUsername: "admin_chkb", adminPassword: PASS });
    check("both schools created, each with a machine key shown once", a.deviceKey.length > 20 && b.deviceKey.length > 20 && a.deviceKey !== b.deviceKey);
    check("only a hash of the key is stored", a.school.deviceKeyHash !== a.deviceKey && a.school.deviceKeyHash?.length === 64);
    const la = await call("POST", "/auth/login", { body: { username: "ADMIN_CHKA", password: PASS } }); // upper case on purpose
    const lb = await call("POST", "/auth/login", { body: { username: "admin_chkb", password: PASS } });
    check("login finds the school from the username, ignoring case", la.status === 200 && la.body.school.code === A && lb.status === 200 && lb.body.school.code === B, [la.status, lb.status]);
    const ta = la.body.token as string;
    const tb = lb.body.token as string;

    section("A's rows are invisible and untouchable from B");
    const notice = { title: "A-secret-notice", message: "only for A", audienceLabel: "All", date: "2026-12-01", priority: "NORMAL" };
    const made = await call("POST", "/notices", { token: ta, body: notice });
    check("A can create a notice", made.status === 201, made);
    const id = made.body.id as string;
    check("A sees it", (await call("GET", "/notices", { token: ta })).body.some((n: any) => n.id === id));
    check("B's list does not contain it", !(await call("GET", "/notices", { token: tb })).body.some((n: any) => n.id === id));
    check("B reading it by id: not found", (await call("GET", `/notices/${id}`, { token: tb })).status === 404);
    const put = await call("PUT", `/notices/${id}`, { token: tb, body: { title: "hacked by B" } });
    check("B updating it fails", put.status >= 400, put.status);
    const del = await call("DELETE", `/notices/${id}`, { token: tb });
    check("B deleting it fails", del.status >= 400, del.status);
    const still = await call("GET", `/notices/${id}`, { token: ta });
    check("it is unchanged and still there for A", still.status === 200 && still.body.title === "A-secret-notice", still.body);
    const ua = (await call("GET", "/users", { token: ta })).body as { username: string }[];
    const ub = (await call("GET", "/users", { token: tb })).body as { username: string }[];
    check("each school lists only its own users", ua.length === 1 && ua[0].username === "admin_chka" && ub.length === 1 && ub[0].username === "admin_chkb", [ua, ub].map((x) => x.map((u) => u.username)));
    check("settings are per school", (await call("GET", "/school-settings", { token: ta })).body.schoolName === "Check School A" && (await call("GET", "/school-settings", { token: tb })).body.schoolName === "Check School B");
    const hash = JSON.stringify(ua) + JSON.stringify(ub);
    check("no password hash is ever returned", !/\$2[aby]\$/.test(hash));

    section("There is no default school");
    let threw = "";
    try {
      await prisma.user.findMany();
    } catch (e) {
      threw = (e as Error).message;
    }
    check("the database handle throws outside a school context", /No school selected/.test(threw), threw);
    threw = "";
    try {
      requireSchool();
    } catch (e) {
      threw = (e as Error).message;
    }
    check("requireSchool throws outside a school context", /No school selected/.test(threw));
    const inside = await runAsSchool(schoolRef(A), () => prisma.notice.count());
    const insideB = await runAsSchool(schoolRef(B), () => prisma.notice.count());
    check("inside a school context the handle reads that school only", inside === 1 && insideB === 0, [inside, insideB]);
    let bad = "";
    try {
      runAsSchool({ code: "chka", schema: "public" }, () => 1);
    } catch (e) {
      bad = (e as Error).message;
    }
    check("a hand-made school reference is refused", /Bad school reference/.test(bad));
    for (const evil of ["a; drop schema public", "Chka", "chk-a", "public", "pg_catalog", "x"]) {
      let err = "";
      try {
        await createSchool({ code: evil, name: "x y", adminUsername: "zzzzz", adminPassword: PASS });
      } catch (e) {
        err = e instanceof SchoolError ? "refused" : "other:" + (e as Error).message;
      }
      check(`school code "${evil}" is refused before any SQL`, err === "refused", err);
    }

    section("Failed creation leaves nothing behind");
    let clash = "";
    try {
      await createSchool({ code: "chkc", name: "Clash", adminUsername: "Admin_CHKA", adminPassword: PASS }); // same name as A's admin, other case
    } catch (e) {
      clash = e instanceof SchoolError ? `${e.status}` : "other";
    }
    check("an admin username already used anywhere is refused (409)", clash === "409", clash);
    check("no school row, schema or username was left", !(await getSchool("chkc")) && !(await schemaExists("school_chkc")) && ((await db.$queryRawUnsafe<{ n: bigint }[]>(`select count(*) n from public."UserDirectory" where "schoolId" = 'sch_chkc'`))[0].n as bigint) === 0n);

    section("Suspended school is refused at once");
    check("A works before", (await call("GET", "/notices", { token: ta })).status === 200);
    await setStatus(A, "SUSPENDED");
    const s1 = await call("GET", "/notices", { token: ta });
    check("its existing token is refused immediately (403)", s1.status === 403, s1);
    const shut = await call("POST", "/auth/login", { body: { username: "admin_chka", password: PASS } });
    check("its people can sign in, told it is locked", shut.status === 200 && /suspended/.test(shut.body.locked), shut.body);
    const refused = await Promise.all(["/notices", "/students", "/users/me", "/users", "/school-settings"].map((p) => call("GET", p, { token: shut.body.token })));
    check("…but that login gets no data at all", refused.every((r) => r.status === 403 && r.body.code === "SCHOOL_LOCKED"), refused.map((r) => r.status));
    check("…and cannot write", (await call("POST", "/notices", { token: shut.body.token, body: {} })).status === 403 && (await call("POST", "/auth/2fa/setup", { token: shut.body.token })).status === 403);
    check("a wrong password is still just wrong", (await call("POST", "/auth/login", { body: { username: "admin_chka", password: "nope" } })).status === 401);
    check("B is not affected", (await call("GET", "/notices", { token: tb })).status === 200);
    await setStatus(A, "ACTIVE");
    check("activating it again restores access", (await call("GET", "/notices", { token: ta })).status === 200);

    section("Deleted school is completely gone");
    let notConfirmed = "";
    try {
      await deleteSchool(B, "wrong");
    } catch (e) {
      notConfirmed = (e as Error).message;
    }
    check("deleting needs the code to be retyped", /Type the school code/.test(notConfirmed));
    check("B's schema exists before", await schemaExists("school_chkb"));
    await deleteSchool(B, B);
    check("schema is dropped", !(await schemaExists("school_chkb")));
    check("registry row is gone", !(await getSchool(B)));
    check("usernames are released", ((await db.$queryRawUnsafe<{ n: bigint }[]>(`select count(*) n from public."UserDirectory" where "schoolId" = 'sch_chkb'`))[0].n as bigint) === 0n);
    check("sessions are gone", ((await db.$queryRawUnsafe<{ n: bigint }[]>(`select count(*) n from public."Session" where "schoolId" = 'sch_chkb'`))[0].n as bigint) === 0n);
    check("its old token no longer works", (await call("GET", "/notices", { token: tb })).status === 401);
    check("its admin can no longer log in", (await call("POST", "/auth/login", { body: { username: "admin_chkb", password: PASS } })).status === 401);
    check("the name can be used again by someone else", (await db.$executeRawUnsafe(`INSERT INTO public."UserDirectory"(username, "schoolId", "userId") SELECT 'admin_chkb','sch_chka','tmp' ON CONFLICT DO NOTHING`)) === 1);
    await db.$executeRawUnsafe(`DELETE FROM public."UserDirectory" WHERE "userId" = 'tmp'`);
    check("A is untouched by B's delete", (await call("GET", `/notices/${id}`, { token: ta })).status === 200);

    section("Platform admin sees both sides");
    const sl = await call("POST", "/super/login", { body: { username: SUPER_USER, password: SUPER_PASS } });
    check("platform login works", sl.status === 200 && sl.body.token, sl.status);
    const ov = await call("GET", `/super/schools/${A}`, { token: sl.body.token });
    check("overview has counts and users but no hashes", ov.status === 200 && ov.body.counts.users === 1 && !/\$2[aby]\$/.test(JSON.stringify(ov.body)), ov.status);
  } finally {
    for (const c of [A, B, "chkc"]) await deleteSchool(c, c).catch(() => {});
    await stop();
    await db.$disconnect();
  }
}
main()
  .then(() => process.exit(summary("tenancy") ? 0 : 1))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
