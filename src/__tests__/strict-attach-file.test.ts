import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachDirsFromEnv, MAX_ATTACH_BYTES, sniffImage } from '../attach.js';
import { memoryClaimStore } from '../claims.js';
import { StrictLinear } from '../strict-linear.js';
import { fakeGql, fakeState } from './strict-fake-linear.helper.js';

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(64, 7)]);

let root: string;
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'attach-'));
  dir = join(root, 'images');
  await mkdir(dir);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(attachDirs: string[] | null = [dir]) {
  const state = fakeState();
  const puts: { url: string; headers: Record<string, string>; size: number }[] = [];
  const strict = new StrictLinear({
    gql: fakeGql(state),
    claims: memoryClaimStore(),
    handsOffLabels: ['no-agents'],
    now: () => new Date('2026-12-02T12:00:00Z'),
    attachDirs: attachDirs ?? undefined,
    putFile: (url, headers, body) => {
      puts.push({ url, headers, size: body.length });
      return Promise.resolve();
    },
  });
  return { state, strict, puts };
}

const uploaded = (state: ReturnType<typeof fakeState>) =>
  state.calls.filter((c) => c.operation === 'StrictFileUpload').length;

describe('attach_file', () => {
  it('uploads an image from the attach directory and attaches it with its sha256', async () => {
    const file = join(dir, 'img_abc.png');
    await writeFile(file, PNG);
    const { state, strict, puts } = setup();
    const result = await strict.attachFile('ENG-1', file, 'Screenshot from the report');
    expect(result).toMatchObject({ issue: 'ENG-1', attached: true });
    expect(result.markdown).toMatch(
      /^!\[Screenshot from the report\]\(https:\/\/uploads\.linear\.fake\//,
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]?.headers).toMatchObject({
      'Content-Type': 'image/png',
      'x-goog-meta-fake': 'signed',
    });
    expect(puts[0]?.size).toBe(PNG.length);
    const upload = state.calls.find((c) => c.operation === 'StrictFileUpload');
    expect(upload?.variables).toEqual({
      contentType: 'image/png',
      filename: 'img_abc.png',
      size: PNG.length,
    });
    expect(state.attachments.at(-1)?.metadata).toMatchObject({
      contentType: 'image/png',
      size: PNG.length,
    });
    expect(String(state.attachments.at(-1)?.metadata['sha256'])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('finds the first attachment when the same image is attached again, without a second upload', async () => {
    const first = join(dir, 'a.png');
    const second = join(dir, 'b.png');
    await writeFile(first, PNG);
    await writeFile(second, PNG);
    const { state, strict, puts } = setup();
    await strict.attachFile('ENG-1', first);
    const again = await strict.attachFile('ENG-1', second);
    expect(again).toMatchObject({ attached: false, attachment: { title: 'a.png' } });
    expect(puts).toHaveLength(1);
    expect(uploaded(state)).toBe(1);
  });

  it('refuses a file outside the attach directories, including through a symlink or ..', async () => {
    const secret = join(root, 'token.png');
    await writeFile(secret, PNG);
    await symlink(secret, join(dir, 'link.png'));
    const { state, strict, puts } = setup();
    await expect(strict.attachFile('ENG-1', secret)).rejects.toThrow(/outside the directories/);
    await expect(strict.attachFile('ENG-1', join(dir, 'link.png'))).rejects.toThrow(
      /outside the directories/,
    );
    await expect(strict.attachFile('ENG-1', join(dir, '..', 'token.png'))).rejects.toThrow(
      /outside the directories/,
    );
    await expect(strict.attachFile('ENG-1', 'images/x.png')).rejects.toThrow(/must be absolute/);
    expect(puts).toHaveLength(0);
    expect(uploaded(state)).toBe(0);
  });

  it('refuses bytes that are not an image whatever the file is called, and a file over the size cap', async () => {
    const fake = join(dir, 'env.png');
    await writeFile(fake, 'LINEAR_API_KEY=lin_api_x\n');
    const big = join(dir, 'big.png');
    await writeFile(big, Buffer.concat([PNG, Buffer.alloc(MAX_ATTACH_BYTES)]));
    const { state, strict } = setup();
    await expect(strict.attachFile('ENG-1', fake)).rejects.toThrow(/not a PNG, JPEG, GIF or WebP/);
    await expect(strict.attachFile('ENG-1', big)).rejects.toThrow(/the limit is/);
    await mkdir(join(dir, 'sub.png'));
    await expect(strict.attachFile('ENG-1', join(dir, 'sub.png'))).rejects.toThrow(
      /not a regular file/,
    );
    expect(uploaded(state)).toBe(0);
  });

  it('is off when no attach directory is configured', async () => {
    const file = join(dir, 'a.png');
    await writeFile(file, PNG);
    const { state, strict } = setup(null);
    await expect(strict.attachFile('ENG-1', file)).rejects.toThrow(
      /LINEAR_STRICT_ATTACH_DIRS is unset/,
    );
    expect(state.calls).toHaveLength(0);
  });

  it('refuses a ticket with a hands-off label before uploading', async () => {
    const file = join(dir, 'a.png');
    await writeFile(file, PNG);
    const { state, strict, puts } = setup();
    state.issue.labels = ['no-agents'];
    await expect(strict.attachFile('ENG-1', file)).rejects.toThrow(/no-agents/);
    expect(puts).toHaveLength(0);
  });
});

describe('sniffImage and attachDirsFromEnv', () => {
  it('names the four image types by their bytes and nothing else', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(Buffer.from('\xff\xd8\xff\xe0', 'latin1'))).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('GIF89a', 'latin1'))).toBe('image/gif');
    expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1'))).toBe('image/webp');
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
  });

  it('reads a colon-separated list and treats empty as off', () => {
    expect(attachDirsFromEnv({ LINEAR_STRICT_ATTACH_DIRS: '/a: /b ' })).toEqual(['/a', '/b']);
    expect(attachDirsFromEnv({ LINEAR_STRICT_ATTACH_DIRS: ' ' })).toBeUndefined();
    expect(attachDirsFromEnv({})).toBeUndefined();
  });
});
