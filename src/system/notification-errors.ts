/**
 * A notification delivery failure with an adapter-owned, fixed message and a short code. Provider response
 * bodies, request URLs and library error text can carry webhook secrets, bot tokens or SMTP credentials, so
 * they never become part of this message; it is safe to store in the Notification outbox, return to an
 * administrator and write to logs.
 */
export class NotificationDeliveryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'NotificationDeliveryError';
  }
}
