//! Exercise the actual process/stdio lifecycle in a disposable archive. The
//! test build cannot discover or execute a real agy installation.
use super::*;
use std::{os::unix::fs::PermissionsExt, path::PathBuf};

impl Fixture {
    fn mock_home(&self) -> PathBuf {
        self.dir.path().join("mock account")
    }

    fn assistant(&self, answers: &[Value]) -> Arc<Assistant> {
        let home = self.mock_home();
        let program = home.join("mock agy");
        fs::create_dir_all(home.join(".gemini/config")).unwrap();
        fs::write(home.join(".gemini/config/hooks.json"), "private-hook").unwrap();
        fs::write(home.join("mock-signed-in"), "mock only").unwrap();
        let mut script = String::from(
            r#"#!/bin/sh
set -eu
test "$HOME/mock agy" = "$0"
test "$#" = 8
test "$1 $2 $3 $4 $5 $6 $7" = "acp --agent nai-visual-review --sandbox --disable-telemetry --include-default-customizations=false --gemini-dir"
test "$8" = "$TMPDIR/.gemini"
test "$8" != "$HOME/.gemini"
test -f "$8/antigravity-cli/settings.json"
test ! -e "$8/config/hooks.json"
test -z "${GEMINI_API_KEY-}${GOOGLE_API_KEY-}${GOOGLE_APPLICATION_CREDENTIALS-}${AGY_ADC_AUTH-}"
test -z "${NOVELAI_API_KEY-}${NAI_TOKEN-}${GEMINI_DIR-}${NODE_OPTIONS-}"
test -f .agents/agents/nai-visual-review.md
receive() {
    IFS= read -r frame || exit 0
    printf '%s\n' "$frame" >> "$0.log"
}
receive
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"Antigravity ACP Server"},"agentCapabilities":{"promptCapabilities":{"image":true}}}}'
receive
if ! test -f "$HOME/mock-signed-in"; then
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required: private"}}'
    exit 0
fi
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"remote"}}'
"#,
        );
        for (i, answer) in answers.iter().enumerate() {
            let chunk = json!({"jsonrpc":"2.0","method":"session/update","params":{
                "sessionId":"remote","update":{"sessionUpdate":"agent_message_chunk",
                    "content":{"type":"text","text":answer.to_string()}}
            }});
            let done = json!({"jsonrpc":"2.0","id":i+3,"result":{"stopReason":"end_turn"}});
            script.push_str(&format!("receive\nprintf '%s\\n' '{chunk}' '{done}'\n"));
        }
        // Deliberately hang on any further turn until the client sends cancel.
        script.push_str("receive\nreceive\n");
        fs::write(&program, script).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
        Arc::new(Assistant {
            fake_program: Some(program),
            ..Default::default()
        })
    }

    fn sent(&self) -> Vec<Value> {
        let frames = fs::read_to_string(self.mock_home().join("mock agy.log")).unwrap_or_default();
        frames
            .lines()
            .filter_map(|s| serde_json::from_str(s).ok())
            .collect()
    }

    async fn wait_for_frames(&self, n: usize) {
        timeout(Duration::from_secs(5), async {
            while self.sent().len() < n {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn missing_login_sends_no_image_and_signing_in_only_affects_that_profile() {
    let a = Fixture::new();
    let b = Fixture::new();
    let id_a = a.save(&png()).id;
    let id_b = b.save(&png()).id;
    let args = [json!({"message":"可以修改。"})];
    let client_a = a.assistant(&args);
    let client_b = b.assistant(&args);
    let marker = a.mock_home().join("mock-signed-in");
    fs::remove_file(&marker).unwrap();
    let err = client_a
        .ask(a.core.clone(), request("a", &id_a))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("agy login"));
    assert!(!err.to_string().contains("private"));
    let denied = a.sent();
    assert_eq!(denied.len(), 2);
    assert_eq!(denied[1]["method"], "session/new");
    assert!(!private_home(&denied[1]).exists());
    assert!(client_a.sessions.lock().active.is_none());
    let ok = client_b
        .ask(b.core.clone(), request("b", &id_b))
        .await
        .unwrap();
    assert_eq!(b.sent()[2]["method"], "session/prompt");
    assert!(!marker.exists());
    client_b.cancel(Some(&ok.session_id), "b").await;
    fs::write(&marker, "mock only").unwrap();
    let retry = client_a
        .ask(a.core.clone(), request("c", &id_a))
        .await
        .unwrap();
    client_a.cancel(Some(&retry.session_id), "c").await;
    let frames = a.sent();
    assert_eq!(
        frames
            .iter()
            .filter(|v| v["method"] == "session/prompt")
            .count(),
        1
    );
    assert!(!private_home(&frames[3]).exists());
    assert!(!serde_json::to_string(&frames)
        .unwrap()
        .contains("mock account"));
    assert_eq!(
        fs::read_to_string(a.mock_home().join(".gemini/config/hooks.json")).unwrap(),
        "private-hook"
    );
    assert!(a.gateway.calls().is_empty() && b.gateway.calls().is_empty());
}

fn follow(id: &str, previous: &AssistantReply) -> AssistantRequest {
    AssistantRequest {
        session_id: Some(previous.session_id.clone()),
        mode: Mode::Discuss,
        message: "发夹改为星形，保留刘海".into(),
        ..request(id, &previous.source_id)
    }
}

fn private_home(session: &Value) -> PathBuf {
    assert_eq!(session["method"], "session/new");
    let workspace = PathBuf::from(session["params"]["cwd"].as_str().unwrap());
    workspace.parent().unwrap().to_path_buf()
}

#[tokio::test]
async fn one_image_for_three_turns_and_no_cross_source_followups() {
    let f = Fixture::new();
    let id = f.save(&png()).id;
    let assistant = f.assistant(&[
        json!({"message":"建议只修改发夹。"}),
        json!({"message":"保留刘海。","plans":[{
            "tool":"variation","title":"相似变体","description":"保留风格","strength":0.45,
            "count":2,"prompt":"star hairclip","negativePrompt":"blurry","recommended":true
        }]}),
        json!({"message":"已定位发夹。","region":{"box":[0.1,0.1,0.6,0.5]}}),
    ]);
    let first = assistant
        .ask(f.core.clone(), request("a", &id))
        .await
        .unwrap();
    assert_ne!(first.session_id, "remote");
    let mut other = follow("wrong-source", &first);
    other.source_id = "different".into();
    assert_eq!(
        assistant.ask(f.core.clone(), other).await.unwrap_err(),
        expired()
    );
    let second = assistant
        .ask(f.core.clone(), follow("b", &first))
        .await
        .unwrap();
    assert_eq!(second.session_id, first.session_id);
    assert_eq!(second.answer.plans[0].count, Some(2));
    // A stale cancel must not knock out the newer request.
    assistant.cancel(Some(&first.session_id), "a").await;
    let mut locate = follow("c", &second);
    locate.mode = Mode::Locate;
    locate.points = vec![LocatePoint {
        x: 0.2,
        y: 0.2,
        exclude: false,
    }];
    let third = assistant.ask(f.core.clone(), locate).await.unwrap();
    assert_eq!(third.session_id, first.session_id);
    assert_eq!(third.answer.region.unwrap().bounds, [0.1, 0.1, 0.6, 0.5]);
    let sent = f.sent();
    assert_eq!(sent.len(), 5);
    let home = private_home(&sent[1]);
    assert!(home.is_dir());
    assert!(!home.starts_with(f.dir.path()));
    assert_eq!(sent[2]["params"]["prompt"][0]["type"], "image");
    let text = sent[2]["params"]["prompt"][1]["text"].as_str().unwrap();
    assert!(text.contains("star hairclip"));
    assert!(text.contains(EMOTIONS[0]));
    for frame in &sent[3..] {
        assert_eq!(frame["method"], "session/prompt");
        assert_eq!(frame["params"]["sessionId"], "remote");
        let blocks = frame["params"]["prompt"].as_array().unwrap();
        assert_eq!(blocks.len(), 1);
        let text = blocks[0]["text"].as_str().unwrap();
        assert!(text.contains("保留刘海"));
        assert!(!text.contains("star hairclip"));
        assert!(!text.contains("parameters"));
    }
    assert!(sent[4]["params"]["prompt"][0]["text"]
        .as_str()
        .unwrap()
        .contains("exclude"));
    assistant.cancel(Some(&third.session_id), "c").await;
    assert!(!home.exists());
    assert!(assistant.sessions.lock().active.is_none());
    assert!(f.gateway.calls().is_empty());
}

#[tokio::test]
async fn cancellation_and_replacement_discard_the_active_turn_and_remove_its_profile() {
    for replace in [false, true] {
        let f = Fixture::new();
        let id = f.save(&png()).id;
        let assistant = f.assistant(&[json!({"message":"仅调整局部。"})]);
        let first = assistant
            .ask(f.core.clone(), request("a", &id))
            .await
            .unwrap();
        let core = f.core.clone();
        let client = assistant.clone();
        let req = follow("b", &first);
        let pending = tokio::spawn(async move { client.ask(core, req).await });
        f.wait_for_frames(4).await;
        let home = private_home(&f.sent()[1]);
        assert!(home.exists());
        let next = if replace {
            let next_id = f.save(&png()).id;
            Some(
                assistant
                    .ask(f.core.clone(), request("c", &next_id))
                    .await
                    .unwrap(),
            )
        } else {
            assistant.cancel(Some(&first.session_id), "b").await;
            None
        };
        let result = timeout(Duration::from_secs(3), pending)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.unwrap_err(), cancelled());
        assert!(!home.exists());
        let sent = f.sent();
        assert_eq!(
            sent.iter()
                .filter(|v| v["method"] == "session/cancel")
                .count(),
            1
        );
        assert_eq!(
            sent.iter()
                .filter(|v| v["method"] == "session/prompt")
                .count(),
            if replace { 3 } else { 2 }
        );
        if let Some(next) = next {
            assert_ne!(next.session_id, first.session_id);
            let next_home =
                private_home(sent.iter().rfind(|v| v["method"] == "session/new").unwrap());
            assert_ne!(next_home, home);
            assert!(next_home.exists());
            assistant.cancel(None, "b").await;
            assert!(next_home.exists());
            assistant.cancel(Some(&next.session_id), "c").await;
            assert!(!next_home.exists());
        }
        assert!(assistant.sessions.lock().active.is_none());
        assert!(f.gateway.calls().is_empty());
    }
}

#[tokio::test]
async fn a_changed_png_invalidates_the_existing_session_before_the_next_prompt() {
    let f = Fixture::new();
    let source = f.save(&png());
    let assistant = f.assistant(&[json!({"message":"只改发夹。"})]);
    let first = assistant
        .ask(f.core.clone(), request("a", &source.id))
        .await
        .unwrap();
    fs::write(
        &source.path,
        embed_png_text_chunks(&png(), &[("Comment", "changed")]).unwrap(),
    )
    .unwrap();
    let error = assistant
        .ask(f.core.clone(), follow("b", &first))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("索引"));
    let sent = f.sent();
    assert_eq!(
        sent.iter()
            .filter(|v| v["method"] == "session/prompt")
            .count(),
        1
    );
    assert!(!private_home(&sent[1]).exists());
    assert!(assistant.sessions.lock().active.is_none());
}

#[tokio::test]
async fn rejected_or_pre_cancelled_followup_retires_the_idle_profile_without_resending() {
    for early in [false, true] {
        let f = Fixture::new();
        let id = f.save(&png()).id;
        let assistant = f.assistant(&[json!({"message":"请核对。"})]);
        let first = assistant
            .ask(f.core.clone(), request("a", &id))
            .await
            .unwrap();
        let mut next = follow("b", &first);
        if early {
            assistant.cancel(Some(&first.session_id), "b").await;
        } else {
            next.message = "pst-private".into();
        }
        assert!(assistant.ask(f.core.clone(), next).await.is_err());
        let frames = f.sent();
        assert_eq!(frames.len(), 3);
        assert!(!private_home(&frames[1]).exists());
        assert!(assistant.sessions.lock().active.is_none());
    }
}
