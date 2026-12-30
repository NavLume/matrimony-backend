import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  MAX_INVOICE_BYTES,
  MAX_RECEIVING_QR_BYTES,
  CLAIM_HEADER,
  MAX_CLAIM_HEADER_BYTES,
  claimInputSchema,
  confirmClaimSchema,
  officePaymentSchema,
  receivedPaymentSchema,
  reversePaymentSchema,
  rejectClaimSchema,
  agreementInputSchema,
  receivingBanksSchema,
  receivingWalletsSchema,
  deletePaymentSchema,
  paymentInputSchema,
  stageParamSchema,
  amountChangeSchema,
  voidInputSchema,
} from '../bo/payment.js';
import { paymentAskInputSchema, totalFeeInputSchema } from '../bo/payment-ask.js';
import { AppError } from '../exception/app-error.js';
import type { PaymentService, PaymentTarget } from '../service/payment-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const memberOnly = { roles: ['member' as const] };
const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const adminOnly = { roles: ['admin' as const] };
const clientParams = z.object({ profileId: z.uuid() });
const paymentParams = clientParams.extend({ paymentId: z.uuid() });
const stageParams = clientParams.extend({ stage: stageParamSchema });
const ownPaymentParams = z.object({ paymentId: z.uuid() });
const requestParams = z.object({ requestId: z.uuid() });
const claimParams = z.object({ claimId: z.uuid() });
const askParams = clientParams.extend({ askId: z.uuid() });

function claimFields(header: string | string[] | undefined): unknown {
  if (
    typeof header !== 'string' ||
    header.length > MAX_CLAIM_HEADER_BYTES ||
    !/^[A-Za-z0-9_-]+$/.test(header)
  )
    throw new AppError(400, 'CLAIM_FIELDS_INVALID');
  try {
    const bytes = Buffer.from(header, 'base64url');
    if (bytes.toString('base64url') !== header) throw new Error('Invalid encoding');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new AppError(400, 'CLAIM_FIELDS_INVALID');
  }
}

/** An invoice goes out with headers that keep a browser from running or guessing at anything in it. */
function sendInvoice(reply: FastifyReply, file: { bytes: Buffer; mime: string; name: string }) {
  return reply
    .header('content-type', file.mime)
    .header(
      'content-disposition',
      `inline; filename="invoice"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    )
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('cache-control', 'private, no-store')
    .send(file.bytes);
}

/**
 * Payments recorded in the office (see bo/payment.ts). Staff record them for the clients they look
 * after, a member reads their own ledger, and an admin cancels a mistaken payment. The invoice is the
 * request body (a PDF, JPG or PNG), like photos and CVs, whose parsers are already registered.
 */
export function registerPaymentController(
  app: FastifyInstance,
  payments: Pick<
    PaymentService,
    | 'ledger'
    | 'setAgreement'
    | 'setTotalFee'
    | 'createAsk'
    | 'changeAsk'
    | 'cancelAsk'
    | 'retiredPlanRoute'
    | 'getReceivingAccount'
    | 'saveReceivingBanks'
    | 'saveReceivingWallets'
    | 'saveReceivingQr'
    | 'receivingQrFile'
    | 'record'
    | 'attachInvoice'
    | 'invoiceFile'
    | 'voidPayment'
    | 'deletePayment'
    | 'changeAmount'
    | 'submitClaim'
    | 'claimReceiptFile'
    | 'pendingClaims'
    | 'pendingClaimCount'
    | 'decideClaim'
    | 'recordOfficePayment'
    | 'recordReceived'
    | 'reversePayment'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  const upload = { rateLimit: { max: 20, timeWindow: 60000 } };
  const submit = (
    req: FastifyRequest,
    reply: FastifyReply,
    requestId: string,
    target: PaymentTarget,
  ) => {
    if (req.body === undefined || req.body === null)
      throw new AppError(400, 'CLAIM_RECEIPT_REQUIRED');
    if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'CLAIM_RECEIPT_INVALID');
    const input = claimInputSchema.parse(claimFields(req.headers[CLAIM_HEADER]));
    reply.header('cache-control', 'private, no-store');
    return payments.submitClaim(
      actor(req),
      requestId,
      input,
      req.body,
      req.headers['content-type'] ?? '',
      req.id,
      target,
    );
  };
  const sendQr = async (reply: FastifyReply, requester: ProfileActor) =>
    sendInvoice(reply, {
      bytes: await payments.receivingQrFile(requester),
      mime: 'image/png',
      name: 'bangla-qr.png',
    });

  // ---- a member's own payments ------------------------------------------------------------
  app.get('/api/v1/me/payments', { config: memberOnly }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    return payments.ledger(actor(req), { kind: 'own' });
  });
  app.get('/api/v1/me/payments/receiving-account/qr', { config: memberOnly }, async (req, reply) =>
    sendQr(reply, actor(req)),
  );
  app.post(
    '/api/v1/me/payment-requests/:requestId/claims',
    { config: { ...memberOnly, ...upload }, bodyLimit: MAX_INVOICE_BYTES },
    async (req, reply) =>
      submit(req, reply, requestParams.parse(req.params).requestId, { kind: 'own' }),
  );
  app.get(
    '/api/v1/me/payment-claims/:claimId/receipt',
    { config: memberOnly },
    async (req, reply) =>
      sendInvoice(
        reply,
        await payments.claimReceiptFile(
          actor(req),
          { kind: 'own' },
          claimParams.parse(req.params).claimId,
        ),
      ),
  );

  const receiving = '/api/v1/admin/settings/receiving-account';
  const receivingQr = `${receiving}/qr`;
  app.get(receiving, { config: adminOnly }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    return payments.getReceivingAccount(actor(req));
  });
  app.put(`${receiving}/banks`, { config: adminOnly }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    return payments.saveReceivingBanks(
      actor(req),
      receivingBanksSchema.parse(req.body).banks,
      req.id,
    );
  });
  app.put(`${receiving}/wallets`, { config: adminOnly }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    return payments.saveReceivingWallets(
      actor(req),
      receivingWalletsSchema.parse(req.body),
      req.id,
    );
  });
  app.get(receivingQr, { config: adminOnly }, async (req, reply) => sendQr(reply, actor(req)));
  app.put(
    receivingQr,
    { config: { ...adminOnly, ...upload }, bodyLimit: MAX_RECEIVING_QR_BYTES },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'IMAGE_TYPE_UNSUPPORTED');
      await payments.saveReceivingQr(actor(req), req.body, req.id);
      return reply.code(204).send();
    },
  );
  app.delete(receivingQr, { config: adminOnly }, async (req, reply) => {
    await payments.saveReceivingQr(actor(req), null, req.id);
    return reply.code(204).send();
  });
  app.get('/api/v1/me/payments/:paymentId/invoice', { config: memberOnly }, async (req, reply) =>
    sendInvoice(
      reply,
      await payments.invoiceFile(
        actor(req),
        { kind: 'own' },
        ownPaymentParams.parse(req.params).paymentId,
      ),
    ),
  );

  // ---- staff, for the clients they look after ----------------------------------------------
  app.get('/api/v1/staff/payment-claims', { config: staffOnly }, async (req, reply) => {
    const { offset } = z
      .object({
        status: z.literal('pending').optional(),
        offset: z.coerce.number().int().min(0).max(2147483647).default(0),
      })
      .strict()
      .parse(req.query);
    reply.header('cache-control', 'private, no-store');
    return payments.pendingClaims(actor(req), offset);
  });
  app.get('/api/v1/staff/payment-claims/count', { config: staffOnly }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    return payments.pendingClaimCount(actor(req));
  });
  app.post('/api/v1/staff/payment-claims/:claimId/confirm', { config: staffOnly }, async (req) =>
    payments.decideClaim(
      actor(req),
      claimParams.parse(req.params).claimId,
      { kind: 'confirm', ...confirmClaimSchema.parse(req.body) },
      req.id,
    ),
  );
  app.post(
    '/api/v1/staff/clients/:profileId/payment-requests/:requestId/office-payment',
    { config: staffOnly },
    async (req) => {
      const { profileId, requestId } = clientParams.extend(requestParams.shape).parse(req.params);
      return payments.recordOfficePayment(
        actor(req),
        profileId,
        requestId,
        officePaymentSchema.parse(req.body),
        req.id,
      );
    },
  );
  app.post(
    '/api/v1/staff/clients/:profileId/received-payments',
    { config: staffOnly },
    async (req) =>
      payments.recordReceived(
        actor(req),
        clientParams.parse(req.params).profileId,
        receivedPaymentSchema.parse(req.body),
        req.id,
      ),
  );
  app.post(
    '/api/v1/staff/clients/:profileId/payments/:paymentId/reverse',
    { config: staffOnly },
    async (req) => {
      const { profileId, paymentId } = paymentParams.parse(req.params);
      return payments.reversePayment(
        actor(req),
        profileId,
        paymentId,
        reversePaymentSchema.parse(req.body),
        req.id,
      );
    },
  );
  app.post('/api/v1/staff/payment-claims/:claimId/reject', { config: staffOnly }, async (req) =>
    payments.decideClaim(
      actor(req),
      claimParams.parse(req.params).claimId,
      { kind: 'reject', ...rejectClaimSchema.parse(req.body) },
      req.id,
    ),
  );
  app.post(
    '/api/v1/staff/clients/:profileId/payment-requests/:requestId/claims',
    { config: { ...staffOnly, ...upload }, bodyLimit: MAX_INVOICE_BYTES },
    async (req, reply) => {
      const { profileId, requestId } = clientParams.extend(requestParams.shape).parse(req.params);
      return submit(req, reply, requestId, { kind: 'client', profileId });
    },
  );
  app.get(
    '/api/v1/staff/clients/:profileId/payment-claims/:claimId/receipt',
    { config: staffOnly },
    async (req, reply) => {
      const { profileId, claimId } = clientParams.merge(claimParams).parse(req.params);
      return sendInvoice(
        reply,
        await payments.claimReceiptFile(actor(req), { kind: 'client', profileId }, claimId),
      );
    },
  );
  app.get('/api/v1/staff/clients/:profileId/payments', { config: staffOnly }, async (req) =>
    payments.ledger(actor(req), {
      kind: 'client',
      profileId: clientParams.parse(req.params).profileId,
    }),
  );

  // "Ask as you go" (18 December 2026): the total fee on its own, then one payment asked for at a time.
  app.put('/api/v1/staff/clients/:profileId/total-fee', { config: staffOnly }, async (req) =>
    payments.setTotalFee(
      actor(req),
      clientParams.parse(req.params).profileId,
      totalFeeInputSchema.parse(req.body),
      req.id,
    ),
  );
  app.post(
    '/api/v1/staff/clients/:profileId/payment-asks',
    { config: staffOnly },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await payments.createAsk(
            actor(req),
            clientParams.parse(req.params).profileId,
            paymentAskInputSchema.parse(req.body),
            req.id,
          ),
        ),
  );
  app.put(
    '/api/v1/staff/clients/:profileId/payment-asks/:askId',
    { config: staffOnly },
    async (req) => {
      const params = askParams.parse(req.params);
      return payments.changeAsk(
        actor(req),
        params.profileId,
        params.askId,
        paymentAskInputSchema.parse(req.body),
        req.id,
      );
    },
  );
  app.post(
    '/api/v1/staff/clients/:profileId/payment-asks/:askId/cancel',
    { config: staffOnly },
    async (req) => {
      const params = askParams.parse(req.params);
      return payments.cancelAsk(actor(req), params.profileId, params.askId, req.id);
    },
  );

  // Retired by "ask as you go": refused with 409 USE_PAYMENT_ASKS (the older agent app still calls them).
  for (const [method, url] of [
    ['PUT', '/api/v1/staff/clients/:profileId/fee-plan'],
    ['PUT', '/api/v1/staff/clients/:profileId/instalments'],
    ['POST', '/api/v1/staff/clients/:profileId/instalments/:instalmentId/open'],
  ] as const)
    app.route({
      method,
      url,
      config: staffOnly,
      handler: async (req) => {
        clientParams.passthrough().parse(req.params);
        return payments.retiredPlanRoute(actor(req));
      },
    });

  app.put(
    '/api/v1/staff/clients/:profileId/agreements/:stage',
    { config: staffOnly },
    async (req) => {
      const params = stageParams.parse(req.params);
      return payments.setAgreement(
        actor(req),
        params.profileId,
        params.stage,
        agreementInputSchema.parse(req.body).amount,
        req.id,
      );
    },
  );

  app.post(
    '/api/v1/staff/clients/:profileId/payments',
    { config: { ...staffOnly, rateLimit: { max: 60, timeWindow: 60000 } } },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await payments.record(
            actor(req),
            clientParams.parse(req.params).profileId,
            paymentInputSchema.parse(req.body),
            req.id,
          ),
        ),
  );

  app.put(
    '/api/v1/staff/clients/:profileId/payments/:paymentId/invoice',
    { config: { ...staffOnly, ...upload }, bodyLimit: MAX_INVOICE_BYTES },
    async (req) => {
      const params = paymentParams.parse(req.params);
      if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE');
      const name = req.headers['x-file-name'];
      return payments.attachInvoice(
        actor(req),
        params.profileId,
        params.paymentId,
        req.body,
        String(req.headers['content-type'] ?? ''),
        typeof name === 'string' ? name : undefined,
        req.id,
      );
    },
  );

  app.get(
    '/api/v1/staff/clients/:profileId/payments/:paymentId/invoice',
    { config: staffOnly },
    async (req, reply) => {
      const params = paymentParams.parse(req.params);
      return sendInvoice(
        reply,
        await payments.invoiceFile(
          actor(req),
          { kind: 'client', profileId: params.profileId },
          params.paymentId,
        ),
      );
    },
  );

  app.post(
    '/api/v1/staff/clients/:profileId/payments/:paymentId/void',
    { config: adminOnly },
    async (req) => {
      const params = paymentParams.parse(req.params);
      return payments.voidPayment(
        actor(req),
        params.profileId,
        params.paymentId,
        voidInputSchema.parse(req.body).reason,
        req.id,
      );
    },
  );

  app.post(
    '/api/v1/staff/clients/:profileId/payments/:paymentId/delete',
    { config: adminOnly },
    async (req) => {
      const params = paymentParams.parse(req.params);
      return payments.deletePayment(
        actor(req),
        params.profileId,
        params.paymentId,
        deletePaymentSchema.parse(req.body).reason,
        req.id,
      );
    },
  );

  app.put(
    '/api/v1/staff/clients/:profileId/payments/:paymentId/amount',
    { config: adminOnly },
    async (req) => {
      const params = paymentParams.parse(req.params);
      return payments.changeAmount(
        actor(req),
        params.profileId,
        params.paymentId,
        amountChangeSchema.parse(req.body),
        req.id,
      );
    },
  );
}
