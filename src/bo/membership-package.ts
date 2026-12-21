import { z } from 'zod';

/**
 * Membership packages (owner, 21 December 2026; docs/features/membership-packages.md). A package is a template that
 * shows a family what the agency gives them; it never gates fees, payments or matching.
 */
const fail = (key: string) => ({ error: key });

export const PACKAGE_LOOKS = ['basic', 'standard', 'premium', 'elite'] as const;
export type PackageLook = (typeof PACKAGE_LOOKS)[number];
export const MAX_PACKAGES = 12;
export const MAX_PACKAGE_FEATURES = 12;
/** How many days before the end the agent and the client are reminded. */
export const PACKAGE_REMIND_DAYS = 14;

/** A text in both languages; at least one must be filled in. */
const localized = (max: number) =>
  z
    .object(
      {
        bn: z.string(fail('invalid')).trim().max(max, fail('tooLong')).default(''),
        en: z.string(fail('invalid')).trim().max(max, fail('tooLong')).default(''),
      },
      fail('invalid'),
    )
    .strict()
    .refine((text) => text.bn !== '' || text.en !== '', fail('required'));

export type Localized = { bn: string; en: string };

export const packageInputSchema = z
  .object({
    look: z.enum(PACKAGE_LOOKS, fail('invalidOption')),
    name: localized(40),
    badge: localized(30),
    summary: localized(200),
    features: z.array(localized(80), fail('invalid')).max(MAX_PACKAGE_FEATURES, fail('tooMany')),
    includesPrevious: z.boolean(fail('invalid')),
    durationMonths: z
      .number(fail('invalid'))
      .int(fail('invalid'))
      .min(1, fail('outOfRange'))
      .max(60, fail('outOfRange'))
      .nullable(),
    visible: z.boolean(fail('invalid')),
  })
  .strict();
export type PackageInput = z.output<typeof packageInputSchema>;

export const packageOrderSchema = z
  .object({ ids: z.array(z.uuid(fail('invalid')), fail('invalid')).max(MAX_PACKAGES) })
  .strict();

export const assignPackageSchema = z.object({ packageId: z.uuid(fail('invalid')) }).strict();

/** A package as the admin keeps it. */
export interface MembershipPackage {
  id: string;
  position: number;
  look: PackageLook;
  name: Localized;
  badge: Localized;
  summary: Localized;
  /** The services this package adds. */
  features: Localized[];
  /** "Everything in <the package before>, plus". */
  includesPrevious: boolean;
  durationMonths: number | null;
  visible: boolean;
}

/** A package as the public site shows it. */
export type PublicPackage = Omit<MembershipPackage, 'position' | 'visible'>;

/** What a client was given: a copy, so later edits to the package do not change it. */
export interface PackageSnapshot {
  look: PackageLook;
  name: Localized;
  badge: Localized;
  summary: Localized;
  /** Every service, those of the packages before it first. */
  features: Localized[];
}

export type ClientPackageState = 'waiting' | 'active' | 'expired' | 'ended';

export interface ClientPackage extends PackageSnapshot {
  id: string;
  packageId: string;
  durationMonths: number | null;
  state: ClientPackageState;
  assignedAt: string;
  assignedBy: string;
  /** Null until the total fee is set. */
  startsAt: string | null;
  /** Null while waiting, or when the package has no duration. */
  endsAt: string | null;
  endedAt: string | null;
  endReason: 'changed' | 'removed' | null;
}

export interface ClientPackageView {
  current: ClientPackage | null;
  /** Earlier packages, newest first. Staff only; a client gets an empty list. */
  history: ClientPackage[];
  /** The packages staff may give (visible ones). Staff only. */
  options: { id: string; look: PackageLook; name: Localized; durationMonths: number | null }[];
}

/**
 * Every service a package gives: when it includes the one before it, that one's services first, and so on down the
 * list. `list` is the agency's packages in order; hidden ones are skipped (the public site does not show them), except
 * the package itself.
 */
export function allFeatures(target: MembershipPackage, list: MembershipPackage[]): Localized[] {
  const shown = list.filter((item) => item.visible || item.id === target.id);
  const at = shown.findIndex((item) => item.id === target.id);
  if (at < 0) return [...target.features];
  let start = at;
  while (start > 0 && shown[start]!.includesPrevious) start--;
  return shown.slice(start, at + 1).flatMap((item) => item.features);
}

export function packageState(
  row: { startsAt: Date | null; endsAt: Date | null; endedAt: Date | null },
  now: Date,
): ClientPackageState {
  if (row.endedAt) return 'ended';
  if (!row.startsAt) return 'waiting';
  if (row.endsAt && row.endsAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

/** Which reminder a current package is due, if any: one 14 days before the end, one on the end date. */
export function reminderDue(
  row: { endsAt: Date | null; endingRemindedAt: Date | null; expiredRemindedAt: Date | null },
  now: Date,
): 'ending' | 'expired' | null {
  if (!row.endsAt) return null;
  const left = row.endsAt.getTime() - now.getTime();
  if (left <= 0) return row.expiredRemindedAt ? null : 'expired';
  if (left <= PACKAGE_REMIND_DAYS * 86_400_000) return row.endingRemindedAt ? null : 'ending';
  return null;
}
