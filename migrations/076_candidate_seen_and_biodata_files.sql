-- Two member-experience gaps of 29 November 2026 (member UX spec, G4 and G5).
--
-- G5: when a member first opened a profile released to them, so the app can mark it "New" until then and count the
-- unseen ones in the Proposals badge. Set once by the member (POST /me/matches/{id}/seen); staff never set it.
ALTER TABLE matrimony.client_candidates ADD COLUMN seen_at timestamptz;
GRANT UPDATE (seen_at) ON matrimony.client_candidates TO matrimony_runtime;

-- G4: the biodata file may now be a photo or a Word document as well as a PDF. Families often have the biodata as a
-- printed sheet (photographed) or a .doc/.docx. profile_cvs.mime_type already exists (migration 018) but only allowed
-- PDF; existing files are all PDFs, so widening the check changes no row.
ALTER TABLE matrimony.profile_cvs
    DROP CONSTRAINT profile_cvs_mime_type_check,
    ADD CONSTRAINT profile_cvs_mime_type_check
        CHECK (mime_type IN (
            'application/pdf',
            'image/jpeg',
            'image/png',
            'application/msword',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ));
