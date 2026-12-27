import { App, normalizePath } from "obsidian";

/** Extensions eligible for three-way merge and base caching. */
export const TEXT_EXTENSIONS = new Set(["md", "txt", "json", "csv", "canvas"]);
export const MAX_MERGE_SIZE = 1024 * 1024; // 1 MB

export function isMergeableTextPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return TEXT_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

/**
 * Null when the bytes are not UTF-8 text: decoding them anyway would replace characters for good.
 * A byte order mark is kept, so it survives a merge.
 */
export function decodeText(data: ArrayBuffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null;
  }
}

/**
 * Stores the last-synced content of small text files, keyed by vault path.
 * Lives in the plugin folder (config dir), which is always excluded from sync.
 * This is what upgrades Smart Conflict from "keep both" to a true 3-way merge.
 */
export class BaseCache {
  private cache: Record<string, string> = {};
  private dirty = false;
  private filePath: string;

  constructor(private app: App, pluginDir: string) {
    this.filePath = normalizePath(`${pluginDir}/basecache.json`);
  }

  async load(): Promise<void> {
    try {
      if (await this.app.vault.adapter.exists(this.filePath)) {
        this.cache = JSON.parse(await this.app.vault.adapter.read(this.filePath));
      }
    } catch (e) {
      console.warn("[koofr-sync] failed to load basecache.json, starting fresh", e);
      this.cache = {};
    }
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false; // before the write, so entries added while it runs are saved next time
    try {
      await this.app.vault.adapter.write(this.filePath, JSON.stringify(this.cache));
    } catch (e) {
      this.dirty = true;
      console.warn("[koofr-sync] failed to save basecache.json", e);
    }
  }

  get(path: string): string | undefined {
    return this.cache[path];
  }

  /** Whether `content` is exactly the last-synced content. False when nothing is cached. */
  matches(path: string, content: ArrayBuffer): boolean {
    return this.cache[path] !== undefined && this.cache[path] === decodeText(content);
  }

  /** Store base content for a path. Content that cannot be merged clears it: the old base no longer applies. */
  set(path: string, content: ArrayBuffer): void {
    const text = isMergeableTextPath(path) && content.byteLength <= MAX_MERGE_SIZE ? decodeText(content) : null;
    if (text === null) return this.delete(path);
    this.cache[path] = text;
    this.dirty = true;
  }

  rename(from: string, to: string): void {
    if (this.cache[from] === undefined) return;
    this.cache[to] = this.cache[from];
    this.delete(from);
  }

  delete(path: string): void {
    if (path in this.cache) {
      delete this.cache[path];
      this.dirty = true;
    }
  }

  /** Drop entries for paths that no longer exist on either side. */
  prune(livePaths: Set<string>): void {
    for (const key of Object.keys(this.cache)) {
      if (!livePaths.has(key)) {
        delete this.cache[key];
        this.dirty = true;
      }
    }
  }
}
