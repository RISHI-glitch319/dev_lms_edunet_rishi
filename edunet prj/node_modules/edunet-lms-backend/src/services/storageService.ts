import fs from "node:fs";
import { env } from "../config/env.js";

export const SUPABASE_REF_PREFIX = "supabase:";

export const isSupabaseRef = (value: string | null | undefined): value is string =>
  typeof value === "string" && value.startsWith(SUPABASE_REF_PREFIX);

export const toSupabaseRef = (objectKey: string): string =>
  `${SUPABASE_REF_PREFIX}${objectKey.replace(/^\/+/, "")}`;

export const fromSupabaseRef = (ref: string): string =>
  ref.slice(SUPABASE_REF_PREFIX.length).replace(/^\/+/, "");

export const isSupabaseStorageEnabled = (): boolean =>
  env.NODE_ENV !== "test" &&
  Boolean(env.SUPABASE_URL.trim() && env.SUPABASE_SERVICE_ROLE_KEY.trim() && env.SUPABASE_STORAGE_BUCKET.trim());

const normalizeKey = (objectKey: string): string =>
  objectKey
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");

const encodeObjectPath = (objectKey: string): string =>
  normalizeKey(objectKey)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");

const getStorageConfig = () => {
  const baseUrl = env.SUPABASE_URL.trim().replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY.trim();
  const bucket = env.SUPABASE_STORAGE_BUCKET.trim();
  if (!baseUrl || !key || !bucket) {
    throw new Error("Supabase Storage is not configured (missing SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, or SUPABASE_STORAGE_BUCKET).");
  }
  return { baseUrl, key, bucket };
};

const authHeaders = (key: string): Record<string, string> =>
  key.startsWith("sb_secret_")
    ? { apikey: key }
    : { apikey: key, Authorization: `Bearer ${key}` };

let bucketReadyPromise: Promise<void> | null = null;

/** Ensures the configured private Supabase Storage bucket exists (cached per process). */
export async function ensureSupabaseBucket(): Promise<void> {
  if (bucketReadyPromise) return bucketReadyPromise;

  bucketReadyPromise = (async () => {
    const { baseUrl, key, bucket } = getStorageConfig();
    const bucketUrl = `${baseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`;
    const getRes = await fetch(bucketUrl, {
      method: "GET",
      headers: authHeaders(key),
    });

    if (getRes.ok) return;

    const getText = await getRes.text();
    if (getRes.status !== 404 && !/not found/i.test(getText)) {
      throw new Error(`Supabase bucket check failed (${getRes.status}): ${getText}`);
    }

    const createRes = await fetch(`${baseUrl}/storage/v1/bucket`, {
      method: "POST",
      headers: {
        ...authHeaders(key),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: bucket,
        name: bucket,
        public: false,
      }),
    });

    if (createRes.ok || createRes.status === 409) return;
    const createText = await createRes.text();
    if (/already exists|duplicate/i.test(createText)) return;
    throw new Error(`Failed to create Supabase bucket '${bucket}' (${createRes.status}): ${createText}`);
  })().catch((err) => {
    bucketReadyPromise = null;
    throw err;
  });

  return bucketReadyPromise;
}

/** Uploads a Buffer or local file to Supabase Storage and returns its normalized object key. */
export async function uploadToSupabaseStorage(
  objectKey: string,
  dataOrFilePath: Buffer | string,
  contentType: string,
): Promise<string> {
  await ensureSupabaseBucket();
  const { baseUrl, key, bucket } = getStorageConfig();
  const normalized = normalizeKey(objectKey);
  const body = typeof dataOrFilePath === "string" ? fs.readFileSync(dataOrFilePath) : dataOrFilePath;

  const res = await fetch(
    `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(normalized)}`,
    {
      method: "POST",
      headers: {
        ...authHeaders(key),
        "Content-Type": contentType || "application/octet-stream",
        "x-upsert": "true",
      },
      body: new Uint8Array(body),
    },
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase upload failed for '${normalized}' (${res.status}): ${errText}`);
  }

  return normalized;
}

/** Downloads an object from Supabase Storage as a Buffer, or returns null if missing. */
export async function downloadFromSupabaseStorage(objectKey: string): Promise<Buffer | null> {
  const { baseUrl, key, bucket } = getStorageConfig();
  const normalized = normalizeKey(objectKey);

  const res = await fetch(
    `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(normalized)}`,
    {
      method: "GET",
      headers: authHeaders(key),
    },
  );

  if (res.status === 404) return null;
  if (res.status === 400) {
    const text = await res.text();
    if (/not[_\s-]*found/i.test(text)) return null;
    throw new Error(`Supabase download failed for '${normalized}' (${res.status}): ${text}`);
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase download failed for '${normalized}' (${res.status}): ${text}`);
  }

  return Buffer.from(await res.arrayBuffer());
}

/** Checks whether an object exists in Supabase Storage. */
export async function existsInSupabaseStorage(objectKey: string): Promise<boolean> {
  const { baseUrl, key, bucket } = getStorageConfig();
  const normalized = normalizeKey(objectKey);

  const res = await fetch(
    `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(normalized)}`,
    {
      method: "HEAD",
      headers: authHeaders(key),
    },
  );
  if (res.ok) return true;
  if (res.status === 404 || res.status === 400) return false;
  return false;
}

/** Best-effort deletion of one or more objects from Supabase Storage. */
export async function deleteFromSupabaseStorage(objectKeys: string[]): Promise<void> {
  const prefixes = objectKeys.map(normalizeKey).filter(Boolean);
  if (prefixes.length === 0) return;

  try {
    const { baseUrl, key, bucket } = getStorageConfig();
    await fetch(`${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}`, {
      method: "DELETE",
      headers: {
        ...authHeaders(key),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prefixes }),
    });
  } catch {
    // ignore cleanup failures
  }
}
