import { FFmpeg } from "@ffmpeg/ffmpeg";
import { fetchFile, toBlobURL } from "@ffmpeg/util";

const FFMPEG_BASE_URL = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd";
const TARGET_WIDTH = 1080;
const TARGET_HEIGHT = 1920;
const TARGET_RATIO = TARGET_WIDTH / TARGET_HEIGHT;
const RATIO_TOLERANCE = 0.015;

export interface VideoMetadata {
  width: number;
  height: number;
  duration: number;
}

let ffmpegInstance: FFmpeg | null = null;
let ffmpegLoadingPromise: Promise<FFmpeg> | null = null;

function needsVerticalTransform(metadata: VideoMetadata) {
  if (metadata.width <= 0 || metadata.height <= 0) return true;
  const aspectRatio = metadata.width / metadata.height;
  return metadata.height <= metadata.width || Math.abs(aspectRatio - TARGET_RATIO) > RATIO_TOLERANCE;
}

async function loadFfmpeg(onLog?: (message: string) => void) {
  if (ffmpegInstance) return ffmpegInstance;
  if (ffmpegLoadingPromise) return ffmpegLoadingPromise;

  ffmpegLoadingPromise = (async () => {
    const ffmpeg = new FFmpeg();
    ffmpeg.on("log", ({ message }) => {
      if (message && onLog) onLog(message);
    });

    const coreURL = await toBlobURL(
      `${FFMPEG_BASE_URL}/ffmpeg-core.js`,
      "text/javascript",
    );
    const wasmURL = await toBlobURL(
      `${FFMPEG_BASE_URL}/ffmpeg-core.wasm`,
      "application/wasm",
    );

    await ffmpeg.load({ coreURL, wasmURL });
    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await ffmpegLoadingPromise;
  } finally {
    ffmpegLoadingPromise = null;
  }
}

export async function ensureShortFormVideo(
  file: File,
  metadata: VideoMetadata,
  onProgress?: (ratio: number) => void,
  onStatus?: (message: string) => void,
) {
  if (!needsVerticalTransform(metadata)) {
    return {
      file,
      transformed: false,
      metadata,
    };
  }

  onStatus?.("Adattamento automatico in verticale 1080x1920…");
  const ffmpeg = await loadFfmpeg(onStatus);
  ffmpeg.on("progress", ({ progress }) => {
    onProgress?.(Math.max(0, Math.min(1, progress)));
  });

  const inputName = `input-${crypto.randomUUID()}.mp4`;
  const outputName = `output-${crypto.randomUUID()}.mp4`;

  try {
    await ffmpeg.writeFile(inputName, await fetchFile(file));
    await ffmpeg.exec([
      "-i",
      inputName,
      "-vf",
      [
        `scale=${TARGET_WIDTH}:${TARGET_HEIGHT}:force_original_aspect_ratio=increase`,
        `crop=${TARGET_WIDTH}:${TARGET_HEIGHT}`,
        "setsar=1",
        "fps=30",
        "format=yuv420p",
      ].join(","),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-movflags",
      "+faststart",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ar",
      "44100",
      "-ac",
      "2",
      outputName,
    ]);

    const data = await ffmpeg.readFile(outputName);
    if (!(data instanceof Uint8Array)) {
      throw new Error("FFmpeg ha restituito un output video non binario.");
    }
    const bytes = data;
    const transformedFile = new File(
      [bytes],
      file.name.replace(/\.mp4$/i, "") + "-vertical.mp4",
      { type: "video/mp4" },
    );

    return {
      file: transformedFile,
      transformed: true,
      metadata: await readVideoMetadata(transformedFile),
    };
  } finally {
    onProgress?.(1);
    try {
      await ffmpeg.deleteFile(inputName);
    } catch {
      // Ignore cleanup failures.
    }
    try {
      await ffmpeg.deleteFile(outputName);
    } catch {
      // Ignore cleanup failures.
    }
  }
}

export function readVideoMetadata(file: File): Promise<VideoMetadata> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    const objectUrl = URL.createObjectURL(file);

    video.preload = "metadata";
    video.onloadedmetadata = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({
        width: video.videoWidth,
        height: video.videoHeight,
        duration: video.duration,
      });
    };
    video.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Impossibile leggere i metadati del video."));
    };
    video.src = objectUrl;
  });
}

export function youtubeShortValidation(metadata: VideoMetadata) {
  if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) {
    return "Durata video non valida per YouTube Shorts.";
  }
  if (metadata.duration > 180) {
    return "Il video supera 180 secondi: YouTube potrebbe pubblicarlo come video normale invece che come Short.";
  }
  if (metadata.height <= metadata.width) {
    return "Il video non e' verticale: verra' convertito in verticale full-screen prima della pubblicazione.";
  }
  return null;
}

export function formatDuration(seconds: number) {
  const totalSeconds = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;
  return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
}
