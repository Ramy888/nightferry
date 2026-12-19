import { z } from "zod";

import { EventRejectedError, EventRejectionReason } from "./event-rejection.ts";

export const MAX_OUTBOX_PAYLOAD_BYTES = 16 * 1024;

const MAX_EVENT_TYPE_LENGTH = 255;

// The separators and the segments share no characters, so each input character has one way to match.
const EVENT_TYPE_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

const EventInputSchema = z.object({
  id: z.string().uuid(),
  type: z
    .string()
    .trim()
    .min(1)
    .max(MAX_EVENT_TYPE_LENGTH)
    .regex(EVENT_TYPE_PATTERN, "Must be lowercase and dot-namespaced, e.g. 'pki.certificate.issued'"),
  data: z.record(z.string(), z.unknown()),
  time: z.date().optional()
});

// `id` is set at build time, so every consumer's row for the event shares it. `dataSchema` is the definition's
// own schema, checked at emit and never stored. An input built by hand has none.
export type TEventInput = z.input<typeof EventInputSchema> & { dataSchema?: z.ZodTypeAny };

export class EmittedEvent {
  readonly id: string;

  readonly type: string;

  readonly data: Record<string, unknown>;

  readonly occurredAt: Date;

  private constructor(id: string, type: string, data: Record<string, unknown>, occurredAt: Date) {
    this.id = id;
    this.type = type;
    this.data = data;
    this.occurredAt = occurredAt;
  }

  static create(input: TEventInput): EmittedEvent {
    const parsed = EventInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new EventRejectedError(
        EventRejectionReason.InvalidEvent,
        input.type,
        parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join(", ")
      );
    }
    const { id, type, data, time } = parsed.data;

    const ownSchema = input.dataSchema?.safeParse(data);
    if (ownSchema && !ownSchema.success) {
      throw new EventRejectedError(
        EventRejectionReason.DataRejected,
        type,
        ownSchema.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join(", ")
      );
    }

    const dataBytes = Buffer.byteLength(JSON.stringify(data), "utf8");
    if (dataBytes > MAX_OUTBOX_PAYLOAD_BYTES) {
      throw new EventRejectedError(
        EventRejectionReason.DataTooLarge,
        type,
        `data is ${dataBytes} bytes, over the ${MAX_OUTBOX_PAYLOAD_BYTES} byte limit; the outbox carries identifiers, not documents`
      );
    }

    return new EmittedEvent(id, type, data, time ?? new Date());
  }
}
