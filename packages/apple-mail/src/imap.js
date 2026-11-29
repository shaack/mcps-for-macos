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

import tls from "node:tls";
import net from "node:net";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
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
// MIME

const MIME_TYPES = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".zip": "application/zip",
  ".json": "application/json",
  ".xml": "application/xml",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ics": "text/calendar",
};

const isAscii = (s) => /^[\x20-\x7e]*$/.test(s);

/**
 * RFC 2047: Text als eine oder mehrere "=?UTF-8?B?…?="-Wörter, je höchstens
 * 75 Zeichen, ohne ein Zeichen zu zerteilen. Reines ASCII bleibt unverändert.
 * @param {string} text
 * @returns {string}
 */
function encodeWord(text) {
  if (isAscii(text)) return text;
  const words = [];
  let chunk = "";
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

/**
 * "Name <a@b>" bzw. "a@b" als Kopfzeilenwert, Name nach RFC 2047.
 * @param {string} raw
 * @returns {string}
 */
function encodeAddress(raw) {
  const m = String(raw).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (!m) return String(raw).trim();
  const [, name, addr] = m;
  if (!name) return `<${addr}>`;
  return isAscii(name) ? `"${name.replace(/(["\\])/g, "\\$1")}" <${addr}>` : `${encodeWord(name)} <${addr}>`;
}

/**
 * Quoted-printable für UTF-8-Text, Zeilen mit CRLF, höchstens 76 Zeichen.
 * @param {string} text
 * @returns {string}
 */
function quotedPrintable(text) {
  const out = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const bytes = Buffer.from(line, "utf8");
    const tokens = [];
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      const last = i === bytes.length - 1;
      const plain = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last);
      tokens.push(plain ? String.fromCharCode(b) : "=" + b.toString(16).toUpperCase().padStart(2, "0"));
    }
    let cur = "";
    for (const t of tokens) {
      if (cur.length + t.length > 75) {
        out.push(cur + "=");
        cur = "";
      }
      cur += t;
    }
    out.push(cur);
  }
  return out.join("\r\n");
}

/** @param {Buffer} buf */
function base64Lines(buf) {
  return (buf.toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
}

/** RFC 5322-Datum in lokaler Zeitzone. */
function rfcDate(d = new Date()) {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const tz = (off >= 0 ? "+" : "-") + p(Math.floor(Math.abs(off) / 60)) + p(Math.abs(off) % 60);
  return `${days[d.getDay()]}, ${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${tz}`;
}

/**
 * Baut die MIME-Nachricht eines Entwurfs: Klartext (UTF-8, quoted-printable),
 * mit Anhängen als multipart/mixed. Zitate stehen als "> "-Zeilen im Text, so
 * wie Mail sie im Klartext selbst schreibt und als Zitat anzeigt.
 * @param {object} o
 * @param {string} o.from "Name <a@b>"
 * @param {string[]} o.to
 * @param {string[]} [o.cc]
 * @param {string[]} [o.bcc]
 * @param {string} o.subject
 * @param {string} o.body
 * @param {string} [o.inReplyTo] Message-Id des Originals mit spitzen Klammern
 * @param {string} [o.references] References-Kette inklusive Original
 * @param {string[]} [o.attachments] absolute Pfade
 * @returns {string}
 */
export function buildDraftMime({ from, to, cc = [], bcc = [], subject, body, inReplyTo = "", references = "", attachments = [] }) {
  const domain = (from.match(/@([^>\s]+)/) ?? [, "localhost"])[1];
  const headers = [
    `From: ${encodeAddress(from)}`,
    `To: ${to.map(encodeAddress).join(", ")}`,
    cc.length ? `Cc: ${cc.map(encodeAddress).join(", ")}` : "",
    bcc.length ? `Bcc: ${bcc.map(encodeAddress).join(", ")}` : "",
    `Subject: ${encodeWord(subject)}`,
    `Date: ${rfcDate()}`,
    `Message-Id: <${randomUUID().toUpperCase()}@${domain}>`,
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : "",
    references ? `References: ${references}` : "",
    "Mime-Version: 1.0",
    "X-Uniform-Type-Identifier: com.apple.mail-draft",
  ].filter(Boolean);
  const textPart = ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", quotedPrintable(body)];
  if (attachments.length === 0) {
    return [...headers, ...textPart].join("\r\n") + "\r\n";
  }
  const boundary = `Apple-Mail=_${randomUUID().toUpperCase()}`;
  const parts = [`--${boundary}`, ...textPart];
  for (const p of attachments) {
    const name = basename(p);
    const type = MIME_TYPES[extname(p).toLowerCase()] ?? "application/octet-stream";
    const encName = isAscii(name) ? `"${name.replace(/"/g, "")}"` : encodeWord(name);
    const starName = isAscii(name) ? "" : `;\r\n\tfilename*=utf-8''${encodeURIComponent(name)}`;
    parts.push(
      `--${boundary}`,
      `Content-Type: ${type}; name=${encName}`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename=${encName}${starName}`,
      "",
      base64Lines(readFileSync(p)),
    );
  }
  parts.push(`--${boundary}--`, "");
  return [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", ...parts].join("\r\n");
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
