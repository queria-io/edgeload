let mode;
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/mode") {
      mode = await request.text();
      return new Response(null, { status: 204 });
    }
    if (url.hostname !== "target.test") return new Response(null, { status: 500 });
    if (mode === "key" && (request.headers.get("x-key") !== "secret-value" || request.headers.get("x-env") !== "API_KEY")) {
      return new Response(null, { status: 401 });
    }
    if (mode === "slow") await scheduler.wait(300);
    if (mode === "slower") await scheduler.wait(800);
    if (mode === "redirect") return Response.redirect("https://blocked.test/");
    return new Response("local target", {
      status: mode === "error" ? 500 : 200,
      headers: mode === "blocked" ? { "x-test-target": "https://blocked.test/" } : {},
    });
  },
};
