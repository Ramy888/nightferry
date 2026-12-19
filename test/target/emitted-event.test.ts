import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EmittedEvent, MAX_OUTBOX_PAYLOAD_BYTES } from "../../target/event-outbox/src/emitted-event.ts";
import { EventRejectedError, EventRejectionReason } from "../../target/event-outbox/src/event-rejection.ts";

const TYPE = "pki.certificate.issued";

const rejection = (build: () => unknown): EventRejectedError => {
  try {
    build();
  } catch (error) {
    expect(error).toBeInstanceOf(EventRejectedError);
    return error as EventRejectedError;
  }
  throw new Error("expected the event to be rejected");
};

describe("EmittedEvent.create", () => {
  it("keeps the given time", () => {
    const id = crypto.randomUUID();
    const time = new Date("2026-01-02T03:04:05Z");

    const event = EmittedEvent.create({ id, type: TYPE, data: { certificateId: "c1" }, time });

    expect(event.id).toBe(id);
    expect(event.type).toBe(TYPE);
    expect(event.data).toEqual({ certificateId: "c1" });
    expect(event.occurredAt).toEqual(time);
  });

  it("stamps the current time when none is given", () => {
    const before = Date.now();

    const event = EmittedEvent.create({ id: crypto.randomUUID(), type: TYPE, data: {} });

    expect(event.occurredAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(event.occurredAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("rejects a malformed type as an invalid event", () => {
    const error = rejection(() => EmittedEvent.create({ id: crypto.randomUUID(), type: "Not A Type", data: {} }));

    expect(error.reason).toBe(EventRejectionReason.InvalidEvent);
    expect(error.eventType).toBe("Not A Type");
    expect(error.message).toContain("Must be lowercase and dot-namespaced");
  });

  it("rejects data that is not an object as an invalid event", () => {
    const error = rejection(() =>
      EmittedEvent.create({ id: crypto.randomUUID(), type: TYPE, data: "text" as unknown as Record<string, unknown> })
    );

    expect(error.reason).toBe(EventRejectionReason.InvalidEvent);
    expect(error.message).toContain("data");
  });

  it("rejects data the event's own schema refuses, naming the field", () => {
    const dataSchema = z.object({ certificateId: z.string() });

    const error = rejection(() =>
      EmittedEvent.create({ id: crypto.randomUUID(), type: TYPE, data: { certificateId: 7 }, dataSchema })
    );

    expect(error.reason).toBe(EventRejectionReason.DataRejected);
    expect(error.eventType).toBe(TYPE);
    expect(error.message).toContain("certificateId");
  });

  it("rejects data over the size limit, with its size in the reason", () => {
    const data = { blob: "x".repeat(MAX_OUTBOX_PAYLOAD_BYTES) };

    const error = rejection(() => EmittedEvent.create({ id: crypto.randomUUID(), type: TYPE, data }));

    expect(error.reason).toBe(EventRejectionReason.DataTooLarge);
    expect(error.message).toContain(`over the ${MAX_OUTBOX_PAYLOAD_BYTES} byte limit`);
  });

  it("accepts data exactly at the size limit", () => {
    const overhead = Buffer.byteLength(JSON.stringify({ blob: "" }), "utf8");
    const data = { blob: "x".repeat(MAX_OUTBOX_PAYLOAD_BYTES - overhead) };

    expect(EmittedEvent.create({ id: crypto.randomUUID(), type: TYPE, data }).data).toEqual(data);
  });
});
