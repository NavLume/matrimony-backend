type Locale = 'bn' | 'en';

const GENERIC: Record<Locale, string> = {
  bn: 'আপনার একটি নতুন নোটিশ আছে। দেখতে অ্যাপ খুলুন।',
  en: 'You have a new notice. Open the app to read it.',
};

/**
 * The short line shown on a phone for an inbox line. It names the kind of thing that happened and
 * nothing about who or what, because a lock screen can be read by anyone. The real line is in the app.
 */
const BY_KIND: Record<string, Record<Locale, string>> = {
  'interest.received': {
    bn: 'আপনার জন্য একটি নতুন সংযোগ অনুরোধ এসেছে।',
    en: 'You have a new connection request.',
  },
  // The person who asked: the other side's agent approved the request and it now waits for their answer.
  'interest.forwarded': {
    bn: 'আপনার একটি অনুরোধ অনুমোদিত হয়েছে এবং উত্তরের অপেক্ষায় আছে।',
    en: 'One of your requests was approved and is waiting for an answer.',
  },
  'interest.accepted': {
    bn: 'আপনার একটি অনুরোধ গ্রহণ করা হয়েছে।',
    en: 'One of your requests was accepted.',
  },
  // A request was withdrawn because the person asked matched with someone else: not an acceptance.
  'interest.matched': {
    bn: 'আপনার একটি অনুরোধ আর চালু নেই।',
    en: 'One of your requests is no longer open.',
  },
  'interest.declined': {
    bn: 'আপনার একটি অনুরোধের উত্তর এসেছে।',
    en: 'One of your requests was answered.',
  },
  'lead.new': {
    bn: 'ওয়েবসাইট থেকে একটি নতুন অনুসন্ধান আপনার কাছে এসেছে।',
    en: 'A new website enquiry is yours.',
  },
  'payment.claim_received': {
    bn: 'যাচাইয়ের জন্য একটি পেমেন্টের রসিদ এসেছে।',
    en: 'A payment receipt is ready for review.',
  },
  'package.ending': {
    bn: 'একজন ক্লায়েন্টের প্যাকেজের মেয়াদ শিগগিরই শেষ হচ্ছে।',
    en: "A client's package ends soon.",
  },
  'package.expired': {
    bn: 'একজন ক্লায়েন্টের প্যাকেজের মেয়াদ শেষ হয়েছে।',
    en: "A client's package has ended.",
  },
  'lead.overdue': {
    bn: 'একটি ওয়েবসাইট অনুসন্ধানে সময়মতো কল করা হয়নি।',
    en: 'A website enquiry has not been called in time.',
  },
  'lead.callback': {
    bn: 'ওয়েবসাইটের একজন দর্শনার্থী যোগাযোগ করতে বলেছেন।',
    en: 'A website visitor asked to be contacted.',
  },
  'interest.contact_shared': {
    bn: 'যোগাযোগের তথ্য শেয়ার করা হয়েছে।',
    en: 'Contact details were shared with you.',
  },
  'profile.review_decided': {
    bn: 'আপনার প্রোফাইলের একটি পরিবর্তনের সিদ্ধান্ত হয়েছে।',
    en: 'A change to your profile was decided.',
  },
  'candidates.pass_requested': {
    bn: 'একজন ক্লায়েন্ট একটি প্রস্তাবে না বলেছেন, আপনার অনুমোদনের অপেক্ষায়।',
    en: 'A client said no to a profile. It waits for your approval.',
  },
  'account.deletion_requested': {
    bn: 'একজন ক্লায়েন্ট অ্যাকাউন্ট মুছে ফেলতে চেয়েছেন, আপনার সিদ্ধান্তের অপেক্ষায়।',
    en: 'A client asked to delete their account. It waits for your decision.',
  },
  'client.added': {
    bn: 'একজন নতুন ক্লায়েন্ট যোগ করা হয়েছে।',
    en: 'A new client was added.',
  },
  'candidates.released': {
    bn: 'আপনার জন্য নতুন পাত্র/পাত্রীর তালিকা এসেছে।',
    en: 'New matches are ready for you.',
  },
  'interest.review': {
    bn: 'একটি অনুরোধ আপনার পর্যালোচনার অপেক্ষায় আছে।',
    en: 'A request is waiting for your review.',
  },
  'interest.sent': {
    bn: 'আপনার একজন ক্লায়েন্ট একটি প্রস্তাব পাঠিয়েছেন।',
    en: 'A client of yours sent a proposal.',
  },
  'interest.review_reminder': {
    bn: 'একটি অনুরোধ আপনার পর্যালোচনার অপেক্ষায় আছে।',
    en: 'A request is waiting for your review.',
  },
  'guardian.requested': {
    bn: 'আপনার এজেন্সি একজন অভিভাবক যুক্ত করার জন্য আপনার সম্মতি চেয়েছে।',
    en: 'Your agency asked for your agreement to add a guardian.',
  },
  'guardian.answer': {
    bn: 'একজন ক্লায়েন্ট অভিভাবকের বিষয়ে উত্তর দিয়েছেন।',
    en: 'A client answered about their guardian.',
  },
  'guardian.advice': {
    bn: 'অভিভাবক একটি প্রস্তাবে পরামর্শ দিয়েছেন।',
    en: 'Your guardian gave advice on a proposal.',
  },
  'meeting.reminder': {
    bn: 'আপনার একটি সাক্ষাৎ আগামীকাল বা আজ আছে।',
    en: 'You have a meeting coming up.',
  },
  'meeting.update': {
    bn: 'একটি সাক্ষাতের সময় ঠিক বা পরিবর্তন করা হয়েছে।',
    en: 'A meeting was set or changed.',
  },
  'chat.requested': {
    bn: 'কেউ আপনার সঙ্গে কথা বলতে চেয়েছেন।',
    en: 'Someone would like to chat with you.',
  },
  'chat.accepted': {
    bn: 'আপনার কথা বলার অনুরোধ গ্রহণ করা হয়েছে।',
    en: 'Your request to chat was accepted.',
  },
  'chat.message': { bn: 'আপনার একটি নতুন বার্তা আছে।', en: 'You have a new message.' },
  'chat.reported': {
    bn: 'একটি কথোপকথন নিয়ে অভিযোগ এসেছে।',
    en: 'A conversation was reported.',
  },
  'chat.invited': {
    bn: 'আপনাকে একটি কথোপকথনে যুক্ত করা হয়েছে।',
    en: 'You were invited into a conversation.',
  },
  'profile.review_requested': {
    bn: 'একটি পরিবর্তন আপনার পর্যালোচনার অপেক্ষায় আছে।',
    en: 'A change is waiting for your review.',
  },
};

export function pushBody(templateKey: string, locale: Locale): string {
  return (BY_KIND[templateKey] ?? { bn: GENERIC.bn, en: GENERIC.en })[locale];
}
