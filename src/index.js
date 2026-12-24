
const pages = [
  {
    title: "RAIL — официальный поиск",
    url: "https://example.com/",
    description: "Добро пожаловать в поисковую систему RAIL."
  },
  {
    title: "Документация JavaScript",
    url: "https://developer.mozilla.org/",
    description: "Материалы о JavaScript, HTML и веб-разработке."
  },
  {
    title: "Wikipedia",
    url: "https://www.wikipedia.org/",
    description: "Свободная энциклопедия и база знаний."
  },
  {
    title: "GitHub",
    url: "https://github.com/",
    description: "Платформа для разработки программного обеспечения."
  }
];

function search(query) {
  const words = query.toLowerCase().trim().split(/\s+/);

  return pages
    .map(page => {
      const text = (
        page.title + " " + page.description + " " + page.url
      ).toLowerCase();

      const score = words.reduce(
        (total, word) => total + (text.includes(word) ? 1 : 0),
        0
      );

      return { ...page, score };
    })
    .filter(page => page.score > 0)
    .sort((a, b) => b.score - a.score);
}

function escapeHTML(text) {
  return String(text).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function pageHTML(query = "", results = null) {
  let content = "";

  if (results !== null) {
    content = results.length
      ? results.map(item => `
        <article>
          <a href="${escapeHTML(item.url)}">
            ${escapeHTML(item.title)}
          </a>
          <p>${escapeHTML(item.description)}</p>
          <small>${escapeHTML(item.url)}</small>
        </article>
      `).join("")
      : "<p>Ничего не найдено. Попробуйте другой запрос.</p>";
  }

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RAIL Search</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f5f7fb;color:#202124;
font-family:Arial,sans-serif;padding:35px 18px}
main{max-width:720px;margin:70px auto}
h1{text-align:center;font-size:48px;color:#f07824}
h1 span{color:#287bd8}
form{display:flex;gap:8px;margin:30px 0}
input{flex:1;min-width:0;padding:16px;border:1px solid #ddd;
border-radius:25px;font-size:16px}
button{border:0;border-radius:25px;background:#f07824;
color:white;padding:0 23px;font-size:16px}
article{background:white;padding:18px;margin:15px 0;
border-radius:14px;box-shadow:0 2px 8px #0000000c}
article a{color:#287bd8;font-size:19px;text-decoration:none}
article p{line-height:1.5}
small{color:#16834a}
footer{text-align:center;color:#888;margin-top:50px}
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
<footer>RAIL Search — собственный поисковый проект</footer>
</main>
</body>
</html>`;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/api/search") {
      const query = url.searchParams.get("q") || "";

      return Response.json({
        engine: "RAIL Search",
        query,
        results: search(query)
      });
    }

    if (url.pathname === "/search") {
      const query = url.searchParams.get("q") || "";
      return new Response(
        pageHTML(query, search(query)),
        { headers: { "Content-Type": "text/html; charset=UTF-8" } }
      );
    }

    return new Response(pageHTML(), {
      headers: { "Content-Type": "text/html; charset=UTF-8" }
    });
  }
};
