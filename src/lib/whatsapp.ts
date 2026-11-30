import fs from "fs";
import path from "path";
import QRCode from "qrcode";
import pino from "pino";
import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState, type WASocket } from "@whiskeysockets/baileys";

/**
 * One WhatsApp Web session for the school, linked by scanning a QR code (Settings → Linked Devices on the phone).
 * Uses the unofficial Baileys library (WhatsApp Web protocol, no browser). The login is kept in `whatsapp-auth/`
 * so it survives restarts; "Delete from WhatsApp" unlinks the device and removes that folder.
 */
export type WhatsAppStatus = "disconnected" | "connecting" | "qr" | "connected";
export type WhatsAppState = { status: WhatsAppStatus; qr: string | null; phone: string | null; name: string | null; error: string | null };

const AUTH_DIR = path.resolve(process.cwd(), "whatsapp-auth");
const logger = pino({ level: "silent" });

let sock: WASocket | null = null;
let starting: Promise<void> | null = null;
let retries = 0;
let state: WhatsAppState = { status: "disconnected", qr: null, phone: null, name: null, error: null };

export const whatsappState = () => state;
const hasLogin = () => fs.existsSync(path.join(AUTH_DIR, "creds.json"));

function clearLogin() {
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
}

function closeSocket() {
  const s = sock;
  sock = null; // events from the old socket are ignored from here on
  try {
    s?.end(undefined);
  } catch {
    /* already closed */
  }
}

async function open() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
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
  sock = s;
  s.ev.on("creds.update", saveCreds);
  s.ev.on("connection.update", async (u) => {
    if (s !== sock) return; // an old socket we already replaced

    if (u.qr) {
      state = { ...state, status: "qr", qr: await QRCode.toDataURL(u.qr, { margin: 1, width: 300 }), error: null };
    }

    if (u.connection === "open") {
      retries = 0;
      const id = s.user?.id ?? "";
      state = { status: "connected", qr: null, phone: id.split(":")[0].split("@")[0] || null, name: s.user?.name ?? null, error: null };
      console.log(`WhatsApp linked: ${state.phone}`);
    }

    if (u.connection === "close") {
      const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      const wasShowingQr = state.status === "qr";
      sock = null;
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone (or the login became invalid): start fresh next time.
        clearLogin();
        state = { status: "disconnected", qr: null, phone: null, name: null, error: "WhatsApp was unlinked from the phone. Connect again to link it." };
      } else if (wasShowingQr && code === DisconnectReason.timedOut) {
        state = { status: "disconnected", qr: null, phone: null, name: null, error: "The QR code expired before it was scanned. Click Connect to get a new one." };
      } else if (retries < 5) {
        // Normal after scanning (WhatsApp asks for a restart), or a dropped connection: reconnect on its own.
        retries += 1;
        state = { ...state, status: "connecting", qr: null };
        setTimeout(() => void connectWhatsApp(), code === DisconnectReason.restartRequired ? 0 : 2000 * retries);
      } else {
        state = { ...state, status: "disconnected", qr: null, error: "Could not reach WhatsApp. Check the internet connection and click Re-Connect." };
      }
    }
  });
}

/** Starts the session: shows a QR code when no phone is linked yet, or reconnects with the saved login. */
export async function connectWhatsApp(): Promise<WhatsAppState> {
  if (sock) return state;
  if (!starting) {
    state = { ...state, status: "connecting", qr: null, error: null };
    starting = open()
      .catch((e) => {
        console.error("WhatsApp connect failed", e);
        sock = null;
        state = { ...state, status: "disconnected", qr: null, error: "Could not start WhatsApp. Try again in a moment." };
      })
      .finally(() => {
        starting = null;
      });
  }
  await starting;
  return state;
}

/** Drops the current connection and opens a new one, keeping the linked phone (a new QR only if none is linked). */
export async function reconnectWhatsApp() {
  closeSocket();
  retries = 0;
  return connectWhatsApp();
}

/** Unlinks the school's number from WhatsApp and forgets the login. */
export async function logoutWhatsApp() {
  const s = sock;
  sock = null;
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
  clearLogin();
  retries = 0;
  state = { status: "disconnected", qr: null, phone: null, name: null, error: null };
  return state;
}

export type WhatsAppFile = { data: Buffer; name: string; mime: string };

/** Sends a text message (or a file with the text as its caption) to a number with country code (digits only, e.g. "919876543210"). Throws a readable error. */
export async function sendWhatsAppText(phone: string, text: string, file?: WhatsAppFile) {
  const s = sock;
  if (!s || state.status !== "connected") throw new Error("WhatsApp is not connected");
  const [found] = (await s.onWhatsApp(phone)) ?? [];
  if (!found?.exists) throw new Error("This number is not on WhatsApp");
  if (file) await s.sendMessage(found.jid, { document: file.data, fileName: file.name, mimetype: file.mime, caption: text });
  else await s.sendMessage(found.jid, { text });
}

/** On server start: reconnect automatically if a phone was linked before. */
export function restoreWhatsApp() {
  if (hasLogin()) void connectWhatsApp();
}
