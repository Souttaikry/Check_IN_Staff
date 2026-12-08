const handle = require("../server");

module.exports = function vercelHandler(request, response) {
  const url = new URL(request.url, "https://" + (request.headers.host || "localhost"));
  const originalPath = url.searchParams.get("__path");
  if (originalPath) {
    url.searchParams.delete("__path");
    request.url = originalPath + url.search;
  }
  return handle(request, response).catch((error) => {
    const status = error.statusCode || 500;
    if (status >= 500) console.error("Request failed:", error.message);
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify({
      error: status >= 500 && status !== 503 ?
        "Database request failed: " + error.message : error.message,
    }));
  });
};
