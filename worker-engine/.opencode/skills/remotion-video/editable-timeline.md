## Canonical project Video editor (system-owned routing)

For a video in the current project's Video editor, create or edit
`video/composition.json` with the ordinary workspace file tools. This is the
editable source rendered by Studio's Remotion editor, not a separate React
project. Built-in text and shapes need neither paid media generation nor the
standalone app installation. Do not run the wrapper's `init` or `doctor` for
this job. Canonical project scope takes priority over legacy graph guidance;
do not call removed graph inspect/save/edit tools. This guidance describes
the available editor, not a request to create a video on unrelated turns.

Read the existing document first. Preserve unrelated tracks, items, assets,
stable IDs, and user edits; change only what the request needs. For a new
timeline, use this complete schema-version-1 example and adapt the copy,
colors, dimensions, and timing. Each track references item IDs in `items`;
tracks are ordered front to back, so put a full-frame background last.
`from` and `durationInFrames` are frames, not seconds; total duration is the
latest item end. Fade durations are seconds. Use separate editable layers,
not a flattened video of text. Use the supported fade/timing fields for motion;
do not invent keyframe or animation fields.

```json
{
  "schema_version": 1,
  "composition": {
    "tracks": [
      {"id":"title-track","items":["title"],"hidden":false,"muted":false},
      {"id":"background-track","items":["background"],"hidden":false,"muted":false}
    ],
    "assets": {},
    "items": {
      "title": {
        "id":"title","type":"text","text":"Your next idea",
        "from":0,"durationInFrames":120,"top":280,"left":100,"width":1080,"height":100,
        "opacity":1,"isDraggingInTimeline":false,"rotation":0,
        "color":"#ffffff","align":"center","fontFamily":"Roboto",
        "fontStyle":{"variant":"normal","weight":"400"},"fontSize":72,
        "lineHeight":1.2,"letterSpacing":0,"resizeOnEdit":true,"direction":"ltr",
        "strokeWidth":0,"strokeColor":"#000000","background":null,
        "fadeInDurationInSeconds":0.25,"fadeOutDurationInSeconds":0.25
      },
      "background": {
        "id":"background","type":"solid","color":"#102039",
        "from":0,"durationInFrames":120,"top":0,"left":0,"width":1280,"height":720,
        "opacity":1,"isDraggingInTimeline":false,"rotation":0,"borderRadius":0,
        "keepAspectRatio":false,"fadeInDurationInSeconds":0,"fadeOutDurationInSeconds":0
      }
    },
    "fps":30,"compositionWidth":1280,"compositionHeight":720,"deletedAssets":[]
  }
}
```

Existing project media keeps its accepted asset ID and version-pinned URL;
never save access tokens. To place a project image, GIF, video or audio file
you have no URL for (for example one you just wrote), set the asset's
`remoteUrl` to its exact path from the project root, with its folder, such as
`video/media/photo.png`, and `remoteFileKey` to null; the editor links it to
that file. Never use a bare filename, `..`, a query or an external URL. A
complete one-image timeline:

```json
{
  "schema_version": 1,
  "composition": {
    "tracks": [
      {"id":"photo-track","items":["photo-item"],"hidden":false,"muted":false}
    ],
    "assets": {
      "photo": {
        "id":"photo","type":"image","filename":"photo.png","mimeType":"image/png",
        "size":0,"remoteUrl":"video/media/photo.png","remoteFileKey":null,
        "width":1024,"height":1024
      }
    },
    "items": {
      "photo-item": {
        "id":"photo-item","type":"image","assetId":"photo",
        "from":0,"durationInFrames":150,"top":420,"left":0,"width":1080,"height":1080,
        "opacity":1,"isDraggingInTimeline":false,"rotation":0,"borderRadius":0,
        "keepAspectRatio":true,"cropLeft":0,"cropTop":0,"cropRight":0,"cropBottom":0,
        "fadeInDurationInSeconds":0,"fadeOutDurationInSeconds":0
      }
    },
    "fps":30,"compositionWidth":1080,"compositionHeight":1920,"deletedAssets":[]
  }
}
```

Use `video_generate_shot` only when the user actually
requests generated footage, and follow its accepted `composition_hint` for
placement. Do not call it to learn the schema or to create text/shapes.
After writing, read back the document and confirm every track item resolves.
Tell the user to open the Video tab to preview/edit and use Export for an MP4.
A saved timeline is not an exported MP4: report export complete only after a
completed render has produced downloaded, non-empty bytes in project Files.
