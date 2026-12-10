# Spore Design Toolkit Assets

These files are intentionally vendored so Spore Design artifacts can lazy-load a small approved runtime without package installation or arbitrary CDN use.

- `gsap-3.15.0.min.js` - GSAP core, GreenSock standard no-charge license.
- `chart-4.5.1.umd.min.js` - Chart.js UMD build, MIT license.
- `sortable-1.15.7.min.js` - SortableJS UMD build, MIT license.

Artifacts opt into these files with `toolkitLibraries` on `create_design_artifact` or `revise_design_artifact`. The preview exposes `window.SporeToolkit.when(id)` for `gsap`, `chartjs`, `sortable`, and the optional `three` module recipe.
