import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  afterPhotoPrivacy,
  afterWebsiteSwitch,
  settingsFor,
  visibilitySchema,
  type Visibility,
} from '../src/bo/visibility.js';

const notAsked: Visibility = { choice: null, websiteHidden: false, photoPrivacy: 'clear' };

await test('each answer stands for one website setting and one photo setting', () => {
  assert.deepEqual(settingsFor(1), { choice: 1, websiteHidden: false, photoPrivacy: 'clear' });
  assert.deepEqual(settingsFor(2), { choice: 2, websiteHidden: false, photoPrivacy: 'clear' });
  assert.deepEqual(settingsFor(3), { choice: 3, websiteHidden: true, photoPrivacy: 'clear' });
  assert.deepEqual(settingsFor(4), { choice: 4, websiteHidden: true, photoPrivacy: 'blurred' });
});

await test('only the four answers are accepted', () => {
  for (const choice of [1, 2, 3, 4])
    assert.equal(visibilitySchema.parse({ choice }).choice, choice);
  for (const body of [{ choice: 0 }, { choice: 5 }, { choice: '1' }, {}, { choice: 1, more: true }])
    assert.equal(visibilitySchema.safeParse(body).success, false, JSON.stringify(body));
});

await test('the older website switch moves the answer with it', () => {
  assert.equal(afterWebsiteSwitch(notAsked, true).choice, 3);
  assert.equal(afterWebsiteSwitch(notAsked, false).choice, 2);
  assert.equal(afterWebsiteSwitch(settingsFor(1), false).choice, 1, 'the trial consent stays');
  assert.equal(afterWebsiteSwitch(settingsFor(1), true).choice, 3, 'a hidden card ends it');
  assert.equal(afterWebsiteSwitch(settingsFor(4), true).choice, 4, 'a blurred photo stays blurred');
  // Showing the card again is the newer wish; "card shown, photo blurred" is not an answer, so the photo clears.
  assert.deepEqual(afterWebsiteSwitch(settingsFor(4), false), settingsFor(2));
});

await test('the older photo setting moves the answer with it, the most private way', () => {
  assert.deepEqual(afterPhotoPrivacy(notAsked, 'blurred'), settingsFor(4));
  assert.deepEqual(afterPhotoPrivacy(settingsFor(1), 'blurred'), settingsFor(4));
  assert.equal(afterPhotoPrivacy(settingsFor(1), 'clear').choice, 1);
  assert.equal(afterPhotoPrivacy(notAsked, 'clear').choice, 2);
  assert.equal(afterPhotoPrivacy(settingsFor(4), 'clear').choice, 3, 'the card stays off');
});
