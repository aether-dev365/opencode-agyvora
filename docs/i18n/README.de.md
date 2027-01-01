# Agyvora

**Beyond Agent Boundaries.**

[English](../../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

Agyvora verbindet Antigravity mit OpenCode. Im selben Chat können Sie Modelle auswählen, Dateien anhängen, Aktionen prüfen und Aufgaben delegieren.

[OpenCode V2](https://opencode.ai/docs/) · [Antigravity CLI](https://antigravity.google/docs/getting-started/) · [ACP](https://antigravity.google/docs/ide/extensions/acp/) · [Google](https://antigravity.google/terms/) · [SECURITY.md](../SECURITY.md) · [MIT License](../../LICENSE)

**Vor der Verbindung:** Agyvora ist ein unabhängiges Projekt ohne Google-Zertifizierung. Die MIT-Lizenz gilt für das Plugin. Für den Dienst gelten die Bedingungen von Google, die Vereinbarungen Ihrer Organisation und die Bedingungen des gewählten Modells. Verwenden Sie die unveränderte offizielle Laufzeit über unterstützte Schnittstellen. Nutzen Sie Abo-Zugangsdaten nicht direkt in Drittsoftware. Änderungen oder Umgehungen der Laufzeit, die Nutzung als Modellproxy oder externes Inferenzsystem sowie die gemeinsame Nutzung, Bündelung und der Weiterverkauf persönlicher Ansprüche sind untersagt. Interaktionen können aufgezeichnet und von Menschen geprüft werden. Senden Sie keine vertraulichen Daten. Sie tragen die Verantwortung für Zugriffe, Aktionen und Kosten.

## Funktionsweise

```mermaid
flowchart TD
  Start(["Aufgabe in OpenCode senden"]) --> Plugin["Agyvora · lokales Plugin"]
  Plugin -->|ACP| CLI["Offizielle AGY-CLI"]
  CLI -->|Modellanfrage| Cloud["Google-Dienst und Modell"]
  CLI -->|MCP-Werkzeug| Gate{"Erlaubt OpenCode das?"}
  Gate -->|Ja| Run["Lokal ausführen"]
  Gate -->|Nein| Stop["Ablehnung melden"]
  Cloud --> Reply["AGY verarbeitet Ergebnisse"]
  Run --> Reply
  Stop --> Reply
  Reply --> End(["OpenCode zeigt Antwort und Änderungen"])
```

Das Server-Plugin prüft Host und CLI, ermittelt Modelle und tauscht ACP-Nachrichten über die Standardein- und -ausgabe aus. AGY übernimmt Anmeldung und Agentenentscheidungen. Agyvora ordnet Sitzungen dem Projekt und der Verbindung zu, überträgt Antworten, Änderungen und Berechtigungsanfragen und leitet Abbrüche weiter. Die MCP-Brücke jeder Sitzung beachtet die Rechte von OpenCode. Für AGY-eigene Aktionen gelten separate Regeln. Build kann Dateien automatisch ändern. Plan bietet keine Sandbox. Bei Modellwechsel oder erneuter Übertragung des Verlaufs können Anhänge und Werkzeugergebnisse mitgesendet werden.

## Voraussetzungen

Node.js ab 22.13.0, OpenCode V2 und die offizielle AGY-CLI. Das Release-Archiv benötigt keine npm-Installation, kein Python, kein globales TypeScript und keine separate Bun-Installation.

| Komponente | Minimum | Rückfallversion |
| --- | --- | --- |
| OpenCode | 2.6.7 | 2.7.0 |
| AGY | 1.6.5 | 1.6.7 |

OpenCode muss `session.context` und `session.form` (`create`, `get`, `cancel`) bereitstellen. Fehlt eine Funktion, nutzen Sie die angegebene Rückfallversion.

Kompatible stabile Versionen derselben Hauptversion werden akzeptiert. Bilder, Sitzungsverzweigungen und Kontextanzeigen hängen vom Host ab. Inkompatible Versionen oder eine fehlgeschlagene ACP-v1-Aushandlung stoppen die Integration. Das Plugin aktualisiert keine Programme automatisch.

Zielplattformen sind macOS arm64, Linux x64 und Windows x64. macOS unterstützt bekannte Prüfsummen, Google-Signatur mit Notarisierung oder eine manuell festgelegte Prüfsumme. Linux und Windows erfordern Letztere und nutzen OpenCode zum Bearbeiten. Nur macOS unterstützt direkte ACP-Schreibzugriffe. Windows nutzt lokale Named Pipes. Vermeiden Sie Netzwerkfreigaben und Gerätepfade. WSL hat eine eigene Linux-Umgebung.

In Plan erlaubt die OpenCode-Brücke nur Lesezugriffe, Suchen, lesende Codeabfragen und autorisierte Git-Abfragen. Befehle, Änderungen, Delegation und unbekannte Werkzeuge sind gesperrt. AGY und andere Dienste haben eigene Regeln. Bei Ausfall der Host-Ereignisse stellt `/reload` Chats und Menüs wieder bereit.

## Installation

### Empfohlen: ein Befehl (OpenCode 2.7.0)

Prüfen Sie den npm-Herausgeber und den Abgleich im [GitHub Release](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0). Verwenden Sie die öffentliche npm-Registry.

```sh
opencode plugin add opencode-agyvora@1.0.0
```

OpenCode installiert das Plugin global, ohne manuellen Download. Zur eigenen Prüfung vergleichen Sie vorab `npm view opencode-agyvora@1.0.0 dist.integrity --registry=https://registry.npmjs.org/` mit dem SHA-512-Wert im Release. Bei fehlenden oder abweichenden Werten abbrechen.

1. Prüfen Sie AGY und melden Sie sich mit `agy` an (Schritte 2–3 unten). Führen Sie `/reload` und `/agy-doctor` in einem vertrauenswürdigen leeren Projekt aus.
2. `/connect` → **AGY Agent** → `/models`. Bei `confirmProject` = `false` (Standard) kann Kontext ohne Rückfrage gesendet werden. Für eine Bestätigung ersetzen Sie vor der Verbindung den globalen Eintrag wie in Schritt 4.

Google kann Daten speichern und durch Menschen prüfen lassen. Beim Anbieterwechsel können Verlauf, Anhänge und Werkzeugergebnisse weitergegeben werden. Keine Geheimnisse senden. Beide Berechtigungssysteme prüfen: Build kann automatisch bearbeiten, Plan ist keine Sandbox. Delegation kann zusätzliches Kontingent kosten.

### Alternative: Konfiguration oder manuelle Installation

Nach der CLI-Installation Schritt 1 überspringen und keinen zweiten Eintrag anlegen.

**Direktlink zum npm-Archiv** · [Herunterladen](https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz)

```text
https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz
```

**npm-Befehl** für einen leeren Ordner. Alternativ erhalten Sie das Archiv bei GitHub.

```sh
npm pack opencode-agyvora@1.0.0 --ignore-scripts --registry=https://registry.npmjs.org/
```

1. **GitHub:** Laden Sie das [Release](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) ohne npm herunter. **npm:** Prüfen Sie den [Herausgeber](https://www.npmjs.com/package/opencode-agyvora) und warten Sie auf die Bestätigung des Abgleichs im Release. Vergleichen Sie jedes Archiv mit der [SHA-256-Prüfsumme](https://github.com/aether-dev365/opencode-agyvora/releases/download/v1.0.0/opencode-agyvora-1.0.0.tgz.sha256). Bei Abweichungen abbrechen.

macOS: `shasum -a 256` · Linux: `sha256sum` · PowerShell: `Get-FileHash -Algorithm SHA256`

**npm:** OpenCode lädt die in Schritt 4 festgelegte Version erneut. Verwenden Sie dieselbe geprüfte öffentliche Registry. Eine globale Installation ist unnötig. **Manuell:** Entpacken Sie die verifizierte Datei mit `tar -xzf opencode-agyvora-1.0.0.tgz`.

2. Melden Sie sich mit `agy` an. Prüfen Sie auf dem Rechner des OpenCode-Dienstes:

`node -v` · `opencode --version` · `agy --version` · `agy acp --help`

3. Ermitteln Sie den Pfad mit `command -v agy` oder `Get-Command agy.exe`. Prüfen Sie vor dem Entpacken die SHA-256-Summe des [offiziellen AGY-Archivs](https://github.com/google-antigravity/antigravity-cli/releases) anhand der Herstellerangabe. Berechnen Sie danach die Prüfsumme der verifizierten **Programmdatei**. Setzen Sie die Variablen vor dem Dienststart.

```sh
export AGYVORA_PATH="/absolute/path/to/verified/agy"
export AGYVORA_SHA256="$(shasum -a 256 "$AGYVORA_PATH" | cut -d ' ' -f1)"
```

```powershell
$env:AGYVORA_PATH = 'C:\Tools\verified\agy.exe'
$env:AGYVORA_SHA256 = (Get-FileHash $env:AGYVORA_PATH -Algorithm SHA256).Hash
```

Unter Linux ist auch `sha256sum` möglich. `AGYVORA_PATH` bezeichnet den absoluten CLI-Pfad. Andernfalls werden `.local/bin` des Benutzers und absolute PATH-Verzeichnisse durchsucht. `AGYVORA_NODE` gibt den absoluten Pfad zu einer vertrauenswürdigen Node-Installation für Hilfsprozesse an. `AGYVORA_SHA256` enthält 64 Hexadezimalstellen. Bei Abweichungen stoppt der Start. Prüfen Sie nach jedem Update erneut. Speichern Sie Vertrauenseinstellungen außerhalb des Projekts.

4. Ergänzen Sie `plugins` in `opencode.jsonc` um einen Eintrag, ohne andere zu überschreiben. Ersetzen Sie nur bei manueller Installation den Paketnamen samt Version durch den absoluten Pfad zum entpackten Ordner `package`, etwa `C:/Tools/Agyvora/package`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-agyvora@1.0.0",
      "options": { "locale": "en", "confirmProject": true }
    }
  ]
}
```

5. Öffnen Sie ein leeres, vertrauenswürdiges Projekt und nutzen Sie `/reload` und `/agy`. Wählen Sie **AGY Agent** über `/connect`, ein konkretes Modell über `/models` und die Denkstufe über `/variants`. Über `/sessions` setzen Sie Sitzungen fort. Echte Anfragen können Kontingent verbrauchen. Esc macht abgeschlossene Aktionen nicht rückgängig.

## Terminalbefehle

| Befehl | Funktion |
| --- | --- |
| `/agy` | Hilfe, auch über `/agy-help`. `/help` bleibt erhalten |
| `/agy-status` | Zeigt die AGY-Auswahl ohne Anmeldeprüfung |
| `/agy-doctor` | Prüft die Hostversion und nennt manuelle Prüfschritte |
| `/agy-usage` | Ruft das Kontingent ausdrücklich mit `agy usage --json` ab, ggf. aus dem Cache, ohne Modellaufruf |
| `/agy-about` | Lizenz und Nutzungsbedingungen |

## Einstellungen und Verhalten

| Option | Standard | Wirkung |
| --- | --- | --- |
| `locale` | `en` | `zh-CN` für vereinfachtes Chinesisch, sonst Englisch |
| `confirmProject` | `false` | Vor der Freigabe des Projektkontexts nachfragen (empfohlen) |
| `append` | `""` | AGY-Anweisungen ergänzen |
| `agents` | `{}` | OpenCode-Rollen geprüften AGY-Rollen zuordnen |
| `defaultCustomizations` | `false` | Standardanpassungen der CLI aktivieren |
| `compactHost` | `false` | Reduzierte Rolle für Build und Plan auf oberster Ebene |
| `compactHostScope` | `project` | Rollenvorlage aus `project` oder `user` |
| `childIdleMs` | `15000` | Leerlaufzeit für untergeordnete Sitzungen, 1000–300000 ms |

Weitere Zeiten in Millisekunden: `sessionIdleMs`, `warmIdleMs`, `modelCacheMs`, `usageCacheMs`, `queryTimeoutMs`, `requestTimeoutMs`, `taskIdleMs`, `taskTimeoutMs`, `formTimeoutMs`, `cancelTimeoutMs`. Beispiel: `"modelCacheMs": 300000, "queryTimeoutMs": 20000`. Ungültige Werte verhindern den Start. Projekte können Sicherheitsgrenzen nicht lockern.

Prüfen Sie für `compactHost` die Ausgabe von `node host-profile.mjs` und speichern Sie sie unverändert als UTF-8 mit LF unter `.agents/agents/opencode-host-v1.md` im Projekt oder `.gemini/config/agents/opencode-host-v1.md` im Benutzerverzeichnis. Explizite Rollenzuordnungen haben Vorrang. Deaktivieren Sie die Option, falls Vorlage oder Brücke fehlen. Der optionale PreToolUse-Hook `opencode-hook.mjs` verweist auf Host-Werkzeuge und wird nur manuell eingerichtet.

`/fork` verzweigt die Sitzung nativ, wenn dies sicher und unterstützt ist. Andernfalls beginnt eine neue Sitzung mit begrenztem sichtbarem Verlauf. Orchestrator ist experimentell und setzt passende Modelle und Denkstufen voraus. Das tatsächlich ausgeführte entfernte Modell ist nicht überprüfbar.

Übernimmt ein anderer Chat die verknüpfte AGY-Unterhaltung, startet die automatische Wiederaufnahme eine neue Unterhaltung mit dem sichtbaren Verlauf des aktuellen Chats oder stoppt, falls die Unterhaltung noch in Gebrauch ist. `requestTimeoutMs` begrenzt auch die Wartezeit pro Speicherzugriff. Ausstehende Schreibvorgänge behalten ihre Reihenfolge im jeweiligen Arbeitsbereich.

## Updates und häufige Fragen

Die Fußzeile zeigt die Cache-Trefferrate bei genügend Platz an. Verbreitern Sie das Terminal, falls die Anzeige verschwindet.
Beim Verschieben eines Chats in einen anderen Arbeitsbereich werden die bisherigen Werte für Kontextauslastung und Cache-Trefferrate ausgeblendet.

Fehlt `plugin add`, verwenden Sie das Konfigurationsbeispiel oben. Fehlt die Unterhaltung, starten Sie mit `/new`.
`queryTimeoutMs` umfasst die Wartezeit auf die CLI-Prüfung. Bei Zeitüberschreitung der Modellsuche prüfen Sie zuerst `agy models` in der Dienstumgebung.

Fehlen Befehle, prüfen Sie Plugin-Verzeichnis und Hostversion und verwenden Sie `/reload`. Die Markdown-Befehle für die Entwicklung sind separat. Prüfen Sie bei Verbindungs- oder Kontingentproblemen die Dienstumgebung, Anmeldung, Signatur oder Prüfsumme, `agy models` und JSON-Unterstützung. Beachten Sie beide Berechtigungssysteme und lokale Hooks.

Ändern Sie für Updates oder Rollbacks die npm-Version oder den Pfad zum geprüften Ordner und laden Sie neu. Entfernen Sie zur Deinstallation den Eintrag, laden Sie neu und löschen Sie nur den eigenen Plugin-Ordner sowie manuell eingerichtete Rollen und Hooks. CLI-Anmeldung und Verlauf bleiben erhalten.

## Entwicklung

Mit `npm run upstream` vergleicht das Wartungsteam die Zielversionen mit den stabilen GitHub-Releases. Das Skript wird nicht mitgeliefert, erfasst keine Nutzerdaten und führt keine Updates aus.

Siehe docs/CONTRIBUTING.md, docs/configuration.md und docs/architecture.md im Repository. `npm run docs:sync` prüft, welche zugehörigen Dokumente aktualisiert werden müssen. Installieren Sie Entwicklungsabhängigkeiten, prüfen Sie den Code, führen Sie Tests aus und kontrollieren Sie das Archiv.

`npm ci --ignore-scripts` → `npm run check` → `npm test` → `npm run pack:check`

`npm run format` · `npm run format:check` · `npm run lint` · `npm run typecheck` · `npm run docs:check` · `npm run coverage` · `npm run audit:dev`

`npm run ready` · `npm run review` · `npm run verify`
