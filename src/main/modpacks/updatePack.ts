import { copyFile, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AppError } from "../core/errors";
import { renameWithRetry } from "../core/fsAtomic";
import { writeZip, type ZipSource } from "../core/zipWrite";
import type { Downloader, DownloadProgress } from "../minecraft/downloader";
import { safeJoin, type Paths } from "../minecraft/paths";
import { sha1File } from "../minecraft/verify";
import { installPackFiles } from "./installFiles";
import type { PackManifest } from "./manifest";
import type { PackFile } from "./mrpackIndex";
import { extractOverrides, type MrpackContents } from "./readMrpack";

/*
 * Updating a profile to another version of its pack. The manifest says what the
 * old version wrote; a file still as written is the pack's to replace or remove,
 * a file that differs was changed by the user and stays unless they say otherwise.
 * Files the pack never wrote (the user's own mods, worlds) are never touched.
 */

export type UpdateAction =
  /** New in this version. */
  | "add"
  /** Changed in this version; the file is still as the old version wrote it. */
  | "update"
  /** Changed in this version, but the user changed the file too: kept unless chosen. */
  | "changed"
  /** Gone from this version, and unchanged: removed. */
  | "remove"
  /** Gone from this version, but the user changed it: kept (now the user's). */
  | "keepRemoved";

export interface UpdateItem {
  path: string;
  action: UpdateAction;
}

export interface UpdatePlan {
  /** Only the paths that change or need a choice. */
  items: UpdateItem[];
  /** The new version's files (path → SHA1): the next manifest. */
  target: Record<string, string>;
  downloads: Map<string, PackFile>;
  /** Overrides, unpacked in the staging folder. */
  stagingDir: string;
  staged: Set<string>;
  snapshot: Map<string, string | undefined>;
}

/** Worlds are never part of an update. */
const untouchable = (path: string) => /^saves(\/|$)/i.test(path);

async function diskSha1(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return "";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return sha1File(path);
}

/**
 * Work out an update: unpack the new version's overrides into `stagingDir` (so their
 * hashes are known) and compare everything with the manifest and the disk.
 */
export async function planUpdate({
  file,
  contents,
  manifest,
  gameDir,
  stagingDir,
  signal,
}: {
  file: string;
  contents: MrpackContents;
  manifest: PackManifest;
  gameDir: string;
  stagingDir: string;
  signal?: AbortSignal;
}): Promise<UpdatePlan> {
  const skipped = new Set(manifest.skipped);
  const downloads = new Map<string, PackFile>();
  const target: Record<string, string> = {};
  for (const f of contents.index.files) {
    if ((f.optional && skipped.has(f.path)) || untouchable(f.path)) continue;
    downloads.set(f.path, f);
    target[f.path] = f.sha1;
  }
  const overrides = await extractOverrides(file, stagingDir, {
    accept: (path) => !untouchable(path),
    ...(signal && { signal }),
  });
  for (const [path, sha1] of overrides) {
    downloads.delete(path); // an override wins over a download
    target[path] = sha1;
  }

  const items: UpdateItem[] = [];
  const snapshot = new Map<string, string | undefined>();
  for (const [path, sha1] of Object.entries(target)) {
    const disk = await diskSha1(safeJoin(gameDir, path));
    snapshot.set(path, disk);
    if (disk === sha1) continue;
    if (disk === undefined) items.push({ path, action: "add" });
    else if (manifest.files[path] === disk)
      items.push({ path, action: "update" });
    else items.push({ path, action: "changed" });
  }
  for (const [path, sha1] of Object.entries(manifest.files)) {
    if (path in target || untouchable(path)) continue;
    const disk = await diskSha1(safeJoin(gameDir, path));
    snapshot.set(path, disk);
    if (disk === undefined) continue;
    items.push({ path, action: disk === sha1 ? "remove" : "keepRemoved" });
  }
  items.sort((a, b) => a.path.localeCompare(b.path));
  return {
    items,
    target,
    downloads,
    stagingDir,
    staged: new Set(overrides.keys()),
    snapshot,
  };
}

export interface ApplyResult {
  added: number;
  updated: number;
  removed: number;
  /** The zip of the files replaced or removed, when there were any. */
  backup?: string;
}

/**
 * Carry out a plan. `replace` are the "changed" paths the user chose to replace.
 * Replaced and removed files are zipped to `backupFile` first.
 */
export async function applyUpdate(
  deps: { paths: Paths; downloader: Pick<Downloader, "run"> },
  {
    plan,
    gameDir,
    replace,
    backupFile,
    signal,
    onProgress,
    commit,
  }: {
    plan: UpdatePlan;
    gameDir: string;
    replace: ReadonlySet<string>;
    backupFile: string;
    signal?: AbortSignal;
    onProgress?: (p: DownloadProgress) => void;
    commit?: () => Promise<void>;
  },
): Promise<ApplyResult> {
  const write = plan.items.filter(
    (i) =>
      i.action === "add" ||
      i.action === "update" ||
      (i.action === "changed" && replace.has(i.path)),
  );
  const remove = plan.items.filter((i) => i.action === "remove");
  const affected = [...write, ...remove];
  const checkFile = async (path: string) => {
    if ((await diskSha1(safeJoin(gameDir, path))) !== plan.snapshot.get(path))
      throw new AppError(
        "MODPACK_UPDATE_STALE",
        "The profile changed since the update preview.",
      );
  };
  for (const path of plan.snapshot.keys()) await checkFile(path);

  // What will be lost, zipped first.
  const old: ZipSource[] = [];
  for (const i of affected) {
    const hash = plan.snapshot.get(i.path);
    if (hash === "")
      throw new AppError(
        "MODPACK_UPDATE_CONFLICT",
        `A pack file is blocked by an existing folder or link: ${i.path}`,
      );
    if (hash === undefined) continue;
    const path = safeJoin(gameDir, i.path);
    const info = await lstat(path);
    old.push({ name: i.path, path, mtimeMs: info.mtimeMs });
  }
  let backup: string | undefined;
  if (old.length > 0) {
    await writeZip(backupFile, old, { ...(signal && { signal }) });
    backup = backupFile;
  }

  const downloads = write
    .map((i) => plan.downloads.get(i.path))
    .filter((f): f is PackFile => f !== undefined);
  await mkdir(dirname(gameDir), { recursive: true });
  const transaction = await mkdtemp(join(dirname(gameDir), ".pack-update-"));
  const incoming = join(transaction, "new");
  const previous = join(transaction, "old");
  const changes: { dest: string; saved?: string; installed?: boolean }[] = [];
  let keepRecovery = false;
  try {
    await installPackFiles(deps, incoming, downloads, {
      ...(signal && { signal }),
      ...(onProgress && { onProgress }),
    });
    for (const i of write) {
      if (!plan.staged.has(i.path)) continue;
      const dest = safeJoin(incoming, i.path);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(safeJoin(plan.stagingDir, i.path), dest);
    }

    for (const path of plan.snapshot.keys()) await checkFile(path);
    for (const [index, i] of affected.entries()) {
      if (signal?.aborted) throw new AppError("CANCELLED", "Update cancelled.");
      const dest = safeJoin(gameDir, i.path);
      const entry: (typeof changes)[number] = { dest };
      changes.push(entry);
      await checkFile(i.path);
      if (plan.snapshot.get(i.path) !== undefined) {
        const saved = safeJoin(previous, i.path);
        await mkdir(dirname(saved), { recursive: true });
        await renameWithRetry(dest, saved);
        entry.saved = saved;
      }
      if (index < write.length) {
        await mkdir(dirname(dest), { recursive: true });
        await renameWithRetry(safeJoin(incoming, i.path), dest);
        entry.installed = true;
      }
    }
    if (signal?.aborted) throw new AppError("CANCELLED", "Update cancelled.");
    await commit?.();
  } catch (err) {
    const rollbackErrors: unknown[] = [];
    for (const { dest, installed, saved } of changes.reverse()) {
      try {
        if (saved) await renameWithRetry(saved, dest);
        else if (installed) await rm(dest);
      } catch (rollbackErr) {
        rollbackErrors.push(rollbackErr);
      }
    }
    if (rollbackErrors.length > 0) {
      keepRecovery = true;
      throw new AggregateError(
        [err, ...rollbackErrors],
        `Modpack rollback failed. Recovery files: ${transaction}`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    if (!keepRecovery)
      await rm(transaction, { recursive: true, force: true }).catch(
        () => undefined,
      );
  }

  return {
    added: write.filter((i) => i.action === "add").length,
    updated: write.length - write.filter((i) => i.action === "add").length,
    removed: remove.length,
    ...(backup && { backup }),
  };
}
