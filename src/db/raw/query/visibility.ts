/** The member's visibility answer and the two settings it stands for ($1 agency, $2 profile). */
export const visibilityQueries = {
  read: `SELECT visibility_choice, website_hidden, photo_privacy FROM matrimony.member_profiles
 WHERE agency_id = $1 AND id = $2`,
  // $3 answer (or null), $4 website hidden, $5 photo privacy. The table's check keeps the three in agreement.
  // Written only when something changes: an update that writes the same values raises the profile's version
  // (migration 082), which would make a waiting review out of date.
  apply: `UPDATE matrimony.member_profiles
   SET visibility_choice = $3, website_hidden = $4, photo_privacy = $5
 WHERE agency_id = $1 AND id = $2
   AND (visibility_choice, website_hidden, photo_privacy) IS DISTINCT FROM ($3::smallint, $4::boolean, $5::text)`,
  // A hidden card also leaves the agency's showcase, as switching it off always did.
  leaveShowcase: `DELETE FROM matrimony.website_showcase WHERE agency_id = $1 AND profile_id = $2`,
};
