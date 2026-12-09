// Attrappe mit der Schnittstelle von ImapSession, für Tests ohne Server.
// Hält Mailboxen im Speicher und protokolliert jeden schreibenden Zugriff.

export class FakeSession {
  /**
   * @param {Record<string, object[]>} boxes Mailbox -> Nachrichten
   *   ({ uid, envelope, flags: string[], internalDate: Date, source: string })
   */
  constructor(boxes) {
    this.boxes = boxes;
    this.writes = [];
    this.appended = [];
    this.closed = false;
  }

  #box(name) {
    if (!this.boxes[name]) throw new Error(`Mailbox ${name} gibt es nicht`);
    return this.boxes[name];
  }

  static #addresses(list) {
    return (list ?? []).map((p) => `${p.name ?? ""} <${p.address ?? ""}>`.toLowerCase()).join(" ");
  }

  static #matches(m, q) {
    const flags = new Set(m.flags);
    const has = (s, key) => String(s ?? "").toLowerCase().includes(String(key).toLowerCase());
    if (q.seen === false && flags.has("\\Seen")) return false;
    if (q.flagged === true && !flags.has("\\Flagged")) return false;
    if (q.since && m.internalDate < q.since) return false;
    if (q.before && m.internalDate >= q.before) return false;
    if (q.from && !has(FakeSession.#addresses(m.envelope.from), q.from)) return false;
    if (q.to && !has(FakeSession.#addresses(m.envelope.to), q.to)) return false;
    if (q.cc && !has(FakeSession.#addresses(m.envelope.cc), q.cc)) return false;
    if (q.subject && !has(m.envelope.subject, q.subject)) return false;
    if (q.header?.["message-id"] && !has(m.envelope.messageId, q.header["message-id"])) return false;
    if (q.or && !q.or.some((sub) => FakeSession.#matches(m, sub))) return false;
    return true;
  }

  async search(box, query) {
    return this.#box(box).filter((m) => FakeSession.#matches(m, query)).map((m) => m.uid);
  }

  async fetchSummaries(box, uids) {
    return this.#box(box)
      .filter((m) => uids.includes(m.uid))
      .map((m) => ({ uid: m.uid, envelope: m.envelope, flags: new Set(m.flags), internalDate: m.internalDate, bodyStructure: m.bodyStructure }));
  }

  async fetchSource(box, uid) {
    const m = this.#box(box).find((x) => x.uid === uid);
    return m ? Buffer.from(m.source) : null;
  }

  async setFlags(box, uids, { add = [], remove = [] }) {
    this.writes.push({ box, uids: [...uids], add, remove });
    for (const m of this.#box(box)) {
      if (!uids.includes(m.uid)) continue;
      m.flags = m.flags.filter((f) => !remove.includes(f));
      for (const f of add) if (!m.flags.includes(f)) m.flags.push(f);
    }
  }

  async draftsMailbox() {
    return "Drafts";
  }

  async append(box, mime, flags) {
    this.appended.push({ box, mime, flags });
  }

  async close() {
    this.closed = true;
  }
}
