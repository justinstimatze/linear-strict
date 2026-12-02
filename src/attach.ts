/**
 * attach_file reads one image from disk and puts it on a ticket. The server never reads a file
 * outside the directories LINEAR_STRICT_ATTACH_DIRS names, and only uploads bytes that are a PNG,
 * JPEG, GIF or WebP image: an agent asked to "attach" a token file or a config gets a refusal, not
 * an upload. Unset, attach_file is off.
 */
import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative } from 'node:path';

export type AttachDirs = readonly string[];

/** Linear's own cap on an upload is larger; a screenshot is well under this. */
export const MAX_ATTACH_BYTES = 10 * 1024 * 1024;

export function attachDirsFromEnv(env: NodeJS.ProcessEnv): AttachDirs | undefined {
  const dirs = (env['LINEAR_STRICT_ATTACH_DIRS'] ?? '')
    .split(':')
    .map((dir) => dir.trim())
    .filter(Boolean);
  return dirs.length > 0 ? dirs : undefined;
}

export interface AttachableImage {
  bytes: Buffer;
  contentType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  filename: string;
  sha256: string;
}

/** The content type the bytes themselves say, whatever the file is named. */
export function sniffImage(bytes: Buffer): AttachableImage['contentType'] | null {
  const at = (offset: number, text: string) =>
    bytes.subarray(offset, offset + text.length).equals(Buffer.from(text, 'latin1'));
  if (at(0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (at(0, '\xff\xd8\xff')) return 'image/jpeg';
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  return null;
}

const refused = (why: string) => new Error(`attach_file: ${why} Nothing was uploaded.`);

/**
 * Reads the file at `path` if it resolves, through any symlink, to a regular file inside one of
 * `dirs`, is at most MAX_ATTACH_BYTES and is an image; throws saying which of those failed.
 */
export async function readAttachableImage(
  path: string,
  dirs: AttachDirs | undefined,
): Promise<AttachableImage> {
  if (!dirs || dirs.length === 0)
    throw refused(
      'this server has no attach directory (LINEAR_STRICT_ATTACH_DIRS is unset), so it attaches nothing.',
    );
  if (!isAbsolute(path)) throw refused(`the path must be absolute, not "${path}".`);
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw refused(`no file at ${path}.`);
  }
  const roots = await Promise.all(dirs.map((dir) => realpath(dir).catch(() => null)));
  const inside = roots.some((root) => {
    if (!root) return false;
    const rel = relative(root, real);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  });
  if (!inside)
    throw refused(
      `${path} is outside the directories this server attaches from (${dirs.join(', ')}).`,
    );
  const handle = await open(real, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw refused(`${path} is not a regular file.`);
    if (stat.size > MAX_ATTACH_BYTES)
      throw refused(
        `${path} is ${String(stat.size)} bytes; the limit is ${String(MAX_ATTACH_BYTES)}.`,
      );
    const bytes = await handle.readFile();
    const contentType = sniffImage(bytes);
    if (!contentType) throw refused(`${path} is not a PNG, JPEG, GIF or WebP image.`);
    return {
      bytes,
      contentType,
      filename: basename(real),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    await handle.close();
  }
}

/** PUTs the bytes to the signed URL Linear's fileUpload returned. */
export type PutFile = (url: string, headers: Record<string, string>, body: Buffer) => Promise<void>;

export const putFileWithFetch: PutFile = async (url, headers, body) => {
  const response = await fetch(url, { method: 'PUT', headers, body });
  if (!response.ok)
    throw new Error(`attach_file: the upload was refused (HTTP ${String(response.status)}).`);
};
