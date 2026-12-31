# Threads Bot-Cleaner

**Deutsch** · [English](#english)

Tampermonkey-Userscript, das Bot-Follower auf [Threads](https://www.threads.com) findet, bewertet und nach deiner Auswahl gedrosselt blockiert oder als Follower entfernt. Läuft komplett lokal in deinem Browser.

![Panel](docs/screenshot.png)

## Funktionen

- **Follower scannen und Profile prüfen.** Daraus entsteht ein **Bot-Score von 0–100** mit nachvollziehbaren Gründen.
- **Kommentare prüfen:** Wer unter deinen Beiträgen geantwortet hat, gilt als echt, auch bei privaten Konten.
- **Blockieren oder nur als Follower entfernen**, einzeln oder als Auswahl (**Shift + Klick** für ganze Bereiche).
- **Gedrosselte Warteschlange** mit zufälligen Pausen, Tageslimit (bei Bedarf für einen Tag aufhebbar), Ruhezeiten, Kaffeepausen und automatischem Stopp, wenn Meta bremst.
- **Einstellungen (⚙)** für Tempo, Gewichtung, Spam- und Schutz-Wörter. Optional gibt es einen Autopiloten.
- **Läuft lokal:** kein Server, keine Drittanbieter, keine gespeicherten Tokens.

> [!WARNING]
> **Inoffizielles Tool, nicht mit Meta verbunden.** Es automatisiert Aktionen in deinem eingeloggten Browser. Das verstößt streng genommen gegen Metas Nutzungsbedingungen. Zu viele Aktionen in kurzer Zeit können zu vorübergehenden Sperren führen. **Nutzung auf eigenes Risiko.**

## Installation

1. **[Tampermonkey](https://www.tampermonkey.net/) installieren.** In Chrome/Edge zusätzlich unter Erweiterungen → Tampermonkey → Details **„Nutzerskripts zulassen“** einschalten.
2. [![Mit Tampermonkey installieren](https://img.shields.io/badge/Mit_Tampermonkey-installieren-101014?style=for-the-badge)](https://raw.githubusercontent.com/DieDaddelecke/threads-bot-cleaner/main/threads-bot-cleaner.user.js)
3. **threads.com neu laden.** Unten rechts erscheint der Button **BOTS**.

Updates kommen automatisch über Tampermonkey.

## Erster Durchlauf

> [!IMPORTANT]
> Alles passiert **im Browser auf threads.com**. Was du in der Handy-App machst, sieht das Tool nicht.

**1. Follower-Liste lernen.** Öffne **dein eigenes** Profil, tippe auf „Follower“ und scrolle ein Stück nach unten.

**2. Follower scannen.** Klicke auf „Follower scannen“. Die Profile werden danach automatisch geprüft.

**3. Blockieren lernen.** Klicke bei Schritt 2 auf **„Testkonto öffnen“** und blockiere den Bot dort über **„…“ → Blockieren → bestätigen**.

<p>
<img src="docs/anleitung/4b-menue-blockieren.png" alt="Menü … mit Blockieren" width="58%">
<img src="docs/anleitung/4c-bestaetigen.png" alt="Blockieren bestätigen" width="38%">
</p>

<sub>Threads hier auf Französisch: „Bloquer“ = Blockieren. Alle Namen sind anonymisiert.</sub>

**Optional: Entfernen lernen (Schritt 3).** Der Ablauf ist derselbe, nur mit **„…“ → Follower entfernen**. Entfernte Konten können dir später wieder folgen.

**4. Aufräumen.** Wähle Zeilen aus und klicke auf **„Blockieren (n)“** oder **„Entfernen (n)“**. Echte Konten markierst du mit **„Echt“**. Die Warteschlange arbeitet dann gedrosselt im Hintergrund, solange ein Threads-Tab offen ist.

<img src="docs/anleitung/7-warteschlange.png" alt="Warteschlange" width="100%">

> [!TIP]
> **Fang klein an:** Blockiere erst 5–10 Konten und prüfe das Protokoll.

<details>
<summary><b>Schritt 2 oder 3 bleibt offen?</b></summary>

Der Grund steht rot direkt beim Schritt. Darunter kannst du unter **„Anfrage auswählen“** die passende Aktion von Hand wählen. Häufige Ursachen:
- Die Aktion wurde in der **Handy-App** statt im Browser gemacht.
- Das Konto steht **nicht in der gescannten Liste**. Dann „Testkonto öffnen“ nutzen.

Hilft nichts, kopiere unter Panel → Diagnose die **Diagnose-Info** und melde sie als [Issue](https://github.com/DieDaddelecke/threads-bot-cleaner/issues/new/choose).
</details>

## Einstellungen

Über das **⚙-Symbol** im Panel:

- **Tempo:** Voreinstellungen *Vorsichtig*, *Normal* oder *Zügig*. Standard sind 150 Aktionen pro Tag mit 20–40 s Pause, aktiv von 8–23 Uhr, mit Kaffeepausen.
- **Bewertung:** Strenge, Punkte pro Merkmal, eigene Spam- und Schutz-Wörter, Schutzregeln (Instagram, private Konten, ab X Followern).
- **Automatik:** Autopilot ab einem Score deiner Wahl (standardmäßig aus) und ein täglicher Check.
- **Erweitert:** Profil-Prüfung und Scan-Größe.

<details>
<summary><b>Wie der Bot-Score entsteht</b></summary>

| Merkmal | Punkte |
|---|---|
| kein Profilbild | +30 |
| keine Beiträge | +25 |
| zusätzlich keine Antworten (nur öffentliche Konten ohne Posts) | +10 |
| Ziffern am Ende / Anfang des Namens | +20 / +10 |
| 0 Follower / unter 5 | +20 / +12 |
| Spam-Begriffe | +20 |
| folgt vielen, hat kaum Follower | +15 |
| privat · privat, leer, unter 5 Follower | +10 · +15 |
| Zufallsname / kein Anzeigename | +12 / +8 |
| Schema „Vorname.Nachname“ | +10 |
| leere Bio ohne Links | +10 |
| kein Instagram verknüpft | +10 |

Verifizierte Konten, Konten, denen du folgst, und Konten, die bei dir kommentiert haben, bekommen immer 0.
</details>

## Datenschutz

Es gibt keinen Server, keine Drittanbieter und keine Tracker. Sitzungs-Tokens werden nie gespeichert. Im `localStorage` von threads.com liegen nur die Follower-Liste, die Warteschlange, die Einstellungen und das Protokoll. Löschen kannst du alles unter Panel → Diagnose → „Alles zurücksetzen“.

## Grenzen

- Getestet mit Chrome und Tampermonkey.
- Ändert Meta die Weboberfläche, reicht meist: Lernschritte „zurücksetzen“ und wiederholen.
- Die Erkennung ist eine Heuristik und kann sich bei Grenzfällen irren.

---

<a id="english"></a>
# English

A Tampermonkey userscript that finds bot followers on [Threads](https://www.threads.com), scores them and, after your review, blocks or removes them at a throttled pace. It runs entirely in your browser. *(The interface is in German.)*

> [!WARNING]
> **Unofficial, not affiliated with Meta.** Automating actions violates Meta's terms, and too many actions too fast can trigger temporary blocks. **Use at your own risk.**

1. Install **[Tampermonkey](https://www.tampermonkey.net/)**. In Chrome/Edge, also enable **“Allow user scripts”**.
2. [![Install with Tampermonkey](https://img.shields.io/badge/Install_with-Tampermonkey-101014?style=for-the-badge)](https://raw.githubusercontent.com/DieDaddelecke/threads-bot-cleaner/main/threads-bot-cleaner.user.js)
3. Reload threads.com and click **BOTS** at the bottom right.
4. Open your followers and scroll a bit. Click „Follower scannen“.
5. Click „Testkonto öffnen“ and block that account via „…“ → Block **in the browser**. Optionally do the same with „Remove follower“ for step 3.
6. Select rows, then click „Blockieren (n)“ (block) or „Entfernen (n)“ (remove as follower). Mark real accounts with „Echt“.

No server, no third parties, and session tokens are never stored. [Report issues](https://github.com/DieDaddelecke/threads-bot-cleaner/issues/new/choose) with the panel's diagnostics.

MIT – [LICENSE](LICENSE) · [CHANGELOG](CHANGELOG.md)
