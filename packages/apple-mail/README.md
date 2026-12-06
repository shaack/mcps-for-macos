# @mcps/apple-mail

MCP-Server, der Apple Mail per AppleScript kapselt: Nachrichten finden und lesen,
Anhänge ablegen, flaggen, verschieben, Antwort-Entwürfe schreiben. Ohne
Zugangsdaten, weil Apple Mail eine vollständige AppleScript-Schnittstelle hat und
die Konten bereits eingerichtet sind.

Die Tools sind absichtlich workflow-neutral. Was ein Postfach bedeutet, welche
Fahnenfarbe wofür steht und wohin abgelegt wird, entscheidet der Aufrufer über
Parameter, nicht der Server.

Installation und Registrierung: siehe [Wurzel-README](../../README.md).

## Tools

| Tool | Zweck |
|------|-------|
| `list_mailboxes` | Alle Konten und Mailboxen als `<Konto>:<Mailbox>` auflisten |
| `list_messages` | Zeitfenster auflisten, neueste zuerst, mit Status (`•` ungelesen, `⚑` geflaggt) und `message:`-URL je Zeile; `unreadOnly` schränkt auf Ungelesenes ein |
| `search_messages` | Im Zeitfenster nach Absender-Stichworten (`senderKeys`), nur geflaggten Nachrichten oder einer Fahnenfarbe (`flagColor`) suchen, mit Anhangnamen und Flaggen-Markierung (⚑) |
| `list_correspondence` | Gesamten Schriftwechsel mit einer Adresse chronologisch zeigen, eingegangen und gesendet gemeinsam (`←` / `→`). Gesendete Mails werden über An und Kopie gefunden; ohne `mailboxes` kommen die Gesendet-Ordner aus `sentMailboxes` dazu |
| `get_message_by_id` | Eine Nachricht über ihre message id lesen: Kopf mit Empfängern (`To`, `Cc`), Fundort `Konto:Mailbox` und Text; mit `headers: "auth"` zusätzlich die Kopfzeilen für eine Echtheitsprüfung (`Authentication-Results` mit SPF/DKIM/DMARC, `Received`-Kette, `Return-Path`, `Reply-To`), mit `headers: "all"` alle |
| `get_message_body` | Klartext-Inhalt der ersten passenden Nachricht lesen, gefunden über Betreff oder Absender; Kopf mit Empfängern |
| `save_attachment` | Ersten passenden Anhang unter festem Zielpfad speichern; Endungsfilter `endsWith` (Vorgabe `.pdf`) |
| `save_attachments_by_id` | Alle Anhänge einer per message id bestimmten Nachricht speichern, beliebige Dateitypen |
| `create_draft` | E-Mail-Entwurf anlegen, per Vorgabe still im Entwurfsordner (`visible: true` öffnet ein Fenster); mit `inReplyTo` (message id) als Antwort mit vorbelegtem Empfänger, Absenderkonto, `Re:`-Betreff und Zitatblock (`quote` für Teilzitate, `quote: false` für keins); Signatur je Konto aus `config.json`; Anhänge über `attachments` als absolute POSIX-Pfade |
| `flag_message` | Fahne an genau einer Nachricht setzen/entfernen, optional mit Farbe; bei mehrdeutigem Schlüssel passiert nichts |
| `mark_read` | Nachrichten auf gelesen/ungelesen setzen, einzeln oder für ein ganzes Zeitfenster |
| `move_message` | Nachricht in eine andere Mailbox verschieben, etwa in eine Ablage; fehlende Zielordner werden angelegt |

Kein Tool sendet eine Mail. Antworten entstehen immer als Entwurf, das
Abschicken machst du selbst in Mail. Entwürfe landen per Vorgabe still im
Entwurfsordner; `visible: true` öffnet sie stattdessen in einem Fenster.

### Nachrichten referenzieren

Nachrichten werden am besten über ihre **message id** adressiert, nicht über
Betreffs. `list_messages`, `list_correspondence` und `get_message_by_id` geben
sie als klickbare `message:%3Cid%3E`-URL aus. Diese URL nehmen
`get_message_by_id`, `flag_message`, `mark_read`, `save_attachments_by_id` und
`move_message` entgegen, ebenso die rohe id und die
Form `<id>`. Wo `messageId` gesetzt ist, hat sie Vorrang vor `subjKey` und
`senderKey`.

## Konfiguration

Die Vorgabe-Mailboxen stehen in einer lokalen `config.json`, die nicht
eingecheckt wird. Vorlage kopieren und die eigenen Konten eintragen:

```bash
cp config.example.json config.json
```

Format je Eintrag `<Konto>:<Mailbox>`; die exakten Namen liefert `list_mailboxes`.
Fehlt die Datei, greifen generische Platzhalter. Alternativ übergibt der Aufrufer
die Mailboxen je Tool direkt im `mailboxes`-Parameter.

Zwei Fallstricke bei den Vorgaben:

- **Gesendet-Ordner** stehen meist nicht in der Vorgabe, weil sie die meisten Suchen nur aufblähen. `list_correspondence` braucht sie aber, sonst zeigt es nur die eingegangene Hälfte. Dafür gibt es in der `config.json` den eigenen Schlüssel `sentMailboxes`; `list_correspondence` nimmt diese Ordner ohne `mailboxes`-Angabe automatisch dazu.
- **Postfächer je Aufgabe.** Die Vorgabe deckt selten alle Konten ab. Entweder
  je Aufruf die passenden Postfächer mitgeben oder die `config.json` erweitern.
  Je mehr Mailboxen in der Vorgabe stehen, desto langsamer wird jede Suche.

### Entwürfe per IMAP

Mail packt jeden per AppleScript gesetzten Inhalt einer neuen Mail in einen unsichtbaren `<blockquote type="cite">`. Auf dem Mac fällt das nicht auf, iOS zeigt den Text aber lila als Zitat, und beim Senden bekommt der Klartext ein `> ` vor jede Zeile. `create_draft` legt Entwürfe deshalb bevorzugt selbst per IMAP in den Entwurfsordner. Antworten tragen dabei `In-Reply-To` und `References` und erscheinen im richtigen Verlauf.

Dafür braucht es je Absenderkonto ein Passwort im Schlüsselbund, Server, Port und Benutzername liest der Server aus dem Mail-Konto:

```bash
security add-generic-password -s mcp-apple-mail-imap -a shaack@example.com -w
```

Bei iCloud und Gmail ist das ein App-spezifisches Passwort. Konten ohne Eintrag und `visible: true` laufen weiter über AppleScript, die Rückmeldung des Tools weist dann darauf hin.

## Beispielabläufe

Zwei Muster, wie sich die Tools kombinieren lassen. Beides sind Beispiele, keine
eingebauten Abläufe; Fahnenfarben und Ordnernamen legt der Aufrufer fest.

**Dokumente aus Anhängen sammeln**

1. `list_mailboxes` für die exakten Namen.
2. `search_messages` mit `senderKeys` und `fromDate`, um zu sehen, was mit Anhang
   vorliegt (Anhangnamen in `ATT{...}`).
3. Pro Treffer `save_attachment` mit `subjKey`, `attKey` und `destPath`.
4. Erledigte Nachricht mit `flag_message` markieren; der nächste Lauf findet sie
   über `search_messages` mit `flaggedOnly` oder `flagColor` wieder.

**Anfragen beantworten**

1. `list_messages` mit `unreadOnly` für das noch Unbearbeitete.
2. Pro Nachricht `get_message_by_id`; hängen Bilder dran,
   `save_attachments_by_id` in einen Arbeitsordner und ansehen.
3. Bei bekannten Gegenübern `list_correspondence` für den bisherigen Verlauf.
4. `create_draft` mit `inReplyTo` (die message id aus Schritt 1) schreibt die
   Antwort als Entwurf. Empfänger, Absenderkonto und Betreff (`Re: …`) kommen aus
   dem Original, der Originaltext steht als Zitatblock wie in Mail unter dem Text
   (Kopfzeile `Am 3. Okt. 2026 um 21:13 schrieb …:` oder `On 3. Oct 2026, at
   21:13, … wrote:`, dann Leerzeile und Text, alles mit `> `; die Sprache folgt
   `lang` oder wird aus dem Antworttext geraten). `quote` zitiert nur die angegebenen Stellen,
   `quote: false` lässt den Block weg, wenn `body` schon inline zitiert. Die
   Signatur des Absenderkontos kommt aus `signatures` in `config.json`, Mail
   fügt bei per AppleScript gesetztem Inhalt keine eigene an. Bewusst nicht über
   AppleScripts `reply`: das öffnet immer ein Fenster, und Threading-Header lassen
   sich per AppleScript ohnehin nicht setzen.
5. Nach dem Absenden `flag_message` und `move_message` in eine Ablage, damit der
   Posteingang nur Unerledigtes enthält.
