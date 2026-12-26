import { Injectable, Logger } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';

/**
 * SMTP mailer. Configure in .env:
 *   SMTP_HOST, SMTP_PORT (587 or 465), SMTP_USER, SMTP_PASS, MAIL_FROM ("Mana Family Mart <orders@yourdomain>")
 * Gmail works with an App Password (smtp.gmail.com, 465). If SMTP is not configured, emails are skipped and logged.
 */
@Injectable()
export class MailService {
  private log = new Logger('Mail');
  private transporter: Transporter | null = null;

  constructor() {
    const host = process.env.SMTP_HOST;
    if (!host) {
      this.log.warn('SMTP_HOST not set – emails (invoices) will be skipped');
      return;
    }
    const port = Number(process.env.SMTP_PORT || 587);
    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }

  get configured() {
    return !!this.transporter;
  }

  /** Returns true when sent. Never throws – a mail failure must not break an order. */
  async send(to: string, subject: string, html: string, text?: string): Promise<boolean> {
    if (!this.transporter) return false;
    try {
      await this.transporter.sendMail({
        from: process.env.MAIL_FROM || process.env.SMTP_USER,
        to,
        subject,
        html,
        text,
      });
      return true;
    } catch (e) {
      this.log.error(`Failed to send "${subject}" to ${to}: ${(e as Error).message}`);
      return false;
    }
  }
}
