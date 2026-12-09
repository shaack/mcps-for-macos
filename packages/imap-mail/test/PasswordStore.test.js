import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PasswordStore } from "../src/PasswordStore.js";
import { ImapSession } from "../src/ImapSession.js";

const SENTINEL = "Sentinel-Passwort-7f3a9";
const dir = mkdtempSync(join(tmpdir(), "imap-mail-pw-"));
const file = join(dir, "pw");
writeFileSync(file, SENTINEL + "\n");
chmodSync(file, 0o600);

const account = (password) => ({ address: "a@example.com", password });

test("Datei mit 600 wird gelesen, Zeilenende entfernt", async () => {
  assert.equal(await PasswordStore.get(account({ file })), SENTINEL);
});

test("Datei mit zu offenen Rechten wird abgelehnt", async () => {
  const open = join(dir, "open");
  writeFileSync(open, "x");
  chmodSync(open, 0o644);
  await assert.rejects(PasswordStore.get(account({ file: open })), /chmod 600/);
});

test("Symbolischer Link wird abgelehnt", async () => {
  const link = join(dir, "link");
  symlinkSync(file, link);
  await assert.rejects(PasswordStore.get(account({ file: link })), /keine reguläre Datei/);
});

test("Fehlender Schlüsselbund-Eintrag nennt kein Passwort", async () => {
  await assert.rejects(PasswordStore.get(account({ keychain: "imap-mail-test-gibt-es-nicht" })), (err) => {
    assert.match(err.message, /Kein Passwort im Schlüsselbund/);
    return true;
  });
});

test("redact ersetzt geladene Passwörter", async () => {
  await PasswordStore.get(account({ file }));
  assert.equal(PasswordStore.redact(`login ${SENTINEL} failed`), "login *** failed");
});

test("Fehlgeschlagene Verbindung gibt das Passwort nicht preis", async () => {
  const acc = { address: "a@example.com", host: "127.0.0.1", port: 1, secure: false, user: "a@example.com", password: { file } };
  await assert.rejects(ImapSession.open(acc), (err) => {
    assert.ok(!String(err.message).includes(SENTINEL));
    assert.ok(!String(err.stack).includes(SENTINEL));
    return true;
  });
});
