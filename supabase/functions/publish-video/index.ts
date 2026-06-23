type Platform = "youtube" | "instagram" | "tiktok";

interface PublishRequest {
  jobId: string;
  videoUrl: string;
  caption: string;
  platforms: Platform[];
}

interface PublishResult {
  platform: Platform;
  ok: boolean;
  id?: string;
  url?: string;
  status?: string;
  error?: string;
}

interface SocialConnection {
  userId: string;
  platform: Platform;
  externalUserId: string | null;
  tokenPayload: {
    accessToken?: string;
    refreshToken?: string;
  };
  expiresAt: string | null;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const JSON_HEADERS = {
  ...CORS_HEADERS,
  "Content-Type": "application/json; charset=utf-8",
};
const PLATFORMS = new Set<Platform>(["youtube", "instagram", "tiktok"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function env(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Variabile d'ambiente mancante: ${name}`);
  return value;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function fromBase64url(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function encryptionKey(): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(env("SOCIAL_TOKEN_ENCRYPTION_KEY")), (c) =>
    c.charCodeAt(0)
  );
  if (raw.byteLength !== 32) {
    throw new Error("SOCIAL_TOKEN_ENCRYPTION_KEY deve contenere 32 byte in base64");
  }
  return crypto.subtle.importKey(
    "raw",
    raw,
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

async function decryptTokenPayload(value: string): Promise<SocialConnection["tokenPayload"]> {
  const payload = JSON.parse(value);
  if (payload?.v !== 1 || !payload.iv || !payload.data) {
    throw new Error("Formato credenziali social non valido");
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64url(payload.iv) },
    await encryptionKey(),
    fromBase64url(payload.data),
  );
  return JSON.parse(decoder.decode(plaintext));
}

async function encryptTokenPayload(
  payload: SocialConnection["tokenPayload"],
): Promise<string> {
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

async function apiError(response: Response): Promise<string> {
  const text = await response.text();
  const authentication = response.headers.get("www-authenticate");
  let message: string;
  try {
    const data = JSON.parse(text);
    message = data?.error?.message ?? data?.error_description ?? data?.message ??
      text;
  } catch {
    message = text || `${response.status} ${response.statusText}`;
  }

  return authentication
    ? `${message} [WWW-Authenticate: ${authentication}]`
    : message;
}

async function ensureOk(response: Response, service: string): Promise<Response> {
  if (!response.ok) throw new Error(`${service}: ${await apiError(response)}`);
  return response;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function parsePayload(req: Request): Promise<PublishRequest> {
  if (!req.headers.get("content-type")?.includes("application/json")) {
    throw new Error("Content-Type deve essere application/json");
  }

  const body = await req.json();
  const jobId = body?.jobId;
  const videoUrl = body?.videoUrl;
  const caption = body?.caption;
  const rawPlatforms = body?.platforms;

  if (
    typeof jobId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(jobId)
  ) throw new Error("jobId non valido");
  if (typeof videoUrl !== "string") throw new Error("videoUrl è obbligatorio");
  if (typeof caption !== "string" || caption.length > 2200) {
    throw new Error("caption non valida");
  }
  if (!Array.isArray(rawPlatforms) || rawPlatforms.length === 0) {
    throw new Error("Seleziona almeno una piattaforma");
  }

  const platforms = [...new Set(rawPlatforms)] as Platform[];
  if (platforms.some((platform) => !PLATFORMS.has(platform))) {
    throw new Error("Una o più piattaforme non sono supportate");
  }

  const url = new URL(videoUrl);
  const projectUrl = new URL(env("SUPABASE_URL"));
  if (
    url.protocol !== "https:" ||
    url.host !== projectUrl.host ||
    !url.pathname.includes("/storage/v1/object/public/videos/")
  ) {
    throw new Error("videoUrl deve appartenere al bucket pubblico videos");
  }

  return { jobId, videoUrl: url.toString(), caption: caption.trim(), platforms };
}

async function authenticatedUserId(req: Request): Promise<string> {
  const authorization = req.headers.get("authorization");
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

function adminHeaders(prefer?: string): HeadersInit {
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
  return {
    Authorization: `Bearer ${serviceKey}`,
    apikey: serviceKey,
    "Content-Type": "application/json",
    ...(prefer ? { Prefer: prefer } : {}),
  };
}

async function verifyJobOwner(jobId: string, userId: string): Promise<void> {
  const url = new URL(`${env("SUPABASE_URL")}/rest/v1/publish_jobs`);
  url.searchParams.set("select", "id");
  url.searchParams.set("id", `eq.${jobId}`);
  url.searchParams.set("user_id", `eq.${userId}`);

  const response = await fetch(url, { headers: adminHeaders() });
  await ensureOk(response, "Verifica job");
  if ((await response.json()).length !== 1) {
    throw new Error("Job inesistente o non autorizzato");
  }
}

async function socialConnection(
  userId: string,
  platform: Platform,
): Promise<SocialConnection> {
  const url = new URL(`${env("SUPABASE_URL")}/rest/v1/social_connections`);
  url.searchParams.set(
    "select",
    "external_user_id,token_payload,expires_at",
  );
  url.searchParams.set("user_id", `eq.${userId}`);
  url.searchParams.set("platform", `eq.${platform}`);
  const response = await fetch(url, { headers: adminHeaders() });
  await ensureOk(response, `Connessione ${platform}`);
  const row = (await response.json())[0];
  if (!row) {
    throw new Error(
      `${platform}: account non collegato. Collegalo da VideoSync prima di pubblicare`,
    );
  }
  return {
    userId,
    platform,
    externalUserId: row.external_user_id,
    tokenPayload: await decryptTokenPayload(row.token_payload),
    expiresAt: row.expires_at,
  };
}

async function updateConnectionTokens(
  connection: SocialConnection,
  tokenPayload: SocialConnection["tokenPayload"],
  expiresIn: number,
): Promise<void> {
  const url = new URL(`${env("SUPABASE_URL")}/rest/v1/social_connections`);
  url.searchParams.set("user_id", `eq.${connection.userId}`);
  url.searchParams.set("platform", `eq.${connection.platform}`);
  const response = await fetch(url, {
    method: "PATCH",
    headers: adminHeaders(),
    body: JSON.stringify({
      token_payload: await encryptTokenPayload(tokenPayload),
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
    }),
  });
  await ensureOk(response, `Aggiornamento token ${connection.platform}`);
  connection.tokenPayload = tokenPayload;
}

async function saveResult(jobId: string, result: PublishResult): Promise<void> {
  const response = await fetch(
    `${env("SUPABASE_URL")}/rest/v1/publish_results?on_conflict=job_id,platform`,
    {
      method: "POST",
      headers: adminHeaders("resolution=merge-duplicates"),
      body: JSON.stringify({
        job_id: jobId,
        platform: result.platform,
        success: result.ok,
        external_id: result.id ?? null,
        external_url: result.url ?? null,
        status: result.status ?? null,
        error_message: result.error ?? null,
      }),
    },
  );
  await ensureOk(response, "Salvataggio risultato");
}

async function updateJob(
  jobId: string,
  status: "processing" | "completed" | "partial" | "failed",
  errorMessage?: string,
): Promise<void> {
  const url = new URL(`${env("SUPABASE_URL")}/rest/v1/publish_jobs`);
  url.searchParams.set("id", `eq.${jobId}`);
  const done = status === "completed" || status === "partial" ||
    status === "failed";
  const response = await fetch(url, {
    method: "PATCH",
    headers: adminHeaders(),
    body: JSON.stringify({
      status,
      error_message: errorMessage ?? null,
      completed_at: done ? new Date().toISOString() : null,
    }),
  });
  await ensureOk(response, "Aggiornamento job");
}

async function downloadVideo(videoUrl: string) {
  const response = await fetch(videoUrl);
  await ensureOk(response, "Download video");
  const contentType = response.headers.get("content-type")?.split(";")[0] ??
    "video/mp4";
  if (!contentType.startsWith("video/")) {
    throw new Error(`Il file remoto non è un video (${contentType})`);
  }

  const maxBytes = Number(Deno.env.get("MAX_VIDEO_BYTES") ?? 100 * 1024 * 1024);
  const declaredSize = Number(response.headers.get("content-length") ?? 0);
  if (declaredSize > maxBytes) throw new Error("Video troppo grande");

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new Error("Video troppo grande");
  return { bytes, contentType };
}

async function youtubeAccessToken(
  connection: SocialConnection,
): Promise<string> {
  const refreshToken = connection.tokenPayload.refreshToken;
  if (!refreshToken) {
    throw new Error("YouTube: refresh token mancante; ricollega l'account");
  }
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env("YOUTUBE_CLIENT_ID"),
      client_secret: env("YOUTUBE_CLIENT_SECRET"),
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  await ensureOk(response, "YouTube OAuth");
  const data = await response.json();
  const accessToken = data?.access_token;

  if (typeof accessToken !== "string" || accessToken.length < 20) {
    throw new Error("YouTube OAuth: access_token mancante nella risposta Google");
  }

  // Verifica senza registrare né restituire il token. Questo produce messaggi
  // utili quando refresh token, Client ID e scope non appartengono allo stesso
  // consenso OAuth.
  const tokenInfoUrl = new URL("https://oauth2.googleapis.com/tokeninfo");
  tokenInfoUrl.searchParams.set("access_token", accessToken);
  const tokenInfoResponse = await fetch(tokenInfoUrl);
  await ensureOk(tokenInfoResponse, "YouTube OAuth: token non valido");
  const tokenInfo = await tokenInfoResponse.json();

  if (
    tokenInfo.aud &&
    tokenInfo.aud !== env("YOUTUBE_CLIENT_ID")
  ) {
    throw new Error(
      "YouTube OAuth: il refresh token appartiene a un Client ID diverso",
    );
  }

  const scopes = String(tokenInfo.scope ?? "").split(/\s+/);
  if (!scopes.includes("https://www.googleapis.com/auth/youtube.upload")) {
    throw new Error(
      "YouTube OAuth: manca lo scope youtube.upload; genera un nuovo refresh token",
    );
  }

  if (Number(tokenInfo.expires_in ?? 0) <= 0) {
    throw new Error("YouTube OAuth: access token già scaduto");
  }

  await updateConnectionTokens(
    connection,
    { ...connection.tokenPayload, accessToken },
    Number(data.expires_in ?? 3600),
  );
  return accessToken;
}

function youtubeTitle(caption: string): string {
  const firstLine = caption.split(/\r?\n/, 1)[0].trim() || "Nuovo video";
  const clean = firstLine.replace(/#shorts/gi, "").trim();
  return `${clean.slice(0, 92).trim()} #Shorts`;
}

function youtubeTags(caption: string): string[] {
  const tags = new Set<string>(["Shorts"]);
  for (const match of caption.matchAll(/#([\p{L}\p{N}_-]+)/gu)) {
    const tag = match[1]?.trim();
    if (tag) tags.add(tag.slice(0, 30));
    if (tags.size >= 15) break;
  }
  return [...tags];
}

async function publishYouTube(
  videoUrl: string,
  caption: string,
  connection: SocialConnection,
): Promise<PublishResult> {
  const accessToken = await youtubeAccessToken(connection);

  // Verifica che il token sia effettivamente accettato dalla YouTube Data API
  // e associato a un canale, prima di scaricare e caricare il video.
  const channelResponse = await fetch(
    "https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true",
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
  );
  await ensureOk(channelResponse, "YouTube: verifica canale");
  const channelData = await channelResponse.json();
  if (!Array.isArray(channelData.items) || channelData.items.length === 0) {
    throw new Error(
      "YouTube: l'account OAuth non ha un canale YouTube selezionato o attivo",
    );
  }

  const { bytes, contentType } = await downloadVideo(videoUrl);
  const description = /#shorts/i.test(caption)
    ? caption
    : `${caption}${caption ? "\n\n" : ""}#Shorts`;

  const session = await fetch(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(bytes.byteLength),
        "X-Upload-Content-Type": contentType,
      },
      body: JSON.stringify({
        snippet: {
          title: youtubeTitle(caption),
          description,
          tags: youtubeTags(caption),
          categoryId: Deno.env.get("YOUTUBE_CATEGORY_ID") ?? "22",
        },
        status: {
          privacyStatus: Deno.env.get("YOUTUBE_PRIVACY_STATUS") ?? "private",
          selfDeclaredMadeForKids: false,
        },
      }),
    },
  );
  await ensureOk(session, "YouTube: creazione upload");
  const uploadUrl = session.headers.get("location");
  if (!uploadUrl) throw new Error("YouTube non ha restituito la sessione");

  const upload = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes.byteLength),
    },
    body: bytes,
  });
  await ensureOk(upload, "YouTube: upload");
  const data = await upload.json();
  return {
    platform: "youtube",
    ok: true,
    id: data.id,
    url: `https://www.youtube.com/shorts/${data.id}`,
    status: data.status?.uploadStatus ?? "uploaded",
  };
}

function instagramUrl(path: string): string {
  return `https://graph.instagram.com/${env("META_GRAPH_API_VERSION")}/${path}`;
}

async function waitInstagramContainer(id: string, token: string) {
  const attempts = Number(Deno.env.get("INSTAGRAM_STATUS_ATTEMPTS") ?? 30);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const url = new URL(instagramUrl(id));
    url.searchParams.set("fields", "status_code,status");
    url.searchParams.set("access_token", token);
    const response = await fetch(url);
    await ensureOk(response, "Instagram: verifica container");
    const data = await response.json();
    if (data.status_code === "FINISHED") return;
    if (["ERROR", "EXPIRED"].includes(data.status_code)) {
      throw new Error(`Instagram: ${data.status ?? data.status_code}`);
    }
    await sleep(2000);
  }
  throw new Error("Instagram: timeout elaborazione Reel");
}

async function publishInstagram(
  videoUrl: string,
  caption: string,
  connection: SocialConnection,
): Promise<PublishResult> {
  let token = connection.tokenPayload.accessToken;
  const userId = connection.externalUserId;
  if (!token || !userId) {
    throw new Error("Instagram: connessione incompleta; ricollega l'account");
  }

  if (
    connection.expiresAt &&
    new Date(connection.expiresAt).getTime() < Date.now() + 7 * 24 * 60 * 60_000
  ) {
    const refreshUrl = new URL("https://graph.instagram.com/refresh_access_token");
    refreshUrl.search = new URLSearchParams({
      grant_type: "ig_refresh_token",
      access_token: token,
    }).toString();
    const refreshResponse = await fetch(refreshUrl);
    await ensureOk(refreshResponse, "Instagram: rinnovo token");
    const refreshed = await refreshResponse.json();
    token = refreshed.access_token;
    await updateConnectionTokens(
      connection,
      { accessToken: token },
      Number(refreshed.expires_in ?? 5_184_000),
    );
  }

  const create = await fetch(instagramUrl(`${userId}/media`), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      media_type: "REELS",
      video_url: videoUrl,
      caption,
      share_to_feed: Deno.env.get("INSTAGRAM_SHARE_TO_FEED") ?? "true",
      access_token: token,
    }),
  });
  await ensureOk(create, "Instagram: creazione container");
  const containerId = (await create.json()).id;
  if (!containerId) throw new Error("Instagram: container ID mancante");

  await waitInstagramContainer(containerId, token);
  const publish = await fetch(instagramUrl(`${userId}/media_publish`), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      creation_id: containerId,
      access_token: token,
    }),
  });
  await ensureOk(publish, "Instagram: pubblicazione");
  const data = await publish.json();
  return {
    platform: "instagram",
    ok: true,
    id: data.id,
    status: "published",
  };
}

async function publishTikTok(
  videoUrl: string,
  caption: string,
  connection: SocialConnection,
): Promise<PublishResult> {
  const accessToken = await tiktokAccessToken(connection);
  const creatorResponse = await fetch(
    "https://open.tiktokapis.com/v2/post/publish/creator_info/query/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: "{}",
    },
  );
  const creator = await tiktokJson(
    creatorResponse,
    "TikTok: verifica creator",
  );
  const privacyOptions = creator?.data?.privacy_level_options;
  if (!Array.isArray(privacyOptions) || privacyOptions.length === 0) {
    throw new Error("TikTok: nessuna opzione privacy disponibile");
  }

  const requestedPrivacy = Deno.env.get("TIKTOK_PRIVACY_LEVEL") ?? "SELF_ONLY";
  if (!privacyOptions.includes(requestedPrivacy)) {
    throw new Error(
      `TikTok: privacy ${requestedPrivacy} non disponibile; opzioni: ${
        privacyOptions.join(", ")
      }`,
    );
  }

  const response = await fetch(
    "https://open.tiktokapis.com/v2/post/publish/video/init/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({
        post_info: {
          title: caption,
          privacy_level: requestedPrivacy,
          disable_duet: creator.data.duet_disabled === true,
          disable_comment: creator.data.comment_disabled === true,
          disable_stitch: creator.data.stitch_disabled === true,
        },
        source_info: { source: "PULL_FROM_URL", video_url: videoUrl },
      }),
    },
  );
  const data = await tiktokJson(response, "TikTok: pubblicazione");
  const id = data?.data?.publish_id;
  if (!id) throw new Error("TikTok: publish_id mancante");
  return { platform: "tiktok", ok: true, id, status: "processing" };
}

async function tiktokAccessToken(
  connection: SocialConnection,
): Promise<string> {
  const refreshToken = connection.tokenPayload.refreshToken;
  if (!refreshToken) {
    throw new Error("TikTok: refresh token mancante; ricollega l'account");
  }

  const response = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Cache-Control": "no-cache",
    },
    body: new URLSearchParams({
      client_key: env("TIKTOK_CLIENT_KEY"),
      client_secret: env("TIKTOK_CLIENT_SECRET"),
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  await ensureOk(response, "TikTok OAuth");
  const data = await response.json();
  if (data.error) {
    throw new Error(
      `TikTok OAuth: ${data.error_description ?? data.error}`,
    );
  }
  if (!String(data.scope ?? "").split(",").includes("video.publish")) {
    throw new Error("TikTok OAuth: manca lo scope video.publish");
  }
  if (!data.access_token) throw new Error("TikTok OAuth: access token mancante");

  await updateConnectionTokens(
    connection,
    {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || refreshToken,
    },
    Number(data.expires_in ?? 86400),
  );
  return data.access_token;
}

async function tiktokJson(
  response: Response,
  service: string,
): Promise<Record<string, any>> {
  await ensureOk(response, service);
  const data = await response.json();
  const error = data?.error;
  if (error?.code && error.code !== "ok") {
    throw new Error(
      `${service}: ${error.message || error.code} (${error.code})`,
    );
  }
  return data;
}

function publishPlatform(
  platform: Platform,
  videoUrl: string,
  caption: string,
  connection: SocialConnection,
): Promise<PublishResult> {
  if (platform === "youtube") {
    return publishYouTube(videoUrl, caption, connection);
  }
  if (platform === "instagram") {
    return publishInstagram(videoUrl, caption, connection);
  }
  return publishTikTok(videoUrl, caption, connection);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Metodo non consentito" }, 405);

  let payload: PublishRequest;
  let userId: string;
  try {
    payload = await parsePayload(req);
    userId = await authenticatedUserId(req);
    await verifyJobOwner(payload.jobId, userId);
    await updateJob(payload.jobId, "processing");
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Richiesta non valida" }, 400);
  }

  const results: PublishResult[] = [];
  for (const platform of payload.platforms) {
    let result: PublishResult;
    try {
      const connection = await socialConnection(userId, platform);
      result = await publishPlatform(
        platform,
        payload.videoUrl,
        payload.caption,
        connection,
      );
    } catch (error) {
      console.error(`[${platform}]`, error);
      result = {
        platform,
        ok: false,
        error: error instanceof Error ? error.message : "Errore sconosciuto",
      };
    }
    results.push(result);
    try {
      await saveResult(payload.jobId, result);
    } catch (error) {
      console.error("[database] Impossibile salvare il risultato", error);
    }
  }

  const successes = results.filter((result) => result.ok).length;
  const finalStatus = successes === results.length
    ? "completed"
    : successes > 0
    ? "partial"
    : "failed";
  const errors = results.filter((result) => result.error).map((result) =>
    `${result.platform}: ${result.error}`
  ).join(" | ");

  try {
    await updateJob(payload.jobId, finalStatus, errors || undefined);
  } catch (error) {
    console.error("[database] Impossibile finalizzare il job", error);
  }

  return json(
    { ok: successes === results.length, jobId: payload.jobId, results },
    successes === results.length ? 200 : successes > 0 ? 207 : 502,
  );
});
