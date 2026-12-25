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
    const robotsURL = new URL("/robots.txt", url);

    const response = await fetch(robotsURL, {
      headers: { "User-Agent": "RAILBot/1.0" },
      signal: AbortSignal.timeout(8000)
    });

    if (!response.ok) return true;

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
        const path = new URL(url).pathname;
        if (path.startsWith(value)) return false;
      }
    }

    return true;
  } catch {
    return false;
  }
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

  if (!["http:", "https:"].includes(target.protocol)) {
    return json({
      error: "Разрешены только HTTP и HTTPS."
    }, 400);
  }

  if (
    target.hostname === "localhost" ||
    target.hostname.endsWith(".localhost") ||
    target.hostname.endsWith(".local") ||
    /^127\.|^10\.|^192\.168\.|^169\.254\./.test(target.hostname)
  ) {
    return json({ error: "Этот адрес запрещён." }, 400);
  }

  if (!(await allowedByRobots(target.href))) {
    return json({
      error: "Сайт запрещает обход или robots.txt недоступен."
    }, 403);
  }

  try {
    const response = await fetch(target.href, {
      headers: {
        "User-Agent": "RAILBot/1.0",
        "Accept": "text/html"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(12000)
    });

    if (!response.ok) {
      return json({
        error: "Сайт ответил с ошибкой: " + response.status
      }, 400);
    }

    const type = response.headers.get("content-type") || "";

    if (!type.includes("text/html")) {
      return json({ error: "Это не HTML-страница." }, 400);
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
    `).bind(
      target.href,
      title,
      description,
      content
    ).run();

    return json({
      success: true,
      message: "Страница добавлена в RAIL Search!",
      title,
      url: target.href
    });

  } catch (error) {
    return json({
      error: "Не удалось загрузить сайт: " + error.message
    }, 500);
  }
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
  margin:0;
  padding:25px 16px;
  background:#f5f7fb;
  color:#202124;
  font-family:Arial,sans-serif
}
main{
  max-width:550px;
  margin:45px auto;
  background:white;
  padding:25px;
  border-radius:20px;
  box-shadow:0 4px 20px #0000000c
}
h1{text-align:center;color:#f07824}
h1 span{color:#287bd8}
p{line-height:1.5;color:#666}
input{
  display:block;
  width:100%;
  padding:15px;
  margin:13px 0;
  border:1px solid #ddd;
  border-radius:12px;
  font-size:16px
}
button{
  width:100%;
  padding:15px;
  border:0;
  border-radius:12px;
  background:#f07824;
  color:white;
  font-size:16px;
  font-weight:bold
}
button:disabled{opacity:.6}
#result{
  margin-top:18px;
  padding:14px;
  border-radius:12px;
  background:#f1f5fa;
  overflow-wrap:anywhere;
  white-space:pre-wrap
}
a{color:#287bd8;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>RAIL <span>Bot</span></h1>
<p>Панель управления роботом RAIL. Добавляй общедоступные страницы в поисковый индекс.</p>

<form id="crawlForm">
<input
  id="siteUrl"
  type="url"
  placeholder="https://example.com/"
  required
>
<input
  id="secret"
  type="password"
  placeholder="Секретный ключ CRAWL_KEY"
  autocomplete="off"
  required
>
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
  result.textContent = "RAIL Bot загружает страницу...";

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
    result.textContent =
      "Ошибка соединения: " + error.message;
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
  }
};