use image::{ImageBuffer, ImageFormat, Rgba};
use nai_studio::{
    db::StudioDb,
    domain::{AccountState, GenerationRecipe, QueueStatus, StudioSettings},
    gateway::{GenerationResponse, NovelAiGateway, PreviewCallback},
    studio::StudioCore,
    vault::MemoryCredentialVault,
    StudioError, StudioResult,
};
use rmpv::Value as Msg;
use serde_json::{json, Value};
use std::{fs, io::Cursor, io::Write, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::Notify,
    task::JoinHandle,
    time::timeout,
};
use zip::{write::SimpleFileOptions, CompressionMethod};

const TOKEN: &str = "pst-wire-offline-fixture-only-000000";
const DEADLINE: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
enum End {
    Complete,
    Disconnect,
    Stall,
}

struct Fixture {
    url: String,
    release: Arc<Notify>,
    server: JoinHandle<(TcpListener, String, Value)>,
}

impl Fixture {
    async fn start(body: Vec<u8>, end: End) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let release = Arc::new(Notify::new());
        let hold = release.clone();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut input = BufReader::new(&mut socket);
            let mut route = String::new();
            input.read_line(&mut route).await.unwrap();
            let mut length = None;
            loop {
                let mut header = String::new();
                assert_ne!(input.read_line(&mut header).await.unwrap(), 0);
                if header == "\r\n" {
                    break;
                }
                if let Some((key, value)) = header.split_once(':') {
                    if key.eq_ignore_ascii_case("content-length") {
                        length = Some(value.trim().parse::<usize>().unwrap());
                    }
                }
            }
            let mut payload = vec![0; length.unwrap()];
            input.read_exact(&mut payload).await.unwrap();
            let request = serde_json::from_slice(&payload).unwrap();

            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
            for chunk in body.chunks(113) {
                socket
                    .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(chunk).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
            }
            match end {
                End::Complete => socket.write_all(b"0\r\n\r\n").await.unwrap(),
                End::Disconnect => (),
                End::Stall => hold.notified().await,
            }
            let _ = socket.shutdown().await;
            (listener, route, request)
        });
        Self {
            url,
            release,
            server,
        }
    }

    async fn finish(self, stream: bool, samples: u64) {
        self.release.notify_one();
        let (listener, route, request) = timeout(DEADLINE, self.server).await.unwrap().unwrap();
        let expected = if stream {
            "/generate-image-stream"
        } else {
            "/generate-image"
        };
        assert_eq!(route.trim(), format!("POST {expected} HTTP/1.1"));
        assert_eq!(request["parameters"]["n_samples"], samples);
        assert!(
            timeout(Duration::from_millis(25), listener.accept())
                .await
                .is_err(),
            "unexpected second POST"
        );
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .read_timeout(Duration::from_millis(300))
        .build()
        .unwrap()
}

async fn generate(
    body: Vec<u8>,
    end: End,
    stream: bool,
    samples: u64,
) -> StudioResult<GenerationResponse> {
    let fixture = Fixture::start(body, end).await;
    let result = timeout(
        DEADLINE,
        GenerationResponse::send_at(
            &fixture.url,
            &client(),
            TOKEN,
            json!({"parameters": {"n_samples": samples}}),
            stream,
            Arc::new(|_| {}),
        ),
    )
    .await
    .unwrap();
    fixture.finish(stream, samples).await;
    result
}

fn png(color: u8) -> Vec<u8> {
    let mut bytes = Cursor::new(Vec::new());
    ImageBuffer::from_pixel(8, 8, Rgba([color, 0, 0, 255]))
        .write_to(&mut bytes, ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}

fn zip(images: &[&[u8]], method: CompressionMethod) -> Vec<u8> {
    let mut out = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(method);
    for (index, bytes) in images.iter().enumerate() {
        out.start_file(format!("{index}.png"), options).unwrap();
        out.write_all(bytes).unwrap();
    }
    out.finish().unwrap().into_inner()
}

fn frame(index: u32, image: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    rmpv::encode::write_value(
        &mut bytes,
        &Msg::Map(vec![
            (Msg::from("type"), Msg::from("final")),
            (Msg::from("samp_ix"), Msg::from(index)),
            (Msg::from("image"), Msg::Binary(image.to_vec())),
        ]),
    )
    .unwrap();
    let mut framed = (bytes.len() as u32).to_be_bytes().to_vec();
    framed.extend(bytes);
    framed
}

#[tokio::test]
async fn zip_keeps_all_verified_entries_when_later_bytes_never_arrive() {
    let (a, b, c) = (png(10), png(20), png(30));
    for method in [CompressionMethod::Stored, CompressionMethod::Deflated] {
        let mut body = zip(&[&a, &b, &c], method);
        let mut archive = zip::ZipArchive::new(Cursor::new(&body)).unwrap();
        let cut = archive.by_index(2).unwrap().data_start() as usize + 3;
        body.truncate(cut);
        let got = generate(body, End::Stall, false, 3).await.unwrap();
        assert!(got.interrupted);
        assert_eq!(got.artifact.images, [&a[..], &b[..]]);
    }
}

#[tokio::test]
async fn stream_keeps_only_complete_finals_in_index_order() {
    let (a, b, c) = (png(1), png(2), png(3));
    let mut body = frame(2, &c);
    body.extend(frame(0, &a));
    let missing = frame(1, &b);
    body.extend_from_slice(&missing[..missing.len() - 1]);
    for end in [End::Complete, End::Disconnect] {
        let got = generate(body.clone(), end, true, 3).await.unwrap();
        assert!(got.interrupted);
        assert_eq!(got.artifact.images, [&a[..], &c[..]]);
    }
}

#[tokio::test]
async fn stream_does_not_accept_an_invalid_final_duplicate_or_oversized_frame() {
    let image = png(1);
    let bad_frames = [
        frame(1, b"\x89PNG\r\n\x1a\ninvalid"),
        frame(0, &image),
        (64_u32 * 1024 * 1024 + 1).to_be_bytes().to_vec(),
    ];
    for bad in bad_frames {
        let mut body = frame(0, &image);
        body.extend(bad);
        assert!(matches!(
            generate(body, End::Disconnect, true, 2).await,
            Err(StudioError::MaybeProcessed(_))
        ));
    }
}

#[tokio::test]
async fn interrupted_zip_does_not_salvage_past_bad_crc_or_oversized_entries() {
    let image = png(9);
    let full = zip(&[&image, &image], CompressionMethod::Stored);
    let (local, end) = {
        let mut archive = zip::ZipArchive::new(Cursor::new(&full)).unwrap();
        let bad = archive.by_index(1).unwrap();
        (
            bad.header_start() as usize,
            (bad.data_start() + bad.compressed_size()) as usize,
        )
    };
    let mut crc = full[..end].to_vec();
    crc[local + 14] ^= 1;
    let mut size = full[..end].to_vec();
    size[local + 22..local + 26].copy_from_slice(&(64_u32 * 1024 * 1024 + 1).to_le_bytes());
    for body in [crc, size] {
        assert!(matches!(
            generate(body, End::Disconnect, false, 2).await,
            Err(StudioError::MaybeProcessed(_))
        ));
    }
}

struct LoopbackGateway {
    url: String,
    client: reqwest::Client,
}

#[async_trait::async_trait]
impl NovelAiGateway for LoopbackGateway {
    async fn fetch_account_state(&self, _: &str) -> StudioResult<AccountState> {
        Ok(AccountState::default())
    }

    async fn generate_image_with_status(
        &self,
        token: &str,
        request: Value,
        stream: bool,
        preview: PreviewCallback,
    ) -> StudioResult<GenerationResponse> {
        GenerationResponse::send_at(&self.url, &self.client, token, request, stream, preview).await
    }
}

async fn queue_response(
    body: Vec<u8>,
    end: End,
    stream: bool,
    samples: u8,
    expected: Option<(&[u8], &str)>,
) {
    let fixture = Fixture::start(body, end).await;
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("archive");
    let core = StudioCore::new(
        StudioDb::open(dir.path().join("studio.sqlite")).unwrap(),
        Arc::new(MemoryCredentialVault::default()),
        Arc::new(LoopbackGateway {
            url: fixture.url.clone(),
            client: client(),
        }),
    )
    .unwrap()
    .with_default_archive_dir(archive.clone());
    core.save_api_token(TOKEN).unwrap();
    core.update_settings(StudioSettings {
        request_interval_ms: 0,
        stream_previews: stream,
        ..core.settings()
    })
    .unwrap();
    let recipe = GenerationRecipe {
        n_samples: samples.into(),
        ..Default::default()
    };
    let batch = if expected.is_some() { 2 } else { 1 };
    let quote = core.estimate_generation_cost(&recipe, batch).unwrap();
    assert!(quote.total_anlas > 0);
    core.enqueue_generation(recipe, batch, quote.allow_paid_spend_token)
        .unwrap();
    timeout(DEADLINE, core.wait_for_queue_idle()).await.unwrap();
    let queue = core.list_queue().unwrap();
    if let Some((image, message)) = expected {
        assert_eq!(queue[0].status, QueueStatus::Completed);
        assert_eq!(queue[0].archived_image_ids.len(), 1);
        assert!(queue[0].error.as_ref().unwrap().contains(message));
        assert_eq!(queue[1].status, QueueStatus::Paused);
        let files = fs::read_dir(&archive)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(fs::read(files[0].path()).unwrap(), image);
        assert!(core.retry_queue_item(&queue[0].id, None).is_err());
    } else {
        assert_eq!(queue[0].status, QueueStatus::MaybeProcessed);
        assert!(queue[0].archived_image_ids.is_empty());
    }
    fixture.finish(stream, samples.into()).await;
}

#[tokio::test]
async fn paid_queue_archives_partial_zip_and_stream_with_warning_and_no_resend() {
    let image = png(32);
    queue_response(
        zip(&[&image], CompressionMethod::Deflated),
        End::Complete,
        false,
        2,
        Some((&image, "数量")),
    )
    .await;
    queue_response(
        frame(0, &image),
        End::Disconnect,
        true,
        2,
        Some((&image, "数量")),
    )
    .await;
    queue_response(
        frame(0, &image),
        End::Stall,
        true,
        1,
        Some((&image, "中断")),
    )
    .await;
}

#[tokio::test]
async fn paid_queue_with_no_complete_image_stays_ambiguous_without_retry() {
    let mut body = frame(0, &png(7));
    body.pop();
    queue_response(body, End::Disconnect, true, 2, None).await;
}
