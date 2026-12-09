import { ReplyQuote } from "@mcps/common";

/** Fahnenfarben in der Reihenfolge von Apple Mails flag index 0-6. */
export const FLAG_NAMES = ["rot", "orange", "gelb", "grün", "blau", "lila", "grau"];

/**
 * Apple Mail speichert die Fahnenfarbe auf IMAP-Servern als drei Schlüsselwörter,
 * deren Bits den flag index ergeben: Bit0 = 1, Bit1 = 2, Bit2 = 4. Rot ist 0,
 * also eine Fahne ganz ohne Bits.
 */
export const COLOR_BITS = ["$MailFlagBit0", "$MailFlagBit1", "$MailFlagBit2"];

/**
 * Ausgabeformate, so nah an apple-mail wie möglich, damit Modell und Policy
 * dieselben Zeilen sehen.
 */
export class MessageFormat {
  /**
   * Fahnenfarbe aus den Flags, oder -1 ohne Fahne.
   * @param {Set<string>} flags
   * @returns {number}
   */
  static flagIndex(flags) {
    if (!flags.has("\\Flagged")) return -1;
    return COLOR_BITS.reduce((n, bit, i) => (flags.has(bit) ? n | (1 << i) : n), 0);
  }

  /**
   * Schlüsselwörter für eine Farbe: welche setzen, welche entfernen.
   * @param {number} index 0-6
   * @returns {{ add: string[], remove: string[] }}
   */
  static colorChange(index) {
    const add = [], remove = [];
    COLOR_BITS.forEach((bit, i) => ((index >> i) & 1 ? add : remove).push(bit));
    return { add, remove };
  }

  /** "•" für ungelesen, "⚑ farbe" für geflaggt. */
  static status(flags) {
    let s = flags.has("\\Seen") ? "" : "•";
    const fi = MessageFormat.flagIndex(flags);
    if (fi >= 0) s += ` ⚑ ${FLAG_NAMES[fi]}`;
    return s.trim();
  }

  /** "Name <adresse>" bzw. "adresse" aus einem Umschlag-Eintrag. */
  static person(p) {
    if (!p) return "";
    if (p.name && p.address) return `${p.name} <${p.address}>`;
    return p.address || p.name || "";
  }

  /** @param {object} envelope */
  static sender(envelope) {
    return MessageFormat.person(envelope?.from?.[0]);
  }

  /** @param {Date} d */
  static day(d) {
    return ReplyQuote.isoMinute(d).slice(0, 10);
  }

  /** @param {Date} d */
  static minute(d) {
    return ReplyQuote.isoMinute(d);
  }

  /** Langes deutsches Datum, etwa "Dienstag, 9. Dezember 2026 um 10:00:00". */
  static longDate(d) {
    return new Intl.DateTimeFormat("de-DE", { dateStyle: "full", timeStyle: "medium" }).format(d);
  }

  /**
   * Namen der Anhänge aus der BODYSTRUCTURE.
   * @param {object} node
   * @returns {string[]}
   */
  static attachmentNames(node) {
    const names = [];
    const walk = (n) => {
      if (!n) return;
      const name = n.dispositionParameters?.filename || n.parameters?.name;
      if (name && (n.disposition === "attachment" || !String(n.type ?? "").startsWith("text/"))) names.push(name);
      for (const c of n.childNodes ?? []) walk(c);
    };
    walk(node);
    return names;
  }

  /** Nackte message id aus dem Umschlag ("<id>" ohne Klammern). */
  static messageId(envelope) {
    return ReplyQuote.normalizeMessageId(envelope?.messageId ?? "");
  }
}
