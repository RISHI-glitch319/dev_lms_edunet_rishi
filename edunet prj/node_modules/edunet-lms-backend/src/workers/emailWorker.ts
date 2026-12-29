import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env.js";
import { getDb } from "../db/pool.js";
import type { EmailStatus } from "../types/domain.js";

export interface EmailSendResult {
  status: Exclude<EmailStatus, "PENDING">;
  error?: string;
}

interface TempPasswordJob {
  kind: "temp_password";
  userId: number;
  email: string;
  fullName: string;
  temporaryPassword: string;
  isResend: boolean;
  batchCode?: string;
  attemptToken?: number;
}

interface PasswordResetJob {
  kind: "password_reset";
  userId: number;
  email: string;
  fullName: string;
  resetUrl: string;
}

type EmailJob = TempPasswordJob | PasswordResetJob;

const SMTP_TIMEOUT_MS = 10_000;

const parseEmailAddress = (raw: string): { name?: string; email: string } => {
  const cleaned = raw.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
  const match = /^\s*(?:"?([^"<]+?)"?\s*)?<([^<>@\s]+@[^<>@\s]+)>\s*$/.exec(cleaned);
  if (match) {
    return {
      ...(match[1]?.trim() ? { name: match[1].trim() } : {}),
      email: match[2].trim(),
    };
  }
  return { email: cleaned };
};

let transporter: Transporter | null = null;
const getTransporter = (): Transporter | null => {
  if (env.EMAIL_TRANSPORT !== "smtp" || !env.SMTP_HOST) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: SMTP_TIMEOUT_MS,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    });
  }
  return transporter;
};

const shouldSimulateFailure = (email: string): boolean => {
  if (!env.SIMULATE_FAIL_DOMAINS.length) return false;
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  return env.SIMULATE_FAIL_DOMAINS.includes(domain);
};

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export const buildUserInvitationEmail = (
  params: {
    fullName: string;
    email: string;
    temporaryPassword: string;
    isResend: boolean;
    batchCode?: string;
    loginUrl?: string;
    appName?: string;
  },
): { subject: string; text: string; html: string } => {
  const appName = params.appName ?? "Edunet Unified LMS";
  const loginUrl = params.loginUrl ?? `${env.APP_BASE_URL}/login`;
  const subject = params.isResend
    ? `Your new ${appName} temporary password`
    : `Welcome to ${appName} — Account Credentials`;

  const intro = params.isResend
    ? `An administrator has generated a new temporary password for your ${appName} account. Your previous password is no longer valid.`
    : `Your ${appName} account has been created.`;

  const batchText = params.batchCode ? `Batch: ${params.batchCode}\n` : "";
  const text = [
    `Hello ${params.fullName},`,
    "",
    intro,
    "",
    `${batchText}Sign in at: ${loginUrl}`,
    `Email: ${params.email}`,
    `Temporary password: ${params.temporaryPassword}`,
    "",
    "For security, you will be required to change this temporary password on your first sign in.",
    "",
    "Regards,",
    appName,
  ].join("\n");

  const safeAppName = escapeHtml(appName);
  const safeName = escapeHtml(params.fullName);
  const safeEmail = escapeHtml(params.email);
  const safeTempPassword = escapeHtml(params.temporaryPassword);
  const safeLoginUrl = escapeHtml(loginUrl);
  const batchHtml = params.batchCode
    ? `<p style="margin:0 0 8px 0;font-size:14px;color:#2d3748;"><strong>Batch:</strong> ${escapeHtml(params.batchCode)}</p>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#edf2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#4a5568;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#edf2f7;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:570px;background-color:#ffffff;border-radius:4px;box-shadow:0 1px 3px rgba(0,0,0,0.06);">
          <tr>
            <td style="padding:36px 40px;">
              <h1 style="margin:0 0 18px 0;font-size:20px;font-weight:700;color:#2d3748;">Hello ${safeName},</h1>
              <p style="margin:0 0 18px 0;font-size:15px;line-height:1.6;color:#4a5568;">${escapeHtml(intro)}</p>
              <div style="margin:0 0 24px 0;padding:16px;background-color:#f7fafc;border:1px solid #e2e8f0;border-radius:4px;">
                ${batchHtml}
                <p style="margin:0 0 8px 0;font-size:14px;color:#2d3748;"><strong>Email:</strong> ${safeEmail}</p>
                <p style="margin:0;font-size:14px;color:#2d3748;"><strong>Temporary password:</strong> <code>${safeTempPassword}</code></p>
              </div>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px 0;">
                <tr>
                  <td align="center">
                    <a href="${safeLoginUrl}" target="_blank" rel="noopener noreferrer"
                       style="display:inline-block;padding:12px 24px;background-color:#2d3748;border-radius:4px;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;">
                      Sign in to ${safeAppName}
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#4a5568;">
                For security, you will be required to change this temporary password on your first sign in.
              </p>
              <p style="margin:0;font-size:15px;line-height:1.6;color:#4a5568;">
                Regards,<br />${safeAppName}
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
};

export const buildPasswordResetEmail = (
  resetUrl: string,
  expiresMinutes: number,
  appName = "Edunet Unified LMS",
): { subject: string; text: string; html: string } => {
  const safeUrl = escapeHtml(resetUrl);
  const safeAppName = escapeHtml(appName);

  const text = [
    "Hello!",
    "",
    "You are receiving this email because we received a password reset request for your account.",
    "",
    `Reset Password: ${resetUrl}`,
    "",
    `This password reset link will expire in ${expiresMinutes} minutes.`,
    "",
    "If you did not request a password reset, no further action is required.",
    "",
    "Regards,",
    appName,
    "",
    "---",
    `If you're having trouble clicking the "Reset Password" button, copy and paste the URL below into your web browser: ${resetUrl}`,
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Reset Password</title>
</head>
<body style="margin:0;padding:0;background-color:#edf2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#4a5568;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#edf2f7;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:570px;background-color:#ffffff;border-radius:4px;box-shadow:0 1px 3px rgba(0,0,0,0.06);">
          <tr>
            <td style="padding:36px 40px;">
              <h1 style="margin:0 0 18px 0;font-size:20px;font-weight:700;color:#2d3748;">Hello!</h1>
              <p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#4a5568;">
                You are receiving this email because we received a password reset request for your account.
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px 0;">
                <tr>
                  <td align="center">
                    <a href="${safeUrl}" target="_blank" rel="noopener noreferrer"
                       style="display:inline-block;padding:12px 24px;background-color:#2d3748;border-radius:4px;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;">
                      Reset Password
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 16px 0;font-size:15px;line-height:1.6;color:#4a5568;">
                This password reset link will expire in ${expiresMinutes} minutes.
              </p>
              <p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#4a5568;">
                If you did not request a password reset, no further action is required.
              </p>
              <p style="margin:0 0 28px 0;font-size:15px;line-height:1.6;color:#4a5568;">
                Regards,<br />${safeAppName}
              </p>
              <hr style="border:none;border-top:1px solid #e8e5ef;margin:0 0 20px 0;" />
              <p style="margin:0;font-size:13px;line-height:1.6;color:#718096;word-break:break-all;">
                If you're having trouble clicking the &ldquo;Reset Password&rdquo; button, copy and paste the URL below into your web browser:
                <a href="${safeUrl}" style="color:#3869d4;text-decoration:underline;">${safeUrl}</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject: "Reset Password Notification", text, html };
};

class EmailWorker {
  // shortcut: in-memory queue loses pending jobs on restart; move to a DB outbox or Redis/BullMQ before multi-instance production.
  private queue: EmailJob[] = [];
  private processing = false;
  private attemptCounter = 0;
  private latestAttemptByUser = new Map<number, number>();
  private listeners: Array<(event: { kind: EmailJob["kind"]; userId: number; status: EmailStatus }) => void> = [];

  /** Registers a new invitation attempt for a user so older delayed attempts cannot overwrite newer statuses. */
  beginAttempt(userId: number): number {
    this.attemptCounter += 1;
    this.latestAttemptByUser.set(userId, this.attemptCounter);
    return this.attemptCounter;
  }

  private isLatestAttempt(userId: number, token: number): boolean {
    return this.latestAttemptByUser.get(userId) === token;
  }

  /** Delivers a single message without ever logging plain-text passwords or tokens. */
  private async deliver(to: string, subject: string, text: string, html?: string): Promise<EmailSendResult> {
    if (shouldSimulateFailure(to)) {
      return { status: "FAILED", error: "Simulated delivery failure for configured domain." };
    }

    if (env.EMAIL_TRANSPORT === "mock") {
      // Safe mock transport for local dev / tests (no secret logged!)
      return { status: "SENT" };
    }

    if (env.EMAIL_TRANSPORT === "brevo") {
      return this.deliverViaBrevo(to, subject, text, html);
    }

    if (env.EMAIL_TRANSPORT === "resend") {
      return this.deliverViaResend(to, subject, text, html);
    }

    const smtp = getTransporter();
    if (!smtp) {
      return { status: "FAILED", error: "SMTP transport selected but SMTP_HOST is not configured." };
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        smtp.sendMail({ from: env.EMAIL_FROM, to, subject, text, ...(html ? { html } : {}) }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("SMTP delivery timed out.")), SMTP_TIMEOUT_MS + 2_000);
        }),
      ]);
      return { status: "SENT" };
    } catch (err) {
      const reason = err instanceof Error ? err.message : "SMTP delivery failed.";
      if (env.NODE_ENV !== "test") {
        console.error(`[EmailWorker] Failed to send email to ${to}: ${reason}`);
      }
      return { status: "FAILED", error: reason };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async deliverViaBrevo(to: string, subject: string, text: string, html?: string): Promise<EmailSendResult> {
    const apiKey = env.BREVO_API_KEY.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
    if (!apiKey) {
      if (env.NODE_ENV !== "test") {
        console.error("[EmailWorker] Brevo transport selected but BREVO_API_KEY is empty.");
      }
      return { status: "FAILED", error: "Brevo transport selected but BREVO_API_KEY is not configured." };
    }
    if (apiKey.startsWith("xsmtpsib-")) {
      const msg = "BREVO_API_KEY is an SMTP key (xsmtpsib-...). Generate a REST API key (xkeysib-...) under Brevo -> SMTP & API -> API Keys.";
      if (env.NODE_ENV !== "test") {
        console.error(`[EmailWorker] ${msg}`);
      }
      return { status: "FAILED", error: msg };
    }
    const sender = parseEmailAddress(env.EMAIL_FROM);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SMTP_TIMEOUT_MS);
    try {
      const res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          sender,
          to: [{ email: to }],
          subject,
          textContent: text,
          ...(html ? { htmlContent: html } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text();
        const reason = `Brevo API error (${res.status}): ${errText}`;
        if (env.NODE_ENV !== "test") {
          console.error(`[EmailWorker] Failed to send email to ${to}: ${reason}`);
        }
        return { status: "FAILED", error: reason };
      }
      return { status: "SENT" };
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Brevo delivery failed.";
      if (env.NODE_ENV !== "test") {
        console.error(`[EmailWorker] Failed to send email to ${to}: ${reason}`);
      }
      return { status: "FAILED", error: reason };
    } finally {
      clearTimeout(timer);
    }
  }

  private async deliverViaResend(to: string, subject: string, text: string, html?: string): Promise<EmailSendResult> {
    const apiKey = env.RESEND_API_KEY.trim();
    if (!apiKey) {
      return { status: "FAILED", error: "Resend transport selected but RESEND_API_KEY is not configured." };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SMTP_TIMEOUT_MS);
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM,
          to: [to],
          subject,
          text,
          ...(html ? { html } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text();
        const reason = `Resend API error (${res.status}): ${errText}`;
        if (env.NODE_ENV !== "test") {
          console.error(`[EmailWorker] Failed to send email to ${to}: ${reason}`);
        }
        return { status: "FAILED", error: reason };
      }
      return { status: "SENT" };
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Resend delivery failed.";
      if (env.NODE_ENV !== "test") {
        console.error(`[EmailWorker] Failed to send email to ${to}: ${reason}`);
      }
      return { status: "FAILED", error: reason };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Updates only `email_status` (and `updated_at`) for the target user without touching other fields. */
  async updateEmailStatus(userId: number, status: EmailStatus): Promise<void> {
    await getDb().query(
      `UPDATE users SET email_status = $1, updated_at = NOW() WHERE id = $2`,
      [status, userId],
    );
  }

  /** Sends a temporary password synchronously (used by Create User & Resend Invite). */
  async sendTempPasswordNow(job: Omit<TempPasswordJob, "kind">): Promise<EmailSendResult> {
    const attemptToken = job.attemptToken ?? this.beginAttempt(job.userId);
    if (!this.isLatestAttempt(job.userId, attemptToken)) {
      return { status: "FAILED", error: "Superseded by a newer invitation attempt." };
    }

    const message = buildUserInvitationEmail({
      fullName: job.fullName,
      email: job.email,
      temporaryPassword: job.temporaryPassword,
      isResend: job.isResend,
      batchCode: job.batchCode,
    });

    const result = await this.deliver(job.email, message.subject, message.text, message.html);
    if (!this.isLatestAttempt(job.userId, attemptToken)) {
      return result;
    }
    await this.updateEmailStatus(job.userId, result.status);
    this.notify({ kind: "temp_password", userId: job.userId, status: result.status });
    return result;
  }

  /** Queues a temporary password email off the request thread (used during CSV import & bulk create). */
  enqueueTempPassword(job: Omit<TempPasswordJob, "kind">): void {
    const attemptToken = job.attemptToken ?? this.beginAttempt(job.userId);
    this.queue.push({ kind: "temp_password", ...job, attemptToken });
    this.scheduleDrain();
  }

  /** Queues a password reset link email off the request thread. */
  enqueuePasswordReset(job: Omit<PasswordResetJob, "kind">): void {
    this.queue.push({ kind: "password_reset", ...job });
    this.scheduleDrain();
  }

  /** Waits until all currently queued jobs finish (useful for graceful shutdown and tests). */
  async flush(): Promise<void> {
    while (this.processing || this.queue.length > 0) {
      if (!this.processing && this.queue.length > 0) {
        await this.drain();
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  onProcessed(fn: (event: { kind: EmailJob["kind"]; userId: number; status: EmailStatus }) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private notify(event: { kind: EmailJob["kind"]; userId: number; status: EmailStatus }): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  }

  private scheduleDrain(): void {
    if (this.processing) return;
    setImmediate(() => {
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        try {
          if (job.kind === "temp_password") {
            await this.sendTempPasswordNow(job);
          } else {
            const message = buildPasswordResetEmail(
              job.resetUrl,
              env.PASSWORD_RESET_TTL_MINUTES,
            );
            const result = await this.deliver(
              job.email,
              message.subject,
              message.text,
              message.html,
            );
            if (env.NODE_ENV === "development") {
              // Single-use expiring link (never a password) so local dev can test without SMTP.
              console.info(`[Dev Email] To: ${job.email} | Reset link: ${job.resetUrl}`);
            }
            this.notify({ kind: "password_reset", userId: job.userId, status: result.status });
          }
        } catch (err) {
          if (
            job.kind === "temp_password" &&
            (job.attemptToken === undefined || this.isLatestAttempt(job.userId, job.attemptToken))
          ) {
            try {
              await this.updateEmailStatus(job.userId, "FAILED");
              this.notify({ kind: "temp_password", userId: job.userId, status: "FAILED" });
            } catch {
              // ignore secondary status-update failure
            }
          }
          if (env.NODE_ENV !== "test") {
            console.error(`EmailWorker failed processing ${job.kind} for user #${job.userId}:`, (err as Error).message);
          }
        }
      }
    } finally {
      this.processing = false;
    }
  }
}

export const emailWorker = new EmailWorker();
