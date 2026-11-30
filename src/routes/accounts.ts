import { Router } from "express";
import { prisma } from "../lib/prisma";

// School accounts (bank etc.). The IFSC column is read and written with plain SQL so this route works whether or not the
// generated Prisma client already knows about `ifsc` (it can't be regenerated while the dev server holds the engine file).

type AccountRow = {
  id: string;
  name: string;
  group: string;
  accountNo: string;
  ifsc: string;
  balance: number;
  createdAt?: Date | null;
  updatedAt?: Date | null;
};

// "createdAt"/"updatedAt" arrive with migration 20261123170000_account_timestamps. Until it has run they don't exist,
// so look once (and again after a miss, so running the migration needs no restart) and leave them out while missing.
let hasTimestamps = false;
async function timestampsReady(): Promise<boolean> {
  if (hasTimestamps) return true;
  const r = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.columns
    WHERE table_name = 'Account' AND column_name IN ('createdAt', 'updatedAt')`;
  hasTimestamps = Number(r[0]?.n ?? 0) === 2;
  return hasTimestamps;
}

async function selectAccounts(id?: string): Promise<AccountRow[]> {
  if (await timestampsReady()) {
    return id
      ? prisma.$queryRaw<AccountRow[]>`
          SELECT "id", "name", "group", "accountNo", "ifsc", "balance", "createdAt", "updatedAt" FROM "Account" WHERE "id" = ${id}`
      : prisma.$queryRaw<AccountRow[]>`
          SELECT "id", "name", "group", "accountNo", "ifsc", "balance", "createdAt", "updatedAt" FROM "Account" ORDER BY "createdAt" DESC`;
  }
  return id
    ? prisma.$queryRaw<AccountRow[]>`
        SELECT "id", "name", "group", "accountNo", "ifsc", "balance" FROM "Account" WHERE "id" = ${id}`
    : prisma.$queryRaw<AccountRow[]>`
        SELECT "id", "name", "group", "accountNo", "ifsc", "balance" FROM "Account" ORDER BY "name"`;
}

const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

export type IfscInfo = { ifsc: string; bank: string; branch: string; city: string; state: string };

/**
 * Looks an IFSC up in Razorpay's public IFSC directory (every RBI-listed bank branch).
 * Returns the branch, null when no such IFSC exists, or "unavailable" when the directory can't be reached.
 */
async function lookupIfsc(code: string): Promise<IfscInfo | null | "unavailable"> {
  try {
    const r = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(code)}`, { signal: AbortSignal.timeout(8000) });
    if (r.status === 404) return null;
    if (!r.ok) return "unavailable";
    const j = (await r.json()) as Record<string, unknown>;
    return { ifsc: String(j.IFSC ?? code), bank: String(j.BANK ?? ""), branch: String(j.BRANCH ?? ""), city: String(j.CITY ?? ""), state: String(j.STATE ?? "") };
  } catch {
    return "unavailable";
  }
}

/** An error message if the IFSC is not a real bank branch (or can't be checked right now), else null. */
async function ifscError(code: string): Promise<string | null> {
  if (!code) return null;
  const info = await lookupIfsc(code);
  if (info === null) return `ifsc: ${code} is not a valid IFSC — no bank branch has this code`;
  if (info === "unavailable") return "ifsc: Couldn't verify the IFSC right now. Check the internet connection and try again";
  return null;
}

/** Checks the request body. Returns the clean fields, or an error message. */
function parse(body: any): { data: Omit<AccountRow, "id"> } | { error: string } {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const group = typeof body?.group === "string" ? body.group.trim() : "";
  const accountNo = typeof body?.accountNo === "string" ? body.accountNo.trim() : "";
  const ifsc = typeof body?.ifsc === "string" ? body.ifsc.trim().toUpperCase() : "";
  const balance = Number(body?.balance ?? 0);
  if (!name) return { error: "name: Enter the account name" };
  if (!group) return { error: "group: Choose a group" };
  if (ifsc && !IFSC_RE.test(ifsc)) return { error: "ifsc: IFSC is 11 characters, like SBIN0001234" };
  if (!Number.isFinite(balance) || !Number.isInteger(balance)) return { error: "balance: Enter the balance in whole rupees" };
  return { data: { name, group, accountNo, ifsc, balance } };
}

async function findOne(id: string): Promise<AccountRow | null> {
  return (await selectAccounts(id))[0] ?? null;
}

/** Saves the IFSC (and, once the column exists, the "last updated" time) with plain SQL. */
async function saveExtras(id: string, ifsc: string) {
  if (await timestampsReady()) {
    await prisma.$executeRaw`UPDATE "Account" SET "ifsc" = ${ifsc}, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = ${id}`;
  } else {
    await prisma.$executeRaw`UPDATE "Account" SET "ifsc" = ${ifsc} WHERE "id" = ${id}`;
  }
}

export const accountsRouter = Router();

// Bank and branch for an IFSC, used by the Add / Edit Account form to confirm the code as it is typed.
accountsRouter.get("/ifsc/:code", async (req, res) => {
  const code = String(req.params.code).trim().toUpperCase();
  if (!IFSC_RE.test(code)) return res.status(400).json({ error: "IFSC is 11 characters, like SBIN0001234" });
  const info = await lookupIfsc(code);
  if (info === null) return res.status(404).json({ error: `${code} is not a valid IFSC` });
  if (info === "unavailable") return res.status(503).json({ error: "Couldn't verify the IFSC right now" });
  res.json(info);
});

accountsRouter.get("/", async (_req, res) => {
  res.json(await selectAccounts());
});

accountsRouter.get("/:id", async (req, res) => {
  const row = await findOne(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(row);
});

accountsRouter.post("/", async (req, res) => {
  const p = parse(req.body);
  if ("error" in p) return res.status(400).json({ error: p.error });
  const bad = await ifscError(p.data.ifsc);
  if (bad) return res.status(400).json({ error: bad });
  const { ifsc, ...rest } = p.data;
  const created = await prisma.account.create({ data: rest, select: { id: true } });
  await saveExtras(created.id, ifsc);
  res.status(201).json(await findOne(created.id));
});

accountsRouter.put("/:id", async (req, res) => {
  if (!(await findOne(req.params.id))) return res.status(404).json({ error: "Not found" });
  const p = parse(req.body);
  if ("error" in p) return res.status(400).json({ error: p.error });
  const bad = await ifscError(p.data.ifsc);
  if (bad) return res.status(400).json({ error: bad });
  const { ifsc, ...rest } = p.data;
  await prisma.account.update({ where: { id: req.params.id }, data: rest, select: { id: true } });
  await saveExtras(req.params.id, ifsc);
  res.json(await findOne(req.params.id));
});

accountsRouter.delete("/:id", async (req, res) => {
  await prisma.account.delete({ where: { id: req.params.id } });
  res.status(204).send();
});
