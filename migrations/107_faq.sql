-- Frequently asked questions kept by the admin (owner, 22 December 2026): topics and the questions under them, each
-- text as {"bn": ..., "en": ...}, in the admin's order. A question can be hidden without being removed; removing only
-- marks a row (the runtime role never deletes). The public page shows the visible questions of each topic that has one.
--
-- Every agency starts with Marriage Solution BD's 17 questions from their old site, in four topics, with the agency's
-- own name written in; the admin changes, hides or removes any of them. Additive only.

CREATE TABLE matrimony.faq_topics (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    position integer NOT NULL CHECK (position BETWEEN 1 AND 100),
    icon text NOT NULL CHECK (icon IN ('building', 'route', 'file', 'receipt', 'heart', 'shield', 'users',
                                       'calendar', 'wallet', 'help')),
    title jsonb NOT NULL CHECK (jsonb_typeof(title) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    removed_at timestamptz,
    PRIMARY KEY (agency_id, id)
);

CREATE TABLE matrimony.faq_items (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    topic_id uuid NOT NULL,
    position integer NOT NULL CHECK (position BETWEEN 1 AND 1000),
    question jsonb NOT NULL CHECK (jsonb_typeof(question) = 'object'),
    answer jsonb NOT NULL CHECK (jsonb_typeof(answer) = 'object'),
    visible boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    removed_at timestamptz,
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, topic_id) REFERENCES matrimony.faq_topics(agency_id, id)
);

CREATE INDEX faq_items_topic ON matrimony.faq_items (agency_id, topic_id, position) WHERE removed_at IS NULL;

-- The starting questions. `{agency}` in the words becomes the agency's name (its public name, else its own).
CREATE TEMPORARY TABLE faq_seed_topics (position integer, key text, icon text, bn text, en text) ON COMMIT DROP;
INSERT INTO faq_seed_topics VALUES
    (1, 'about', 'building', 'আমাদের সম্পর্কে', 'About us'),
    (2, 'service', 'route', 'সেবা ও প্রক্রিয়া', 'Service and process'),
    (3, 'biodata', 'file', 'বায়োডাটা ও গোপনীয়তা', 'Biodata and privacy'),
    (4, 'fees', 'receipt', 'ফি ও নিশ্চয়তা', 'Fees and assurance');

CREATE TEMPORARY TABLE faq_seed_items (topic text, position integer, q_bn text, q_en text, a_bn text, a_en text)
    ON COMMIT DROP;
INSERT INTO faq_seed_items VALUES
    ('about', 1,
     'আপনাদের প্রতিষ্ঠান কবে থেকে সেবা দিচ্ছে?',
     'Since when has your organisation been providing services?',
     'আমরা ২০০৯ সাল থেকে কাজ করছি। আনুষ্ঠানিকভাবে {agency}-এর যাত্রা শুরু হয় ২০১২ সালের ১২ ডিসেম্বর।',
     'We have been working since 2009. Officially, {agency} started its journey on 12 December 2012.'),
    ('about', 2,
     'আপনাদের প্রতিষ্ঠান কত বড়?',
     'How large is your organisation?',
     'আমাদের প্রতিষ্ঠানের শক্তি আমরা মূলত আমাদের কাজের মাধ্যমেই দেখাই। আমাদের লক্ষ্য সফলভাবে বিয়ের আয়োজন করা, আর সেই বিয়েগুলোর মাধ্যমেই আমরা এমন পরিচিতি পাই যা আমাদের এগিয়ে যেতে সাহায্য করে।

মানসম্মত সেবার কারণে ২০০৯ সাল থেকে আমরা ধারাবাহিকভাবে বড় হয়েছি, এবং আজ বড় বিয়ের প্রতিষ্ঠানগুলোর একটি হিসেবে পরিচিত।',
     'We show the strength of our organisation mainly through our work. Our aim is to arrange marriages successfully and, through them, earn the references that help us grow.

Through quality service we have grown steadily since 2009 and are known today as one of the largest marriage organisations.'),
    ('about', 3,
     'অন্য মিডিয়া বা প্ল্যাটফর্ম থেকে আপনারা আলাদা কেন?',
     'Why are you different from other media and platforms?',
     'প্রতিযোগিতার এই সময়ে আমাদের মূল লক্ষ্য মানসম্মত সেবার মাধ্যমে ক্লায়েন্টদের জন্য সত্যিকারের সুযোগ তৈরি করা এবং প্রতিষ্ঠানের সুনাম ধরে রাখা। রেজিস্ট্রেশন থেকে সেবা শেষ হওয়া পর্যন্ত প্রতিটি কাজ ঠিকভাবে করা আমাদের দায়িত্ব।

আমরা বিশ্বাস করি, মানসম্মত সেবা দিয়েই কেবল মানুষের আস্থা আর পরিচিতি অর্জন করা যায়, আর আপনার সন্তুষ্টিই আমাদের এগিয়ে যাওয়ার সবচেয়ে বড় শক্তি।',
     'In today''s competition, our main aim is to create real opportunities for our clients through quality service and to keep the good name of our organisation. From registration to the end of the service, doing every task properly is our responsibility.

We believe references are earned only through quality service, and that your satisfaction is what moves us forward.'),
    ('about', 4,
     'আপনাদের সাফল্যের হার কত?',
     'What is your success rate?',
     'আমরা ২০০৯ সাল থেকে বিয়ের আয়োজনের কাজ করছি। আমাদের আনুমানিক সাফল্যের হার ৭০–৮০%, এবং এখন পর্যন্ত আমরা ৫০০-র বেশি বিয়ে সম্পন্ন করতে সাহায্য করেছি।',
     'We have been arranging marriages since 2009. Our approximate success rate is 70–80%, and so far we have helped complete more than 500 marriages.'),
    ('about', 5,
     'আপনাদের অফিস কোথায়?',
     'Where is your office located?',
     'ঢাকায় আমাদের দুটি অফিস আছে।

প্রধান কার্যালয়: বাড়ি ৫/১০, ৭ম তলা, ব্লক ই, লালমাটিয়া, ঢাকা ১২০৭ (লালমাটিয়া মহিলা কলেজের বিপরীতে)।

কর্পোরেট অফিস: সেঞ্চুরি পার্ক টাওয়ার, বাড়ি ৩৬, রোড ১১৭, ২য় তলা, স্যুট ১, গুলশান ১, ঢাকা ১২১২।',
     'We have two offices in Dhaka.

Head office: House 5/10, 7th floor, Block E, Lalmatia, Dhaka 1207 (opposite Lalmatia Mohila College).

Corporate office: Century Park Tower, House 36, Road 117, 2nd floor, Suite 1, Gulshan 1, Dhaka 1212.'),
    ('service', 1,
     'আপনারা কীভাবে সেবা দেন?',
     'How do you provide your services?',
     'সেবা শুরু করতে আমরা প্রথমে পাত্র বা পাত্রীর বায়োডাটা আর ছবি সংগ্রহ করি। তারপর আপনার চাহিদা অনুযায়ী কিছু আনুষ্ঠানিকতা সম্পন্ন করা হয়। সেবা শুরুর প্রথম দিন থেকেই আমাদের একজন প্রতিনিধি আপনার দায়িত্ব নেন, আর বায়োডাটা আদান-প্রদান থেকে বিয়ে পর্যন্ত সব কাজ {agency} দেখাশোনা করে।',
     'To begin, we collect the bride''s or groom''s biodata and photographs. Then, depending on your requirements, a few formalities are completed. From the very first day of service, one of our service representatives takes responsibility for you, and {agency} manages everything, from exchanging biodata through to the marriage.'),
    ('service', 2,
     'আপনাদের কাজের প্রক্রিয়া কী?',
     'What is your working process?',
     'সেবার সময় আমরা পাত্র বা পাত্রীর বায়োডাটা আর ছবি সংগ্রহ করি। তারপর আপনার চাহিদা অনুযায়ী বায়োডাটা আর ছবি WhatsApp বা ইমেইলের মাধ্যমে আপনাকে পাঠানো হয়।

এভাবে দুই পক্ষের মধ্যে বায়োডাটা আর ছবি আদান-প্রদান হয়। দুই পক্ষই আগ্রহী হলে সাক্ষাতের ব্যবস্থা করা হয় বা ফোন নম্বর আদান-প্রদান হয়। আলাপ আর সাক্ষাতের পর দুই পরিবারই রাজি হলে তাঁদের মধ্যে বিয়ের আয়োজন সম্পন্ন হয়।',
     'During the service we collect the bride''s or groom''s biodata and photographs. Then, according to your requirements, biodata and photographs are shared with you through WhatsApp or email.

In this way biodata and photographs are exchanged between both sides. If both are interested, a meeting is arranged or phone numbers are exchanged. If, after talking and meeting, both families agree to go ahead, the marriage arrangement is completed between them.'),
    ('service', 3,
     'রেজিস্ট্রেশনের পর কতদিন সেবা দেন?',
     'How long do you provide service after registration?',
     'সাধারণত আমাদের সেবার মেয়াদ এক বছর। বিশেষ ক্ষেত্রে আমরা আরও কিছুদিন মেয়াদ বাড়িয়ে দিই, আর সবসময় বিয়ের আয়োজন সফলভাবে সম্পন্ন করার লক্ষ্যেই কাজ করি।',
     'Our service period is generally one year. In special cases we extend it for some time, and we always work towards completing the marriage arrangement.'),
    ('service', 4,
     'ঢাকার বাইরে আর বিদেশে থাকা ক্লায়েন্টদের আপনারা কীভাবে সেবা দেন?',
     'How do you serve clients outside Dhaka and abroad?',
     'ঢাকার বাইরে বা বাংলাদেশের বাইরে থাকা ক্লায়েন্টদের রেজিস্ট্রেশন আর সেবা সম্পূর্ণ অনলাইনে, WhatsApp আর ইমেইলের মাধ্যমে দেওয়া হয়। পরিবারের সবাইকে সঙ্গে নিয়ে ঘরে বসেই আপনি জীবনসঙ্গী খুঁজতে পারবেন।',
     'For clients living outside Dhaka or outside Bangladesh, registration and service are provided entirely online, through WhatsApp and email. You can look for a life partner from the comfort of your home, with your family involved.'),
    ('service', 5,
     'রেজিস্ট্রেশনের জন্য কি আমার বাসা বা অফিসে প্রতিনিধি পাঠাতে পারবেন?',
     'Can you send a representative to my home or office for registration?',
     'হ্যাঁ, অবশ্যই। আমাদের কাছে রেজিস্ট্রেশন করতে চাইলে অফিসের একজন প্রতিনিধি আপনার বাসা বা অফিসে যেতে পারেন। আপনার সুবিধার জন্য তিনি আপনার চাহিদা অনুযায়ী কিছু বায়োডাটাও সঙ্গে নিয়ে যাবেন।',
     'Yes, certainly. If you would like to register with us, one of our office representatives can visit your home or office, and will bring some biodata that suits your requirements for you to look at.'),
    ('biodata', 1,
     'রেজিস্ট্রেশনের আগে কি বায়োডাটা দেখা যায়?',
     'Can I see biodata before registering?',
     'হ্যাঁ, যায়। তবে আমরা সবার গোপনীয়তা রক্ষা করে কাজ করি, তাই শুরুর পর্যায়ে বায়োডাটা দেখতে চাইলে আমাদের অফিসে আসতে হবে।',
     'Yes. Because we protect everyone''s privacy, biodata can be seen at this early stage only by visiting our office.'),
    ('biodata', 2,
     'আপনাদের কাছে কী ধরনের বায়োডাটা আছে?',
     'What kinds of biodata do you have?',
     'আমরা নির্দিষ্ট কোনো শ্রেণি বা পেশার জন্য কাজ করি না, তাই আমাদের কাছে সব ধরনের বায়োডাটা আছে। যেমন: ডাক্তার, ইঞ্জিনিয়ার, ব্যবসায়ী, সচিব, সরকারি কর্মকর্তা, সেনাবাহিনী ও পুলিশের সদস্য, শিল্পপতি, আইনজীবী, ব্যাংকার, বিপত্নীক, ডিভোর্সি এবং প্রবাসী।

এ ছাড়া কমপক্ষে অনার্স বা মাস্টার্স পাস করা এবং নিজের কাজে ভালোভাবে প্রতিষ্ঠিত পাত্র-পাত্রীদের বায়োডাটা নিয়েও আমরা কাজ করি।',
     'We do not work for any one class or profession, so we have biodata of every kind: doctors, engineers, businesspeople, secretaries, government officials, members of the army and police, industrialists, lawyers, bankers, widowers, divorcees and people living abroad.

We also work with brides and grooms who have at least an Honours or Master''s degree and are well established in their work.'),
    ('biodata', 3,
     'ক্লায়েন্টদের গোপনীয়তা আপনারা কীভাবে রক্ষা করেন?',
     'How do you protect clients'' privacy?',
     'আমাদের কাজের প্রতিটি ধাপে আমরা সম্পূর্ণ গোপনীয়তা রক্ষা করি। কারো বায়োডাটা আমরা সোশ্যাল মিডিয়া বা অন্য কোনো প্ল্যাটফর্মে আপলোড বা প্রকাশ করি না, আর রেজিস্টার্ড ক্লায়েন্টের সম্মতি ছাড়া কোনো বায়োডাটা আদান-প্রদান করি না।',
     'We keep complete privacy in every part of our work. We never upload or publish anyone''s biodata on social media or any other platform, and we share a biodata only with the consent of registered clients.'),
    ('fees', 1,
     'আপনাদের সার্ভিস চার্জ তুলনামূলক বেশি কেন?',
     'Why is your service charge relatively high?',
     'আমরা মানসম্মত সেবা দিই এবং সম্পূর্ণ সৎভাবে কাজ করি, তাই আমাদের চার্জ একটু বেশি। আমাদের সঙ্গে যাঁরা কাজ করেন তাঁরা সবাই সুশিক্ষিত, পুরো সেবায় আমরা সম্পূর্ণ গোপনীয়তা রক্ষা করি, আর সর্বোচ্চ মানের সেবা দেওয়াই আমাদের প্রধান লক্ষ্য।',
     'Our charge is a little higher because we give quality service and work in a completely genuine way. Everyone who works with us is well educated, we keep full privacy throughout the service, and the highest standard of service is our first aim.'),
    ('fees', 2,
     'আপনাদের রেজিস্ট্রেশন ফি নির্দিষ্ট নয় কেন?',
     'Why is your registration fee not fixed?',
     'আমরা সব ধরনের বায়োডাটা নিয়ে কাজ করি, আর প্রত্যেক ক্লায়েন্টের চাহিদা আলাদা। তাই প্রত্যেক ক্লায়েন্টের চাহিদা আর প্রোফাইল অনুযায়ী ফি ঠিক করা হয়।',
     'We work with biodata of every kind, and every client''s requirements are different. So the fee is set according to each client''s requirements and profile.'),
    ('fees', 3,
     'বিয়ে না হলে কি সার্ভিস চার্জ ফেরত পাওয়া যায়?',
     'Is the service charge refunded if a marriage is not finalised?',
     'না, সার্ভিস চার্জ ফেরতযোগ্য নয়। বিয়ে একটি গভীর ব্যক্তিগত সিদ্ধান্ত, যা শেষ পর্যন্ত দুজন মানুষ আর তাঁদের পরিবারের ওপরই নির্ভর করে। {agency} একটি মাধ্যম হিসেবে কাজ করে, এবং আন্তরিকতা আর যত্নের সঙ্গে আপনার জীবনসঙ্গী খুঁজে পেতে ও পুরো প্রক্রিয়া সহজ করতে সম্ভাব্য সব চেষ্টা করে।',
     'No, the service charge is not refundable. Marriage is a deeply personal decision that, in the end, rests with the two people and their families. {agency} serves as a medium and makes every possible effort, with sincerity and care, to help you find your life partner and make the process smooth.'),
    ('fees', 4,
     'আপনারা কি বিয়ের নিশ্চয়তা দেন?',
     'Do you guarantee a marriage?',
     'বিয়ের নিশ্চয়তা কেউ দিতে পারে না: শেষ পর্যন্ত এটি দুজন মানুষ আর তাঁদের পরিবারের সিদ্ধান্তের ওপর নির্ভর করে। আমাদের দায়িত্ব আপনাকে সর্বোচ্চ ভালো সেবা দেওয়া, আর সেই সিদ্ধান্তে পৌঁছাতে যা যা করা সম্ভব তার সবই করা।',
     'No one can promise a marriage: in the end it depends on the decision of the two people and their families. Our responsibility is to give you the best possible service and to do everything we can to help that decision come about.');

INSERT INTO matrimony.faq_topics (agency_id, position, icon, title)
SELECT a.id, t.position, t.icon, jsonb_build_object('bn', t.bn, 'en', t.en)
  FROM matrimony.agencies a CROSS JOIN faq_seed_topics t;

INSERT INTO matrimony.faq_items (agency_id, topic_id, position, question, answer)
SELECT a.id, ft.id, i.position,
       jsonb_build_object('bn', replace(i.q_bn, '{agency}', n.name), 'en', replace(i.q_en, '{agency}', n.name)),
       jsonb_build_object('bn', replace(i.a_bn, '{agency}', n.name), 'en', replace(i.a_en, '{agency}', n.name))
  FROM matrimony.agencies a
 CROSS JOIN LATERAL (SELECT coalesce(nullif(a.public_config ->> 'name', ''), a.name) AS name) n
  JOIN faq_seed_topics t ON true
  JOIN matrimony.faq_topics ft ON ft.agency_id = a.id AND ft.position = t.position AND ft.title ->> 'en' = t.en
  JOIN faq_seed_items i ON i.topic = t.key;

ALTER TABLE matrimony.faq_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.faq_topics FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.faq_topics
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

ALTER TABLE matrimony.faq_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.faq_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.faq_items
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.faq_topics TO matrimony_runtime;
GRANT UPDATE (position, icon, title, updated_at, removed_at) ON matrimony.faq_topics TO matrimony_runtime;
GRANT SELECT, INSERT ON matrimony.faq_items TO matrimony_runtime;
GRANT UPDATE (topic_id, position, question, answer, visible, updated_at, removed_at)
    ON matrimony.faq_items TO matrimony_runtime;
