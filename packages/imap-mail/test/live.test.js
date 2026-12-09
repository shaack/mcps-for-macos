// Rein lesender Test gegen das echte Konto aus der lokalen config.json.
// Läuft nur mit IMAP_MAIL_LIVE=1 und prüft vor allem, dass Lesen den
// Lesestatus nicht verändert. Schreibt nichts, legt keinen Entwurf an.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { MailConfig } from "../src/MailConfig.js";
import { ImapMail } from "../src/ImapMail.js";

const live = process.env.IMAP_MAIL_LIVE === "1";

test("live: Lesen ändert den Lesestatus nicht", { skip: !live && "nur mit IMAP_MAIL_LIVE=1" }, async () => {
  const mail = new ImapMail({ config: MailConfig.load() });
  after(() => mail.close());
  const unreadBefore = await mail.listMessages({ days: 365, unreadOnly: true });
  const all = await mail.listMessages({ days: 365 });
  assert.ok(all.length > 0, "mindestens eine Nachricht im Postfach erwartet");
  for (const line of all.split("\n")) {
    const id = line.split(" | ").pop();
    const text = await mail.getMessageById({ messageId: id, headers: "auth" });
    assert.match(text, /^From: /);
    assert.match(text, /\nMailbox: [^\n]+:/);
  }
  await mail.listCorrespondence({ addressKey: "@" });
  assert.equal(await mail.listMessages({ days: 365, unreadOnly: true }), unreadBefore);
});
