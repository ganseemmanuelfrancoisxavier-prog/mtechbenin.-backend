// Cache en mémoire des réponses publiques les plus consultées.
// Les écritures correspondantes invalident immédiatement leur groupe; le TTL
// couvre aussi les mises à jour effectuées en dehors de ce processus.
const TTL_MS = 60_000;
const publicResponses = new Map();

function publicGroup(pathname, query) {
  if (pathname === "/products") {
    if (query.includeInactive === "true" || query.active === "false" || query.search) return null;
    return "products";
  }
  if (pathname !== "/products/search" && pathname.startsWith("/products/") && !pathname.slice("/products/".length).includes("/")) return "products";
  if (pathname === "/categories" && query.includeInactive !== "true") return "categories";
  if (pathname === "/hero") return "hero";
  if (pathname === "/ads") return "ads";
  if (pathname === "/client-media") return "client-media";
  if (pathname === "/subscriptions") return "subscriptions";
  if (pathname === "/reviews/featured" || (pathname.startsWith("/reviews/") && !pathname.slice("/reviews/".length).includes("/"))) return "reviews";
  if (pathname === "/settings/public") return "settings";
  if (pathname === "/faq") return "faq";
  return null;
}

function mutationGroup(pathname) {
  if (pathname.startsWith("/products") || pathname.startsWith("/orders") || pathname === "/subscriptions/order") return "products";
  if (pathname.startsWith("/categories")) return "categories";
  if (pathname.startsWith("/hero")) return "hero";
  if (pathname.startsWith("/ads")) return "ads";
  if (pathname.startsWith("/client-media")) return "client-media";
  if (pathname.startsWith("/subscriptions")) return "subscriptions";
  if (pathname.startsWith("/reviews")) return "reviews";
  if (pathname.startsWith("/settings")) return "settings";
  if (pathname.startsWith("/faq")) return "faq";
  return null;
}

function invalidate(group) {
  if (!group) return;
  for (const [key, entry] of publicResponses) {
    if (entry.group === group) publicResponses.delete(key);
  }
}

module.exports = function publicApiCache(req, res, next) {
  if (req.method !== "GET") {
    invalidate(mutationGroup(req.path));
    return next();
  }

  const group = publicGroup(req.path, req.query);
  if (!group || req.headers.authorization || req.headers.cookie || req.headers["x-admin-key"]) {
    return next();
  }

  const key = `${group}:${req.originalUrl}`;
  const cached = publicResponses.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader("X-API-Cache", "HIT");
    return res.status(cached.status).json(cached.body);
  }
  if (cached) publicResponses.delete(key);

  const sendJson = res.json.bind(res);
  res.setHeader("X-API-Cache", "MISS");
  res.json = (body) => {
    if (res.statusCode >= 200 && res.statusCode < 300 && !res.getHeader("set-cookie")) {
      publicResponses.set(key, {
        group,
        status: res.statusCode,
        body,
        expiresAt: Date.now() + TTL_MS,
      });
    }
    res.json = sendJson;
    return sendJson(body);
  };

  return next();
};
