import { expect, it } from "bun:test";
import { readSnooze } from "../desk/mail-snooze";
import { readLink } from "../desk/links";
import { openMailRoundRig, roundAt, roundEvent, roundMail } from "./fixtures/mail-round-rig";

it("never follows a linked or snoozed singleton onto its sibling after a restart", async () => {
  const now = roundAt(16, 10);
  const rig = await openMailRoundRig(now, { mailDigest: undefined, mailInvitations: undefined });
  try {
    const mail = ["linked", "snoozed", "fresh"].map(id => roundMail(id, now - 1000));
    const first = roundEvent("series", roundAt(16, 14), roundAt(16, 15));
    const last = roundEvent("series", roundAt(16, 16), roundAt(16, 17));
    rig.setState({ mail, events: [first] });
    const key = (await rig.get()).today[0]!.key;
    const link = { action: "attach", key: "mail:linked", requestId: "a0000000-0000-4000-8000-000000000001", to: { kind: "meeting", event: key } };
    const response = await rig.post(link);
    expect(response.status).toBe(200);
    const linkId = (await response.json()).link.id;
    const snooze = { action: "snooze", key: "mail:snoozed", until: link.to };
    expect((await rig.post(snooze)).status).toBe(200);
    rig.setNow(now + 31000);
    rig.setState({ mail, events: [first, last] });
    const both = await rig.refresh();
    expect(both.today.map(event => event.links?.map(row => row.key))).toEqual([["mail:linked"], undefined]);
    expect(readSnooze(rig.database(), "snoozed")?.state).toBe("snoozed");
    const survivingKey = both.today[1]!.key;
    rig.setState({ mail, events: [last] });
    rig.reopen();
    const final = await rig.get();
    expect(final.today[0]?.links).toBeUndefined();
    expect(final.today[0]?.key).toBe(survivingKey);
    expect(readLink(rig.database(), linkId)).toMatchObject({ state: "lost", toAt: roundAt(16, 14), toKey: key });
    expect(readSnooze(rig.database(), "snoozed")).toMatchObject({ state: "back", eventStart: roundAt(16, 14), eventKey: key });
    expect((await rig.post({ ...snooze, key: "mail:fresh" })).status).toBe(409);
    expect((await rig.post({ ...link, key: "mail:fresh", requestId: "a0000000-0000-4000-8000-000000000002" })).status).toBe(409);
    expect((await rig.post({ ...snooze, key: "mail:fresh", until: { kind: "meeting", event: survivingKey } })).status).toBe(200);
  } finally {
    await rig.close();
  }
});
