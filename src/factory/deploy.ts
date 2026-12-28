import * as fs from 'node:fs';
import * as path from 'node:path';
import { matchGlob } from '../core/glob';
import type { AppEntry } from './catalog';
import type { FactoryConfig } from './config';
import { appendLine, isSafeId, now, readJson, readLines, sha256, Store, writeJsonAtomic } from './store';

export interface FileEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface Manifest {
  files: FileEntry[];
  /** Hash of the sorted path:hash list. Identifies the tree's content. */
  hash: string;
}

const matches = (rel: string, globs: string[]): boolean => globs.some((g) => matchGlob(rel, g));

/** Relative file paths under root, skipping excluded globs and symlinks. */
export function listFiles(root: string, exclude: string[], max = 60_000): string[] {
  const out: string[] = [];
  const stack = [''];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (matches(rel, exclude) || matches(`${rel}/x`, exclude)) continue;
        stack.push(rel);
      } else if (e.isFile()) {
        if (matches(rel, exclude)) continue;
        out.push(rel);
        if (out.length > max) throw new Error(`More than ${max} files under ${root}. Add exclude rules to the catalog entry.`);
      }
    }
  }
  return out.sort();
}

export function manifestOf(root: string, exclude: string[]): Manifest {
  const files = listFiles(root, exclude).map((rel) => {
    const buf = fs.readFileSync(path.join(root, rel));
    return { path: rel, size: buf.length, sha256: sha256(buf) };
  });
  return { files, hash: sha256(files.map((f) => `${f.path}:${f.sha256}`).join('\n')) };
}

export function copyFiles(from: string, to: string, files: string[]): void {
  for (const rel of files) {
    const dst = path.join(to, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    copyWithRetry(path.join(from, rel), dst);
  }
}

/** A just-stopped process or a virus scanner can hold a file for a few seconds; wait for it rather than stop half-way. */
function copyWithRetry(src: string, dst: string): void {
  for (let i = 0; ; i++) {
    try {
      fs.copyFileSync(src, dst);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 20 || !(code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

export interface Changes {
  added: string[];
  changed: string[];
  /** In the target but not in the artifact. */
  onlyInTarget: string[];
}

export function diffManifests(artifact: Manifest, target: Manifest): Changes {
  const t = new Map(target.files.map((f) => [f.path, f.sha256]));
  const a = new Set(artifact.files.map((f) => f.path));
  return {
    added: artifact.files.filter((f) => !t.has(f.path)).map((f) => f.path),
    changed: artifact.files.filter((f) => t.has(f.path) && t.get(f.path) !== f.sha256).map((f) => f.path),
    onlyInTarget: target.files.filter((f) => !a.has(f.path)).map((f) => f.path),
  };
}

const excludes = (app: AppEntry): string[] => app.rules.exclude;

/** What builds regenerate at any depth. It is never part of a change: not reviewed, not written back to the source. */
export const GENERATED_OUTPUTS = ['**/obj/**', '**/bin/Debug/**', '**/bin/Release/**', '**/node_modules/**', '**/__pycache__/**', '**/*.pyc', '**/.venv/**', '**/.pytest_cache/**', '**/TestResults/**'];

/** The files that make up a change: the catalog excludes, generated output, and the build's artifact folder left out. */
export const changeExcludes = (app: AppEntry): string[] => [...excludes(app), ...GENERATED_OUTPUTS, ...(app.artifactDir ? [`${app.artifactDir.replace(/\\/g, '/').replace(/\/+$/, '')}/**`] : [])];

/** The source manifest narrowed to the files a change is made of, so both sides of a comparison match. */
export const changeFiles = (app: AppEntry, m: Manifest): Manifest => {
  const skip = changeExcludes(app);
  return { ...m, files: m.files.filter((f) => !matches(f.path, skip)) };
};

/** Copies the approved source into the job's own folder. Everything a change request edits is this copy. */
export function prepareWorkspace(app: AppEntry, workDir: string): Manifest {
  if (!app.sourcePath || !fs.existsSync(app.sourcePath)) throw new Error(`The source folder of ${app.name} is not recorded or does not exist.`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  const m = manifestOf(app.sourcePath, excludes(app));
  copyFiles(app.sourcePath, workDir, m.files.map((f) => f.path));
  return m;
}

export const artifactRoot = (app: AppEntry, workDir: string): string => (app.artifactDir ? path.join(workDir, app.artifactDir) : workDir);

export interface Preview {
  appId: string;
  environment: string;
  target: string;
  artifactHash: string;
  sourceHash: string;
  changes: Changes;
  /** Files changed in the workspace compared with the source it was copied from. */
  sourceChanges: Changes;
  sameFolder: boolean;
}

export function buildPreview(app: AppEntry, workDir: string, sourceManifest: Manifest): Preview {
  if (!app.publishedPath) throw new Error(`${app.name} has no published folder in the catalog.`);
  const artifact = manifestOf(artifactRoot(app, workDir), [...excludes(app), ...(app.rules.publishExclude ?? [])]);
  const target = fs.existsSync(app.publishedPath) ? manifestOf(app.publishedPath, excludes(app)) : { files: [], hash: '' };
  const work = manifestOf(workDir, changeExcludes(app));
  return {
    appId: app.id,
    environment: app.environment,
    target: app.publishedPath,
    artifactHash: artifact.hash,
    sourceHash: sourceManifest.hash,
    changes: diffManifests(artifact, target),
    sourceChanges: diffManifests(work, changeFiles(app, sourceManifest)),
    sameFolder: !!app.sourcePath && path.resolve(app.sourcePath) === path.resolve(app.publishedPath) && !app.artifactDir,
  };
}

export interface Snapshot {
  id: string;
  appId: string;
  createdAt: string;
  jobId: string;
  sourceRevision: string;
  publishedPath: string;
  files: FileEntry[];
  hash: string;
  /** Present when the source is a separate folder: a full copy of it, stored under source/. */
  source?: { path: string; files: FileEntry[]; hash: string };
  /** True only when every copied file, published and source, re-read with its recorded hash. */
  verified: boolean;
}

const sameDir = (a?: string, b?: string): boolean => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** The source folder needs its own backup when it exists and is not the published folder. */
export const separateSource = (app: AppEntry): boolean => !!app.sourcePath && !sameDir(app.sourcePath, app.publishedPath) && fs.existsSync(app.sourcePath);

function copyVerified(from: string, to: string, m: Manifest): boolean {
  fs.mkdirSync(to, { recursive: true });
  copyFiles(from, to, m.files.map((f) => f.path));
  return m.files.every((f) => {
    try {
      return sha256(fs.readFileSync(path.join(to, f.path))) === f.sha256;
    } catch {
      return false;
    }
  });
}

function checkCopy(dir: string, files: FileEntry[]): void {
  for (const f of files) {
    let ok = false;
    try {
      ok = sha256(fs.readFileSync(path.join(dir, f.path))) === f.sha256;
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`Snapshot file ${f.path} is missing or does not match its recorded hash. Nothing was restored.`);
  }
}

export const backupDir = (store: Store, app: AppEntry): string => app.backup.location ?? store.p('backups', app.id);

/**
 * Full snapshot of the published folder and, when it is a separate folder, of the source folder
 * (minus excluded paths), then a second pass that re-reads every copied file and compares hashes.
 * Publish must not start unless verified is true.
 */
export function createSnapshot(store: Store, app: AppEntry, jobId: string, sourceRevision: string): Snapshot {
  if (!app.publishedPath) throw new Error('No published folder.');
  const id = `snap_${now().replace(/[-:.TZ]/g, '').slice(0, 14)}_${jobId.slice(-6)}`;
  const dir = path.join(backupDir(store, app), id);
  const m = fs.existsSync(app.publishedPath) ? manifestOf(app.publishedPath, excludes(app)) : { files: [], hash: sha256('') };
  let verified = copyVerified(app.publishedPath, path.join(dir, 'files'), m);
  let source: Snapshot['source'];
  if (separateSource(app)) {
    const s = manifestOf(app.sourcePath!, excludes(app));
    verified = copyVerified(app.sourcePath!, path.join(dir, 'source'), s) && verified;
    source = { path: app.sourcePath!, files: s.files, hash: s.hash };
  }
  const snap: Snapshot = { id, appId: app.id, createdAt: now(), jobId, sourceRevision, publishedPath: app.publishedPath, files: m.files, hash: m.hash, source, verified };
  writeJsonAtomic(path.join(dir, 'manifest.json'), snap);
  return snap;
}

export function listSnapshots(store: Store, app: AppEntry): Snapshot[] {
  const dir = backupDir(store, app);
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(dir).filter((n) => n.startsWith('snap_') && isSafeId(n));
  } catch {
    return [];
  }
  return ids
    .map((id) => readJson<Snapshot | undefined>(path.join(dir, id, 'manifest.json'), undefined))
    .filter((s): s is Snapshot => !!s)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** Keeps the newest snapshots. Returns the IDs removed. */
export function pruneSnapshots(store: Store, app: AppEntry, cfg: FactoryConfig): string[] {
  const keep = app.backup.retention ?? cfg.backupRetention;
  const old = listSnapshots(store, app).slice(Math.max(1, keep));
  for (const s of old) fs.rmSync(path.join(backupDir(store, app), s.id), { recursive: true, force: true });
  return old.map((s) => s.id);
}

export interface Deployment {
  at: string;
  jobId: string;
  appId: string;
  action: 'publish' | 'rollback';
  by: string;
  snapshotId: string;
  artifactHash?: string;
  added: string[];
  changed: string[];
  /** Files the publish added to a separate source folder, so a rollback can take them out again. */
  sourceAdded?: string[];
  outcome: 'succeeded' | 'failed';
  health?: Health;
  error?: string;
}

export const deployments = (store: Store, appId: string): Deployment[] => readLines<Deployment>(store.p('deployments', `${appId}.jsonl`)).reverse();
export const recordDeployment = (store: Store, d: Deployment): void => appendLine(store.p('deployments', `${d.appId}.jsonl`), d);

/** Copies new and changed artifact files into the published folder. Files that exist only in the target are left alone. */
export function publish(app: AppEntry, workDir: string, changes: Changes): void {
  const keep = app.rules.alwaysRetain;
  const files = [...changes.added, ...changes.changed].filter((f) => !matches(f, keep));
  copyFiles(artifactRoot(app, workDir), app.publishedPath!, files);
}

/** Copies workspace changes back to the source folder, when source and published are different folders. */
export function applyToSource(app: AppEntry, workDir: string, changes: Changes, saveBefore: string): void {
  const files = [...changes.added, ...changes.changed];
  copyFiles(app.sourcePath!, saveBefore, changes.changed);
  copyFiles(workDir, app.sourcePath!, files);
}

/**
 * Restores a snapshot: re-verifies its hashes, copies its files back, and removes files that
 * deployments made after the snapshot had added. Retained and excluded paths are never touched.
 * A snapshot that holds the source folder restores it too; every hash is checked before either folder is written.
 */
export function restoreSnapshot(store: Store, app: AppEntry, snapshotId: string): { restored: number; removed: string[]; sourceRestored?: number; sourceRemoved?: string[] } {
  const snap = listSnapshots(store, app).find((s) => s.id === snapshotId);
  if (!snap) throw new Error(`Snapshot ${snapshotId} was not found for ${app.name}.`);
  if (!app.publishedPath || path.resolve(snap.publishedPath) !== path.resolve(app.publishedPath)) throw new Error('The snapshot was taken from a different published folder than the catalog now records.');
  if (snap.source && !sameDir(snap.source.path, app.sourcePath)) throw new Error('The snapshot was taken from a different source folder than the catalog now records. Nothing was restored.');
  const dir = path.join(backupDir(store, app), snap.id, 'files');
  const srcDir = path.join(backupDir(store, app), snap.id, 'source');
  checkCopy(dir, snap.files);
  if (snap.source) checkCopy(srcDir, snap.source.files);

  const later = deployments(store, app.id).filter((d) => d.action === 'publish' && d.at >= snap.createdAt);
  const strip = (root: string, inSnap: Set<string>, added: Iterable<string>, retain: string[]): string[] => {
    const out: string[] = [];
    for (const rel of new Set(added)) {
      if (inSnap.has(rel) || matches(rel, retain) || matches(rel, excludes(app))) continue;
      const abs = path.join(root, rel);
      if (fs.existsSync(abs)) {
        fs.rmSync(abs, { force: true });
        out.push(rel);
      }
    }
    return out;
  };

  const removed = strip(app.publishedPath, new Set(snap.files.map((f) => f.path)), later.flatMap((d) => d.added), app.rules.alwaysRetain);
  const files = snap.files.map((f) => f.path).filter((f) => !matches(f, app.rules.alwaysRetain));
  copyFiles(dir, app.publishedPath, files);
  if (!snap.source) return { restored: files.length, removed };

  const sourceRemoved = strip(snap.source.path, new Set(snap.source.files.map((f) => f.path)), later.flatMap((d) => d.sourceAdded ?? []), []);
  copyFiles(srcDir, snap.source.path, snap.source.files.map((f) => f.path));
  return { restored: files.length, removed, sourceRestored: snap.source.files.length, sourceRemoved };
}

export interface Health {
  configured: boolean;
  ok: boolean;
  status?: number;
  ms?: number;
  error?: string;
  url?: string;
}

export async function healthCheck(app: AppEntry): Promise<Health> {
  if (!app.healthCheck?.url) return { configured: false, ok: true };
  const started = Date.now();
  try {
    const res = await fetch(app.healthCheck.url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    await res.arrayBuffer().catch(() => undefined);
    return { configured: true, url: app.healthCheck.url, status: res.status, ms: Date.now() - started, ok: res.status === (app.healthCheck.expectStatus ?? 200) };
  } catch (e) {
    return { configured: true, url: app.healthCheck.url, ok: false, ms: Date.now() - started, error: (e as Error).message };
  }
}
