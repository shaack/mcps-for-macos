// Entwürfe per IMAP APPEND direkt in den Entwurfsordner legen.
//
// Hintergrund: Mail packt jeden per AppleScript gesetzten Inhalt einer
// outgoing message in <div class="Apple-Mail-URLShareWrapperClass"><blockquote
// type="cite" style="border-left-style: none; …">. Auf dem Mac fällt das nicht
// auf, iOS zeigt den Text aber als Zitat (lila), und beim Senden erzeugt Mail
// daraus einen Klartext mit "> " vor jeder Zeile. Ein per IMAP abgelegter
// Entwurf ist genau die MIME-Nachricht, die hier gebaut wird.
//
// Bewusst ohne Abhängigkeit: Es braucht nur LOGIN, LIST, APPEND und LOGOUT.
// Die MIME-Nachricht baut DraftMime aus @mcps/common.

import tls from "node:tls";
import net from "node:net";
import { execFile } from "node:child_process";
import { runAppleScript, asStr } from "@mcps/common";

/** Dienstname der Schlüsselbund-Einträge, Konto ist die Absenderadresse. */
export const KEYCHAIN_SERVICE = "mcp-apple-mail-imap";

/**
 * Liest das IMAP-Passwort eines Kontos aus dem Schlüsselbund. Angelegt wird es
 * mit `security add-generic-password -s mcp-apple-mail-imap -a <adresse> -w`.
 * @param {string} address
 * @returns {Promise<string>} Passwort oder "" wenn kein Eintrag existiert
 */
export function keychainPassword(address) {
  return new Promise((resolve) => {
    execFile("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", address, "-w"], (err, stdout) => {
      resolve(err ? "" : String(stdout).replace(/\n$/, ""));
    });
  });
}

/**
 * Serverdaten des Mail-Kontos, zu dem die Adresse gehört (über die
 * E-Mail-Adressen des Kontos, ersatzweise den Kontonamen).
 * @param {string} address
 * @returns {Promise<{ host: string, port: number, ssl: boolean, user: string, fullName: string } | null>}
 */
export async function accountServer(address) {
  const script = `
set wanted to ${asStr(address.toLowerCase())}
tell application "Mail"
  repeat with a in accounts
    set hit to false
    try
      repeat with e in (email addresses of a)
        if (e as string) is wanted then set hit to true
      end repeat
    end try
    if (name of a) is wanted then set hit to true
    if hit then
      return (server name of a) & linefeed & (port of a) & linefeed & (uses ssl of a) & linefeed & (user name of a) & linefeed & (full name of a)
    end if
  end repeat
  return ""
end tell`;
  const out = (await runAppleScript(script)).trim();
  if (!out) return null;
  const [host, port, ssl, user, fullName = ""] = out.split("\n");
  return { host, port: parseInt(port, 10) || 993, ssl: ssl === "true", user, fullName };
}

// ---------------------------------------------------------------------------
// IMAP

/** IMAP-quoted string. */
const q = (s) => `"${String(s).replace(/(["\\])/g, "\\$1")}"`;

/**
 * Minimaler IMAP-Client über eine Socket-Verbindung: schickt Befehle mit Tag
 * und wartet auf die getaggte Antwort; "+"-Fortsetzungen für Literale.
 */
class ImapConnection {
  /** @param {net.Socket | tls.TLSSocket} socket */
  constructor(socket) {
    this.attach(socket);
    this.tagNo = 0;
  }

  attach(socket) {
    this.socket = socket;
    this.buffer = "";
    this.waiters = [];
    socket.setEncoding("utf8");
    socket.on("data", (d) => {
      this.buffer += d;
      this.flush();
    });
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.fail(new Error("IMAP-Verbindung geschlossen")));
  }

  fail(err) {
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  flush() {
    const w = this.waiters[0];
    if (!w) return;
    const lines = this.buffer.split("\r\n");
    for (let i = 0; i < lines.length - 1; i++) {
      if (w.test(lines[i])) {
        const text = lines.slice(0, i + 1).join("\r\n");
        this.buffer = lines.slice(i + 1).join("\r\n");
        this.waiters.shift();
        w.resolve(text);
        this.flush();
        return;
      }
    }
  }

  /** Wartet auf eine Zeile, die test erfüllt; liefert alles bis dahin. */
  waitFor(test) {
    return new Promise((resolve, reject) => {
      this.waiters.push({ test, resolve, reject });
      this.flush();
    });
  }

  greeting() {
    return this.waitFor((l) => l.startsWith("* "));
  }

  /**
   * Schickt einen Befehl, optional mit einem Literal am Ende.
   * @param {string} cmd
   * @param {string} [literal]
   * @returns {Promise<string>} alle Antwortzeilen
   */
  async command(cmd, literal) {
    const tag = `A${++this.tagNo}`;
    const done = (l) => l.startsWith(`${tag} `);
    if (literal === undefined) {
      this.socket.write(`${tag} ${cmd}\r\n`);
    } else {
      const size = Buffer.byteLength(literal);
      this.socket.write(`${tag} ${cmd} {${size}}\r\n`);
      const cont = await this.waitFor((l) => l.startsWith("+") || done(l));
      if (!cont.split("\r\n").pop().startsWith("+")) throw new Error(`IMAP: ${cont}`);
      this.socket.write(literal + "\r\n");
    }
    const resp = await this.waitFor(done);
    const last = resp.split("\r\n").pop();
    if (!new RegExp(`^${tag} OK`, "i").test(last)) {
      throw new Error(`IMAP ${cmd.split(" ")[0]} fehlgeschlagen: ${last.slice(tag.length + 1)}`);
    }
    return resp;
  }

  close() {
    this.socket.end();
  }
}

/** Baut die Verbindung auf: Port 993 TLS direkt, sonst STARTTLS. */
async function connect({ host, port, ssl }) {
  if (port === 993 || (ssl && port !== 143)) {
    const socket = tls.connect({ host, port, servername: host });
    await new Promise((res, rej) => socket.once("secureConnect", res).once("error", rej));
    const c = new ImapConnection(socket);
    await c.greeting();
    return c;
  }
  const raw = net.connect({ host, port });
  await new Promise((res, rej) => raw.once("connect", res).once("error", rej));
  const c = new ImapConnection(raw);
  await c.greeting();
  await c.command("STARTTLS");
  raw.removeAllListeners("data");
  raw.removeAllListeners("error");
  raw.removeAllListeners("close");
  const secure = tls.connect({ socket: raw, servername: host });
  await new Promise((res, rej) => secure.once("secureConnect", res).once("error", rej));
  c.attach(secure);
  return c;
}

/**
 * Sucht den Entwurfsordner: zuerst über SPECIAL-USE \Drafts, sonst über
 * gängige Namen.
 * @param {string} listing Antwort auf LIST "" "*"
 * @returns {string}
 */
function draftsMailbox(listing) {
  const boxes = [];
  for (const line of listing.split("\r\n")) {
    const m = line.match(/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.+)$/i);
    if (!m) continue;
    let name = m[2].trim();
    if (name.startsWith('"')) name = name.slice(1, -1).replace(/\\(["\\])/g, "$1");
    boxes.push({ flags: m[1].toLowerCase(), name });
  }
  const special = boxes.find((b) => b.flags.includes("\\drafts"));
  if (special) return special.name;
  for (const guess of ["Drafts", "INBOX.Drafts", "[Gmail]/Drafts"]) {
    if (boxes.some((b) => b.name === guess)) return guess;
  }
  throw new Error("Entwurfsordner auf dem IMAP-Server nicht gefunden.");
}

/**
 * Legt die MIME-Nachricht als Entwurf (\Draft \Seen) im Entwurfsordner ab.
 * @param {{ host: string, port: number, ssl: boolean, user: string, password: string, mime: string }} o
 * @returns {Promise<string>} Name des Entwurfsordners
 */
export async function imapAppendDraft({ host, port, ssl, user, password, mime }) {
  const c = await connect({ host, port, ssl });
  try {
    await c.command(`LOGIN ${q(user)} ${q(password)}`);
    const box = draftsMailbox(await c.command('LIST "" "*"'));
    await c.command(`APPEND ${q(box)} (\\Draft \\Seen)`, mime);
    await c.command("LOGOUT").catch(() => {});
    return box;
  } finally {
    c.close();
  }
}
