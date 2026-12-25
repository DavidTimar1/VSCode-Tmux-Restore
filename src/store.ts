/**
 * The two full copies of the collections: a JSON file on the host running the extension, and a key in
 * workspaceState, which VS Code keeps on the computer running the window.
 */
import * as fs from 'fs';
import * as path from 'path';
import { applyLimits, Collection, fromOldState, mergeCollections, parseCollections } from './history';

export const FILE_NAME = 'collections.json';
export const LOCAL_KEY = 'tmuxTabRestore.collections';
/** The single list of 0.1.x: read once for migration, never written. */
export const OLD_KEY = 'tmuxTabRestore.tabs';

export interface Memento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface StoreOptions {
  /** Folder of the server file; undefined when no folder is open, then workspaceState alone is used. */
  dir: string | undefined;
  local: Memento;
  log(s: string): void;
  /** The server file could not be read and was renamed aside. */
  onUnreadable(): void;
}

export interface WriteResult {
  hasServer: boolean;
  serverError?: string;
  localError?: string;
}

interface ServerCopy {
  collections: Collection[];
  /** Why the file must not be written: it could not be read and could not be kept aside either. */
  blocked?: string;
  /** The file holds invalid entries that the next refill removes. */
  dirty?: boolean;
}

interface LocalCopy {
  collections: Collection[];
  migrated: boolean;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * VS Code locks a workspace's storage folder `<32 hex>`, and while the lock is held (a second window,
 * or a reload after a crash) hands the extension `<32 hex>-1` up to `-9` instead (ExtensionStoragePaths,
 * src/vs/workbench/api/node/extHostStoragePaths.ts). Following it would split the server copy, so every
 * window uses the unsuffixed folder. `dir` is the extension's own folder inside the workspace folder.
 */
export function sharedDir(dir: string | undefined): string | undefined {
  if (dir === undefined) {
    return undefined;
  }
  const parent = path.dirname(dir);
  const m = /^([0-9a-f]{32})-\d$/i.exec(path.basename(parent));
  return m ? path.join(path.dirname(parent), m[1], path.basename(dir)) : dir;
}

export class Store {
  private readonly dir: string | undefined;

  constructor(private readonly o: StoreOptions) {
    this.dir = sharedDir(o.dir);
  }

  get file(): string | undefined {
    return this.dir ? path.join(this.dir, FILE_NAME) : undefined;
  }

  private readServer(): ServerCopy {
    const file = this.file;
    if (!file) {
      return { collections: [] };
    }
    const aside = `${file}.bad-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    let parsed: ReturnType<typeof parseCollections>;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) {
        throw new Error('not a regular file');
      }
      if ((st.mode & 0o077) !== 0) {
        fs.chmodSync(file, 0o600);
      }
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.collections)) {
        throw new Error('not a collections file of version 1');
      }
      parsed = parseCollections(data.collections);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return { collections: [] };
      }
      try {
        fs.renameSync(file, aside);
      } catch (e2) {
        this.o.log(`Server copy unreadable (${reason(e)}) and could not be renamed (${reason(e2)}); it is left alone`);
        return { collections: [], blocked: `the file is unreadable: ${reason(e)}` };
      }
      this.o.log(`Server copy unreadable (${reason(e)}); renamed to ${aside}`);
      this.o.onUnreadable();
      return { collections: [] };
    }
    if (parsed.rejected > 0) {
      try {
        fs.copyFileSync(file, aside);
        fs.chmodSync(aside, 0o600);
      } catch (e) {
        return { collections: parsed.collections, blocked: `invalid entries could not be kept aside: ${reason(e)}` };
      }
      this.o.log(`Server copy holds ${parsed.rejected} invalid entries; the file as it was is kept as ${aside}`);
    }
    return { collections: parsed.collections, dirty: parsed.rejected > 0 };
  }

  private writeServer(collections: Collection[]): void {
    const file = this.file!;
    const tmp = `${file}.tmp-${process.pid}`;
    fs.mkdirSync(this.dir!, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, collections }, null, 1), { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  private async readLocal(): Promise<LocalCopy> {
    const raw = this.o.local.get(LOCAL_KEY) as { collections?: unknown; migrated?: unknown } | undefined;
    let collections: Collection[] = [];
    if (raw !== undefined) {
      const parsed = Array.isArray(raw?.collections) ? parseCollections(raw.collections) : undefined;
      collections = parsed?.collections ?? [];
      if (!parsed || parsed.rejected > 0) {
        this.o.log('Local copy holds invalid data; kept under the key tmuxTabRestore.collections.bad');
        await this.o.local.update(`${LOCAL_KEY}.bad`, raw);
      }
    }
    return { collections, migrated: raw?.migrated === true };
  }

  private async read(keepId?: string): Promise<{ server: ServerCopy; local: LocalCopy; merged: Collection[] }> {
    const server = this.readServer();
    const local = await this.readLocal();
    const old = local.migrated ? undefined : fromOldState(this.o.local.get(OLD_KEY));
    const merged = mergeCollections(server.collections, old ? local.collections.concat(old) : local.collections, keepId);
    return { server, local, merged };
  }

  /** Both copies merged, newest first. */
  async load(): Promise<Collection[]> {
    return (await this.read()).merged;
  }

  private async put(collections: Collection[], server: ServerCopy, doServer: boolean, doLocal: boolean): Promise<WriteResult> {
    const result: WriteResult = { hasServer: this.file !== undefined };
    if (result.hasServer && doServer) {
      try {
        if (server.blocked) {
          throw new Error(server.blocked);
        }
        this.writeServer(collections);
      } catch (e) {
        result.serverError = reason(e);
        this.o.log(`Server copy not written: ${result.serverError}`);
      }
    }
    if (doLocal) {
      try {
        await this.o.local.update(LOCAL_KEY, { version: 1, migrated: true, collections });
      } catch (e) {
        result.localError = reason(e);
        this.o.log(`Local copy not written: ${result.localError}`);
      }
    }
    return result;
  }

  /** Re-read both copies, apply the change to the merged list and write it to both. */
  async write(change: { upsert?: Collection; remove?: string }): Promise<WriteResult> {
    const keep = change.upsert?.id;
    const { server, merged } = await this.read(keep);
    const gone = change.upsert?.id ?? change.remove;
    const next = merged.filter((c) => c.id !== gone);
    if (change.upsert) {
      next.push(change.upsert);
    }
    return this.put(applyLimits(next, keep), server, true, true);
  }

  /** Refill a copy that is missing, empty, older or was unreadable from the other. */
  async sync(): Promise<void> {
    const { server, local, merged } = await this.read();
    if (merged.length === 0) {
      return;
    }
    const want = JSON.stringify(merged);
    const doServer = this.file !== undefined && (server.dirty === true || JSON.stringify(server.collections) !== want);
    const doLocal = !local.migrated || JSON.stringify(local.collections) !== want;
    if (doServer || doLocal) {
      await this.put(merged, server, doServer, doLocal);
    }
  }
}
