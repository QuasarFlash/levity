# agy ACP – Fähigkeitsmatrix (Phase 0)

Gemessen am 2026-12-09 mit `agy acp` 1.5.27 („Antigravity ACP Server“) über rohes JSON-RPC (NDJSON/stdio),
Skript: `scripts/acp-probe.mjs`. Rohprotokolle liegen lokal in `probe-output/` (nicht im Repo, enthalten Pfade).

**Ergebnis: GO.** Alles, was die Erweiterung braucht, ist vorhanden.

## Handshake
| Punkt | Befund |
|---|---|
| `initialize` | protocolVersion 1. `loadSession: true`. `sessionCapabilities`: resume, close, load, **list**, additionalDirectories, fork |
| Prompt-Inhalte | image, audio, embeddedContext |
| Auth | `authMethods`: oauth-personal, oauth-business, gemini-api-key, agent-platform. Bereits angemeldet → kein `authenticate` nötig. `auth.logout` vorhanden |
| `_meta.antigravity` | tier, systemPrompt.append, autoReview. `session/new` liefert `_meta.antigravity.tier` (z. B. „Google AI Pro“) → Anzeige im Konto-Bereich |
| Hinweis | Manche Felder kommen doppelt (camelCase **und** snake_case). Wir lesen camelCase |

## Sitzung
| Punkt | Befund |
|---|---|
| `session/new {cwd, mcpServers}` | liefert `sessionId`, `models` (availableModels + currentModelId), `modes`, `configOptions` |
| Modell | `session/set_model` (Varianten-IDs wie `claude-sonnet-5-5-low`) **und** `session/set_config_option` mit `configId: "model"` (Basis-IDs wie `claude-sonnet-5-5`) |
| Denkstufe | configOption `thought_level`: low / medium / high / xhigh („Extra“) |
| Modus | configOption/Modes `mode`: default, accept-edits, auto, plan |
| `session/list` | ✅ `{sessions:[{sessionId, cwd, title, updatedAt}]}`. Damit entfällt der eigene Index (höchstens als Cache) |
| Titel | kommt automatisch per `session_info_update {title}` kurz nach dem ersten Prompt |
| `session/cancel` | ✅ laufender Prompt endet mit `stopReason: "cancelled"` |
| Prompt-Ende | `{stopReason: "end_turn", usage:{inputTokens, outputTokens, cachedReadTokens, thoughtTokens, totalTokens}}` |

## session/update – beobachtete Arten
| sessionUpdate | Inhalt | UI |
|---|---|---|
| `agent_message_chunk` | `content:{type:"text", text}`. Markdown inkl. `file:///`-Links | gestreamte Antwort, Links klickbar |
| `tool_call` / `tool_call_update` | `toolCallId, name, kind (execute/edit/read/…), title, status (in_progress/pending/completed/failed), rawInput, rawOutput, locations[], content[]` | ToolCallBlock mit IN/OUT, Status-Punkt |
| Edit-Inhalt | `content:[{type:"diff", path, newText, (oldText)}]` | Diff-Ansicht |
| Execute-Inhalt | `rawInput.CommandLine`, `rawOutput:{output, exit_code}` | IN = Befehl, OUT = Ausgabe |
| `usage_update` | `{used, size}` (Kontextfenster, z. B. 14 844 / 1 000 000) | Kontextanzeige im Composer |
| `available_commands_update` | Slash-Befehle (goal, compact, schedule, browser, plan, grill-me, teamwork, learn, boost …) | `/`-Menü im Composer |
| `config_option_update` | aktuelle configOptions | Modell-/Modus-/Denkstufen-Auswahl synchron halten |
| `session_info_update` | `{title}` | Tab-Titel + Sitzungsliste |
| `agent_thought_chunk` | in diesem Lauf nicht aufgetreten (Sonnet low, thoughtTokens 0); bei höheren Denkstufen erwartet | ThoughtBlock |

## Anfragen des Agenten an den Client
| Methode | Befund |
|---|---|
| `session/request_permission` | ✅ für execute **und** edit. `options`: nur `allow` (allow_once) / `deny` (reject_once). Bei edit enthält `toolCall.content` den Diff → Diff **vor** der Freigabe zeigen |
| `fs/read_text_file`, `fs/write_text_file` | ❌ nicht genutzt, obwohl angeboten: agy liest/schreibt selbst. → Für „vorher/nachher“ verwenden wir `oldText`/`newText` aus dem diff-Inhalt bzw. merken uns den Dateistand bei `pending` |
| `terminal/*` | nicht angeboten (terminal:false). agy führt Befehle selbst aus |

## Stolperstellen
- **Pfadformate gemischt:** `C:\…`, `C:/…` und `/C:/…` im selben Ablauf → zentral normalisieren (`/C:/` → `C:/`, dann `vscode.Uri.file`).
- `title` von Edit/Read wechselt von „File hello.txt“ auf „File /C:/…/hello.txt“ → Anzeige-Titel selbst aus `locations[0].path` (Dateiname) bilden.
- Doppelte Felder (camelCase/snake_case) ignorieren.
- Gemini-Wochenkontingent kann 0 % sein → Fehler beim Prompt sauber anzeigen, Modellwechsel anbieten.

# Gemini-Reserve – zweiter Kontingent-Topf (Phase 0)

Gemessen am 2026-12-15 mit `agy acp` 1.5.27, Skript: `scripts/dual-pool-probe.mjs` (Schlüssel aus
`LEVITY_PROBE_KEY`, nur in der Umgebung des Reserve-Prozesses; Protokolle geschwärzt in `probe-output/`).
Drei Läufe: ohne Schlüssel, mit Testschlüssel, mit Testschlüssel ohne Gegenprobe 8.

**Ergebnis: Der geplante Aufbau (zweiter Prozess im gleichen HOME, gemeinsamer Sitzungsspeicher) ist nicht baubar.**
Ein Reserve-Prozess mit **eigenem HOME** funktioniert, der Rückweg des Verlaufs aber nicht (Punkt 5).

| # | Frage | Befund |
|---|---|---|
| 1 | `initialize` bietet `gemini-api-key`? | ✅ authMethods: oauth-personal, oauth-business, gemini-api-key, agent-platform |
| 2 | Falscher Schlüssel scheitert? | ✅ `authenticate` nimmt jeden Schlüssel an (`{}`), erst der Prompt scheitert. **Achtung:** der Fehler kommt nicht als JSON-RPC-Fehler, sondern als Chattext `⚠ agent executor error: … Error 400, Message: API key not valid …` mit `stopReason: "end_turn"`. Im isolierten HOME nur Gemini-Modelle → kein Rückgriff auf den Google-Login |
| 3 | Ändert `authenticate` `modelProvider` in settings.json? | ✅ Nein (Datei existierte nicht und wurde nie angelegt). **Aber:** siehe „Anmeldung ist global“ |
| 4 | Gespräch Abo → Reserve | ✅ mit isoliertem HOME: `session/close` im Abo, Dateien der Sitzung kopieren (`conversations/<id>.db`, `.db-wal`, `.db-shm`, `brain/<id>/`), `session/resume` in der Reserve kennt den Verlauf (Codewort richtig). Resume spielt **keinen** Verlauf erneut ab (0 Updates) |
| 5 | Sieht das Abo danach die Reserve-Nachricht? | ❌ Zurückkopieren scheitert: der laufende Abo-Prozess hält `<id>.db-shm` geöffnet (`copyfile UNKNOWN`), auch nach `session/close`. Überschreiben unter einem offenen SQLite wäre ohnehin unsicher. `session/load` im Abo zeigt nur den eigenen Stand |
| 6 | Google-Login nach Neustart | ✅ mit isoliertem HOME. ❌ nach einer `gemini-api-key`-Anmeldung im **gleichen** HOME („Authentication required“) |
| 7 | Modelle/configOptions der Reserve | 8 Gemini-Modelle (neon, carbon, hydrogen, argon, 3.8/3.7/3.6-flash, 3.1-pro), Standard `gemini-3.1-pro`; `thought_level` nur **low/high**; `mode` nur **default/accept-edits/plan** (kein `auto`); kein `_meta.antigravity.tier` |

## Anmeldung ist global (gleiches HOME)
- `authenticate {methodId:"gemini-api-key"}` in einem zweiten Prozess mit demselben HOME schaltet die
  Anmeldung **aller** agy-Prozesse um (Zustand liegt im agy-Datenordner). Je nach Zeitpunkt melden laufende
  Prozesse sofort oder neu gestartete Prozesse „Authentication required“.
- Wiederherstellung ohne Browser: `authenticate {methodId:"oauth-personal"}` (der zuletzt genutzte Google-Weg).
- Folge: **Nie** `gemini-api-key` im echten HOME anmelden. Ein Reserve-Prozess braucht ein eigenes HOME
  (`HOME`/`USERPROFILE` umgebogen, dort `settings.json` mit `modelProvider: "gemini"`).

## Weitere Befunde
- Modus wird beim Umzug **nicht** mitgenommen (nach `session/resume`: `default`, vorher `accept-edits`);
  `session/set_config_option mode` stellt ihn wieder her. Modus `auto` gibt es in der Reserve nicht.
- Denkstufen medium/xhigh gibt es in der Reserve nicht (nur low/high).
- Ein Reserve-Prompt kostet durch agys Systemprompt rund **10 700 Eingabe-Tokens** (Gemini 3.8 Flash, „OK“-Antwort).
- Schlüssel: 0× in agy-Ausgaben, in keiner Datei unter `~/.gemini` oder im isolierten HOME gefunden.

## Alternative für Stufe 2 (Vorschlag)
Reserve-Prozess mit eigenem HOME (im globalStorage der Erweiterung); Hinweg wie Punkt 4 (Dateien kopieren,
`session/resume`, Modus → Modell → Denkstufe). Rückweg ohne Dateien: das Abo setzt seine eigene Sitzung fort
und bekommt vor der nächsten Nachricht eine Übergabe-Notiz aus dem Reserve-Transkript
(`brain/<id>/.system_generated/logs/transcript.jsonl`: Nutzerfragen, Antworten, geänderte Dateien, gekürzt).
Für jeden neuen Hinweg den Reserve-Prozess neu starten (er hält die alte Kopie sonst ebenfalls offen).

## Umsetzung Stufe 2 – Gegenprobe mit echtem agy 1.5.27 (2026-12-15)
Umgesetzt wie oben vorgeschlagen (`src/features/geminiReserve.ts`); die Übergabe-Notiz entsteht aus den
ACP-Ereignissen der Reserve (`ReserveJournal`), nicht aus internen Dateien. Gegenprobe der echten Klasse mit
echtem agy und Test-Schlüssel (Wegwerf-Skript, Sitzung danach gelöscht):

| Schritt | Ergebnis |
|---|---|
| Hinweg (close im Abo, kopieren, resume, Modus → Modell → Denkstufe) | ok, ~0,6 s; Modus `accept-edits` gesetzt und bestätigt |
| Prompt in der Reserve | ok, ~9 600 Eingabe-Tokens (Gemini 4 Neon) |
| Rückweg (load im Abo, Modus wiederherstellen) | ok, `accept-edits` wieder aktiv, Modellliste des Abos |
| Übergabe-Notiz | ok, agy im Abo nennt das Ergebnis aus der Reserve |
| Modus `auto` | Umzug abgebrochen, Chat wieder im Abo bedienbar |
| Echtes HOME danach | Google-Anmeldung unverändert (Abo-Modelle inkl. Claude), `settings.json` byte-gleich |
| Schlüssel | in keiner Logzeile |

Nachtrag: Mit Gemini 4 Neon bietet die Reserve alle vier Denkstufen (low … xhigh); die Einschränkung auf
low/high galt für Gemini 3.8 Flash. Die Modellliste der Reserve unterscheidet sich von der des Abos
(z. B. `gemini-3.8-flash`, `gemini-3.1-pro`, keine Orchestrator-Modelle).
