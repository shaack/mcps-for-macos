import { ImapFlow } from "imapflow";
import { PasswordStore } from "./PasswordStore.js";

/**
 * Eine IMAP-Verbindung zu einem Konto, über imapflow. ImapMail spricht nur
 * diese schmale Schnittstelle an (search, fetchSummaries, fetchSource,
 * setFlags, append, draftsMailbox, close), damit Tests sie durch eine
 * Attrappe ersetzen können.
 *
 * Lesende Methoden öffnen die Mailbox read-only (EXAMINE). Damit kann sich der
 * Lesestatus beim Lesen auf Protokollebene nicht ändern; imapflow holt Inhalte
 * zusätzlich mit BODY.PEEK. Nur setFlags öffnet schreibend (SELECT).
 */
export class ImapSession {
  #client;

  /** @param {ImapFlow} client */
  constructor(client) {
    this.#client = client;
  }

  /**
   * @param {object} account Konto aus MailConfig
   * @returns {Promise<ImapSession>}
   */
  static async open(account) {
    const pass = await PasswordStore.get(account);
    const client = new ImapFlow({
      host: account.host,
      port: account.port,
      secure: account.secure,
      // Ohne TLS ab Port 993 nur mit STARTTLS, sonst ginge das Passwort im Klartext.
      ...(account.secure ? {} : { doSTARTTLS: true }),
      auth: { user: account.user, pass },
      // Der Vorgabe-Logger schreibt nach stdout und zerstört den MCP-Datenstrom.
      logger: false,
      disableAutoIdle: true,
      // Spart je einen Roundtrip beim Verbindungsaufbau; beides wird nicht gebraucht.
      disableCompression: true,
      disableAutoEnable: true,
    });
    // Ohne Listener beendet ein Verbindungsfehler den ganzen Prozess.
    client.on("error", () => {});
    try {
      await client.connect();
    } catch (err) {
      const detail = err.responseText || err.message || String(err);
      throw new Error(`IMAP-Anmeldung bei ${account.host} für ${account.address} fehlgeschlagen: ${PasswordStore.redact(detail)}`);
    }
    return new ImapSession(client);
  }

  /** false, sobald die Verbindung getrennt ist. */
  get usable() {
    return this.#client.usable === true;
  }

  async #withBox(box, readOnly, fn) {
    const lock = await this.#client.getMailboxLock(box, { readOnly });
    try {
      return await fn();
    } finally {
      lock.release();
    }
  }

  /**
   * @param {string} box
   * @param {object} query imapflow-Suchobjekt
   * @returns {Promise<number[]>} UIDs
   */
  search(box, query) {
    return this.#withBox(box, true, async () => {
      // imapflow meldet einen Fehler mit false statt einer Ausnahme.
      const uids = await this.#client.search(query, { uid: true });
      if (!Array.isArray(uids)) throw new Error(`IMAP-Suche in ${box} fehlgeschlagen.`);
      return uids;
    });
  }

  /**
   * Kopfdaten ohne Inhalt: Umschlag, Flags, Eingangsdatum, Struktur.
   * @param {string} box
   * @param {number[]} uids
   * @returns {Promise<{ uid: number, envelope: object, flags: Set<string>, internalDate: Date, bodyStructure: object }[]>}
   */
  fetchSummaries(box, uids) {
    if (uids.length === 0) return Promise.resolve([]);
    return this.#withBox(box, true, async () => {
      const out = [];
      for await (const m of this.#client.fetch(uids, { envelope: true, flags: true, internalDate: true, bodyStructure: true }, { uid: true })) {
        out.push({ uid: m.uid, envelope: m.envelope ?? {}, flags: m.flags ?? new Set(), internalDate: m.internalDate, bodyStructure: m.bodyStructure });
      }
      return out;
    });
  }

  /**
   * Rohe Nachricht (BODY.PEEK[]).
   * @param {string} box
   * @param {number} uid
   * @returns {Promise<Buffer|null>}
   */
  fetchSource(box, uid) {
    return this.#withBox(box, true, async () => {
      const m = await this.#client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!m || !m.source) throw new Error(`Nachricht ${uid} in ${box} konnte nicht gelesen werden.`);
      return m.source;
    });
  }

  /**
   * @param {string} box
   * @param {number[]} uids
   * @param {{ add?: string[], remove?: string[] }} change
   */
  setFlags(box, uids, { add = [], remove = [] }) {
    if (uids.length === 0) return Promise.resolve();
    return this.#withBox(box, false, async () => {
      // imapflow meldet Fehler mit false und lässt Schlüsselwörter, die der
      // Server nicht dauerhaft speichert, stillschweigend weg. Deshalb wird das
      // Ergebnis geprüft und danach nachgelesen.
      if (remove.length && (await this.#client.messageFlagsRemove(uids, remove, { uid: true })) === false) {
        throw new Error(`Flags in ${box} konnten nicht entfernt werden.`);
      }
      if (add.length && (await this.#client.messageFlagsAdd(uids, add, { uid: true })) === false) {
        throw new Error(`Flags in ${box} konnten nicht gesetzt werden.`);
      }
      for await (const m of this.#client.fetch(uids, { flags: true }, { uid: true })) {
        const flags = m.flags ?? new Set();
        const missing = add.filter((f) => !flags.has(f));
        const left = remove.filter((f) => flags.has(f));
        if (missing.length || left.length) {
          throw new Error(`Server hat die Flags nicht wie verlangt gespeichert (fehlt: ${missing.join(" ") || "-"}, noch da: ${left.join(" ") || "-"}).`);
        }
      }
    });
  }

  /**
   * Entwurfsordner über SPECIAL-USE \Drafts, sonst über gängige Namen.
   * @returns {Promise<string>}
   */
  async draftsMailbox() {
    const boxes = await this.#client.list();
    const special = boxes.find((b) => b.specialUse === "\\Drafts");
    if (special) return special.path;
    for (const guess of ["Drafts", "INBOX.Drafts", "Entwürfe", "INBOX.Entwürfe"]) {
      if (boxes.some((b) => b.path === guess)) return guess;
    }
    throw new Error("Entwurfsordner auf dem IMAP-Server nicht gefunden; draftsMailbox in der Konfiguration setzen.");
  }

  /**
   * @param {string} box
   * @param {string} mime
   * @param {string[]} flags
   */
  async append(box, mime, flags) {
    await this.#client.append(box, mime, flags);
  }

  async close() {
    try {
      await this.#client.logout();
    } catch {
      this.#client.close();
    }
  }
}
