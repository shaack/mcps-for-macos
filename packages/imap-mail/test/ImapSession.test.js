// ImapSession gegen einen Stub des imapflow-Clients: Fehler, die imapflow mit
// false statt einer Ausnahme meldet, müssen als Fehler ankommen.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ImapSession } from "../src/ImapSession.js";

function stubClient(over = {}) {
  const calls = [];
  const client = {
    usable: true,
    calls,
    stored: new Set(),
    async getMailboxLock(box, opts) {
      calls.push(["lock", box, opts.readOnly]);
      return { release() {} };
    },
    async search() {
      return [1];
    },
    async messageFlagsAdd(uids, flags) {
      flags.forEach((f) => client.stored.add(f));
      return true;
    },
    async messageFlagsRemove(uids, flags) {
      flags.forEach((f) => client.stored.delete(f));
      return true;
    },
    async *fetch() {
      yield { uid: 1, flags: new Set(client.stored) };
    },
    async fetchOne() {
      return { source: Buffer.from("x") };
    },
    ...over,
  };
  return client;
}

test("Lesen öffnet read-only, Schreiben schreibend", async () => {
  const client = stubClient();
  const s = new ImapSession(client);
  await s.search("INBOX", {});
  await s.fetchSource("INBOX", 1);
  await s.setFlags("INBOX", [1], { add: ["\\Seen"] });
  assert.deepEqual(client.calls, [["lock", "INBOX", true], ["lock", "INBOX", true], ["lock", "INBOX", false]]);
});

test("Fehlgeschlagene Suche wird zum Fehler, nicht zu einer leeren Liste", async () => {
  const s = new ImapSession(stubClient({ search: async () => false }));
  await assert.rejects(s.search("INBOX", {}), /Suche in INBOX fehlgeschlagen/);
});

test("Fehlgeschlagenes STORE wird zum Fehler", async () => {
  const s = new ImapSession(stubClient({ messageFlagsAdd: async () => false }));
  await assert.rejects(s.setFlags("INBOX", [1], { add: ["\\Seen"] }), /nicht gesetzt/);
});

test("Vom Server verworfenes Schlüsselwort wird bemerkt", async () => {
  const client = stubClient();
  client.messageFlagsAdd = async (uids, flags) => {
    flags.filter((f) => f.startsWith("\\")).forEach((f) => client.stored.add(f));
    return true;
  };
  const s = new ImapSession(client);
  await assert.rejects(s.setFlags("INBOX", [1], { add: ["\\Flagged", "$MailFlagBit0"] }), /fehlt: \$MailFlagBit0/);
});

test("Nicht lesbare Nachricht wird zum Fehler", async () => {
  const s = new ImapSession(stubClient({ fetchOne: async () => false }));
  await assert.rejects(s.fetchSource("INBOX", 1), /konnte nicht gelesen werden/);
});
