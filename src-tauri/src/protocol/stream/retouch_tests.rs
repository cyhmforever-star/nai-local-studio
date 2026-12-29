use super::*;
use crate::{protocol::stream::verify_png_with_limit, StudioError};
use image::{ImageFormat, Rgba, RgbaImage};
use serde_json::{json, Value};
use std::{io::Write, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    time::timeout,
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const FIXTURE: &str = "pst-fixture-http";

fn png(value: u8) -> Vec<u8> {
    let mut buffer = Cursor::new(Vec::new());
    RgbaImage::from_pixel(11, 7, Rgba([value, 20, 220, 120]))
        .write_to(&mut buffer, ImageFormat::Png)
        .unwrap();
    buffer.into_inner()
}

fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for &(name, data) in files {
        writer.start_file(name, options).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

async fn post(
    endpoint: RetouchEndpoint,
    expected: &'static str,
    status: u16,
    data: Vec<u8>,
    incomplete: bool,
) -> StudioResult<RetouchResponse> {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}/ai", listener.local_addr().unwrap());
    let body = json!({"image": "fixture", "prompt": "post once"});
    let expected_body = body.clone();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut input = BufReader::new(&mut socket);
        let mut first = String::new();
        input.read_line(&mut first).await.unwrap();
        assert_eq!(first.trim(), format!("POST /ai/{expected} HTTP/1.1"));
        let mut headers = std::collections::HashMap::new();
        loop {
            let mut header = String::new();
            assert_ne!(input.read_line(&mut header).await.unwrap(), 0);
            if header == "\r\n" {
                break;
            }
            let (key, value) = header.split_once(':').unwrap();
            headers.insert(key.to_ascii_lowercase(), value.trim().to_owned());
        }
        assert_eq!(headers["accept"], "application/zip");
        assert_eq!(headers["authorization"], format!("Bearer {FIXTURE}"));
        assert_eq!(headers["content-type"], "application/json");
        let correlation = &headers["x-correlation-id"];
        assert_eq!(correlation.len(), 6);
        assert!(correlation.bytes().all(|b| b.is_ascii_alphanumeric()));
        assert!(headers["x-initiated-at"].parse::<i64>().unwrap() > 0);
        let mut payload = vec![0; headers["content-length"].parse::<usize>().unwrap()];
        input.read_exact(&mut payload).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&payload).unwrap(),
            expected_body
        );
        let length = data.len() + usize::from(incomplete);
        let response = format!(
            "HTTP/1.1 {status} Fixture\r\nConnection: close\r\nContent-Length: {length}\r\n\r\n"
        );
        socket.write_all(response.as_bytes()).await.unwrap();
        socket.write_all(&data).await.unwrap();
        let _ = socket.shutdown().await;
        listener
    });
    let client = Client::builder()
        .no_proxy()
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let result = timeout(
        Duration::from_secs(5),
        RetouchResponse::send_at(&root, &client, FIXTURE, RetouchRequest { endpoint, body }),
    )
    .await
    .unwrap();
    let listener = server.await.unwrap();
    assert!(
        timeout(Duration::from_millis(25), listener.accept())
            .await
            .is_err(),
        "unexpected second billable POST"
    );
    result
}

#[tokio::test]
async fn every_route_is_an_individual_post_and_names_determine_roles() {
    let (a, b, c) = (png(1), png(2), png(3));
    let response = post(
        RetouchEndpoint::Augment,
        "augment-image",
        201,
        zip(&[
            ("a/BLEND.PNG", &a),
            ("metadata.txt", b"ignore"),
            ("generated.png", &b),
            ("masked.png", &c),
        ]),
        false,
    )
    .await
    .unwrap();
    assert_eq!(response.roles, ["融合", "生成补全", "原图抠像"]);
    assert_eq!(response.artifact.images, [&a[..], &b[..], &c[..]]);
    assert!(!response.interrupted);
    let pair = post(
        RetouchEndpoint::Augment,
        "augment-image",
        200,
        zip(&[("draft.png", &b), ("image.png", &a)]),
        false,
    )
    .await
    .unwrap();
    assert_eq!(pair.roles, ["草稿", "成图"]);
    assert_eq!(pair.artifact.images, [&b[..], &a[..]]);
    for (endpoint, path) in [
        (RetouchEndpoint::Generate, "generate-image"),
        (RetouchEndpoint::Upscale, "upscale"),
    ] {
        let one = post(
            endpoint,
            path,
            200,
            zip(&[("../../private-name.png", &a)]),
            false,
        )
        .await
        .unwrap();
        assert_eq!(one.roles, ["结果 1"]);
        assert_eq!(one.artifact.images, [&a[..]]);
    }
}

#[tokio::test]
async fn disconnect_saves_only_complete_verified_named_members_without_retry() {
    let (first, second) = (png(10), png(20));
    let mut raw = zip(&[("draft.png", &first), ("image.png", &second)]);
    let cut = {
        let mut zip = ZipArchive::new(Cursor::new(&raw)).unwrap();
        let entry = zip.by_index(1).unwrap();
        entry.data_start() as usize + 2
    };
    raw.truncate(cut);
    let result = post(RetouchEndpoint::Augment, "augment-image", 200, raw, true)
        .await
        .unwrap();
    assert!(result.interrupted);
    assert_eq!(result.roles, ["草稿"]);
    assert_eq!(result.artifact.images, [first]);
}

#[test]
fn corrupted_png_or_crc_never_enters_history_but_valid_siblings_survive() {
    let (first, last) = (png(10), png(20));
    let mut raw = zip(&[("a.png", &first), ("b.png", b"broken"), ("c.png", &last)]);
    let response = decode(&raw, false, false).unwrap();
    assert!(response.interrupted);
    assert_eq!(response.artifact.images, [&first[..], &last[..]]);
    let offset = {
        let mut archive = ZipArchive::new(Cursor::new(&raw)).unwrap();
        let entry = archive.by_index(0).unwrap();
        entry.data_start() as usize
    };
    raw[offset] ^= 0xff;
    let response = decode(&raw, false, false).unwrap();
    assert!(response.interrupted);
    assert_eq!(response.artifact.images, [last]);
    for invalid in [
        vec![],
        zip(&[("a.png", b"broken")]),
        zip(&[("data.txt", b"text")]),
    ] {
        assert!(matches!(
            decode(&invalid, false, false),
            Err(StudioError::MaybeProcessed(_))
        ));
    }
}

#[test]
fn rejected_size_cannot_hide_a_complete_sibling_and_the_image_count_stays_bounded() {
    let (first, last) = (png(5), png(6));
    let mut raw = zip(&[("a.png", &first), ("b.png", &last)]);
    let central = raw.windows(4).position(|b| b == b"PK\x01\x02").unwrap();
    // A complete central directory with an oversized first entry.
    raw[central + 24..central + 28].copy_from_slice(&(MAX_RESPONSE as u32 + 1).to_le_bytes());
    let result = decode(&raw, false, false).unwrap();
    assert!(result.interrupted);
    assert_eq!(result.artifact.images, [&last[..]]);

    let names = (0..=MAX_IMAGES)
        .map(|i| format!("result-{i}.png"))
        .collect::<Vec<_>>();
    let entries = names
        .iter()
        .map(|n| (n.as_str(), &last[..]))
        .collect::<Vec<_>>();
    let result = decode(&zip(&entries), false, false).unwrap();
    assert!(result.interrupted);
    assert_eq!(result.roles.len(), MAX_IMAGES);
    assert_eq!(result.artifact.images.len(), MAX_IMAGES);
}

#[test]
fn packed_output_must_fit_the_expanded_rgba_budget() {
    // Bound test with a tiny limit to exercise the same condition without
    // actually allocating an oversized image in a regression run.
    let mut raw = Vec::new();
    {
        let mut writer = png::Encoder::new(&mut raw, 8, 1);
        writer.set_color(png::ColorType::Grayscale);
        writer.set_depth(png::BitDepth::One);
        writer
            .write_header()
            .unwrap()
            .write_image_data(&[0x55])
            .unwrap();
    }
    assert!(verify_png_with_limit(&raw, 31).is_err());
    verify_png_with_limit(&raw, 32).unwrap();
}

#[tokio::test]
async fn unverified_result_or_server_error_is_ambiguous_and_never_exposes_the_body() {
    for status in [200, 408, 500, 502, 504] {
        let error = post(
            RetouchEndpoint::Upscale,
            "upscale",
            status,
            b"private response".to_vec(),
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(error, StudioError::MaybeProcessed(_)));
        assert!(!error.to_string().contains("private response"));
        assert!(!error.to_string().contains(FIXTURE));
    }
    for (status, expected) in [
        (401, StudioError::Unauthorized),
        (403, StudioError::Unauthorized),
        (402, StudioError::InsufficientAnlas),
        (404, StudioError::HttpStatus(404)),
        (429, StudioError::RateLimited),
    ] {
        assert_eq!(
            post(
                RetouchEndpoint::Augment,
                "augment-image",
                status,
                vec![],
                false
            )
            .await,
            Err(expected)
        );
    }
}
