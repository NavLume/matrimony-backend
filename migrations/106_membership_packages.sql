-- Membership packages kept by the admin, and the package a client is given (owner, 21 December 2026;
-- docs/features/membership-packages.md).
--
-- A package is a template that shows a family what the agency gives them. It never changes the flow: fees, payment
-- asks, readiness and matching do not read these tables. Additive only.
--
-- membership_packages: the agency's list. Texts are {"bn": ..., "en": ...}; `features` is a list of such texts (the
-- services this package adds). A package is never deleted, only marked removed.
-- client_packages: one row per package given to a client; at most one current (not ended) per profile. `snapshot`
-- keeps what was promised (name, badge, summary, picture and every service), so later edits do not change it. The
-- period starts when the total fee is set (`starts_at`); `ends_at` = start + `duration_months`.

CREATE TABLE matrimony.membership_packages (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    position integer NOT NULL CHECK (position BETWEEN 1 AND 50),
    look text NOT NULL CHECK (look IN ('basic', 'standard', 'premium', 'elite')),
    name jsonb NOT NULL CHECK (jsonb_typeof(name) = 'object'),
    badge jsonb NOT NULL CHECK (jsonb_typeof(badge) = 'object'),
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
    features jsonb NOT NULL CHECK (jsonb_typeof(features) = 'array' AND jsonb_array_length(features) <= 12),
    includes_previous boolean NOT NULL DEFAULT true,
    duration_months integer CHECK (duration_months IS NULL OR duration_months BETWEEN 1 AND 60),
    visible boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    removed_at timestamptz,
    PRIMARY KEY (agency_id, id)
);

CREATE TABLE matrimony.client_packages (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    profile_id uuid NOT NULL,
    package_id uuid NOT NULL,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    duration_months integer CHECK (duration_months IS NULL OR duration_months BETWEEN 1 AND 60),
    assigned_by uuid NOT NULL,
    assigned_at timestamptz NOT NULL DEFAULT now(),
    starts_at timestamptz,
    ends_at timestamptz,
    ending_reminded_at timestamptz,
    expired_reminded_at timestamptz,
    ended_at timestamptz,
    ended_by uuid,
    end_reason text CHECK (end_reason IS NULL OR end_reason IN ('changed', 'removed')),
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, profile_id) REFERENCES matrimony.member_profiles(agency_id, id),
    FOREIGN KEY (agency_id, package_id) REFERENCES matrimony.membership_packages(agency_id, id),
    FOREIGN KEY (agency_id, assigned_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, ended_by) REFERENCES matrimony.accounts(agency_id, id),
    CONSTRAINT client_packages_end_together CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
    CONSTRAINT client_packages_end_needs_start CHECK (ends_at IS NULL OR starts_at IS NOT NULL),
    CONSTRAINT client_packages_end_needs_duration CHECK ((ends_at IS NULL) = (starts_at IS NULL OR duration_months IS NULL))
);

-- One current package per client; the reminder round reads what ends soon.
CREATE UNIQUE INDEX client_packages_one_current ON matrimony.client_packages (agency_id, profile_id)
    WHERE ended_at IS NULL;
CREATE INDEX client_packages_ending ON matrimony.client_packages (agency_id, ends_at)
    WHERE ended_at IS NULL AND ends_at IS NOT NULL;

-- The four packages of the website for every agency (Marriage Solution BD's own words for the first three; the
-- admin changes or removes any of them).
INSERT INTO matrimony.membership_packages
    (agency_id, position, look, name, badge, summary, features, includes_previous, duration_months)
SELECT a.id, p.position, p.look, p.name::jsonb, p.badge::jsonb, p.summary::jsonb, p.features::jsonb, p.position > 1, p.months
  FROM matrimony.agencies a
 CROSS JOIN (VALUES
    (1, 'basic', 6,
     '{"bn": "বেসিক", "en": "Basic"}',
     '{"bn": "শুরু", "en": "Start"}',
     '{"bn": "প্রথমবারের সদস্যদের জন্য বায়োডাটা নিবন্ধন ও প্রয়োজনীয় ম্যাচমেকিং সহায়তা।", "en": "Biodata registration and essential matchmaking support for first-time members."}',
     '[{"bn": "প্রোফাইল নিবন্ধন", "en": "Profile registration"},
       {"bn": "অফিসে পরামর্শ", "en": "Office consultation"},
       {"bn": "গোপনীয়তা রেখে ম্যাচিং", "en": "Confidential matching"},
       {"bn": "ফোনে সহায়তা", "en": "Phone support"}]'),
    (2, 'standard', 9,
     '{"bn": "স্ট্যান্ডার্ড", "en": "Standard"}',
     '{"bn": "জনপ্রিয়", "en": "Popular"}',
     '{"bn": "গুরুত্বের সঙ্গে বিয়ের খোঁজে পরামর্শদাতার নির্দেশনায় অগ্রাধিকারভিত্তিক ম্যাচিং।", "en": "Priority matching with adviser guidance for a serious marriage search."}',
     '[{"bn": "অগ্রাধিকারে বাছাই তালিকা", "en": "Priority shortlist"},
       {"bn": "পরিবারের সাক্ষাতে সহায়তা", "en": "Family meeting support"},
       {"bn": "শাখায় আসতে সহায়তা", "en": "Branch visit assistance"}]'),
    (3, 'premium', 12,
     '{"bn": "প্রিমিয়াম", "en": "Premium"}',
     '{"bn": "ভিআইপি", "en": "VIP"}',
     '{"bn": "প্রিমিয়াম গোপনীয়তা ও ব্যক্তিগতভাবে জীবনসঙ্গী খোঁজাসহ পূর্ণাঙ্গ ম্যাচমেকিং সেবা।", "en": "Full-service matchmaking with premium privacy and a personal partner search."}',
     '[{"bn": "নিজস্ব পরামর্শদাতা", "en": "Dedicated adviser"},
       {"bn": "প্রিমিয়াম গোপনীয়তা", "en": "Premium privacy"},
       {"bn": "দ্রুত ম্যাচিং", "en": "Express matching"}]'),
    (4, 'elite', 12,
     '{"bn": "এলিট", "en": "Elite"}',
     '{"bn": "এক্সক্লুসিভ", "en": "Exclusive"}',
     '{"bn": "আমাদের সবচেয়ে ব্যক্তিগত সেবা: বাড়তি সুবিধা আর পরিবারের পাশে একজন সিনিয়র পরামর্শদাতা।", "en": "Our most personal service, with advanced access and a senior adviser beside your family."}',
     '[{"bn": "সিনিয়র পরামর্শদাতার নেতৃত্বে খোঁজ", "en": "Search led by a senior adviser"},
       {"bn": "বিস্তারিত পটভূমি যাচাই", "en": "Extended background checks"},
       {"bn": "পরামর্শদাতার উপস্থিতিতে গোপন সাক্ষাৎ", "en": "Private meetings with your adviser present"},
       {"bn": "প্রবাসী পরিবারের মধ্যে খোঁজ", "en": "Search among families living abroad"}]')
 ) AS p(position, look, months, name, badge, summary, features);

ALTER TABLE matrimony.membership_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.membership_packages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.membership_packages
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

ALTER TABLE matrimony.client_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.client_packages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.client_packages
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.membership_packages TO matrimony_runtime;
GRANT UPDATE (position, look, name, badge, summary, features, includes_previous, duration_months, visible,
              updated_at, removed_at) ON matrimony.membership_packages TO matrimony_runtime;
GRANT SELECT, INSERT ON matrimony.client_packages TO matrimony_runtime;
GRANT UPDATE (starts_at, ends_at, ending_reminded_at, expired_reminded_at, ended_at, ended_by, end_reason)
    ON matrimony.client_packages TO matrimony_runtime;
