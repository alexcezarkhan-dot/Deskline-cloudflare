// GitHub OAuth endpoint for Decap CMS at /admin.
// Netlify Identity used to handle this; Cloudflare has no equivalent, so this
// small Worker does the OAuth dance and hands the token to the CMS popup.

const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";

function html(body) {
  return new Response(`<!doctype html><html><body><script>${body}</script></body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/auth") {
      if (!env.GITHUB_CLIENT_ID) {
        return new Response("GITHUB_CLIENT_ID is not configured", { status: 500 });
      }
      const authorize = new URL(GITHUB_AUTHORIZE);
      authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
      authorize.searchParams.set("redirect_uri", `${url.origin}/callback`);
      authorize.searchParams.set("scope", "repo,user");
      return Response.redirect(authorize.toString(), 302);
    }

    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      if (!code) return new Response("Missing OAuth code", { status: 400 });

      const tokenRes = await fetch(GITHUB_TOKEN, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
        }),
      });
      const data = await tokenRes.json();

      if (!data.access_token) {
        return html(
          `window.opener && window.opener.postMessage('authorization:github:error:' + ${JSON.stringify(
            JSON.stringify({ message: data.error_description || data.error || "OAuth failed" })
          )}, '*');`
        );
      }

      return html(`
        (function () {
          var token = ${JSON.stringify(data.access_token)};
          function receiveMessage(e) {
            if (!window.opener) return;
            window.opener.postMessage(
              'authorization:github:success:' + JSON.stringify({ token: token, provider: 'github' }),
              e.origin
            );
            window.removeEventListener('message', receiveMessage, false);
          }
          window.addEventListener('message', receiveMessage, false);
          if (window.opener) window.opener.postMessage('authorizing:github', '*');
        })();
      `);
    }

    return new Response("Not found", { status: 404 });
  },
};
