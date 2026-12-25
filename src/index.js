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
    "&": "&amp;", "<": "&lt;", ">": "&gt;",
    '"': "&quot;", "'": "&#39;"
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
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80:") ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) return false;

    return true;
  } catch {
    return false;
  }
}

async function searchPages(env, query) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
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
    SELECT id, url, title, description
    FROM pages
    WHERE ${conditions.join(" AND ")}
    ORDER BY id DESC
    LIMIT 30
  `;

  const result = await env.DB.prepare(sql).bind(...values).all();
  return result.results || [];
}

async function allowedByRobots(url) {
  try {
    const target = new URL(url);
    const robotsURL = new URL("/robots.txt", target.origin);

    const response = await fetch(robotsURL, {
      headers: { "User-Agent": "RAILBot/1.0" },
      redirect: "manual",
      signal: AbortSignal.timeout(8000)
    });

    if (response.status === 404) return true;
    if (!response.ok) return false;

    const robotsText = await response.text();
    let applies = false;

    for (const line of robotsText.split(/\r?\n/)) {
      const parts = line.split("#")[0].split(":");
      if (parts.length < 2) continue;

      const field = parts.shift().trim().toLowerCase();
      const value = parts.join(":").trim();

      if (field === "user-agent") {
        applies =
          value === "*" ||
          value.toLowerCase() === "railbot";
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

function getLinks(html, baseURL) {
  const base = new URL(baseURL);
  const matches = html.matchAll(
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
  );

  const links = new Set();

  for (const match of matches) {
    let href = (match[1] || match[2] || match[3] || "")
      .replace(/&amp;/gi, "&")
      .trim();

    if (!href || href.startsWith("#")) continue;

    try {
      const target = new URL(href, base);

      if (!validPublicURL(target.href)) continue;
      if (target.origin !== base.origin) continue;

      target.hash = "";

      if (target.href.length > 2000) continue;

      if (/\.(pdf|jpg|jpeg|png|gif|webp|svg|zip|rar|mp3|mp4|css|js|xml)(?:$|\?)/i.test(target.href)) {
        continue;
      }

      links.add(target.href);
      if (links.size >= 30) break;
    } catch {
      // Пропускаем некорректные ссылки.
    }
  }

  return [...links];
}

async function addToQueue(env, url, depth = 0, seedURL = url) {
  if (!validPublicURL(url)) return;

  await env.DB.prepare(`
    INSERT INTO crawl_queue (url, seed_url, depth, status)
    VALUES (?, ?, ?, 'pending')
    ON CONFLICT(url) DO NOTHING
  `).bind(url, seedURL, depth).run();
}

async function crawlOne(env, item) {
  const target = new URL(item.url);

  if (!(await allowedByRobots(item.url))) {
    await env.DB.prepare(`
      UPDATE crawl_queue SET status = 'skipped'
      WHERE id = ?
    `).bind(item.id).run();

    return { status: "skipped", url: item.url };
  }

  const response = await fetch(item.url, {
    headers: {
      "User-Agent": "RAILBot/1.0",
      "Accept": "text/html"
    },
    redirect: "manual",
    signal: AbortSignal.timeout(12000)
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error("Перенаправление пропущено ради безопасности.");
  }

  if (!response.ok) {
    throw new Error("Ошибка сайта: " + response.status);
  }

  const type = response.headers.get("content-type") || "";
  if (!type.includes("text/html")) {
    throw new Error("Это не HTML-страница.");
  }

  const html = (await response.text()).slice(0, 500000);
  const title = getTag(html, "title") || target.hostname;
  const description = getDescription(html);
  const content = cleanHTML(html);

  await env.DB.prepare(`
    INSERT INTO pages (url, title, description, content)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      content = excluded.content
  `).bind(item.url, title, description, content).run();

  let addedLinks = 0;

  if (item.depth < 2) {
    const links = getLinks(html, item.url);

    for (const link of links) {
      await addToQueue(env, link, item.depth + 1, item.seed_url);
      addedLinks++;
    }
  }

  await env.DB.prepare(`
    UPDATE crawl_queue
    SET status = 'done', attempts = attempts + 1
    WHERE id = ?
  `).bind(item.id).run();

  return {
    status: "done",
    title,
    url: item.url,
    linksFound: addedLinks
  };
}

async function processQueue(env, limit = 5) {
  const output = [];

  for (let i = 0; i < limit; i++) {
    const result = await env.DB.prepare(`
      SELECT id, url, seed_url, depth, attempts
      FROM crawl_queue
      WHERE status = 'pending'
      ORDER BY id ASC
      LIMIT 1
    `).first();

    if (!result) break;

    const claimed = await env.DB.prepare(`
      UPDATE crawl_queue
      SET status = 'processing'
      WHERE id = ? AND status = 'pending'
    `).bind(result.id).run();

    if (!claimed.meta || claimed.meta.changes === 0) continue;

    try {
      output.push(await crawlOne(env, result));
    } catch (error) {
      const attempts = (result.attempts || 0) + 1;
      const status = attempts >= 3 ? "failed" : "pending";

      await env.DB.prepare(`
        UPDATE crawl_queue
        SET status = ?, attempts = ?
        WHERE id = ?
      `).bind(status, attempts, result.id).run();

      output.push({
        status,
        url: result.url,
        error: error.message
      });
    }
  }

  return output;
}

async function crawl(request, env) {
  if (!env.CRAWL_KEY) {
    return json({ error: "Не настроен секрет CRAWL_KEY." }, 503);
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

  await addToQueue(env, target.href, 0, target.href);

  return json({
    success: true,
    message: "Стартовая страница добавлена в очередь RAIL Bot!",
    url: target.href,
    note: "Робот начнёт обход автоматически по расписанию."
  });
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
body{margin:0;padding:25px 16px;background:#f5f7fb;color:#202124;font-family:Arial,sans-serif}
main{max-width:550px;margin:45px auto;background:white;padding:25px;border-radius:20px;box-shadow:0 4px 20px #0000000c}
h1{text-align:center;color:#f07824}
h1 span{color:#287bd8}
p{line-height:1.5;color:#666}
input{display:block;width:100%;padding:15px;margin:13px 0;border:1px solid #ddd;border-radius:12px;font-size:16px}
button{width:100%;padding:15px;border:0;border-radius:12px;background:#f07824;color:white;font-size:16px;font-weight:bold}
button:disabled{opacity:.6}
#result{margin-top:18px;padding:14px;border-radius:12px;background:#f1f5fa;overflow-wrap:anywhere;white-space:pre-wrap}
a{color:#287bd8;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>RAIL <span>Bot</span></h1>
<p>Добавь стартовую страницу. RAIL Bot будет находить ссылки на этом же сайте и добавлять страницы в очередь.</p>
<form id="crawlForm">
<input id="siteUrl" type="url" placeholder="https://example.com/" required>
<input id="secret" type="password" placeholder="Секретный ключ CRAWL_KEY" autocomplete="off" required>
<button id="submitButton" type="submit">Запустить индексацию сайта</button>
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

  button.disabled = true;
  result.textContent = "Добавляем сайт в очередь...";

  try {
    const response = await fetch("/api/crawl", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + document.getElementById("secret").value
      },
      body: JSON.stringify({
        url: document.getElementById("siteUrl").value.trim()
      })
    });

    result.textContent = JSON.stringify(await response.json(), null, 2);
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
body{margin:0;background:#f5f7fb;color:#202124;font-family:Arial,sans-serif;padding:35px 18px}
main{max-width:720px;margin:70px auto}
h1{text-align:center;font-size:48px;color:#f07824}
h1 span{color:#287bd8}
form{display:flex;gap:8px;margin:30px 0}
input{flex:1;min-width:0;padding:16px;border:1px solid #ddd;border-radius:25px;font-size:16px}
button{border:0;border-radius:25px;background:#f07824;color:white;padding:0 23px;font-size:16px}
article{background:white;padding:18px;margin:15px 0;border-radius:14px;box-shadow:0 2px 8px #0000000c}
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
<input name="q" placeholder="Что ищем?" value="${escapeHTML(query)}" required>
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
        return json({
          engine: "RAIL Search",
          query,
          results: await searchPages(env, query)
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
          headers: { "Content-Type": "text/html; charset=UTF-8" }
        });
      }

      return new Response(pageHTML(), {
        headers: { "Content-Type": "text/html; charset=UTF-8" }
      });
    } catch (error) {
      return json({ error: "Ошибка RAIL Search: " + error.message }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(processQueue(env, 5));
  }
};