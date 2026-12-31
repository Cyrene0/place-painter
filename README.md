# place-painter

Draws an image on https://place.trulyno.dev. Linux, macOS, Windows.

Needs Node.js 20+.

```
./start.sh      # Linux, macOS
start.bat       # Windows
```

First run downloads Chromium. Sign in, then enter image path, size and top-left position. Check `preview.png`, type `y`.

- `--chrome`: use installed Chrome (if passkey sign-in fails in Chromium)
- Linux, Chromium won't open: `npx playwright install-deps chromium`
- Transparent pixels are skipped, everything else is overwritten
- "Are you there?" pauses all tabs until you answer it
- 4 tabs: 2 draw, 1 fixes mistakes and draws at 75% speed, 1 keeps checking
- Keeps repairing changed pixels until you press Ctrl+C
- Run again with the same answers to resume
- Login is stored in `~/.place-painter/profile`. Don't share it
- Site rules ban autoclickers. Get the owner's permission first

Test: `npm test` (uses a fake local site)
