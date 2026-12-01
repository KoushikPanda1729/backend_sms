import fs from "fs";
import path from "path";
import QRCode from "qrcode";
import pino from "pino";
import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState, type WASocket } from "@whiskeysockets/baileys";
import { requireSchool, runAsSchool, schoolRef } from "./tenant";
import { listActiveSchools } from "./schools";

/**
 * One WhatsApp Web session per school, linked by scanning a QR code (Settings → Linked Devices on the phone).
 * Uses the unofficial Baileys library (WhatsApp Web protocol, no browser). Each school's login is kept in
 * `whatsapp-auth/<code>/` so it survives restarts; "Delete from WhatsApp" unlinks the device and removes that folder.
 * Which school a call is for comes from the request's school context (lib/tenant), so one school can never use another's number.
 */
export type WhatsAppStatus = "disconnected" | "connecting" | "qr" | "connected";
export type WhatsAppState = { status: WhatsAppStatus; qr: string | null; phone: string | null; name: string | null; error: string | null };

const logger = pino({ level: "silent" });
const IDLE: WhatsAppState = { status: "disconnected", qr: null, phone: null, name: null, error: null };

type Link = { code: string; dir: string; sock: WASocket | null; starting: Promise<void> | null; retries: number; state: WhatsAppState };
const links = new Map<string, Link>();
const linkOf = (code: string): Link => {
  let l = links.get(code);
  if (!l) links.set(code, (l = { code, dir: path.resolve(process.cwd(), "whatsapp-auth", code), sock: null, starting: null, retries: 0, state: { ...IDLE } }));
  return l;
};
const cur = () => linkOf(requireSchool().code);
const hasLogin = (l: Link) => fs.existsSync(path.join(l.dir, "creds.json"));
const clearLogin = (l: Link) => fs.rmSync(l.dir, { recursive: true, force: true });

export const whatsappState = () => cur().state;
/** The status of a given school's link (the send queue uses this for the school it belongs to). */
export const whatsappStateOf = (code: string) => linkOf(code).state;

function closeSocket(l: Link) {
  const s = l.sock;
  l.sock = null; // events from the old socket are ignored from here on
  try {
    s?.end(undefined);
  } catch {
    /* already closed */
  }
}

async function open(l: Link) {
  const { state: auth, saveCreds } = await useMultiFileAuthState(l.dir);
  const version = await fetchLatestBaileysVersion()
    .then((v) => v.version)
    .catch(() => undefined); // fall back to the library's built-in version when offline
  const s = makeWASocket({
    auth,
    version,
    logger,
    browser: Browsers.windows("Desktop"),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  l.sock = s;
  s.ev.on("creds.update", saveCreds);
  s.ev.on("connection.update", async (u) => {
    if (s !== l.sock) return; // an old socket we already replaced

    if (u.qr) {
      l.state = { ...l.state, status: "qr", qr: await QRCode.toDataURL(u.qr, { margin: 1, width: 300 }), error: null };
    }

    if (u.connection === "open") {
      l.retries = 0;
      const id = s.user?.id ?? "";
      l.state = { status: "connected", qr: null, phone: id.split(":")[0].split("@")[0] || null, name: s.user?.name ?? null, error: null };
      console.log(`WhatsApp linked (${l.code}): ${l.state.phone}`);
    }

    if (u.connection === "close") {
      const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      const wasShowingQr = l.state.status === "qr";
      l.sock = null;
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone (or the login became invalid): start fresh next time.
        clearLogin(l);
        l.state = { status: "disconnected", qr: null, phone: null, name: null, error: "WhatsApp was unlinked from the phone. Connect again to link it." };
      } else if (wasShowingQr && code === DisconnectReason.timedOut) {
        l.state = { status: "disconnected", qr: null, phone: null, name: null, error: "The QR code expired before it was scanned. Click Connect to get a new one." };
      } else if (l.retries < 5) {
        // Normal after scanning (WhatsApp asks for a restart), or a dropped connection: reconnect on its own.
        l.retries += 1;
        l.state = { ...l.state, status: "connecting", qr: null };
        setTimeout(() => void start(l), code === DisconnectReason.restartRequired ? 0 : 2000 * l.retries);
      } else {
        l.state = { ...l.state, status: "disconnected", qr: null, error: "Could not reach WhatsApp. Check the internet connection and click Re-Connect." };
      }
    }
  });
}

async function start(l: Link): Promise<WhatsAppState> {
  if (l.sock) return l.state;
  if (!l.starting) {
    l.state = { ...l.state, status: "connecting", qr: null, error: null };
    l.starting = open(l)
      .catch((e) => {
        console.error(`WhatsApp connect failed (${l.code})`, e);
        l.sock = null;
        l.state = { ...l.state, status: "disconnected", qr: null, error: "Could not start WhatsApp. Try again in a moment." };
      })
      .finally(() => {
        l.starting = null;
      });
  }
  await l.starting;
  return l.state;
}

/** Starts this school's session: shows a QR code when no phone is linked yet, or reconnects with the saved login. */
export const connectWhatsApp = () => start(cur());

/** Drops the current connection and opens a new one, keeping the linked phone (a new QR only if none is linked). */
export async function reconnectWhatsApp() {
  const l = cur();
  closeSocket(l);
  l.retries = 0;
  return start(l);
}

/** Unlinks this school's number from WhatsApp and forgets the login. */
export async function logoutWhatsApp() {
  const l = cur();
  const s = l.sock;
  l.sock = null;
  try {
    await s?.logout();
  } catch {
    /* not connected: just forget the login below */
  }
  try {
    s?.end(undefined);
  } catch {
    /* already closed */
  }
  clearLogin(l);
  l.retries = 0;
  l.state = { ...IDLE };
  return l.state;
}

/** Disconnects a school's session without unlinking (used when a school is suspended or deleted). `forget` also removes its saved login. */
export function dropWhatsApp(code: string, forget = false) {
  const l = linkOf(code);
  closeSocket(l);
  l.state = { ...IDLE };
  if (forget) clearLogin(l);
}

export type WhatsAppFile = { data: Buffer; name: string; mime: string };

/** Sends a text message (or a file with the text as its caption) from a school's number to a number with country code (digits only, e.g. "919876543210"). Throws a readable error. */
export async function sendWhatsAppTextFor(code: string, phone: string, text: string, file?: WhatsAppFile) {
  const l = linkOf(code);
  const s = l.sock;
  if (!s || l.state.status !== "connected") throw new Error("WhatsApp is not connected");
  const [found] = (await s.onWhatsApp(phone)) ?? [];
  if (!found?.exists) throw new Error("This number is not on WhatsApp");
  if (file) await s.sendMessage(found.jid, { document: file.data, fileName: file.name, mimetype: file.mime, caption: text });
  else await s.sendMessage(found.jid, { text });
}

/** On server start: reconnect automatically each school that linked a phone before. */
export async function restoreWhatsApp() {
  for (const sc of await listActiveSchools()) {
    const l = linkOf(sc.code);
    if (hasLogin(l)) await runAsSchool(schoolRef(sc.code), () => start(l));
  }
}
