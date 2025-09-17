# Amazon Best Sellers Crawler

A headful Playwright crawler that opens Amazon's Best Sellers page, asks an LLM to generate robust selectors, validates them automatically, and exports structured product data.

## Prerequisites
- Node.js 18+
- An OpenAI-compatible API key (set `OPENAI_API_KEY` in a local `.env` file)
- Installed Playwright browser binaries (run `npx playwright install chromium` once)

## Setup
```bash
npm install
npx playwright install chromium
cp .env.example .env  # create and edit with your API key
```

Populate `.env` with:
```
OPENAI_API_KEY=sk-...
# Optional: OPENAI_BASE_URL=https://your-proxy.example.com/v1
```

## Usage
```bash
npm run start
```
The script will launch a visible Chromium window. If Amazon presents a CAPTCHA, resolve it manually in the browser before the script continues. On success it writes `amazon_products.json` (products) and `ai_selectors.json` (selector plan). These outputs are `.gitignore`'d by default; copy samples to a docs folder if you need to share them.

## Development
- `npm run check` – quick syntax check of the crawler.
- The crawler logs every major phase: navigation, selector generation, validation, and extraction. Intermediate HTML snapshots land in `debug_page.html` for inspection.
- To tweak selector rules, adjust the prompt in `amazon-ai-crawler.mjs` or prime the model with your own HTML snippet.

## Sharing
This repository avoids checking in API keys, cookies, and generated artifacts. Before publishing:
- Review `README.md`, update the description for your fork.
- Add a license (MIT, Apache-2.0, etc.) if you plan to open-source it.
- Optionally enable GitHub Actions or Prettier/ESLint to enforce style.
