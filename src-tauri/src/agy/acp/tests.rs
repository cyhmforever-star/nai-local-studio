use super::*;
use std::{collections::HashMap, io::Cursor};

type Mock = Peer<Cursor<Vec<u8>>, Vec<u8>>;

fn peer(frames: &[Value]) -> Mock {
    let mut bytes = Vec::new();
    for frame in frames {
        serde_json::to_writer(&mut bytes, frame).unwrap();
        bytes.push(b'\n');
    }
    Peer::new(Cursor::new(bytes), vec![])
}

fn sent(peer: &Mock) -> Vec<Value> {
    serde_json::Deserializer::from_slice(&peer.writer)
        .into_iter::<Value>()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

fn hello(image: bool) -> Value {
    json!({"jsonrpc":"2.0","id":1,"result":{
        "protocolVersion":1,"agentInfo":{"name":"Antigravity ACP Server"},
        "agentCapabilities":{"promptCapabilities":{"image":image}}
    }})
}

fn update(session: &str, kind: &str, text: &str) -> Value {
    json!({"jsonrpc":"2.0","method":"session/update","params":{
        "sessionId":session,"update":{"sessionUpdate":kind,"content":{"type":"text","text":text}}
    }})
}

#[test]
fn windows_uses_the_official_install_location_even_if_local_app_data_is_missing() {
    let user = PathBuf::from("test profile");
    let fallback = user.join("AppData/Local/agy/bin/agy.exe");
    assert_eq!(
        windows_candidates(None, Some(user.clone())),
        [None, Some(fallback.clone())],
    );
    assert_eq!(
        windows_candidates(Some(PathBuf::from("local data")), Some(user)),
        [
            Some(PathBuf::from("local data/agy/bin/agy.exe")),
            Some(fallback)
        ],
    );
    assert_eq!(windows_candidates(None, None), [None, None]);
}

#[test]
fn process_is_scoped_to_a_clean_profile_without_api_key_or_tool_access() {
    let account = tempfile::Builder::new()
        .prefix("test account ")
        .tempdir()
        .unwrap();
    let a = Profile::create().unwrap();
    let b = Profile::create().unwrap();
    assert_ne!(a.root.path(), b.root.path());
    let command = a
        .command(Path::new("fixture-only"), account.path())
        .unwrap();
    let command = command.as_std();
    assert_eq!(command.get_current_dir(), Some(a.workspace.as_path()));
    let args = command.get_args().collect::<Vec<_>>();
    assert_eq!(
        &args[..7],
        [
            "acp",
            "--agent",
            NAME,
            "--sandbox",
            "--disable-telemetry",
            "--include-default-customizations=false",
            "--gemini-dir"
        ]
    );
    assert_eq!(args.len(), 8);
    assert_eq!(args[7], a.root.path().join(".gemini").as_os_str());
    assert!(a.gemini.is_absolute());
    assert!(!a.gemini.starts_with(&a.workspace));
    assert!(!a.gemini.starts_with(account.path()));
    assert_ne!(a.gemini, b.gemini);
    assert!(!fs::symlink_metadata(&a.gemini).unwrap().is_symlink());
    let env: HashMap<_, _> = command
        .get_envs()
        .map(|(k, v)| (k.to_str().unwrap(), v))
        .collect();
    let (home, alternate) = if cfg!(windows) {
        ("USERPROFILE", "HOME")
    } else {
        ("HOME", "USERPROFILE")
    };
    assert_eq!(env[home], Some(account.path().as_os_str()));
    assert!(!env.contains_key(alternate));
    for key in [
        "APPDATA",
        "LOCALAPPDATA",
        "TMPDIR",
        "TEMP",
        "TMP",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
    ] {
        assert_eq!(env[key], Some(a.root.path().as_os_str()));
    }
    for key in [
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "CLOUDSDK_CONFIG",
        "GEMINI_CLI_HOME",
        "GEMINI_DIR",
        "AGY_ADC_AUTH",
        "AGY_CLI_SETTINGS",
        "NOVELAI_API_KEY",
        "NAI_TOKEN",
        "NODE_OPTIONS",
    ] {
        assert!(!env.contains_key(key));
    }
    let settings: Value = serde_json::from_slice(
        &fs::read(a.root.path().join(".gemini/antigravity-cli/settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["useG1Credits"], false);
    assert_eq!(settings["modelProvider"], "");
    assert_eq!(settings["agentMode"], "");
    assert_eq!(settings["allowNonWorkspaceAccess"], false);
    assert_eq!(settings["trustedWorkspaces"], json!([a.workspace]));
    assert_eq!(settings["historySize"], 0);
    assert_eq!(settings["toolPermission"], "strict");
    for rule in [
        "command(*)",
        "read_file(*)",
        "write_file(*)",
        "mcp(*)",
        "unsandboxed(*)",
        "read_url(*)",
        "execute_url(*)",
    ] {
        assert!(settings["permissions"]["deny"]
            .as_array()
            .unwrap()
            .contains(&json!(rule)));
    }
    let agent = fs::read_to_string(a.workspace.join(format!(".agents/agents/{NAME}.md"))).unwrap();
    assert!(agent.contains("excludeDefaultComponents: true"));
    assert!(agent.contains("commandExecutionPolicy: \"off\""));
    assert!(agent.contains("tools: []"));
    assert!(agent.contains("mcpServers: []"));
    let root = a.root.path().to_path_buf();
    drop(a);
    assert!(!root.exists());
    assert!(account.path().is_dir());
    assert_eq!(fs::read_dir(account.path()).unwrap().count(), 0);
}

#[test]
fn an_invalid_or_temporary_login_home_fails_before_process_launch() {
    let profile = Profile::create().unwrap();
    for path in [Path::new(""), Path::new("relative"), profile.root.path()] {
        assert!(profile.command(Path::new("fixture-only"), path).is_err());
    }
}

#[tokio::test]
async fn capability_and_identity_checks_precede_session_creation_or_attachments() {
    let mut impersonator = hello(true);
    impersonator["result"]["agentInfo"]["name"] = "other-agent".into();
    let mut unknown = hello(true);
    unknown["result"]["agentCapabilities"] = json!({});
    let mut incompatible = hello(true);
    incompatible["result"]["protocolVersion"] = 2.into();
    for reply in [hello(false), unknown, impersonator, incompatible] {
        let mut p = peer(&[reply]);
        assert!(p.initialize(Path::new("workspace")).await.is_err());
        let messages = sent(&p);
        assert_eq!(messages.len(), 1);
        let init = &messages[0];
        assert_eq!(init["method"], "initialize");
        assert_eq!(init["params"]["protocolVersion"], 1);
        assert_eq!(
            init["params"]["clientCapabilities"],
            json!({"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false})
        );
    }
}

#[tokio::test]
async fn only_current_session_answer_text_survives_streaming_and_cancellation() {
    let mut p = peer(&[
        hello(true),
        json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"mock","modes":{"currentModeId":"auto"}}}),
        json!({"jsonrpc":"2.0","id":3,"result":{}}),
        update("old", "agent_message_chunk", "old reply"),
        update("mock", "agent_thought_chunk", "private"),
        update("mock", "user_message_chunk", "user echo"),
        update("mock", "agent_message_chunk", "只改"),
        json!({"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}),
        update("mock", "agent_message_chunk", "发夹"),
        json!({"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}),
    ]);
    p.initialize(Path::new("workspace")).await.unwrap();
    assert_eq!(
        p.prompt(vec![json!({"type":"text","text":"定位"})])
            .await
            .unwrap(),
        "只改发夹"
    );
    p.cancel().await.unwrap();
    let messages = sent(&p);
    assert_eq!(
        messages[1]["params"],
        json!({"cwd":"workspace","mcpServers":[]})
    );
    assert_eq!(messages[2]["method"], "session/set_mode");
    assert_eq!(messages[2]["params"]["modeId"], "default");
    assert_eq!(messages[3]["params"]["sessionId"], "mock");
    assert_eq!(
        messages[4],
        json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"mock"}})
    );
}

#[tokio::test]
async fn permissions_files_terminals_and_external_tools_are_never_granted() {
    for method in [
        "session/request_permission",
        "fs/read_text_file",
        "fs/write_text_file",
        "terminal/create",
        "_extension",
    ] {
        let mut p = peer(&[
            json!({"jsonrpc":"2.0","id":"tool-1","method":method,"params":{"path":"/never-read"}}),
        ]);
        let err = p.prompt(vec![]).await.unwrap_err();
        assert_eq!(err, refused());
        let messages = sent(&p);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["id"], "tool-1");
        if method == "session/request_permission" {
            assert_eq!(
                messages[1]["result"],
                json!({"outcome":{"outcome":"cancelled"}})
            );
        } else {
            assert_eq!(messages[1]["error"]["code"], -32601);
        }
        assert!(!messages[1].to_string().contains("never-read"));
    }
    for kind in [
        "tool_call",
        "tool_call_update",
        "subagent_update",
        "session_message",
    ] {
        let mut p = peer(&[update("mock", kind, "private")]);
        assert_eq!(p.prompt(vec![]).await.unwrap_err(), refused());
    }
}

#[tokio::test]
async fn authentication_quota_truncation_and_disconnect_fail_once_without_reflecting_errors() {
    for (code, message, expected) in [
        (-32000, "secret", "登录"),
        (-32002, "secret", "重新分析"),
        (429, "secret", "额度"),
        (-32603, "resource_exhausted secret", "额度"),
        (-32603, "unsupported image secret", "图片"),
        (-32603, "secret", "连接"),
    ] {
        let mut p =
            peer(&[json!({"jsonrpc":"2.0","id":1,"error":{"code":code,"message":message}})]);
        let err = p.prompt(vec![]).await.unwrap_err().to_string();
        assert!(err.contains(expected), "{err}");
        assert!(!err.contains("secret"));
        assert_eq!(sent(&p).len(), 1);
    }
    for reason in ["cancelled", "refusal", "max_tokens", "unknown"] {
        let mut p = peer(&[
            update("", "agent_message_chunk", "incomplete"),
            json!({"jsonrpc":"2.0","id":1,"result":{"stopReason":reason}}),
        ]);
        assert!(p.prompt(vec![]).await.is_err());
    }
    let mut p = peer(&[update("", "agent_message_chunk", "orphan")]);
    assert_eq!(p.prompt(vec![]).await.unwrap_err(), disconnected());
    assert_eq!(sent(&p).len(), 1);
}

#[tokio::test]
async fn process_output_is_bounded_even_without_a_newline() {
    let mut p = peer(&[update(
        "",
        "agent_message_chunk",
        &"A".repeat(MAX_REPLY + 1),
    )]);
    assert_eq!(p.prompt(vec![]).await.unwrap_err(), unsupported());
    let mut p = Peer::new(Cursor::new(vec![b'X'; MAX_FRAME as usize + 100]), vec![]);
    assert_eq!(p.prompt(vec![]).await.unwrap_err(), unsupported());
}

#[tokio::test]
async fn a_large_inline_image_allows_its_own_echo_but_not_oversize_other_frames() {
    let block =
        json!({"type":"image", "mimeType":"image/png", "data":"A".repeat(MAX_FRAME as usize + 4)});
    let echo = json!({"jsonrpc":"2.0","method":"session/update","params":{
        "sessionId":"","update":{"sessionUpdate":"user_message_chunk","content":block}
    }});
    let mut p = peer(&[
        echo.clone(),
        update("", "agent_message_chunk", "收到图片"),
        json!({"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}),
    ]);
    assert_eq!(p.prompt(vec![block.clone()]).await.unwrap(), "收到图片");
    let mut p = peer(&[echo.clone(), echo.clone()]);
    assert_eq!(
        p.prompt(vec![block.clone()]).await.unwrap_err(),
        unsupported()
    );
    let mut unrelated = echo;
    unrelated["params"]["sessionId"] = "stale".into();
    let mut p = peer(&[unrelated]);
    assert_eq!(p.prompt(vec![block]).await.unwrap_err(), unsupported());
}
