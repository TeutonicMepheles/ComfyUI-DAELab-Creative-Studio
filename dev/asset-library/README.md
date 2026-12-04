# Asset library interaction reference

This standalone development preview uses the current asset-library component and
theme with synthetic media and an in-memory service. It does not register a node
or access a ComfyUI installation. Adding an asset displays an acknowledgement.
Reloading resets the sample folders and assets.

Run these commands from the repository root:

- `node dev/asset-library/export.mjs` writes `.local/asset-reference.html`.
  Open it directly in a browser. The export embeds the required Remix icons and
  license, synthetic SVG thumbnails, and a small test video.
- `node dev/asset-library/server.mjs` serves a local development preview.
- `node --test dev/asset-library/folders.test.mjs` checks folder validation.
- `node dev/asset-library/check.mjs` checks the exported page using Playwright
  Chromium, including folder creation, search, preview, reset, and narrow
  viewport containment. Results and screenshots go into `.local/`.
