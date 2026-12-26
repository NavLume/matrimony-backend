import { test } from 'node:test';
import { settingsFor, type Visibility } from '../src/bo/visibility.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import sharp from 'sharp';
import type { WorkflowEvent } from '../src/bo/event.js';
import { MAX_PHOTOS, variantKey, type PhotoFile, type PhotoRecord } from '../src/bo/photo.js';
import type { PhotoUnit } from '../src/db/service/photo-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { PhotoProcess } from '../src/process/photo-process.js';
import { processImage } from '../src/security/image-processor.js';
import { PhotoService } from '../src/service/photo-service.js';
import type { ProfileActor } from '../src/service/profile-service.js';
import type { FileStorage } from '../src/storage/service/file-storage.js';
import { agency, otherAgency } from './fixtures.js';

interface Stored extends PhotoFile {
  agencyId: string;
  profileId: string;
  reviewState: 'pending' | 'rejected' | null;
  notes: string | null;
  removed: boolean;
  createdAt: string;
  contentHash?: string | null;
}

/** An in-memory stand-in for one transaction's worth of photo storage. */
class FakeStore {
  profiles = new Map<string, { id: string; status: string }>(); // `${agency}/${owner}`
  assigned = new Map<string, string | null>(); // profile id -> assigned agent
  visibility = new Map<string, Visibility>(); // profile id -> the visibility answer and its two settings
  shownOnWebsite = new Set<string>(); // profile ids in the agency's showcase
  photos: Stored[] = [];
  events: WorkflowEvent[] = [];
  failOnInsert = false;

  db = {
    inTransaction: <T>(_agencyId: string, work: (unit: PhotoUnit) => Promise<T>) =>
      work(this.unit()),
  };

  addProfile(agencyId: string, ownerId: string, status = 'active') {
    const profile = { id: randomUUID(), status };
    this.profiles.set(`${agencyId}/${ownerId}`, profile);
    return profile;
  }

  private visible(agencyId: string, profileId: string) {
    return this.photos.filter(
      (p) => p.agencyId === agencyId && p.profileId === profileId && !p.removed,
    );
  }

  private record(p: Stored): PhotoRecord {
    return {
      id: p.id,
      state:
        p.status === 'published'
          ? 'approved'
          : p.reviewState === 'rejected'
            ? 'rejected'
            : 'waiting',
      isPrimary: p.isPrimary,
      createdAt: p.createdAt,
      reviewerNotes: p.reviewState === 'rejected' ? p.notes : null,
    };
  }

  unit(): PhotoUnit {
    return {
      profileOf: async (agencyId, ownerId) => this.profiles.get(`${agencyId}/${ownerId}`) ?? null,
      clientProfile: async (agencyId, profileId) => {
        for (const [key, p] of this.profiles)
          if (key.startsWith(`${agencyId}/`) && p.id === profileId)
            return { ...p, assignedAgentId: this.assigned.get(p.id) ?? null };
        return null;
      },
      personPhotoKey: async (agencyId, profileId, photoId) => {
        const shown = this.visible(agencyId, profileId).filter(
          (p) => p.status === 'published' && (photoId === null || p.id === photoId),
        );
        return (shown.find((p) => p.isPrimary) ?? shown[0])?.storageKey ?? null;
      },
      list: async (agencyId, profileId) =>
        this.visible(agencyId, profileId).map((p) => this.record(p)),
      find: async (agencyId, profileId, photoId) => {
        const found = this.visible(agencyId, profileId).find((p) => p.id === photoId);
        return found
          ? {
              id: found.id,
              storageKey: found.storageKey,
              status: found.status,
              isPrimary: found.isPrimary,
            }
          : null;
      },
      visibility: async (_a, profileId) =>
        this.visibility.get(profileId) ?? {
          choice: null,
          websiteHidden: false,
          photoPrivacy: 'clear',
        },
      applyVisibility: async (_a, profileId, value) => {
        this.visibility.set(profileId, value);
        if (value.websiteHidden) this.shownOnWebsite.delete(profileId);
      },
      count: async (agencyId, profileId) => this.visible(agencyId, profileId).length,
      hasSameFile: async (agencyId, profileId, contentHash) =>
        this.visible(agencyId, profileId).some((p) => p.contentHash === contentHash),
      insert: async (agencyId, profileId, photoId, storageKey, _size, _by, contentHash) => {
        if (this.failOnInsert) throw new Error('database down');
        this.photos.push({
          agencyId,
          profileId,
          id: photoId,
          storageKey,
          contentHash: contentHash ?? null,
          status: 'staged',
          isPrimary: false,
          reviewState: 'pending',
          notes: null,
          removed: false,
          createdAt: new Date().toISOString(),
        });
      },
      remove: async (agencyId, photoId) => {
        const photo = this.photos.find((p) => p.agencyId === agencyId && p.id === photoId)!;
        photo.removed = true;
        photo.isPrimary = false;
      },
      makePrimary: async (agencyId, profileId, photoId) => {
        for (const p of this.visible(agencyId, profileId)) p.isPrimary = p.id === photoId;
      },
      promoteNext: async (agencyId, profileId) => {
        const next = this.visible(agencyId, profileId).find((p) => p.status === 'published');
        if (next) next.isPrimary = true;
      },
      appendEvent: async (event) => {
        this.events.push(event);
      },
    };
  }

  /** Play the reviewer, who is not built yet. */
  approve(photoId: string) {
    const photo = this.photos.find((p) => p.id === photoId)!;
    photo.status = 'published';
    photo.reviewState = null;
    if (!this.visible(photo.agencyId, photo.profileId).some((p) => p.isPrimary))
      photo.isPrimary = true;
  }

  reject(photoId: string, notes: string) {
    const photo = this.photos.find((p) => p.id === photoId)!;
    photo.reviewState = 'rejected';
    photo.notes = notes;
  }
}

class MemoryStorage implements FileStorage {
  files = new Map<string, Buffer>();
  failPutAt: number | null = null;
  failDelete = false;
  puts = 0;
  async put(key: string, data: Buffer) {
    this.puts += 1;
    if (this.failPutAt === this.puts) throw new Error('disk full');
    this.files.set(key, data);
  }
  async get(key: string) {
    return this.files.get(key) ?? null;
  }
  async delete(key: string) {
    if (this.failDelete) throw new Error('bucket unreachable');
    this.files.delete(key);
  }
}

// Each call is a pixel wider, so every upload is a different picture (the same picture twice is refused). A given
// colour draws one fixed picture, for the tests that send the same one twice.
let wider = 0;
const picture = (colour?: string) => {
  wider += 1;
  const width = colour ? 800 : 800 + wider;
  return sharp({ create: { width, height: 600, channels: 3, background: colour ?? '#996633' } })
    .jpeg()
    .toBuffer();
};

function setup() {
  const store = new FakeStore();
  const storage = new MemoryStorage();
  const service = new PhotoService(store.db, () => new Date('2026-10-06T10:00:00Z'));
  const photos = new PhotoProcess(service, storage, processImage, pino({ level: 'silent' }));
  const member: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'member' };
  const profile = store.addProfile(agency, member.accountId);
  return { store, storage, service, photos, member, profile };
}

const rejects = (promise: Promise<unknown>, status: number, code: string) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AppError, `an AppError, got ${String(error)}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });

await test('a member with no photos sees an empty list and the limit', async () => {
  const { photos, member } = setup();
  assert.deepEqual(await photos.list(member), {
    photos: [],
    limit: MAX_PHOTOS,
    privacy: 'clear',
    visibility: null,
  });
});

await test('agents and admins have no photos of their own and are refused everywhere', async () => {
  const { service, member } = setup();
  const id = randomUUID();
  for (const role of ['agent', 'admin'] as const) {
    const actor = { ...member, role };
    await rejects(service.list(actor), 403, 'ROLE_FORBIDDEN');
    await rejects(service.reserve(actor), 403, 'ROLE_FORBIDDEN');
    await rejects(service.remove(actor, id, 'c'), 403, 'ROLE_FORBIDDEN');
    await rejects(service.makePrimary(actor, id), 403, 'ROLE_FORBIDDEN');
    await rejects(service.locate(actor, id), 403, 'ROLE_FORBIDDEN');
  }
});

await test('staff manage the photos of the clients they look after, and no others', async () => {
  const { service, photos, store, member, profile } = setup();
  const agent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  const other: ProfileActor = { ...agent, accountId: randomUUID() };
  const admin: ProfileActor = { ...agent, accountId: randomUUID(), role: 'admin' };
  store.assigned.set(profile.id, agent.accountId);
  const target = { kind: 'client' as const, profileId: profile.id };

  const list = await photos.upload(agent, await picture(), 'c', target);
  assert.equal(list.photos.length, 1);
  assert.equal(list.photos[0]!.state, 'waiting');
  // the client sees the photo the agent added
  assert.equal((await photos.list(member)).photos.length, 1);
  assert.equal((await photos.list(admin, target)).photos.length, 1);

  await rejects(photos.list(other, target), 404, 'PROFILE_NOT_FOUND');
  await rejects(service.reserve(other, target), 404, 'PROFILE_NOT_FOUND');
  // a member cannot use the staff way, and staff cannot use the member way
  await rejects(service.list(member, target), 403, 'ROLE_FORBIDDEN');
  await rejects(service.list(agent), 403, 'ROLE_FORBIDDEN');

  const removed = await photos.remove(agent, list.photos[0]!.id, 'c', target);
  assert.equal(removed.photos.length, 0);
});

await test('photos need a saved profile first', async () => {
  const store = new FakeStore();
  const service = new PhotoService(store.db);
  const member: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'member' };
  await rejects(service.reserve(member), 404, 'PROFILE_NOT_FOUND');
  assert.deepEqual(await service.list(member), {
    photos: [],
    limit: MAX_PHOTOS,
    privacy: 'clear',
    visibility: null,
  });
});

await test('an uploaded photo is stored in both sizes and waits for review', async () => {
  const { photos, storage, store, member, profile } = setup();
  const list = await photos.upload(member, await picture(), 'req-1');

  assert.equal(list.photos.length, 1);
  assert.equal(list.photos[0]?.state, 'waiting');
  assert.equal(list.photos[0]?.isPrimary, false);

  const key = store.photos[0]!.storageKey;
  assert.ok(key.startsWith(`${agency}/${profile.id}/`), 'under the agency and the profile');
  assert.ok(storage.files.has(variantKey(key, 'full')));
  assert.ok(storage.files.has(variantKey(key, 'thumb')));
  assert.equal(store.events[0]?.type, 'photo.uploaded');
  assert.equal(store.events[0]?.subjectId, list.photos[0]?.id);
  assert.equal(store.events[0]?.correlationId, 'req-1');
});

await test('a picture that is refused stores nothing and records nothing', async () => {
  const { photos, storage, store, member } = setup();
  await rejects(photos.upload(member, Buffer.from('not a picture'), 'c'), 422, 'PHOTO_INVALID');
  assert.equal(storage.files.size, 0);
  assert.equal(store.photos.length, 0);
  assert.equal(store.events.length, 0);
});

await test('a member who is over the limit is told before any picture is processed', async () => {
  const { photos, storage, member } = setup();
  for (let i = 0; i < MAX_PHOTOS; i += 1) await photos.upload(member, await picture(), 'c');
  const before = storage.puts;
  // Not even a picture: the limit is checked first, so this never reaches the image check.
  await rejects(photos.upload(member, Buffer.from('x'), 'c'), 409, 'PHOTO_LIMIT_REACHED');
  assert.equal(storage.puts, before);
  assert.equal((await photos.list(member)).photos.length, MAX_PHOTOS);
});

await test('the same picture twice on one profile is refused and leaves no files behind', async () => {
  const { photos, storage, store, member } = setup();
  const same = await picture('#336699');
  await photos.upload(member, same, 'c');
  const files = storage.files.size;
  // A second tap while a slow upload was still going sends the same picture again.
  await rejects(photos.upload(member, same, 'c'), 409, 'PHOTO_DUPLICATE');
  assert.equal(store.photos.length, 1, 'one photo, so one review');
  assert.equal(storage.files.size, files, 'the files of the refused copy are deleted again');
  assert.equal(store.events.filter((e) => e.type === 'photo.uploaded').length, 1);
});

await test('the same picture may be added again once the first was removed', async () => {
  const { photos, member } = setup();
  const same = await picture('#663399');
  const list = await photos.upload(member, same, 'c');
  await photos.remove(member, list.photos[0]!.id, 'c');
  const again = await photos.upload(member, same, 'c');
  assert.equal(again.photos.length, 1);
});

await test('a removed photo makes room for another', async () => {
  const { photos, member } = setup();
  let list = await photos.upload(member, await picture(), 'c');
  for (let i = 1; i < MAX_PHOTOS; i += 1) list = await photos.upload(member, await picture(), 'c');
  list = await photos.remove(member, list.photos[0]!.id, 'c');
  assert.equal(list.photos.length, MAX_PHOTOS - 1);
  list = await photos.upload(member, await picture(), 'c');
  assert.equal(list.photos.length, MAX_PHOTOS);
});

await test('if the record cannot be saved, the files just stored are deleted again', async () => {
  const { photos, storage, store, member } = setup();
  store.failOnInsert = true;
  await assert.rejects(photos.upload(member, await picture(), 'c'), /database down/);
  assert.equal(storage.files.size, 0, 'no orphan files');
  assert.equal(store.photos.length, 0);
});

await test('if the second file cannot be stored, the first is deleted and nothing is recorded', async () => {
  const { photos, storage, store, member } = setup();
  storage.failPutAt = 2;
  await assert.rejects(photos.upload(member, await picture(), 'c'), /disk full/);
  assert.equal(storage.files.size, 0);
  assert.equal(store.photos.length, 0);
});

await test('removing a photo deletes its record first and then its files, in both sizes', async () => {
  const { photos, storage, store, member } = setup();
  const list = await photos.upload(member, await picture(), 'c');
  const key = store.photos[0]!.storageKey;

  const after = await photos.remove(member, list.photos[0]!.id, 'req-2');
  assert.deepEqual(after.photos, []);
  assert.equal(storage.files.size, 0);
  assert.equal(store.events.at(-1)?.type, 'photo.removed');
  assert.equal(await storage.get(variantKey(key, 'full')), null);
});

await test('a file that cannot be deleted does not undo the removal', async () => {
  const { photos, storage, member } = setup();
  const list = await photos.upload(member, await picture(), 'c');
  storage.failDelete = true;
  const after = await photos.remove(member, list.photos[0]!.id, 'c');
  assert.deepEqual(after.photos, [], 'the member no longer sees it');
});

await test('removing something that is not yours or does not exist is a not-found', async () => {
  const { photos, store, member } = setup();
  await rejects(photos.remove(member, randomUUID(), 'c'), 404, 'PHOTO_NOT_FOUND');

  const other: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'member' };
  store.addProfile(agency, other.accountId);
  const theirs = await photos.upload(other, await picture(), 'c');
  await rejects(photos.remove(member, theirs.photos[0]!.id, 'c'), 404, 'PHOTO_NOT_FOUND');
  await rejects(photos.image(member, theirs.photos[0]!.id, 'full'), 404, 'PHOTO_NOT_FOUND');
  assert.equal((await photos.list(other)).photos.length, 1, 'their photo is untouched');
});

await test('only an approved photo can be the main photo', async () => {
  const { photos, store, member } = setup();
  const list = await photos.upload(member, await picture(), 'c');
  const id = list.photos[0]!.id;
  await rejects(photos.makePrimary(member, id), 409, 'PHOTO_NOT_APPROVED');

  store.approve(id);
  const after = await photos.makePrimary(member, id);
  assert.equal(after.photos[0]?.state, 'approved');
  assert.equal(after.photos[0]?.isPrimary, true);
});

await test('choosing a main photo moves the badge, it never leaves two', async () => {
  const { photos, store, member } = setup();
  await photos.upload(member, await picture(), 'c');
  const list = await photos.upload(member, await picture(), 'c');
  const [a, b] = list.photos.map((p) => p.id) as [string, string];
  store.approve(a);
  store.approve(b);

  const after = await photos.makePrimary(member, b);
  assert.deepEqual(
    after.photos.map((p) => [p.id === a ? 'a' : 'b', p.isPrimary]),
    [
      ['a', false],
      ['b', true],
    ],
  );
});

await test('removing the main photo hands the badge to the next approved one', async () => {
  const { photos, store, member } = setup();
  await photos.upload(member, await picture(), 'c');
  const list = await photos.upload(member, await picture(), 'c');
  const [a, b] = list.photos.map((p) => p.id) as [string, string];
  store.approve(a);
  store.approve(b);
  await photos.makePrimary(member, a);

  const after = await photos.remove(member, a, 'c');
  assert.equal(after.photos.length, 1);
  assert.equal(after.photos[0]?.id, b);
  assert.equal(after.photos[0]?.isPrimary, true);
});

await test('a rejected photo shows the reviewer note and can be removed', async () => {
  const { photos, store, member } = setup();
  const list = await photos.upload(member, await picture(), 'c');
  store.reject(list.photos[0]!.id, 'Your face is not visible.');

  const after = await photos.list(member);
  assert.equal(after.photos[0]?.state, 'rejected');
  assert.equal(after.photos[0]?.reviewerNotes, 'Your face is not visible.');
  assert.deepEqual((await photos.remove(member, list.photos[0]!.id, 'c')).photos, []);
});

await test('the owner can see their own waiting photo, in either size', async () => {
  const { photos, member } = setup();
  // A fixed picture (800 px wide), so the sizes can be checked.
  const list = await photos.upload(member, await picture('#996633'), 'c');
  const full = await photos.image(member, list.photos[0]!.id, 'full');
  const thumb = await photos.image(member, list.photos[0]!.id, 'thumb');
  assert.equal((await sharp(full).metadata()).width, 800);
  assert.equal((await sharp(thumb).metadata()).width, 400);
});

await test('a photo whose file has gone missing is a not-found, not a crash', async () => {
  const { photos, storage, member } = setup();
  const list = await photos.upload(member, await picture(), 'c');
  storage.files.clear();
  await rejects(photos.image(member, list.photos[0]!.id, 'full'), 404, 'PHOTO_NOT_FOUND');
});

await test('a closed profile can no longer have its photos changed', async () => {
  const { photos, store, member } = setup();
  const list = await photos.upload(member, await picture(), 'c');
  store.profiles.get(`${agency}/${member.accountId}`)!.status = 'closed';
  await rejects(photos.upload(member, await picture(), 'c'), 409, 'PROFILE_STATE_INVALID');
  await rejects(photos.remove(member, list.photos[0]!.id, 'c'), 409, 'PROFILE_STATE_INVALID');
});

await test('two uploads that reserve the last place cannot both be recorded', async () => {
  const { photos, service, store, member } = setup();
  for (let i = 0; i < MAX_PHOTOS - 1; i += 1) await photos.upload(member, await picture(), 'c');
  // Both pass the early check, then race for the last place.
  const first = await service.reserve(member);
  const second = await service.reserve(member);
  await service.attach(member, first, 100, 'c');
  await rejects(service.attach(member, second, 100, 'c'), 409, 'PHOTO_LIMIT_REACHED');
  assert.equal(store.photos.filter((p) => !p.removed).length, MAX_PHOTOS);
});

await test('agencies are kept apart', async () => {
  const { photos, store, member } = setup();
  await photos.upload(member, await picture(), 'c');
  const elsewhere: ProfileActor = {
    agencyId: otherAgency,
    accountId: member.accountId,
    role: 'member',
  };
  assert.deepEqual((await photos.list(elsewhere)).photos, []);
  await rejects(photos.upload(elsewhere, await picture(), 'c'), 404, 'PROFILE_NOT_FOUND');
  assert.equal(store.photos.length, 1);
});

await test('staff choose who sees the photos clearly, the member is refused, and the list says what was chosen', async () => {
  const { service, store, member, profile } = setup();
  const agent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  store.assigned.set(profile.id, agent.accountId);
  const client = { kind: 'client' as const, profileId: profile.id };
  await rejects(service.setPrivacy(member, 'blurred', 'c'), 403, 'VISIBILITY_STAFF_ONLY');
  await rejects(service.setVisibility(member, 1, 'c'), 403, 'VISIBILITY_STAFF_ONLY');
  assert.equal((await service.list(member)).privacy, 'clear');
  const changed = await service.setPrivacy(agent, 'blurred', 'c', client);
  assert.equal(changed.privacy, 'blurred');
  assert.equal(store.visibility.get(profile.id)?.photoPrivacy, 'blurred');
  assert.equal(store.events.at(-1)?.type, 'photo.privacy_changed');
  // Blurring is the most private answer, so the card leaves the website too.
  assert.deepEqual(store.visibility.get(profile.id), settingsFor(4));
  assert.equal(changed.visibility, 4);
});

await test('one visibility answer sets the website card and the photo privacy together', async () => {
  const { service, store, member, profile } = setup();
  const agent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  store.assigned.set(profile.id, agent.accountId);
  const client = { kind: 'client' as const, profileId: profile.id };
  assert.equal((await service.list(member)).visibility, null, 'not asked yet');
  store.shownOnWebsite.add(profile.id);
  for (const choice of [1, 2] as const) {
    const list = await service.setVisibility(agent, choice, 'c', client);
    assert.deepEqual([list.visibility, list.privacy], [choice, 'clear']);
    assert.equal(store.visibility.get(profile.id)?.websiteHidden, false);
    assert.ok(store.shownOnWebsite.has(profile.id), 'a shown card stays in the showcase');
  }
  const three = await service.setVisibility(agent, 3, 'c', client);
  assert.deepEqual([three.visibility, three.privacy], [3, 'clear']);
  assert.equal(store.visibility.get(profile.id)?.websiteHidden, true);
  assert.ok(!store.shownOnWebsite.has(profile.id), 'a hidden card leaves the showcase');
  const four = await service.setVisibility(agent, 4, 'c', client);
  assert.deepEqual([four.visibility, four.privacy], [4, 'blurred']);
  assert.equal(store.events.at(-1)?.type, 'photo.privacy_changed');
});

await test('the older photo setting keeps the answer consistent and never drops the trial consent by accident', async () => {
  const { service, store, profile } = setup();
  const agent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  store.assigned.set(profile.id, agent.accountId);
  const client = { kind: 'client' as const, profileId: profile.id };
  await service.setVisibility(agent, 1, 'c', client);
  assert.equal((await service.setPrivacy(agent, 'clear', 'c', client)).visibility, 1);
  assert.equal((await service.setPrivacy(agent, 'blurred', 'c', client)).visibility, 4);
  // Clearing the photo again keeps the card off the website: the member hid it by blurring.
  assert.equal((await service.setPrivacy(agent, 'clear', 'c', client)).visibility, 3);
  assert.equal(store.visibility.get(profile.id)?.websiteHidden, true);
});

await test('staff set it for the clients they look after, and nobody else’s', async () => {
  const { service, store, member, profile } = setup();
  const agent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  const other: ProfileActor = { ...agent, accountId: randomUUID() };
  store.assigned.set(profile.id, agent.accountId);
  const target = { kind: 'client' as const, profileId: profile.id };
  assert.equal((await service.setPrivacy(agent, 'blurred', 'c', target)).privacy, 'blurred');
  await rejects(service.setPrivacy(other, 'clear', 'c', target), 404, 'PROFILE_NOT_FOUND');
  await rejects(service.setPrivacy(member, 'clear', 'c', target), 403, 'ROLE_FORBIDDEN');
  await rejects(service.setPrivacy(agent, 'clear', 'c'), 403, 'ROLE_FORBIDDEN');
  assert.equal((await service.setVisibility(agent, 3, 'c', target)).visibility, 3);
  await rejects(service.setVisibility(other, 2, 'c', target), 404, 'PROFILE_NOT_FOUND');
  await rejects(service.setVisibility(member, 2, 'c', target), 403, 'ROLE_FORBIDDEN');
  await rejects(service.setVisibility(agent, 2, 'c'), 403, 'ROLE_FORBIDDEN');
});

await test('staff see the main approved photo of any profile, members never', async () => {
  const { photos, store, member, profile } = setup();
  const agent: ProfileActor = { agencyId: agency, accountId: randomUUID(), role: 'agent' };
  const admin: ProfileActor = { ...agent, accountId: randomUUID(), role: 'admin' };
  // Nothing approved yet: no photo for anyone.
  const waiting = await photos.upload(member, await picture(), 'c');
  await rejects(photos.personImage(agent, profile.id, 'thumb'), 404, 'PHOTO_NOT_FOUND');
  store.approve(waiting.photos[0]!.id);
  // An agent who does not look after this client still sees it, to weigh them as a candidate.
  assert.ok((await photos.personImage(agent, profile.id, 'thumb')).length > 0);
  assert.ok((await photos.personImage(admin, profile.id, 'full')).length > 0);
  await rejects(photos.personImage(member, profile.id, 'thumb'), 403, 'ROLE_FORBIDDEN');
  const guardian: ProfileActor = { ...member, role: 'guardian' };
  await rejects(photos.personImage(guardian, profile.id, 'thumb'), 403, 'ROLE_FORBIDDEN');
  const outsider: ProfileActor = { ...agent, agencyId: otherAgency };
  await rejects(photos.personImage(outsider, profile.id, 'thumb'), 404, 'PHOTO_NOT_FOUND');
});
