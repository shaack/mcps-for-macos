# @mcps/imap-mail

MCP-Server, der Mail-Konten direkt per IMAP liest und Entwürfe ablegt, ohne Apple Mail. Gedacht für eine Assistenz, die unter einem eigenen macOS-Benutzer läuft, nur ihre eigenen Postfächer sehen soll und auch als Hintergrunddienst ohne angemeldete Sitzung funktionieren muss.

Tool-Namen, Parameter, Ausgabeformate und message ids folgen [`apple-mail`](../apple-mail). Eine Policy, die Tools nach ihrem Namen einstuft, passt deshalb unverändert.

Installation und Registrierung: siehe [Wurzel-README](../../README.md).

## Grenzen

Die Konfiguration ist die Grenze des Servers. Was nicht in `config.json` steht, gibt es für das Modell nicht:

- **Konten:** nur die eingetragenen Adressen. `from` in `create_draft` muss eine davon sein.
- **Mailboxen:** nur die Ordner aus `mailboxes` und `sentMailboxes`. Jede andere Angabe im `mailboxes`-Parameter wird abgelehnt, auch der Entwurfsordner, solange er dort nicht steht. `list_mailboxes` zeigt die konfigurierte Liste, nicht die des Servers.
- **Anhänge:** nur Dateien aus den Ordnern in `attachmentDirs`, geprüft nach Auflösen symbolischer Links. Ohne `attachmentDirs` gibt es keine Anhänge.

Damit ist auch abgesichert, was eine Policy nach Tool-Namen nicht prüfen kann, nämlich die Argumente.

Bewusst fehlen Senden, Löschen und Verschieben. Antworten entstehen immer als Entwurf, abgeschickt wird von Hand.

Gelesen wird mit `EXAMINE` (Mailbox nur lesend geöffnet) und `BODY.PEEK`. Kein lesendes Tool ändert den Lesestatus, das tut nur `mark_read`.

## Tools

| Tool | Zweck |
|------|-------|
| `list_mailboxes` | Freigegebene Mailboxen als `<Konto>:<Mailbox>`, Gesendet-Ordner eingeschlossen |
| `list_messages` | Zeitfenster auflisten, neueste zuerst, mit Status (`•` ungelesen, `⚑ farbe` geflaggt) und `message:`-URL je Zeile; `unreadOnly` schränkt auf Ungelesenes ein |
| `search_messages` | Im Zeitfenster nach Absender-Stichworten (`senderKeys`), nur geflaggten Nachrichten oder einer Fahnenfarbe (`flagColor`) suchen, mit Anhangnamen, Fahne und `message:`-URL |
| `list_correspondence` | Schriftwechsel mit einer Adresse chronologisch, eingegangen und gesendet gemeinsam (`←` / `→`); ohne `mailboxes` samt Gesendet-Ordnern |
| `get_message_by_id` | Eine Nachricht über ihre message id lesen: Kopf, Fundort `Konto:Mailbox` und Text; `headers: "auth"` oder `"all"` liefert rohe Kopfzeilen dazu |
| `get_message_body` | Kopf und Text der neuesten Nachricht, die zu Betreff (`subjKey`) und/oder Absender (`senderKey`) passt |
| `create_draft` | Entwurf per IMAP APPEND im Entwurfsordner ablegen; mit `inReplyTo` als Antwort mit vorbelegtem Empfänger, Absenderkonto, `Re:`-Betreff, Zitatblock und Threading-Kopfzeilen; Signatur des Kontos aus der Konfiguration |
| `flag_message` | Fahne an genau einer Nachricht setzen oder entfernen, optional mit Farbe; bei mehrdeutigem Schlüssel passiert nichts |
| `mark_read` | Nachrichten auf gelesen oder ungelesen setzen, einzeln oder für ein ganzes Zeitfenster |

Unterschiede zu apple-mail:

- Es gibt kein `save_attachment`, `save_attachments_by_id` und `move_message`.
- `create_draft` kennt kein `visible`, ein Entwurf liegt immer still im Entwurfsordner.
- `search_messages` hängt die `message:`-URL an jede Zeile an.
- `get_message_body` nimmt bei mehreren Treffern die neueste Nachricht.

### Nachrichten referenzieren

Nachrichten werden über ihre **message id** adressiert, im selben Format wie bei apple-mail. Die Tools geben sie als `message:%3Cid%3E` aus und nehmen diese Form, die rohe id und `<id>` entgegen. Dieselbe Mail in mehreren Mailboxen erscheint nur einmal; `mark_read` und `flag_message` ändern alle Kopien. Eine Nachricht ganz ohne `Message-ID`-Kopfzeile erscheint mit `(ohne message id)` und lässt sich nur über `subjKey` oder `senderKey` ansprechen.

### Fahnenfarben

Apple Mail speichert die Farbe einer Fahne auf dem IMAP-Server als die Schlüsselwörter `$MailFlagBit0`, `$MailFlagBit1` und `$MailFlagBit2`, deren Bits den Index 0-6 ergeben (rot, orange, gelb, grün, blau, lila, grau). Der Server liest und setzt genau diese Schlüsselwörter, damit Mail auf Mac und iPhone dieselbe Farbe zeigt. Die Zuordnung ist ungeprüft: Sie stammt aus dem bekannten Verhalten von Apple Mail, ist aber weder gegen eine Quelle noch gegen ein echtes Postfach verifiziert, weil die Live-Tests nur lesen. Speichert ein Server die Schlüsselwörter nicht, meldet `flag_message` einen Fehler, statt still eine falsche Farbe zu hinterlassen.

## Konfiguration

Vorlage kopieren und die Konten eintragen; die `config.json` wird nicht eingecheckt:

```bash
cp config.example.json config.json
```

```json
{
  "accounts": [
    {
      "address": "assistant@example.com",
      "name": "Vorname Nachname",
      "host": "imap.example.com",
      "port": 993,
      "secure": true,
      "mailboxes": ["INBOX", "Archive"],
      "sentMailboxes": ["Sent"],
      "draftsMailbox": "Drafts",
      "signature": "Viele Grüße\nVorname Nachname",
      "password": { "keychain": "imap-mail" }
    }
  ],
  "attachmentDirs": []
}
```

| Schlüssel | Bedeutung |
|-----------|-----------|
| `address` | Adresse des Kontos, zugleich Absender und Präfix in `<Konto>:<Mailbox>` |
| `name` | Anzeigename im `From` der Entwürfe |
| `host`, `port`, `secure` | IMAP-Server; Port 993 heißt TLS (Vorgabe) |
| `user` | Anmeldename, Vorgabe ist `address` |
| `mailboxes` | Lesbare Ordner, zugleich Vorgabe für alle Tools |
| `sentMailboxes` | Gesendet-Ordner, lesbar, aber nur in `list_correspondence` und `get_message_by_id` automatisch dabei |
| `draftsMailbox` | Ziel für Entwürfe; ohne Angabe der Ordner mit `\Drafts` (SPECIAL-USE) |
| `signature` | Wird an jeden Entwurf angehängt (`signature: false` im Tool unterdrückt sie) |
| `password` | `{ "keychain": "<dienst>" }` oder `{ "file": "<absoluter pfad>" }`, siehe unten |
| `attachmentDirs` | Ordner, aus denen `create_draft` Anhänge nehmen darf |

Der Pfad der Konfiguration lässt sich mit der Umgebungsvariablen `IMAP_MAIL_CONFIG` setzen, etwa wenn ein anderer Benutzer den Server aus einem gemeinsamen Checkout startet. Ohne gültige Konfiguration startet der Server nicht.

Den Hostnamen so wählen, dass er zum TLS-Zertifikat des Servers passt. Eine Option, die Zertifikatsprüfung abzuschalten, gibt es absichtlich nicht. Mit `secure: false` (etwa Port 143) ist STARTTLS Pflicht; bietet der Server es nicht an, scheitert die Verbindung, bevor das Passwort gesendet wird.

### Passwörter

Aus dem **Schlüsselbund** des ausführenden Benutzers, Konto ist die Adresse:

```bash
security add-generic-password -s imap-mail -a assistant@example.com -w
```

Aus einer **Datei**, für Hintergrunddienste (LaunchDaemon, LaunchAgent ohne Anmeldung), deren Schlüsselbund gesperrt ist. Die Datei muss eine reguläre Datei (kein symbolischer Link) des ausführenden Benutzers mit Rechten 600 sein, sonst wird sie abgelehnt:

```bash
install -m 600 /dev/null ~/.config/imap-mail/assistant.pw
# Passwort hineinschreiben, eine Zeile
```

Passwörter werden nie geloggt oder ausgegeben. imapflow läuft ohne Logger, und Fehlermeldungen werden vor der Ausgabe von bekannten Passwörtern bereinigt.

## Verbindungen

Je Konto gibt es eine IMAP-Verbindung, die nach einem Aufruf 60 Sekunden offen bleibt und vom nächsten wiederverwendet wird. Der Aufbau kostet mehrere Roundtrips, bei langsamer Leitung einige Sekunden. Trennt der Server die Verbindung, wird beim nächsten Aufruf neu verbunden; nach einem Fehler wird sie verworfen.

## Tests

```bash
npm test -w @mcps/imap-mail
```

Die Unit-Tests laufen gegen eine Attrappe der IMAP-Sitzung (`test/FakeSession.js`) und prüfen Formate, die Grenzen der Konfiguration, dass lesende Tools nichts schreiben, Fahnen und Lesestatus, Entwürfe samt Threading sowie den Umgang mit Passwortdateien.

Ein lesender Test gegen das echte Konto aus der lokalen `config.json` läuft nur auf Wunsch. Er liest alle Nachrichten des letzten Jahres und prüft, dass sich der Lesestatus dabei nicht ändert:

```bash
IMAP_MAIL_LIVE=1 npm test -w @mcps/imap-mail
```
