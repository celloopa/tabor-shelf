// A clip must have a timed video stream and a decodable frame. Only open
// server-owned spools, never URLs, playlists or MOV external references.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { ShelfError } from "./store.ts";

const run = promisify(execFile);
export type ClipPreview = { duration: number; jpeg: Buffer };
let active = false;
const waiting: (() => void)[] = [];

export async function decodeClip(path: string, mime: string): Promise<ClipPreview> {
  if (active) {
    if (waiting.length >= 6) throw new ShelfError("rate-limited", "Clip processing is busy. Retry shortly.");
    await new Promise<void>(resolve => waiting.push(resolve));
  }
  active = true;
  try {
    const input = ["-v", "error", "-max_alloc", "67108864", "-protocol_whitelist", "file",
      "-threads", "1", "-f", ...(mime === "video/webm" ? ["matroska"] : ["mov", "-enable_drefs", "0"])];
    const opts = { timeout: 15000, killSignal: "SIGKILL", maxBuffer: 512 * 1024, encoding: "buffer", env: { PATH: process.env.PATH } } as const;
    const probe = await run("ffprobe", [...input, "-select_streams", "V:0", "-show_entries",
      "stream=width,height,codec_name:format=duration", "-of", "json", path], opts);
    const info = JSON.parse(probe.stdout.toString());
    const stream = info.streams?.[0];
    let duration = Math.round(Number(info.format?.duration) * 1000);
    // MediaRecorder writes streaming WebM without a duration header. Walk
    // packet timestamps with stream copy rather than decoding the whole clip.
    if (stream && !(duration > 0)) {
      const scan = await run("ffmpeg", ["-nostdin", ...input, "-i", path, "-map", "0:V:0",
        "-c", "copy", "-f", "null", "-", "-progress", "pipe:1"], opts);
      const last = [...scan.stdout.toString().matchAll(/^out_time_us=(\d+)/gm)].at(-1);
      duration = Math.round(Number(last?.[1]) / 1000);
    }
    if (!stream || !Number.isSafeInteger(duration) || duration <= 0 || !(stream.width * stream.height <= 16_777_216)
      || !["h264", "hevc", "vp8", "vp9", "av1", "mpeg4", "prores", "mjpeg"].includes(stream.codec_name)) throw new Error();
    const frame = await run("ffmpeg", ["-nostdin", "-xerror", ...input, "-i", path, "-map", "0:V:0",
      "-filter_threads", "1", "-vf", "scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,thumbnail=5",
      "-frames:v", "1", "-threads", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1"], opts);
    const jpeg = frame.stdout;
    if (jpeg.length < 4 || jpeg.readUInt16BE() !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) throw new Error();
    return { duration, jpeg };
  } catch (e) {
    if (["ENOENT","EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) throw new ShelfError("file-storage", "Clip validation needs ffmpeg and ffprobe on the server.");
    throw new ShelfError("unsupported-type", "Cannot decode a timed video frame. Export a playable MP4 (H.264) or WebM and retry.");
  } finally {
    const next = waiting.shift();
    if (next) next(); else active = false;
  }
}

export function keepPreview(db: DatabaseSync, id: string, preview: ClipPreview): void {
  db.prepare("INSERT OR REPLACE INTO clip_previews(file_id,duration_ms,jpeg) VALUES (?,?,?)").run(id,preview.duration,preview.jpeg);
}
