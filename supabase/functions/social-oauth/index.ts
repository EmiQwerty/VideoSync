type Platform = "youtube" | "instagram" | "tiktok";

interface TokenPayload {
  accessToken?: string;
  refreshToken?: string;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const JSON_HEADERS = {
  ...CORS_HEADERS,
  "Content-Type": "application/json; charset=utf-8",
};
const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const PLATFORMS = new Set<Platform>(["youtube", "instagram", "tiktok"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function env(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Variabile d'ambiente mancante: ${name}`);
  return value;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function randomValue(size = 32): string {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function sha256(value: string): Promise<string> {
  return base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))),
  );
}

async function encryptionKey(): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(env("SOCIAL_TOKEN_ENCRYPTION_KEY")), (c) =>
    c.charCodeAt(0)
  );
  if (raw.byteLength !== 32) {
    throw new Error("SOCIAL_TOKEN_ENCRYPTION_KEY deve contenere 32 byte in base64");
  }
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
}

async function encrypt(payload: TokenPayload): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      await encryptionKey(),
      encoder.encode(JSON.stringify(payload)),
    ),
  );
  return JSON.stringify({
    v: 1,
    iv: base64url(iv),
    data: base64url(ciphertext),
  });
}

function adminHeaders(prefer?: string): HeadersInit {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  return {
    Authorization: `Bearer ${key}`,
    apikey: key,
    "Content-Type": "application/json",
    ...(prefer ? { Prefer: prefer } : {}),
  };
}

async function apiError(response: Response): Promise<string> {
  const text = await response.text();
  try {
    const data = JSON.parse(text);
    return data?.error?.message ?? data?.error_description ??
      data?.error?.message ?? data?.message ?? text;
  } catch {
    return text || `${response.status} ${response.statusText}`;
  }
}

async function ensureOk(response: Response, service: string): Promise<Response> {
  if (!response.ok) throw new Error(`${service}: ${await apiError(response)}`);
  return response;
}

async function authenticatedUserId(request: Request): Promise<string> {
  const authorization = request.headers.get("authorization");
  if (!authorization) throw new Error("Autenticazione richiesta");
  const response = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`, {
    headers: {
      Authorization: authorization,
      apikey: env("SUPABASE_ANON_KEY"),
    },
  });
  await ensureOk(response, "Autenticazione Supabase");
  return (await response.json()).id;
}

function callbackUrl(request: Request, platform: Platform): string {
  return `${new URL(request.url).origin}/social-oauth/${platform}/callback`;
}

function safeReturnUrl(value: unknown): string {
  const fallback = Deno.env.get("APP_RETURN_URL")?.trim() || "";
  const candidate = typeof value === "string" && value ? value : fallback;
  if (!candidate) return "";
  const url = new URL(candidate);
  if (!["http:", "https:", "tauri:"].includes(url.protocol)) {
    throw new Error("returnUrl non consentito");
  }
  return url.toString();
}

async function saveState(
  state: string,
  userId: string,
  platform: Platform,
  codeVerifier: string | null,
  returnUrl: string,
) {
  const response = await fetch(`${env("SUPABASE_URL")}/rest/v1/oauth_states`, {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({
      state_hash: await sha256(state),
      user_id: userId,
      platform,
      code_verifier: codeVerifier,
      return_url: returnUrl || null,
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    }),
  });
  await ensureOk(response, "Salvataggio stato OAuth");
}

async function consumeState(state: string, platform: Platform) {
  const hash = await sha256(state);
  const url = new URL(`${env("SUPABASE_URL")}/rest/v1/oauth_states`);
  url.searchParams.set(
    "select",
    "user_id,platform,code_verifier,return_url,expires_at",
  );
  url.searchParams.set("state_hash", `eq.${hash}`);
  url.searchParams.set("platform", `eq.${platform}`);
  const response = await fetch(url, { headers: adminHeaders() });
  await ensureOk(response, "Verifica stato OAuth");
  const rows = await response.json();
  const row = rows[0];
  if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
    throw new Error("Sessione OAuth scaduta o non valida");
  }
  const deleteUrl = new URL(`${env("SUPABASE_URL")}/rest/v1/oauth_states`);
  deleteUrl.searchParams.set("state_hash", `eq.${hash}`);
  await fetch(deleteUrl, { method: "DELETE", headers: adminHeaders() });
  return row as {
    user_id: string;
    code_verifier: string | null;
    return_url: string | null;
  };
}

async function authorizationUrl(
  request: Request,
  platform: Platform,
  userId: string,
  returnUrl: string,
): Promise<string> {
  const state = randomValue();
  let codeVerifier: string | null = null;
  let url: URL;

  if (platform === "youtube") {
    codeVerifier = randomValue(48);
    const challenge = await sha256(codeVerifier);
    url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: env("YOUTUBE_CLIENT_ID"),
      redirect_uri: callbackUrl(request, platform),
      response_type: "code",
      scope:
        "openid profile https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
  } else if (platform === "instagram") {
    url = new URL("https://www.instagram.com/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: env("INSTAGRAM_CLIENT_ID"),
      redirect_uri: callbackUrl(request, platform),
      response_type: "code",
      scope: "instagram_business_basic,instagram_business_content_publish",
      state,
    }).toString();
  } else {
    url = new URL("https://www.tiktok.com/v2/auth/authorize/");
    url.search = new URLSearchParams({
      client_key: env("TIKTOK_CLIENT_KEY"),
      redirect_uri: callbackUrl(request, platform),
      response_type: "code",
      scope: "user.info.basic,video.publish",
      state,
    }).toString();
  }

  await saveState(state, userId, platform, codeVerifier, returnUrl);
  return url.toString();
}

async function exchangeGoogle(
  request: Request,
  code: string,
  verifier: string | null,
) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env("YOUTUBE_CLIENT_ID"),
      client_secret: env("YOUTUBE_CLIENT_SECRET"),
      redirect_uri: callbackUrl(request, "youtube"),
      grant_type: "authorization_code",
      code,
      ...(verifier ? { code_verifier: verifier } : {}),
    }),
  });
  await ensureOk(response, "Google OAuth");
  const tokens = await response.json();
  const profileResponse = await fetch(
    "https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true",
    { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  );
  await ensureOk(profileResponse, "YouTube: lettura canale");
  const channel = (await profileResponse.json()).items?.[0];
  if (!channel) throw new Error("Questo account non possiede un canale YouTube");
  return {
    tokenPayload: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
    },
    externalUserId: channel.id,
    accountName: channel.snippet?.title ?? "Canale YouTube",
    scopes: String(tokens.scope ?? "").split(/\s+/).filter(Boolean),
    expiresAt: new Date(Date.now() + Number(tokens.expires_in ?? 3600) * 1000),
  };
}

async function exchangeInstagram(request: Request, code: string) {
  const response = await fetch("https://api.instagram.com/oauth/access_token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: env("INSTAGRAM_CLIENT_ID"),
      client_secret: env("INSTAGRAM_CLIENT_SECRET"),
      grant_type: "authorization_code",
      redirect_uri: callbackUrl(request, "instagram"),
      code,
    }),
  });
  await ensureOk(response, "Instagram OAuth");
  const short = await response.json();
  const longUrl = new URL("https://graph.instagram.com/access_token");
  longUrl.search = new URLSearchParams({
    grant_type: "ig_exchange_token",
    client_secret: env("INSTAGRAM_CLIENT_SECRET"),
    access_token: short.access_token,
  }).toString();
  const longResponse = await fetch(longUrl);
  await ensureOk(longResponse, "Instagram: token a lunga durata");
  const tokens = await longResponse.json();
  const profileUrl = new URL(
    `https://graph.instagram.com/${env("META_GRAPH_API_VERSION")}/me`,
  );
  profileUrl.search = new URLSearchParams({
    fields: "user_id,username",
    access_token: tokens.access_token,
  }).toString();
  const profileResponse = await fetch(profileUrl);
  await ensureOk(profileResponse, "Instagram: lettura profilo");
  const profile = await profileResponse.json();
  return {
    tokenPayload: { accessToken: tokens.access_token },
    externalUserId: String(profile.user_id ?? profile.id ?? short.user_id),
    accountName: profile.username ? `@${profile.username}` : "Instagram",
    scopes: ["instagram_business_basic", "instagram_business_content_publish"],
    expiresAt: new Date(
      Date.now() + Number(tokens.expires_in ?? 5_184_000) * 1000,
    ),
  };
}

async function exchangeTikTok(
  request: Request,
  code: string,
  verifier: string | null,
) {
  const response = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_key: env("TIKTOK_CLIENT_KEY"),
      client_secret: env("TIKTOK_CLIENT_SECRET"),
      redirect_uri: callbackUrl(request, "tiktok"),
      grant_type: "authorization_code",
      code,
      ...(verifier ? { code_verifier: verifier } : {}),
    }),
  });
  await ensureOk(response, "TikTok OAuth");
  const tokens = await response.json();
  const profileResponse = await fetch(
    "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url",
    { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  );
  await ensureOk(profileResponse, "TikTok: lettura profilo");
  const profile = (await profileResponse.json()).data?.user ?? {};
  return {
    tokenPayload: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
    },
    externalUserId: profile.open_id ?? tokens.open_id,
    accountName: profile.display_name ?? "TikTok",
    scopes: String(tokens.scope ?? "").split(",").filter(Boolean),
    expiresAt: new Date(Date.now() + Number(tokens.expires_in ?? 86400) * 1000),
  };
}

async function saveConnection(
  userId: string,
  platform: Platform,
  connection: {
    tokenPayload: TokenPayload;
    externalUserId: string;
    accountName: string;
    scopes: string[];
    expiresAt: Date;
  },
) {
  const response = await fetch(
    `${env("SUPABASE_URL")}/rest/v1/social_connections?on_conflict=user_id,platform`,
    {
      method: "POST",
      headers: adminHeaders("resolution=merge-duplicates"),
      body: JSON.stringify({
        user_id: userId,
        platform,
        external_user_id: connection.externalUserId,
        account_name: connection.accountName,
        token_payload: await encrypt(connection.tokenPayload),
        scopes: connection.scopes,
        expires_at: connection.expiresAt.toISOString(),
      }),
    },
  );
  await ensureOk(response, "Salvataggio connessione");
}

function callbackPage(
  ok: boolean,
  platform: Platform,
  message: string,
  returnUrl?: string | null,
) {
  const target = returnUrl
    ? `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}oauth=${ok ? "connected" : "error"}&platform=${platform}`
    : "";
  const escapedMessage = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const escapedTarget = target.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  const scriptTarget = JSON.stringify(target).replaceAll("<", "\\u003c");
  return new Response(
    `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VideoSync OAuth</title><style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#080b14;color:#f7f8fc;font:16px system-ui}main{width:min(520px,calc(100% - 40px));padding:32px;border:1px solid #283044;border-radius:20px;background:#101521;text-align:center}h1{color:${ok ? "#82e7c4" : "#ff8f9f"}}p{color:#aab1c0;line-height:1.6}a{display:inline-block;margin-top:12px;padding:12px 18px;border-radius:10px;background:#82e7c4;color:#07110e;text-decoration:none;font-weight:700}</style></head><body><main><h1>${ok ? "Account collegato" : "Collegamento non riuscito"}</h1><p>${escapedMessage}</p>${target ? `<a href="${escapedTarget}">Torna a VideoSync</a><script>setTimeout(()=>location.href=${scriptTarget},900)</script>` : "<p>Puoi chiudere questa finestra e tornare a VideoSync.</p>"}</main></body></html>`,
    { status: ok ? 200 : 400, headers: HTML_HEADERS },
  );
}

async function handleCallback(request: Request, platform: Platform) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  let returnUrl: string | null = null;
  try {
    if (!state) throw new Error("Parametro state mancante");
    const stored = await consumeState(state, platform);
    returnUrl = stored.return_url;
    const providerError = url.searchParams.get("error_description") ??
      url.searchParams.get("error");
    if (providerError) throw new Error(providerError);
    const code = url.searchParams.get("code");
    if (!code) throw new Error("Authorization code mancante");
    const connection = platform === "youtube"
      ? await exchangeGoogle(request, code, stored.code_verifier)
      : platform === "instagram"
      ? await exchangeInstagram(request, code)
      : await exchangeTikTok(request, code, stored.code_verifier);
    await saveConnection(stored.user_id, platform, connection);
    return callbackPage(true, platform, `${connection.accountName} è ora collegato.`, returnUrl);
  } catch (error) {
    return callbackPage(
      false,
      platform,
      error instanceof Error ? error.message : "Errore OAuth sconosciuto",
      returnUrl,
    );
  }
}

async function listConnections(userId: string) {
  const url = new URL(`${env("SUPABASE_URL")}/rest/v1/social_connections`);
  url.searchParams.set(
    "select",
    "platform,external_user_id,account_name,scopes,expires_at,updated_at",
  );
  url.searchParams.set("user_id", `eq.${userId}`);
  const response = await fetch(url, { headers: adminHeaders() });
  await ensureOk(response, "Lettura connessioni");
  return response.json();
}

async function disconnect(userId: string, platform: Platform) {
  const url = new URL(`${env("SUPABASE_URL")}/rest/v1/social_connections`);
  url.searchParams.set("user_id", `eq.${userId}`);
  url.searchParams.set("platform", `eq.${platform}`);
  const response = await fetch(url, {
    method: "DELETE",
    headers: adminHeaders(),
  });
  await ensureOk(response, "Disconnessione account");
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  const match = new URL(request.url).pathname.match(
    /\/social-oauth\/(youtube|instagram|tiktok)\/callback$/,
  );
  if (request.method === "GET" && match) {
    return handleCallback(request, match[1] as Platform);
  }
  if (request.method !== "POST") {
    return json({ error: "Metodo non consentito" }, 405);
  }

  try {
    const userId = await authenticatedUserId(request);
    const body = await request.json();
    const action = String(body?.action ?? "status");
    if (action === "status") {
      return json({ connections: await listConnections(userId) });
    }
    const platform = body?.platform as Platform;
    if (!PLATFORMS.has(platform)) throw new Error("Piattaforma non valida");
    if (action === "disconnect") {
      await disconnect(userId, platform);
      return json({ ok: true });
    }
    if (action === "connect") {
      const returnUrl = safeReturnUrl(body?.returnUrl);
      return json({
        url: await authorizationUrl(
          request,
          platform,
          userId,
          returnUrl,
        ),
      });
    }
    throw new Error("Azione non valida");
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : "Richiesta non valida" },
      400,
    );
  }
});
