import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock3,
  Film,
  History,
  Instagram,
  LoaderCircle,
  Music2,
  Play,
  RotateCw,
  Send,
  UploadCloud,
  X,
} from "lucide-react";
import { ChangeEvent, DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as tus from "tus-js-client";
import { supabase } from "./lib/supabase";
import type { Platform, PublishJob, PublishResult } from "./types";

const BUCKET = "videos";
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;

const platformInfo: Record<
  Platform,
  { label: string; shortLabel: string; icon: typeof Play; color: string }
> = {
  youtube: {
    label: "YouTube Shorts",
    shortLabel: "YouTube",
    icon: Play,
    color: "#ff4d5e",
  },
  instagram: {
    label: "Instagram Reels",
    shortLabel: "Instagram",
    icon: Instagram,
    color: "#d566ff",
  },
  tiktok: {
    label: "TikTok",
    shortLabel: "TikTok",
    icon: Music2,
    color: "#31d9d0",
  },
};

function App() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [caption, setCaption] = useState("");
  const [platforms, setPlatforms] = useState<Platform[]>([
    "youtube",
    "instagram",
    "tiktok",
  ]);
  const [isDragging, setIsDragging] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [phase, setPhase] = useState("");
  const [notice, setNotice] = useState<
    { kind: "success" | "error"; message: string } | undefined
  >();
  const [jobs, setJobs] = useState<PublishJob[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  const ensureSession = useCallback(async () => {
    const { data } = await supabase.auth.getSession();
    if (data.session) return data.session;

    const { data: signInData, error } = await supabase.auth.signInAnonymously();
    if (error || !signInData.session) {
      throw new Error(
        error?.message ??
          "Abilita Anonymous Sign-Ins nel pannello Authentication di Supabase.",
      );
    }
    return signInData.session;
  }, []);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const session = await ensureSession();
      const { data, error } = await supabase
        .from("publish_jobs")
        .select(
          "*, publish_results(id, platform, success, external_id, external_url, status, error_message)",
        )
        .eq("user_id", session.user.id)
        .order("created_at", { ascending: false })
        .limit(8);

      if (error) throw error;
      setJobs((data ?? []) as PublishJob[]);
    } catch (error) {
      setNotice({ kind: "error", message: await errorMessage(error) });
    } finally {
      setLoadingHistory(false);
    }
  }, [ensureSession]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const selectedLabels = useMemo(
    () => platforms.map((platform) => platformInfo[platform].shortLabel).join(", "),
    [platforms],
  );

  function chooseFile(nextFile?: File) {
    setNotice(undefined);
    if (!nextFile) return;
    if (nextFile.type !== "video/mp4" && !nextFile.name.toLowerCase().endsWith(".mp4")) {
      setNotice({ kind: "error", message: "Seleziona un video in formato MP4." });
      return;
    }
    if (nextFile.size > MAX_VIDEO_BYTES) {
      setNotice({
        kind: "error",
        message: `Il video supera il limite di ${formatBytes(MAX_VIDEO_BYTES)}.`,
      });
      return;
    }
    setFile(nextFile);
  }

  function onDrop(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    setIsDragging(false);
    chooseFile(event.dataTransfer.files[0]);
  }

  function togglePlatform(platform: Platform) {
    if (isPublishing) return;
    setPlatforms((current) =>
      current.includes(platform)
        ? current.filter((item) => item !== platform)
        : [...current, platform],
    );
  }

  async function createJob(userId: string) {
    const { data, error } = await supabase
      .from("publish_jobs")
      .insert({
        user_id: userId,
        caption: caption.trim(),
        platforms,
        status: "uploading",
      })
      .select("id")
      .single();
    if (error) throw error;
    return data.id as string;
  }

  async function uploadVideo(
    selectedFile: File,
    userId: string,
    accessToken: string,
    jobId: string,
  ) {
    const extension = selectedFile.name.split(".").pop()?.toLowerCase() || "mp4";
    const storagePath = `${userId}/${jobId}.${extension}`;
    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
    const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;

    await new Promise<void>((resolve, reject) => {
      const upload = new tus.Upload(selectedFile, {
        endpoint: `${supabaseUrl}/storage/v1/upload/resumable`,
        headers: {
          authorization: `Bearer ${accessToken}`,
          apikey: publishableKey,
        },
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        retryDelays: [0, 1000, 3000, 5000, 10000],
        chunkSize: 6 * 1024 * 1024,
        metadata: {
          bucketName: BUCKET,
          objectName: storagePath,
          contentType: "video/mp4",
          cacheControl: "3600",
        },
        onError: reject,
        onProgress: (uploaded, total) => {
          setUploadProgress(total > 0 ? Math.round((uploaded / total) * 100) : 0);
        },
        onSuccess: () => resolve(),
      });
      upload.start();
    });

    const { data } = supabase.storage.from(BUCKET).getPublicUrl(storagePath);
    return { storagePath, publicUrl: data.publicUrl };
  }

  async function publish() {
    if (!file) {
      setNotice({ kind: "error", message: "Seleziona prima un video MP4." });
      return;
    }
    if (platforms.length === 0) {
      setNotice({ kind: "error", message: "Seleziona almeno una piattaforma." });
      return;
    }

    setIsPublishing(true);
    setUploadProgress(0);
    setNotice(undefined);
    let jobId: string | undefined;
    let handedToFunction = false;

    try {
      setPhase("Preparazione della pubblicazione…");
      const session = await ensureSession();
      jobId = await createJob(session.user.id);

      setPhase("Caricamento sicuro del video…");
      const { storagePath, publicUrl } = await uploadVideo(
        file,
        session.user.id,
        session.access_token,
        jobId,
      );

      const { error: updateError } = await supabase
        .from("publish_jobs")
        .update({
          storage_path: storagePath,
          video_url: publicUrl,
          status: "processing",
        })
        .eq("id", jobId);
      if (updateError) throw updateError;

      setPhase(`Invio a ${selectedLabels}…`);
      handedToFunction = true;
      const { data, error } = await supabase.functions.invoke("publish-video", {
        body: {
          jobId,
          videoUrl: publicUrl,
          caption: caption.trim(),
          platforms,
        },
      });
      if (error) throw error;

      const results = (data?.results ?? []) as PublishResult[];
      const failures = results.filter((result) => !result.ok);
      if (failures.length > 0) {
        throw new Error(
          failures
            .map((result) => `${platformInfo[result.platform].shortLabel}: ${result.error}`)
            .join(" · "),
        );
      }

      setNotice({
        kind: "success",
        message: `Pubblicazione completata su ${selectedLabels}.`,
      });
      setFile(null);
      setCaption("");
      if (inputRef.current) inputRef.current.value = "";
    } catch (error) {
      const message = await errorMessage(error);
      setNotice({ kind: "error", message });
      if (jobId && !handedToFunction) {
        await supabase
          .from("publish_jobs")
          .update({ status: "failed", error_message: message })
          .eq("id", jobId);
      }
    } finally {
      setIsPublishing(false);
      setPhase("");
      await loadHistory();
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark"><Film size={22} /></span>
          <span>VideoSync</span>
        </div>
        <span className="environment"><span /> Supabase connesso</span>
      </header>

      <main className="main-grid">
        <section className="composer">
          <div className="hero-copy">
            <span className="eyebrow">NUOVA PUBBLICAZIONE</span>
            <h1>Un video.<br /><em>Ogni piattaforma.</em></h1>
            <p>Carica una volta e distribuisci il contenuto sui tuoi canali.</p>
          </div>

          {notice && (
            <div className={`notice ${notice.kind}`} role="alert">
              {notice.kind === "success" ? <CheckCircle2 size={19} /> : <AlertCircle size={19} />}
              <span>{notice.message}</span>
              <button onClick={() => setNotice(undefined)} aria-label="Chiudi"><X size={17} /></button>
            </div>
          )}

          <button
            className={`dropzone ${isDragging ? "dragging" : ""} ${file ? "has-file" : ""}`}
            type="button"
            disabled={isPublishing}
            onClick={() => inputRef.current?.click()}
            onDragEnter={(event) => { event.preventDefault(); setIsDragging(true); }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={() => setIsDragging(false)}
            onDrop={onDrop}
          >
            <input
              ref={inputRef}
              type="file"
              accept="video/mp4,.mp4"
              onChange={(event: ChangeEvent<HTMLInputElement>) => chooseFile(event.target.files?.[0])}
            />
            <span className="drop-icon">{file ? <Film size={30} /> : <UploadCloud size={30} />}</span>
            <strong>{file ? file.name : "Trascina qui il tuo video"}</strong>
            <span>
              {file
                ? `${formatBytes(file.size)} · Clicca per sostituire`
                : "oppure clicca per scegliere un file MP4"}
            </span>
            <small>MP4 · massimo {formatBytes(MAX_VIDEO_BYTES)}</small>
          </button>

          <label className="field">
            <span>Caption <small>{caption.length}/2200</small></span>
            <textarea
              value={caption}
              maxLength={2200}
              rows={5}
              disabled={isPublishing}
              onChange={(event) => setCaption(event.target.value)}
              placeholder="Racconta qualcosa su questo video…"
            />
          </label>

          <fieldset className="platforms" disabled={isPublishing}>
            <legend>Pubblica su</legend>
            <div className="platform-grid">
              {(Object.keys(platformInfo) as Platform[]).map((platform) => {
                const info = platformInfo[platform];
                const Icon = info.icon;
                const selected = platforms.includes(platform);
                return (
                  <button
                    type="button"
                    key={platform}
                    className={`platform-card ${selected ? "selected" : ""}`}
                    onClick={() => togglePlatform(platform)}
                    style={{ "--platform-color": info.color } as React.CSSProperties}
                  >
                    <span className="platform-icon"><Icon size={21} /></span>
                    <span>{info.label}</span>
                    <span className="check">{selected && <Check size={14} />}</span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          {isPublishing && (
            <div className="progress-panel">
              <div><span>{phase}</span><strong>{uploadProgress > 0 && uploadProgress < 100 ? `${uploadProgress}%` : ""}</strong></div>
              <div className="progress-track"><span style={{ width: `${uploadProgress || 8}%` }} /></div>
            </div>
          )}

          <button className="publish-button" type="button" disabled={isPublishing} onClick={publish}>
            {isPublishing ? <LoaderCircle className="spin" size={19} /> : <Send size={19} />}
            {isPublishing ? "Pubblicazione in corso…" : "Pubblica video"}
          </button>
        </section>

        <aside className="history-panel">
          <div className="section-heading">
            <div><span className="eyebrow">ATTIVITÀ</span><h2>Pubblicazioni recenti</h2></div>
            <button type="button" onClick={() => void loadHistory()} disabled={loadingHistory} aria-label="Aggiorna">
              <RotateCw size={17} className={loadingHistory ? "spin" : ""} />
            </button>
          </div>

          <div className="job-list">
            {loadingHistory && jobs.length === 0 ? (
              <div className="empty-state"><LoaderCircle className="spin" /><span>Caricamento storico…</span></div>
            ) : jobs.length === 0 ? (
              <div className="empty-state"><History /><strong>Nessuna pubblicazione</strong><span>Il tuo primo video apparirà qui.</span></div>
            ) : (
              jobs.map((job) => <JobCard key={job.id} job={job} />)
            )}
          </div>
        </aside>
      </main>
    </div>
  );
}

function JobCard({ job }: { job: PublishJob }) {
  const failed = job.status === "failed" || job.status === "partial";
  const pending = job.status === "uploading" || job.status === "processing";
  return (
    <article className="job-card">
      <div className="job-thumbnail"><Film size={23} /></div>
      <div className="job-body">
        <div className="job-topline">
          <strong>{job.caption || "Video senza caption"}</strong>
          <span className={`status-dot ${failed ? "failed" : pending ? "pending" : "done"}`}>
            {failed ? <AlertCircle size={13} /> : pending ? <Clock3 size={13} /> : <Check size={13} />}
          </span>
        </div>
        <time>{formatDate(job.created_at)}</time>
        <div className="job-platforms">
          {job.platforms.map((platform) => {
            const info = platformInfo[platform];
            const Icon = info.icon;
            const result = job.publish_results?.find((item) => item.platform === platform);
            return (
              <span
                key={platform}
                title={result?.error_message ?? info.label}
                className={result ? (result.success ? "success" : "failure") : "waiting"}
              >
                <Icon size={14} />
              </span>
            );
          })}
          <small>{statusLabel(job.status)}</small>
        </div>
      </div>
    </article>
  );
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(bytes >= 100 * 1024 ** 2 ? 0 : 1)} MB`;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("it-IT", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function statusLabel(status: PublishJob["status"]) {
  const labels: Record<PublishJob["status"], string> = {
    draft: "Bozza",
    uploading: "Upload",
    processing: "In elaborazione",
    completed: "Completato",
    partial: "Parziale",
    failed: "Fallito",
  };
  return labels[status];
}

async function errorMessage(error: unknown): Promise<string> {
  if (
    typeof error === "object" &&
    error &&
    "context" in error &&
    error.context instanceof Response
  ) {
    try {
      const payload = await error.context.clone().json();
      if (
        typeof payload === "object" &&
        payload &&
        "error" in payload &&
        typeof payload.error === "string"
      ) {
        return payload.error;
      }
      return JSON.stringify(payload);
    } catch {
      try {
        const text = await error.context.clone().text();
        if (text) return text;
      } catch {
        // Fall through to the generic error below.
      }
    }
  }
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error && "message" in error) return String(error.message);
  return "Si è verificato un errore inatteso.";
}

export default App;
