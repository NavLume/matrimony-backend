import { z } from 'zod';
import type {
  ConsultationCodeInput,
  ConsultationInput,
  WhatsappEnquiryInput,
} from '../bo/consultation.js';
import type { ThrottleRepository } from '../cache/repository/throttle-repository.js';
import type { SecretBox } from '../security/secret-box.js';
import { AppError } from '../exception/app-error.js';
import type { ConsultationService } from '../service/consultation-service.js';
import type { LeadEmailCodes } from './lead-email-codes.js';
import type { PhoneAuthProcess, PhoneContext } from './phone-auth-process.js';

/** Bangladesh proves the mobile number by a text message; anywhere else proves the email (no text is sent abroad). */
const byEmail = (input: { country: string }) => input.country !== 'BD';
const whatsappTicketSchema = z.object({ leadId: z.uuid().nullable(), expiresAt: z.number() });

/**
 * Talk to an adviser across its resources: the code (Redis, sent by text message through the phone process, or by
 * email for a visitor abroad) and the enquiry (PostgreSQL). The code is checked and used up first; only then is the
 * enquiry saved and the branch number returned. If saving fails after the code was used, the visitor asks for a new
 * code: nothing is shown without a record, which is the rule that matters.
 */
export class ConsultationProcess {
  constructor(
    private readonly consultations: Pick<ConsultationService, 'start' | 'codeAsked'>,
    private readonly phone: Pick<PhoneAuthProcess, 'sendLeadCode' | 'checkLeadCode'> | undefined,
    private readonly emailCodes?: Pick<LeadEmailCodes, 'send' | 'check'>,
    private readonly whatsapp?: {
      throttle: Pick<ThrottleRepository, 'hit'>;
      box: Pick<SecretBox, 'mac' | 'seal' | 'open'>;
      service: Pick<ConsultationService, 'requestWhatsapp' | 'whatsappOpened'>;
    },
  ) {}

  async requestWhatsapp(agencyId: string, input: WhatsappEnquiryInput, ownHost: string | null) {
    const { throttle, box, service } = this.whatsappSupport();
    const phoneKey = box.mac(`consultation-whatsapp:${agencyId}:${input.phone}`);
    const hits = await throttle.hit(`lead-whatsapp:${phoneKey}`, 3600);
    if (hits.count > 5)
      throw new AppError(429, 'CODE_RATE_LIMITED', { retryAfter: hits.retryAfter });
    const result = await service.requestWhatsapp(agencyId, input, ownHost);
    if ('status' in result) return result;
    const { leadId, ...reply } = result;
    const payload = { leadId, expiresAt: Date.now() + 24 * 60 * 60 * 1000 };
    // Pad both outcomes to the same length before encrypting so a dummy ticket is indistinguishable.
    const ticket = box.seal(
      JSON.stringify(payload).padEnd(100),
      `wa-open:${agencyId}:${reply.reference}`,
    );
    return { ...reply, ticket };
  }

  async whatsappOpened(agencyId: string, input: { reference: string; ticket: string }) {
    const { box, service } = this.whatsappSupport();
    let payload: z.infer<typeof whatsappTicketSchema>;
    try {
      payload = whatsappTicketSchema.parse(
        JSON.parse(box.open(input.ticket, `wa-open:${agencyId}:${input.reference}`)),
      );
      if (payload.expiresAt < Date.now()) throw new Error('expired');
    } catch {
      throw new AppError(404, 'NOT_FOUND');
    }
    await service.whatsappOpened(agencyId, payload.leadId);
  }

  private whatsappSupport() {
    if (!this.whatsapp) throw new AppError(404, 'NOT_FOUND');
    return this.whatsapp;
  }

  /**
   * Sends the code. Unlike the showcase's, this works whatever the agency switched on: it is the main way in.
   * With the visitor's name, the enquiry is saved first, so the lead is kept even when the code then fails or is
   * refused (too many codes) or is never typed.
   */
  async sendCode(context: PhoneContext, input: ConsultationCodeInput, ownHost: string | null) {
    const { locale, name, ...details } = input;
    if (byEmail(input) && !input.email) throw emailRequired();
    const reply = name
      ? await this.consultations.codeAsked(context.agencyId, { ...details, name }, ownHost)
      : undefined;
    if (byEmail(input)) {
      if (!this.emailCodes) throw new AppError(404, 'EMAIL_NOT_CONFIGURED');
      return { ...(await this.emailCodes.send(context, input.email!, locale)), ...reply };
    }
    if (!this.phone) throw new AppError(404, 'PHONE_NOT_CONFIGURED');
    return { ...(await this.phone.sendLeadCode(context, input.phone, locale)), ...reply };
  }

  async submit(agencyId: string, input: ConsultationInput, ownHost: string | null) {
    if (byEmail(input)) {
      if (!input.email) throw emailRequired();
      if (!this.emailCodes) throw new AppError(404, 'EMAIL_NOT_CONFIGURED');
      await this.emailCodes.check(agencyId, input.email, input.code);
    } else {
      if (!this.phone) throw new AppError(404, 'PHONE_NOT_CONFIGURED');
      await this.phone.checkLeadCode(agencyId, input.phone, input.code);
    }
    return this.consultations.start(
      agencyId,
      {
        name: input.name,
        phone: input.phone,
        office: input.office,
        ref: input.ref,
        intent: input.intent,
        origin: input.origin,
        heardFrom: input.heardFrom,
        email: input.email,
        country: input.country,
        whatsapp: input.whatsapp,
      },
      ownHost,
      byEmail(input) ? 'email' : 'phone',
    );
  }
}

const emailRequired = () =>
  new AppError(400, 'INVALID_REQUEST', { fields: [{ path: 'email', code: 'required' }] });
