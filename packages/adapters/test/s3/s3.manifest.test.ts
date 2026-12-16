import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketLocationCommand,
  GetBucketTaggingCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutBucketTaggingCommand,
  PutObjectCommand,
  S3Client,
  type Tag,
} from '@aws-sdk/client-s3';
import { Storage } from '@storagesdk/core';
import {
  emptyManifest,
  MANIFEST_PATH,
  type Manifest,
  serializeManifest,
} from '@storagesdk/core/adapter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { s3 } from '../../src/s3/s3.js';

interface BucketState {
  objects: Map<string, string>;
  tags: Tag[] | null;
}

class FakeS3 {
  buckets = new Map<string, BucketState>();
  putTaggingCalls = 0;
  failNextPutObject = false;
  failNextPutTaggingOnBucket: string | null = null;
  timeoutAfterCommitPutTaggingOnBucket: string | null = null;
  denyGetObject = false;

  constructor(initialBuckets: string[]) {
    for (const b of initialBuckets) {
      this.buckets.set(b, { objects: new Map(), tags: null });
    }
  }

  bucket(name: string): BucketState {
    const b = this.buckets.get(name);
    if (!b) throw new Error(`Missing bucket in test: ${name}`);
    return b;
  }

  private requireBucket(name: string): BucketState {
    const b = this.buckets.get(name);
    if (!b) {
      const err = new Error(`NoSuchBucket: ${name}`);
      err.name = 'NoSuchBucket';
      throw err;
    }
    return b;
  }

  async send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof GetBucketLocationCommand) {
      this.requireBucket(cmd.input.Bucket as string);
      return { LocationConstraint: undefined };
    }
    if (cmd instanceof CreateBucketCommand) {
      const name = cmd.input.Bucket as string;
      if (this.buckets.has(name)) {
        const err = new Error(`BucketAlreadyExists: ${name}`);
        err.name = 'BucketAlreadyExists';
        throw err;
      }
      this.buckets.set(name, { objects: new Map(), tags: null });
      return {};
    }
    if (cmd instanceof DeleteBucketCommand) {
      const name = cmd.input.Bucket as string;
      const b = this.requireBucket(name);
      if (b.objects.size > 0) {
        const err = new Error(`BucketNotEmpty: ${name}`);
        err.name = 'BucketNotEmpty';
        throw err;
      }
      this.buckets.delete(name);
      return {};
    }
    if (cmd instanceof GetBucketTaggingCommand) {
      const b = this.requireBucket(cmd.input.Bucket as string);
      if (b.tags === null) {
        const err = new Error('The TagSet does not exist');
        err.name = 'NoSuchTagSet';
        throw err;
      }
      return { TagSet: b.tags.map((t) => ({ ...t })) };
    }
    if (cmd instanceof PutBucketTaggingCommand) {
      this.putTaggingCalls++;
      const bucketName = cmd.input.Bucket as string;
      if (this.failNextPutTaggingOnBucket === bucketName) {
        this.failNextPutTaggingOnBucket = null;
        const err = new Error('Simulated PutBucketTagging failure');
        err.name = 'InternalError';
        throw err;
      }
      const b = this.requireBucket(bucketName);
      const tagSet = cmd.input.Tagging?.TagSet ?? [];
      if (tagSet.length > 50) {
        const err = new Error(`InvalidTag: >50 tags (${tagSet.length})`);
        err.name = 'InvalidTag';
        throw err;
      }
      for (const t of tagSet) {
        if ((t.Value ?? '').length > 256) {
          const err = new Error('InvalidTag: value > 256 chars');
          err.name = 'InvalidTag';
          throw err;
        }
      }
      b.tags = tagSet.map((t) => ({ ...t }));
      if (this.timeoutAfterCommitPutTaggingOnBucket === bucketName) {
        this.timeoutAfterCommitPutTaggingOnBucket = null;
        const err = new Error(
          'Simulated timeout after PutBucketTagging commit'
        );
        err.name = 'TimeoutError';
        throw err;
      }
      return {};
    }
    if (cmd instanceof PutObjectCommand) {
      if (this.failNextPutObject) {
        this.failNextPutObject = false;
        const err = new Error('Simulated PutObject failure');
        err.name = 'InternalError';
        throw err;
      }
      const b = this.requireBucket(cmd.input.Bucket as string);
      const body =
        typeof cmd.input.Body === 'string'
          ? cmd.input.Body
          : Buffer.from(cmd.input.Body as Uint8Array).toString('utf-8');
      b.objects.set(cmd.input.Key as string, body);
      return { ETag: '"etag"' };
    }
    if (cmd instanceof GetObjectCommand) {
      if (this.denyGetObject) {
        const err = Object.assign(new Error('AccessDenied'), {
          name: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        });
        throw err;
      }
      const b = this.requireBucket(cmd.input.Bucket as string);
      const val = b.objects.get(cmd.input.Key as string);
      if (val === undefined) {
        const err = new Error(`NoSuchKey: ${cmd.input.Key}`);
        err.name = 'NoSuchKey';
        throw err;
      }
      return {
        Body: {
          transformToString: async () => val,
          transformToByteArray: async () => Buffer.from(val, 'utf-8'),
        },
        ContentLength: Buffer.byteLength(val),
        ContentType: 'application/json',
        ETag: '"etag"',
        LastModified: new Date(),
      };
    }
    if (cmd instanceof DeleteObjectCommand) {
      const b = this.requireBucket(cmd.input.Bucket as string);
      b.objects.delete(cmd.input.Key as string);
      return {};
    }
    if (cmd instanceof DeleteObjectsCommand) {
      const b = this.requireBucket(cmd.input.Bucket as string);
      for (const obj of cmd.input.Delete?.Objects ?? []) {
        if (obj.Key) b.objects.delete(obj.Key);
      }
      return { Errors: [] };
    }
    if (cmd instanceof ListObjectsV2Command) {
      const b = this.requireBucket(cmd.input.Bucket as string);
      const keys = [...b.objects.keys()].sort();
      return {
        Contents: keys.map((k) => ({
          Key: k,
          Size: Buffer.byteLength(b.objects.get(k) ?? ''),
          ETag: '"etag"',
          LastModified: new Date(),
        })),
        IsTruncated: false,
      };
    }
    if (cmd instanceof ListObjectVersionsCommand) {
      const b = this.requireBucket(cmd.input.Bucket as string);
      const keys = [...b.objects.keys()].sort();
      return {
        Versions: keys.map((k) => ({ Key: k, VersionId: 'null' })),
        DeleteMarkers: [],
        IsTruncated: false,
      };
    }
    if (cmd instanceof CopyObjectCommand) {
      const dst = this.requireBucket(cmd.input.Bucket as string);
      const [srcBucket, ...rest] = (cmd.input.CopySource as string).split('/');
      const srcKey = rest.map(decodeURIComponent).join('/');
      const src = this.requireBucket(srcBucket as string);
      const val = src.objects.get(srcKey);
      if (val === undefined) {
        const err = new Error(`NoSuchKey: ${srcKey}`);
        err.name = 'NoSuchKey';
        throw err;
      }
      dst.objects.set(cmd.input.Key as string, val);
      return {};
    }
    throw new Error(
      `Unhandled S3 command: ${(cmd as object).constructor.name}`
    );
  }
}

function encodeInlineManifestTags(m: Manifest): Tag[] {
  const b64 = Buffer.from(serializeManifest(m), 'utf-8').toString('base64');
  const tags: Tag[] = [];
  for (let i = 0; i < b64.length; i += 256) {
    tags.push({
      Key: `storagesdk-manifest-${tags.length.toString().padStart(2, '0')}`,
      Value: b64.slice(i, i + 256),
    });
  }
  return tags;
}

function buildManifestAtChunkCount(targetChunks: number): Manifest {
  const m = emptyManifest();
  let i = 0;
  // Add entries until the next entry would overflow past targetChunks.
  while (true) {
    const next = {
      id: `root-snapshot-1700000000000${String(i).padStart(12, '0')}`,
      name: `snap-${String(i).padStart(4, '0')}`,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    m.snapshots.push(next);
    if (encodeInlineManifestTags(m).length > targetChunks) {
      m.snapshots.pop();
      break;
    }
    i++;
  }
  return m;
}

describe('s3 manifest storage overflow', () => {
  let fake: FakeS3;
  let sendSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fake = new FakeS3(['root']);
    sendSpy = vi
      .spyOn(S3Client.prototype, 'send')
      .mockImplementation((cmd: unknown) => fake.send(cmd) as never);
  });

  afterEach(() => {
    sendSpy.mockRestore();
  });

  const makeStorage = () =>
    new Storage({
      adapter: s3({
        bucket: 'root',
        region: 'us-east-1',
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      }),
    });

  it('keeps small manifests inline in bucket tags without creating a manifest object', async () => {
    const storage = makeStorage();
    await storage.upload('hello.txt', 'world');
    const snap = await storage.snapshots.create({ name: 'small' });

    const root = fake.bucket('root');
    expect(root.objects.has(MANIFEST_PATH)).toBe(false);
    expect(root.tags?.some((t) => t.Key === 'storagesdk-manifest-00')).toBe(
      true
    );
    expect(root.tags?.some((t) => t.Key === 'storagesdk-manifest-ref')).toBe(
      false
    );

    const listed = await storage.snapshots.list();
    expect(listed.map((s) => s.id)).toEqual([snap.id]);
  });

  it('spills an existing 50-tag inline manifest to an object referenced by a single tag', async () => {
    const preExisting = buildManifestAtChunkCount(50);
    const preTags = encodeInlineManifestTags(preExisting);
    expect(preTags).toHaveLength(50);

    const root = fake.bucket('root');
    root.tags = preTags;
    root.objects.set('data.txt', 'payload');

    const storage = makeStorage();
    const created = await storage.snapshots.create({ name: 'overflow-1' });

    expect(root.objects.has(MANIFEST_PATH)).toBe(true);
    expect(root.tags).toEqual([
      { Key: 'storagesdk-manifest-ref', Value: MANIFEST_PATH },
    ]);

    // Existing snapshots + new snapshot are all readable back.
    const listed = await storage.snapshots.list();
    expect(listed).toHaveLength(preExisting.snapshots.length + 1);
    expect(listed.at(-1)?.id).toBe(created.id);

    // list() hides the internal manifest object, and the snapshot bucket did not copy it.
    const keys = (await storage.list()).items.map((i) => i.path);
    expect(keys).toEqual(['data.txt']);
    expect(fake.buckets.get(created.id)?.objects.has(MANIFEST_PATH)).toBe(
      false
    );

    // Subsequent writes while already overflowed skip redundant PutBucketTagging on parent.
    fake.putTaggingCalls = 0;
    const second = await storage.snapshots.create({ name: 'overflow-2' });
    // Only the new child snapshot bucket should receive a PutBucketTagging call.
    expect(fake.putTaggingCalls).toBe(1);
    const afterSecond = await storage.snapshots.list();
    expect(afterSecond).toHaveLength(preExisting.snapshots.length + 2);
    expect(afterSecond.at(-1)?.id).toBe(second.id);
  });

  it('preserves user tags when spilling and stays object-backed after deletions', async () => {
    const userTags: Tag[] = Array.from({ length: 48 }, (_, i) => ({
      Key: `user-tag-${i}`,
      Value: `v${i}`,
    }));
    // With 48 user tags, only 2 manifest tag slots remain; 3 chunks forces overflow.
    const preExisting = buildManifestAtChunkCount(2);
    const root = fake.bucket('root');
    root.tags = [...userTags, ...encodeInlineManifestTags(preExisting)];

    const storage = makeStorage();
    // Create snapshots until the manifest exceeds 2 inline chunks.
    const createdIds: string[] = [];
    while (!root.objects.has(MANIFEST_PATH)) {
      const s = await storage.snapshots.create({
        name: `snap-extra-${createdIds.length}`,
      });
      createdIds.push(s.id);
    }

    expect(root.tags).toHaveLength(49);
    expect(
      root.tags?.filter((t) => t.Key?.startsWith('user-tag-'))
    ).toHaveLength(48);
    expect(root.tags).toContainEqual({
      Key: 'storagesdk-manifest-ref',
      Value: MANIFEST_PATH,
    });

    // Delete all snapshots; bucket stays object-backed (no DeleteObject race)
    // and keeps user tags + ref tag intact.
    for (const id of createdIds) {
      await storage.snapshots.delete(id);
    }
    for (const s of preExisting.snapshots) {
      await storage.snapshots.delete(s.id);
    }

    expect(root.objects.has(MANIFEST_PATH)).toBe(true);
    expect(root.tags).toContainEqual({
      Key: 'storagesdk-manifest-ref',
      Value: MANIFEST_PATH,
    });
    expect(
      root.tags?.filter((t) => t.Key?.startsWith('user-tag-'))
    ).toHaveLength(48);
    expect(await storage.snapshots.list()).toEqual([]);
  });

  it('recovers an unreferenced manifest object after user tags are removed or cleared', async () => {
    const userTags: Tag[] = Array.from({ length: 50 }, (_, i) => ({
      Key: `user-tag-${i}`,
      Value: `v${i}`,
    }));
    const root = fake.bucket('root');
    root.tags = userTags;

    const storage = makeStorage();
    const snap1 = await storage.snapshots.create({ name: 'full-user-tags' });

    expect(root.tags).toHaveLength(50);
    expect(root.tags?.every((t) => t.Key?.startsWith('user-tag-'))).toBe(true);
    expect(root.objects.has(MANIFEST_PATH)).toBe(true);
    expect((await storage.snapshots.list()).map((s) => s.id)).toEqual([
      snap1.id,
    ]);

    // Removing some user tags (using a fresh Storage instance) still finds MANIFEST_PATH.
    root.tags = userTags.slice(0, 10);
    const freshAfterTrim = makeStorage();
    expect((await freshAfterTrim.snapshots.list()).map((s) => s.id)).toEqual([
      snap1.id,
    ]);

    // Clearing all tags (NoSuchTagSet) still finds MANIFEST_PATH.
    root.tags = null;
    const freshAfterClear = makeStorage();
    expect((await freshAfterClear.snapshots.list()).map((s) => s.id)).toEqual([
      snap1.id,
    ]);

    // Next write stays object-backed and attaches storagesdk-manifest-ref now that a slot is free.
    const snap2 = await freshAfterClear.snapshots.create({
      name: 'after-clear',
    });
    expect(root.tags).toEqual([
      { Key: 'storagesdk-manifest-ref', Value: MANIFEST_PATH },
    ]);
    expect((await freshAfterClear.snapshots.list()).map((s) => s.id)).toEqual([
      snap1.id,
      snap2.id,
    ]);
  });

  it('leaves existing tags intact if writing the overflow manifest object fails', async () => {
    const preExisting = buildManifestAtChunkCount(50);
    const preTags = encodeInlineManifestTags(preExisting);
    const root = fake.bucket('root');
    root.tags = preTags;

    const storage = makeStorage();
    fake.failNextPutObject = true;

    await expect(
      storage.snapshots.create({ name: 'should-fail' })
    ).rejects.toThrow();

    expect(root.tags).toEqual(preTags);
    expect(root.objects.has(MANIFEST_PATH)).toBe(false);
    const listed = await storage.snapshots.list();
    expect(listed).toHaveLength(preExisting.snapshots.length);
  });

  it('cleans up the newly written manifest object if tagging fails on first spill', async () => {
    const preExisting = buildManifestAtChunkCount(50);
    const preTags = encodeInlineManifestTags(preExisting);
    const root = fake.bucket('root');
    root.tags = preTags;

    const storage = makeStorage();
    fake.failNextPutTaggingOnBucket = 'root';

    await expect(
      storage.snapshots.create({ name: 'tag-write-fails' })
    ).rejects.toThrow();

    expect(root.tags).toEqual(preTags);
    expect(root.objects.has(MANIFEST_PATH)).toBe(false);
  });

  it('treats spill as committed and keeps the sibling if PutBucketTagging times out after applying the ref tag', async () => {
    const preExisting = buildManifestAtChunkCount(50);
    const root = fake.bucket('root');
    root.tags = encodeInlineManifestTags(preExisting);

    const storage = makeStorage();
    fake.timeoutAfterCommitPutTaggingOnBucket = 'root';

    const created = await storage.snapshots.create({
      name: 'tag-timeout-after-commit',
    });

    expect(fake.buckets.has(created.id)).toBe(true);
    expect(root.tags).toEqual([
      { Key: 'storagesdk-manifest-ref', Value: MANIFEST_PATH },
    ]);
    expect(root.objects.has(MANIFEST_PATH)).toBe(true);
    const listed = await storage.snapshots.list();
    expect(listed).toHaveLength(preExisting.snapshots.length + 1);
    expect(listed.at(-1)?.id).toBe(created.id);
  });

  it('ignores 403 from GetObject when probing for an unreferenced manifest on tag-only buckets', async () => {
    fake.denyGetObject = true;
    const storage = makeStorage();

    expect(await storage.snapshots.list()).toEqual([]);
    expect(await storage.forks.list()).toEqual([]);
  });

  it('forgets spill state when a fork bucket is deleted and recreated with the same name', async () => {
    const storage = makeStorage();
    await storage.forks.create({ name: 'reuse-fork' });

    // Force the fork bucket to spill to MANIFEST_PATH.
    const forkBucket = fake.bucket('reuse-fork');
    const preExisting = buildManifestAtChunkCount(50);
    forkBucket.tags = encodeInlineManifestTags(preExisting);
    const fork = storage.forks.get('reuse-fork');
    await fork.snapshots.create({ name: 'spill-fork' });
    expect(forkBucket.objects.has(MANIFEST_PATH)).toBe(true);

    // Delete and recreate the fork with the same name: new bucket should use inline tags.
    await storage.forks.delete('reuse-fork');
    await storage.forks.create({ name: 'reuse-fork' });

    const recreated = fake.bucket('reuse-fork');
    expect(recreated.objects.has(MANIFEST_PATH)).toBe(false);
    expect(
      recreated.tags?.some((t) => t.Key === 'storagesdk-manifest-00')
    ).toBe(true);
  });
});
