#[cfg(not(target_os = "linux"))]
use std::collections::VecDeque;
#[cfg(not(target_os = "linux"))]
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
#[cfg(not(target_os = "linux"))]
use std::sync::{Arc, Mutex};

mod desktop_capture;
mod frame_delivery;

#[cfg(target_os = "linux")]
mod gstreamer_encoder;

#[cfg(target_os = "linux")]
mod gstreamer_publisher;

#[cfg(target_os = "linux")]
mod linux_capture;

#[cfg(target_os = "linux")]
mod publisher_session;

#[cfg(target_os = "windows")]
mod wgc_capture;

#[cfg(target_os = "windows")]
pub use wgc_capture::{CaptureSourceInfo, WgcSourceKind};

#[cfg(not(target_os = "linux"))]
use arc_swap::ArcSwapOption;
#[cfg(not(target_os = "linux"))]
use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoding};
#[cfg(not(target_os = "linux"))]
use livekit::prelude::*;
// `RoomEvent::Disconnected` carries the protocol enum, not the participant one in the prelude.
#[cfg(not(target_os = "linux"))]
use livekit::DisconnectReason as RoomDisconnectReason;
#[cfg(not(target_os = "linux"))]
use livekit::track::{LocalTrack, LocalVideoTrack, TrackSource};
#[cfg(not(target_os = "linux"))]
use livekit::webrtc::audio_frame::AudioFrame;
#[cfg(not(target_os = "linux"))]
use livekit::webrtc::audio_source::AudioSourceOptions;
#[cfg(not(target_os = "linux"))]
use livekit::webrtc::audio_source::native::NativeAudioSource;
#[cfg(not(target_os = "linux"))]
use livekit::webrtc::prelude::{RtcAudioSource, RtcVideoSource, VideoResolution};
#[cfg(not(target_os = "linux"))]
use livekit::webrtc::stats::RtcStats;
#[cfg(not(target_os = "linux"))]
use livekit::webrtc::video_source::native::NativeVideoSource;
#[cfg(not(target_os = "linux"))]
use std::collections::HashMap;
#[cfg(not(target_os = "linux"))]
use std::time::{Duration, Instant};

pub(crate) fn reap_detached(join: std::thread::JoinHandle<()>, name: &'static str) {
    if join.is_finished() {
        let _ = join.join();
        return;
    }
    let _ = std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            let _ = join.join();
        });
}

pub const SAMPLE_RATE: u32 = 48000;
pub const CHANNELS: u32 = 2;

#[cfg(not(target_os = "linux"))]
const MAX_AUDIO_BACKLOG_MS: usize = 100;
#[cfg(not(target_os = "linux"))]
const RECONNECT_DELAY_BASE: Duration = Duration::from_secs(1);
#[cfg(not(target_os = "linux"))]
const RECONNECT_DELAY_MAX: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub video_codec: Option<String>,
    pub max_bitrate: Option<f64>,
    #[serde(default)]
    pub auto_bitrate: bool,
}

#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTelemetry {
    pub video_codec: Option<String>,
    pub encoder_implementation: Option<String>,
    pub video_bytes_sent: Option<f64>,
    pub video_packets_sent: Option<f64>,
    pub video_packets_lost: Option<f64>,
    pub video_frames_encoded: Option<f64>,
    pub video_frames_submitted: Option<u64>,
    pub video_width: Option<u32>,
    pub video_height: Option<u32>,
    pub video_appsrc_input: Option<u64>,
    pub video_appsrc_output: Option<u64>,
    pub video_appsrc_dropped: Option<u64>,
    pub video_appsrc_level_buffers: Option<u32>,
    pub video_appsrc_level_bytes: Option<u32>,
    pub video_appsrc_level_time: Option<u64>,
    pub audio_codec: Option<String>,
    pub audio_bytes_sent: Option<f64>,
    pub audio_packets_sent: Option<f64>,
    pub audio_packets_lost: Option<f64>,
    pub rtt_ms: Option<f64>,
    pub timestamp_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCodecInfo {
    pub codec: String,
    pub label: String,
    pub hardware: bool,
}

pub const NATIVE_VIDEO_CODECS: [(&str, &str); 5] = [
    ("h264", "H.264"),
    ("h265", "H.265"),
    ("vp8", "VP8"),
    ("vp9", "VP9"),
    ("av1", "AV1"),
];

pub const NATIVE_HW_CODECS: [&str; 2] = ["h264", "h265"];

#[must_use]
pub fn get_native_supported_codecs() -> Vec<NativeCodecInfo> {
    #[cfg(target_os = "linux")]
    {
        let _ = gstreamer::init();
        gstreamer_publisher::available_video_codecs()
            .into_iter()
            .map(|(codec, label, hardware)| NativeCodecInfo {
                codec: codec.into(),
                label,
                hardware,
            })
            .collect()
    }

    #[cfg(not(target_os = "linux"))]
    NATIVE_VIDEO_CODECS
        .iter()
        .map(|(codec, label)| NativeCodecInfo {
            codec: (*codec).to_string(),
            label: (*label).to_string(),
            hardware: NATIVE_HW_CODECS.contains(codec),
        })
        .collect()
}

#[derive(Debug, Clone, Copy, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCaptureStats {
    pub frames_dequeued: i64,
    pub frames_pushed: i64,
    pub frames_dropped: i64,
    pub capture_errors: i64,
    pub preview_frames_sent: i64,
    pub keepalive_attempted: i64,
    pub keepalive_pushed: i64,
    pub keepalive_dropped: i64,
    pub last_width: i64,
    pub last_height: i64,
    pub pacer_pushes: i64,
    pub pacer_pops: i64,
    pub pacer_drops: i64,
    pub pacer_depth: i64,
    pub pacer_max_depth: i64,
    pub cursor_frames: i64,
    pub cursor_missing: bool,
}

#[cfg(not(target_os = "linux"))]
enum WorkerCmd {
    StartVideo {
        config: CaptureConfig,
    },
    StopVideo,
    GetTelemetry {
        reply: std::sync::mpsc::Sender<NativeTelemetry>,
    },
    UpdateToken(String),
    Shutdown,
}

#[cfg(not(target_os = "linux"))]
struct NativeLiveKit {
    cmd_tx: tokio::sync::mpsc::UnboundedSender<WorkerCmd>,
    stop: tokio::sync::oneshot::Sender<()>,
    join: std::thread::JoinHandle<()>,
}

#[cfg(not(target_os = "linux"))]
const PCM_CHANNEL_CAPACITY: usize = 128;

#[cfg(not(target_os = "linux"))]
static LIVEKIT: Mutex<Option<NativeLiveKit>> = Mutex::new(None);

#[cfg(not(target_os = "linux"))]
static PCM_SENDER: Mutex<Option<tokio::sync::mpsc::Sender<Vec<i16>>>> = Mutex::new(None);

#[cfg(not(target_os = "linux"))]
static ROOM_CONNECTED: AtomicBool = AtomicBool::new(false);
#[cfg(not(target_os = "linux"))]
static SPECTATOR_COUNT: AtomicU32 = AtomicU32::new(0);
#[cfg(not(target_os = "linux"))]
static VIDEO_ACTIVE: AtomicBool = AtomicBool::new(false);
#[cfg(not(target_os = "linux"))]
pub(crate) static VIDEO_SOURCE: ArcSwapOption<NativeVideoSource> = ArcSwapOption::const_empty();

// libwebrtc's weak PipeWire stubs must be armed before pipewire-rs initializes.
#[cfg(target_os = "linux")]
unsafe extern "C" {
    #[link_name = "_ZN14modules_portal18InitializePipewireEPv"]
    fn webrtc_initialize_pipewire(module: *mut std::ffi::c_void);
}

#[cfg(target_os = "linux")]
pub fn arm_pipewire_shims() {
    // SAFETY: `InitializePipewire` only dlopens libpipewire and stores
    // dlsym results into static pointers; the module argument is forwarded
    // to the stub machinery and never dereferenced.
    unsafe { webrtc_initialize_pipewire(std::ptr::null_mut()) };
}

#[cfg(not(target_os = "linux"))]
pub fn arm_pipewire_shims() {}

/// Loads the packaged `GStreamer` plugins.
///
/// # Errors
/// Returns an error if the plugin directory or required elements are unavailable.
#[cfg(target_os = "linux")]
pub fn load_gstreamer_plugins(plugin_dir: &std::path::Path) -> Result<(), String> {
    gstreamer_publisher::load_plugins(plugin_dir)
}

#[cfg(not(target_os = "linux"))]
#[allow(
    clippy::missing_errors_doc,
    reason = "non-Linux stub cannot fail; the Result signature mirrors the Linux load_plugins scan"
)]
pub fn load_gstreamer_plugins(_plugin_dir: &std::path::Path) -> Result<(), String> {
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn with_guard<F, R>(f: F) -> Result<R, String>
where
    F: FnOnce(&NativeLiveKit) -> Result<R, String>,
{
    let guard = LIVEKIT.lock().map_err(|e| format!("Lock poisoned: {e}"))?;
    let Some(state) = guard.as_ref() else {
        return Err("Room not connected".into());
    };
    f(state)
}

/// Connects to a `LiveKit` room.
///
/// # Errors
/// Returns an error if the room or worker cannot be started.
pub fn connect_livekit_room(
    url: String,
    token: String,
    room_name: String,
    identity: String,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::connect(url, token, room_name, identity)
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (room_name, identity);
        let mut guard = LIVEKIT.lock().map_err(|e| format!("Lock poisoned: {e}"))?;
        if guard.is_some() {
            return Err("Native LiveKit room is already connected".into());
        }

        ROOM_CONNECTED.store(false, Ordering::Relaxed);
        SPECTATOR_COUNT.store(0, Ordering::Relaxed);
        VIDEO_ACTIVE.store(false, Ordering::Relaxed);
        VIDEO_SOURCE.store(None);

        let (pcm_tx, pcm_rx) = tokio::sync::mpsc::channel::<Vec<i16>>(PCM_CHANNEL_CAPACITY);
        {
            let Ok(mut sender_guard) = PCM_SENDER.lock() else {
                return Err("PCM sender lock poisoned".into());
            };
            *sender_guard = Some(pcm_tx);
        }
        let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel::<WorkerCmd>();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();

        let handle = std::thread::Builder::new()
            .name("lk-worker".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    eprintln!("[livekit] Failed to build tokio runtime");
                    return;
                };

                rt.block_on(async {
                    if let Err(e) = run_worker(url, token, pcm_rx, cmd_rx, stop_rx).await {
                        log::error!("[livekit] worker error: {e}");
                    }
                });
            })
            .map_err(|e| format!("Failed to spawn: {e}"))?;

        *guard = Some(NativeLiveKit {
            cmd_tx,
            stop: stop_tx,
            join: handle,
        });
        Ok(())
    }
}

/// Disconnects from the `LiveKit` room.
///
/// # Errors
/// Returns an error if room state cannot be accessed.
pub fn disconnect_livekit_room() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::disconnect();
        desktop_capture::stop();
        Ok(())
    }

    #[cfg(not(target_os = "linux"))]
    {
        let mut guard = LIVEKIT.lock().map_err(|e| format!("Lock poisoned: {e}"))?;
        if let Some(state) = guard.take() {
            let _ = state.cmd_tx.send(WorkerCmd::StopVideo);
            let _ = state.cmd_tx.send(WorkerCmd::Shutdown);
            let _ = state.stop.send(());
        }
        *guard = None;
        if let Ok(mut sender_guard) = PCM_SENDER.lock() {
            *sender_guard = None;
        }
        drop(guard);
        desktop_capture::stop();
        ROOM_CONNECTED.store(false, Ordering::SeqCst);
        SPECTATOR_COUNT.store(0, Ordering::Relaxed);
        VIDEO_ACTIVE.store(false, Ordering::SeqCst);
        VIDEO_SOURCE.store(None);
        Ok(())
    }
}

#[must_use]
pub fn is_livekit_room_connected() -> bool {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::is_connected()
    }

    #[cfg(not(target_os = "linux"))]
    ROOM_CONNECTED.load(Ordering::Relaxed)
}

/// True while a publisher session exists, including while it is reconnecting.
#[must_use]
pub fn has_livekit_room_session() -> bool {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::has_active_session()
    }

    #[cfg(not(target_os = "linux"))]
    LIVEKIT.lock().is_ok_and(|guard| {
        guard
            .as_ref()
            .is_some_and(|state| !state.join.is_finished())
    })
}

/// Replaces the token used for future reconnects to the current room.
///
/// # Errors
/// Returns an error if no room session exists or the token is empty.
pub fn update_livekit_token(token: String) -> Result<(), String> {
    if token.is_empty() {
        return Err("LiveKit token must not be empty".into());
    }

    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::update_token(token)
    }

    #[cfg(not(target_os = "linux"))]
    with_guard(|state| {
        state
            .cmd_tx
            .send(WorkerCmd::UpdateToken(token))
            .map_err(|_| "Worker channel closed".into())
    })
}

#[cfg(not(target_os = "linux"))]
#[cfg(not(target_os = "linux"))]
fn parse_video_codec(codec: Option<&str>) -> VideoCodec {
    match codec {
        Some("vp8") => VideoCodec::VP8,
        Some("h264") => VideoCodec::H264,
        Some("h265") => VideoCodec::H265,
        Some("av1") => VideoCodec::AV1,
        _ => VideoCodec::VP9,
    }
}

#[cfg(not(target_os = "linux"))]
#[cfg(not(target_os = "linux"))]
fn drain_pcm_chunks(buffer: &mut VecDeque<i16>, samples_per_chunk: usize, out: &mut Vec<Vec<i16>>) {
    while buffer.len() >= samples_per_chunk {
        out.push(buffer.drain(..samples_per_chunk).collect());
    }
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "the non-Linux publisher transfers PCM ownership into its bounded worker channel"
)]
/// Feeds PCM samples to the room audio track.
///
/// # Errors
/// Returns an error if the room or audio channel is unavailable.
pub fn feed_pcm(pcm: Vec<i16>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::feed_pcm(&pcm);
        Ok(())
    }

    #[cfg(not(target_os = "linux"))]
    {
        let sender = {
            let guard = PCM_SENDER
                .lock()
                .map_err(|e| format!("PCM sender lock poisoned: {e}"))?;
            let Some(sender) = guard.as_ref() else {
                return Err("Room not connected".into());
            };
            sender.clone()
        };
        match sender.try_send(pcm) {
            Ok(()) | Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => Ok(()),
            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                Err("PCM channel closed".into())
            }
        }
    }
}

/// Publishes or reconfigures the screenshare video track.
///
/// # Errors
/// Returns an error if the track cannot be started.
pub fn start_video_track(config: CaptureConfig) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::start_video(config)
    }

    #[cfg(not(target_os = "linux"))]
    with_guard(|state| {
        state
            .cmd_tx
            .send(WorkerCmd::StartVideo { config })
            .map_err(|_| "Worker channel closed".into())
    })
}

/// Stops the screenshare video track.
///
/// # Errors
/// Returns an error if room state cannot be accessed.
pub fn stop_video_track() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::stop_video()
    }

    #[cfg(not(target_os = "linux"))]
    {
        let guard = LIVEKIT.lock().map_err(|e| format!("Lock poisoned: {e}"))?;
        let Some(state) = guard.as_ref() else {
            return Ok(());
        };
        let _ = state.cmd_tx.send(WorkerCmd::StopVideo);
        Ok(())
    }
}

#[must_use]
pub fn is_video_track_active() -> bool {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::is_video_active()
    }

    #[cfg(not(target_os = "linux"))]
    VIDEO_ACTIVE.load(Ordering::Relaxed)
}

/// Starts desktop capture.
///
/// # Errors
/// Returns an error if the capture worker cannot start.
pub fn start_desktop_capture() -> Result<bool, String> {
    desktop_capture::start()
}

/// Starts Windows capture for a selected source.
///
/// # Errors
/// Returns an error if the source or capture worker is unavailable.
#[cfg(target_os = "windows")]
pub fn start_windows_capture(kind: WgcSourceKind, id: u64) -> Result<bool, String> {
    desktop_capture::start_windows(kind, id)
}

/// Lists Windows capture sources.
///
/// # Errors
/// Returns an error if source enumeration fails.
#[cfg(target_os = "windows")]
pub fn get_windows_capture_sources() -> Result<Vec<CaptureSourceInfo>, String> {
    wgc_capture::get_windows_capture_sources()
}

#[must_use]
pub fn stop_desktop_capture() -> bool {
    desktop_capture::stop()
}

/// Starts the synthetic capture source used by tests.
///
/// # Errors
/// Returns an error if the capture worker cannot start.
pub fn start_synthetic_capture(config: &CaptureConfig) -> Result<bool, String> {
    desktop_capture::start_synthetic_capture(config)
}

#[must_use]
pub fn is_desktop_capture_active() -> bool {
    desktop_capture::is_active()
}

/// True once the running capture has delivered a frame, whether or not a preview is shown.
#[must_use]
pub fn has_desktop_capture_frame() -> bool {
    desktop_capture::has_delivered_frame()
}

#[must_use]
pub fn get_desktop_capture_stats() -> DesktopCaptureStats {
    desktop_capture::stats()
}

pub fn set_preview_callback(callback: Box<dyn Fn(Vec<u8>, i64) + Send + Sync>) {
    desktop_capture::set_preview_callback(callback);
}

pub fn clear_preview_callback() {
    desktop_capture::clear_preview_callback();
}

pub fn set_capture_ended_callback(callback: Box<dyn Fn() + Send + Sync>) {
    desktop_capture::set_capture_ended_callback(callback);
}

pub fn set_preview_viewport(width: u32, height: u32) {
    desktop_capture::set_preview_viewport(width, height);
}

pub fn clear_preview_viewport() {
    desktop_capture::clear_preview_viewport();
}

#[must_use]
pub fn get_spectator_count() -> u32 {
    #[cfg(target_os = "linux")]
    {
        0
    }

    #[cfg(not(target_os = "linux"))]
    SPECTATOR_COUNT.load(Ordering::Relaxed)
}

#[must_use]
pub fn get_native_telemetry() -> NativeTelemetry {
    #[cfg(target_os = "linux")]
    {
        gstreamer_publisher::telemetry().unwrap_or_default()
    }

    #[cfg(not(target_os = "linux"))]
    {
        let Ok(guard) = LIVEKIT.lock() else {
            return NativeTelemetry::default();
        };
        let Some(state) = guard.as_ref() else {
            return NativeTelemetry::default();
        };
        let (reply_tx, reply_rx) = std::sync::mpsc::channel();
        if state
            .cmd_tx
            .send(WorkerCmd::GetTelemetry { reply: reply_tx })
            .is_err()
        {
            return NativeTelemetry::default();
        }
        drop(guard);
        reply_rx
            .recv_timeout(Duration::from_millis(500))
            .unwrap_or_default()
    }
}

#[cfg(not(target_os = "linux"))]
async fn collect_telemetry(room: &Room) -> NativeTelemetry {
    let mut telemetry = NativeTelemetry::default();
    for (_sid, publication) in room.local_participant().track_publications() {
        let Some(track) = publication.track() else {
            continue;
        };
        let Ok(stats) = track.get_stats().await else {
            continue;
        };
        fold_stats(&mut telemetry, &stats);
    }
    telemetry
}

#[allow(
    clippy::cast_precision_loss,
    reason = "Byte counters and epoch-millisecond timestamps stay well below 2^53; f64 is exact in this range"
)]
#[cfg(not(target_os = "linux"))]
fn fold_stats(telemetry: &mut NativeTelemetry, stats: &[RtcStats]) {
    let mut video_ssrc = None;
    let mut audio_ssrc = None;
    let mut codecs = HashMap::<String, String>::new();

    for stat in stats {
        match stat {
            RtcStats::Codec(codec) => {
                codecs.insert(codec.rtc.id.clone(), codec.codec.mime_type.clone());
            }
            RtcStats::OutboundRtp(outbound) => {
                let mime = codecs.get(&outbound.stream.codec_id);
                match outbound.stream.kind.as_str() {
                    "video" => {
                        video_ssrc = Some(outbound.stream.ssrc);
                        telemetry.video_codec = mime.cloned();
                        if !outbound.outbound.encoder_implementation.is_empty() {
                            telemetry.encoder_implementation =
                                Some(outbound.outbound.encoder_implementation.clone());
                        }
                        telemetry.video_bytes_sent = Some(outbound.sent.bytes_sent as f64);
                        telemetry.video_packets_sent = Some(outbound.sent.packets_sent as f64);
                        telemetry.video_frames_encoded =
                            Some(f64::from(outbound.outbound.frames_encoded));
                        telemetry.video_width = Some(outbound.outbound.frame_width);
                        telemetry.video_height = Some(outbound.outbound.frame_height);
                        telemetry.timestamp_ms = Some(outbound.rtc.timestamp as f64 / 1000.0);
                    }
                    "audio" => {
                        audio_ssrc = Some(outbound.stream.ssrc);
                        telemetry.audio_codec = mime.cloned();
                        telemetry.audio_bytes_sent = Some(outbound.sent.bytes_sent as f64);
                        telemetry.audio_packets_sent = Some(outbound.sent.packets_sent as f64);
                    }
                    _ => {}
                }
            }
            RtcStats::RemoteInboundRtp(inbound) => {
                if inbound.remote_inbound.round_trip_time > 0.0 {
                    telemetry.rtt_ms = Some(inbound.remote_inbound.round_trip_time * 1000.0);
                }
                if let Ok(packets_lost) = u64::try_from(inbound.received.packets_lost.max(0)) {
                    if Some(inbound.stream.ssrc) == video_ssrc {
                        telemetry.video_packets_lost = Some(packets_lost as f64);
                    } else if Some(inbound.stream.ssrc) == audio_ssrc {
                        telemetry.audio_packets_lost = Some(packets_lost as f64);
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(not(target_os = "linux"))]
enum SessionEnd {
    Shutdown,
    Lost(String),
    Terminal(String),
}

#[cfg(not(target_os = "linux"))]
struct WorkerState {
    url: String,
    token: String,
    desired_video: Option<CaptureConfig>,
}

#[cfg(not(target_os = "linux"))]
impl WorkerState {
    /// Applies a command that does not need a room. Returns false on shutdown.
    fn absorb_offline(&mut self, cmd: Option<WorkerCmd>) -> bool {
        match cmd {
            Some(WorkerCmd::StartVideo { config }) => self.desired_video = Some(config),
            Some(WorkerCmd::StopVideo) => self.desired_video = None,
            Some(WorkerCmd::GetTelemetry { reply }) => {
                let _ = reply.send(NativeTelemetry::default());
            }
            Some(WorkerCmd::UpdateToken(token)) => self.token = token,
            Some(WorkerCmd::Shutdown) | None => return false,
        }
        true
    }
}

/// The SDK resumes and reconnects on its own; it only reports `Disconnected` once it gave up.
/// Reasons where rejoining would fight the server or another session end the worker instead.
#[cfg(not(target_os = "linux"))]
fn is_terminal_disconnect(reason: RoomDisconnectReason) -> bool {
    matches!(
        reason,
        RoomDisconnectReason::ClientInitiated
            | RoomDisconnectReason::DuplicateIdentity
            | RoomDisconnectReason::ParticipantRemoved
            | RoomDisconnectReason::RoomDeleted
            | RoomDisconnectReason::RoomClosed
    )
}

#[cfg(not(target_os = "linux"))]
fn next_reconnect_delay(delay: Duration) -> Duration {
    (delay * 2).min(RECONNECT_DELAY_MAX)
}

#[cfg(not(target_os = "linux"))]
fn store_spectator_count(room: &Room) {
    SPECTATOR_COUNT.store(
        u32::try_from(room.remote_participants().len()).unwrap_or(u32::MAX),
        Ordering::Relaxed,
    );
}

#[cfg(not(target_os = "linux"))]
async fn run_worker(
    url: String,
    token: String,
    mut pcm_rx: tokio::sync::mpsc::Receiver<Vec<i16>>,
    mut cmd_rx: tokio::sync::mpsc::UnboundedReceiver<WorkerCmd>,
    mut stop_rx: tokio::sync::oneshot::Receiver<()>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let audio = NativeAudioSource::new(AudioSourceOptions::default(), SAMPLE_RATE, CHANNELS, 0);
    let samples_per_10ms = (SAMPLE_RATE / 100 * CHANNELS) as usize;

    // The audio source outlives individual room connections, so PCM keeps flowing into
    // Whichever track is currently published and is simply dropped while reconnecting.
    let audio_pump = {
        let audio = audio.clone();
        tokio::spawn(async move {
            let mut buffer = VecDeque::new();
            let max_backlog_samples = MAX_AUDIO_BACKLOG_MS / 10 * samples_per_10ms;
            while let Some(pcm_chunk) = pcm_rx.recv().await {
                buffer.extend(pcm_chunk);
                while buffer.len() > max_backlog_samples {
                    buffer.pop_front();
                }
                let mut chunks = Vec::new();
                drain_pcm_chunks(&mut buffer, samples_per_10ms, &mut chunks);
                for chunk in chunks {
                    let frame = AudioFrame {
                        data: chunk.into(),
                        sample_rate: SAMPLE_RATE,
                        num_channels: CHANNELS,
                        samples_per_channel: SAMPLE_RATE / 100,
                    };
                    if let Err(e) = audio.capture_frame(&frame).await {
                        log::error!("[livekit] audio capture_frame error: {e}");
                    }
                }
            }
        })
    };

    let mut state = WorkerState {
        url,
        token,
        desired_video: None,
    };
    let mut retry_delay = RECONNECT_DELAY_BASE;

    loop {
        let end = run_session(&audio, &mut state, &mut cmd_rx, &mut stop_rx).await;

        let reason = match end {
            SessionEnd::Shutdown => break,
            SessionEnd::Terminal(reason) => {
                log::warn!("[livekit] room session ended for good: {reason}");
                break;
            }
            SessionEnd::Lost(reason) => reason,
        };

        log::warn!("[livekit] room connection lost ({reason}); retrying in {retry_delay:?}");
        let deadline = tokio::time::sleep(retry_delay);
        tokio::pin!(deadline);
        let keep_running = loop {
            tokio::select! {
                biased;
                _ = &mut stop_rx => break false,
                () = &mut deadline => break true,
                cmd = cmd_rx.recv() => {
                    if !state.absorb_offline(cmd) {
                        break false;
                    }
                }
            }
        };
        if !keep_running {
            break;
        }
        retry_delay = next_reconnect_delay(retry_delay);
    }

    audio_pump.abort();
    VIDEO_SOURCE.store(None);
    VIDEO_ACTIVE.store(false, Ordering::SeqCst);
    ROOM_CONNECTED.store(false, Ordering::SeqCst);
    SPECTATOR_COUNT.store(0, Ordering::Relaxed);
    Ok(())
}

/// Connects, publishes, and serves one room connection until it ends.
#[cfg(not(target_os = "linux"))]
async fn run_session(
    audio: &NativeAudioSource,
    state: &mut WorkerState,
    cmd_rx: &mut tokio::sync::mpsc::UnboundedReceiver<WorkerCmd>,
    stop_rx: &mut tokio::sync::oneshot::Receiver<()>,
) -> SessionEnd {
    let connect = tokio::select! {
        biased;
        _ = &mut *stop_rx => return SessionEnd::Shutdown,
        connect = Room::connect(&state.url, &state.token, RoomOptions::default()) => connect,
    };
    let (room, mut room_events) = match connect {
        Ok(connected) => connected,
        Err(error) => return SessionEnd::Lost(format!("connect failed: {error}")),
    };

    let audio_track = livekit::track::LocalAudioTrack::create_audio_track(
        "screen_audio",
        RtcAudioSource::Native(audio.clone()),
    );
    if let Err(error) = room
        .local_participant()
        .publish_track(
            LocalTrack::Audio(audio_track),
            TrackPublishOptions {
                source: TrackSource::ScreenshareAudio,
                ..Default::default()
            },
        )
        .await
    {
        let _ = room.close().await;
        return SessionEnd::Lost(format!("audio publish failed: {error}"));
    }

    log::info!("[livekit] audio track published");
    ROOM_CONNECTED.store(true, Ordering::SeqCst);
    store_spectator_count(&room);
    if let Some(config) = state.desired_video.clone() {
        handle_start_video(&room, &config).await;
    }

    let end = loop {
        tokio::select! {
            biased;
            _ = &mut *stop_rx => break SessionEnd::Shutdown,
            cmd = cmd_rx.recv() => match cmd {
                Some(WorkerCmd::StartVideo { config }) => {
                    handle_start_video(&room, &config).await;
                    state.desired_video = Some(config);
                }
                Some(WorkerCmd::StopVideo) => {
                    state.desired_video = None;
                    handle_stop_video(&room).await;
                }
                Some(WorkerCmd::GetTelemetry { reply }) => {
                    let _ = reply.send(collect_telemetry(&room).await);
                }
                Some(WorkerCmd::UpdateToken(token)) => state.token = token,
                Some(WorkerCmd::Shutdown) | None => break SessionEnd::Shutdown,
            },
            event = room_events.recv() => match event {
                None => break SessionEnd::Lost("room event stream closed".into()),
                Some(RoomEvent::Reconnecting) => {
                    log::warn!("[livekit] connection interrupted; resuming");
                    ROOM_CONNECTED.store(false, Ordering::SeqCst);
                }
                Some(RoomEvent::Reconnected) => {
                    log::info!("[livekit] connection resumed");
                    ROOM_CONNECTED.store(true, Ordering::SeqCst);
                    store_spectator_count(&room);
                }
                Some(RoomEvent::Disconnected { reason }) => {
                    let message = format!("{reason:?}");
                    break if is_terminal_disconnect(reason) {
                        SessionEnd::Terminal(message)
                    } else {
                        SessionEnd::Lost(message)
                    };
                }
                Some(
                    RoomEvent::ParticipantConnected(_)
                    | RoomEvent::ParticipantDisconnected(_)
                    | RoomEvent::ParticipantsUpdated { .. },
                ) => store_spectator_count(&room),
                Some(_) => {}
            },
        }
    };

    handle_stop_video(&room).await;
    ROOM_CONNECTED.store(false, Ordering::SeqCst);
    SPECTATOR_COUNT.store(0, Ordering::Relaxed);
    if let Err(error) = room.close().await {
        log::debug!("[livekit] room close after session end: {error}");
    }
    end
}

#[cfg(not(target_os = "linux"))]
async fn handle_start_video(room: &Room, config: &CaptureConfig) {
    handle_stop_video(room).await;

    let resolution = VideoResolution {
        width: config.width,
        height: config.height,
    };
    let source = NativeVideoSource::new(resolution, true);

    let track =
        LocalVideoTrack::create_video_track("screen_share", RtcVideoSource::Native(source.clone()));

    let codec = parse_video_codec(config.video_codec.as_deref());

    let encoding = config.max_bitrate.map(|bitrate| VideoEncoding {
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "Bitrate limits from the settings UI are whole numbers; rounding is exact"
        )]
        max_bitrate: bitrate.round() as u64,
        max_framerate: f64::from(config.fps),
    });

    let publish_start = Instant::now();
    match room
        .local_participant()
        .publish_track(
            LocalTrack::Video(track),
            TrackPublishOptions {
                source: TrackSource::Screenshare,
                video_codec: codec,
                video_encoding: encoding,
                simulcast: false,
                ..Default::default()
            },
        )
        .await
    {
        Ok(_) => log::info!(
            "[livekit] video track published (codec={config:?}) in {:.0} ms",
            publish_start.elapsed().as_secs_f64() * 1000.0
        ),
        Err(e) => {
            log::error!(
                "[livekit] video track publish failed (codec={:?}, width={}, height={}, fps={}, bitrate={:?}): {e}",
                config.video_codec,
                config.width,
                config.height,
                config.fps,
                config.max_bitrate,
            );
            return;
        }
    }

    VIDEO_SOURCE.store(Some(Arc::new(source)));
    if let Err(error) = desktop_capture::set_scale_target(config.width, config.height, config.fps) {
        log::error!("Failed to bind Frame delivery to WebRTC publication: {error}");
        VIDEO_SOURCE.store(None);
        return;
    }
    VIDEO_ACTIVE.store(true, Ordering::SeqCst);
}

#[cfg(not(target_os = "linux"))]
async fn handle_stop_video(room: &Room) {
    desktop_capture::clear_scale_target();
    VIDEO_SOURCE.store(None);
    VIDEO_ACTIVE.store(false, Ordering::SeqCst);

    let publications: Vec<_> = room
        .local_participant()
        .track_publications()
        .into_iter()
        .filter(|(_sid, p)| p.kind() == livekit::track::TrackKind::Video)
        .collect();
    for (_sid, pub_info) in publications {
        let _ = room
            .local_participant()
            .unpublish_track(&pub_info.sid())
            .await;
    }
}

#[cfg(all(test, not(target_os = "linux")))]
mod tests {
    use super::*;
    use livekit::webrtc::stats::dictionaries as d;
    use livekit::webrtc::stats::{CodecStats, OutboundRtpStats, RemoteInboundRtpStats};

    fn codec_stats(id: &str, mime: &str) -> RtcStats {
        RtcStats::Codec(CodecStats {
            rtc: d::RtcStats {
                id: id.into(),
                timestamp: 0,
            },
            codec: d::CodecStats {
                mime_type: mime.into(),
                ..Default::default()
            },
        })
    }

    fn outbound_stats(
        kind: &str,
        ssrc: u32,
        codec_id: &str,
        bytes: u64,
        frames: u32,
        encoder_impl: &str,
    ) -> RtcStats {
        RtcStats::OutboundRtp(OutboundRtpStats {
            rtc: d::RtcStats {
                id: format!("out-{kind}"),
                timestamp: 1_750_000_000_000,
            },
            stream: d::RtpStreamStats {
                ssrc,
                kind: kind.into(),
                codec_id: codec_id.into(),
                ..Default::default()
            },
            sent: d::SentRtpStreamStats {
                packets_sent: 100,
                bytes_sent: bytes,
            },
            outbound: d::OutboundRtpStreamStats {
                frames_encoded: frames,
                frame_width: 1920,
                frame_height: 1080,
                encoder_implementation: encoder_impl.into(),
                ..Default::default()
            },
        })
    }

    fn remote_inbound_stats(ssrc: u32, packets_lost: i64, rtt_s: f64) -> RtcStats {
        RtcStats::RemoteInboundRtp(RemoteInboundRtpStats {
            rtc: d::RtcStats {
                id: format!("inb-{ssrc}"),
                timestamp: 0,
            },
            stream: d::RtpStreamStats {
                ssrc,
                ..Default::default()
            },
            received: d::ReceivedRtpStreamStats {
                packets_lost,
                ..Default::default()
            },
            remote_inbound: d::RemoteInboundRtpStreamStats {
                round_trip_time: rtt_s,
                ..Default::default()
            },
        })
    }

    #[test]
    fn fold_stats_extracts_outbound_video_and_audio() {
        let stats = [
            codec_stats("codec-v", "video/VP8"),
            codec_stats("codec-a", "audio/OPUS"),
            outbound_stats("video", 11, "codec-v", 2_000_000, 1200, "libvpx"),
            outbound_stats("audio", 22, "codec-a", 400_000, 0, ""),
        ];
        let mut t = NativeTelemetry::default();
        fold_stats(&mut t, &stats);
        assert_eq!(t.video_codec.as_deref(), Some("video/VP8"));
        assert_eq!(t.encoder_implementation.as_deref(), Some("libvpx"));
        assert_eq!(t.video_bytes_sent, Some(2_000_000.0));
        assert_eq!(t.video_packets_sent, Some(100.0));
        assert_eq!(t.video_frames_encoded, Some(1200.0));
        assert_eq!(t.video_width, Some(1920));
        assert_eq!(t.video_height, Some(1080));
        assert_eq!(t.timestamp_ms, Some(1_750_000_000.0));
        assert_eq!(t.audio_codec.as_deref(), Some("audio/OPUS"));
        assert_eq!(t.audio_bytes_sent, Some(400_000.0));
        assert_eq!(t.audio_packets_sent, Some(100.0));
    }

    #[test]
    fn fold_stats_reports_the_actual_hardware_encoder_implementation() {
        let stats = [outbound_stats(
            "video",
            11,
            "codec-v",
            2_000_000,
            1200,
            "VAAPI H264 Encoder",
        )];
        let mut t = NativeTelemetry::default();
        fold_stats(&mut t, &stats);
        assert_eq!(
            t.encoder_implementation.as_deref(),
            Some("VAAPI H264 Encoder")
        );

        let stats = [outbound_stats("video", 11, "codec-v", 0, 0, "")];
        let mut t = NativeTelemetry::default();
        fold_stats(&mut t, &stats);
        assert_eq!(t.encoder_implementation, None);
    }

    #[test]
    fn native_codec_list_marks_h264_and_h265_as_hardware() {
        let codecs = get_native_supported_codecs();
        assert_eq!(codecs.len(), 5);
        let h264 = codecs
            .iter()
            .find(|c| c.codec == "h264")
            .unwrap_or_else(|| {
                panic!("h264 must be in the native codec list");
            });
        let h265 = codecs
            .iter()
            .find(|c| c.codec == "h265")
            .unwrap_or_else(|| {
                panic!("h265 must be in the native codec list");
            });
        assert!(h264.hardware);
        assert!(h265.hardware);
        for codec in codecs
            .iter()
            .filter(|c| c.codec != "h264" && c.codec != "h265")
        {
            assert!(!codec.hardware, "{} must be software", codec.codec);
        }
        for codec in &codecs {
            assert_ne!(codec.label, "");
            assert_ne!(codec.codec, "");
            assert!(
                !codec.label.contains('('),
                "{} label: {}",
                codec.codec,
                codec.label
            );
        }
    }

    #[test]
    fn fold_stats_attributes_packets_lost_by_ssrc_and_reports_rtt() {
        let stats = [
            outbound_stats("video", 11, "codec-v", 0, 0, ""),
            outbound_stats("audio", 22, "codec-a", 0, 0, ""),
            remote_inbound_stats(11, -3, 0.05),
            remote_inbound_stats(22, 7, 0.0),
        ];
        let mut t = NativeTelemetry::default();
        fold_stats(&mut t, &stats);
        assert_eq!(t.video_packets_lost, Some(0.0));
        assert_eq!(t.audio_packets_lost, Some(7.0));
        assert_eq!(t.rtt_ms, Some(50.0));
    }

    #[test]
    fn fold_stats_ignores_unrelated_stat_types() {
        let mut t = NativeTelemetry::default();
        fold_stats(&mut t, &[]);
        assert!(t.video_bytes_sent.is_none());
        assert!(t.audio_codec.is_none());
        assert!(t.rtt_ms.is_none());
    }

    #[test]
    #[allow(
        clippy::cast_possible_wrap,
        reason = "test fixture: 0xABCD_EF01 deliberately reinterpreted as a negative i32"
    )]
    fn parse_video_codec_maps_known_strings() {
        assert_eq!(parse_video_codec(Some("vp8")), VideoCodec::VP8);
        assert_eq!(parse_video_codec(Some("vp9")), VideoCodec::VP9);
        assert_eq!(parse_video_codec(Some("h264")), VideoCodec::H264);
        assert_eq!(parse_video_codec(Some("h265")), VideoCodec::H265);
        assert_eq!(parse_video_codec(Some("av1")), VideoCodec::AV1);
    }

    #[test]
    fn parse_video_codec_falls_back_to_vp9() {
        assert_eq!(parse_video_codec(Some("theora")), VideoCodec::VP9);
        assert_eq!(parse_video_codec(Some("VP9")), VideoCodec::VP9);
        assert_eq!(parse_video_codec(Some("")), VideoCodec::VP9);
        assert_eq!(parse_video_codec(None), VideoCodec::VP9);
    }

    #[test]
    fn drain_chunks_emits_nothing_below_chunk_size() {
        let mut buffer = VecDeque::from(vec![1i16, 2, 3]);
        let mut chunks = Vec::new();
        drain_pcm_chunks(&mut buffer, 960, &mut chunks);
        assert_eq!(chunks, Vec::<Vec<i16>>::new());
        assert_eq!(buffer.len(), 3);
    }

    #[test]
    fn drain_chunks_splits_exact_multiples_without_remainder() {
        let mut buffer: VecDeque<i16> = (0..1920).collect();
        let mut chunks = Vec::new();
        drain_pcm_chunks(&mut buffer, 960, &mut chunks);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0], (0..960).collect::<Vec<i16>>());
        assert_eq!(chunks[1], (960..1920).collect::<Vec<i16>>());
        assert!(buffer.is_empty());
    }

    #[test]
    fn drain_chunks_carries_partial_tail_between_pushes() {
        let mut buffer: VecDeque<i16> = (0..1000).collect();
        let mut chunks = Vec::new();
        drain_pcm_chunks(&mut buffer, 960, &mut chunks);
        assert_eq!(chunks.len(), 1);
        assert_eq!(buffer.len(), 40);
        buffer.extend(1000..1920);
        drain_pcm_chunks(&mut buffer, 960, &mut chunks);
        assert_eq!(chunks.len(), 2);
        assert!(buffer.is_empty());
    }

    #[test]
    fn rejoins_after_transient_disconnects_but_not_after_the_room_is_gone() {
        assert!(!is_terminal_disconnect(RoomDisconnectReason::SignalClose));
        assert!(!is_terminal_disconnect(RoomDisconnectReason::UnknownReason));
        assert!(!is_terminal_disconnect(
            RoomDisconnectReason::ServerShutdown
        ));
        assert!(!is_terminal_disconnect(RoomDisconnectReason::StateMismatch));
        assert!(!is_terminal_disconnect(RoomDisconnectReason::JoinFailure));
        assert!(is_terminal_disconnect(RoomDisconnectReason::RoomDeleted));
        assert!(is_terminal_disconnect(
            RoomDisconnectReason::DuplicateIdentity
        ));
        assert!(is_terminal_disconnect(
            RoomDisconnectReason::ClientInitiated
        ));
    }

    #[test]
    fn reconnect_delay_doubles_up_to_the_cap() {
        let mut delay = RECONNECT_DELAY_BASE;
        let mut seen = Vec::new();
        for _ in 0..6 {
            seen.push(delay.as_secs());
            delay = next_reconnect_delay(delay);
        }
        assert_eq!(seen, vec![1, 2, 4, 8, 15, 15]);
    }

    #[test]
    fn with_guard_errors_when_no_room_is_connected() {
        let Err(err) = with_guard(|_| Ok(())) else {
            panic!("expected an error without a connected room");
        };
        assert!(err.contains("Room not connected"));
    }
}
