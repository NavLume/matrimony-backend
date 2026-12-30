import { z } from 'zod';
import { LEAD_SOURCES, type LeadSource } from './consultation.js';

/**
 * Lead reports (21 November 2026, phase C of the acquisition flow).
 *
 * - The funnel by source: visits (counted, no person stored) → enquiries → number proved → called → became a client →
 *   paid, and the money paid, for enquiries made in a period. A source with no visits recorded still shows its
 *   enquiries (visits were only counted from this date).
 * - The platform's share. Only the platform owners' panel shows it, never the agency's admin; the rule is in
 *   db/raw/query/client-origin.ts.
 */
const fail = (key: string) => ({ error: key });

/** The platform's share of a counted payment, in per cent (the agreement of 21 November 2026). */
export const PLATFORM_SHARE_PERCENT = 30;

const day = z.iso.date(fail('invalid'));

export const leadFunnelQuerySchema = z
  .object({ from: day.optional(), to: day.optional() })
  .strict()
  .refine((value) => !value.from || !value.to || value.from <= value.to, fail('invalid'));

/** A visit the browser reports: the same origin fields an enquiry carries. */
export const visitInputSchema = z.object({ origin: z.unknown() }).strict();

/** The free biodata maker's designs and files. The website keeps the same lists. */
export const BIODATA_DESIGNS = ['gold', 'column', 'garden', 'plain'] as const;
export const BIODATA_KINDS = ['pdf', 'picture'] as const;

/** One biodata downloaded on the public site: which design and file, and nothing else. */
export const biodataDownloadSchema = z
  .object({
    design: z.enum(BIODATA_DESIGNS, fail('invalidOption')),
    kind: z.enum(BIODATA_KINDS, fail('invalidOption')),
  })
  .strict();
export type BiodataDownload = z.infer<typeof biodataDownloadSchema>;

/**
 * What a person did after the download: chose help to find a match, help with the biodata or only the file (the first
 * choice counts), or sent the registration form after coming from the biodata maker.
 */
export const BIODATA_CHOICES = ['find', 'improve', 'file_only', 'registered'] as const;
export type BiodataChoice = (typeof BIODATA_CHOICES)[number];
export const biodataChoiceSchema = z
  .object({ choice: z.enum(BIODATA_CHOICES, fail('invalidOption')) })
  .strict();

/** What came of the free biodata maker in a period. */
export interface BiodataResults {
  find: number;
  improve: number;
  fileOnly: number;
  registered: number;
  /** Enquiries: a number left to look for a match, and one left to have the biodata improved. */
  findNumbers: number;
  improveNumbers: number;
}

export interface FunnelCounts {
  visits: number;
  leads: number;
  verified: number;
  contacted: number;
  clients: number;
  paying: number;
  /** Whole taka paid by those clients after their enquiry (cancelled payments never count). */
  paid: number;
}

export interface LeadFunnel {
  from: string;
  to: string;
  total: FunnelCounts;
  /** Biodatas downloaded from the free biodata maker in the period. */
  biodataDownloads: number;
  biodataResults: BiodataResults;
  bySource: (FunnelCounts & { source: LeadSource })[];
  /** Staff-made links (and any tagged campaign), most enquiries first, at most 30. */
  byCampaign: (FunnelCounts & { campaign: string; source: LeadSource | null })[];
}

export const emptyCounts = (): FunnelCounts => ({
  visits: 0,
  leads: 0,
  verified: 0,
  contacted: 0,
  clients: 0,
  paying: 0,
  paid: 0,
});

/** Every source in the fixed order, with zeros where nothing was recorded, and the total. */
export function bySourceOf(rows: (Partial<FunnelCounts> & { source: string })[]) {
  const bySource = LEAD_SOURCES.map((source) => {
    const counts = emptyCounts();
    for (const row of rows.filter((r) => r.source === source))
      for (const key of Object.keys(counts) as (keyof FunnelCounts)[])
        counts[key] += Number(row[key] ?? 0);
    return { source, ...counts };
  });
  const total = emptyCounts();
  for (const row of bySource)
    for (const key of Object.keys(total) as (keyof FunnelCounts)[]) total[key] += row[key];
  return { bySource, total };
}

/** The share of a total in whole taka (rounded half up), and what is left for the agency. */
export function splitShare(total: number, percent = PLATFORM_SHARE_PERCENT) {
  const share = Math.round((total * percent) / 100);
  return { share, agency: total - share };
}
