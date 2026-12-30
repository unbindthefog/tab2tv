# tab2tv

[English](README.md) · **Deutsch**

Brave-Erweiterung, die das Video eines Browser-Tabs im Vollbild auf einem zweiten Bildschirm ausgibt (z. B. TV per AirPlay). Die Seite bleibt auf dem Hauptbildschirm bedienbar, ihr Player steuert das Bild auf dem TV.

## Installation

`brave://extensions` → **Entwicklermodus** an → **Entpackte Erweiterung laden** → Ordner `extension/`. Nach Codeänderungen auf der Erweiterungskarte ↻ klicken.

## Einstellungen

- **macOS:** TV per AirPlay als **separaten Bildschirm** verbinden, nicht synchronisieren. „Monitore verwenden verschiedene Spaces“ eingeschaltet lassen.
- **Brave:** Ansicht → „Symbolleiste im Vollbildmodus immer anzeigen“ aus (⇧⌘F). Einstellungen → Darstellung → „Abgerundete Ecken in Hauptelementen anzeigen“ aus.

## Bedienung

Menü am Erweiterungssymbol (Texte auf Deutsch oder Englisch, je nach Spracheinstellung des Browsers):

- **SEND:** schickt das Video dieses Tabs auf den TV, erneut drücken holt es zurück. Ohne Video öffnet SEND das TV-Fenster mit dem Platzhalter.
- **CLEAR:** beendet alle Ausgaben, erneut drücken schließt das TV-Fenster.
- **AUTO:** Automatik, standardmäßig aus. Wenn sie an ist, geht auf freigegebenen Websites (Standard: youtube.com) ein gestartetes Video von selbst auf den TV, und der TV folgt dem aktiven Tab.
- **PIP:** zeigt das Video dieses Tabs in einem Bild-in-Bild-Fenster auf diesem Bildschirm, doppelt so groß wie das des Browsers. Ein Klick ins Fenster startet oder pausiert das Video, erneut PIP drücken beendet es. Kopiergeschützte Videos und eingebettete Player erscheinen im kleineren Fenster des Browsers.

Einstellungen, etwa Zielbildschirm, Websites der Automatik, Paralleldarstellung und Wartezeiten: Rechtsklick auf das Erweiterungssymbol → Optionen.

Wird der TV getrennt, kehrt das Video pausiert in die Seite zurück.

Videos, die sich nicht kopieren lassen (von fremden Servern ohne CORS, vermutlich auch mit Kopierschutz/DRM), schiebt tab2tv selbst in ein Bild-in-Bild-Fenster im Vollbild auf dem TV. Das Bild in der Seite bleibt so lange leer, ihr Player steuert weiter. Wechselt die Automatik zum Video eines anderen Tabs, kehrt es in seine Seite zurück.

## Grenzen

Im Bild-in-Bild-Fenster bleibt oben auf dem TV eine schmale Titelleiste des Browsers sichtbar. In eingebetteten Playern (iframes) gibt es dieses Fenster nicht, solche Videos lassen sich dann nicht ausgeben.

## Entwicklung

`extension/` ist die Erweiterung (Manifest V3, kein Build-Schritt); die Texte stehen in `extension/_locales/` (`en`, `de`), die gemeinsame Gestaltung von Popup, Einstellungen und TV-Platzhalter (Farben, Tasten, Lampen, Schrift) steht in `extension/style.css`. In `tools/` liegen eine isolierte Brave-Testinstanz (`test-brave.sh`), CDP-Helfer und Tests: `test-unit.mjs` läuft ohne TV, `test-multitab.mjs` und `test-automode.mjs` brauchen den TV. Die Ergebnisse der technischen Erkundung stehen in `docs/erkundung.md`.

## Lizenz

MIT, siehe `LICENSE`.
