//! Minimal ACP v1 stdio client. There is no HTTP, CLI login or API key fallback.
//! https://antigravity.google/docs/ide/extensions/acp/
//! https://agentclientprotocol.com/protocol/v1/prompt-turn
use super::{cancelled, expired, invalid};
use crate::{StudioError, StudioResult};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

const NAME: &str = "nai-visual-review";
const MAX_FRAME: u64 = 1024 * 1024;
const MAX_REPLY: usize = 128 * 1024;
// agy discovers the OS account separately from its configurable Gemini data root.
const ACCOUNT_HOME: &str = if cfg!(windows) { "USERPROFILE" } else { "HOME" };

fn unavailable() -> StudioError {
    invalid("无法启动官方 Antigravity，请检查 agy 安装及 ACP 支持。仍可手动微调。")
}

fn disconnected() -> StudioError {
    invalid("Antigravity 连接中断。请检查登录和网络，准备好后重新分析。")
}

fn unsupported() -> StudioError {
    invalid("Antigravity 未返回兼容的 ACP v1 数据，请检查官方客户端版本。")
}

fn refused() -> StudioError {
    invalid("助手请求了工具或额外权限，已拒绝并关闭本图会话。仍可手动微调。")
}

fn remote_error(error: &Value) -> StudioError {
    let msg = error["message"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    // Never echo a server error, tool name, stderr, environment, or session id.
    match error["code"].as_i64() {
        Some(-32000 | 401) => invalid(
            "当前系统用户的 Antigravity 登录不可用。请在本机终端运行 agy login，完成后再点「重新分析」。",
        ),
        Some(-32002) => expired(),
        Some(429) => invalid("Antigravity 额度不足或请求过于频繁，请检查订阅额度。未自动重试。"),
        _ if [
            "quota",
            "rate limit",
            "resource_exhausted",
            "credits",
            "额度",
        ]
        .iter()
        .any(|s| msg.contains(s)) =>
        {
            invalid("Antigravity 额度可能已用尽，请在官方客户端核对。未自动重试。")
        }
        _ if msg.contains("image") || msg.contains("vision") => {
            invalid("Antigravity 未能读取图片，请在官方客户端确认模型支持看图。")
        }
        _ if msg.contains("auth") || msg.contains("login") || msg.contains("sign in") => {
            invalid("Antigravity 登录已失效。请在本机终端运行 agy login，完成后再点「重新分析」。")
        }
        _ => disconnected(),
    }
}

// Official installer locations: https://antigravity.google/docs/getting-started/
#[cfg(any(windows, test))]
fn windows_candidates(local: Option<PathBuf>, user: Option<PathBuf>) -> [Option<PathBuf>; 2] {
    [
        local.map(|path| path.join("agy/bin/agy.exe")),
        user.map(|path| path.join("AppData/Local/agy/bin/agy.exe")),
    ]
}

#[cfg(not(test))]
pub(super) fn program() -> StudioResult<PathBuf> {
    // Desktop apps often have no shell PATH. Never search the archive, current
    // directory, a shell alias, or a command/path supplied through IPC.
    #[cfg(windows)]
    let candidates = windows_candidates(
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        std::env::var_os("USERPROFILE").map(PathBuf::from),
    );
    #[cfg(not(windows))]
    let candidates = [
        std::env::home_dir().map(|home| home.join(".local/bin/agy")),
        Some(PathBuf::from("/usr/local/bin/agy")),
        Some(PathBuf::from("/opt/homebrew/bin/agy")),
        Some(PathBuf::from("/usr/bin/agy")),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|path| path.is_absolute() && path.is_file())
        .ok_or_else(unavailable)
}

struct Profile {
    root: TempDir,
    gemini: PathBuf,
    workspace: PathBuf,
}

impl Profile {
    fn create() -> StudioResult<Self> {
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let root = builder.prefix("nai-assistant-").tempdir()?;
        // The child starts in workspace. Relative overrides could select the
        // wrong settings (including a user's default profile) after chdir.
        if !root.path().is_absolute() {
            return Err(invalid("无法确定助手隔离目录，未发送作品。"));
        }
        let workspace = root.path().join("workspace");
        let agents = workspace.join(".agents/agents");
        fs::create_dir_all(&agents)?;
        // CLI hooks, plugins and pre-authorized rules can act outside ACP.
        // Keep app data, settings and global customizations in a fresh Gemini
        // directory. The official CLI alone resolves its unified login.
        // https://antigravity.google/docs/subagents/
        // https://antigravity.google/docs/permissions/
        // https://antigravity.google/docs/cli/reference/
        let agent = format!(
            r#"---
name: {NAME}
description: Visual review of supplied image content
mainAgent: true
subagent: false
tools: []
excludeDefaultComponents: true
commandExecutionPolicy: "off"
mcpServers: []
---
仅分析对话提供的画面与文字，返回中文修图建议。不得使用工具或访问其他数据。
"#
        );
        fs::write(agents.join(format!("{NAME}.md")), agent)?;
        let gemini = root.path().join(".gemini");
        let config = gemini.join("antigravity-cli");
        fs::create_dir_all(&config)?;
        fs::write(
            config.join("settings.json"),
            json!({
                "agentMode":"", "toolPermission":"strict", "enableTerminalSandbox":true,
                "allowNonWorkspaceAccess":false, "useG1Credits":false, "modelProvider":"",
                "historySize":0, "trustedWorkspaces":[workspace],
                "permissions":{"deny":[
                    "read_file(*)","write_file(*)","read_url(*)","execute_url(*)",
                    "command(*)","unsandboxed(*)","mcp(*)"
                ]}
            })
            .to_string(),
        )?;
        Ok(Self {
            root,
            gemini,
            workspace,
        })
    }

    fn command(&self, program: &Path, account_home: &Path) -> StudioResult<Command> {
        if !account_home.is_absolute() || account_home == self.root.path() {
            return Err(invalid("无法定位本机用户目录，未发送作品。"));
        }
        let mut cmd = Command::new(program);
        cmd.args([
            "acp",
            "--agent",
            NAME,
            "--sandbox",
            "--disable-telemetry",
            "--include-default-customizations=false",
            "--gemini-dir",
        ])
        .arg(&self.gemini)
        .current_dir(&self.workspace)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_clear()
        // Substituting an empty HOME here makes an already signed-in
        // agy return -32000. Never copy or parse any credential files.
        .env(ACCOUNT_HOME, account_home)
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .env("LANG", "en_US.UTF-8");
        for key in [
            "APPDATA",
            "LOCALAPPDATA",
            "TMPDIR",
            "TMP",
            "TEMP",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "XDG_CACHE_HOME",
            "XDG_STATE_HOME",
        ] {
            cmd.env(key, self.root.path());
        }
        #[cfg(unix)]
        cmd.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        #[cfg(target_os = "linux")]
        for key in ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
            if let Some(system) = std::env::var_os("SystemRoot") {
                cmd.env("SystemRoot", &system)
                    .env("PATH", PathBuf::from(system).join("System32"));
            }
        }
        Ok(cmd)
    }
}

pub(super) struct Acp {
    peer: Peer<ChildStdout, ChildStdin>,
    child: Child,
    _profile: Profile,
    pub size: [u32; 2],
}

impl Acp {
    pub async fn start(program: &Path, size: [u32; 2]) -> StudioResult<Self> {
        let profile =
            Profile::create().map_err(|_| invalid("无法创建隔离的助手目录，未发送作品。"))?;
        #[cfg(not(test))]
        let home = std::env::home_dir();
        // In tests only the synthetic account containing the mock executable
        // is visible, never the developer's home or installed login.
        #[cfg(test)]
        let home = program.parent().map(Path::to_path_buf);
        let home = home.ok_or_else(|| invalid("无法定位本机用户目录，未发送作品。"))?;
        let mut child = profile
            .command(program, &home)?
            .spawn()
            .map_err(|_| unavailable())?;
        let mut peer = Peer::new(
            child.stdout.take().ok_or_else(unavailable)?,
            child.stdin.take().ok_or_else(unavailable)?,
        );
        if let Err(error) = timeout(Duration::from_secs(25), peer.initialize(&profile.workspace))
            .await
            .unwrap_or_else(|_| {
                Err(invalid(
                    "Antigravity 启动超时，请检查官方客户端登录状态。未发送作品。",
                ))
            })
        {
            let _ = child.kill().await;
            return Err(error);
        }
        Ok(Self {
            peer,
            child,
            _profile: profile,
            size,
        })
    }

    pub async fn prompt(&mut self, content: Vec<Value>) -> StudioResult<String> {
        self.peer.prompt(content).await
    }

    pub async fn shutdown(&mut self) {
        let _ = timeout(Duration::from_millis(300), self.peer.cancel()).await;
        // Give the agent a bounded chance to process session/cancel before
        // reaping it. No cancelled turn will be reused, even on a late reply.
        if timeout(Duration::from_millis(100), self.child.wait())
            .await
            .is_err()
        {
            self.close().await;
        }
    }

    pub async fn close(&mut self) {
        let _ = self.child.kill().await;
    }
}

struct Peer<R, W> {
    reader: BufReader<R>,
    writer: W,
    session_id: String,
    sequence: u32,
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Peer<R, W> {
    fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            session_id: String::new(),
            sequence: 0,
        }
    }

    async fn send(&mut self, frame: Value) -> StudioResult<u64> {
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| unsupported())?;
        drop(frame);
        bytes.push(b'\n');
        self.writer
            .write_all(&bytes)
            .await
            .map_err(|_| disconnected())?;
        self.writer.flush().await.map_err(|_| disconnected())?;
        Ok(bytes.len() as u64)
    }

    async fn initialize(&mut self, cwd: &Path) -> StudioResult<()> {
        let (hello, _) = self.call("initialize", json!({
            "protocolVersion":1,
            "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
            "clientInfo":{"name":"nai-local-studio","version":env!("CARGO_PKG_VERSION")}
        })).await?;
        if hello["protocolVersion"] != 1
            || !["name", "title"]
                .iter()
                .filter_map(|key| hello["agentInfo"][key].as_str())
                .any(|value| {
                    matches!(
                        value.to_ascii_lowercase().as_str(),
                        "antigravity acp server" | "antigravity" | "agy"
                    )
                })
        {
            return Err(unsupported());
        }
        if hello["agentCapabilities"]["promptCapabilities"]["image"] != true {
            return Err(invalid(
                "当前 Antigravity 未声明看图能力，未发送作品。请检查官方客户端及模型。",
            ));
        }
        let cwd = cwd.to_str().ok_or_else(unsupported)?;
        let (session, _) = self
            .call("session/new", json!({"cwd":cwd, "mcpServers":[]}))
            .await?;
        self.session_id = session["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)
            .ok_or_else(unsupported)?
            .to_owned();
        if let Some(current) = session["modes"]["currentModeId"].as_str() {
            if current != "default" {
                self.call(
                    "session/set_mode",
                    json!({"sessionId":self.session_id, "modeId":"default"}),
                )
                .await?;
            }
        }
        Ok(())
    }

    async fn prompt(&mut self, blocks: Vec<Value>) -> StudioResult<String> {
        let (response, text) = self
            .call(
                "session/prompt",
                json!({
                    "sessionId":self.session_id, "prompt":blocks
                }),
            )
            .await?;
        match response["stopReason"].as_str() {
            Some("end_turn") if !text.is_empty() => Ok(text),
            Some("cancelled") => Err(cancelled()),
            Some("refusal") => Err(invalid("Antigravity 拒绝了本次要求，仍可手动微调。")),
            _ => Err(invalid("助手未完整回复，已保留当前选区和草稿。")),
        }
    }

    async fn cancel(&mut self) -> StudioResult<()> {
        self.send(json!({"jsonrpc":"2.0", "method":"session/cancel",
            "params":{"sessionId":self.session_id}}))
            .await
            .map(|_| ())
    }

    async fn call(&mut self, method: &str, params: Value) -> StudioResult<(Value, String)> {
        self.sequence += 1;
        let sent = self
            .send(json!({"jsonrpc":"2.0", "id":self.sequence, "method":method, "params":params}))
            .await?;
        drop(params);
        // An agent may echo an image via a user_message_chunk. Allow room
        // for the actual attachment once, and keep all other frames bounded.
        let allowance = if method == "session/prompt" && sent > MAX_FRAME {
            sent.min(28 * 1024 * 1024)
        } else {
            0
        };
        let mut text = String::new();
        let mut total = 0;
        let mut large_echo = false;
        let mut line = Vec::new();
        loop {
            line.clear();
            let bytes = (&mut self.reader)
                .take(MAX_FRAME + if large_echo { 0 } else { allowance } + 1)
                .read_until(b'\n', &mut line)
                .await
                .map_err(|_| disconnected())?;
            if bytes == 0 {
                return Err(disconnected());
            }
            total += bytes;
            if line.last() != Some(&b'\n') || total > 8 * 1024 * 1024 + allowance as usize {
                return Err(unsupported());
            }
            let msg: Value = serde_json::from_slice(&line).map_err(|_| unsupported())?;
            if msg["jsonrpc"] != "2.0" {
                return Err(unsupported());
            }
            if bytes as u64 > MAX_FRAME {
                if large_echo
                    || allowance == 0
                    || msg.get("id").is_some()
                    || msg["method"] != "session/update"
                    || msg["params"]["sessionId"] != self.session_id
                    || msg["params"]["update"]["sessionUpdate"] != "user_message_chunk"
                {
                    return Err(unsupported());
                }
                large_echo = true;
                continue;
            }
            if let Some(method_in) = msg["method"].as_str() {
                if let Some(id) = msg.get("id") {
                    let denied = if method_in == "session/request_permission" {
                        json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}})
                    } else {
                        // Never implement an agent-initiated command, terminal,
                        // filesystem, URL, elicitation or extension request.
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported method"}})
                    };
                    self.send(denied).await?;
                    return Err(refused());
                }
                if method_in != "session/update" {
                    continue;
                }
                let params = &msg["params"];
                let update = &params["update"];
                match update["sessionUpdate"].as_str() {
                    Some(
                        "tool_call" | "tool_call_update" | "subagent_update" | "session_message",
                    ) => return Err(refused()),
                    Some("agent_message_chunk")
                        if method == "session/prompt" && params["sessionId"] == self.session_id =>
                    {
                        let block = &update["content"];
                        if block["type"] != "text" {
                            return Err(unsupported());
                        }
                        let chunk = block["text"].as_str().ok_or_else(unsupported)?;
                        if text.len() + chunk.len() > MAX_REPLY {
                            return Err(unsupported());
                        }
                        text.push_str(chunk);
                    }
                    _ => {} // Ignore reasoning, user echoes, unrelated sessions and status.
                }
                continue;
            }
            if msg["id"] != self.sequence {
                // Never apply a late or unrelated result.
                continue;
            }
            if let Some(err) = msg.get("error") {
                return Err(remote_error(err));
            }
            let mut msg = msg;
            if !msg["result"].is_object() {
                return Err(unsupported());
            }
            return Ok((msg["result"].take(), text));
        }
    }
}

#[cfg(test)]
mod tests;
