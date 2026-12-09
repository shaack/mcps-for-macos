import { readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, isAbsolute, sep } from "node:path";
import { ReplyQuote } from "@mcps/common";

const here = dirname(fileURLToPath(import.meta.url));

/** Vorgabe-Pfad der Konfiguration, überschreibbar mit IMAP_MAIL_CONFIG. */
export const DEFAULT_CONFIG_PATH = join(here, "..", "config.json");

/**
 * Die Konfiguration ist die Grenze dieses Servers: Konten, Mailboxen,
 * Absender und Anhangordner, die nicht hier stehen, gibt es für das Modell
 * nicht. Jedes Argument, das eine dieser Ressourcen benennt, wird hier gegen
 * die Konfiguration geprüft und sonst abgelehnt.
 *
 * Aufbau (siehe config.example.json):
 *   accounts[]: address, name, host, port, secure, user, mailboxes[],
 *               sentMailboxes[], draftsMailbox, signature,
 *               password: { keychain: "<dienst>" } | { file: "<pfad>" }
 *   attachmentDirs[]: Ordner, aus denen create_draft Anhänge nehmen darf
 */
export class MailConfig {
  #accounts;
  #attachmentDirs;

  /**
   * Lädt und prüft die Konfiguration. Ohne gültige Datei startet der Server
   * nicht, es gibt keine Vorgabe-Konten.
   * @param {string} [path]
   * @returns {MailConfig}
   */
  static load(path = process.env.IMAP_MAIL_CONFIG || DEFAULT_CONFIG_PATH) {
    let data;
    try {
      data = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      throw new Error(`Konfiguration ${path} nicht lesbar: ${err.message}`);
    }
    return new MailConfig(data);
  }

  /** @param {object} data */
  constructor(data) {
    if (!data || !Array.isArray(data.accounts) || data.accounts.length === 0) {
      throw new Error("Konfiguration: accounts fehlt oder ist leer.");
    }
    const seen = new Set();
    this.#accounts = data.accounts.map((a, i) => {
      const where = `accounts[${i}]`;
      const address = String(a?.address ?? "").trim().toLowerCase();
      if (!/^[^\s@:<>]+@[^\s@:<>]+$/.test(address)) throw new Error(`Konfiguration ${where}: address ungültig.`);
      if (seen.has(address)) throw new Error(`Konfiguration ${where}: Adresse ${address} doppelt.`);
      seen.add(address);
      if (!a.host || typeof a.host !== "string") throw new Error(`Konfiguration ${where}: host fehlt.`);
      const list = (v, key) => {
        if (v === undefined) return [];
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) {
          throw new Error(`Konfiguration ${where}: ${key} muss eine Liste von Namen sein.`);
        }
        return [...v];
      };
      const mailboxes = list(a.mailboxes, "mailboxes");
      if (mailboxes.length === 0) throw new Error(`Konfiguration ${where}: mailboxes ist leer.`);
      const pw = a.password ?? {};
      if (!(typeof pw.keychain === "string" && pw.keychain) && !(typeof pw.file === "string" && isAbsolute(pw.file))) {
        throw new Error(`Konfiguration ${where}: password braucht { "keychain": "<dienst>" } oder { "file": "<absoluter pfad>" }.`);
      }
      const port = a.port === undefined ? 993 : Number(a.port);
      if (!Number.isInteger(port) || port <= 0) throw new Error(`Konfiguration ${where}: port ungültig.`);
      return Object.freeze({
        address,
        name: String(a.name ?? ""),
        host: a.host,
        port,
        secure: a.secure === undefined ? port === 993 : a.secure === true,
        user: String(a.user ?? address),
        mailboxes,
        sentMailboxes: list(a.sentMailboxes, "sentMailboxes"),
        draftsMailbox: a.draftsMailbox ? String(a.draftsMailbox) : "",
        signature: String(a.signature ?? ""),
        password: Object.freeze(pw.keychain ? { keychain: pw.keychain } : { file: pw.file }),
      });
    });
    const dirs = data.attachmentDirs ?? [];
    if (!Array.isArray(dirs) || dirs.some((d) => typeof d !== "string" || !isAbsolute(d))) {
      throw new Error("Konfiguration: attachmentDirs muss eine Liste absoluter Pfade sein.");
    }
    this.#attachmentDirs = dirs;
  }

  /** @returns {readonly object[]} */
  get accounts() {
    return this.#accounts;
  }

  /**
   * Konto zu einer Adresse, auch aus "Name <a@b>". Unbekannt: Fehler.
   * @param {string} raw
   */
  account(raw) {
    const address = ReplyQuote.addressOf(raw).toLowerCase();
    const acc = this.#accounts.find((a) => a.address === address);
    if (!acc) throw new Error(`Konto ${address || "(leer)"} ist nicht konfiguriert. Erlaubt: ${this.#accounts.map((a) => a.address).join(", ")}`);
    return acc;
  }

  /** Lesbare Mailboxen als "<adresse>:<mailbox>", ohne Gesendet. */
  defaultMailboxes() {
    return this.#accounts.flatMap((a) => a.mailboxes.map((b) => `${a.address}:${b}`));
  }

  /** Gesendet-Ordner als "<adresse>:<mailbox>". */
  sentMailboxes() {
    return this.#accounts.flatMap((a) => a.sentMailboxes.map((b) => `${a.address}:${b}`));
  }

  /** Alle lesbaren Mailboxen: mailboxes und sentMailboxes. */
  allMailboxes() {
    return [...new Set([...this.defaultMailboxes(), ...this.sentMailboxes()])];
  }

  /**
   * Prüft eine mailboxes-Angabe und löst sie in Konto und Ordner auf. Erlaubt
   * sind nur konfigurierte "<adresse>:<mailbox>"-Einträge (mailboxes oder
   * sentMailboxes); bei genau einem Konto auch der blosse Mailboxname.
   * @param {string[]|undefined} list
   * @param {string[]} fallback Vorgabe, wenn list leer ist
   * @returns {{ key: string, account: object, box: string }[]}
   */
  resolveMailboxes(list, fallback = this.defaultMailboxes()) {
    const wanted = Array.isArray(list) && list.length > 0 ? list : fallback;
    const allowed = new Set(this.allMailboxes());
    const result = [];
    for (const raw of wanted) {
      let key = String(raw);
      if (!key.includes(":") && this.#accounts.length === 1) key = `${this.#accounts[0].address}:${key}`;
      const at = key.indexOf(":");
      if (at > 0) key = key.slice(0, at).toLowerCase() + key.slice(at);
      if (!allowed.has(key)) {
        throw new Error(`Mailbox ${JSON.stringify(String(raw))} ist nicht freigegeben. Erlaubt: ${[...allowed].join(", ")}`);
      }
      if (result.some((r) => r.key === key)) continue;
      result.push({ key, account: this.account(key.slice(0, at)), box: key.slice(at + 1) });
    }
    return result;
  }

  /**
   * Prüft Anhänge: nur reguläre Dateien unterhalb von attachmentDirs, nach
   * Auflösen aller symbolischen Links. Ohne attachmentDirs keine Anhänge.
   * @param {string[]} paths
   * @returns {string[]} aufgelöste Pfade
   */
  checkAttachments(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return [];
    if (this.#attachmentDirs.length === 0) throw new Error("Anhänge sind nicht freigegeben (attachmentDirs in der Konfiguration ist leer).");
    const roots = this.#attachmentDirs.map((d) => {
      try {
        return realpathSync(d);
      } catch {
        return null;
      }
    }).filter(Boolean);
    return paths.map((p) => {
      let real;
      try {
        real = realpathSync(String(p));
      } catch {
        throw new Error(`Anhang nicht gefunden: ${p}`);
      }
      if (!roots.some((r) => real.startsWith(r.endsWith(sep) ? r : r + sep))) {
        throw new Error(`Anhang ${p} liegt nicht in einem freigegebenen Ordner (attachmentDirs).`);
      }
      if (!statSync(real).isFile()) throw new Error(`Anhang ist keine Datei: ${p}`);
      return real;
    });
  }
}
