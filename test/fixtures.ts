import { generateKeyPairSync } from 'node:crypto';
import type { Account } from '../src/bo/identity.js';
import { loadConfig } from '../src/config/env.js';
export const agency = '11111111-1111-4111-8111-111111111111';
export const otherAgency = '22222222-2222-4222-8222-222222222222';
export const accountId = '33333333-3333-4333-8333-333333333333';
export const env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://app:password@localhost/test',
  DB_SSL: 'disable',
  MONGO_URL: 'mongodb://localhost:27017',
  REDIS_URL: 'redis://localhost:6379',
  TENANT_HOSTS: JSON.stringify({ localhost: agency }),
  AUTH_JWT_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString(),
  SESSION_ENCRYPTION_KEY: 'ab'.repeat(32),
};
export const config = loadConfig(env);
export const account = {
  id: accountId,
  agencyId: agency,
  role: 'member' as const,
  displayName: 'Test member',
};
const unused = async () => {
  throw new Error('unused');
};
/** A profile service that must not be reached, for tests about other routes. */
export const unusedProfiles = {
  get: unused,
  save: unused,
  submit: unused,
  requestEdit: unused,
  cancelPending: unused,
};

/** A photo process that must not be reached, for tests about other routes. */
export const unusedPhotos = {
  list: unused,
  upload: unused,
  remove: unused,
  makePrimary: unused,
  setPrivacy: unused,
  setVisibility: unused,
  image: unused,
  personImage: unused,
};

/** A review process that must not be reached, for tests about other routes. */
export const unusedReviews = {
  list: unused,
  pendingCount: unused,
  detail: unused,
  approve: unused,
  reject: unused,
  photo: unused,
};

/** A client service that must not be reached, for tests about other routes. */
export const unusedClients = {
  list: unused,
  detail: unused,
  create: unused,
  save: unused,
  submit: unused,
  requestEdit: unused,
  cancelPending: unused,
  changeStatus: unused,
  assign: unused,
  setStaffStatus: unused,
  setStaffBranch: unused,
  setStaffPhone: unused,
  handOver: unused,
  assignments: unused,
  listStaff: unused,
  steps: unused,
};

/** A candidate service that must not be reached, for tests about other routes. */
export const unusedCandidates = {
  generate: unused,
  browse: unused,
  pick: unused,
  person: unused,
  list: unused,
  settings: unused,
  saveSettings: unused,
  release: unused,
  remove: unused,
  readiness: unused,
  overrideReadiness: unused,
  pass: unused,
  passOwn: unused,
  seenOwn: unused,
  passedOwn: unused,
  fitCount: unused,
  unpass: unused,
};

/** A matches process that must not be reached, for tests about other routes. */
export const unusedMatches = {
  page: unused,
  detail: unused,
  photo: unused,
};

/** A connection service that must not be reached, for tests about other routes. */
export const unusedConnections = {
  send: unused,
  respond: unused,
  withdraw: unused,
  shareContact: unused,
  list: unused,
  notifications: unused,
  releaseBoth: unused,
  unreadCount: unused,
  markRead: unused,
  reviewQueue: unused,
  review: unused,
  reopen: unused,
  staffList: unused,
  staffRespond: unused,
  staffShareContact: unused,
};

/** Live notifications for tests about other routes: nobody is listening. */
export const unusedLive = {
  subscribe: () => () => undefined,
  unread: async () => 0,
};

/** The CV process for tests about other routes. */
export const unusedCvs = {
  state: unused,
  upload: unused,
  remove: unused,
  review: unused,
  file: unused,
  fileOfConnection: unused,
  infoOfConnection: unused,
};

/** The staff invitation process for tests about other routes. */
export const unusedInvitations = {
  invite: unused,
  resend: unused,
  list: unused,
  revoke: unused,
  preview: unused,
  accept: unused,
  create: unused,
};

/** The auth and access processes for tests about other routes: only the given bearer token works. */
export const unusedAccess = {
  startRegistration: unused,
  previewRegistration: unused,
  verifyEmail: unused,
  requestPasswordReset: unused,
  resetPassword: unused,
  sendReauthCode: unused,
  startAddEmail: unused,
  confirmAddEmail: unused,
  confirmAddEmailCode: unused,
  requestPhoneReset: unused,
  resetPasswordByPhone: unused,
  changePassword: unused,
};
export const authFor = (authenticate: (agencyId: string, token: string) => Promise<Account>) => ({
  authenticate,
  toDevice: unused,
  refreshDevice: unused,
  logoutDevice: unused,
  login: unused,
  bootstrap: unused,
  refresh: unused,
  logout: async () => {},
});
