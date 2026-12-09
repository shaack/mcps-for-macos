import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailConfig } from "../src/MailConfig.js";
import { ImapMail } from "../src/ImapMail.js";
import { FakeSession } from "./FakeSession.js";

const ME = "assistant@example.com";

function message(uid, { id, from, fromName = "", subject, date, flags = [], text = "Hallo zusammen.", to = ME, references = "" }) {
  const source = [
    `From: ${fromName ? `${fromName} <${from}>` : from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${id}>`,
    references ? `References: ${references}` : null,
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
    "",
  ].filter((l) => l !== null).join("\r\n");
  return {
    uid,
    envelope: { messageId: `<${id}>`, subject, from: [{ name: fromName, address: from }], to: [{ address: to }], date },
    flags,
    internalDate: date,
    source,
  };
}

function setup({ attachmentDirs = [], keepAlive = 0 } = {}) {
  const now = Date.now();
  const h = (hours) => new Date(now - hours * 3600 * 1000);
  const session = new FakeSession({
    INBOX: [
      message(1, { id: "a@x", from: "kunde@firma.de", fromName: "Kunde", subject: "Angebot", date: h(30), flags: ["\\Seen"], references: "<root@x>" }),
      message(2, { id: "b@x", from: "news@shop.de", subject: "Newsletter", date: h(2) }),
      message(3, { id: "c@x", from: "kunde@firma.de", fromName: "Kunde", subject: "Rückfrage", date: h(5), flags: ["\\Flagged", "$MailFlagBit0", "$MailFlagBit1"] }),
    ],
    Archive: [
      // Dieselbe Mail wie uid 1 in INBOX, muss dedupliziert werden.
      message(7, { id: "a@x", from: "kunde@firma.de", fromName: "Kunde", subject: "Angebot", date: h(30), flags: ["\\Seen"] }),
    ],
    Sent: [message(9, { id: "s@x", from: ME, subject: "Re: Angebot", date: h(20), to: "kunde@firma.de", flags: ["\\Seen"] })],
    Trash: [message(11, { id: "t@x", from: "geheim@x.de", subject: "Geheim", date: h(1) })],
  });
  const config = new MailConfig({
    accounts: [
      {
        address: ME,
        name: "Ary Mayer",
        host: "imap.example.com",
        mailboxes: ["INBOX", "Archive"],
        sentMailboxes: ["Sent"],
        signature: "Viele Grüße\nAry Mayer",
        password: { keychain: "test" },
      },
    ],
    attachmentDirs,
  });
  let opened = 0;
  const mail = new ImapMail({ config, openSession: async () => (opened++, session), keepAlive });
  return { mail, session, opens: () => opened };
}

test("list_messages: Format wie apple-mail, neueste zuerst, dedupliziert", async () => {
  const { mail, session } = setup();
  const lines = (await mail.listMessages({ days: 7 })).split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \| • \| news@shop\.de \| Newsletter \| message:%3Cb@x%3E$/);
  assert.match(lines[1], /\| • ⚑ grün \| Kunde <kunde@firma\.de> \| Rückfrage \| message:%3Cc@x%3E$/);
  assert.match(lines[2], /^\S+ \S+ \|  \| Kunde <kunde@firma\.de> \| Angebot \| message:%3Ca@x%3E$/);
  assert.equal(session.closed, true);
});

test("Lesende Tools schreiben nichts", async () => {
  const { mail, session } = setup();
  await mail.listMessages({ days: 7, unreadOnly: true });
  await mail.searchMessages({ senderKeys: ["firma"], fromDate: "2000-01-01", days: 100000 });
  await mail.getMessageById({ messageId: "message:%3Cc@x%3E", headers: "all" });
  await mail.getMessageBody({ subjKey: "Angebot" });
  await mail.listCorrespondence({ addressKey: "kunde@firma.de" });
  assert.deepEqual(session.writes, []);
  assert.deepEqual(session.appended, []);
});

test("Mailboxen außerhalb der Konfiguration werden abgelehnt", async () => {
  const { mail } = setup();
  await assert.rejects(mail.listMessages({ mailboxes: ["Trash"] }), /nicht freigegeben/);
  await assert.rejects(mail.listMessages({ mailboxes: [`${ME}:Trash`] }), /nicht freigegeben/);
  await assert.rejects(mail.listMessages({ mailboxes: ["fremd@example.com:INBOX"] }), /nicht freigegeben/);
  await assert.rejects(mail.getMessageById({ messageId: "t@x", mailboxes: ["Trash"] }), /nicht freigegeben/);
  assert.equal(await mail.getMessageById({ messageId: "t@x" }), "not found");
  assert.equal(mail.listMailboxes(), `${ME}:INBOX\n${ME}:Archive\n${ME}:Sent`);
  await mail.listMessages({ mailboxes: mail.listMailboxes().split("\n") });
});

test("search_messages: Filterpflicht, Farbe und Anhangspalte", async () => {
  const { mail } = setup();
  await assert.rejects(mail.searchMessages({ fromDate: "2000-01-01" }), /Mindestens/);
  const green = await mail.searchMessages({ flagColor: 3, fromDate: "2000-01-01", days: 100000 });
  assert.match(green, /^\d{4}-\d{2}-\d{2} \| flagged \| Rückfrage  ⚑ grün \| message:%3Cc@x%3E$/);
  assert.equal(await mail.searchMessages({ flagColor: 4, fromDate: "2000-01-01", days: 100000 }), "");
});

test("get_message_by_id: Kopf, Fundort und Text", async () => {
  const { mail } = setup();
  const out = await mail.getMessageById({ messageId: "<a@x>" });
  assert.match(out, /^From: Kunde <kunde@firma\.de>\nTo: assistant@example\.com\nSubject: Angebot\nDate: .+\nDateIso: \d{4}-\d{2}-\d{2} \d{2}:\d{2}\nMailbox: assistant@example\.com:INBOX\nMessage-Id: message:%3Ca@x%3E\n\nHallo zusammen\.$/);
  const withHeaders = await mail.getMessageById({ messageId: "a@x", headers: "auth" });
  assert.match(withHeaders, /Headers \(auth\):\nFrom: Kunde <kunde@firma\.de>\n\nHallo/);
});

test("list_correspondence: beide Richtungen, chronologisch", async () => {
  const { mail } = setup();
  const lines = (await mail.listCorrespondence({ addressKey: "kunde@firma.de" })).split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], / \| ← \| Angebot \| /);
  assert.match(lines[1], / \| → \| Re: Angebot \| /);
  assert.match(lines[2], / \| ← \| Rückfrage \| /);
});

test("mark_read setzt \\Seen nur auf Anforderung", async () => {
  const { mail, session } = setup();
  assert.equal(await mail.markRead({ messageId: "b@x" }), "marked read: 1");
  assert.deepEqual(session.writes, [{ box: "INBOX", uids: [2], add: ["\\Seen"], remove: [] }]);
  assert.equal(await mail.markRead({ messageId: "a@x", read: false }), "marked unread: 1");
  assert.equal(session.writes.length, 3, "beide Kopien (INBOX und Archive) geändert");
  await assert.rejects(mail.markRead({}), /messageId angeben/);
});

test("flag_message: Farbbits, Mehrdeutigkeit, Entfernen", async () => {
  const { mail, session } = setup();
  assert.match(await mail.flagMessage({ senderKey: "firma.de" }), /^ambiguous: 2 messages/);
  assert.equal(session.writes.length, 0);
  assert.equal(await mail.flagMessage({ messageId: "b@x", flagIndex: 5 }), "flagged: Newsletter");
  const flags = session.boxes.INBOX.find((m) => m.uid === 2).flags.sort();
  assert.deepEqual(flags, ["$MailFlagBit0", "$MailFlagBit2", "\\Flagged"]);
  assert.equal(await mail.flagMessage({ messageId: "b@x", flagged: false }), "unflagged: Newsletter");
  assert.deepEqual(session.boxes.INBOX.find((m) => m.uid === 2).flags, []);
});

test("create_draft: Antwort mit Zitat, Signatur und Threading", async () => {
  const { mail, session } = setup();
  const out = await mail.createDraft({ inReplyTo: "message:%3Ca@x%3E", body: "Danke, das passt so." });
  assert.equal(out, `draft created: Re: Angebot [IMAP ${ME}:Drafts]`);
  const [{ box, mime, flags }] = session.appended;
  assert.equal(box, "Drafts");
  assert.deepEqual(flags, ["\\Draft", "\\Seen"]);
  assert.match(mime, /^From: "Ary Mayer" <assistant@example\.com>\r\nTo: kunde@firma\.de\r\n/);
  assert.match(mime, /\r\nIn-Reply-To: <a@x>\r\nReferences: <root@x> <a@x>\r\n/);
  const body = mime.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const decoded = Buffer.from(body, "latin1").toString("utf8");
  assert.match(decoded, /Danke, das passt so\.\r\n\r\nViele Grüße\r\nAry Mayer\r\n\r\n> Am \d+\. .+ schrieb Kunde <kunde@firma\.de>:\r\n>\r\n> Hallo zusammen\./);
  assert.deepEqual(session.writes, [], "Lesen des Originals ändert keine Flags");
});

test("create_draft: Absender und Adressen werden geprüft", async () => {
  const { mail, session } = setup();
  await assert.rejects(mail.createDraft({ to: ["x@y.de"], from: "chef@example.com" }), /nicht konfiguriert/);
  await assert.rejects(mail.createDraft({ to: ["x@y.de\r\nBcc: spion@evil.de"] }), /Zeilenumbr/);
  await assert.rejects(mail.createDraft({ body: "ohne Empfänger" }), /to-Adresse/);
  assert.equal(await mail.createDraft({ to: ["x@y.de"], subject: "Hallo", body: "Test", from: `Ary <${ME}>` }), `draft created: Hallo [IMAP ${ME}:Drafts]`);
  assert.equal(session.appended.length, 1);
});

test("create_draft: Anhänge nur aus attachmentDirs", async () => {
  const allowed = mkdtempSync(join(tmpdir(), "imap-mail-att-"));
  const outside = mkdtempSync(join(tmpdir(), "imap-mail-out-"));
  writeFileSync(join(allowed, "ok.txt"), "ok");
  writeFileSync(join(outside, "secret.txt"), "geheim");
  symlinkSync(join(outside, "secret.txt"), join(allowed, "link.txt"));
  const { mail, session } = setup({ attachmentDirs: [allowed] });
  await assert.rejects(mail.createDraft({ to: ["x@y.de"], attachments: [join(outside, "secret.txt")] }), /nicht in einem freigegebenen Ordner/);
  await assert.rejects(mail.createDraft({ to: ["x@y.de"], attachments: [join(allowed, "link.txt")] }), /nicht in einem freigegebenen Ordner/);
  await assert.rejects(mail.createDraft({ to: ["x@y.de"], attachments: [join(allowed, "..", "x")] }), /nicht gefunden|nicht in einem/);
  assert.match(await mail.createDraft({ to: ["x@y.de"], attachments: [join(allowed, "ok.txt")] }), /\(Anhänge: 1\)/);
  const { mail: noDirs } = setup();
  await assert.rejects(noDirs.createDraft({ to: ["x@y.de"], attachments: [join(allowed, "ok.txt")] }), /nicht freigegeben/);
  assert.equal(session.appended.length, 1);
});

test("Verbindung: eine je Konto, wiederverwendet, nach Fehler verworfen", async () => {
  const { mail, session, opens } = setup({ keepAlive: 60000 });
  await mail.listMessages({ days: 7 });
  await mail.listMessages({ days: 7, unreadOnly: true });
  assert.equal(opens(), 1, "zweiter Aufruf nutzt dieselbe Verbindung");
  assert.equal(session.closed, false);
  session.usable = false;
  await mail.listMessages({ days: 7 });
  assert.equal(opens(), 2, "getrennte Verbindung wird neu aufgebaut");
  session.usable = true;
  await assert.rejects(mail.createDraft({ inReplyTo: "gibt-es-nicht@x" }), /nicht gefunden/);
  await mail.listMessages({ days: 7 });
  assert.equal(opens(), 3, "nach einem Fehler neue Verbindung");
  await mail.close();
  assert.equal(session.closed, true);
});

test("Zeitfenster in der Zukunft: kein Treffer, keine Suche", async () => {
  const { mail, session } = setup();
  const future = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  let searched = 0;
  const orig = session.search.bind(session);
  session.search = async (...a) => (searched++, orig(...a));
  assert.equal(await mail.listMessages({ fromDate: future }), "");
  assert.equal(await mail.markRead({ allInWindow: true, fromDate: future }), "not found");
  assert.equal(searched, 0);
});

test("Reine HTML-Mail wird als Text geliefert, ohne message id markiert", async () => {
  const { mail, session } = setup();
  const date = new Date(Date.now() - 3600 * 1000);
  session.boxes.INBOX.push({
    uid: 20,
    envelope: { subject: "Nur HTML", from: [{ address: "html@shop.de" }], date },
    flags: [],
    internalDate: date,
    source: ["From: html@shop.de", "To: assistant@example.com", "Subject: Nur HTML", "Content-Type: text/html; charset=utf-8", "", "<html><body><p>Hallo <b>Welt</b></p><p>Zweiter Absatz</p></body></html>", ""].join("\r\n"),
  });
  const line = (await mail.listMessages({ days: 1 })).split("\n").find((l) => l.includes("Nur HTML"));
  assert.match(line, /\| \(ohne message id\)$/);
  const body = await mail.getMessageBody({ subjKey: "Nur HTML" });
  assert.match(body, /Hallo Welt/);
  assert.match(body, /Zweiter Absatz/);
  assert.doesNotMatch(body, /<p>/);
});
