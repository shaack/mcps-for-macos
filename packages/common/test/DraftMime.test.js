import { test } from "node:test";
import assert from "node:assert/strict";
import { DraftMime } from "../src/DraftMime.js";
import { ReplyQuote } from "../src/ReplyQuote.js";

const fixed = { date: new Date(2026, 11, 9, 10, 5, 0), messageId: "FIXED@example.com", boundary: "Apple-Mail=_FIXED" };

test("DraftMime.build: Klartext-Entwurf, Kopfzeilen und quoted-printable", () => {
  const mime = DraftMime.build({ ...fixed, from: "Jörg Müller <j@example.com>", to: ["a@example.com", '"Max" <m@example.com>'], cc: ["c@example.com"], subject: "Grüße", body: "Zeile mit = und ä\n> zitat ", inReplyTo: "<1@x>", references: "<0@x> <1@x>" });
  const head = mime.slice(0, mime.indexOf("\r\n\r\n"));
  assert.match(head, /^From: =\?UTF-8\?B\?SsO2cmcgTcO8bGxlcg==\?= <j@example\.com>\r\n/);
  assert.match(head, /\r\nTo: a@example\.com, "Max" <m@example\.com>\r\nCc: c@example\.com\r\nSubject: =\?UTF-8\?B\?R3LDvMOfZQ==\?=\r\n/);
  assert.match(head, /\r\nDate: Wed, 9 Dec 2026 10:05:00 [+-]\d{4}\r\nMessage-Id: <FIXED@example\.com>\r\nIn-Reply-To: <1@x>\r\nReferences: <0@x> <1@x>\r\n/);
  assert.ok(mime.endsWith("Content-Transfer-Encoding: quoted-printable\r\n\r\nZeile mit =3D und =C3=A4\r\n> zitat=20\r\n"));
});

test("DraftMime.build: lange Zeilen werden weich umbrochen", () => {
  const mime = DraftMime.build({ ...fixed, from: "a@example.com", to: ["b@example.com"], subject: "x", body: "a".repeat(200) });
  for (const line of mime.split("\r\n")) assert.ok(line.length <= 76, line);
});

test("DraftMime: Zeilenumbrüche in Adressen werden abgelehnt, im Betreff entfernt", () => {
  assert.throws(() => DraftMime.build({ ...fixed, from: "a@example.com", to: ["b@example.com\r\nBcc: x@evil.com"], subject: "x", body: "" }), /Zeilenumbruch/);
  const mime = DraftMime.build({ ...fixed, from: "a@example.com", to: ["b@example.com"], subject: "x\r\nBcc: x@evil.com", body: "" });
  assert.doesNotMatch(mime, /^Bcc:/m);
});

test("ReplyQuote: message id, Betreff, Sprache, Zitatblock", () => {
  assert.equal(ReplyQuote.normalizeMessageId("message:%3Cabc@x%3E"), "abc@x");
  assert.equal(ReplyQuote.normalizeMessageId("<abc@x>"), "abc@x");
  assert.equal(ReplyQuote.messageUrl("abc@x"), "message:%3Cabc@x%3E");
  assert.equal(ReplyQuote.replySubject("AW: Frage"), "AW: Frage");
  assert.equal(ReplyQuote.replySubject("Frage"), "Re: Frage");
  assert.equal(ReplyQuote.guessLang("Thanks, this is fine for you"), "en");
  assert.equal(ReplyQuote.guessLang("Danke, das passt"), "de");
  const original = { from: "Kunde <k@x.de>", date: "", dateIso: "2026-10-03 21:13" };
  assert.equal(ReplyQuote.quoteBlock(original, "Hallo\n\nGruß", "de"), "> Am 3. Okt. 2026 um 21:13 schrieb Kunde <k@x.de>:\n>\n> Hallo\n>\n> Gruß");
  assert.equal(ReplyQuote.quoteHeader(original, "en"), "On 3. Oct 2026, at 21:13, Kunde <k@x.de> wrote:");
});
