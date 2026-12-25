function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "Cache-Control": "no-store"
    }
  });
}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[c]);
}

function cleanHTML(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 12000);
}

function getTag(html, name) {
  const match = html.match(
    new RegExp("<" + name + "\\b[^>]*>([\\s\\S]*?)</" + name + ">", "i")
  );
  return match ? cleanHTML(match[1]).slice(0, 300) : "";
}

function getDescription(html) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];

  for (const tag of tags) {
    if (!/\bname=["']description["']/i.test(tag)) continue;

    const match = tag.match(/\bcontent=["']([^"']*)["']/i);
    if (match) return cleanHTML(match[1]).slice(0, 500);
  }

  return "";
}

function validPublicURL(value) {
  try {
    const url = new URL(value);

    if (!["http:", "https:"].includes(url.protocol)) return false;
    if (url.username || url.password) return false;

    const host = url.hostname.toLowerCase();

    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host) ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80:")
    ) return false;

    return true;
  } catch {
    return false;
  }
}

async function allowedByRobots(url) {
  try {
    const target = new URL(url);
    const robotsURL = new URL("/robots.txt", target.origin);

    const response = await fetch(robotsURL, {
      headers: { "User-Agent": "RAILBot/1.0" },
      signal: AbortSignal.timeout(8000)
    });

    if (response.status === 404) return true;
    if (!response.ok) return false;

    const lines = (await response.text()).split(/\r?\n/);
    let applies = false;
    let matchedGroup = false;

    for (const line of lines) {
      const parts = line.split("#")[0].split(":");
      if (parts.length < 2) continue;

      const field = parts.shift().trim().toLowerCase();
      const value = parts.join(":").trim();

      if (field === "user-agent") {
        if (matchedGroup && value !== "") {
          applies = false;
        }

        if (value.toLowerCase() === "railbot") {
          applies = true;
          matchedGroup = true;
        } else if (value === "*" && !matchedGroup) {
          applies = true;
        }
      }

      if (applies && field === "disallow" && value) {
        if (target.pathname.startsWith(value)) return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

async function savePage(env, url, title, description, content) {
  await env.DB.prepare(`
    INSERT INTO pages (url, title, description, content)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      content = excluded.content
  `).bind(url, title, description, content).run();
}

async function addToQueue(env, url, seedUrl, depth) {
  if (!validPublicURL(url)) return false;

  await env.DB.prepare(`
    INSERT INTO crawl_queue (url, seed_url, depth, status)
    VALUES (?, ?, ?, 'pending')
    ON CONFLICT(url) DO NOTHING
  `).bind(url, seedUrl, depth).run();

  return true;
}

function extractLocations(xml) {
  const matches = xml.match(/<loc>\s*[\s\S]*?<\/loc>/gi) || [];

  return matches.map(item =>
    item
      .replace(/<\/?loc>/gi, "")
      .trim()
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
  ).filter(Boolean);
}

async function readSitemap(url, allowedHostname) {
  if (!validPublicURL(url)) return "";

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "RAILBot/1.0",
        "Accept": "application/xml,text/xml,*/*"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) return "";

    const finalURL = response.url || url;

    if (
      !validPublicURL(finalURL) ||
      new URL(finalURL).hostname !== allowedHostname
    ) return "";

    const buffer = await response.arrayBuffer();

    if (buffer.byteLength > 5 * 1024 * 1024) return "";

    const isGzip =
      url.toLowerCase().endsWith(".gz") ||
      finalURL.toLowerCase().endsWith(".gz") ||
      (response.headers.get("content-type") || "").includes("gzip");

    if (isGzip) {
      const stream = new Blob([buffer]).stream()
        .pipeThrough(new DecompressionStream("gzip"));

      return await new Response(stream).text();
    }

    return new TextDecoder().decode(buffer);

  } catch {
    return "";
  }
}

async function getSitemapList(origin, hostname) {
  const list = [];

  try {
    const response = await fetch(origin + "/robots.txt", {
      headers: { "User-Agent": "RAILBot/1.0" },
      signal: AbortSignal.timeout(8000)
    });

    if (response.ok) {
      const text = await response.text();

      for (const line of text.split(/\r?\n/)) {
        const match = line.match(/^\s*sitemap\s*:\s*(\S+)/i);

        if (!match || !validPublicURL(match[1])) continue;

        try {
          const sitemap = new URL(match[1]);

          if (sitemap.hostname === hostname) {
            list.push(sitemap.href);
          }
        } catch {}
      }
    }
  } catch {}

  if (!list.length) {
    list.push(origin + "/sitemap.xml");
    list.push(origin + "/sitemap_index.xml");
  }

  return [...new Set(list)];
}

async function discoverSitemap(env, seedUrl) {
  const seed = new URL(seedUrl);
  const hostname = seed.hostname;
  const origin = seed.origin;

  const sitemapList = await getSitemapList(origin, hostname);

  const sitemapQueue = [...sitemapList];
  const visitedSitemaps = new Set();
  const queuedPages = new Set();

  const MAX_SITEMAPS = 10;
  const MAX_PAGES = 100;

  let sitemapCount = 0;

  while (
    sitemapQueue.length > 0 &&
    sitemapCount < MAX_SITEMAPS &&
    queuedPages.size < MAX_PAGES
  ) {
    const sitemapUrl = sitemapQueue.shift();

    if (visitedSitemaps.has(sitemapUrl)) continue;

    visitedSitemaps.add(sitemapUrl);
    sitemapCount++;

    const xml = await readSitemap(sitemapUrl, hostname);

    if (!xml) continue;

    const locations = extractLocations(xml);

    if (/<sitemapindex\b/i.test(xml)) {
      for (const location of locations) {
        if (sitemapQueue.length >= MAX_SITEMAPS) break;

        try {
          const child = new URL(location);

          if (
            child.hostname === hostname &&
            validPublicURL(child.href) &&
            !visitedSitemaps.has(child.href)
          ) {
            sitemapQueue.push(child.href);
          }
        } catch {}
      }

      continue;
    }

    if (!/<urlset\b/i.test(xml)) continue;

    for (const location of locations) {
      if (queuedPages.size >= MAX_PAGES) break;

      try {
        const page = new URL(location);
        page.hash = "";

        if (
          page.hostname !== hostname ||
          !validPublicURL(page.href)
        ) continue;

        const pageUrl = page.href;

        if (queuedPages.has(pageUrl)) continue;

        queuedPages.add(pageUrl);

        await addToQueue(env, pageUrl, seedUrl, 1);

      } catch {}
    }
  }

  return {
    pagesFound: queuedPages.size,
    sitemapsRead: sitemapCount
  };
}

function getLinks(html, baseUrl) {
  const links = new Set();
  const matches = html.match(/<a\b[^>]*href=["'][^"']+["'][^>]*>/gi) || [];

  for (const tag of matches) {
    const match = tag.match(/href=["']([^"']+)["']/i);
    if (!match) continue;

    try {
      const url = new URL(match[1], baseUrl);

      if (
        url.hostname === new URL(baseUrl).hostname &&
        ["http:", "https:"].includes(url.protocol)
      ) {
        url.hash = "";

        if (
          !/\.(pdf|jpg|jpeg|png|gif|svg|zip|rar|mp4|mp3|webp|css|js)$/i.test(url.pathname)
        ) {
          links.add(url.href);
        }
      }
    } catch {}

    if (links.size >= 30) break;
  }

  return [...links];
}

async function crawlOne(env, item) {
  const url = item.url;

  if (!validPublicURL(url)) {
    throw new Error("Запрещённый адрес.");
  }

  if (!(await allowedByRobots(url))) {
    throw new Error("Обход запрещён правилами robots.txt.");
  }

  const response = await fetch(url, {
    headers: {
      "User-Agent": "RAILBot/1.0",
      "Accept": "text/html"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error("HTTP " + response.status);
  }

  const finalUrl = response.url || url;

  if (
    !validPublicURL(finalUrl) ||
    new URL(finalUrl).hostname !== new URL(url).hostname
  ) {
    throw new Error("Недопустимый адрес перенаправления.");
  }

  const type = response.headers.get("content-type") || "";

  if (!type.includes("text/html")) {
    throw new Error("Это не HTML-страница.");
  }

  const html = (await response.text()).slice(0, 500000);
  const title = getTag(html, "title") || new URL(finalUrl).hostname;
  const description = getDescription(html);
  const content = cleanHTML(html);

  await savePage(env, finalUrl, title, description, content);

  let discovered = 0;
  let sitemapInfo = null;

  if (item.depth === 0) {
    sitemapInfo = await discoverSitemap(env, item.seed_url);
    discovered += sitemapInfo.pagesFound;
  }

  if (item.depth < 2) {
    const links = getLinks(html, finalUrl);

    for (const link of links) {
      await addToQueue(env, link, item.seed_url, item.depth + 1);
      discovered++;
    }
  }

  return {
    title,
    url: finalUrl,
    discovered,
    sitemapInfo
  };
}

async function processQueue(env, limit = 5) {
  const pending = await env.DB.prepare(`
    SELECT id, url, seed_url, depth, attempts
    FROM crawl_queue
    WHERE status = 'pending'
    ORDER BY id ASC
    LIMIT ?
  `).bind(limit).all();

  let processed = 0;

  for (const item of pending.results || []) {
    const claim = await env.DB.prepare(`
      UPDATE crawl_queue
      SET status = 'processing'
      WHERE id = ? AND status = 'pending'
    `).bind(item.id).run();

    if (!claim.meta || claim.meta.changes === 0) continue;

    try {
      await crawlOne(env, item);

      await env.DB.prepare(`
        UPDATE crawl_queue
        SET status = 'done'
        WHERE id = ?
      `).bind(item.id).run();

      processed++;

    } catch (error) {
      const attempts = (item.attempts || 0) + 1;

      await env.DB.prepare(`
        UPDATE crawl_queue
        SET status = ?, attempts = ?
        WHERE id = ?
      `).bind(
        attempts >= 3 ? "failed" : "pending",
        attempts,
        item.id
      ).run();

      console.log("RAIL Bot error:", item.url, error.message);
    }
  }

  return processed;
}

async function crawl(request, env) {
  if (!env.CRAWL_KEY) {
    return json({
      error: "Сначала настройте секрет CRAWL_KEY в Cloudflare."
    }, 503);
  }

  if (
    request.headers.get("Authorization") !==
    "Bearer " + env.CRAWL_KEY
  ) {
    return json({ error: "Неверный ключ доступа." }, 401);
  }

  const body = await request.json().catch(() => ({}));

  let target;

  try {
    target = new URL(body.url);
  } catch {
    return json({ error: "Укажите правильный адрес сайта." }, 400);
  }

  if (!validPublicURL(target.href)) {
    return json({ error: "Этот адрес запрещён." }, 400);
  }

  if (!(await allowedByRobots(target.href))) {
    return json({
      error: "Сайт запрещает обход или robots.txt недоступен."
    }, 403);
  }

  try {
    await addToQueue(env, target.href, target.href, 0);

    return json({
      success: true,
      message: "Сайт добавлен в очередь RAIL Bot.",
      url: target.href,
      note: "Обработка начнётся автоматически по расписанию."
    });

  } catch (error) {
    return json({
      error: "Не удалось добавить сайт: " + error.message
    }, 500);
  }
}

// RAIL RANK — собственный алгоритм ранжирования.
async function searchPages(env, query) {
  const normalizedQuery = query.toLowerCase().trim();

  const words = [...new Set(
    normalizedQuery.split(/\s+/).filter(Boolean)
  )];

  if (!words.length) return [];

  const conditions = words.map(() =>
    "(LOWER(title) LIKE ? OR LOWER(description) LIKE ? OR LOWER(content) LIKE ?)"
  );

  const values = [];

  for (const word of words) {
    const term = "%" + word.replace(/[%_]/g, "") + "%";
    values.push(term, term, term);
  }

  const sql = `
    SELECT id, url, title, description, content
    FROM pages
    WHERE ${conditions.join(" AND ")}
    LIMIT 100
  `;

  const result = await env.DB.prepare(sql)
    .bind(...values)
    .all();

  const ranked = (result.results || []).map(page => {
    const title = (page.title || "").toLowerCase();
    const description = (page.description || "").toLowerCase();
    const content = (page.content || "").toLowerCase();

    let score = 0;

    if (title === normalizedQuery) score += 1000;
    if (title.includes(normalizedQuery)) score += 300;
    if (description.includes(normalizedQuery)) score += 100;
    if (content.includes(normalizedQuery)) score += 30;

    for (const word of words) {
      if (title.includes(word)) score += 50;
      if (description.includes(word)) score += 20;
      if (content.includes(word)) score += 3;
    }

    if (title.startsWith(normalizedQuery)) score += 150;

    return {
      id: page.id,
      url: page.url,
      title: page.title,
      description: page.description,
      score
    };
  });

  ranked.sort((a, b) =>
    b.score - a.score || b.id - a.id
  );

  return ranked.map(({ score, ...page }) => page);
}

function adminHTML() {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RAIL Bot</title>
<style>
*{box-sizing:border-box}
body{
  margin:0;padding:25px 16px;background:#f5f7fb;
  color:#202124;font-family:Arial,sans-serif
}
main{
  max-width:550px;margin:45px auto;background:white;
  padding:25px;border-radius:20px;
  box-shadow:0 4px 20px #0000000c
}
h1{text-align:center;color:#f07824}
h1 span{color:#287bd8}
p{line-height:1.5;color:#666}
input{
  display:block;width:100%;padding:15px;margin:13px 0;
  border:1px solid #ddd;border-radius:12px;font-size:16px
}
button{
  width:100%;padding:15px;border:0;border-radius:12px;
  background:#f07824;color:white;font-size:16px;font-weight:bold
}
button:disabled{opacity:.6}
#result{
  margin-top:18px;padding:14px;border-radius:12px;
  background:#f1f5fa;overflow-wrap:anywhere;white-space:pre-wrap
}
a{color:#287bd8;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>RAIL <span>Bot</span></h1>
<p>Добавляй общедоступные сайты в поисковый индекс RAIL.</p>
<p>Бот автоматически ищет страницы через Sitemap и ссылки.</p>

<form id="crawlForm">
<input id="siteUrl" type="url"
placeholder="https://example.com/" required>
<input id="secret" type="password"
placeholder="Секретный ключ CRAWL_KEY"
autocomplete="off" required>
<button id="submitButton" type="submit">
Добавить сайт в индекс
</button>
</form>

<div id="result">Ожидание команды...</div>
<p><a href="/">← Вернуться к RAIL Search</a></p>
</main>

<script>
const form = document.getElementById("crawlForm");
const result = document.getElementById("result");
const button = document.getElementById("submitButton");

form.addEventListener("submit", async function(event) {
  event.preventDefault();

  const siteUrl = document.getElementById("siteUrl").value.trim();
  const secret = document.getElementById("secret").value;

  button.disabled = true;
  result.textContent = "Добавляем сайт в очередь...";

  try {
    const response = await fetch("/api/crawl", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + secret
      },
      body: JSON.stringify({ url: siteUrl })
    });

    const data = await response.json();
    result.textContent = JSON.stringify(data, null, 2);

  } catch (error) {
    result.textContent = "Ошибка: " + error.message;
  } finally {
    button.disabled = false;
  }
});
</script>
</body>
</html>`;
}

function pageHTML(query = "", results = null) {
  const content = results === null ? "" : results.length
    ? results.map(item => `
      <article>
        <a href="${escapeHTML(item.url)}">${escapeHTML(item.title || item.url)}</a>
        <p>${escapeHTML(item.description || "")}</p>
        <small>${escapeHTML(item.url)}</small>
      </article>
    `).join("")
    : "<p>Ничего не найдено. Попробуйте другой запрос.</p>";

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RAIL Search</title>
<style>
*{box-sizing:border-box}
body{
  margin:0;background:#f5f7fb;color:#202124;
  font-family:Arial,sans-serif;padding:35px 18px
}
main{max-width:720px;margin:70px auto}
h1{text-align:center;font-size:48px;color:#f07824}
h1 span{color:#287bd8}
form{display:flex;gap:8px;margin:30px 0}
input{
  flex:1;min-width:0;padding:16px;
  border:1px solid #ddd;border-radius:25px;font-size:16px
}
button{
  border:0;border-radius:25px;background:#f07824;
  color:white;padding:0 23px;font-size:16px
}
article{
  background:white;padding:18px;margin:15px 0;
  border-radius:14px;box-shadow:0 2px 8px #0000000c
}
article a{color:#287bd8;font-size:19px;text-decoration:none}
article p{line-height:1.5}
small{color:#16834a;overflow-wrap:anywhere}
footer{text-align:center;color:#888;margin-top:50px}
footer a{color:#287bd8;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>RAIL <span>Search</span></h1>
<form action="/search" method="GET">
<input name="q" placeholder="Что ищем?"
value="${escapeHTML(query)}" required>
<button type="submit">Найти</button>
</form>
${content}
<footer>
RAIL Search — независимая поисковая система<br><br>
<a href="/admin">Панель RAIL Bot</a>
</footer>
</main>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/admin") {
        return new Response(adminHTML(), {
          headers: {
            "Content-Type": "text/html; charset=UTF-8",
            "Cache-Control": "no-store"
          }
        });
      }

      if (url.pathname === "/api/search") {
        const query = url.searchParams.get("q") || "";
        const results = await searchPages(env, query);

        return json({
          engine: "RAIL Search",
          query,
          results
        });
      }

      if (url.pathname === "/api/crawl") {
        if (request.method !== "POST") {
          return json({ error: "Используйте POST." }, 405);
        }

        return await crawl(request, env);
      }

      if (url.pathname === "/search") {
        const query = url.searchParams.get("q") || "";
        const results = await searchPages(env, query);

        return new Response(pageHTML(query, results), {
          headers: {
            "Content-Type": "text/html; charset=UTF-8"
          }
        });
      }

      return new Response(pageHTML(), {
        headers: {
          "Content-Type": "text/html; charset=UTF-8"
        }
      });

    } catch (error) {
      return json({
        error: "Ошибка RAIL Search: " + error.message
      }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(processQueue(env, 5));
  }
};