#!/usr/bin/env node
// MCP-Server für Mail-Konten per IMAP, ohne Apple Mail. Tool-Namen und
// Parameter folgen apple-mail, damit Policies nach Tool-Namen weiter passen.
// Bewusst ohne Senden, Löschen und Verschieben. Was nicht in config.json
// steht (Konten, Mailboxen, Absender, Anhangordner), gibt es hier nicht.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MailConfig } from "./MailConfig.js";
import { ImapMail } from "./ImapMail.js";
import { PasswordStore } from "./PasswordStore.js";

let config;
try {
  config = MailConfig.load();
} catch (err) {
  process.stderr.write(`imap-mail: ${err.message}\n`);
  process.exit(1);
}
const mail = new ImapMail({ config });
const allowed = config.allMailboxes().join(", ");
const defaults = config.defaultMailboxes().join(", ");

const server = new McpServer({ name: "imap-mail", version: "0.1.0" });

function textResult(text) {
  return { content: [{ type: "text", text: PasswordStore.redact(text) || "(leer)" }] };
}
let pending = 0;
let inputClosed = false;
async function run(fn) {
  pending++;
  try {
    return textResult(await fn());
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: `Fehler: ${PasswordStore.redact(err?.message ?? String(err))}` }] };
  } finally {
    pending--;
    // Antwort erst ausliefern, dann beenden.
    if (inputClosed && pending === 0) setImmediate(shutdown);
  }
}
function shutdown() {
  mail.close().finally(() => process.exit(0));
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const mailboxesArg = (extra = "") =>
  z
    .array(z.string())
    .optional()
    .describe(`Mailboxen als "<Konto>:<Mailbox>", nur aus: ${allowed}. Vorgabe: ${defaults}${extra}`);
const messageIdArg = z.string().describe('message id (rohe id, "<id>" oder "message:%3Cid%3E"-URL)');

server.registerTool(
  "list_mailboxes",
  {
    title: "Mailboxen auflisten",
    description:
      "Listet die freigegebenen Mailboxen als \"<Konto>:<Mailbox>\"-Zeilen, Gesendet-Ordner eingeschlossen. " +
      "Nur diese Namen sind im mailboxes-Parameter der anderen Tools erlaubt.",
    inputSchema: {},
  },
  () => run(() => mail.listMailboxes())
);

server.registerTool(
  "list_messages",
  {
    title: "Nachrichten auflisten",
    description:
      "Listet Nachrichten eines Zeitfensters, neueste zuerst, eine Zeile pro Nachricht: " +
      "\"YYYY-MM-DD HH:MM | Status | Absender | Betreff | message:%3Cid%3E\". Status ist " +
      "\"•\" für ungelesen und \"⚑ farbe\" für geflaggt. Die message:-URL ist die eindeutige " +
      "Referenz für get_message_by_id, flag_message und mark_read. Ändert den Lesestatus nicht. " +
      "unreadOnly schränkt auf Ungelesenes ein.",
    inputSchema: {
      fromDate: date.optional().describe("Startdatum YYYY-MM-DD (inklusive); ohne Angabe zählt das Fenster von heute zurück"),
      days: z.number().int().positive().optional().describe("Länge des Zeitfensters in Tagen (Vorgabe 7)"),
      unreadOnly: z.boolean().optional().describe("Nur ungelesene Nachrichten"),
      mailboxes: mailboxesArg(),
    },
  },
  (args) => run(() => mail.listMessages(args))
);

server.registerTool(
  "search_messages",
  {
    title: "Nachrichten suchen",
    description:
      "Sucht Nachrichten in einem Zeitfenster und listet Treffer samt Anhangnamen (ATT{...}), " +
      "Flaggen-Markierung (⚑ plus Farbname) und message id. Filtert nach Absender-Stichworten, " +
      "nur geflaggten Nachrichten und/oder einer Fahnenfarbe (flagColor); ohne einen dieser Filter " +
      "käme alles zurück und wird abgelehnt. Für ein Zeitfenster ohne Filter ist list_messages der passendere Weg.",
    inputSchema: {
      senderKeys: z.array(z.string()).optional().describe('Absender-Stichworte, z. B. ["example.com", "Meier"]'),
      vendors: z.array(z.string()).optional().describe("Veralteter Name für senderKeys; greift nur, wenn senderKeys leer ist."),
      fromDate: date.describe("Startdatum des Zeitfensters, YYYY-MM-DD (inklusive)"),
      days: z.number().int().positive().optional().describe("Länge des Zeitfensters in Tagen (Vorgabe 91)"),
      flaggedOnly: z.boolean().optional().describe("Nur geflaggte Nachrichten"),
      flagColor: z
        .number()
        .int()
        .min(0)
        .max(6)
        .optional()
        .describe("Nur diese Fahnenfarbe (0=rot, 1=orange, 2=gelb, 3=grün, 4=blau, 5=lila, 6=grau); impliziert geflaggt"),
      mailboxes: mailboxesArg(),
    },
  },
  (args) => run(() => mail.searchMessages(args))
);

server.registerTool(
  "get_message_by_id",
  {
    title: "Nachricht per message id lesen",
    description:
      "Liefert Kopf (From, To, Cc, Subject, Date), Fundort (Konto:Mailbox) und Klartext-Inhalt der " +
      "Nachricht mit genau dieser message id. Ändert den Lesestatus nicht. Mit headers=\"auth\" kommen " +
      "die Kopfzeilen für eine Echtheitsprüfung dazu (Authentication-Results, Received-Kette, " +
      "Return-Path, Reply-To), mit headers=\"all\" alle rohen Kopfzeilen.",
    inputSchema: {
      messageId: messageIdArg,
      headers: z.enum(["none", "auth", "all"]).optional().describe('Rohe Kopfzeilen mitliefern (Vorgabe "none")'),
      maxChars: z.number().int().positive().optional().describe("Ausgabe auf so viele Zeichen kürzen (Vorgabe 20000)"),
      mailboxes: mailboxesArg(" (hier zusätzlich die Gesendet-Ordner)"),
    },
  },
  (args) => run(() => mail.getMessageById(args))
);

server.registerTool(
  "get_message_body",
  {
    title: "Mailtext lesen",
    description:
      "Liefert Kopf und Klartext der neuesten Nachricht, deren Betreff und/oder Absender passt. " +
      "Mindestens subjKey oder senderKey angeben; über die message id geht get_message_by_id. " +
      "Ändert den Lesestatus nicht.",
    inputSchema: {
      subjKey: z.string().optional().describe("Teilstring, der im Betreff vorkommen muss"),
      senderKey: z.string().optional().describe("Teilstring, der im Absender vorkommen muss"),
      maxChars: z.number().int().positive().optional().describe("Ausgabe auf so viele Zeichen kürzen (Vorgabe 20000)"),
      mailboxes: mailboxesArg(),
    },
  },
  (args) => run(() => mail.getMessageBody(args))
);

server.registerTool(
  "list_correspondence",
  {
    title: "Korrespondenz mit einer Adresse",
    description:
      "Listet den Schriftwechsel mit einer Adresse chronologisch (älteste zuerst), eingegangene und " +
      "gesendete Nachrichten gemeinsam: \"YYYY-MM-DD HH:MM | ← bzw. → | Betreff | message:%3Cid%3E\". " +
      "Ohne mailboxes werden alle freigegebenen Mailboxen samt Gesendet-Ordnern durchsucht.",
    inputSchema: {
      addressKey: z.string().describe('Adresse oder Teilstring, z. B. "person@example.com"'),
      days: z.number().int().positive().optional().describe("Wie weit zurück gesucht wird (Vorgabe 365)"),
      mailboxes: mailboxesArg(" plus Gesendet-Ordner"),
    },
  },
  (args) => run(() => mail.listCorrespondence(args))
);

server.registerTool(
  "create_draft",
  {
    title: "Entwurf anlegen",
    description:
      "Legt einen E-Mail-ENTWURF per IMAP im Entwurfsordner des Absenderkontos ab. Sendet bewusst NICHT. " +
      "Für Antworten inReplyTo (message id) setzen: dann sind to (Absender des Originals), from (Konto " +
      "des Originals) und subject (Re: …) vorbelegt, der Entwurf steht im Verlauf (In-Reply-To, References) " +
      "und der Originaltext folgt als Zitatblock (\"Am … schrieb …:\" bzw. \"On …, … wrote:\", alles mit \"> \"). " +
      "quote ersetzt den zitierten Text durch die relevanten Stellen, quote: false lässt den Block weg. " +
      "Die Signatur des Kontos aus der Konfiguration wird angehängt. Ohne inReplyTo mindestens eine to-Adresse. " +
      `Absender (from) nur aus: ${config.accounts.map((a) => a.address).join(", ")}.`,
    inputSchema: {
      to: z.array(z.string()).optional().describe("Empfängeradressen (Pflicht ohne inReplyTo)"),
      inReplyTo: z.string().optional().describe('message id der Anfrage, z. B. "message:%3Cid%3E"'),
      quote: z
        .union([z.string(), z.literal(false)])
        .optional()
        .describe("Nur mit inReplyTo: Text, der statt der ganzen Originalmail zitiert wird, oder false für keinen Zitatblock"),
      signature: z.boolean().optional().describe("false unterdrückt die Konto-Signatur (Vorgabe true)"),
      lang: z.enum(["de", "en"]).optional().describe("Sprache der Zitat-Kopfzeile; ohne Angabe aus dem Antworttext geraten"),
      mailboxes: mailboxesArg(" (nur mit inReplyTo: wo das Original gesucht wird)"),
      cc: z.array(z.string()).optional().describe("CC-Adressen"),
      bcc: z.array(z.string()).optional().describe("BCC-Adressen"),
      subject: z.string().optional().describe("Betreff"),
      body: z.string().optional().describe("Nachrichtentext (Klartext)"),
      from: z.string().optional().describe("Absenderkonto (Adresse); Vorgabe: Konto des Originals bzw. das einzige Konto"),
      attachments: z
        .array(z.string())
        .optional()
        .describe("Anhänge als absolute Pfade, nur aus den in der Konfiguration freigegebenen Ordnern (attachmentDirs)"),
    },
  },
  (args) => run(() => mail.createDraft(args))
);

server.registerTool(
  "flag_message",
  {
    title: "Nachricht flaggen",
    description:
      "Setzt oder entfernt die Fahne an GENAU EINER Nachricht, optional mit Farbe (flagIndex 0-6: rot, " +
      "orange, gelb, grün, blau, lila, grau, wie Apple Mail sie anzeigt). Passt der Schlüssel auf mehrere " +
      "Nachrichten, wird nichts geändert und die Mehrdeutigkeit gemeldet. Mindestens messageId, subjKey " +
      "oder senderKey; messageId hat Vorrang. Verändert die Nachricht.",
    inputSchema: {
      messageId: messageIdArg.optional(),
      subjKey: z.string().optional().describe("Teilstring, der im Betreff vorkommen muss"),
      senderKey: z.string().optional().describe("Teilstring, der im Absender vorkommen muss"),
      flagged: z.boolean().optional().describe("true = flaggen (Vorgabe), false = Fahne entfernen"),
      flagIndex: z.number().int().min(0).max(6).optional().describe("Fahnenfarbe 0-6 (nur bei flagged=true)"),
      mailboxes: mailboxesArg(),
    },
  },
  (args) => run(() => mail.flagMessage(args))
);

server.registerTool(
  "mark_read",
  {
    title: "Als gelesen/ungelesen markieren",
    description:
      "Setzt Nachrichten auf gelesen (Vorgabe) oder ungelesen. Entweder genau eine Nachricht per " +
      "messageId oder mit allInWindow alle Nachrichten eines Zeitfensters. Das einzige Tool, das den " +
      "Lesestatus ändert.",
    inputSchema: {
      messageId: messageIdArg.optional(),
      read: z.boolean().optional().describe("true = gelesen (Vorgabe), false = ungelesen"),
      allInWindow: z.boolean().optional().describe("Statt einer messageId: alle Nachrichten im Zeitfenster markieren"),
      fromDate: date.optional().describe("Startdatum YYYY-MM-DD (nur mit allInWindow)"),
      days: z.number().int().positive().optional().describe("Länge des Zeitfensters in Tagen (nur mit allInWindow, Vorgabe 7)"),
      mailboxes: mailboxesArg(),
    },
  },
  (args) => run(() => mail.markRead(args))
);

const transport = new StdioServerTransport();
await server.connect(transport);

// Endet die Verbindung zum Host, offene IMAP-Verbindungen sofort schließen,
// statt bis zum Ablauf von keepAlive weiterzulaufen.
// Laufende Aufrufe werden noch beantwortet.
process.stdin.on("end", () => {
  inputClosed = true;
  if (pending === 0) shutdown();
});
