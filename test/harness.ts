import { http, Notice, Platform, TFile } from "obsidian";
import KoofrSyncPlugin from "../src/main";

const g = globalThis as any;
const realSetTimeout = setTimeout;
export const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
g.window = globalThis;
// Backoffs and timeouts run 1000x faster; the fake server uses the real clock.
g.setTimeout = (fn: () => void, ms = 0) => realSetTimeout(fn, ms / 1000);

class El {
  constructor(public textContent: string) {}
  getElementsByTagNameNS(_ns: string, name: string): El[] {
    return [...this.textContent.matchAll(new RegExp(`<D:${name}>(.*?)</D:${name}>|<D:${name}/>`, "gs"))].map(
      (m) => new El(m[1] ?? "")
    );
  }
  // Like browsers: malformed XML keeps what was parsed and adds a <parsererror>.
  getElementsByTagName(name: string): El[] {
    return name === "parsererror" && !this.textContent.endsWith("</D:multistatus>") ? [new El("")] : [];
  }
}
g.DOMParser = class {
  parseFromString(xml: string) {
    return new El(xml);
  }
};

// File contents are strings with one character per byte, so tests can hold bytes that are not UTF-8.
const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0)).buffer as ArrayBuffer;
const dec = (b: ArrayBuffer) => Buffer.from(b).toString("latin1");
const parent = (p: string) => p.split("/").slice(0, -1).join("/");
const parents = (p: string): string[] => (parent(p) ? [...parents(parent(p)), parent(p)] : []);

export class FakeServer {
  files = new Map<string, { data: string; etag: string }>();
  dirs = new Set<string>([""]);
  log: string[] = [];
  maxParallelPuts = 0;
  latency = 0;
  /** Koofr finds "Note.md" when asked for "note.md", and keeps the name it already has. */
  ignoreCase = false;
  /** Return a response to override the default behaviour for one request. */
  intercept: (method: string, path: string) => any = () => undefined;
  private etag = 0;
  private puts = 0;
  private locked = new Set<string>();

  put(path: string, data: string) {
    for (const d of parents(path)) this.dirs.add(d);
    this.files.set(path, { data, etag: `e${++this.etag}` });
  }
  count(method: string) {
    return this.log.filter((l) => l.startsWith(method + " ")).length;
  }
  private storedName(path: string): string {
    if (!path || !this.ignoreCase) return path;
    const dir = this.storedName(parent(path));
    const full = (dir ? dir + "/" : "") + path.split("/").pop();
    return [...this.files.keys(), ...this.dirs].find((p) => p.toLowerCase() === full.toLowerCase()) ?? full;
  }
  private xml(path: string, isDir: boolean) {
    const f = this.files.get(path);
    const href = "/dav/Vault/" + path.split("/").map(encodeURIComponent).join("/");
    return `<D:response><D:href>${href}</D:href>${
      isDir ? "<D:collection/>" : `<D:getcontentlength>${f!.data.length}</D:getcontentlength><D:getetag>"${f!.etag}"</D:getetag>`
    }</D:response>`;
  }
  handle = async (req: any): Promise<any> => {
    const path = this.storedName(
      decodeURIComponent(new URL(req.url).pathname).replace(/^\/dav\/Vault\/?/, "").replace(/\/$/, "")
    );
    this.log.push(`${req.method} ${path}`);
    const write = ["PUT", "DELETE", "MKCOL"].includes(req.method);
    if (write && this.locked.has(parent(path))) return { status: 423, text: "" };
    if (write) this.locked.add(parent(path));
    if (req.method === "PUT") this.maxParallelPuts = Math.max(this.maxParallelPuts, ++this.puts);
    try {
      await sleep(this.latency);
      return (await this.intercept(req.method, path)) ?? this.respond(req, path);
    } finally {
      if (write) this.locked.delete(parent(path));
      if (req.method === "PUT") this.puts--;
    }
  };
  private respond(req: any, path: string) {
    switch (req.method) {
      case "PROPFIND": {
        if (this.files.has(path)) return { status: 207, text: `<D:multistatus>${this.xml(path, false)}</D:multistatus>` };
        if (!this.dirs.has(path)) return { status: 404, text: "" };
        const kids = [...this.dirs].filter((d) => d && parent(d) === path).map((d) => this.xml(d, true));
        kids.push(...[...this.files.keys()].filter((f) => parent(f) === path).map((f) => this.xml(f, false)));
        return { status: 207, text: `<D:multistatus>${this.xml(path, true)}${kids.join("")}</D:multistatus>` };
      }
      case "GET":
        return this.files.has(path) ? { status: 200, arrayBuffer: enc(this.files.get(path)!.data) } : { status: 404 };
      case "PUT":
        if (!this.dirs.has(parent(path))) return { status: 404, text: "" };
        this.put(path, dec(req.body));
        return { status: 201 };
      case "DELETE":
        return { status: this.files.delete(path) ? 204 : 404 };
      case "MKCOL":
        if (this.dirs.has(path)) return { status: 405 };
        if (!this.dirs.has(parent(path))) return { status: 409, text: "" };
        this.dirs.add(path);
        return { status: 201 };
    }
  }
}

export class FakeVault {
  configDir = ".obsidian";
  files = new Map<string, { data: string; mtime: number }>();
  private clock = 1000;
  write(path: string, data: string) {
    this.files.set(path, { data, mtime: ++this.clock });
  }
  private tfile = (path: string) => {
    const f = this.files.get(path)!;
    return new (TFile as any)(path, { size: f.data.length, mtime: f.mtime });
  };
  // Obsidian never indexes dotfiles.
  getFiles = () => [...this.files.keys()].filter((p) => !/(^|\/)\./.test(p)).map(this.tfile);
  getAbstractFileByPath = (p: string) => (this.files.has(p) && !/(^|\/)\./.test(p) ? this.tfile(p) : null);
  createFolder = async () => {};
  trash = async (f: any) => void this.files.delete(f.path);
  adapter = {
    exists: async (p: string) => this.files.has(p),
    read: async (p: string) => this.files.get(p)!.data,
    write: async (p: string, d: string) => this.write(p, d),
    readBinary: async (p: string) => enc(this.files.get(p)!.data),
    writeBinary: async (p: string, d: ArrayBuffer) => this.write(p, dec(d)),
    stat: async (p: string) => {
      const f = this.files.get(p);
      return f ? { size: f.data.length, mtime: f.mtime } : null;
    },
    copy: async (from: string, to: string) => this.write(to, this.files.get(from)!.data),
    trashLocal: async (p: string) => void this.files.delete(p),
  };
}

export async function setup(files: Record<string, string> = {}, settings: object = {}) {
  const server = new FakeServer();
  const vault = new FakeVault();
  const app = { vault, plugins: { enabledPlugins: new Set<string>() }, workspace: { layoutReady: true, onLayoutReady: () => {} } };
  const plugin: any = new (KoofrSyncPlugin as any)(app);
  plugin.settings = {
    ...plugin.settings,
    webdavUrl: "https://dav.test/dav",
    username: "u",
    password: "p",
    remoteBaseDir: "Vault",
    abortPercentage: 100,
    ...settings,
  };
  (http as any).handler = server.handle;
  (Platform as any).isMobile = false;
  const notices = (Notice as any).log as any[];
  for (const [p, d] of Object.entries(files)) vault.write(p, d);
  const sync = async (interactive = true) => {
    server.log = [];
    notices.length = 0;
    await plugin.runSync(false, interactive);
  };
  if (Object.keys(files).length) await sync();
  return { server, vault, app, plugin, notices, sync };
}
