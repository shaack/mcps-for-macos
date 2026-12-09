// Helfer für Antwort-Entwürfe und message ids, gemeinsam für apple-mail und
// imap-mail: Betreff, Sprache, Zitatblock im Stil von Apple Mail, Normalisieren
// der message id und Entfalten roher Kopfzeilen.

const MONTHS = {
  de: ["Jan.", "Feb.", "März", "Apr.", "Mai", "Juni", "Juli", "Aug.", "Sept.", "Okt.", "Nov.", "Dez."],
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
};

const DE_WORDS = new Set(["und", "der", "die", "das", "nicht", "ist", "sie", "ich", "mit", "für", "ein", "eine", "dass", "wird", "auf", "bei", "grüße", "hallo", "danke", "bitte"]);
const EN_WORDS = new Set(["and", "the", "not", "is", "you", "your", "with", "for", "that", "are", "this", "have", "hello", "thanks", "regards", "please", "games", "game", "it"]);

export class ReplyQuote {
  /**
   * Normalisiert eine message id: akzeptiert die rohe id, "<id>" und die
   * klickbare "message:%3Cid%3E"-URL, liefert die nackte id ohne Klammern.
   * @param {string} raw
   * @returns {string}
   */
  static normalizeMessageId(raw) {
    let id = String(raw ?? "").trim();
    id = id.replace(/^message:(\/\/)?/i, "");
    try {
      id = decodeURIComponent(id);
    } catch {
      // schon dekodiert (z. B. nacktes "<id>" mit %-fremden Zeichen), so lassen
    }
    return id.replace(/^</, "").replace(/>$/, "");
  }

  /**
   * Die klickbare Form einer message id, wie apple-mail sie ausgibt.
   * @param {string} id nackte id ohne Klammern
   * @returns {string}
   */
  static messageUrl(id) {
    return `message:%3C${id}%3E`;
  }

  /**
   * Fügt gefaltete Kopfzeilen (Fortsetzung beginnt mit Leerzeichen/Tab) zu je
   * einer Zeile zusammen.
   * @param {string} raw
   * @returns {string[]}
   */
  static unfoldHeaders(raw) {
    const lines = [];
    for (const line of raw.replace(/\r/g, "").split("\n")) {
      if (/^[ \t]/.test(line) && lines.length > 0) {
        lines[lines.length - 1] += " " + line.trim();
      } else if (line.trim() !== "") {
        lines.push(line);
      }
    }
    return lines;
  }

  /**
   * Zieht aus "Name <a@b.de>" die nackte Adresse, lässt alles andere unverändert.
   * @param {string} sender
   * @returns {string}
   */
  static addressOf(sender) {
    const m = String(sender ?? "").match(/<([^>]+)>/);
    return m ? m[1].trim() : String(sender ?? "").trim();
  }

  /**
   * Antwort-Betreff: vorhandenes Re:/AW:/Fwd:-Präfix bleibt, sonst "Re: " davor.
   * @param {string} subject
   * @returns {string}
   */
  static replySubject(subject) {
    const subj = String(subject ?? "").trim();
    return /^(re|aw|wg|fwd?):/i.test(subj) ? subj : `Re: ${subj}`;
  }

  /**
   * Rät die Sprache einer Antwort aus dem Text: Deutsch oder Englisch, über
   * häufige Funktionswörter. Bei Gleichstand oder zu wenig Text Deutsch.
   * @param {string} text
   * @returns {"de"|"en"}
   */
  static guessLang(text) {
    const words = String(text ?? "").toLowerCase().match(/[a-zäöüß']+/g) ?? [];
    let d = 0, e = 0;
    for (const w of words) {
      if (DE_WORDS.has(w)) d++;
      if (EN_WORDS.has(w)) e++;
    }
    return e > d ? "en" : "de";
  }

  /**
   * Lokales Datum als "YYYY-MM-DD HH:MM", die Form der DateIso-Zeile.
   * @param {Date} d
   * @returns {string}
   */
  static isoMinute(d) {
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /**
   * Kopfzeile des Zitats wie Mail sie schreibt, je Sprache:
   *   de: "Am 3. Okt. 2026 um 21:13 schrieb Name <a@b>:"
   *   en: "On 3. Oct 2026, at 21:13, Name <a@b> wrote:"
   * Grundlage ist dateIso ("YYYY-MM-DD HH:MM"); fehlt sie, der Datumstext.
   * @param {{ from: string, date: string, dateIso?: string }} original
   * @param {"de"|"en"} lang
   * @returns {string}
   */
  static quoteHeader(original, lang) {
    const m = String(original.dateIso ?? "").match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/);
    let when;
    if (m) {
      const [, y, mo, d, hm] = m;
      const month = MONTHS[lang][parseInt(mo, 10) - 1];
      when = lang === "en" ? `${parseInt(d, 10)}. ${month} ${y}, at ${hm}` : `${parseInt(d, 10)}. ${month} ${y} um ${hm}`;
    } else {
      when = original.date;
    }
    return lang === "en" ? `On ${when}, ${original.from} wrote:` : `Am ${when} schrieb ${original.from}:`;
  }

  /**
   * Zitatblock im Stil von Mail: Kopfzeile, Leerzeile und Text, alles mit "> "
   * davor, leere Zeilen als ">".
   * @param {{ from: string, date: string, dateIso?: string }} original
   * @param {string} text
   * @param {"de"|"en"} lang
   * @returns {string}
   */
  static quoteBlock(original, text, lang) {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").trim().split("\n");
    const quoted = lines.map((l) => (l.trim() === "" ? ">" : `> ${l.replace(/\s+$/, "")}`)).join("\n");
    return `> ${ReplyQuote.quoteHeader(original, lang)}\n>\n${quoted}`;
  }
}
