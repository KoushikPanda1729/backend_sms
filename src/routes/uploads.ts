import { Router } from "express";
import express from "express";
import { randomUUID } from "crypto";
import { mkdir, unlink, writeFile } from "fs/promises";
import path from "path";
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { requireSchool } from "../lib/tenant";

// Credentials come from the EC2 instance role; locally set AWS_* env vars.
const s3 = new S3Client({ region: process.env.AWS_REGION ?? "ap-southeast-2" });
const Bucket = process.env.S3_BUCKET ?? "";
const ALLOWED = /^(image\/(png|jpe?g|webp)|application\/pdf)$/;

// ── Where files are kept ──
// S3 when AWS keys can be found (the live server's instance role, or AWS_* in .env). On a computer with no AWS keys, files
// are kept in backend_school/local-uploads instead and served from /files, so photo uploads still work while developing.
// FILE_STORAGE=s3 or FILE_STORAGE=local in .env forces one or the other.
export const LOCAL_DIR = path.resolve(process.cwd(), "local-uploads");
const PUBLIC_URL = (process.env.PUBLIC_API_URL ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/$/, "");

let modePromise: Promise<"s3" | "local"> | null = null;
function storageMode(): Promise<"s3" | "local"> {
  const forced = process.env.FILE_STORAGE?.toLowerCase();
  if (forced === "s3" || forced === "local") return Promise.resolve(forced);
  // Look for AWS keys once (env, ~/.aws, instance role…); give up after 4 s and use the local folder.
  modePromise ??= Promise.race([
    s3.config.credentials().then(
      (c) => (c?.accessKeyId ? "s3" : "local") as "s3" | "local",
      () => "local" as const,
    ),
    new Promise<"local">((r) => setTimeout(() => r("local"), 4000)),
  ]).then((m) => {
    console.log(m === "s3" ? "File storage: S3 bucket" : `File storage: no AWS keys found — saving files in ${LOCAL_DIR}`);
    return m;
  });
  return modePromise;
}

// Each school's files are kept apart: under "<code>/" in the bucket and in local-uploads. The stored key stays "students/<file>"
// (the database never holds the school part). The school named in LEGACY_FILES_TENANT (default "skm") keeps the old layout with
// no prefix, so files saved before schools existed are still found.
const prefix = () => {
  const code = requireSchool().code;
  return code === (process.env.LEGACY_FILES_TENANT ?? "skm") ? "" : `${code}/`;
};

/** Only "students/<file>" keys are ever stored; the file name part must be plain so it can't point outside the folder. */
const localPath = (key: string) => {
  const name = key.slice("students/".length);
  if (!key.startsWith("students/") || !/^[\w.-]+$/.test(name)) throw new Error("Invalid key");
  return path.join(LOCAL_DIR, prefix(), "students", name);
};

export const signKey = async (key: string, expiresIn = 3600) =>
  (await storageMode()) === "local"
    ? `${PUBLIC_URL}/files/${prefix()}${key}`
    : getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: `${prefix()}${key}` }), { expiresIn });

export async function deleteKeys(keys: string[]) {
  const own = keys.filter((k) => k.startsWith("students/"));
  if (!own.length) return;
  if ((await storageMode()) === "local") {
    await Promise.all(own.map((k) => unlink(localPath(k)).catch(() => undefined)));
    return;
  }
  await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: own.map((k) => ({ Key: `${prefix()}${k}` })) } }));
}

/**
 * Serves files saved in the local folder (public, like a signed S3 link: the names are random and can't be guessed).
 * Mounted before the login check, because <img> tags can't send the login token.
 */
export const localFilesRouter = Router();
localFilesRouter.use(express.static(LOCAL_DIR, { dotfiles: "deny", index: false, maxAge: "1h" }));
localFilesRouter.use((_req, res) => void res.status(404).json({ error: "Not found" }));

export const uploadsRouter = Router();

// POST /uploads?name=photo.jpg  — raw file body, returns the S3 key to store as fileUrl.
uploadsRouter.post("/", express.raw({ type: () => true, limit: "10mb" }), async (req, res) => {
  const type = String(req.headers["content-type"] ?? "").split(";")[0];
  if (!ALLOWED.test(type)) return void res.status(400).json({ error: "Only png, jpg, webp or pdf allowed" });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return void res.status(400).json({ error: "Empty file" });
  const name = String(req.query.name ?? "file").replace(/[^\w.-]/g, "_").slice(-80);
  const key = `students/${randomUUID()}-${name}`;

  if ((await storageMode()) === "local") {
    try {
      await mkdir(path.join(LOCAL_DIR, prefix(), "students"), { recursive: true });
      await writeFile(localPath(key), req.body);
    } catch (e) {
      console.error("Local file save failed", e);
      return void res.status(500).json({ error: "File storage error: could not save the file on this computer" });
    }
    return void res.status(201).json({ key });
  }

  if (!Bucket) return void res.status(500).json({ error: "S3_BUCKET not configured" });
  try {
    await s3.send(new PutObjectCommand({ Bucket, Key: `${prefix()}${key}`, Body: req.body, ContentType: type }));
  } catch (e: any) {
    console.error("S3 upload failed", e);
    const keys = ["InvalidAccessKeyId", "SignatureDoesNotMatch", "ExpiredToken", "UnrecognizedClientException", "InvalidClientTokenId"];
    const why = e?.name === "CredentialsProviderError"
      ? "no AWS keys are set on this server (add AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY to the backend .env)"
      : keys.includes(e?.name)
      ? "the AWS keys on this server are invalid"
      : e?.name === "AccessDenied"
        ? "the server is not allowed to write to the bucket"
        : e?.name ?? "unknown error";
    return void res.status(502).json({ error: `File storage error: ${why}` });
  }
  res.status(201).json({ key });
});

// GET /uploads/url?key=students/...  — short-lived download link (bucket stays private).
uploadsRouter.get("/url", async (req, res) => {
  const key = String(req.query.key ?? "");
  if (!key.startsWith("students/")) return void res.status(400).json({ error: "Invalid key" });
  res.json({ url: await signKey(key, 300) });
});
