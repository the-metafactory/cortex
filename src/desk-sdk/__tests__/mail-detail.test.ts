import { expect, test } from "bun:test";
import { MailDetailCommandRequestSchema, MailDetailCommandResultSchema } from "@the-metafactory/cortex/desk-sdk";

const target = { account: "example", messageId: "reply@example.org" };
const found = {
  ...target, status: "found" as const, text: "Thanks.\n\nThe ramp needs repairs.", quoted: "> What needs fixing?", truncated: false,
  references: ["question@example.org"], from: "reader@example.org", receivedAt: "2026-01-05T15:00:00Z", place: "inbox" as const,
};

test("detail reads one exact mail and retains later paragraphs and quoted history", () => {
  const request = { action: "detail" as const, ...target };
  expect(MailDetailCommandRequestSchema.parse(request)).toEqual(request);
  expect(MailDetailCommandResultSchema.parse(JSON.stringify(found))).toEqual(found);
  for (const status of ["unknown", "missing", "failed"] as const) {
    const answer = { ...target, status };
    expect(MailDetailCommandResultSchema.parse(answer)).toEqual(answer);
    expect(MailDetailCommandResultSchema.safeParse({ ...answer, text: "unexpected" }).success).toBe(false);
  }
});

test("detail rejects unbounded, incomplete or unrelated command shapes", () => {
  expect(MailDetailCommandRequestSchema.safeParse({ action: "detail", ...target, account: " " }).success).toBe(false);
  for (const fields of [{ text: "x".repeat(262145) }, { truncated: undefined }, { messageId: "" }, { references: Array(101).fill("a@example.org") }]) {
    expect(MailDetailCommandResultSchema.safeParse({ ...found, ...fields }).success).toBe(false);
  }
  expect(MailDetailCommandResultSchema.safeParse({ found: true, place: "inbox" }).success).toBe(false);
});

test("uncertain quoting can stay inline and partial Sent reads remain explicit", () => {
  const { quoted, ...message } = found;
  const partial = { ...message, text: message.text + "\n" + quoted, truncated: true, place: "sent" as const };
  expect(MailDetailCommandResultSchema.parse(JSON.stringify(partial))).toEqual(partial);
});
