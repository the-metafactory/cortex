import { describe, expect, test } from "bun:test";
import { CloseAnswer, DESK_ADAPTER_SDK_VERSION, MailAvailabilityCommandRequestSchema, MailAvailabilityCommandResultSchema, MailLinkSchema, ParserAnswerSchema, ParserFieldSchemas, SourceEventSchema, SourceMailSchema, SourceOutputSchema, SourceTodoSchema, WriterAnswer } from "@the-metafactory/cortex/desk-sdk";

const mail = { kind: "mail", id: "m1", from: { address: "a@example.org" }, subject: "Hi", receivedAt: "2026-11-02T09:00:00Z", unread: true };

describe("desk-sdk command contract", () => {
  test("a source output with events and items passes, an array does not", () => {
    expect(SourceOutputSchema.safeParse({ events: [], items: [], capabilities: ["mail"] }).success).toBe(true);
    expect(SourceOutputSchema.safeParse([]).success).toBe(false);
    expect(SourceOutputSchema.safeParse(null).success).toBe(false);
  });

  test("only an explicit boolean can identify the entire reply", () => {
    expect(SourceMailSchema.parse({ ...mail, firstParagraphIsReply: true }).firstParagraphIsReply).toBe(true);
    expect(SourceMailSchema.parse({ ...mail, firstParagraphIsReply: "true" }).firstParagraphIsReply).toBeUndefined();
    expect(SourceMailSchema.parse(mail).firstParagraphIsReply).toBeUndefined();
  });

  test("an event without start is refused", () => {
    expect(SourceEventSchema.safeParse({ title: "Standup" }).success).toBe(false);
  });

  test("a mail item with a javascript link is refused, a safe one accepted", () => {
    expect(SourceMailSchema.safeParse({ ...mail, url: "javascript:alert(1)" }).success).toBe(false);
    expect(SourceMailSchema.safeParse({ ...mail, url: "https://example.org/m" }).success).toBe(true);
    expect(MailLinkSchema.safeParse({ text: "x", href: "javascript:alert(1)" }).success).toBe(false);
  });

  test("a todo item needs an id and a title, and its due date is a plain date", () => {
    const todo = { kind: "todo", id: "n1", title: "Call the garage", url: "https://example.org/n1", dueDate: "2026-12-10" };
    expect(SourceTodoSchema.safeParse(todo).success).toBe(true);
    expect(SourceTodoSchema.safeParse({ ...todo, title: "" }).success).toBe(false);
    expect(SourceTodoSchema.safeParse({ ...todo, dueDate: "2026-12-10T09:00:00Z" }).success).toBe(false);
    expect(SourceTodoSchema.safeParse({ ...todo, url: "javascript:alert(1)" }).success).toBe(false);
  });

  test("writer, closer and parser answers validate", () => {
    expect(WriterAnswer.safeParse({ id: "1", url: "ftp://x" }).success).toBe(false);
    expect(WriterAnswer.safeParse({ id: "1" }).success).toBe(true);
    expect(CloseAnswer.safeParse({ id: "" }).success).toBe(false);
    expect(ParserAnswerSchema.safeParse({ kind: "none", reason: "x" }).success).toBe(true);
    expect(ParserFieldSchemas.reminder.safeParse({ text: "Stretch", due: "not a date" }).success).toBe(false);
  });

  test("mail availability exchanges only the account, identifier and status", () => {
    const target = { account: "sample", messageId: "one@example.test" };
    expect(MailAvailabilityCommandRequestSchema.safeParse({ action: "availability", ...target }).success).toBe(true);
    expect(MailAvailabilityCommandRequestSchema.safeParse({ action: "detail", ...target }).success).toBe(false);
    const reply = { ...target, status: "available" } as const;
    expect(MailAvailabilityCommandResultSchema.parse(JSON.stringify(reply))).toEqual(reply);
    expect(MailAvailabilityCommandResultSchema.safeParse({ ...reply, text: "unrequested" }).success).toBe(false);
  });

  test("the version is the one this contract shipped in", () => {
    expect(DESK_ADAPTER_SDK_VERSION).toBe("1.27.0");
  });
});
