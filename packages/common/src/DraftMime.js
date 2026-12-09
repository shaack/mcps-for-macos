// MIME-Nachricht eines Mail-Entwurfs bauen: Klartext (UTF-8, quoted-printable),
// mit Anhängen als multipart/mixed. Genutzt von apple-mail und imap-mail, die
// den Entwurf beide per IMAP APPEND in den Entwurfsordner legen.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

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

export class DraftMime {
  /** @param {string} s */
  static isAscii(s) {
    return /^[\x20-\x7e]*$/.test(s);
  }

  /**
   * RFC 2047: Text als eine oder mehrere "=?UTF-8?B?…?="-Wörter, je höchstens
   * 75 Zeichen, ohne ein Zeichen zu zerteilen. Reines ASCII bleibt unverändert.
   * @param {string} text
   * @returns {string}
   */
  static encodeWord(text) {
    if (DraftMime.isAscii(text)) return text;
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
   * Zeilenumbrüche werden abgelehnt, sie würden eigene Kopfzeilen einschleusen.
   * @param {string} raw
   * @returns {string}
   */
  static encodeAddress(raw) {
    if (/[\r\n]/.test(String(raw))) throw new Error(`Adresse mit Zeilenumbruch abgelehnt: ${JSON.stringify(String(raw))}`);
    const m = String(raw).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
    if (!m) return String(raw).trim();
    const [, name, addr] = m;
    if (!name) return `<${addr}>`;
    return DraftMime.isAscii(name) ? `"${name.replace(/(["\\])/g, "\\$1")}" <${addr}>` : `${DraftMime.encodeWord(name)} <${addr}>`;
  }

  /**
   * Quoted-printable für UTF-8-Text, Zeilen mit CRLF, höchstens 76 Zeichen.
   * @param {string} text
   * @returns {string}
   */
  static quotedPrintable(text) {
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
  static base64Lines(buf) {
    return (buf.toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
  }

  /** RFC 5322-Datum in lokaler Zeitzone. */
  static rfcDate(d = new Date()) {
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
   * @param {Date} [o.date] nur für Tests: festes Datum
   * @param {string} [o.messageId] nur für Tests: feste Message-Id ohne Klammern
   * @param {string} [o.boundary] nur für Tests: feste MIME-Grenze
   * @returns {string}
   */
  static build({ from, to, cc = [], bcc = [], subject, body, inReplyTo = "", references = "", attachments = [], date = new Date(), messageId = "", boundary = "" }) {
    const domain = (from.match(/@([^>\s]+)/) ?? [, "localhost"])[1];
    const oneLine = (s) => String(s ?? "").replace(/[\r\n]+/g, " ");
    const headers = [
      `From: ${DraftMime.encodeAddress(from)}`,
      `To: ${to.map(DraftMime.encodeAddress).join(", ")}`,
      cc.length ? `Cc: ${cc.map(DraftMime.encodeAddress).join(", ")}` : "",
      bcc.length ? `Bcc: ${bcc.map(DraftMime.encodeAddress).join(", ")}` : "",
      `Subject: ${DraftMime.encodeWord(oneLine(subject))}`,
      `Date: ${DraftMime.rfcDate(date)}`,
      `Message-Id: <${messageId || `${randomUUID().toUpperCase()}@${domain}`}>`,
      inReplyTo ? `In-Reply-To: ${oneLine(inReplyTo)}` : "",
      references ? `References: ${oneLine(references)}` : "",
      "Mime-Version: 1.0",
      "X-Uniform-Type-Identifier: com.apple.mail-draft",
    ].filter(Boolean);
    const textPart = ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", DraftMime.quotedPrintable(body)];
    if (attachments.length === 0) {
      return [...headers, ...textPart].join("\r\n") + "\r\n";
    }
    const sep = boundary || `Apple-Mail=_${randomUUID().toUpperCase()}`;
    const parts = [`--${sep}`, ...textPart];
    for (const p of attachments) {
      const name = basename(p);
      const type = MIME_TYPES[extname(p).toLowerCase()] ?? "application/octet-stream";
      const encName = DraftMime.isAscii(name) ? `"${name.replace(/"/g, "")}"` : DraftMime.encodeWord(name);
      const starName = DraftMime.isAscii(name) ? "" : `;\r\n\tfilename*=utf-8''${encodeURIComponent(name)}`;
      parts.push(
        `--${sep}`,
        `Content-Type: ${type}; name=${encName}`,
        "Content-Transfer-Encoding: base64",
        `Content-Disposition: attachment; filename=${encName}${starName}`,
        "",
        DraftMime.base64Lines(readFileSync(p)),
      );
    }
    parts.push(`--${sep}--`, "");
    return [...headers, `Content-Type: multipart/mixed; boundary="${sep}"`, "", ...parts].join("\r\n");
  }
}
