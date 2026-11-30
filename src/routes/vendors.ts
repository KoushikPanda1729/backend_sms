import { randomUUID } from "node:crypto";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { deleteKeys, signKey } from "./uploads";

// Saved vendors for Billing: photo, name, contact number and address, offered as quick picks on new bills. Read and
// written with plain SQL, so this works even while the generated Prisma client is older than the schema (it can't be
// regenerated while the dev server holds the engine file). Vendor IDs are given here: "VEN/26/00001", … (26 = the year).

type VendorRow = { id: string; vendorNo: string; name: string; phone: string; address: string; photoKey: string | null; createdAt: Date };

const yearTag = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).slice(2, 4);
const VEN_LOCK = 7_241_003; // any fixed number; serialises Vendor ID assignment
async function nextVendorNo(tx: Prisma.TransactionClient) {
  const start = `VEN/${yearTag()}/`;
  const rows = await tx.$queryRaw<{ n: number | null }[]>`
    SELECT MAX(CAST(SUBSTRING("vendorNo" FROM ${start.length + 1}::int) AS INTEGER)) AS n FROM "Vendor"
    WHERE "vendorNo" LIKE ${start + "%"} AND SUBSTRING("vendorNo" FROM ${start.length + 1}::int) ~ '^[0-9]+$'`;
  return `${start}${String(Number(rows[0]?.n ?? 0) + 1).padStart(5, "0")}`;
}

// Whether the Vendor table exists yet ("no" is asked again after a minute, so it works soon after the migration runs).
let table: { ok: boolean; at: number } | null = null;
async function hasVendors() {
  if (table && (table.ok || Date.now() - table.at < 60_000)) return table.ok;
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'Vendor'`;
  table = { ok: Number(rows[0]?.n ?? 0) === 1, at: Date.now() };
  return table.ok;
}

const SELECT = Prisma.sql`SELECT "id", "vendorNo", "name", "phone", "address", "photoKey", "createdAt" FROM "Vendor"`;
const findVendor = async (id: string) => (await prisma.$queryRaw<VendorRow[]>`${SELECT} WHERE "id" = ${id}`)[0] ?? null;
const present = async (v: VendorRow) => ({ ...v, photoUrl: v.photoKey ? await signKey(v.photoKey).catch(() => null) : null });

function parse(body: any) {
  const name = typeof body?.name === "string" ? body.name.trim().slice(0, 120) : "";
  const phone = typeof body?.phone === "string" ? body.phone.replace(/\D/g, "") : "";
  const address = typeof body?.address === "string" ? body.address.trim().slice(0, 500) : "";
  if (!name) return { error: "name: Enter the vendor's name" };
  if (!/^\d{10}$/.test(phone)) return { error: "phone: Enter a 10-digit contact number" };
  let photoKey: string | null | undefined = undefined; // undefined = leave as it is
  if (body?.photoKey !== undefined) {
    if (body.photoKey !== null && !String(body.photoKey).startsWith("students/")) return { error: "photo: Invalid photo" };
    photoKey = body.photoKey === null ? null : String(body.photoKey);
  }
  return { data: { name, phone, address, photoKey } };
}

const notReady = (res: any) => res.status(409).json({ error: "Vendors aren't set up on the server yet" });

export const vendorsRouter = Router();

vendorsRouter.get("/", async (_req, res) => {
  if (!(await hasVendors())) return res.json([]);
  res.json(await Promise.all((await prisma.$queryRaw<VendorRow[]>`${SELECT} ORDER BY LOWER("name")`).map(present)));
});

// One vendor, for their profile page. Their bills are the ones whose vendor name matches (GET /invoices).
vendorsRouter.get("/:id", async (req, res) => {
  if (!(await hasVendors())) return notReady(res);
  const v = await findVendor(String(req.params.id));
  if (!v) return res.status(404).json({ error: "Not found" });
  res.json(await present(v));
});

vendorsRouter.post("/", async (req, res) => {
  if (!(await hasVendors())) return notReady(res);
  const p = parse(req.body);
  if (p.error !== undefined) return res.status(400).json({ error: p.error });
  const { name, phone, address, photoKey } = p.data;
  const id = randomUUID();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${VEN_LOCK})`;
    const vendorNo = await nextVendorNo(tx);
    await tx.$executeRaw`
      INSERT INTO "Vendor" ("id", "vendorNo", "name", "phone", "address", "photoKey")
      VALUES (${id}, ${vendorNo}, ${name}, ${phone}, ${address}, ${photoKey ?? null})`;
  });
  res.status(201).json(await present((await findVendor(id))!));
});

vendorsRouter.put("/:id", async (req, res) => {
  if (!(await hasVendors())) return notReady(res);
  const before = await findVendor(String(req.params.id));
  if (!before) return res.status(404).json({ error: "Not found" });
  const p = parse(req.body);
  if (p.error !== undefined) return res.status(400).json({ error: p.error });
  const { name, phone, address, photoKey } = p.data;
  const nextPhoto = photoKey === undefined ? before.photoKey : photoKey;
  // A vendor's bills are matched by name, so renaming the vendor renames it on those bills too.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      UPDATE "Vendor" SET "name" = ${name}, "phone" = ${phone}, "address" = ${address}, "photoKey" = ${nextPhoto} WHERE "id" = ${before.id}`;
    if (name !== before.name)
      await tx.$executeRaw`UPDATE "Invoice" SET "customer" = ${name} WHERE LOWER(TRIM("customer")) = LOWER(TRIM(${before.name}))`;
  });
  if (before.photoKey && before.photoKey !== nextPhoto) await deleteKeys([before.photoKey]).catch(() => undefined);
  res.json(await present((await findVendor(before.id))!));
});

// Deleting a vendor leaves its bills as they are (they keep the vendor's name); its uploaded bill files go with it.
vendorsRouter.delete("/:id", async (req, res) => {
  if (!(await hasVendors())) return notReady(res);
  const v = await findVendor(String(req.params.id));
  if (!v) return res.status(404).json({ error: "Not found" });
  const files = (await hasBillFiles()) ? await prisma.$queryRaw<{ fileKey: string }[]>`SELECT "fileKey" FROM "VendorBillFile" WHERE "vendorId" = ${v.id}` : [];
  await prisma.$executeRaw`DELETE FROM "Vendor" WHERE "id" = ${v.id}`;
  const keys = [...files.map((f) => f.fileKey), ...(v.photoKey ? [v.photoKey] : [])];
  if (keys.length) await deleteKeys(keys).catch(() => undefined);
  res.status(204).send();
});

// ── Uploaded Bills: photos / PDFs of paper bills on a vendor's profile ──
// A file can belong to one of the vendor's invoices (attached in the New / Edit Invoice popup); its invoice number is
// shown on the file. Deleting the invoice keeps the file, just no longer tied to it.

type BillFileRow = {
  id: string;
  vendorId: string;
  name: string;
  fileKey: string;
  contentType: string;
  date: Date;
  createdAt: Date;
  invoiceId: string | null;
  invoiceNo: string | null;
};

function tableCheck(query: () => Promise<boolean>) {
  let state: { ok: boolean; at: number } | null = null;
  return async () => {
    if (state && (state.ok || Date.now() - state.at < 60_000)) return state.ok;
    state = { ok: await query(), at: Date.now() };
    return state.ok;
  };
}
const hasBillFiles = tableCheck(async () => {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'VendorBillFile'`;
  return Number(rows[0]?.n ?? 0) === 1;
});
const hasFileInvoice = tableCheck(async () => {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'VendorBillFile' AND column_name = 'invoiceId'`;
  return Number(rows[0]?.n ?? 0) === 1;
});

async function fileRows(where: Prisma.Sql) {
  if (await hasFileInvoice())
    return prisma.$queryRaw<BillFileRow[]>`
      SELECT f."id", f."vendorId", f."name", f."fileKey", f."contentType", f."date", f."createdAt", f."invoiceId", i."invoiceNo"
      FROM "VendorBillFile" f LEFT JOIN "Invoice" i ON i."id" = f."invoiceId"
      WHERE ${where} ORDER BY f."date" DESC, f."createdAt" DESC`;
  return prisma.$queryRaw<BillFileRow[]>`
    SELECT f."id", f."vendorId", f."name", f."fileKey", f."contentType", f."date", f."createdAt", NULL AS "invoiceId", NULL AS "invoiceNo"
    FROM "VendorBillFile" f WHERE ${where} ORDER BY f."date" DESC, f."createdAt" DESC`;
}
const presentFile = async ({ fileKey, ...f }: BillFileRow) => ({ ...f, url: await signKey(fileKey).catch(() => null) });
const filesNotReady = (res: any) => res.status(409).json({ error: "Bill uploads aren't set up on the server yet" });

// Newest bill date first.
vendorsRouter.get("/:id/bills", async (req, res) => {
  if (!(await hasVendors()) || !(await hasBillFiles())) return res.json([]);
  const rows = await fileRows(Prisma.sql`f."vendorId" = ${String(req.params.id)}`);
  res.json(await Promise.all(rows.map(presentFile)));
});

// { fileKey (from POST /uploads), name, date (YYYY-MM-DD), contentType, invoiceId? }
vendorsRouter.post("/:id/bills", async (req, res) => {
  if (!(await hasVendors()) || !(await hasBillFiles())) return filesNotReady(res);
  const v = await findVendor(String(req.params.id));
  if (!v) return res.status(404).json({ error: "Not found" });
  const fileKey = String(req.body?.fileKey ?? "");
  const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 120) : "";
  const date = String(req.body?.date ?? "").slice(0, 10);
  const contentType = typeof req.body?.contentType === "string" ? req.body.contentType.slice(0, 60) : "";
  if (!fileKey.startsWith("students/")) return res.status(400).json({ error: "file: Upload the bill first" });
  if (!name) return res.status(400).json({ error: "name: Enter a name for the bill" });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "date: Pick the bill date" });
  let invoiceId: string | null = null;
  if (req.body?.invoiceId && (await hasFileInvoice())) {
    const inv = await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Invoice" WHERE "id" = ${String(req.body.invoiceId)}`;
    if (!inv.length) return res.status(400).json({ error: "invoice: That invoice no longer exists" });
    invoiceId = inv[0].id;
  }
  const id = randomUUID();
  if (await hasFileInvoice())
    await prisma.$executeRaw`
      INSERT INTO "VendorBillFile" ("id", "vendorId", "name", "fileKey", "contentType", "date", "invoiceId")
      VALUES (${id}, ${v.id}, ${name}, ${fileKey}, ${contentType}, ${date}::date, ${invoiceId})`;
  else
    await prisma.$executeRaw`
      INSERT INTO "VendorBillFile" ("id", "vendorId", "name", "fileKey", "contentType", "date")
      VALUES (${id}, ${v.id}, ${name}, ${fileKey}, ${contentType}, ${date}::date)`;
  const row = (await fileRows(Prisma.sql`f."id" = ${id}`))[0];
  res.status(201).json(await presentFile(row));
});

vendorsRouter.delete("/:id/bills/:fileId", async (req, res) => {
  if (!(await hasBillFiles())) return filesNotReady(res);
  const rows = await prisma.$queryRaw<{ fileKey: string }[]>`
    DELETE FROM "VendorBillFile" WHERE "id" = ${String(req.params.fileId)} AND "vendorId" = ${String(req.params.id)} RETURNING "fileKey"`;
  if (!rows.length) return res.status(404).json({ error: "Not found" });
  await deleteKeys([rows[0].fileKey]).catch(() => undefined);
  res.status(204).send();
});
