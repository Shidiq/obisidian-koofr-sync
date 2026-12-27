export interface CompiledIgnores {
  regexes: RegExp[];
  invalidLines: string[];
}

/**
 * Parse user ignore config: one regex per line.
 * Blank lines and lines starting with "//" are skipped.
 * Invalid regexes are collected (to warn the user) but never fatal.
 */
export function compileIgnores(text: string): CompiledIgnores {
  const regexes: RegExp[] = [];
  const invalidLines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("//")) continue;
    try {
      regexes.push(new RegExp(line));
    } catch {
      invalidLines.push(line);
    }
  }
  return { regexes, invalidLines };
}

/** Paths always ignored regardless of user config. `configDir` is e.g. ".obsidian". */
export function builtinIgnores(configDir: string): RegExp[] {
  const esc = configDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    new RegExp(`^${esc}(/|$)`),
    // Obsidian never lists dotfiles, so a synced one would look deleted on the next run.
    /(^|\/)\./,
    /(^|\/)node_modules(\/|$)/,
    /(^|\/)desktop\.ini$/,
    /(^|\/)Thumbs\.db$/,
  ];
}

/** `path` must be vault-relative with forward slashes. */
export function isIgnored(path: string, regexes: RegExp[]): boolean {
  return regexes.some((r) => r.test(path));
}

/**
 * True only when every path below `dir` is certain to be ignored, so listing it can be skipped.
 * A wrong "yes" would make remote files look deleted, so a regex that constrains what follows
 * the folder name (`$`, lookaround, word boundary) never qualifies, apart from the two common
 * "folder and everything in it" endings: `(/|$)` and `(/.*)?$`.
 */
export function isIgnoredDir(dir: string, regexes: RegExp[]): boolean {
  return regexes.some((r) => {
    const src = r.source.replace(/\(\\?\/\|\$\)$|\(\\?\/\.\*\)\?\$$/, "\\/");
    return !/\$|\(\?|\\b/i.test(src) && new RegExp(src).test(`${dir}/`);
  });
}
