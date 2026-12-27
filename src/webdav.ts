import { requestUrl, RequestUrlResponse } from "obsidian";
import { RemoteEntry } from "./types";
import { pLimit } from "./concurrency";

export class WebDavError extends Error {
  constructor(message: string, public status: number | null, public path?: string) {
    super(message);
    this.name = "WebDavError";
  }
}

/**
 * Statuses worth retrying. 423 is the important one on Koofr: it locks a folder for
 * the duration of a write, so parallel writes into one folder get "Locked" back.
 */
const RETRY_STATUSES = new Set([423, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 5;
/**
 * Stop uploading for the rest of a run once this many PUTs have failed and none
 * has succeeded. A failed PUT on Koofr still truncates
 * the remote file to 0 bytes, so every further attempt empties another remote copy.
 */
const PUT_BREAKER_THRESHOLD = 3;
const BASE_BACKOFF_MS = 400;
/** requestUrl has no timeout of its own; iOS can leave a request pending forever after a suspend. */
const TIMEOUT_MS = 60_000;
/** Slowest transfer speed still treated as alive (20 KB/s). */
const MIN_BYTES_PER_MS = 20;
/** Listing is read-only and never hits Koofr's folder lock, so it can run wider than transfers. */
const LIST_CONCURRENCY = 10;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer from the server after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getetag/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>`;

/** Parent folder of a vault-relative path; "" means the remote base dir itself. */
export function parentDir(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function encodeSegments(path: string): string {
  return path
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join("/");
}

function statusMessage(status: number): string {
  switch (status) {
    case 401:
    case 403:
      return "Authentication failed — check username and app password";
    case 404:
      return "Not found";
    case 423:
      return "Resource is locked on the server";
    case 507:
      return "Server storage quota exceeded";
    default:
      return `Server returned HTTP ${status}`;
  }
}

/** Server bodies carry the real reason; keep a short slice of it in the error. */
function bodySnippet(resp: RequestUrlResponse): string {
  let text = "";
  try {
    text = (resp.text ?? "").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
  if (!text) return "";
  return ` — ${text.length > 200 ? text.slice(0, 200) + "…" : text}`;
}

/**
 * Koofr's WebDAV (Go x/net/webdav) answers a PUT it cannot store with 404 (failed to
 * open the file) or 405 (failed to write it), so on PUT both mean "the server could
 * not save the file", not a missing path or a bad verb.
 */
function methodStatusMessage(method: string, status: number): string {
  if (method === "PUT" && (status === 404 || status === 405)) {
    return "Server could not store the file — check that uploading works in the Koofr web app";
  }
  return statusMessage(status);
}

function davError(method: string, resp: RequestUrlResponse, path: string): WebDavError {
  return new WebDavError(
    `${method} ${path || "/"} failed: ${methodStatusMessage(method, resp.status)} (HTTP ${resp.status})${bodySnippet(resp)}`,
    resp.status,
    path
  );
}

export interface ConnectivityResult {
  ok: boolean;
  message: string;
}

/** Create one per sync run: folder knowledge and the upload breaker must not outlive it. */
export class WebDavClient {
  private rootUrl: string; // WebDAV root as configured, no trailing slash
  private baseUrl: string; // full URL to the remote base dir, no trailing slash
  private baseExists = false;
  private basePathPrefix: string; // decoded pathname of baseUrl, used to strip hrefs
  private authHeader: string;
  private knownDirs = new Map<string, Promise<void>>();
  // One in-flight write per remote folder — Koofr locks the folder while writing.
  private dirLocks = new Map<string, Promise<unknown>>();
  // Files the server knows under another spelling, see useRemoteName.
  private remoteNames = new Map<string, string>();
  private putFailures = 0;
  private putSuccesses = 0;

  constructor(webdavUrl: string, username: string, password: string, remoteBaseDir: string) {
    this.rootUrl = webdavUrl.replace(/\/+$/, "");
    const baseDirPart = encodeSegments(remoteBaseDir);
    this.baseUrl = baseDirPart ? `${this.rootUrl}/${baseDirPart}` : this.rootUrl;
    // btoa(unescape(encodeURIComponent(...))) handles non-ASCII credentials
    this.authHeader = "Basic " + btoa(unescape(encodeURIComponent(`${username}:${password}`)));
    const u = new URL(this.baseUrl);
    this.basePathPrefix = decodeURIComponent(u.pathname).replace(/\/+$/, "");
  }

  /** From now on, requests for the file `path` go to `remotePath`. */
  useRemoteName(path: string, remotePath: string): void {
    this.remoteNames.set(path, remotePath);
  }

  private remoteName(path: string): string {
    return this.remoteNames.get(path) ?? path;
  }

  private urlFor(path: string, isDir = false): string {
    const enc = encodeSegments(path);
    if (!enc) return this.baseUrl + (isDir ? "/" : "");
    return `${this.baseUrl}/${enc}${isDir ? "/" : ""}`;
  }

  /**
   * One request, retried on transient failures (locked folder, throttling, 5xx,
   * network errors). All verbs used here are idempotent, so replaying is safe.
   * `bytes` is the size of the file being transferred, to scale the timeout.
   */
  private async request(
    method: string,
    url: string,
    extraHeaders: Record<string, string> = {},
    body?: string | ArrayBuffer,
    bytes = 0
  ): Promise<RequestUrlResponse> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let resp: RequestUrlResponse;
      try {
        resp = await withTimeout(
          requestUrl({
            url,
            method,
            headers: { Authorization: this.authHeader, ...extraHeaders },
            body,
            throw: false,
          }),
          TIMEOUT_MS + bytes / MIN_BYTES_PER_MS
        );
      } catch (e) {
        lastError = e;
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(this.backoff(attempt));
        continue;
      }
      if (!RETRY_STATUSES.has(resp.status) || attempt === MAX_ATTEMPTS) return resp;
      await sleep(this.backoff(attempt));
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`Network error: ${String(lastError)}`);
  }

  /** Exponential backoff with jitter, so retries from parallel tasks spread out. */
  private backoff(attempt: number): number {
    return BASE_BACKOFF_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
  }

  /**
   * Serialize writes that touch the same remote folder. Different folders still run
   * in parallel, so overall concurrency is preserved.
   */
  private withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.dirLocks.get(dir) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.dirLocks.set(dir, settled);
    return run;
  }

  /** Convert a multistatus href into a vault-relative path ("" = the base dir itself). */
  private hrefToRelPath(href: string): string | null {
    let pathname = href;
    if (/^https?:\/\//i.test(href)) {
      try {
        pathname = new URL(href).pathname;
      } catch {
        return null;
      }
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      decoded = pathname;
    }
    decoded = decoded.replace(/\/+$/, "");
    if (decoded === this.basePathPrefix) return "";
    if (!decoded.startsWith(this.basePathPrefix + "/")) return null;
    return decoded.slice(this.basePathPrefix.length + 1);
  }

  private parseMultistatus(xml: string): RemoteEntry[] {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    // Browsers keep whatever parsed before the error; a partial listing would read as deletions.
    if (doc.getElementsByTagName("parsererror").length > 0) {
      throw new Error("The server sent an incomplete or invalid folder listing");
    }
    const responses = doc.getElementsByTagNameNS("DAV:", "response");
    const entries: RemoteEntry[] = [];
    for (let i = 0; i < responses.length; i++) {
      const resp = responses[i];
      const hrefEl = resp.getElementsByTagNameNS("DAV:", "href")[0];
      if (!hrefEl || !hrefEl.textContent) continue;
      const relPath = this.hrefToRelPath(hrefEl.textContent.trim());
      if (relPath === null) continue;

      const isDir = resp.getElementsByTagNameNS("DAV:", "collection").length > 0;
      const lenEl = resp.getElementsByTagNameNS("DAV:", "getcontentlength")[0];
      const etagEl = resp.getElementsByTagNameNS("DAV:", "getetag")[0];
      const modEl = resp.getElementsByTagNameNS("DAV:", "getlastmodified")[0];

      let etag: string | null = null;
      if (etagEl && etagEl.textContent) {
        etag = etagEl.textContent.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
      }
      let mtime: number | null = null;
      if (modEl && modEl.textContent) {
        const t = Date.parse(modEl.textContent.trim());
        if (!isNaN(t)) mtime = t;
      }

      entries.push({
        path: relPath,
        isDir,
        size: lenEl && lenEl.textContent ? parseInt(lenEl.textContent, 10) || 0 : 0,
        etag,
        mtime,
      });
    }
    return entries;
  }

  /** PROPFIND Depth 0 on the base dir — used by the "Check connectivity" button. */
  async check(): Promise<ConnectivityResult> {
    let resp: RequestUrlResponse;
    try {
      resp = await this.request("PROPFIND", this.baseUrl, {
        Depth: "0",
        "Content-Type": "application/xml; charset=utf-8",
      }, PROPFIND_BODY);
    } catch (e) {
      return { ok: false, message: `Network error: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (resp.status === 207 || resp.status === 200) {
      return { ok: true, message: "Connected — WebDAV server and credentials are working." };
    }
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, message: "Authentication failed — check your username and app password." };
    }
    if (resp.status === 404) {
      return {
        ok: true,
        message: "Server and credentials OK. Remote base folder does not exist yet — it will be created on first sync.",
      };
    }
    return { ok: false, message: statusMessage(resp.status) };
  }

  /** PROPFIND Depth 1 on a directory. Returns children only (self entry removed). */
  async listDir(dirPath: string): Promise<RemoteEntry[]> {
    const resp = await this.request("PROPFIND", this.urlFor(dirPath, true), {
      Depth: "1",
      "Content-Type": "application/xml; charset=utf-8",
    }, PROPFIND_BODY);
    if (resp.status === 404) throw new WebDavError("Not found", 404, dirPath);
    if (resp.status !== 207) throw davError("PROPFIND", resp, dirPath);
    const self = dirPath.replace(/\/+$/, "");
    const entries = this.parseMultistatus(resp.text);
    // Even an empty folder lists itself. Taking this for an empty one would delete its files.
    if (entries.length === 0) throw new Error(`The server sent an empty listing for ${dirPath || "/"}`);
    return entries.filter((e) => e.path !== self);
  }

  /**
   * Recursively list all files under the base dir (Depth-1 walks, bounded concurrency),
   * leaving out folders `skipDir` accepts. A 404 on the base dir itself is an empty remote.
   */
  async walk(skipDir: (dir: string) => boolean, onListed: (folders: number) => void): Promise<RemoteEntry[]> {
    const files: RemoteEntry[] = [];
    const limit = pLimit(LIST_CONCURRENCY);
    let listed = 0;
    let failed = false;

    const visit = async (dir: string): Promise<void> => {
      const children = await limit(async () => (failed ? [] : this.listDir(dir)));
      if (failed) return;
      onListed(++listed);
      // Known to exist, so uploads need no MKCOL for it.
      if (dir === "") this.baseExists = true;
      else this.knownDirs.set(dir, Promise.resolve());
      const subdirs: string[] = [];
      for (const c of children) {
        if (!c.isDir) files.push(c);
        else if (!skipDir(c.path)) subdirs.push(c.path);
      }
      await Promise.all(subdirs.map((d) => visit(d)));
    };

    try {
      await visit("");
    } catch (e) {
      failed = true; // the other visits are still running
      if (e instanceof WebDavError && e.status === 404 && (e.path === "" || e.path === undefined)) {
        return []; // base dir missing — empty remote
      }
      throw e;
    }
    return files;
  }

  async getFile(path: string, size: number): Promise<ArrayBuffer> {
    const resp = await this.request("GET", this.urlFor(this.remoteName(path)), {}, undefined, size);
    if (resp.status < 200 || resp.status >= 300) throw davError("GET", resp, path);
    // Koofr empties a file before it stores a new version, so this can catch another device mid-upload.
    const got = resp.arrayBuffer.byteLength;
    if (got !== size) throw new Error(`Downloaded ${got} bytes but the server listed ${size}, left for the next sync`);
    return resp.arrayBuffer;
  }

  async putFile(path: string, data: ArrayBuffer): Promise<void> {
    this.checkPutBreaker(path);
    const remotePath = this.remoteName(path);
    await this.mkcolForFile(remotePath);
    await this.withDirLock(parentDir(remotePath), async () => {
      this.checkPutBreaker(path);
      const resp = await this.request("PUT", this.urlFor(remotePath), {
        "Content-Type": "application/octet-stream",
      }, data, data.byteLength);
      if (resp.status >= 200 && resp.status < 300) {
        this.putSuccesses++;
        return;
      }
      this.putFailures++;
      throw davError("PUT", resp, path);
    });
  }

  private checkPutBreaker(path: string): void {
    if (this.putSuccesses === 0 && this.putFailures >= PUT_BREAKER_THRESHOLD) {
      throw new WebDavError(
        `PUT ${path} skipped: the server rejected the first ${this.putFailures} uploads of this run, so no more were attempted`,
        null,
        path
      );
    }
  }

  async deleteFile(path: string): Promise<void> {
    const remotePath = this.remoteName(path);
    await this.withDirLock(parentDir(remotePath), async () => {
      const resp = await this.request("DELETE", this.urlFor(remotePath));
      // 404 = already gone, which is what we wanted
      if (resp.status !== 404 && (resp.status < 200 || resp.status >= 300)) {
        throw davError("DELETE", resp, path);
      }
    });
  }

  /** PROPFIND Depth 0 on a single file — used to confirm a PUT and capture its etag. */
  async statFile(path: string): Promise<RemoteEntry | null> {
    const resp = await this.request("PROPFIND", this.urlFor(this.remoteName(path)), {
      Depth: "0",
      "Content-Type": "application/xml; charset=utf-8",
    }, PROPFIND_BODY);
    if (resp.status === 404) return null;
    if (resp.status !== 207) throw davError("PROPFIND", resp, path);
    const entries = this.parseMultistatus(resp.text);
    return entries.length > 0 ? entries[0] : null;
  }

  /**
   * Ensure every parent collection of `filePath` exists. Each MKCOL is memoized as a
   * promise, so parallel uploads into one folder await a single MKCOL instead of
   * firing duplicates the server would answer with a lock error.
   */
  private async mkcolForFile(filePath: string): Promise<void> {
    const parts = filePath.split("/").filter((s) => s.length > 0);
    parts.pop(); // drop file name
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      let pending = this.knownDirs.get(current);
      if (!pending) {
        const dir = current;
        // MKCOL writes into the *parent*, so it takes the parent's lock.
        pending = this.withDirLock(parentDir(dir), () => this.mkcol(dir));
        this.knownDirs.set(dir, pending);
        // A failed MKCOL must not be cached as done.
        pending.catch(() => this.knownDirs.delete(dir));
      }
      await pending;
    }
  }

  /** Create the remote base dir chain itself (used on first sync). */
  async ensureBaseDir(): Promise<void> {
    if (this.baseExists) return;
    let url = this.rootUrl;
    for (const segment of this.baseUrl.slice(this.rootUrl.length).split("/").filter(Boolean)) {
      url += `/${segment}`;
      const resp = await this.request("MKCOL", url + "/");
      if (![201, 200, 405, 301].includes(resp.status)) throw davError("MKCOL", resp, "");
    }
  }

  private async mkcol(dirPath: string): Promise<void> {
    const resp = await this.request("MKCOL", this.urlFor(dirPath, true));
    // 405 = already exists; 409 = parent missing (shouldn't happen given the ordered chain)
    if (![201, 200, 405].includes(resp.status)) throw davError("MKCOL", resp, dirPath);
  }
}
