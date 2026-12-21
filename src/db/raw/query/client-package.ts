/**
 * Starts a client's waiting package (docs/features/membership-packages.md): its period begins at `$3` and ends that
 * many calendar months later (PostgreSQL keeps the day, or the month's last day). A package already started, ended or
 * with no current row is left alone. Used when the total fee is first set (payments) and when a package is given to a
 * client who already has a fee. $1 agency, $2 profile, $3 the start.
 */
export const startWaitingPackageSql = `UPDATE matrimony.client_packages
    SET starts_at = $3::timestamptz,
        ends_at = CASE WHEN duration_months IS NULL THEN NULL
                       ELSE $3::timestamptz + make_interval(months => duration_months) END
  WHERE agency_id = $1 AND profile_id = $2 AND ended_at IS NULL AND starts_at IS NULL`;
