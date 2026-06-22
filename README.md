# VideoSync

Client React responsive per pubblicare video su YouTube Shorts, Instagram Reels
e TikTok. Il frontend usa Supabase Auth, Database e Storage; le credenziali
social restano esclusivamente nella Edge Function.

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

Configurare i secret della Edge Function:

```bash
supabase secrets set \
  YOUTUBE_CLIENT_ID="..." \
  YOUTUBE_CLIENT_SECRET="..." \
  YOUTUBE_REFRESH_TOKEN="..." \
  INSTAGRAM_ACCESS_TOKEN="..." \
  INSTAGRAM_IG_USER_ID="..." \
  META_GRAPH_API_VERSION="vXX.X" \
  TIKTOK_ACCESS_TOKEN="..."
```

`META_GRAPH_API_VERSION` va impostata alla versione Graph attiva per l'app Meta.

Distribuire la funzione:

```bash
supabase functions deploy publish-video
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
- TikTok richiede che il dominio Supabase del video sia verificato nell'app
  TikTok.
- Per produzione sostituire l'accesso anonimo con login e gestione OAuth per
  account social multipli.
