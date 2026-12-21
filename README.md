# ProjectGifMaker

A local web app that turns a video clip or a set of still photos into the best-looking GIF that fits a size budget, with a photo animation maker, a photo filter editor, a collage maker and a simple video editor alongside it.

It runs entirely on your own computer. The server has no npm dependencies, and photos opened in the two photo tabs never leave the browser. Photos animated in the Photo animation tab go only to the server on your own computer.

## Getting started

You need:

- [Node.js](https://nodejs.org)
- [ffmpeg](https://ffmpeg.org) and ffprobe on your PATH
- Optionally [gifski](https://gif.ski) for the best-looking GIFs. A copy in `tools/` is used first, then one on your PATH. Without it the app uses ffmpeg's GIF encoder.

Start it with:

```
npm start
```

Then open http://localhost:4747. On Windows, `start.bat` starts the server and opens the page for you. Set the `PORT` environment variable to use a different port.

## GIFs

Drop in a video or an existing GIF, pick a moment, set a size budget, and get the best GIF that fits.

### Size targeting

- Set a target in MB (presets from 2 to 25, or type your own). Sizes count 1 MB as 1,000,000 bytes, so the file passes any site's upload limit.
- The app encodes short samples of your selection at each frame rate and compression level, then predicts how large every combination will be.
- It offers the combinations of resolution, frame rate and compression that fit, with recommended picks, and you can choose any of them yourself.
- The final encode measures the real file and adjusts the width until the GIF lands just under the target.

### Encoders

- **gifski**: per-frame palettes with temporal dithering. Best quality, slower.
- **ffmpeg**: one shared palette. Faster to analyse and encode.
- Each has four compression levels: Pristine, High, Efficient and Compact.

### Picking the moment

- Thumbnail timeline with draggable start and end handles, zoom and pan.
- Type exact start, end and length values. Selections can be up to 60 seconds.
- Keyboard: Space to play, I / O to set start / end, arrow keys to step one frame (Shift for one second).
- HDR video is tone-mapped to standard colour.
- Videos the browser cannot play directly get a playable preview copy made for them.

### Crop, speed and looping

- Crop freely or to 1:1, 4:3, 16:9, 4:5 or 9:16.
- Speed from 0.25× to 4×.
- Loop forever or play once.
- Seamless loops: **Morph** reshapes the end of the clip into its start so things slide into place, **Crossfade** dissolves the end into the start, **Bounce** plays forward then backward.
- **Find best loop point** moves the end to where the footage best matches the start, and lets you step through other good candidates.
- **Preview loop** plays the loop as it will be cut before you spend time on the real encode.

### Captions and stickers

- Add captions, emoji stickers or your own image on top of the video.
- Captions: six fonts, outline / box / plain styles, preset colours or any colour.
- Move, resize, rotate, stretch, flip, and distort each corner for skew and perspective.
- Mask part of an item from any side. Between keyframes the mask slides, or fades with "Fade mask" on.
- Choose when each item appears and disappears, with optional fade in and fade out.
- Keyframes animate size, angle and position over time.
- **Follow motion** makes an item ride on something moving in the video. You can pin the target on several frames and hide the item where the target is lost.
- **Lasso blur**: draw a loop around something to blur what is inside it. The blur follows what it was drawn around through the whole selection, and is an item like any other: set its strength, move, resize, mask, time, fade and keyframe it, and correct the path by dragging it back onto the target.
- **More clips**: **+ Add clip** under the timeline adds more videos or GIFs after the first. They are joined, in order, into one clip to make the GIF from. Each join is a straight cut or a **Morph** (the end of one clip is reshaped into the start of the next), and **Find the best spot** trims the two clips to the moments where they look most alike.
- The sticker set includes **Censored** bars, a stamp, hazard tape, a plain black bar and a block of mosaic.

### Filters

The looks, effects and adjustments from the Photo filters tab also work on video, with a live preview and a hold-to-compare button.

## Photo animation

Drop one photo or many to turn them into an animation, then carry it to the GIFs tab to make a GIF that fits your size budget. Photos dropped on the GIFs tab open here too. They are put in name order; drag them to rearrange.

- **Picture**: the first photo's shape or 1:1, 4:3, 16:9, 4:5 or 9:16, at 480, 720 or 1080 px on the longer side. Photos either fill the picture or fit inside it over a background colour.
- Every style has a time each photo is shown for and a time for the change to the next, in seconds. The last photo leads back into the first, so the result loops without a jump. Animations can run up to 60 seconds.

### Styles

- **Fade**: one photo dissolves into the next. With a fade of 0 it is a plain cut, which suits stop-motion.
- **Wipe**: the next photo sweeps across the one before, from any side, with a soft or hard edge.
- **Slide**: the next photo pushes the one before out of the picture, in any direction.
- **Zoom**: each photo drifts slowly closer or further away while it is shown, or the photos take turns. A single photo moves in and back out.
- **Checkerboard**: the picture is cut into a grid of up to 16 by 16 squares, and only some are visible at a time.
- **Flip**: tiles turn over one after another, with the next photo on their backs.
- **Scatter**: tiles fly apart, and the next photo's fly in and settle.
- **Shuffle**: tiles swap places until the photo is scrambled, then sort themselves into the next one.
- **Blinds**: strips slide out to alternate sides, pushed by the next photo's.
- **Pixelate**: the photo breaks into big blocks and sharpens into the next one.
- **Dots**: the photo shrinks into a field of dots, and the next one grows out of them.
- **Glitch**: slices jump sideways and the colours come apart between photos.

Flip, Scatter and Shuffle use the same grid as the checkerboard; Blinds has a strip count, Dots a dot count, and Pixelate and Glitch an amount. Scatter, Shuffle and Glitch have **Shuffle again** for a different random draw. All seven also work on a single photo, which comes apart and back together.

### Checkerboard

- Set how long squares stay, how long they take to fade in and out (0 for a hard cut), and how many show at once.
- **Order**: Random (no square returns until all have been shown, with Shuffle again for a different draw), In order, Alternate (every other square, then the ones in between), or Pick yourself.
- **Pick yourself** lists the steps of the animation. Click or drag across the picture to choose each step's squares; add, duplicate and delete steps, and choose which photo a step shows.
- **Hidden squares** show the background colour, the next photo, or a share of all the other photos. With either photo choice the picture is always full, with two or more photos on screen at once and no fill.
- With several photos, the next one comes in after all squares have been shown, or on every step.
- **Squares stay until the photo is complete** builds the photo up piece by piece. **Gap** separates the squares, and **Hidden part** lets the rest of the photo show through the colour fill faintly.

**Continue to GIF settings** opens the animation in the GIFs tab like a video, with crop, captions, filters and size targeting. **Back to photo animation** returns to change it.

## Photo filters

Drop one photo or a whole batch, pick a look, and save them all at once.

- **15 looks**: Vivid, Golden Hour, Faded Film, Matte, Blockbuster, Rosé, Cool Mist, Polar, Lush, Dusk, Lo-Fi, Sunbleached, Heirloom, Noir and Silver, each with a strength slider.
- **Effects**: vignette, film grain, light leak, dreamy glow, glitch, VHS, sparkles, hearts, date stamp and instant-photo frame.
- **Face lenses**: puppy, kitty, bunny, flower crown, crown, sunglasses, heart eyes, blush and moustache. Faces are found on your computer with a bundled MediaPipe model.
- **Adjust**: brightness, contrast, saturation and warmth.
- **Natural fix**: makes AI-generated pictures read as real photographs, with Amount and Amateur sliders.
- Apply the same look to every photo in a batch, or set each one separately.
- **Lasso blur**: draw a loop on the photo to blur what is inside it, with a strength slider. It goes on top of the look, on that photo only, and can be moved, resized, turned and masked like a sticker.
- **Stickers**: the same set as the GIFs tab, or your own image. Drag to move, resize and turn them; they go on top of the look, on that photo only. **Mask** hides part of a sticker from any side; the cut is square to the picture at the angle the sticker is turned to, then stays with it.
- Hold to compare with the original.
- Save as JPEG or PNG at the photo's full size.

## Collage & crop

Open one photo to edit it, or several to arrange them into a collage. You can also drop photos anywhere on the page or paste them.

### Edit photo

- Crop freely, to the original shape, or to 1:1, 4:3, 3:2, 16:9, 4:5, 2:3 or 9:16.
- Rotate in quarter turns, flip either way, and straighten a crooked horizon by up to 30°.

### Collage

- Canvas shapes: 1:1, 4:5, 9:16, 4:3, 3:2 and 16:9.
- **Grid** mode with a choice of layouts. Drag the gaps between photos to resize the frames.
- **Freeform** mode to move, resize, turn and overlap photos, with Scatter and Line up as grid.
- Spacing, rounded corners and background colour.
- Zoom each photo within its frame, shuffle the photos, or jump into cropping one.
- Add text, stickers (the same set as the GIFs tab) or your own image. **Mask** hides part of one from any side; the cut is square to the picture at the angle the item is turned to, then stays with it.

### Saving

- JPEG or PNG, at full size or 1080, 2048 or 4096 px on the longest side depending on mode.
- **Open in Photo filters** carries the result straight to the Photo filters tab.

## Video editor

Arrange videos, pictures and sounds on a timeline and export an MP4 with sound.

- **Layered tracks**: video tracks stack, so a clip or picture on a higher track is drawn over the ones below (picture-in-picture, a logo over footage). Sound tracks are mixed together. Add more of either.
- **Media**: videos, GIFs, pictures and sound files. Press + to add one at the end, or drag it onto a track.
- **Trim, split, reorder**: drag a clip's ends to trim it, split it at the playhead, drag it to move it or to another track. On a track with no gaps, dragging a clip reorders it. Close gaps slides a track's clips together.
- **Canvas**: 16:9, 9:16, 1:1, 4:5 or 4:3 at 720p or 1080p, with a background colour.
- **Fit and position**: each clip either fits inside the picture or fills it. Drag it in the preview to move it, scroll to resize it.
- **Mask**: hides part of any clip, caption or sticker from any side, leaving the rest where it is.
- **Sound**: volume and mute for each clip and each sound.
- **Captions and stickers**: added at the playhead as clips on the top track, so they are trimmed, moved and split like anything else. Captions have the same fonts, styles and colours as in the GIFs tab; stickers are the same emoji and drawn set.
- **Lasso blur**: draw a loop on the picture to blur what is inside it. The blur is a clip on the top track that blurs everything on the tracks below it; it covers the video it was drawn on from start to finish and follows what it was drawn around. Follow again from any frame after moving things, or split the blur and follow each part on its own.
- **Morph transition**: select a clip that follows straight on from another on its track and pick a Morph length under *Transition from the clip before*. The export reshapes the end of the first clip into the start of the second (the preview shows a plain fade). **Find the best spot** moves the cut to where the two clips look most alike.
- **Filters**: the looks, effects, adjustments and Natural fix from the Photo filters tab, applied over the whole picture with a live preview. Film grain makes the MP4 much larger.
- **Export**: saves an MP4 (H.264 with AAC sound, 30 frames per second), up to 10 minutes long.
- **Open in GIFs** carries the finished edit to the GIFs tab to make a size-budgeted GIF from it.
- Keyboard: Space to play, S to split, Delete to remove, arrow keys to step one frame (Shift for one second).

## Project layout

| Path | What it is |
| --- | --- |
| `morph.js` | Morph: measures movement between two runs of frames and builds the in-between frames, for the Morph loop and for morph transitions between clips |
| `server.js` | The server: uploads, analysis, loop finding, motion following and GIF encoding through ffmpeg and gifski |
| `public/lasso.js` | Lasso blur: drawing the loop and blurring inside it, shared by the GIFs, Photo filters and Video editor tabs |
| `public/app.js` | GIFs tab |
| `public/seq.js` | Photo animation tab |
| `public/gifx.js` | Filters on video |
| `public/stickers.js` | Text and stickers on still pictures, shared by the two photo tabs |
| `public/filters.js` | Photo filters tab |
| `public/collage.js` | Collage & crop tab |
| `public/editor.js` | Video editor tab |
| `public/vendor/mediapipe/` | Face detection used by the face lenses |
| `tools/` | Optional local copy of gifski |
| `data/` | Uploads, working files and finished GIFs. Created on start and not tracked by git |
