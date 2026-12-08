# Social-size cards

Two aspect ratios per language, rendered from an HTML template at 2×:
`1200×675` (link previews, X/LinkedIn cards) and `1080×1080` (square posts).

| File | Use |
|---|---|
| `social-16x9.zh.png` / `social-16x9.en.png` | link previews, article headers |
| `social-1x1.zh.png` / `social-1x1.en.png` | square posts (V2EX, Reddit, 微博) |

The copy is the same story as the plugin detail page: the model learned bash,
not PowerShell; this plugin runs DSH's commands inside WSL. Both terminals show
the same `cp src/*.py dist/`, so the pair reads as one comparison. The chips
name what the distro adds (Linux kernel, direct ext4, bubblewrap, no ports).

Regenerate by re-rendering the template with a headless browser at those sizes;
the images are committed because the posting platforms consume raster files.
