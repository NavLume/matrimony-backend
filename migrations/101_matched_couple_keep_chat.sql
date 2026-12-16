-- A matched couple keep each other (owner, 16 December 2026): after a match both profiles leave every list, but
-- the two people still see each other's profile, shared contact and chat. The hourly job that ends chats of
-- unavailable profiles now leaves alone a chat whose proposal is a standing match (recorded, not undone) while both
-- profiles are matched. Everything else is as in migration 032.

CREATE OR REPLACE FUNCTION matrimony.end_unavailable_chats(p_agency uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = matrimony, public AS $$
DECLARE n integer;
BEGIN
  IF p_agency IS DISTINCT FROM current_agency_id() THEN RAISE EXCEPTION 'wrong agency'; END IF;
  UPDATE chat_conversations c
     SET status = 'ended', end_reason = 'profile_unavailable', ended_at = now()
   WHERE c.agency_id = p_agency AND c.status <> 'ended'
     AND EXISTS (SELECT 1 FROM member_profiles p
                  WHERE p.agency_id = c.agency_id AND p.id IN (c.profile_a, c.profile_b)
                    AND p.status <> 'active')
     AND NOT (
       EXISTS (SELECT 1 FROM couple_matches k
                WHERE k.agency_id = c.agency_id AND k.interest_id = c.interest_id AND k.undone_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM member_profiles p
                        WHERE p.agency_id = c.agency_id AND p.id IN (c.profile_a, c.profile_b)
                          AND p.status <> 'matched'));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;
