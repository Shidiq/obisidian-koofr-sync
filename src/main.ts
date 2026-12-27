import { Notice, Platform, Plugin, normalizePath } from "obsidian";
import { DEFAULT_SETTINGS, KoofrSyncSettings, PluginData, SyncProgress, SyncRecord } from "./types";
import { KoofrSyncSettingTab } from "./settings";
import { WebDavClient } from "./webdav";
import { SyncEngine, FullSyncPlan } from "./sync";
import { BaseCache } from "./basecache";
import { compileIgnores, builtinIgnores } from "./ignore";

/** Our ID up to 0.1.4. Another plugin in the community store owns it, so its updates overwrote ours. */
const OLD_ID = "koofr-sync";

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default class KoofrSyncPlugin extends Plugin {
  settings: KoofrSyncSettings = { ...DEFAULT_SETTINGS };
  records: Record<string, SyncRecord> = {};
  private statusBar: HTMLElement | null = null;
  private syncing = false;
  private progressText = "";
  private progressNotice: Notice | null = null;
  private errorNotice: Notice | null = null;
  private autoSyncTimer: number | null = null;

  async onload(): Promise<void> {
    await this.loadAll();

    this.addSettingTab(new KoofrSyncSettingTab(this.app, this));

    this.addRibbonIcon("refresh-cw", "Koofr Sync: sync now", () => {
      void this.runSync(false, true);
    });

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => void this.runSync(false, true),
    });

    this.addCommand({
      id: "dry-run",
      name: "Dry run (show plan, change nothing)",
      callback: () => void this.runSync(true, true),
    });

    this.statusBar = this.addStatusBarItem();
    this.setStatus(this.settings.lastSyncAt ? `Koofr: ✓ ${formatTime(this.settings.lastSyncAt)}` : "Koofr: idle");

    this.restartAutoSync();

    if (this.settings.syncOnStartup) {
      this.app.workspace.onLayoutReady(() => {
        const timer = window.setTimeout(
          () => void this.runSync(false, false),
          this.settings.startupDelaySeconds * 1000
        );
        this.register(() => window.clearTimeout(timer));
      });
    }
  }

  onunload(): void {
    if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
  }

  async loadAll(): Promise<void> {
    let data = (await this.loadData()) as Partial<PluginData> | null;
    if (!data && (data = await this.importOldData())) await this.saveData(data);
    this.settings = { ...DEFAULT_SETTINGS, ...(data?.settings ?? {}) };
    this.records = data?.records ?? {};
  }

  /** Without the old history, files deleted since the last sync would come back. */
  private async importOldData(): Promise<PluginData | null> {
    const { adapter, configDir } = this.app.vault;
    const oldDir = normalizePath(`${configDir}/plugins/${OLD_ID}`);
    let data: PluginData;
    try {
      if (!(await adapter.exists(`${oldDir}/data.json`))) return null;
      data = JSON.parse(await adapter.read(`${oldDir}/data.json`));
    } catch (e) {
      console.warn("[koofr-sync] could not read the old plugin data", e);
      return null;
    }
    // The other plugin saves to the same path; only take data that is ours.
    if (typeof data?.settings?.webdavUrl !== "string" || !data.records) return null;
    try {
      if (await adapter.exists(`${oldDir}/basecache.json`)) {
        await adapter.copy(`${oldDir}/basecache.json`, `${this.pluginDir()}/basecache.json`);
      }
    } catch (e) {
      console.warn("[koofr-sync] could not copy the old merge bases", e);
    }
    return data;
  }

  private pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  async saveAll(): Promise<void> {
    await this.saveData({ settings: this.settings, records: this.records });
  }

  restartAutoSync(): void {
    if (this.autoSyncTimer !== null) {
      window.clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    if (this.settings.autoSyncMinutes > 0) {
      this.autoSyncTimer = window.setInterval(
        () => void this.runSync(false, false),
        this.settings.autoSyncMinutes * 60 * 1000
      );
      this.registerInterval(this.autoSyncTimer);
    }
  }

  private setStatus(text: string): void {
    this.statusBar?.setText(text);
  }

  private onProgress = (p: SyncProgress): void => {
    switch (p.phase) {
      case "listing":
        this.showProgress(p.done ? `listing… ${p.done} folders` : "listing…");
        break;
      case "planning":
        this.showProgress("planning…");
        break;
      case "applying":
        // Background runs stay quiet until there is something to transfer.
        this.openProgressNotice();
        this.showProgress(`${p.done}/${p.total}`);
        break;
      case "saving":
        this.showProgress("saving…");
        break;
    }
  };

  private showProgress(text: string): void {
    this.progressText = text;
    this.setStatus(`Koofr: ${text}`);
    this.progressNotice?.setMessage(`Koofr Sync: ${text}`);
  }

  /** Obsidian has no status bar on phones and tablets, so progress goes to a notice there. */
  private openProgressNotice(): void {
    if (!Platform.isMobile || this.progressNotice) return;
    this.progressNotice = new Notice(`Koofr Sync: ${this.progressText}`, 0);
  }

  private closeProgressNotice(): void {
    this.progressNotice?.hide();
    this.progressNotice = null;
  }

  /** Stays until dismissed; replaces the previous one so failing auto-syncs don't pile up. */
  private showError(message: string): void {
    this.errorNotice?.hide();
    this.errorNotice = new Notice(message, 0);
  }

  async runSync(dryRun: boolean, interactive: boolean): Promise<void> {
    const s = this.settings;
    if (!s.webdavUrl || !s.username || !s.password) {
      if (interactive) new Notice("Koofr Sync: configure the WebDAV URL, username, and app password in settings first.");
      return;
    }
    if (this.syncing) {
      if (interactive && Platform.isMobile) {
        this.closeProgressNotice(); // it may have been tapped away
        this.openProgressNotice();
      } else if (interactive) {
        new Notice("Koofr Sync: a sync is already running.");
      }
      return;
    }
    // `plugins` is not in the public typings.
    const { plugins } = this.app as unknown as { plugins?: { enabledPlugins?: Set<string> } };
    if (plugins?.enabledPlugins?.has(OLD_ID)) {
      this.showError(
        `Koofr WebDAV Sync is paused: disable the plugin "Koofr Sync" (${OLD_ID}) in Community plugins first. Two plugins syncing one vault can overwrite each other.`
      );
      return;
    }
    // Until then the file list is incomplete, and missing files would be deleted from the server.
    if (!this.app.workspace.layoutReady) {
      if (interactive) new Notice("Koofr Sync: Obsidian is still loading this vault. Try again in a moment.");
      return;
    }
    this.syncing = true;

    try {
      this.showProgress("starting…");
      if (interactive) this.openProgressNotice();
      const { regexes, invalidLines } = compileIgnores(s.ignoreRegexText);
      if (invalidLines.length > 0) {
        new Notice(`Koofr Sync: skipping invalid ignore regex: ${invalidLines.join(", ")}`);
      }
      const ignores = [...builtinIgnores(this.app.vault.configDir), ...regexes];

      const client = new WebDavClient(s.webdavUrl, s.username, s.password, s.remoteBaseDir);
      const baseCache = new BaseCache(this.app, this.pluginDir());

      const engine = new SyncEngine({
        app: this.app,
        client,
        settings: s,
        records: this.records,
        baseCache,
        ignores,
        persist: () => this.saveAll(),
        onProgress: this.onProgress,
      });

      const plan = await engine.buildPlan();
      for (const w of plan.warnings) console.warn(`[koofr-sync] ${w}`);

      if (dryRun) {
        this.printPlan(plan);
        const guard = engine.checkGuard(plan);
        const changes = plan.items.filter((i) => i.action !== "skip").length;
        new Notice(
          `Koofr Sync dry run: ${changes} planned change(s) across ${plan.totalConsidered} files` +
            (guard ? ` — guard WOULD abort: see console` : "") +
            ". Full plan in the developer console."
        );
        if (guard) console.warn(`[koofr-sync] ${guard}`);
        this.setStatus("Koofr: idle");
        return;
      }

      const guard = engine.checkGuard(plan);
      if (guard) {
        this.showError(guard);
        this.setStatus("Koofr: aborted");
        return;
      }

      if (
        plan.dropRecords.length > 0 ||
        plan.renamedRecords.length > 0 ||
        plan.items.some((i) => i.action !== "skip")
      ) {
        await baseCache.load();
      }
      await client.ensureBaseDir();
      const result = await engine.execute(plan);

      s.lastSyncAt = Date.now();
      await this.saveAll();

      this.closeProgressNotice();
      this.errorNotice?.hide();
      const c = result.counts;
      const parts: string[] = [];
      if (c.uploaded) parts.push(`${c.uploaded} up`);
      if (c.downloaded) parts.push(`${c.downloaded} down`);
      if (c.merged) parts.push(`${c.merged} merged`);
      if (c.keptBoth) parts.push(`${c.keptBoth} kept both`);
      if (c.deletedLocal + c.deletedRemote) parts.push(`${c.deletedLocal + c.deletedRemote} deleted`);
      if (result.failures.length) parts.push(`${result.failures.length} failed`);
      if (c.postponedDeletes) parts.push(`${c.postponedDeletes} deletion(s) postponed`);
      const summary = parts.length ? parts.join(", ") : "no changes";

      if (result.failures.length > 0) {
        for (const f of result.failures) console.error(`[koofr-sync] ${f.path}: ${f.error}`);
        const first = result.failures[0];
        const more = result.failures.length > 1 ? ` (+${result.failures.length - 1} more)` : "";
        new Notice(
          `Koofr Sync finished with errors: ${summary}.\n${first.path}: ${first.error}${more}\n` +
            `Full list in the developer console.`,
          15000
        );
      } else if (interactive || parts.length > 0) {
        new Notice(`Koofr Sync: ${summary}.`);
      }
      if (c.mergedWithMarkers.length > 0) {
        new Notice(
          `Koofr Sync: conflicts written into:\n${c.mergedWithMarkers.join("\n")}`,
          0
        );
      }

      this.setStatus(
        result.failures.length > 0
          ? `Koofr: ${result.failures.length} failed`
          : `Koofr: ✓ ${formatTime(s.lastSyncAt)}`
      );
    } catch (e) {
      console.error("[koofr-sync] sync failed", e);
      const msg = e instanceof Error ? e.message : String(e);
      this.showError(`Koofr Sync failed: ${msg}`);
      this.setStatus("Koofr: error");
    } finally {
      this.closeProgressNotice();
      this.syncing = false;
    }
  }

  private printPlan(plan: FullSyncPlan): void {
    const groups = new Map<string, { path: string; reason: string }[]>();
    for (const item of plan.items) {
      if (item.action === "skip") continue;
      const list = groups.get(item.action) ?? [];
      list.push({ path: item.path, reason: item.reason });
      groups.set(item.action, list);
    }
    console.log(
      `[koofr-sync] DRY RUN — ${plan.totalConsidered} files considered, ` +
        `${plan.destructiveCount} destructive, ${plan.dropRecords.length} stale records to drop`
    );
    for (const [action, list] of groups) {
      console.log(`[koofr-sync] ${action} (${list.length}):`);
      for (const { path, reason } of list) console.log(`    ${path}  — ${reason}`);
    }
    if (plan.dropRecords.length > 0) console.log(`[koofr-sync] drop records:`, plan.dropRecords);
  }
}
