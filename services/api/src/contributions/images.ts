import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fromRoot } from '../paths.js';

/**
 * Where contribution images live. Keys are `public/<id>.jpg` (the blurred, metadata-free copy that
 * may be shown once approved) and `originals/<id>` (an unblurred original, kept ONLY for a
 * documented moderation need and purged by its deletion date). Never served from a CDN path the
 * app could guess: the API checks status before it returns a byte.
 */
export interface ImageStore {
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<boolean>;
  keys(prefix: string): Promise<string[]>;
}

const KEY = /^(public|originals)\/[A-Za-z0-9_.-]{1,160}$/;

function checkKey(key: string): string {
  if (!KEY.test(key) || key.includes('..')) throw new Error(`invalid image key ${key}`);
  return key;
}

export class MemoryImageStore implements ImageStore {
  private readonly items = new Map<string, Buffer>();
  async put(key: string, bytes: Buffer): Promise<void> {
    this.items.set(checkKey(key), Buffer.from(bytes));
  }
  async get(key: string): Promise<Buffer | null> {
    return this.items.get(checkKey(key)) ?? null;
  }
  async delete(key: string): Promise<boolean> {
    return this.items.delete(checkKey(key));
  }
  async keys(prefix: string): Promise<string[]> {
    return [...this.items.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

/** Files under one directory (a Docker volume in pilot / prod). */
export class FileImageStore implements ImageStore {
  private readonly root: string;
  constructor(dir: string) {
    this.root = resolve(fromRoot(dir));
  }
  private path(key: string): string {
    const p = resolve(join(this.root, checkKey(key)));
    if (!p.startsWith(this.root + sep)) throw new Error(`invalid image key ${key}`);
    return p;
  }
  async put(key: string, bytes: Buffer): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, bytes, { mode: 0o600 });
  }
  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.path(key));
    } catch {
      return null;
    }
  }
  async delete(key: string): Promise<boolean> {
    try {
      await rm(this.path(key));
      return true;
    } catch {
      return false;
    }
  }
  async keys(prefix: string): Promise<string[]> {
    const dir = prefix.split('/')[0] ?? '';
    try {
      return (await readdir(join(this.root, dir))).map((f) => `${dir}/${f}`).filter((k) => k.startsWith(prefix)).sort();
    } catch {
      return [];
    }
  }
}
