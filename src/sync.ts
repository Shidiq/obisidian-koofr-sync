import { App, TFile, normalizePath } from "obsidian";
import {
  KoofrSyncSettings,
  LocalEntry,
  PlanAction,
  PlanItem,
  RemoteEntry,
  SyncPlan,
  SyncProgress,
  SyncRecord,
} from "./types";
import { WebDavClient, parentDir } from "./webdav";
import { BaseCache, MAX_MERGE_SIZE, decodeText, isMergeableTextPath } from "./basecache";
import { threeWayMerge, conflictCopyName, buffersEqual, emptySideWinner } from "./conflict";
import { listLocal, readLocal, writeLocal, trashLocal } from "./localfs";
import { isIgnored, isIgnoredDir } from "./ignore";
import { pLimit } from "./concurrency";

export interface FullSyncPlan extends SyncPlan {
  dropRecords: string[];
  /** Records to move to the name the file has in the vault now: [from, to]. */
  renamedRecords: [string, string][];
  localFileCount: number;
  warnings: string[];
}

export interface SyncCounts {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  merged: number;
  mergedWithMarkers: string[];
  keptBoth: number;
  postponedDeletes: number;
  adopted: number;
  skipped: number;
}

export interface SyncResult {
  aborted: string | null;
  counts: SyncCounts;
  failures: { path: string; error: string }[];
  warnings: string[];
}

export interface EngineDeps {
  app: App;
  client: WebDavClient;
  settings: KoofrSyncSettings;
  records: Record<string, SyncRecord>;
  baseCache: BaseCache;
  ignores: RegExp[];
  persist: () => Promise<void>;
  onProgress: (p: SyncProgress) => void;
}

const SAVE_INTERVAL_MS = 10_000;
/** Uploads to one folder that share a single confirmation listing. */
const UPLOAD_BATCH = 20;

/** A PUT the server accepted but that has not been confirmed or recorded yet. */
interface SentUpload {
  path: string;
  local: LocalEntry;
  size: number;
  text: ArrayBuffer | null; // kept only for the merge base, so a batch of images is not held in memory
}

export class SyncEngine {
  constructor(private deps: EngineDeps) {}

  async buildPlan(): Promise<FullSyncPlan> {
    const { app, client, records, ignores, onProgress } = this.deps;
    onProgress({ phase: "listing", done: 0, total: 0, failures: [] });

    const remoteAll = await client.walk(
      (dir) => isIgnoredDir(dir, ignores),
      (done) => onProgress({ phase: "listing", done, total: 0, failures: [] })
    );

    const warnings: string[] = [];
    // After the slow remote listing, so that edits made meanwhile are part of the plan.
    const local = listLocal(app).filter((e) => !isIgnored(e.path, ignores));
    const remote = remoteAll.filter((e) => !e.isDir && !isIgnored(e.path, ignores));

    // Warn about vault paths differing only by case (trouble on Windows/Koofr).
    const localByName = new Map<string, string>();
    for (const e of local) {
      const name = looseName(e.path);
      const prev = localByName.get(name);
      if (prev) warnings.push(`Paths differ only by case: "${prev}" vs "${e.path}"`);
      localByName.set(name, e.path);
    }

    onProgress({ phase: "planning", done: 0, total: 0, failures: [] });

    const localMap = new Map(local.map((e) => [e.path, e]));
    // Koofr, Windows and macOS ignore case in names. Renaming "note.md" to "Note.md" must not count as
    // a new file plus a deleted one there, since deleting the old name deletes the file itself.
    const recordPaths = Object.keys(records).filter((p) => !isIgnored(p, ignores));
    const recordByName = new Map(recordPaths.map((p) => [looseName(p), p]));
    const vaultPath = (path: string, taken: (p: string) => boolean): string => {
      if (localMap.has(path)) return path;
      const name = looseName(path);
      const found = localByName.get(name) ?? (records[path] ? path : recordByName.get(name));
      return found !== undefined && !taken(found) ? found : path;
    };

    const remotePaths = new Set(remote.map((e) => e.path));
    const remoteMap = new Map<string, RemoteEntry>();
    for (const e of remote) {
      const path = vaultPath(e.path, (p) => remotePaths.has(p) || remoteMap.has(p));
      if (path !== e.path) client.useRemoteName(path, e.path);
      remoteMap.set(path, e);
    }

    const recordMap = new Map<string, SyncRecord>();
    const renamedRecords: [string, string][] = [];
    for (const old of recordPaths) {
      const path = vaultPath(old, (p) => records[p] !== undefined || recordMap.has(p));
      if (path !== old) renamedRecords.push([old, path]);
      recordMap.set(path, records[old]);
    }

    const allPaths = new Set<string>([...localMap.keys(), ...remoteMap.keys(), ...recordMap.keys()]);

    const items: PlanItem[] = [];
    const dropRecords: string[] = [];

    for (const path of allPaths) {
      const L = localMap.get(path);
      const R = remoteMap.get(path);
      const B = recordMap.get(path);
      items.push(...this.classify(path, L, R, B, dropRecords));
    }

    const destructiveCount = items.filter((i) => i.overwrites).length;
    return {
      items,
      totalConsidered: allPaths.size,
      destructiveCount,
      dropRecords,
      renamedRecords,
      localFileCount: local.length,
      warnings,
    };
  }

  private classify(
    path: string,
    L: LocalEntry | undefined,
    R: RemoteEntry | undefined,
    B: SyncRecord | undefined,
    dropRecords: string[]
  ): PlanItem[] {
    const item = (action: PlanItem["action"], overwrites: boolean, reason: string): PlanItem => ({
      path,
      action,
      local: L,
      remote: R,
      record: B,
      overwrites,
      reason,
    });

    if (!B) {
      if (L && !R) return [item("upload", false, "new local file")];
      if (!L && R) return [item("download", false, "new remote file")];
      if (L && R) {
        if (L.size === R.size) {
          return [item("adopt_record", false, "exists on both sides with equal size (first sync)")];
        }
        return [item("conflict", true, "exists on both sides with different content (first sync, no history)")];
      }
      return [];
    }

    const localChanged = L ? L.mtime !== B.localMtime || L.size !== B.localSize : false;
    const remoteChanged = R
      ? R.etag !== null && B.remoteEtag !== null
        ? R.etag !== B.remoteEtag
        : R.size !== B.remoteSize
      : false;

    if (L && R) {
      if (!localChanged && !remoteChanged) return [item("skip", false, "unchanged")];
      if (localChanged && !remoteChanged) return [item("upload", false, "local edit")];
      if (!localChanged && remoteChanged) return [item("download", true, "remote edit")];
      return [item("conflict", true, "changed on both sides")];
    }
    if (!L && R) {
      if (remoteChanged) return [item("download", false, "deleted locally but edited remotely — edit wins")];
      return [item("delete_remote", true, "deleted locally")];
    }
    if (L && !R) {
      if (localChanged) return [item("upload", false, "deleted remotely but edited locally — edit wins")];
      return [item("delete_local", true, "deleted remotely")];
    }
    dropRecords.push(path);
    return [];
  }

  /** Returns an abort message, or null if the plan passes the safety guard. */
  checkGuard(plan: FullSyncPlan): string | null {
    const { abortPercentage } = this.deps.settings;

    const deleteLocalCount = plan.items.filter((i) => i.action === "delete_local").length;
    if (plan.localFileCount > 0 && deleteLocalCount >= plan.localFileCount) {
      return `Sync aborted: this sync would delete ALL ${plan.localFileCount} local files. The remote base folder is probably wrong or empty.`;
    }

    if (abortPercentage >= 100 || plan.totalConsidered === 0) return null;
    const pct = (plan.destructiveCount / plan.totalConsidered) * 100;
    if (pct > abortPercentage) {
      return `Sync aborted: ${Math.round(pct)}% of ${plan.totalConsidered} files would be deleted or overwritten (threshold ${abortPercentage}%). Check the remote, or raise the threshold in settings.`;
    }
    return null;
  }

  async execute(plan: FullSyncPlan): Promise<SyncResult> {
    const { client, records, baseCache, settings, persist, onProgress } = this.deps;

    const counts: SyncCounts = {
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      merged: 0,
      mergedWithMarkers: [],
      keptBoth: 0,
      postponedDeletes: 0,
      adopted: 0,
      skipped: plan.items.filter((i) => i.action === "skip").length,
    };
    const failures: { path: string; error: string }[] = [];
    const failedActions = new Set<PlanAction>();
    const fail = (item: PlanItem, e: unknown) => {
      failures.push({ path: item.path, error: e instanceof Error ? e.message : String(e) });
      failedActions.add(item.action);
    };

    for (const [from, to] of plan.renamedRecords) {
      records[to] = records[from];
      delete records[from];
      baseCache.rename(from, to);
    }

    const uploads = plan.items.filter((i) => i.action === "upload");
    const transfers = plan.items.filter((i) => ["download", "conflict", "adopt_record"].includes(i.action));
    const deletes = plan.items.filter((i) => i.action === "delete_local" || i.action === "delete_remote");
    const total = uploads.length + transfers.length + deletes.length;
    if (total > 0) onProgress({ phase: "applying", done: 0, total, failures: [] });

    let done = 0;
    let lastSave = Date.now();
    const tick = async () => {
      done++;
      onProgress({ phase: "applying", done, total, failures: failures.map((f) => f.path) });
      if (Date.now() - lastSave >= SAVE_INTERVAL_MS) {
        lastSave = Date.now();
        // Together: a record newer than its cached base would merge against the wrong text.
        await Promise.all([baseCache.save(), persist()]);
      }
    };

    const limit = pLimit(Math.max(1, settings.concurrency));
    // Names claimed by conflict copies during this run, so parallel conflicts can't collide.
    const claimedNames = new Set<string>();

    // Transfers first: a failed transfer must never be followed by its counterpart's delete.
    await Promise.all([
      ...byFolder(uploads).map((items) =>
        limit(async () => {
          for (let i = 0; i < items.length; i += UPLOAD_BATCH) {
            await this.uploadBatch(items.slice(i, i + UPLOAD_BATCH), counts, fail, tick);
          }
        })
      ),
      ...transfers.map((item) =>
        limit(async () => {
          try {
            switch (item.action) {
              case "download":
                await this.doDownload(item.path, item.remote!, item.local);
                counts.downloaded++;
                break;
              case "adopt_record":
                // Ticking a checkbox keeps the size, so text is compared. Other files are taken on trust.
                if (!isMergeableTextPath(item.path)) {
                  this.doAdopt(item.path, item.local!, item.remote!);
                  counts.adopted++;
                  break;
                }
              // falls through
              case "conflict":
                await this.resolveConflict(item, counts, claimedNames);
                break;
            }
          } catch (e) {
            fail(item, e);
          }
          await tick();
        })
      ),
    ]);

    // A rename is an upload plus a delete. If the first half failed, the delete would remove
    // the only copy on that side, so leave it for the next run.
    const safeDeletes = deletes.filter(
      (i) => !failedActions.has(i.action === "delete_remote" ? "upload" : "download")
    );
    counts.postponedDeletes = deletes.length - safeDeletes.length;

    await Promise.all(
      byFolder(safeDeletes).map((items) =>
        limit(async () => {
          for (const item of items) {
            try {
              if (item.action === "delete_local") {
                this.assertLocalUnchanged(item.path, item.local);
                await trashLocal(this.deps.app, item.path);
                counts.deletedLocal++;
              } else {
                await client.deleteFile(item.path);
                counts.deletedRemote++;
              }
              delete records[item.path];
              baseCache.delete(item.path);
            } catch (e) {
              fail(item, e);
            }
            await tick();
          }
        })
      )
    );

    for (const path of plan.dropRecords) delete records[path];

    onProgress({ phase: "saving", done, total, failures: failures.map((f) => f.path) });
    baseCache.prune(new Set(Object.keys(records)));
    await baseCache.save(); // the caller saves the records along with the sync time

    return { aborted: null, counts, failures, warnings: plan.warnings };
  }

  /** Upload files of one folder in turn, then confirm them with a single listing. */
  private async uploadBatch(
    items: PlanItem[],
    counts: SyncCounts,
    fail: (item: PlanItem, e: unknown) => void,
    tick: () => Promise<void>
  ): Promise<void> {
    const { app, client, records, baseCache } = this.deps;
    const sent: { item: PlanItem; upload: SentUpload }[] = [];
    for (const item of items) {
      const { path } = item;
      const local = item.local!;
      try {
        const data = await readLocal(app, path);
        if (item.remote && item.record?.localSize === data.byteLength && baseCache.matches(path, data)) {
          // Only the timestamp moved: the remote already has this content.
          records[path] = { ...item.record, localMtime: local.mtime, localSize: local.size };
          counts.adopted++;
        } else {
          sent.push({ item, upload: await this.send(path, local, data) });
        }
      } catch (e) {
        fail(item, e);
      }
      await tick();
    }

    let listing = new Map<string, RemoteEntry>();
    if (sent.length > 1) {
      try {
        listing = new Map((await client.listDir(parentDir(items[0].path))).map((e) => [e.path, e]));
      } catch {
        // each file is checked on its own below
      }
    }
    for (const { item, upload } of sent) {
      try {
        await this.recordUpload(upload, listing.get(item.path));
        counts.uploaded++;
      } catch (e) {
        fail(item, e);
      }
    }
  }

  private async doUpload(path: string, local: LocalEntry): Promise<void> {
    await this.recordUpload(await this.send(path, local, await readLocal(this.deps.app, path)));
  }

  private async send(path: string, local: LocalEntry, data: ArrayBuffer): Promise<SentUpload> {
    await this.deps.client.putFile(path, data);
    return { path, local, size: data.byteLength, text: isMergeableTextPath(path) ? data : null };
  }

  /** Record an upload once the server is seen holding all of it; Koofr can accept a PUT and keep 0 bytes. */
  private async recordUpload({ path, local, size, text }: SentUpload, listed?: RemoteEntry): Promise<void> {
    const { client, records, baseCache } = this.deps;
    const remote = listed ?? (await client.statFile(path));
    if (!remote || remote.size !== size) {
      throw new Error(`Uploaded ${size} bytes but the server has ${remote ? remote.size : "no file"}`);
    }
    records[path] = {
      localMtime: local.mtime,
      localSize: size, // what was read and sent, which can be newer than the listing
      remoteEtag: remote.etag,
      remoteSize: remote.size,
      syncedAt: Date.now(),
    };
    if (text) baseCache.set(path, text);
  }

  /** A sync leaves time to type: never overwrite or delete a file edited since it was listed. */
  private assertLocalUnchanged(path: string, listed: LocalEntry | undefined): void {
    const file = this.deps.app.vault.getAbstractFileByPath(normalizePath(path));
    const now = file instanceof TFile ? file.stat : undefined;
    if (now?.mtime !== listed?.mtime || now?.size !== listed?.size) {
      throw new Error("Edited on this device during the sync, left as is until the next one");
    }
  }

  private async doDownload(
    path: string,
    remote: RemoteEntry,
    local: LocalEntry | undefined,
    downloaded?: ArrayBuffer
  ): Promise<void> {
    const { app, client, records, baseCache } = this.deps;
    const data = downloaded ?? (await client.getFile(path, remote.size));
    this.assertLocalUnchanged(path, local);
    const entry = await writeLocal(app, path, data, remote.mtime);
    records[path] = {
      localMtime: entry.mtime,
      localSize: entry.size,
      remoteEtag: remote.etag,
      remoteSize: remote.size,
      syncedAt: Date.now(),
    };
    baseCache.set(path, data);
  }

  private doAdopt(path: string, local: LocalEntry, remote: RemoteEntry, data?: ArrayBuffer): void {
    const { records, baseCache } = this.deps;
    records[path] = {
      localMtime: local.mtime,
      localSize: local.size,
      remoteEtag: remote.etag,
      remoteSize: remote.size,
      syncedAt: Date.now(),
    };
    if (data) baseCache.set(path, data);
  }

  /**
   * The remote version is safe in the vault, but `path` still has to be uploaded. If that fails, the
   * next run must see a plain local edit, not the same conflict to resolve again.
   */
  private recordRemoteSeen(path: string, remote: RemoteEntry, data: ArrayBuffer): void {
    this.deps.records[path] = {
      localMtime: 0,
      localSize: data.byteLength,
      remoteEtag: remote.etag,
      remoteSize: remote.size,
      syncedAt: Date.now(),
    };
    this.deps.baseCache.set(path, data);
  }

  private async resolveConflict(
    item: PlanItem,
    counts: SyncCounts,
    claimedNames: Set<string>
  ): Promise<void> {
    const { app, client, settings, baseCache } = this.deps;
    const path = item.path;
    const local = item.local!;
    const remote = item.remote!;

    const localData = await readLocal(app, path);
    const remoteData = await client.getFile(path, remote.size);

    if (buffersEqual(localData, remoteData)) {
      this.doAdopt(path, local, remote, localData);
      counts.adopted++;
      return;
    }

    const winner = emptySideWinner(localData.byteLength, remoteData.byteLength);
    if (winner === "local") {
      await this.doUpload(path, local);
      counts.uploaded++;
      return;
    }
    if (winner === "remote") {
      await this.doDownload(path, remote, local, remoteData);
      counts.downloaded++;
      return;
    }

    switch (settings.conflictAction) {
      case "keep_local":
        await this.doUpload(path, local);
        counts.uploaded++;
        return;
      case "keep_remote":
        await this.doDownload(path, remote, local, remoteData);
        counts.downloaded++;
        return;
      case "keep_newer": {
        // The one place raw remote getlastmodified is compared (documented caveat).
        if (local.mtime >= (remote.mtime ?? 0)) {
          await this.doUpload(path, local);
          counts.uploaded++;
        } else {
          await this.doDownload(path, remote, local, remoteData);
          counts.downloaded++;
        }
        return;
      }
      case "smart":
        break;
    }

    // No cached base (e.g. first sync) → merge against an empty base: whichever
    // side is empty loses cleanly, overlapping content gets conflict markers.
    const base = baseCache.get(path) ?? "";
    const mergeable =
      isMergeableTextPath(path) &&
      localData.byteLength <= MAX_MERGE_SIZE &&
      remoteData.byteLength <= MAX_MERGE_SIZE;
    const localText = mergeable ? decodeText(localData) : null;
    const remoteText = mergeable ? decodeText(remoteData) : null;

    if (localText !== null && remoteText !== null) {
      const style = path.toLowerCase().endsWith(".md") ? "mdFence" : "markers";
      const outcome = threeWayMerge(localText, base, remoteText, style);
      const mergedBuf = new TextEncoder().encode(outcome.text).buffer as ArrayBuffer;
      this.assertLocalUnchanged(path, local);
      const entry = await writeLocal(app, path, mergedBuf, null);
      this.recordRemoteSeen(path, remote, remoteData);
      await this.doUpload(path, entry);
      counts.merged++;
      if (!outcome.clean) counts.mergedWithMarkers.push(path);
      return;
    }

    // Keep both: local version stays at its path (and overwrites remote);
    // the remote version is preserved under a "(conflict ...)" name on both sides.
    const copyName = conflictCopyName(
      path,
      new Date(),
      (p) => claimedNames.has(p) || app.vault.getAbstractFileByPath(p) !== null
    );
    claimedNames.add(copyName);
    const copyEntry = await writeLocal(app, copyName, remoteData, remote.mtime);
    this.recordRemoteSeen(path, remote, remoteData);
    await this.doUpload(copyName, copyEntry);
    await this.doUpload(path, local);
    counts.keptBoth++;
  }
}

/** Equal for names that a server or file system may treat as one: other case, other Unicode form. */
function looseName(path: string): string {
  return normalizePath(path).toLowerCase();
}

/**
 * Koofr accepts one write per folder at a time. Handing each folder's writes to one worker
 * keeps the other workers busy elsewhere instead of queueing on the same folder.
 */
function byFolder(items: PlanItem[]): PlanItem[][] {
  const folders = new Map<string, PlanItem[]>();
  for (const item of items) {
    const dir = parentDir(item.path);
    const folder = folders.get(dir);
    if (folder) folder.push(item);
    else folders.set(dir, [item]);
  }
  return [...folders.values()];
}
