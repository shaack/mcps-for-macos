import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";

/**
 * Holt IMAP-Passwörter aus dem Schlüsselbund oder aus einer Datei mit Rechten
 * 600. Die Datei ist für Hintergrunddienste ohne angemeldete Sitzung gedacht,
 * deren Schlüsselbund gesperrt ist.
 *
 * Passwörter verlassen diese Klasse nur in Richtung IMAP-Login. Jedes geladene
 * Passwort wird gemerkt, damit redact() es aus Ausgaben und Fehlermeldungen
 * entfernen kann, falls es doch irgendwo auftaucht.
 */
export class PasswordStore {
  static #secrets = new Set();

  /**
   * @param {{ address: string, password: { keychain?: string, file?: string } }} account
   * @returns {Promise<string>}
   */
  static async get(account) {
    const pw = account.password.keychain
      ? await PasswordStore.#fromKeychain(account.password.keychain, account.address)
      : await PasswordStore.#fromFile(account.password.file);
    if (!pw) throw new Error(`Passwort für ${account.address} ist leer.`);
    PasswordStore.#secrets.add(pw);
    return pw;
  }

  /**
   * Ersetzt jedes bekannte Passwort im Text durch "***".
   * @param {string} text
   * @returns {string}
   */
  static redact(text) {
    let out = String(text ?? "");
    for (const s of PasswordStore.#secrets) out = out.split(s).join("***");
    return out;
  }

  static #fromKeychain(service, address) {
    return new Promise((resolve, reject) => {
      execFile("security", ["find-generic-password", "-s", service, "-a", address, "-w"], (err, stdout) => {
        if (err) {
          // stderr von security enthält kein Passwort, wird aber trotzdem nicht
          // weitergereicht; die Ursache ist fast immer: kein Eintrag oder gesperrt.
          reject(new Error(`Kein Passwort im Schlüsselbund für ${address} (Dienst ${service}), oder der Schlüsselbund ist gesperrt.`));
          return;
        }
        resolve(String(stdout).replace(/\r?\n$/, ""));
      });
    });
  }

  static async #fromFile(path) {
    let st;
    try {
      st = await lstat(path);
    } catch {
      throw new Error(`Passwortdatei ${path} nicht gefunden.`);
    }
    if (!st.isFile()) throw new Error(`Passwortdatei ${path} ist keine reguläre Datei (symbolische Links sind nicht erlaubt).`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`Passwortdatei ${path} gehört nicht dem ausführenden Benutzer.`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Passwortdatei ${path} ist für andere lesbar, Rechte auf 600 setzen (chmod 600).`);
    }
    return (await readFile(path, "utf8")).replace(/\r?\n$/, "");
  }
}
