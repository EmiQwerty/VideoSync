# VideoSync

Client React responsive per pubblicare video su YouTube Shorts, Instagram Reels
e TikTok. Ogni utente collega i propri account con OAuth; i token vengono
cifrati dalla Edge Function e non sono mai accessibili al frontend.

## 1. Prerequisiti

- Node.js LTS
- Supabase CLI
- Rust stable e Xcode Command Line Tools per Tauri desktop
- Android Studio, JDK 17, Android SDK/NDK per l'APK

## 2. Configurazione frontend

```bash
npm install
cp .env.example .env
npm run icons
```

Compilare `.env`:

```dotenv
VITE_SUPABASE_URL=https://PROJECT_REF.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

La publishable key è pubblica per definizione. Non inserire mai service-role key
o token social nel frontend.

## 3. Supabase

Nel pannello Supabase abilitare:

`Authentication > Providers > Anonymous Sign-Ins`

Poi collegare il progetto e applicare database, bucket e policy:

```bash
supabase login
supabase link --project-ref PROJECT_REF
supabase db push
```

Generare una chiave AES da 32 byte:

```bash
openssl rand -base64 32
```

Configurare i secret dell'app OAuth. Client ID e client secret identificano
VideoSync; i token degli utenti non vanno inseriti nei secret:

```bash
supabase secrets set \
  SOCIAL_TOKEN_ENCRYPTION_KEY="BASE64_GENERATO_SOPRA" \
  YOUTUBE_CLIENT_ID="..." \
  YOUTUBE_CLIENT_SECRET="..." \
  INSTAGRAM_CLIENT_ID="..." \
  INSTAGRAM_CLIENT_SECRET="..." \
  META_GRAPH_API_VERSION="vXX.X" \
  TIKTOK_CLIENT_KEY="..." \
  TIKTOK_CLIENT_SECRET="..." \
  TIKTOK_PRIVACY_LEVEL="SELF_ONLY"
```

La stessa `SOCIAL_TOKEN_ENCRYPTION_KEY` deve restare configurata finché esistono
connessioni salvate. Cambiarla rende illeggibili i token già cifrati e richiede
di ricollegare gli account. Impostare `META_GRAPH_API_VERSION` alla versione
Graph attiva per l'app Meta.

Distribuire le funzioni:

```bash
supabase functions deploy publish-video
supabase functions deploy social-oauth --no-verify-jwt
```

## 4. Avvio web

```bash
npm run dev
```

## 5. App desktop

Installare Rust:

```bash
curl --proto '=https' --tlsv1.2 https://sh.rustup.rs -sSf | sh
```

Sviluppo:

```bash
npm run desktop:dev
```

Build macOS sulla macchina Mac:

```bash
npm run desktop:build
```

Per ottenere `.exe`/`.msi`, compilare su Windows oppure avviare manualmente il
workflow GitHub Actions `Build Windows installer`. Configurare nel repository i
secret `VITE_SUPABASE_URL` e `VITE_SUPABASE_PUBLISHABLE_KEY`.

## 6. APK Android

Installare Android Studio e da SDK Manager aggiungere Platform, Platform Tools,
Build Tools, Command-line Tools e NDK. Su macOS:

```bash
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export NDK_HOME="$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort | tail -1)"
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
npm run android:init
npm run android:build
```

L'APK viene generato dentro `src-tauri/gen/android/app/build/outputs/apk/`.
Per Google Play usare un Android App Bundle firmato:

```bash
npx tauri android build --aab
```

## Note operative

- Il bucket `videos` è pubblico perché le API social devono scaricare il video.
- Il client usa upload TUS resumable in chunk da 6 MB.
- La Edge Function ha un limite predefinito di 100 MB per il download YouTube,
  modificabile con il secret `MAX_VIDEO_BYTES`.
- TikTok richiede che il dominio o il prefisso URL usato con `PULL_FROM_URL`
  sia verificato nell'app TikTok. In questo progetto il prefisso da verificare e'
  `https://PROJECT_REF.supabase.co/storage/v1/object/public/videos/`.
- TikTok non revisionato puo' pubblicare solo con privacy privata. Per questo il
  default e' `TIKTOK_PRIVACY_LEVEL=SELF_ONLY`.
- L'identità Supabase anonima rende le connessioni persistenti sulla singola
  installazione/browser. Per sincronizzarle tra dispositivi, sostituire in
  seguito l'accesso anonimo con un normale account VideoSync.

## 7. Configurare le app OAuth

Registrare esattamente queste redirect URI nei pannelli dei provider:

```text
https://PROJECT_REF.functions.supabase.co/social-oauth/youtube/callback
https://PROJECT_REF.functions.supabase.co/social-oauth/instagram/callback
https://PROJECT_REF.functions.supabase.co/social-oauth/tiktok/callback
```

### YouTube

1. Abilitare YouTube Data API v3 nel progetto Google Cloud.
2. Creare un client OAuth di tipo Web application.
3. Configurare la prima redirect URI dell'elenco.
4. Aggiungere gli scope `youtube.upload` e `youtube.readonly` alla consent
   screen. Un'app pubblica può richiedere la verifica Google.

### Instagram

1. Creare un'app Meta con Instagram API e Instagram Login.
2. Configurare la seconda redirect URI.
3. Richiedere `instagram_business_basic` e
   `instagram_business_content_publish`.
4. L'account collegato deve essere un account Instagram professionale
   supportato dall'API.

### TikTok

1. Abilitare Login Kit e Content Posting API.
2. Configurare la terza redirect URI.
3. Richiedere `user.info.basic` e `video.publish`.
4. Verificare ownership del prefisso:
   `https://PROJECT_REF.supabase.co/storage/v1/object/public/videos/`
5. L'accesso Direct Post può richiedere revisione; senza audit TikTok può
   limitare la privacy a `SELF_ONLY`.

Dopo la configurazione, gli utenti collegano o scollegano i canali direttamente
dal pannello **Canali collegati** di VideoSync.
