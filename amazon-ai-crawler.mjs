// amazon-ai-crawler.mjs
import { chromium } from 'playwright';
import OpenAI from "openai";
import fs from "fs";
import dotenv from "dotenv";

/** ==================== 可配置项 ==================== **/
const TARGET_URL = "https://www.amazon.com/gp/bestsellers/?ref_=nav_cs_bestsellers";
const OUT_DATA = "amazon_products.json";
const OUT_RULES = "ai_selectors.json";
const COOKIE_FILE = "cookies.json"; // 持久化 cookie
const USE_COOKIES = false; // 需要持久化会话时改为 true

// 真实 UA 池
const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/120.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:109.0) Gecko/20100101 Firefox/120.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Edge/120.0.0.0",
];

// 代理（如需）
const PROXY_CONFIG = {
  // server: "http://your-proxy:port",
  // username: "user",
  // password: "pass",
};
/** ================================================== **/

// 杂项工具
async function randomDelay() {
  const delay = Math.floor(Math.random() * 4000) + 3000; // 3-7s
  return new Promise((resolve) => setTimeout(resolve, delay));
}
function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}
function stripFences(s) {
  if (!s) return s;
  return s.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
}
function parseJSONLoose(s) {
  const text = stripFences(s || "");
  const i = text.indexOf('{');
  const j = text.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(text.slice(i, j + 1)); } catch {}
  }
  return JSON.parse(text);
}
function toAbs(url) {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  return `https://www.amazon.com${url}`;
}
function normalize(items) {
  if (!Array.isArray(items)) {
    console.warn("⚠️ normalize 收到非数组，原始值:", items);
    return [];
  }
  return items.map(x => ({
    title: (x.title || "").trim(),
    link: toAbs(x.link || ""),
    image: x.image ? x.image.trim() : null,
    price: (x.price || "").trim() || null
  })).filter(x => x.title && x.link);
}

function stripScriptsAndStyles(html = "") {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--([\s\S]*?)-->/g, '')
    .trim();
}

function buildSnippet(html = "", fallbackLength = 50000) {
  if (!html) return "";
  const lower = html.toLowerCase();
  const targets = [
    'data-asin',
    'p13n-sc-uncoverable-faceout',
    'zg-ordered-list',
    'zg-grid-single-container',
    'zg-grid-general-faceout',
    'zg-grid',
    'sc-list-item'
  ];
  for (const needle of targets) {
    const idx = lower.indexOf(needle);
    if (idx !== -1) {
      const start = Math.max(0, idx - 2000);
      const end = Math.min(html.length, idx + 40000);
      return html.slice(start, end);
    }
  }
  return html.slice(0, fallbackLength);
}

// 更安全的重试（把 client 注入，便于在限流时抓取内容）
async function captureErrorPage(page, attempt) {
  if (!page) return;
  try {
    const html = await page.content();
    fs.writeFileSync(`error_page_${attempt}.html`, html);
    console.warn(`已保存错误页面 -> error_page_${attempt}.html`);
  } catch (contentError) {
    console.warn("抓取错误页面失败：", contentError.message);
  }
}

async function retryWithBackoff(fn, { page, label } = {}, maxRetries = 5, baseDelay = 5000) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 1) {
        console.log(`↻ 重试${label ? `（${label}）` : ''}：第 ${attempt}/${maxRetries} 次尝试`);
      }
      const result = await fn();
      // 简单的限流/CAPTCHA 嗅探（字符串级）
      const asText = typeof result === 'string' ? result : JSON.stringify(result || {});
      if (/Request was throttled|CAPTCHA/i.test(asText)) {
        throw new Error("Throttling or CAPTCHA detected");
      }
      return result;
    } catch (e) {
      const throttled = /throttled|CAPTCHA/i.test(e?.message || "");
      if (throttled && attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt - 1) + Math.random() * 200;
        console.warn(`⚠️ 限流/CAPTCHA${label ? `（${label}）` : ''}：${e.message || e}，${attempt}/${maxRetries} 次尝试，${Math.round(delay)}ms 后重试`);
        await captureErrorPage(page, attempt);
        await new Promise(r => setTimeout(r, delay));
      } else {
        throw e;
      }
    }
  }
}

// Cookies
async function loadCookies(context) {
  if (!USE_COOKIES) return;
  if (fs.existsSync(COOKIE_FILE)) {
    const cookies = JSON.parse(fs.readFileSync(COOKIE_FILE, "utf-8"));
    if (Array.isArray(cookies) && cookies.length) {
      await context.addCookies(cookies);
      console.log("Loaded cookies from", COOKIE_FILE);
    }
  }
}
async function saveCookies(context) {
  if (!USE_COOKIES) return;
  const cookies = await context.cookies();
  fs.writeFileSync(COOKIE_FILE, JSON.stringify(cookies, null, 2));
  console.log("Saved cookies to", COOKIE_FILE);
}

// 带请求头的安全跳转
async function safeNavigateWithHeaders(page, url) {
  await randomDelay();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle").catch(() => {});
}

// 页面阻断检测
async function ensurePageReady(page) {
  const bodyText = await page.evaluate(() => document.body?.innerText || "");
  if (/Request was throttled/i.test(bodyText)) {
    throw new Error("Throttling or CAPTCHA detected");
  }
  if (/captcha/i.test(bodyText) && !/product/i.test(bodyText)) {
    throw new Error("Throttling or CAPTCHA detected");
  }
  return bodyText;
}

async function main() {
  dotenv.config();
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("缺少 OPENAI_API_KEY 环境变量");
  }

  let browser;
  try {
    const launchOptions = {
      headless: false,
      args: ["--start-maximized"],
    };
    console.log("🚀 启动 Playwright Chromium 浏览器 (headless=false)...");
    if (PROXY_CONFIG.server) {
      launchOptions.proxy = {
        server: PROXY_CONFIG.server,
        username: PROXY_CONFIG.username || undefined,
        password: PROXY_CONFIG.password || undefined,
      };
    }

    browser = await chromium.launch(launchOptions);
    console.log("✅ 浏览器已启动，创建上下文与页面...");
    const userAgent = getRandomUserAgent();
    const contextOptions = {
      userAgent,
      viewport: { width: 1366, height: 768 },
      extraHTTPHeaders: {
        "accept-language": "en-US,en;q=0.9",
        "upgrade-insecure-requests": "1",
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        "sec-fetch-site": "none",
        "sec-fetch-mode": "navigate",
        "sec-fetch-user": "?1",
        "sec-fetch-dest": "document",
      },
    };
    const context = await browser.newContext(contextOptions);
    await loadCookies(context);

    const page = await context.newPage();
    page.setDefaultTimeout(60000);

    console.log(`🌐 导航至 ${TARGET_URL} ...`);
    await retryWithBackoff(async () => {
      await safeNavigateWithHeaders(page, TARGET_URL);
      await ensurePageReady(page);
      return "ok";
    }, { page, label: "页面导航" });
    console.log("✅ 页面加载完成");

    await saveCookies(context);

    await randomDelay();

    const waitTargets = [
      '[data-asin][data-component-type="s-search-result"]',
      '#zg-ordered-list li',
      '.zg-grid-general-faceout',
      '.p13n-sc-uncoverable-faceout'
    ];
    let waitHit = false;
    for (const sel of waitTargets) {
      try {
        await page.waitForSelector(sel, { timeout: 15000 });
        console.log(`✅ 检测到商品节点: ${sel}`);
        waitHit = true;
        break;
      } catch {}
    }
    if (!waitHit) {
      console.warn("⚠️ 在预期时间内未检测到商品节点，继续执行但结果可能不完整");
    }

    await randomDelay();
    console.log("📸 抓取页面 HTML 与无障碍快照...");
    const pageHtml = await page.content();
    fs.writeFileSync("debug_page.html", pageHtml);
    const sanitizedHtml = stripScriptsAndStyles(pageHtml);

    const focusedHtmlRaw = await page.evaluate(() => {
      const preferSelectors = [
        '#zg-ordered-list',
        '#zg-grid-single-container',
        '#zg-center-div',
        '#zg-grid-container',
        '.zg-grid-general-faceout',
      ];
      for (const sel of preferSelectors) {
        const node = document.querySelector(sel);
        if (node && node.innerHTML && node.innerHTML.length > 500) {
          return node.outerHTML;
        }
      }
      const asinCards = Array.from(document.querySelectorAll('[data-asin][data-component-type="s-search-result"]')).slice(0, 12);
      if (asinCards.length) {
        return asinCards.map(el => el.outerHTML).join('\n');
      }
      const ordered = Array.from(document.querySelectorAll('#zg-ordered-list > li, ol[data-testid="grid-deals-container"] > li')).slice(0, 12);
      if (ordered.length) {
        return ordered.map(el => el.outerHTML).join('\n');
      }
      return document.body?.innerHTML || '';
    });
    const focusedHtml = stripScriptsAndStyles(focusedHtmlRaw || sanitizedHtml);
    if (!focusedHtml || focusedHtml.length < 500) {
      console.warn("⚠️ 未能提取到商品主体 HTML，改用整页 HTML 片段");
    } else {
      console.log(`✅ 捕获到商品主体 HTML 片段，长度 ${focusedHtml.length} 字符`);
    }

    let snapshot = await retryWithBackoff(
      () => page.accessibility.snapshot({ interestingOnly: false }),
      { page, label: "页面快照" }
    );
    if (!snapshot) {
      snapshot = { html: await page.content() };
    }
    console.log("✅ 快照完成，开始请求选择器方案");

    const openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL // 可选：自定义网关
    });

    const SYSTEM_PROMPT = `
You are a DOM analysis expert assisting an Amazon Best Sellers scraper. The input is either an accessibility snapshot JSON or raw HTML from https://www.amazon.com/gp/bestsellers.
Return a JSON object only (no commentary, no fences) shaped as:
{
  "strategy": "css" | "xpath",
  "container": "<selector>",
  "fields": {
    "title": "<relative selector>",
    "link": "<relative selector>",
    "image": "<relative selector>",
    "price": "<relative selector>"
  },
  "notes": "<optional short rationale>"
}
Requirements:
- Target the Best Seller product tiles only. Ignore carousels, ads, recommendation sidebars, or footer content.
- Prefer stable attributes such as [data-asin], [data-component-type="s-search-result"], aria-labels, or semantic tags. Avoid brittle nth-child selectors unless there is no alternative.
- The container must correspond to one product card and match all visible products in the list/grid (ideally 10+ items).
- "title" must resolve to the customer-facing name (usually within h2 > a > span) and exclude seller badges.
- "link" should select the anchor leading to the detail page (dp/ or gp/ URL). Ensure getAttribute('href') returns a valid absolute or relative product URL.
- "image" should identify the primary product image element (img or picture > source) so that src or data-src yields the product image.
- "price" should capture the shopper-visible price; fall back to deal/discount price if the standard price is absent, but skip empty placeholders like "See price in cart".
- Explicitly avoid any selectors that include carousel elements (classes/id such as zg-carousel, a-carousel-card, carousel, gridZ, p13n-asin-carousel). These are not part of the main best-seller grid.
- The main list typically lives under containers like #zg-ordered-list, #zg-grid-single-container, or div[data-asin][data-component-type="s-search-result"]. Prefer those regions.
- Avoid relying on legacy "p13n-" class names unless the snippet clearly shows no alternative; prioritize data-asin anchored product tiles that appear in the focused HTML.
- Verify mentally that the selectors return multiple results on the given snapshot before responding.
- If CSS cannot express a robust path, return XPath selectors instead.
- Keep field selectors relative to the container so they can be evaluated inside each card.
`;

    const snapText = JSON.stringify(snapshot, null, 2);
    const htmlSnippet = buildSnippet(focusedHtml || sanitizedHtml, 60000);
    const selectorContext = `Accessibility Snapshot (json):\n${snapText}\n\nFocused HTML Snippet (sanitized):\n${htmlSnippet}`;

    async function requestSelectors(extraInstruction = "", extraContent = null) {
      const messages = [
        { role: "system", content: SYSTEM_PROMPT + extraInstruction },
        { role: "user", content: extraContent ?? selectorContext }
      ];
      const response = await retryWithBackoff(
        () => openai.chat.completions.create({
        //   model: "gpt-4o-mini",
          model: "gemini-2.5-pro",
          messages,
          temperature: 0.1
        }),
        { page, label: "请求选择器" }
      );
      return parseJSONLoose(response.choices[0]?.message?.content || "");
    }

    async function validatePlan(planToCheck, snippet) {
      const VALIDATOR_PROMPT = `
You review selector plans for the Amazon Best Sellers page (https://www.amazon.com/gp/bestsellers).
Given the proposed selectors and an HTML snapshot fragment, decide if the plan will capture all visible product cards with title/link/image/price.
Validation rules:
- Container must match each product tile (data-asin items) and nothing else.
- Title selector should read the buyer-facing product name.
- Link selector should hit the product anchor (with href to dp/gp URLs).
- Image selector must get the main product image element.
- Price selector must return the price text customers see; empty/missing price is acceptable only when the card truly lacks a price.
- Reject plans that rely on nth-child or other brittle indices when more stable attributes exist.
- Reject plans that point at sponsored carousels, side widgets, or summary headers.
Respond ONLY with JSON in the form {"status":"ok"|"revise","reason":"...","hints":["..."]}.
`; 
      const messages = [
        { role: "system", content: VALIDATOR_PROMPT },
        { role: "user", content: JSON.stringify({ plan: planToCheck, htmlSnippet: snippet }) }
      ];
      const response = await retryWithBackoff(
        () => openai.chat.completions.create({
        //   model: "gpt-4o-mini",
          model: "gemini-2.5-pro",
          messages,
          temperature: 0
        }),
        { page, label: "验证选择器" }
      );
      return parseJSONLoose(response.choices[0]?.message?.content || "");
    }

    console.log("🤖 请求第 1 版选择器方案...");
    let plan = await requestSelectors();
    if (!plan?.container || !plan?.fields) {
      plan = await requestSelectors("\n只返回 JSON 对象，不要任何解释或围栏。", snapText);
    }

    const validationSnippet = htmlSnippet;
    console.log(`🧩 验证 HTML 片段长度: ${validationSnippet.length}`);
    const snippetHasProduct = /data-asin|p13n-sc-uncoverable-faceout|zg-ordered-list|zg-grid-general-faceout/i.test(validationSnippet);
    console.log(`🧩 验证片段包含商品标记: ${snippetHasProduct ? '是' : '否'}`);
    if (!snippetHasProduct) {
      console.warn("⚠️ 验证片段可能不包含商品节点，验证可能失败");
    }
    let validation = null;
    if (plan?.container && plan?.fields) {
      console.log("🔍 校验第 1 版选择器...");
      validation = await validatePlan(plan, validationSnippet);
      console.log(`✅ 第 1 次验证结果: ${validation?.status || "unknown"}`);
      if (validation?.status !== "ok") {
        console.warn("❌ 第 1 次验证未通过:", validation?.reason || "无原因");
        if (Array.isArray(validation?.hints) && validation.hints.length) {
          console.warn("   提示:", validation.hints.join(" | "));
        }
      }
    }

    const firstPlan = plan;
    const firstValidation = validation;

    const feedbackSummary = firstValidation
      ? `status=${firstValidation.status || "unknown"}; reason=${firstValidation.reason || ""}; hints=${(firstValidation.hints || []).join(' | ')}`
      : "no validation feedback";

    let plan2 = null;
    let validation2 = null;

    if (firstValidation?.status !== "ok") {
      console.log("🤖 基于验证反馈请求第 2 版选择器...");
      plan2 = await requestSelectors(
        `\nPrevious plan: ${JSON.stringify(firstPlan)}\nValidation summary: ${feedbackSummary}\nRe-run the analysis on the provided snapshot and return a final selector plan that strictly targets the primary Best Sellers grid (e.g. #zg-ordered-list, #zg-grid-single-container, div[data-asin][data-component-type="s-search-result"]).\nAvoid all carousel/side widgets. If the first plan already meets every rule, you may return the same selectors but double-check their robustness. JSON only.`,
        validationSnippet
      );
      if (plan2 && (!plan2.container || !plan2.fields)) {
        console.warn("⚠️ 第 2 版选择器缺少字段，将使用第 1 版结果");
        plan2 = null;
      }

      if (plan2) {
        console.log("🔍 校验第 2 版选择器...");
        validation2 = await validatePlan(plan2, validationSnippet);
        console.log(`✅ 第 2 次验证结果: ${validation2?.status || "unknown"}`);
        if (validation2?.status !== "ok") {
          console.warn("❌ 第 2 次验证未通过:", validation2?.reason || "无原因");
          if (Array.isArray(validation2?.hints) && validation2.hints.length) {
            console.warn("   提示:", validation2.hints.join(" | "));
          }
        }
      }
    } else {
      console.log("✅ 第 1 版选择器已通过验证，跳过第 2 次生成");
    }

    if (plan2 && validation2?.status !== "revise") {
      plan = plan2;
      validation = validation2;
      console.log("🎯 采用第 2 版选择器方案");
    } else if (firstValidation?.status === "ok" && !plan2) {
      console.log("🎯 保留第 1 版选择器方案");
    } else if (firstValidation?.status === "ok" && validation2?.status === "revise") {
      console.warn("⚠️ 第 2 次验证未通过，回退到第 1 版方案");
      plan = firstPlan;
      validation = firstValidation;
    } else if (!firstPlan && plan2) {
      plan = plan2;
      validation = validation2;
    }

    async function evaluateWithPlan(currentPlan) {
      return page.evaluate(({ plan }) => {
        const strategy = (plan.strategy || "css").toLowerCase();
        const containerSel = plan.container;
        const fields = plan.fields || {};
        const useXPath = strategy === "xpath";

        function text(el) { return (el?.textContent || "").trim(); }
        function attr(el, name) { return el?.getAttribute?.(name) || null; }
        function pickLink(el) {
          const href = attr(el, "href");
          if (!href) return null;
          try {
            const u = new URL(href, location.href);
            return u.toString();
          } catch { return href; }
        }
        function xpathAll(root, sel) {
          const nodes = [];
          const snapshot = document.evaluate(sel, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < snapshot.snapshotLength; i++) {
            nodes.push(snapshot.snapshotItem(i));
          }
          return nodes;
        }
        function xpathOne(root, sel) {
          return document.evaluate(sel, root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        }
        function selectAll(root, sel) {
          if (!sel) return [];
          return useXPath ? xpathAll(root, sel) : Array.from(root.querySelectorAll(sel));
        }
        function selectOne(root, sel) {
          if (!sel) return null;
          return useXPath ? xpathOne(root, sel) : root.querySelector(sel);
        }

        if (document.querySelector('form[action*="/errors/validateCaptcha"]')) {
          throw new Error("CAPTCHA detected on page");
        }
        if (/captcha/i.test(document.body?.innerText || "")) {
          throw new Error("CAPTCHA detected on page");
        }

        const containers = selectAll(document, containerSel);
        const out = [];
        for (const card of containers) {
          const tEl = selectOne(card, fields.title);
          const lEl = selectOne(card, fields.link);
          const linkEl = lEl || (tEl?.closest?.('a') || tEl?.querySelector?.('a'));
          const iEl = selectOne(card, fields.image);
          const pEl = selectOne(card, fields.price);

          const title = text(tEl) || text(linkEl);
          const link = pickLink(linkEl);
          const image = attr(iEl, "src") || attr(iEl, "data-src") || attr(iEl, "srcset") || null;
          const price = text(pEl) || null;

          if (title && (link || linkEl)) {
            out.push({ title, link: link || (linkEl ? pickLink(linkEl) : null), image, price });
          }
        }
        return out;
      }, { plan: currentPlan });
    }

    if (!plan?.container || !plan?.fields) {
      throw new Error("AI 未返回有效的选择器方案：" + JSON.stringify(plan));
    }

    if (validation?.status === "revise") {
      console.warn("⚠️ 选择器验证仍未通过，将按计划继续，但结果可能不完整。");
      if (validation?.reason) {
        console.warn("   最终验证原因:", validation.reason);
      }
      if (Array.isArray(validation?.hints) && validation.hints.length) {
        console.warn("   建议:", validation.hints.join(" | "));
      }
    }

    console.log("📝 选择器方案写入 ai_selectors.json");
    fs.writeFileSync(OUT_RULES, JSON.stringify(plan, null, 2));

    await randomDelay();
    console.log("🧪 在页面中执行选择器... ");
    let dataRaw = await retryWithBackoff(() => evaluateWithPlan(plan), { page, label: "页面执行" });

    if (!Array.isArray(dataRaw) || dataRaw.length === 0) {
      console.warn("⚠️ AI 策略未命中结果，尝试用页面 HTML 重新生成选择器");
      const snippetLimit = 20000;
      const truncated = buildSnippet(focusedHtml || sanitizedHtml, snippetLimit);
      const extraInstruction = `\nThe previous selector plan ${JSON.stringify(plan)} produced 0 items when evaluated.
You must return new selectors that match the Amazon Best Sellers product cards.
Prioritise attributes like [data-asin][data-component-type="s-search-result"] and ensure the container covers all product tiles.
Below is a truncated HTML snippet (first ${snippetLimit} characters) to guide you. Output JSON only.`;
      const plan2 = await requestSelectors(extraInstruction, truncated);
      if (plan2?.container && plan2?.fields) {
        plan = plan2;
        fs.writeFileSync(OUT_RULES, JSON.stringify(plan, null, 2));
        console.log("🔁 使用备用提示生成的新选择器，重新执行...");
        dataRaw = await retryWithBackoff(() => evaluateWithPlan(plan), { page, label: "备用方案执行" });
      }
    }

    console.log("📦 抽取到原始结果条数:", Array.isArray(dataRaw) ? dataRaw.length : "非数组");

    const items = normalize(dataRaw || []);
    fs.writeFileSync(OUT_DATA, JSON.stringify(items, null, 2));
    console.log(`🎉 完成：${items.length} 条记录写入 ${OUT_DATA}，选择器方案写入 ${OUT_RULES}`);
  } finally {
    if (browser) {
      try {
        await browser.close();
        console.log("👋 浏览器已关闭");
      } catch {}
    }
  }
}

main().catch(e => {
  console.error("Error:", e.message);
  if (e.message.includes("CAPTCHA")) {
    console.error("CAPTCHA detected. 请在真实浏览器中手动通过一次验证，保存 cookies 后再试。");
  }
  process.exit(1);
});
