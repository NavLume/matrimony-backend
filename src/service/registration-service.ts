import { randomUUID } from 'node:crypto';
import type { Account } from '../bo/identity.js';
import { consentsFor, type Registration } from '../bo/registration.js';
import type { RegistrationDetails } from '../bo/registration-details.js';
import { AppError } from '../exception/app-error.js';
import type { FoundAccount, SignInMethods } from '../db/raw/repository/registration-repository.js';
import type {
  RegistrationDbService,
  RegistrationUnit,
} from '../db/service/registration-db-service.js';

/** What was typed at registration and has since been proven by opening the emailed link. */
export interface VerifiedRegistration {
  email: string;
  passwordHash: string;
  registration: Registration;
}

export type CreateResult = { created: true; account: Account } | { created: false };

/** Who a provider such as Google says someone is. The subject is its stable id, never the email. */
export interface ExternalIdentity {
  provider: 'google';
  subject: string;
  /** Lower-case, and already confirmed by the provider as belonging to this person. */
  email: string;
}

/**
 * Creating a member's account.
 *
 * - The role is always `member`. Nothing the person sends can change it.
 * - The email must have been proven before this is called: the account is created only when the
 *   emailed link is opened, and it is stored as verified.
 * - The account, its password, the consent records and an event are written in one transaction.
 * - An email that already has an account never gets a second one, and its password is never
 *   replaced here: that is what a password reset is for.
 */
export class RegistrationService {
  constructor(
    private readonly db: Pick<
      RegistrationDbService,
      | 'findByEmail'
      | 'findByIdentity'
      | 'findByPhone'
      | 'memberPhoneInUse'
      | 'signInMethods'
      | 'inTransaction'
    >,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Set once at start-up: what else happens when a member registered with their answers. */
  afterRegistered?: (
    agencyId: string,
    account: Account,
    details: RegistrationDetails,
  ) => Promise<void>;

  async emailRegistered(agencyId: string, email: string): Promise<boolean> {
    return (await this.db.findByEmail(agencyId, email)) !== null;
  }

  /** The account whose proven phone number this is, whatever its status. Null when none is. */
  findByPhone(agencyId: string, phone: string): Promise<FoundAccount | null> {
    return this.db.findByPhone(agencyId, phone);
  }

  /**
   * Whether a member already registered with this mobile number (E.164): it is a member account's own number, or
   * the contact number of a profile a member account owns. Clients staff created without a login do not count.
   */
  phoneRegistered(agencyId: string, phone: string): Promise<boolean> {
    return this.db.memberPhoneInUse(agencyId, phone);
  }

  /**
   * Self-registration only: one mobile number registers once (owner, 1 December 2026). Checked again inside the
   * transaction that creates the account, so two registrations at the same moment cannot both pass the early check.
   * 409 PHONE_ALREADY_REGISTERED; the person logs in or resets their password instead.
   */
  private async refuseRegisteredPhone(
    unit: Pick<RegistrationUnit, 'memberPhoneInUse'>,
    agencyId: string,
    phone: string | undefined,
  ) {
    if (phone && (await unit.memberPhoneInUse(agencyId, phone)))
      throw new AppError(409, 'PHONE_ALREADY_REGISTERED');
  }

  /** What an account can sign in with, for its settings. */
  signInMethods(agencyId: string, accountId: string): Promise<SignInMethods | null> {
    return this.db.signInMethods(agencyId, accountId);
  }

  /**
   * Creates a member from a phone number a code has just proven. There is no email. The account,
   * its password, the consents and an event are written in one transaction. Never used
   * when the number already has an account: that signs in.
   */
  async registerPhone(
    agencyId: string,
    member: { phone: string; displayName: string; passwordHash: string },
    registration: Registration,
    correlationId: string,
  ): Promise<CreateResult> {
    const result = await this.db.inTransaction(agencyId, async (unit): Promise<CreateResult> => {
      if (await unit.findByPhone(agencyId, member.phone)) return { created: false };
      await this.refuseRegisteredPhone(unit, agencyId, member.phone);
      const account = await unit.createPhoneMember(agencyId, {
        id: randomUUID(),
        displayName: member.displayName,
        phone: member.phone,
        locale: registration.locale,
      });
      if (!account) return { created: false };
      await unit.createCredential(agencyId, account.id, member.passwordHash);
      await unit.recordConsents(agencyId, account.id, consentsFor(registration));
      await unit.appendEvent(this.event('account.registered', agencyId, account.id, correlationId));
      return { created: true, account };
    });
    return this.started(agencyId, result, registration);
  }

  /**
   * Adds or changes the number of an account. The caller must already have proved the number with
   * a code and the person with their session. 'taken' when another account uses the number.
   */
  async attachPhone(
    agencyId: string,
    accountId: string,
    phone: string,
    correlationId: string,
  ): Promise<'attached' | 'taken' | 'inactive'> {
    try {
      return await this.db.inTransaction(agencyId, async (unit) => {
        if (await unit.phoneTakenByOther(agencyId, phone, accountId)) return 'taken' as const;
        if (!(await unit.setPhone(agencyId, accountId, phone))) return 'inactive' as const;
        await unit.appendEvent(this.event('auth.phone_added', agencyId, accountId, correlationId));
        return 'attached' as const;
      });
    } catch (error) {
      // Two accounts proved the same number at the same moment: the database let only one keep it.
      if ((error as { code?: string }).code === '23505') return 'taken';
      throw error;
    }
  }

  /**
   * Adds an email to an account that has none. The caller must already have proved the address (a
   * link sent to it) and the person (a code sent to their phone). An existing address is never
   * replaced. 'taken' when another account uses the address; 'unavailable' when the account has an
   * email already or is not active.
   */
  async attachEmail(
    agencyId: string,
    accountId: string,
    email: string,
    correlationId: string,
  ): Promise<'attached' | 'taken' | 'unavailable'> {
    try {
      return await this.db.inTransaction(agencyId, async (unit) => {
        if (await unit.findByEmail(agencyId, email)) return 'taken' as const;
        if (!(await unit.setEmail(agencyId, accountId, email))) return 'unavailable' as const;
        await unit.appendEvent(this.event('auth.email_added', agencyId, accountId, correlationId));
        return 'attached' as const;
      });
    } catch (error) {
      // Two accounts proved the same address at the same moment: the database let only one keep it.
      if ((error as { code?: string }).code === '23505') return 'taken';
      throw error;
    }
  }

  /** The account linked to this provider identity, whatever its status. Null when none is. */
  findByIdentity(
    agencyId: string,
    provider: ExternalIdentity['provider'],
    subject: string,
  ): Promise<FoundAccount | null> {
    return this.db.findByIdentity(agencyId, provider, subject);
  }

  /**
   * Creates a member from a provider's confirmed identity. No password is made: the person signs
   * in through the provider (and may add a password later through "forgot password"). The account,
   * the identity, the consents and an event are written in one transaction. Never used when the
   * email already has an account: that is a link the owner must approve with their password.
   */
  async registerExternal(
    agencyId: string,
    identity: ExternalIdentity & { displayName: string },
    registration: Registration,
    correlationId: string,
  ): Promise<CreateResult> {
    const result = await this.db.inTransaction(agencyId, async (unit): Promise<CreateResult> => {
      if (await unit.findByEmail(agencyId, identity.email)) return { created: false };
      await this.refuseRegisteredPhone(unit, agencyId, registration.details?.phone);
      const account = await unit.createMember(agencyId, {
        id: randomUUID(),
        displayName: identity.displayName,
        email: identity.email,
        locale: registration.locale,
      });
      if (!account) return { created: false };
      // A rollback for the rare case that this very identity was linked an instant ago elsewhere.
      if (
        !(await unit.linkIdentity(agencyId, account.id, {
          provider: identity.provider,
          subject: identity.subject,
          email: identity.email,
        }))
      )
        throw new AppError(409, 'IDENTITY_ALREADY_LINKED');
      await unit.recordConsents(agencyId, account.id, consentsFor(registration));
      await unit.appendEvent(this.event('account.registered', agencyId, account.id, correlationId));
      return { created: true, account };
    });
    return this.started(agencyId, result, registration);
  }

  /**
   * Links a provider identity to an account that already exists. The caller must already have
   * proved the person owns the account (their password). False when this identity, or a Google
   * identity for this account, is already linked.
   */
  async linkIdentity(
    agencyId: string,
    accountId: string,
    identity: ExternalIdentity,
    correlationId: string,
  ): Promise<boolean> {
    return this.db.inTransaction(agencyId, async (unit) => {
      if (!(await unit.linkIdentity(agencyId, accountId, identity))) return false;
      await unit.appendEvent(
        this.event('auth.identity_linked', agencyId, accountId, correlationId),
      );
      return true;
    });
  }

  private event(
    type: 'account.registered' | 'auth.identity_linked' | 'auth.phone_added' | 'auth.email_added',
    agencyId: string,
    accountId: string,
    correlationId: string,
  ) {
    return {
      id: randomUUID(),
      agencyId,
      actorId: accountId,
      subjectId: accountId,
      type,
      version: 1 as const,
      occurredAt: this.now().toISOString(),
      correlationId,
    };
  }

  async createVerified(
    agencyId: string,
    verified: VerifiedRegistration,
    correlationId: string,
  ): Promise<CreateResult> {
    const result = await this.db.inTransaction(agencyId, async (unit): Promise<CreateResult> => {
      // The same link opened twice, or two links for one address: the second finds the account.
      if (await unit.findByEmail(agencyId, verified.email)) return { created: false };
      await this.refuseRegisteredPhone(unit, agencyId, verified.registration.details?.phone);

      const account = await unit.createMember(agencyId, {
        id: randomUUID(),
        displayName: verified.registration.displayName,
        email: verified.email,
        locale: verified.registration.locale,
      });
      // Nothing was added: another request created this email between the check and the insert.
      if (!account) return { created: false };

      await unit.createCredential(agencyId, account.id, verified.passwordHash);
      await unit.recordConsents(agencyId, account.id, consentsFor(verified.registration));
      await unit.appendEvent({
        id: randomUUID(),
        agencyId,
        actorId: account.id,
        subjectId: account.id,
        type: 'account.registered',
        version: 1,
        occurredAt: this.now().toISOString(),
        correlationId,
      });
      return { created: true, account };
    });
    return this.started(agencyId, result, verified.registration);
  }

  /**
   * The answers given while registering start the member's draft profile. This is best effort and
   * never fails the registration: the account exists, and an empty profile is only a few minutes
   * of typing in My Profile.
   */
  private async started(
    agencyId: string,
    result: CreateResult,
    registration: Registration,
  ): Promise<CreateResult> {
    if (result.created && registration.details && this.afterRegistered)
      await this.afterRegistered(agencyId, result.account, registration.details);
    return result;
  }
}
