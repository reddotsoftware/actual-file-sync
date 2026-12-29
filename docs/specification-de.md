# File Sync – Spezifikation für den CAMT.053-Import in Actual Budget

## Ausgangslage und Ziel

Bankauszüge werden von Hand heruntergeladen und in `pending/` kopiert. Ein separater Docker-Dienst soll sie automatisch dem richtigen Konto in einem bestehenden Actual-Budget zuordnen, die Buchungen importieren und das Budget mit dem lokalen Actual-Server synchronisieren. An den Ordnern und Logs ist erkennbar, welche Dateien verarbeitet wurden und welche geprüft werden müssen.

## Anwenderanforderungen

1. Ich kann einen oder mehrere CAMT.053-Auszüge einzeln oder gebündelt als ZIP ablegen. Ich muss die Dateien weder umbenennen noch mit einer bestimmten Endung versehen.
2. Ich kann den Kopiervorgang im Explorer oder über eine Freigabe wie bisher durchführen. Der Dienst wartet, bis die Dateien eine einstellbare Zeit unverändert sind.
3. Ich kann pro IBAN einen Actual-Kontonamen und die erwartete Buchungswährung festlegen. Auszüge für mehrere Konten können im selben ZIP liegen.
4. Ich sehe Sammelbuchungen wie beim manuellen Actual-Import als einzelne Transaktionen mit korrektem Betrag, Buchungsdatum, Zahlungsempfänger und Verwendungszweck.
5. Ich kann überlappende oder erneut abgelegte Auszüge importieren. Actual gleicht vorhandene Buchungen ab, führt meine Regeln aus und überspringt bereits gelöschte Buchungen, wenn sie beim erneuten Import wiedererkannt werden.
6. Ich sehe eine Datei erst nach erfolgreicher Synchronisierung in `done/`. Bei einem vorübergehenden Serverfehler muss ich die Datei nicht erneut ablegen.
7. Ich finde fehlerhafte Dateien in `error/` und kann den Fehler im Log nachvollziehen. Nach einer Korrektur kann ich die Datei erneut in `pending/` ablegen.
8. Ich kann Log-Level und Aufbewahrungsdauer einstellen. Bei einer Namenskollision bleiben beide Dateien erhalten.
9. Ich kann den Importer separat vom bestehenden Actual-Server betreiben und Zugangsdaten über eine lokale `.env` bereitstellen.

## Verarbeitung

### Eingabe und Vorprüfung

- Der Dienst prüft `pending/` per Polling. Vor dem ersten Leseversuch müssen Dateigrösse und Änderungszeit mindestens `settleTimeMs` unverändert sein. Ändert sich die Datei erneut, beginnt die Ruhezeit von vorn.
- Die Erkennung erfolgt anhand des Dateiinhalts. Unterstützt werden CAMT.053-XML und ZIP-Archive mit einem oder mehreren CAMT.053-Auszügen. Auszüge können in ZIP-Unterordnern liegen. Passwortgeschützte und verschachtelte Archive werden abgewiesen.
- Scheitert die Prüfung des Dateiinhalts, wartet der Dienst ein weiteres Ruhefenster und prüft erneut. Ist der Inhalt weiterhin ungültig, verschiebt er die Eingabedatei nach `error/`.
- Eine Eingabedatei ist das einzelne XML oder das gesamte ZIP. Vor der ersten Änderung in Actual prüft der Dienst bei einem ZIP alle enthaltenen Auszüge und löst alle Zielkonten auf. Ist ein Auszug ungültig, erfolgt für diese Eingabedatei kein Import.
- Pro Auszug bestimmt die im CAMT-Kontoblock ausgewiesene IBAN das Zielkonto. Die IBAN muss in `config.yaml` zugeordnet sein und der hinterlegte Actual-Kontoname muss im geladenen Budget genau ein Konto bezeichnen. Eine fehlende oder unbekannte IBAN, ein fehlender oder mehrdeutiger Kontoname oder eine abweichende Buchungswährung führt nach `error/`. Massgeblich ist die Währung der Kontobuchung. Ein zusätzlich ausgewiesener Fremdwährungsbetrag wird nicht als Kontobetrag importiert.

### Transaktionen und Dublettenabgleich

- Der Dienst übernimmt nur gebuchte Posten und kennzeichnet sie in Actual als `cleared`. Das Buchungsdatum stammt vom Auszugsposten und gilt auch für dessen Einzelzahlungen. Fehlt es bei einem gebuchten Posten, ist die Eingabedatei fehlerhaft.
- Ein einzelner gebuchter Posten ergibt eine Actual-Transaktion. Bei einem Sammelposten ergibt jede enthaltene Einzelzahlung eine Transaktion. Der Sammelbetrag dient zur Prüfung der Summe der Einzelbeträge. Fehlt ein Einzelbetrag oder stimmt die Summe nicht mit dem gebuchten Betrag überein, geht die Eingabedatei nach `error/`.
- Belastungen sind in Actual negativ, Gutschriften positiv. Der Betrag wird in die ganzzahlige Darstellung von Actual umgerechnet. Als Zahlungsempfänger gilt der Name der Gegenpartei. Fehlt er, wird `AddtlTxInf` verwendet, bei Einzelbuchungen ohne `AddtlTxInf` ersatzweise `AddtlNtryInf`.
- Die Notiz beginnt mit dem Verwendungszweck. Freitext, strukturierte Zahlungsreferenzen und ergänzende Verwendungszwecktexte erscheinen in dieser Reihenfolge. Identische Angaben erscheinen einmal. Anschliessend folgt höchstens ein Zusatztext mit derselben Priorität wie beim Zahlungsempfänger. Wurde er bereits als Zahlungsempfänger verwendet oder stimmt er mit einer Angabe im Verwendungszweck überein, entfällt er in der Notiz. Alle Teile stehen auf einer Zeile und sind durch ` | ` getrennt. Zeilenumbrüche in den Quelltexten werden durch Leerzeichen ersetzt. Bereits enthaltene Pipes bleiben erhalten.
- Jede Transaktion erhält eine reproduzierbare `imported_id`. Vorrang hat eine stabile und eindeutige Bankreferenz auf der Ebene der importierten Zahlung, zusammen mit der Kontozuordnung. Zwei Einzelzahlungen erhalten keine gemeinsame ID aus der Referenz ihres Sammelpostens.
- Fehlt eine stabile Referenz, verwendet der Importer den Fingerabdruck des ursprünglichen XML-Inhalts und die Position der Zahlung im XML. Die ID bleibt bei unverändertem XML unabhängig vom Dateinamen und der ZIP-Verpackung gleich. Bei einem neu erzeugten, überlappenden Auszug kann sich diese Ersatz-ID ändern. Dann greift der reguläre Abgleich von Actual.
- Der Import erfolgt über `importTransactions` des offiziellen Node.js-Clients. Actual führt die hinterlegten Regeln aus und gleicht die Buchungen mit vorhandenen Transaktionen ab. Für Wiederholungen gilt `reimportDeleted: false`. Bei einer bereits gelöschten Buchung setzt das Überspringen voraus, dass Actual sie beim neuen Import wiedererkennt. [Actual API-Referenz](https://actualbudget.org/docs/api/reference/#importtransactions) · [Actual-Dokumentation zum Dateiimport](https://actualbudget.org/docs/transactions/importing/)

### Synchronisierung und Ablage

| Ergebnis | Verhalten |
|---|---|
| Alle Auszüge der Eingabedatei wurden erfolgreich verarbeitet und mit Actual synchronisiert | Die Originaldatei wird nach `done/` verschoben. |
| Datei- oder Zuordnungsfehler in der Vorprüfung | Die Originaldatei wird nach `error/` verschoben. Das Log enthält den Grund. |
| Vorübergehender Actual- oder Verbindungsfehler | Die Originaldatei bleibt in `pending/`. Der erste Wiederholungsversuch erfolgt nach 30 Sekunden. Danach verdoppelt sich der Abstand bis zu einem Maximum von 15 Minuten. |
| Actual hat Buchungen angenommen, aber die Synchronisierung ist fehlgeschlagen oder ihr Ergebnis ist unklar | Die Datei bleibt in `pending/`. Der nächste Versuch verwendet dieselben Import-IDs. |

Bei einem ZIP mit mehreren Zielkonten kann Actual vor einem Ausfall bereits Buchungen für einzelne Konten angenommen haben. Die Vorprüfung verhindert Eingabefehler vor dem ersten Schreibvorgang. Für die Wiederaufnahme nach einem Teilerfolg ist der Abgleich über dieselben Import-IDs massgeblich.

Existiert in `done/` oder `error/` bereits eine Datei mit gleichem Namen, bleiben beide erhalten. Die neu verschobene Datei erhält einen eindeutigen Zeitstempel im Namen.

## Architektur und Betrieb

- TypeScript auf Node.js LTS. Der Container führt kompiliertes JavaScript aus. Der Importer läuft als eigener Docker-Compose-Dienst in einer Instanz und verarbeitet jeweils eine Eingabedatei. Ein eingehender Netzwerkport ist dafür nicht erforderlich.
- **Ordnerüberwachung.** Sie prüft die Dateistabilität, steuert die Verarbeitung und Wiederholungen und verschiebt Dateien nach `done/` oder `error/`.
- **CAMT-Verarbeitung.** Eine XML-Bibliothek liest die Auszüge. Der Importer prüft Konto, Währung, Beträge und Sammelposten und bereitet die Transaktionen für die öffentliche Actual-API auf.
- **Actual-Anbindung.** Sie lädt das konfigurierte Budget, löst die Zielkonten auf, importiert die Transaktionen und synchronisiert das Budget mit dem Server.
- Der Host stellt `pending/`, `done/`, `error/`, `logs/` und `config.yaml` bereit. Der lokale Budget-Cache des Actual-Clients liegt auf einem persistenten Volume.
- `pending/` ist die dauerhafte Warteschlange. Nach einem Neustart erkennt der Dienst dort verbliebene Dateien erneut. Laufende Wiederholungsintervalle beginnen von vorn.
- Der Dienst prüft die Konfiguration beim Start. Sind die Einstellungen ungültig, meldet er den Fehler und beendet sich vor der Verarbeitung. Änderungen an `config.yaml` und `.env` werden nach einem Neustart wirksam.

### Konfiguration und Logging

| Einstellung | Ablage und Wert |
|---|---|
| Ruhezeit beim manuellen Kopieren | `settleTimeMs` in `config.yaml`. Standard `10000` Millisekunden. |
| Kontozuordnung | Pro IBAN der genaue Actual-Kontoname und die erwartete Buchungswährung in `config.yaml`. |
| Actual-Verbindung | Server-URL und Budget-Sync-ID sind konfigurierbar. Sensible Werte stehen in `.env`. |
| Log-Level | `logLevel` in `config.yaml`. Zulässig sind `error`, `info` und `verbose`. Standard ist `error`. |
| Log-Aufbewahrung | `logRetentionDays` in `config.yaml`. Standard sind `90` Tage. Die Logs rotieren täglich. |

File Sync schreibt dieselben englischen JSON-Lines-Einträge mit UTC-Zeitstempeln in `logs/` und in das Docker-Log. Ein fehlgeschlagener Versuch enthält den Verarbeitungsschritt, den Grund, den Dateistatus, die Versuchszahl und die Wartezeit bis zur Wiederholung. Ist das Logverzeichnis nicht verfügbar, erscheint die Diagnose im Docker-Log.

| Level | Umfang |
|---|---|
| `error` | Fehler und deren Ursache. |
| `info` | Zusätzlich erkannte Dateien, geplante erneute Eingabeprüfungen und Importergebnisse. |
| `verbose` | Zusätzlich Details zur Dateiprüfung, zu ZIP-Einträgen, zur Kontozuordnung und zu Verarbeitungsschritten. |

Vollständige IBANs, Buchungstexte und Zugangsdaten erscheinen auf keinem Log-Level.

## Manuelle Abnahme

Die Funktionstests führt der Anwender in einem separaten Actual-Testbudget durch. Geprüft werden das Ergebnis im Budget, der Ablageordner der Originaldatei und die zugehörigen Logereignisse.

| Prüffall | Erwartetes Ergebnis |
|---|---|
| [Beispielauszug mit Sammelbuchung](../examples/camt053-sammelbuchung.xml) ablegen und dessen Test-IBAN einem CHF-Testkonto zuordnen | Zwei als `cleared` markierte Transaktionen über −100 CHF und −50 CHF mit Datum 18.12.2026 erscheinen im Zielkonto. Die Datei liegt nach der Synchronisierung in `done/`. |
| ZIP mit gültigen Auszügen für zwei zugeordnete Konten ablegen | Beide Konten erhalten die passenden Buchungen. Das ZIP wandert erst nach erfolgreicher Synchronisierung nach `done/`. |
| ZIP mit einer falschen Währung, unbekannten IBAN oder einem ungültigen Auszug ablegen | Das gesamte ZIP landet in `error/`. Auch die darin enthaltenen gültigen Auszüge werden nicht importiert. |
| Sammelposten mit fehlendem Einzelbetrag oder falscher Teilsumme ablegen | Die Datei landet in `error/`. Das Log nennt den Fehler. |
| Dasselbe XML erneut ablegen, anschliessend eine importierte Buchung löschen und das XML nochmals ablegen | Es entstehen keine Dubletten. Die gelöschte Buchung erscheint nicht erneut. Bei gleichem Dateinamen bleiben die bereits abgelegten Originale erhalten. |
| Eine passende Actual-Regel einrichten und einen neuen Auszug importieren | Die Regel wirkt beim Import auf die eingehende Buchung. |
| Actual während eines Imports oder einer Synchronisierung vorübergehend unerreichbar machen | Die Datei bleibt in `pending/`. Nach Wiederherstellung und erfolgreicher Synchronisierung liegt sie in `done/`. Bereits angelegte Buchungen werden nicht erneut angelegt. |
| Mit `error`, `info` und `verbose` starten und dieselben Verarbeitungsschritte auslösen | Die Logs sind strukturiert, auf Englisch und zeigen die je Level vorgesehenen Details. Sensible Felder fehlen auf allen Stufen. |

## Umfang der ersten Version

Der Dienst verarbeitet CAMT.053 und ZIP mit CAMT.053-Auszügen. Andere Kontoauszugsformate, Währungsumrechnung, direkter Abruf bei Banken, eine Weboberfläche und parallele Importinstanzen sind ausserhalb des vereinbarten Umfangs.
