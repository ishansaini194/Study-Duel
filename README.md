# Study Duel — plain HTML, CSS and JavaScript

No React, Vite, npm, build step or server required.

## Run locally
Open `index.html` in your browser. For service-worker/PWA testing, run:

```bash
python3 -m http.server 8000
```

Then visit http://localhost:8000.

## GitHub Pages
Upload the contents of this folder to the root of your `Study-Duel` repository. In GitHub, go to Settings → Pages → Deploy from a branch → `main` → `/ (root)`.

Expected URL: https://ishansaini194.github.io/Study-Duel/

## Important limitation
Your timer is stored in this browser using localStorage. Ruhanika's displayed time is sample data. Two phones cannot see each other's real timer without a shared database/backend. The frontend can remain plain HTML/CSS/JS when that is added.
