# YMP

A desktop player for YouTube Music on Windows, built with Electron. It opens YouTube Music in its own window and adds lyrics, a visualizer, an equalizer, Discord status and more.

> **Vibecoded.** YMP was built almost entirely with AI (Claude), by someone who isn't a professional developer. I described what I wanted, tested it and reported bugs, and the AI wrote the code. It works well for me, but expect some rough edges.

![YMP playing a song with synced lyrics and the visualizer](docs/player.png)

## Screenshots

| Local Wrapped | Equalizer | Settings |
|---|---|---|
| ![Wrapped](docs/wrapped.png) | ![Equalizer](docs/equalizer.png) | ![Settings](docs/settings.png) |

## Features

- **Discord Rich Presence**: song, artist, cover, timer, a "Listen on YouTube Music" button and a paused status
- **Synced lyrics** from [LRCLIB](https://lrclib.net), colored from the album cover, with sync offset (also per song), font size and manual lyrics search
- **Audio visualizer** with 7 styles (behind album art, circle, wave, above player bar, glow line, top bar) and cover-based, rainbow or solid colors
- **Background glow** around the cover that pulses with the bass
- **Equalizer** with an easy mode and an advanced 10-band mode, plus reverb, echo, compressor, strong presets and your own saved presets
- **Mini player**: small, always on top, with progress bar and the current lyric line
- **Local Wrapped**: your listening stats by week, month, year and all time, stored only on your PC, with CSV export
- **Sleep timer** with fade-out or "after this song"
- Media keys, tray icon, close to tray, taskbar progress and buttons, song notifications
- Remembers window size and position, and resumes the last song where you left off
- Everything is configurable in one Settings window

## Install

YMP is Windows only.

**From source:**

```
git clone https://github.com/davidforveraln-lang/ytm-player.git
cd ytm-player
npm install
npm start
```

**Build the .exe:**

```
npm run dist
```

This creates an installer and a portable version in the `dist` folder. The exe isn't code signed, so Windows SmartScreen may warn you the first time: click **More info** → **Run anyway**.

## Tips

- Sign in with your Google account through the sign-in window (press **F2** if it doesn't open).
- With "Close to tray" on, the X button hides YMP. To quit, right-click the tray icon → **Quit**.
- If something stops working after a YouTube update, use **Settings → Tools → Check YouTube layout** to see what broke.
- Discord never shows your own buttons to you; other people can see them.

## Privacy

Listening history for Wrapped stays in `%APPDATA%\ytm-player` on your PC and is never uploaded. YMP only talks to YouTube Music, LRCLIB (for lyrics) and your local Discord app.

## Disclaimer

YMP is an unofficial fan project. It is not affiliated with or endorsed by YouTube, Google or Discord.
