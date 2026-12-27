import { test } from "node:test";
import assert from "node:assert/strict";
import { Platform } from "obsidian";
import { setup, sleep } from "./harness";
import { isIgnoredDir } from "../src/ignore";

console.error = console.warn = () => {};

test("round trip: upload, download, delete", async () => {
  const { server, vault, sync } = await setup({ "a/one.md": "1", "two.md": "2" });
  assert.equal(server.files.get("a/one.md")!.data, "1");
  server.put("b/three.md", "3");
  server.files.delete("two.md");
  await sync();
  assert.equal(vault.files.get("b/three.md")!.data, "3");
  assert.ok(!vault.files.has("two.md"));
});

test("a rename whose upload fails keeps the old remote copy", async () => {
  const { server, vault, sync } = await setup({ "old.md": "text", "keep.md": "k" });
  vault.files.delete("old.md");
  vault.write("new.md", "text");
  server.intercept = (m) => (m === "PUT" ? { status: 405, text: "" } : undefined);
  await sync();
  assert.ok(server.files.has("old.md"));
  server.intercept = () => undefined;
  await sync();
  assert.ok(server.files.has("new.md") && !server.files.has("old.md"));
});

test("remote dotfiles are left alone", async () => {
  const { server, vault, sync } = await setup({ "a.md": "a" });
  server.put(".tool/state.json", "{}");
  await sync();
  await sync();
  assert.ok(server.files.has(".tool/state.json"));
  assert.ok(!vault.files.has(".tool/state.json"));
});

test("typing during a sync is not overwritten by a download or a merge", async () => {
  const { server, vault, sync } = await setup({ "a.md": "a", "c.md": "c" });
  server.put("a.md", "remote");
  server.put("c.md", "remote c");
  vault.write("c.md", "local c");
  server.intercept = (m, p) => {
    if (m === "GET") vault.write(p, "typed just now " + p);
  };
  await sync();
  assert.equal(vault.files.get("a.md")!.data, "typed just now a.md");
  assert.equal(vault.files.get("c.md")!.data, "typed just now c.md");
});

test("a truncated listing aborts instead of deleting local files", async () => {
  const { server, vault, sync } = await setup({ "a.md": "a", "b.md": "b", "c.md": "c" });
  server.intercept = (m) =>
    m === "PROPFIND"
      ? { status: 207, text: `<D:multistatus><D:response><D:href>/dav/Vault/</D:href><D:collection/></D:response><D:resp` }
      : undefined;
  vault.write("d.md", "new");
  await sync();
  assert.equal(vault.files.has("a.md") && vault.files.has("b.md") && vault.files.has("c.md"), true);
});

test("an upload the server stored empty is retried, not recorded as synced", async () => {
  const { server, vault, plugin, sync } = await setup({ "a.md": "a" });
  vault.write("a.md", "edited");
  server.intercept = (m, p) => {
    if (m === "PUT") {
      server.put(p, "");
      return { status: 201 };
    }
  };
  await sync();
  assert.notEqual(plugin.records["a.md"].remoteSize, 0);
  server.intercept = () => undefined;
  await sync();
  assert.equal(server.files.get("a.md")!.data, "edited");
});

test("nothing runs before the vault has finished loading", async () => {
  const { server, vault, app, sync } = await setup({ "a.md": "a", "b.md": "b" });
  app.workspace.layoutReady = false;
  vault.files.clear();
  await sync();
  assert.equal(server.files.size, 2);
});

test("a request that never answers does not block sync forever", async () => {
  const { server, vault, sync } = await setup({ "a.md": "a" });
  vault.write("a.md", "edited");
  let hung = false;
  server.intercept = (m) => {
    if (m === "PROPFIND" && !hung) {
      hung = true;
      return new Promise(() => {});
    }
  };
  await Promise.race([sync(), sleep(2000).then(() => assert.fail("still hanging"))]);
  assert.equal(server.files.get("a.md")!.data, "edited");
});

test("a missing nested base folder is created", async () => {
  const { server, sync, vault } = await setup({}, { remoteBaseDir: "Vault/Deep/Er" });
  vault.write("a.md", "a");
  await sync();
  assert.equal(server.files.get("Deep/Er/a.md")?.data, "a");
});

test("editing one nested note costs one listing, one PUT, one check", async () => {
  const { server, vault, sync } = await setup({ "a/b/c/n.md": "n" });
  vault.write("a/b/c/n.md", "edited");
  await sync();
  assert.equal(server.count("MKCOL"), 0);
  assert.equal(server.count("PUT"), 1);
  assert.equal(server.count("PROPFIND"), 4 + 1);
});

test("a touched file with the same content is not uploaded", async () => {
  const { server, vault, sync } = await setup({ "a.md": "a" });
  vault.write("a.md", "a");
  await sync();
  assert.equal(server.count("PUT"), 0);
});

test("a busy folder does not starve uploads to other folders", async () => {
  const files: Record<string, string> = {};
  for (const d of ["a", "b", "c"]) for (let i = 0; i < 12; i++) files[`${d}/${i}.md`] = `${d}${i}`;
  const { server, vault, sync } = await setup();
  server.latency = 3;
  for (const [p, d] of Object.entries(files)) vault.write(p, d);
  await sync();
  assert.equal(server.files.size, 36);
  assert.equal(server.maxParallelPuts, 3);
});

test("ignored remote folders are not walked", async () => {
  const { server, sync } = await setup({ "a.md": "a" }, { ignoreRegexText: "^graph(/.*)?$" });
  server.put("graph/x/y.json", "1");
  server.put(".git/objects/aa/b", "1");
  await sync();
  assert.deepEqual(server.log, ["PROPFIND "]);
});

test("a folder is only skipped when everything below it is ignored", () => {
  const dir = (re: string) => isIgnoredDir("Private", [new RegExp(re)]);
  for (const re of ["^Private/", "^Private(/|$)", "^Private(/.*)?$", "Priv"]) assert.ok(dir(re), re);
  for (const re of ["^Private$", "^Private/$", "^Private/[^.]*$", "^Private/(?!keep)", "^Private/x", "^Private/\\B"])
    assert.ok(!dir(re), re);
});

test("mobile shows progress in a notice, then removes it", async () => {
  const { server, vault, notices, sync } = await setup({ "a.md": "a" });
  (Platform as any).isMobile = true;
  for (let i = 0; i < 3; i++) vault.write(`n${i}.md`, "x");
  await sync();
  const progress = notices.find((n: any) => n.messages.length > 1);
  assert.match(progress.messages.join("\n"), /0\/3[\s\S]*3\/3/);
  assert.ok(progress.hidden);
  assert.match(notices.at(-1).messages[0], /3 up/);

  await sync(false); // background run with nothing to do stays quiet
  assert.equal(notices.length, 0);
  vault.write("later.md", "x");
  await sync(false);
  assert.ok(notices.some((n: any) => n.messages.some((m: string) => m.includes("1/1"))));
  assert.ok(server.files.has("later.md"));
});

test("repeated background failures replace the sticky notice instead of stacking", async () => {
  const { server, plugin, notices, sync } = await setup({ "a.md": "a" });
  server.intercept = () => ({ status: 401, text: "" });
  await sync(false);
  const first = notices[0];
  await plugin.runSync(false, false);
  assert.ok(first.hidden);
  assert.equal(notices.filter((n: any) => !n.hidden).length, 1);
});

test("a merge whose upload fails is not merged a second time", async () => {
  const { server, vault, sync } = await setup({ "a.md": "base" });
  vault.write("a.md", "mine");
  server.put("a.md", "theirs");
  server.intercept = (m) => (m === "PUT" ? { status: 507, text: "" } : undefined);
  await sync();
  server.intercept = () => undefined;
  await sync();
  assert.equal(vault.files.get("a.md")!.data.split("```new").length - 1, 1);
  assert.equal(server.files.get("a.md")!.data, vault.files.get("a.md")!.data);
});

const OLD = ".obsidian/plugins/koofr-sync";

test("settings, history and merge bases move over from the old plugin ID", async () => {
  const { server, vault, plugin, sync } = await setup({ "a.md": "one\n\nx\n\ntwo", "gone.md": "g" });
  vault.write(`${OLD}/data.json`, JSON.stringify(plugin.data));
  vault.write(`${OLD}/basecache.json`, vault.files.get(".obsidian/plugins/koofr-webdav-sync/basecache.json")!.data);
  vault.files.delete(".obsidian/plugins/koofr-webdav-sync/basecache.json");
  plugin.data = null; // a fresh install under the new ID
  plugin.settings = plugin.records = {};
  await plugin.loadAll();
  assert.equal(plugin.settings.username, "u");
  assert.ok(plugin.data.records["a.md"]);

  vault.files.delete("gone.md"); // only known as a deletion through the old history
  vault.write("a.md", "ONE\n\nx\n\ntwo");
  server.put("a.md", "one\n\nx\n\nTWO");
  await sync();
  assert.ok(!server.files.has("gone.md"));
  assert.equal(vault.files.get("a.md")!.data, "ONE\n\nx\n\nTWO");
});

test("data written by the other plugin with the old ID is not imported", async () => {
  const { vault, plugin } = await setup();
  vault.write(`${OLD}/data.json`, JSON.stringify({ refreshToken: "t", settings: {} }));
  await plugin.loadAll();
  assert.deepEqual(plugin.records, {});
  assert.equal(plugin.data, null);
});

test("sync refuses to run next to a plugin with the old ID", async () => {
  const { server, vault, app, notices, sync } = await setup({ "a.md": "a" });
  app.plugins.enabledPlugins.add("koofr-sync");
  vault.write("a.md", "edited");
  await sync();
  assert.equal(server.log.length, 0);
  assert.match(notices[0].messages[0], /disable/i);
  app.plugins.enabledPlugins.clear();
  await sync();
  assert.equal(server.files.get("a.md")!.data, "edited");
});
