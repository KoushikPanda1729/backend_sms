import fs from "fs";
import path from "path";
import { sendWhatsAppText, whatsappState, type WhatsAppFile } from "./whatsapp";

/**
 * Custom messages from WhatsApp Management. Messages wait in a queue and go out one at a time, never faster than
 * the page's limits (5 a minute, 50 an hour, 150 a day, 4000 a month) so the school's number isn't flagged as spam.
 * Every attempt is kept in `whatsapp-log.json` (newest last) for the limits table and the Report.
 */
export type Audience = "STUDENT" | "TEACHER";
export type LogEntry = { at: string; audience: Audience; name: string; phone: string; status: "SENT" | "FAILED"; error?: string; preview: string };
type Job = { audience: Audience; name: string; phone: string; text: string; file?: WhatsAppFile };

export const LIMITS = { minute: 5, hour: 50, day: 150, month: 4000 } as const;
const WINDOW_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000, month: 30 * 86_400_000 } as const;
const LOG_FILE = path.resolve(process.cwd(), "whatsapp-log.json");
const KEEP = 10_000;

let log: LogEntry[] = [];
try {
  log = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")) as LogEntry[];
} catch {
  /* no log yet */
}
const save = () => fs.writeFile(LOG_FILE, JSON.stringify(log.slice(-KEEP)), () => {});

const queue: Job[] = [];
let running = false;

/** Messages sent (not failed) in each limit window. */
export function usage() {
  const now = Date.now();
  const count = (ms: number) => log.filter((l) => l.status === "SENT" && now - Date.parse(l.at) < ms).length;
  return { minute: count(WINDOW_MS.minute), hour: count(WINDOW_MS.hour), day: count(WINDOW_MS.day), month: count(WINDOW_MS.month) };
}

/** How many more can be queued now: what is left in the hour, day and month limits, minus what is already waiting.
 * (The per-minute limit needs no check here: the queue sends slowly enough to stay within it.) */
export function room() {
  const u = usage();
  return Math.max(0, Math.min(LIMITS.hour - u.hour, LIMITS.day - u.day, LIMITS.month - u.month) - queue.length);
}

export function report() {
  return {
    usage: usage(),
    limits: LIMITS,
    queued: queue.length,
    sent: log.filter((l) => l.status === "SENT").length,
    failed: log.filter((l) => l.status === "FAILED").length,
    recent: log.slice(-50).reverse(),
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
  queue.push(...jobs);
  void run();
}

/** Milliseconds to wait before the next send is within every limit (0 = send now). */
function waitNeeded() {
  const now = Date.now();
  const sent = log.filter((l) => l.status === "SENT").map((l) => Date.parse(l.at));
  let wait = 0;
  for (const k of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const inWindow = sent.filter((t) => now - t < WINDOW_MS[k]).sort((a, b) => a - b);
    if (inWindow.length >= LIMITS[k]) wait = Math.max(wait, inWindow[inWindow.length - LIMITS[k]] + WINDOW_MS[k] - now + 1000);
  }
  return wait;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      if (whatsappState().status !== "connected") {
        await sleep(5000); // wait for the connection to come back; the queue is kept
        continue;
      }
      const wait = waitNeeded();
      if (wait > 0) {
        await sleep(Math.min(wait, 60_000));
        continue;
      }
      const job = queue.shift()!;
      const entry: LogEntry = { at: new Date().toISOString(), audience: job.audience, name: job.name, phone: job.phone, status: "SENT", preview: `${job.file ? `📎 ${job.file.name} · ` : ""}${job.text}`.slice(0, 120) };
      try {
        await sendWhatsAppText(job.phone, job.text, job.file);
      } catch (e) {
        entry.status = "FAILED";
        entry.error = e instanceof Error ? e.message : "Could not send";
      }
      log.push(entry);
      save();
      await sleep(3000 + Math.random() * 3000); // a human-like gap between messages
    }
  } finally {
    running = false;
  }
}
