import type { NoticeItem, NoticeKind } from '../bo/notice-email.js';
import type { MailMessage } from './mailer.js';
import { accountEmailHtml, type MailLocale } from './messages.js';

type Words = Record<MailLocale, string>;

/** What happened (never who or how much), and the page that shows it. */
const KINDS: Record<NoticeKind, { line: Words; page: string }> = {
  matches_ready: {
    line: { bn: 'আপনার জন্য নতুন ম্যাচ এসেছে', en: 'You have new matches' },
    page: '/matches',
  },
  proposal_received: {
    line: { bn: 'আপনার জন্য একটি প্রস্তাব এসেছে', en: 'You have received a proposal' },
    page: '/matches?tab=proposals',
  },
  proposal_accepted: {
    line: { bn: 'আপনার পাঠানো প্রস্তাব গ্রহণ করা হয়েছে', en: 'Your proposal was accepted' },
    page: '/matches',
  },
  payment_asked: {
    line: { bn: 'আপনার একটি পেমেন্ট বাকি আছে', en: 'A payment is due' },
    page: '/payments',
  },
  payment_confirmed: {
    line: { bn: 'আপনার পেমেন্ট নিশ্চিত হয়েছে', en: 'Your payment is confirmed' },
    page: '/payments',
  },
  payment_rejected: {
    line: {
      bn: 'আপনার পেমেন্টের রসিদটি আবার দেখা দরকার',
      en: 'Your payment receipt needs another look',
    },
    page: '/payments',
  },
  lead_new: {
    line: { bn: 'ওয়েবসাইট থেকে নতুন অনুসন্ধান এসেছে', en: 'New website enquiry' },
    page: '/enquiries',
  },
  lead_callback: {
    line: {
      bn: 'ওয়েবসাইটের একজন দর্শনার্থী যোগাযোগ করতে বলেছেন',
      en: 'A website visitor asked to be contacted',
    },
    page: '/enquiries',
  },
  review_waiting: {
    line: {
      bn: 'বায়োডাটা, ছবি বা কাগজপত্র যাচাইয়ের অপেক্ষায়',
      en: 'Biodata, photos or documents are waiting for your check',
    },
    page: '/reviews',
  },
  receipt_waiting: {
    line: {
      bn: 'পেমেন্টের রসিদ যাচাইয়ের অপেক্ষায়',
      en: 'A payment receipt is waiting for your check',
    },
    page: '/payment-claims',
  },
};

const number = (value: number, locale: MailLocale) =>
  value.toLocaleString(locale === 'bn' ? 'bn-BD' : 'en-GB');

/** One email for everything gathered. With a single kind the button opens its page, otherwise the inbox. */
export function noticeEmail(context: {
  to: string;
  locale: MailLocale;
  agencyName: string;
  /** Scheme and host, for example https://msbdmatrimony.com. */
  origin: string;
  items: readonly NoticeItem[];
}): MailMessage {
  const { to, locale, agencyName, origin, items } = context;
  const bn = locale === 'bn';
  const lines = items.map(({ kind, count }) => {
    const line = KINDS[kind].line[locale];
    return count > 1 ? `${line} (${number(count, locale)})` : line;
  });
  const single = items.length === 1;
  const heading = single ? lines[0]! : bn ? 'আপনার জন্য নতুন খবর আছে' : 'There is news for you';
  const url = `${origin}/${locale}${single ? KINDS[items[0]!.kind].page : '/inbox'}`;
  const ask = bn ? 'বিস্তারিত দেখতে লগইন করুন।' : 'Sign in to see the details.';
  const paragraphs = single ? [ask] : [...lines, ask];
  return {
    to,
    subject: `${agencyName}: ${heading}`,
    text: [heading, '', ...paragraphs, '', url].join('\n'),
    html: accountEmailHtml(locale, agencyName, {
      preheader: single ? ask : lines.join(', '),
      heading,
      paragraphs,
      action: { label: bn ? 'দেখুন' : 'Open', url },
    }),
  };
}
