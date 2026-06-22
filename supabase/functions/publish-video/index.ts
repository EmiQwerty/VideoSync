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

function env(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Variabile d'ambiente mancante: ${name}`);
  return value;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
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

async function youtubeAccessToken(): Promise<string> {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env("YOUTUBE_CLIENT_ID"),
      client_secret: env("YOUTUBE_CLIENT_SECRET"),
      refresh_token: env("YOUTUBE_REFRESH_TOKEN"),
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

  return accessToken;
}

function youtubeTitle(caption: string): string {
  const firstLine = caption.split(/\r?\n/, 1)[0].trim() || "Nuovo video";
  const clean = firstLine.replace(/#shorts/gi, "").trim();
  return `${clean.slice(0, 92).trim()} #Shorts`;
}

async function publishYouTube(
  videoUrl: string,
  caption: string,
): Promise<PublishResult> {
  const accessToken = await youtubeAccessToken();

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

function metaUrl(path: string): string {
  return `https://graph.facebook.com/${env("META_GRAPH_API_VERSION")}/${path}`;
}

async function waitInstagramContainer(id: string, token: string) {
  const attempts = Number(Deno.env.get("INSTAGRAM_STATUS_ATTEMPTS") ?? 30);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const url = new URL(metaUrl(id));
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
): Promise<PublishResult> {
  const token = env("INSTAGRAM_ACCESS_TOKEN");
  const userId = env("INSTAGRAM_IG_USER_ID");
  const create = await fetch(metaUrl(`${userId}/media`), {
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
  const publish = await fetch(metaUrl(`${userId}/media_publish`), {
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
): Promise<PublishResult> {
  const response = await fetch(
    "https://open.tiktokapis.com/v2/post/publish/video/init/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env("TIKTOK_ACCESS_TOKEN")}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({
        post_info: {
          title: caption,
          privacy_level: Deno.env.get("TIKTOK_PRIVACY_LEVEL") ?? "SELF_ONLY",
          disable_duet: true,
          disable_comment: false,
          disable_stitch: true,
        },
        source_info: { source: "PULL_FROM_URL", video_url: videoUrl },
      }),
    },
  );
  await ensureOk(response, "TikTok: pubblicazione");
  const id = (await response.json())?.data?.publish_id;
  if (!id) throw new Error("TikTok: publish_id mancante");
  return { platform: "tiktok", ok: true, id, status: "processing" };
}

function publishPlatform(
  platform: Platform,
  videoUrl: string,
  caption: string,
): Promise<PublishResult> {
  if (platform === "youtube") return publishYouTube(videoUrl, caption);
  if (platform === "instagram") return publishInstagram(videoUrl, caption);
  return publishTikTok(videoUrl, caption);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Metodo non consentito" }, 405);

  let payload: PublishRequest;
  try {
    payload = await parsePayload(req);
    const userId = await authenticatedUserId(req);
    await verifyJobOwner(payload.jobId, userId);
    await updateJob(payload.jobId, "processing");
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Richiesta non valida" }, 400);
  }

  const results: PublishResult[] = [];
  for (const platform of payload.platforms) {
    let result: PublishResult;
    try {
      result = await publishPlatform(platform, payload.videoUrl, payload.caption);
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
