import type { CodeOutcome, ConsultationCodeInput, ConsultationInput } from '../bo/consultation.js';
import { AppError } from '../exception/app-error.js';
import type { ConsultationService } from '../service/consultation-service.js';
import type { LeadEmailCodes } from './lead-email-codes.js';
import type { PhoneAuthProcess, PhoneContext } from './phone-auth-process.js';

/** Bangladesh proves the mobile number by a text message; anywhere else proves the email (no text is sent abroad). */
const byEmail = (input: { country: string }) => input.country !== 'BD';

/**
 * A code that could not be sent: the text or email service failed, or the number is one no text may go to. The
 * enquiry is then saved unverified instead, so the visitor is never left without a way forward.
 */
const SEND_FAILURES = new Set([
  'SMS_UNAVAILABLE',
  'EMAIL_UNAVAILABLE',
  'EMAIL_NOT_CONFIGURED',
  'PHONE_COUNTRY_NOT_SUPPORTED',
]);

/**
 * Talk to an adviser across its resources: the code (Redis, sent by text message through the phone process, or by
 * email for a visitor abroad) and the enquiry (PostgreSQL). The code is checked and used up first; only then is the
 * enquiry saved and the agency's numbers returned. If saving fails after the code was used, the visitor asks for a new
 * code: nothing is shown without a record, which is the rule that matters.
 *
 * Whether there is a code step at all depends on the text-message service (owner, 19 December 2026): with no SMS
 * provider set up (`phone` undefined) the form saves the enquiry at once, unverified, and answers with the numbers.
 */
export class ConsultationProcess {
  constructor(
    private readonly consultations: Pick<
      ConsultationService,
      'start' | 'codeAsked' | 'requestUnverified'
    >,
    private readonly phone: Pick<PhoneAuthProcess, 'sendLeadCode' | 'checkLeadCode'> | undefined,
    private readonly emailCodes?: Pick<LeadEmailCodes, 'send' | 'check'>,
  ) {}

  /**
   * The form. With codes on: the enquiry is saved first (so the lead is kept even when the code then fails or is
   * refused, or is never typed) and the code is sent; when it cannot be sent, the enquiry is kept unverified and the
   * numbers are returned instead. With codes off: the enquiry is saved unverified and the numbers are returned.
   * Without a name (an older page) nothing can be saved, so only the code is sent.
   */
  async sendCode(
    context: PhoneContext,
    input: ConsultationCodeInput,
    ownHost: string | null,
  ): Promise<CodeOutcome> {
    const { locale, name, ...details } = input;
    if (byEmail(input) && !input.email) throw emailRequired();
    const saveNow = async () => ({
      status: 'saved' as const,
      ...(await this.consultations.requestUnverified(
        context.agencyId,
        { ...details, name: name! },
        ownHost,
      )),
    });
    if (!this.phone) {
      if (!name) throw new AppError(404, 'PHONE_NOT_CONFIGURED');
      return saveNow();
    }
    if (name) await this.consultations.codeAsked(context.agencyId, { ...details, name }, ownHost);
    try {
      const sent = byEmail(input)
        ? await this.sendEmail(context, input.email!, locale)
        : await this.phone.sendLeadCode(context, input.phone, locale);
      return { status: 'code_sent', ...sent };
    } catch (error) {
      if (name && error instanceof AppError && SEND_FAILURES.has(error.code)) return saveNow();
      throw error;
    }
  }

  private sendEmail(context: PhoneContext, email: string, locale: 'bn' | 'en') {
    if (!this.emailCodes) throw new AppError(404, 'EMAIL_NOT_CONFIGURED');
    return this.emailCodes.send(context, email, locale);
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
