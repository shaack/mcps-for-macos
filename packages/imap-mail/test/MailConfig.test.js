import { test } from "node:test";
import assert from "node:assert/strict";
import { MailConfig } from "../src/MailConfig.js";

const account = (over = {}) => ({
  address: "A@Example.com",
  host: "imap.example.com",
  mailboxes: ["INBOX"],
  password: { keychain: "svc" },
  ...over,
});

test("Pflichtfelder und Vorgaben", () => {
  assert.throws(() => new MailConfig({}), /accounts/);
  assert.throws(() => new MailConfig({ accounts: [account({ address: "kein-at" })] }), /address/);
  assert.throws(() => new MailConfig({ accounts: [account({ mailboxes: [] })] }), /mailboxes/);
  assert.throws(() => new MailConfig({ accounts: [account({ password: {} })] }), /password/);
  assert.throws(() => new MailConfig({ accounts: [account({ password: { file: "relativ.txt" } })] }), /password/);
  assert.throws(() => new MailConfig({ accounts: [account(), account()] }), /doppelt/);
  assert.throws(() => new MailConfig({ accounts: [account()], attachmentDirs: ["relativ"] }), /attachmentDirs/);
  const [a] = new MailConfig({ accounts: [account()] }).accounts;
  assert.equal(a.address, "a@example.com");
  assert.equal(a.user, "a@example.com");
  assert.equal(a.port, 993);
  assert.equal(a.secure, true);
  assert.ok(Object.isFrozen(a));
});

test("resolveMailboxes: nur konfigurierte, blosser Name nur bei einem Konto", () => {
  const one = new MailConfig({ accounts: [account({ mailboxes: ["INBOX", "Archiv"], sentMailboxes: ["Sent"] })] });
  assert.deepEqual(one.resolveMailboxes(["INBOX", "a@example.com:Sent"]).map((r) => r.key), ["a@example.com:INBOX", "a@example.com:Sent"]);
  assert.deepEqual(one.resolveMailboxes(["A@EXAMPLE.COM:Archiv"]).map((r) => r.box), ["Archiv"]);
  assert.deepEqual(one.resolveMailboxes(undefined).map((r) => r.box), ["INBOX", "Archiv"]);
  assert.throws(() => one.resolveMailboxes(["inbox"]), /nicht freigegeben/);
  assert.throws(() => one.resolveMailboxes(["Drafts"]), /nicht freigegeben/);

  const two = new MailConfig({ accounts: [account(), account({ address: "b@example.com" })] });
  assert.throws(() => two.resolveMailboxes(["INBOX"]), /nicht freigegeben/);
  assert.equal(two.resolveMailboxes(["b@example.com:INBOX"])[0].account.address, "b@example.com");
});

test("account: nur konfigurierte Adressen", () => {
  const c = new MailConfig({ accounts: [account()] });
  assert.equal(c.account("Name <a@example.com>").address, "a@example.com");
  assert.throws(() => c.account("b@example.com"), /nicht konfiguriert/);
});
