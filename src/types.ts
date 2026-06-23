export type Platform = "youtube" | "instagram" | "tiktok";
export type JobStatus = "draft" | "uploading" | "processing" | "completed" | "partial" | "failed";

export interface SocialConnection {
  platform: Platform;
  external_user_id: string | null;
  account_name: string | null;
  scopes: string[];
  expires_at: string | null;
  updated_at: string;
}

export interface PublishResult {
  platform: Platform;
  ok: boolean;
  id?: string;
  url?: string;
  status?: string;
  error?: string;
}

export interface PublishJob {
  id: string;
  caption: string;
  video_url: string | null;
  storage_path: string | null;
  platforms: Platform[];
  status: JobStatus;
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
  publish_results?: Array<{
    id: string;
    platform: Platform;
    success: boolean;
    external_id: string | null;
    external_url: string | null;
    status: string | null;
    error_message: string | null;
  }>;
}
