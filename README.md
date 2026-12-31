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
- "Are you there?" pauses drawing until you answer it
- Run again with the same answers to resume or repair
- Login is stored in `~/.place-painter/profile`. Don't share it
- Site rules ban autoclickers. Get the owner's permission first

Test: `npm test` (uses a fake local site)
