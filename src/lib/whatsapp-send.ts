import fs from "fs";
import path from "path";
import { sendWhatsAppTextFor, whatsappStateOf, type WhatsAppFile } from "./whatsapp";
import { requireSchool } from "./tenant";

/**
 * Custom messages from the WhatsApp page. Messages wait in a queue and go out one at a time, never faster than
 * the page's limits (5 a minute, 50 an hour, 150 a day, 4000 a month) so the school's number isn't flagged as spam.
 * Every attempt is kept in `whatsapp-log-<code>.json` (newest last) for the limits table and the Report.
 * Each school has its own queue, log and limits: the school comes from the current school context.
 */
export type Audience = "STUDENT" | "TEACHER";
export type LogEntry = { at: string; audience: Audience; name: string; phone: string; status: "SENT" | "FAILED"; error?: string; preview: string };
type Job = { audience: Audience; name: string; phone: string; text: string; file?: WhatsAppFile };

export const LIMITS = { minute: 5, hour: 50, day: 150, month: 4000 } as const;
const WINDOW_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000, month: 30 * 86_400_000 } as const;
const KEEP = 10_000;

type Ctx = { code: string; file: string; log: LogEntry[]; queue: Job[]; running: boolean };
const ctxs = new Map<string, Ctx>();
function ctxOf(code: string): Ctx {
  let c = ctxs.get(code);
  if (!c) {
    const file = path.resolve(process.cwd(), `whatsapp-log-${code}.json`);
    let log: LogEntry[] = [];
    try {
      log = JSON.parse(fs.readFileSync(file, "utf8")) as LogEntry[];
    } catch {
      /* no log yet */
    }
    ctxs.set(code, (c = { code, file, log, queue: [], running: false }));
  }
  return c;
}
const cur = () => ctxOf(requireSchool().code);
const save = (c: Ctx) => fs.writeFile(c.file, JSON.stringify(c.log.slice(-KEEP)), () => {});

/** Messages sent (not failed) in each limit window. */
export function usage(c: Ctx = cur()) {
  const now = Date.now();
  const count = (ms: number) => c.log.filter((l) => l.status === "SENT" && now - Date.parse(l.at) < ms).length;
  return { minute: count(WINDOW_MS.minute), hour: count(WINDOW_MS.hour), day: count(WINDOW_MS.day), month: count(WINDOW_MS.month) };
}

/** How many more can be queued now: what is left in the hour, day and month limits, minus what is already waiting.
 * (The per-minute limit needs no check here: the queue sends slowly enough to stay within it.) */
export function room() {
  const c = cur();
  const u = usage(c);
  return Math.max(0, Math.min(LIMITS.hour - u.hour, LIMITS.day - u.day, LIMITS.month - u.month) - c.queue.length);
}

export function report() {
  const c = cur();
  return {
    usage: usage(c),
    limits: LIMITS,
    queued: c.queue.length,
    sent: c.log.filter((l) => l.status === "SENT").length,
    failed: c.log.filter((l) => l.status === "FAILED").length,
    recent: c.log.slice(-50).reverse(),
  };
}

/** Indian mobile numbers: keeps the digits and adds the 91 country code to a 10-digit number. */
export function toWhatsAppNumber(raw: string | null | undefined): string | null {
  let d = (raw ?? "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10) d = `91${d}`;
  return d.length >= 11 && d.length <= 15 ? d : null;
}

export function enqueue(jobs: Job[]) {
  const c = cur();
  c.queue.push(...jobs);
  void run(c);
}

/** Milliseconds to wait before the next send is within every limit (0 = send now). */
function waitNeeded(c: Ctx) {
  const now = Date.now();
  const sent = c.log.filter((l) => l.status === "SENT").map((l) => Date.parse(l.at));
  let wait = 0;
  for (const k of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const inWindow = sent.filter((t) => now - t < WINDOW_MS[k]).sort((a, b) => a - b);
    if (inWindow.length >= LIMITS[k]) wait = Math.max(wait, inWindow[inWindow.length - LIMITS[k]] + WINDOW_MS[k] - now + 1000);
  }
  return wait;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(c: Ctx) {
  if (c.running) return;
  c.running = true;
  try {
    while (c.queue.length) {
      if (whatsappStateOf(c.code).status !== "connected") {
        await sleep(5000); // wait for the connection to come back; the queue is kept
        continue;
      }
      const wait = waitNeeded(c);
      if (wait > 0) {
        await sleep(Math.min(wait, 60_000));
        continue;
      }
      const job = c.queue.shift()!;
      const entry: LogEntry = { at: new Date().toISOString(), audience: job.audience, name: job.name, phone: job.phone, status: "SENT", preview: `${job.file ? `📎 ${job.file.name} · ` : ""}${job.text}`.slice(0, 120) };
      try {
        await sendWhatsAppTextFor(c.code, job.phone, job.text, job.file);
      } catch (e) {
        entry.status = "FAILED";
        entry.error = e instanceof Error ? e.message : "Could not send";
      }
      c.log.push(entry);
      save(c);
      await sleep(3000 + Math.random() * 3000); // a human-like gap between messages
    }
  } finally {
    c.running = false;
  }
}
