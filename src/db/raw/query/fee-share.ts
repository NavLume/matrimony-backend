/**
 * SQL for how much of a client's confirmed money counts toward one fee: what staff placed there
 * (matrimony.payment_allocations), and for a payment nobody placed, the instalment it was asked for. The same rule as
 * `shareOf` in the payment service.
 */
export const paidToward = (
  stage: 'registration' | 'success',
  agency: string,
  profile: string,
): string => {
  const column = stage === 'registration' ? 'to_registration' : 'to_success';
  return `(SELECT coalesce(sum(LEAST(COALESCE(sa.${column}, CASE WHEN sp.stage = '${stage}' THEN sp.amount ELSE 0 END), sp.amount)), 0)
        FROM matrimony.client_payments sp
        LEFT JOIN matrimony.payment_allocations sa ON (sa.agency_id, sa.payment_id) = (sp.agency_id, sp.id)
       WHERE sp.agency_id = ${agency} AND sp.profile_id = ${profile} AND sp.voided_at IS NULL)`;
};
