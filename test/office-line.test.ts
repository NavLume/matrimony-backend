import assert from 'node:assert/strict';
import { test } from 'node:test';
import { officeLine } from '../src/bo/journey.js';

const hours = { bn: null, en: '10 to 6' };
const office = {
  slug: 'gulshan',
  name: { bn: null, en: 'Gulshan' },
  phone: '01911-000000',
  hours: { bn: null, en: '9 to 5' },
};
const set = {
  defaultPhone: '+8801712345678',
  whatsappPhone: '+8801812345678',
  contactPhone: '01611-000000',
  firstBranchPhone: '01511-000000',
  hours,
  office,
};

void test('the default adviser number from the settings comes before every office number', () => {
  assert.deepEqual(officeLine(set), {
    officePhone: '+8801712345678',
    officeWhatsapp: '+8801812345678',
    officeHours: hours,
    office: null, // the default number belongs to no office, so none is named with it
  });
  assert.deepEqual(officeLine({ ...set, hours: null }).officeHours, office.hours);
});

void test('without it: the office of the agent, the contact phone, then the first office with one', () => {
  const none = { ...set, defaultPhone: null, whatsappPhone: null };
  assert.deepEqual(officeLine(none), {
    officePhone: '01911-000000',
    officeWhatsapp: null,
    officeHours: office.hours,
    office: { slug: 'gulshan', name: office.name },
  });
  assert.equal(officeLine({ ...none, office: null }).officePhone, '01611-000000');
  assert.equal(
    officeLine({ ...none, office: null, contactPhone: null }).officePhone,
    '01511-000000',
  );
  assert.equal(
    officeLine({ ...none, office: null, contactPhone: null, firstBranchPhone: null }).officePhone,
    null,
  );
});
