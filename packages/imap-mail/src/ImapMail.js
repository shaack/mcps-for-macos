import { simpleParser } from "mailparser";
import { DraftMime, ReplyQuote } from "@mcps/common";
import { ImapSession } from "./ImapSession.js";
import { MessageFormat, FLAG_NAMES, COLOR_BITS } from "./MessageFormat.js";

const DAY = 24 * 60 * 60 * 1000;

/** Kopfzeilen, an denen sich Herkunft und Echtheit einer Mail ablesen lassen. */
const AUTH_HEADERS = [
  "authentication-results",
  "arc-authentication-results",
  "received-spf",
  "dkim-signature",
  "received",
  "return-path",
  "reply-to",
  "from",
  "sender",
  "delivered-to",
];

/**
 * Die Tools des Servers. Jede Methode prüft ihre Argumente gegen die
 * Konfiguration, öffnet je Konto höchstens eine Verbindung und schließt alle
 * am Ende des Aufrufs wieder. Ausgaben folgen den Formaten von apple-mail.
 *
 * Bewusst gibt es kein Senden, Löschen und Verschieben.
 */
export class ImapMail {
  #config;
  #openSession;
  #keepAlive;
  /** @type {Map<string, { promise: Promise<object>, users: number, timer: any, broken: boolean }>} */
  #pool = new Map();

  /**
   * @param {object} o
   * @param {import("./MailConfig.js").MailConfig} o.config
   * @param {(account: object) => Promise<object>} [o.openSession] liefert eine
   *   Sitzung mit der Schnittstelle von ImapSession (für Tests austauschbar)
   * @param {number} [o.keepAlive=60000] wie lange eine unbenutzte Verbindung
   *   offen bleibt, in Millisekunden (0 = nach jedem Aufruf schließen)
   */
  constructor({ config, openSession = (account) => ImapSession.open(account), keepAlive = 60000 }) {
    this.#config = config;
    this.#openSession = openSession;
    this.#keepAlive = keepAlive;
  }

  // -------------------------------------------------------------------------
  // Hilfen

  /**
   * Führt fn mit Sitzungen je Konto aus. Verbindungen bleiben nach dem Aufruf
   * keepAlive Millisekunden offen und werden vom nächsten Aufruf wiederverwendet;
   * der Aufbau kostet sonst bei jedem Tool mehrere Roundtrips. Nach einem Fehler
   * wird die Verbindung verworfen, sobald kein anderer Aufruf sie mehr nutzt.
   */
  async #withSessions(fn) {
    const used = new Map();
    const get = async (account) => {
      let entry = used.get(account.address);
      if (!entry) {
        entry = this.#pool.get(account.address);
        if (!entry) {
          entry = { promise: this.#openSession(account), users: 0, timer: null, broken: false };
          entry.promise.catch(() => (entry.broken = true));
          this.#pool.set(account.address, entry);
        }
        clearTimeout(entry.timer);
        entry.users++;
        used.set(account.address, entry);
      }
      const session = await entry.promise;
      if (session.usable === false && !retried) {
        // Vom Server getrennt (Zeitüberschreitung o. ä.): einmal neu verbinden.
        retried = true;
        entry.broken = true;
        entry.users--;
        used.delete(account.address);
        if (this.#pool.get(account.address) === entry) this.#pool.delete(account.address);
        if (entry.users <= 0) this.#drop(account.address, entry);
        return get(account);
      }
      return session;
    };
    let retried = false;
    let failed = false;
    try {
      return await fn(get);
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      for (const [address, entry] of used) {
        entry.users--;
        if (failed) entry.broken = true;
        if (entry.users > 0) continue;
        if (entry.broken || this.#keepAlive <= 0) {
          this.#drop(address, entry);
        } else {
          entry.timer = setTimeout(() => this.#drop(address, entry), this.#keepAlive);
          entry.timer.unref?.();
        }
      }
    }
  }

  #drop(address, entry) {
    if (this.#pool.get(address) === entry) this.#pool.delete(address);
    clearTimeout(entry.timer);
    entry.promise.then((s) => s.close()).catch(() => {});
  }

  /** Schließt alle offenen Verbindungen sofort. */
  async close() {
    const entries = [...this.#pool.values()];
    this.#pool.clear();
    for (const e of entries) {
      clearTimeout(e.timer);
      try {
        await (await e.promise).close();
      } catch {
        // Verbindung war schon weg
      }
    }
  }

  /**
   * Zeitfenster [d1, d2). Mit fromDate ab dessen Mitternacht (lokal) days Tage
   * weit, sonst von heute days Tage zurück bis morgen.
   */
  static window(fromDate, days) {
    if (fromDate) {
      const [y, m, d] = fromDate.split("-").map(Number);
      const d1 = new Date(y, m - 1, d);
      return { d1, d2: new Date(d1.getTime() + days * DAY) };
    }
    const now = Date.now();
    return { d1: new Date(now - days * DAY), d2: new Date(now + DAY) };
  }

  /**
   * Suchkriterien zum Zeitfenster, um einen Tag erweitert. BEFORE nur, wenn es
   * in der Vergangenheit liegt: imapflow übersetzt es bei Servern mit WITHIN in
   * "OLDER <sekunden>", und ein Datum in der Zukunft wird zu "OLDER 0", worauf
   * manche Server nichts liefern und die Verbindung schließen.
   * @param {Date|null} d1
   * @param {Date|null} d2
   */
  static dateQuery(d1, d2) {
    const q = {};
    if (d1 && d1.getTime() - DAY < Date.now()) q.since = new Date(d1.getTime() - DAY);
    if (d2 && d2.getTime() + DAY < Date.now()) q.before = new Date(d2.getTime() + DAY);
    return q;
  }

  /**
   * IMAP-Suche über die Mailboxen, Ergebnis als Liste von Treffern mit
   * Kopfdaten, dedupliziert über die message id. SINCE/BEFORE sind in IMAP nur
   * Tagesangaben; deshalb wird um einen Tag erweitert und lokal genau gefiltert.
   */
  async #collect(get, targets, query, { d1 = null, d2 = null } = {}) {
    // Ein Fenster, das erst in der Zukunft beginnt, kann nichts enthalten.
    if (d1 && d1.getTime() > Date.now()) return [];
    const q = { ...query, ...ImapMail.dateQuery(d1, d2) };
    const seen = new Set();
    const hits = [];
    for (const t of targets) {
      const session = await get(t.account);
      const uids = await session.search(t.box, q);
      for (const s of await session.fetchSummaries(t.box, uids)) {
        const date = s.internalDate instanceof Date ? s.internalDate : new Date(s.internalDate);
        if (d1 && date < d1) continue;
        if (d2 && date >= d2) continue;
        const id = MessageFormat.messageId(s.envelope);
        const dedupKey = id || `${t.key}#${s.uid}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        hits.push({ ...t, uid: s.uid, id, envelope: s.envelope, flags: s.flags, date, bodyStructure: s.bodyStructure });
      }
    }
    return hits;
  }

  /** Alle Kopien einer message id in den Mailboxen (exakter Vergleich). */
  async #findById(get, targets, messageId) {
    const id = ReplyQuote.normalizeMessageId(messageId);
    if (!id) throw new Error("messageId angeben.");
    if (/[\r\n"]/.test(id)) throw new Error("messageId enthält unzulässige Zeichen.");
    const found = [];
    for (const t of targets) {
      const session = await get(t.account);
      const uids = await session.search(t.box, { header: { "message-id": id } });
      for (const s of await session.fetchSummaries(t.box, uids)) {
        if (MessageFormat.messageId(s.envelope) === id) found.push({ ...t, uid: s.uid, id, envelope: s.envelope, flags: s.flags });
      }
    }
    return found;
  }

  /** Liest eine Nachricht vollständig (BODY.PEEK[]) und zerlegt sie. */
  async #read(get, hit) {
    const session = await get(hit.account);
    const source = await session.fetchSource(hit.box, hit.uid);
    if (!source) return null;
    const parsed = await simpleParser(source, { skipImageLinks: true });
    const raw = source.toString("utf8");
    const end = raw.search(/\r?\n\r?\n/);
    return { parsed, rawHeaders: end >= 0 ? raw.slice(0, end) : raw };
  }

  /** Kopf und Text wie apple-mail; optional rohe Kopfzeilen. */
  static #render(hit, { parsed, rawHeaders }, headers, { withMeta }) {
    const addrs = (field) => (field?.value ?? (Array.isArray(field) ? field.flatMap((f) => f.value) : [])).map((a) => a.address).filter(Boolean).join(", ");
    const date = parsed.date ?? hit.date ?? new Date(0);
    const head = [
      `From: ${MessageFormat.sender(hit.envelope) || parsed.from?.text || ""}`,
      `To: ${addrs(parsed.to)}`,
    ];
    const cc = addrs(parsed.cc);
    if (cc) head.push(`Cc: ${cc}`);
    head.push(`Subject: ${parsed.subject ?? hit.envelope?.subject ?? ""}`, `Date: ${MessageFormat.longDate(date)}`);
    if (withMeta) {
      head.push(`DateIso: ${MessageFormat.minute(date)}`, `Mailbox: ${hit.key}`, `Message-Id: ${ReplyQuote.messageUrl(hit.id)}`);
    }
    let block = "";
    if (headers !== "none") {
      const lines = ReplyQuote.unfoldHeaders(rawHeaders).filter((line) => {
        if (headers === "all") return true;
        return AUTH_HEADERS.includes(line.slice(0, line.indexOf(":")).trim().toLowerCase());
      });
      block = `Headers (${headers}):\n${lines.join("\n") || "(keine)"}\n\n`;
    }
    return `${head.join("\n")}\n\n${block}${ImapMail.#text(parsed)}`;
  }

  /** Klartext einer Nachricht; bei reinen HTML-Mails von mailparser erzeugt. */
  static #text(parsed) {
    return String(parsed.text ?? "").replace(/\r\n?/g, "\n").trim();
  }

  static #cut(text, maxChars) {
    return text.length > maxChars ? text.slice(0, maxChars) + `\n\n… (gekürzt auf ${maxChars} Zeichen)` : text;
  }

  /** message:-URL einer Nachricht, oder ein Hinweis, wenn sie keine id hat. */
  static #ref(id) {
    return id ? ReplyQuote.messageUrl(id) : "(ohne message id)";
  }

  // -------------------------------------------------------------------------
  // Tools

  /** Konfigurierte Mailboxen als "<adresse>:<mailbox>"-Zeilen, wie apple-mail. */
  listMailboxes() {
    return this.#config.allMailboxes().join("\n");
  }

  /**
   * "YYYY-MM-DD HH:MM | Status | Absender | Betreff | message:%3Cid%3E",
   * neueste zuerst.
   */
  async listMessages({ fromDate = "", days = 7, unreadOnly = false, mailboxes } = {}) {
    const targets = this.#config.resolveMailboxes(mailboxes);
    const { d1, d2 } = ImapMail.window(fromDate, days);
    const hits = await this.#withSessions((get) => this.#collect(get, targets, unreadOnly ? { seen: false } : {}, { d1, d2 }));
    hits.sort((a, b) => b.date - a.date);
    return hits
      .map((h) => `${MessageFormat.minute(h.date)} | ${MessageFormat.status(h.flags)} | ${MessageFormat.sender(h.envelope)} | ${h.envelope.subject ?? ""} | ${ImapMail.#ref(h.id)}`)
      .join("\n");
  }

  /**
   * "YYYY-MM-DD | Stichwort | Betreff  ATT{…}  ⚑ farbe | message:%3Cid%3E".
   * Mindestens senderKeys, flaggedOnly oder flagColor.
   */
  async searchMessages({ senderKeys = [], vendors = [], fromDate, days = 91, flaggedOnly = false, flagColor = null, mailboxes } = {}) {
    const keys = Array.isArray(senderKeys) && senderKeys.length > 0 ? senderKeys : Array.isArray(vendors) ? vendors : [];
    const hasColor = flagColor !== null && flagColor !== undefined;
    if (hasColor && (!Number.isInteger(flagColor) || flagColor < 0 || flagColor > 6)) {
      throw new Error("flagColor muss eine ganze Zahl 0-6 sein (0=rot, 1=orange, 2=gelb, 3=grün, 4=blau, 5=lila, 6=grau).");
    }
    if (keys.length === 0 && !flaggedOnly && !hasColor) {
      throw new Error("Mindestens senderKeys, flaggedOnly oder flagColor angeben, sonst käme alles zurück.");
    }
    if (!fromDate) throw new Error("fromDate angeben (YYYY-MM-DD).");
    const targets = this.#config.resolveMailboxes(mailboxes);
    const { d1, d2 } = ImapMail.window(fromDate, days);
    const base = flaggedOnly || hasColor ? { flagged: true } : {};
    const rows = await this.#withSessions(async (get) => {
      const out = [];
      const seen = new Set();
      const passes = keys.length > 0 ? keys.map((k) => ({ label: k, query: { ...base, from: String(k) } })) : [{ label: "flagged", query: base }];
      for (const { label, query } of passes) {
        for (const h of await this.#collect(get, targets, query, { d1, d2 })) {
          if (hasColor && MessageFormat.flagIndex(h.flags) !== flagColor) continue;
          const key = h.id || `${h.key}#${h.uid}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ h, label });
        }
      }
      return out;
    });
    return rows
      .map(({ h, label }) => {
        const atts = MessageFormat.attachmentNames(h.bodyStructure);
        const att = atts.length ? `  ATT{${atts.join(", ")}}` : "";
        const fi = MessageFormat.flagIndex(h.flags);
        const flag = fi >= 0 ? `  ⚑ ${FLAG_NAMES[fi]}` : "";
        return `${MessageFormat.day(h.date)} | ${label} | ${h.envelope.subject ?? ""}${att}${flag} | ${ImapMail.#ref(h.id)}`;
      })
      .join("\n");
  }

  /** Kopf, Fundort und Text der Nachricht mit genau dieser message id. */
  async getMessageById({ messageId, headers = "none", maxChars = 20000, mailboxes } = {}) {
    if (!["none", "auth", "all"].includes(headers)) throw new Error('headers muss "none", "auth" oder "all" sein.');
    const targets = this.#config.resolveMailboxes(mailboxes, this.#config.allMailboxes());
    const text = await this.#withSessions(async (get) => {
      const [hit] = await this.#findById(get, targets, messageId);
      if (!hit) return "not found";
      const msg = await this.#read(get, hit);
      return msg ? ImapMail.#render(hit, msg, headers, { withMeta: true }) : "not found";
    });
    return ImapMail.#cut(text, maxChars);
  }

  /** Erste (neueste) Nachricht, deren Betreff und/oder Absender passt. */
  async getMessageBody({ subjKey = "", senderKey = "", maxChars = 20000, mailboxes } = {}) {
    if (!subjKey && !senderKey) throw new Error("subjKey oder senderKey angeben.");
    const targets = this.#config.resolveMailboxes(mailboxes);
    const query = {};
    if (subjKey) query.subject = subjKey;
    if (senderKey) query.from = senderKey;
    const text = await this.#withSessions(async (get) => {
      const hits = await this.#collect(get, targets, query);
      if (hits.length === 0) return "not found";
      hits.sort((a, b) => b.date - a.date);
      const msg = await this.#read(get, hits[0]);
      return msg ? ImapMail.#render(hits[0], msg, "none", { withMeta: false }) : "not found";
    });
    return ImapMail.#cut(text, maxChars);
  }

  /**
   * "YYYY-MM-DD HH:MM | ← bzw. → | Betreff | message:%3Cid%3E", älteste zuerst.
   * Eingang: Absender passt. Ausgang: An oder Kopie passt.
   */
  async listCorrespondence({ addressKey, days = 365, mailboxes } = {}) {
    if (!addressKey) throw new Error("addressKey angeben.");
    const targets = this.#config.resolveMailboxes(mailboxes, this.#config.allMailboxes());
    const { d1 } = ImapMail.window("", days);
    const key = String(addressKey);
    const hits = await this.#withSessions((get) => this.#collect(get, targets, { or: [{ from: key }, { to: key }, { cc: key }] }, { d1 }));
    hits.sort((a, b) => a.date - b.date);
    return hits
      .map((h) => {
        const fromAddr = String(h.envelope?.from?.[0]?.address ?? "").toLowerCase();
        const dir = fromAddr === h.account.address ? "→" : "←";
        return `${MessageFormat.minute(h.date)} | ${dir} | ${h.envelope.subject ?? ""} | ${ImapMail.#ref(h.id)}`;
      })
      .join("\n");
  }

  /**
   * Legt einen Entwurf per IMAP APPEND im Entwurfsordner des Absenderkontos ab.
   * Sendet nie. Mit inReplyTo: Vorgaben für to, from, subject, Zitatblock und
   * die Threading-Kopfzeilen aus dem Original.
   */
  async createDraft({ to = [], cc = [], bcc = [], subject = "", body = "", from = "", attachments = [], inReplyTo = "", quote = undefined, signature = true, lang = "", mailboxes } = {}) {
    for (const a of [...(to ?? []), ...(cc ?? []), ...(bcc ?? []), from]) {
      if (/[\r\n]/.test(String(a ?? ""))) throw new Error("Adressen dürfen keine Zeilenumbrüche enthalten.");
    }
    const attList = this.#config.checkAttachments(attachments);
    return this.#withSessions(async (get) => {
      let original = null;
      if (inReplyTo) {
        const targets = this.#config.resolveMailboxes(mailboxes, this.#config.allMailboxes());
        const [hit] = await this.#findById(get, targets, inReplyTo);
        const msg = hit ? await this.#read(get, hit) : null;
        if (!msg) throw new Error(`Originalmail nicht gefunden: ${inReplyTo}`);
        const date = msg.parsed.date ?? new Date(0);
        const refs = msg.parsed.references;
        original = {
          account: hit.account,
          from: MessageFormat.sender(hit.envelope),
          subject: msg.parsed.subject ?? "",
          date: MessageFormat.longDate(date),
          dateIso: MessageFormat.minute(date),
          content: ImapMail.#text(msg.parsed),
          messageId: hit.id,
          references: Array.isArray(refs) ? refs.join(" ") : String(refs ?? ""),
        };
        if (!Array.isArray(to) || to.length === 0) to = [ReplyQuote.addressOf(original.from)];
        if (!subject) subject = ReplyQuote.replySubject(original.subject);
      }
      if (!Array.isArray(to) || to.length === 0) throw new Error("Mindestens eine to-Adresse angeben (oder inReplyTo).");

      let account;
      if (from) account = this.#config.account(from);
      else if (original) account = original.account;
      else if (this.#config.accounts.length === 1) account = this.#config.accounts[0];
      else throw new Error(`from angeben, eines von: ${this.#config.accounts.map((a) => a.address).join(", ")}`);

      let text = String(body ?? "");
      const sig = signature !== false ? account.signature.trim() : "";
      if (sig) text = `${text.replace(/\s+$/, "")}\n\n${sig}`;
      if (original && quote !== false) {
        const quoted = typeof quote === "string" && quote.trim() !== "" ? quote : original.content;
        const quoteLang = lang === "de" || lang === "en" ? lang : ReplyQuote.guessLang(body);
        text = `${text.replace(/\s+$/, "")}\n\n${ReplyQuote.quoteBlock(original, quoted, quoteLang)}`;
      }

      const fromHeader = account.name ? `${account.name} <${account.address}>` : account.address;
      const parentId = original?.messageId ? `<${original.messageId}>` : "";
      const references = parentId ? [original.references, parentId].filter(Boolean).join(" ") : "";
      const mime = DraftMime.build({ from: fromHeader, to, cc: cc ?? [], bcc: bcc ?? [], subject, body: text, inReplyTo: parentId, references, attachments: attList });
      const session = await get(account);
      const box = account.draftsMailbox || (await session.draftsMailbox());
      await session.append(box, mime, ["\\Draft", "\\Seen"]);
      const att = attList.length > 0 ? ` (Anhänge: ${attList.length})` : "";
      return `draft created: ${subject}${att} [IMAP ${account.address}:${box}]`;
    });
  }

  /**
   * Fahne an GENAU EINER Nachricht (alle Kopien derselben message id).
   * Mehrdeutige Schlüssel ändern nichts.
   */
  async flagMessage({ messageId = "", subjKey = "", senderKey = "", flagged = true, flagIndex = null, mailboxes } = {}) {
    if (flagIndex !== null && flagIndex !== undefined && (!Number.isInteger(flagIndex) || flagIndex < 0 || flagIndex > 6)) {
      throw new Error("flagIndex muss eine ganze Zahl 0-6 sein.");
    }
    const targets = this.#config.resolveMailboxes(mailboxes);
    const verb = flagged ? "flagged" : "unflagged";
    return this.#withSessions(async (get) => {
      let hits;
      if (messageId) {
        hits = await this.#findById(get, targets, messageId);
      } else {
        if (!subjKey && !senderKey) throw new Error("messageId, subjKey oder senderKey angeben.");
        const query = {};
        if (subjKey) query.subject = subjKey;
        if (senderKey) query.from = senderKey;
        const first = await this.#collect(get, targets, query);
        const ids = new Set(first.map((h) => h.id || `${h.key}#${h.uid}`));
        if (ids.size > 1) {
          return `ambiguous: ${ids.size} messages match, refusing to ${verb}. Subjects: ${first.map((h) => h.envelope.subject ?? "").join(", ")}`;
        }
        hits = first[0]?.id ? await this.#findById(get, targets, first[0].id) : first;
      }
      if (hits.length === 0) return "not found";
      const change = flagged
        ? flagIndex !== null && flagIndex !== undefined
          ? { add: ["\\Flagged", ...MessageFormat.colorChange(flagIndex).add], remove: MessageFormat.colorChange(flagIndex).remove }
          : { add: ["\\Flagged"] }
        : { remove: ["\\Flagged", ...COLOR_BITS] };
      for (const h of hits) await (await get(h.account)).setFlags(h.box, [h.uid], change);
      return `${verb}: ${hits[0].envelope.subject ?? ""}`;
    });
  }

  /** Setzt oder entfernt \Seen, für eine message id oder ein ganzes Zeitfenster. */
  async markRead({ messageId = "", read = true, allInWindow = false, fromDate = "", days = 7, mailboxes } = {}) {
    if (!messageId && !allInWindow) throw new Error("messageId angeben oder allInWindow setzen.");
    const targets = this.#config.resolveMailboxes(mailboxes);
    const verb = read ? "marked read" : "marked unread";
    const change = read ? { add: ["\\Seen"] } : { remove: ["\\Seen"] };
    return this.#withSessions(async (get) => {
      let hits;
      if (messageId) {
        hits = await this.#findById(get, targets, messageId);
      } else {
        const { d1, d2 } = ImapMail.window(fromDate, days);
        hits = [];
        if (d1.getTime() > Date.now()) return "not found";
        // Ohne Deduplizierung: jede Kopie im Fenster bekommt den Status.
        for (const t of targets) {
          const session = await get(t.account);
          const uids = await session.search(t.box, ImapMail.dateQuery(d1, d2));
          for (const s of await session.fetchSummaries(t.box, uids)) {
            const date = new Date(s.internalDate);
            if (date >= d1 && date < d2) hits.push({ ...t, uid: s.uid, id: MessageFormat.messageId(s.envelope) });
          }
        }
      }
      if (hits.length === 0) return "not found";
      const byBox = new Map();
      for (const h of hits) {
        if (!byBox.has(h.key)) byBox.set(h.key, { account: h.account, box: h.box, uids: [] });
        byBox.get(h.key).uids.push(h.uid);
      }
      for (const { account, box, uids } of byBox.values()) await (await get(account)).setFlags(box, uids, change);
      const count = new Set(hits.map((h) => h.id || `${h.key}#${h.uid}`)).size;
      return `${verb}: ${count}`;
    });
  }
}
