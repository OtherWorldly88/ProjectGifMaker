# ProjectGifMaker

Local web app that turns a video clip into the best-looking GIF that fits a size budget.

## Run

Requires Node.js and ffmpeg on your PATH.

```
npm start
```

Then open http://localhost:4747 (on Windows, `start.bat` does both).

gifski is optional: a copy in `tools/` is used if present, otherwise one on PATH, otherwise the app falls back to ffmpeg's encoder.
