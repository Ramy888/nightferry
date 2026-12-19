import { RuleViolationError } from "./support.ts";

// `DataRejected`: the event's own schema, or a subscribing consumer's, refused the data.
export const EventRejectionReason = {
  InvalidEvent: "invalid_event",
  DataTooLarge: "data_too_large",
  DataRejected: "data_rejected"
} as const;
export type EventRejectionReason = (typeof EventRejectionReason)[keyof typeof EventRejectionReason];

// A bug at the emit site, never something a user sent. The emitter reports the reason and type itself.
export class EventRejectedError extends RuleViolationError {
  readonly reason: EventRejectionReason;

  readonly eventType: string;

  constructor(reason: EventRejectionReason, eventType: string, message: string) {
    super({ message });
    this.reason = reason;
    this.eventType = eventType;
  }
}
