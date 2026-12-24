use std::{process::ExitCode, sync::Arc};
use sumink_acp::{AcpPool, AcpTargetRequest};
use sumink_bridge::{BridgeServer, BridgeStartRequest};

const USAGE: &str = "sumink-bridge [选项]
  --port <端口>             监听端口（默认 18420）
  --lan                     监听局域网（明文 HTTP，仅限可信网络或 VPN）
  --token <令牌>            指定 Bearer 令牌（默认每次随机生成）
  --allow-target <命令>     允许客户端运行内置预设以外的 ACP 命令，可重复
  --allow-arg <参数>        上一个 --allow-target 的参数，可重复
  --allow-private-openai    局域网模式下也允许代理访问本机或内网的 OpenAI 服务";

const LAN_WARNING: &str = "\
警告：局域网模式使用明文 HTTP，令牌、API 密钥和笔记内容不加密，
同一网络中的其他设备可能看到它们。请只在可信网络或 VPN 中使用。";

/// `None`: print the usage and leave.
fn parse(args: impl IntoIterator<Item = String>) -> Result<Option<BridgeStartRequest>, String> {
    let mut req = BridgeStartRequest::default();
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                req.port = args
                    .next()
                    .ok_or("--port 缺少端口")?
                    .parse()
                    .map_err(|_| "端口无效")?
            }
            "--lan" => req.lan = true,
            "--token" => req.token = Some(args.next().ok_or("--token 缺少令牌")?),
            "--allow-target" => req.allowed_targets.push(AcpTargetRequest {
                command: args.next().ok_or("--allow-target 缺少命令")?,
                arguments: String::new(),
            }),
            "--allow-arg" => {
                let value = args.next().ok_or("--allow-arg 缺少参数")?;
                let target = req
                    .allowed_targets
                    .last_mut()
                    .ok_or("--allow-arg 必须跟在 --allow-target 之后")?;
                if !target.arguments.is_empty() {
                    target.arguments.push(' ');
                }
                target.arguments.push_str(&value);
            }
            "--allow-private-openai" => req.allow_private_openai = Some(true),
            "--help" | "-h" => return Ok(None),
            _ => return Err(format!("未知选项 {arg}")),
        }
    }
    Ok(Some(req))
}

async fn run() -> Result<(), String> {
    let Some(req) = parse(std::env::args().skip(1))? else {
        println!("{USAGE}");
        return Ok(());
    };
    let pool = Arc::new(AcpPool::new());
    let handle = BridgeServer::start(pool.clone(), req).await?;
    let status = handle.status();
    println!("Sumink Bridge {}", status.local_url);
    for url in status.lan_urls {
        println!("LAN {url}");
    }
    println!("Bearer token: {}", status.token);
    if status.lan_enabled {
        eprintln!("\n{LAN_WARNING}\n");
    }
    tokio::signal::ctrl_c().await.map_err(|e| e.to_string())?;
    handle.shutdown().await;
    pool.shutdown_all().await;
    Ok(())
}
#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(args: &[&str]) -> Result<Option<BridgeStartRequest>, String> {
        parse(args.iter().map(|a| a.to_string()))
    }

    #[test]
    fn options() {
        let req = parsed(&[]).unwrap().unwrap();
        assert_eq!((req.port, req.lan), (18420, false));
        assert!(req.allowed_targets.is_empty() && req.allow_private_openai.is_none());

        let req = parsed(&[
            "--lan",
            "--port",
            "0",
            "--allow-target",
            "my-agent",
            "--allow-arg",
            "acp",
            "--allow-arg",
            "--config 'a b'",
            "--allow-target",
            "/opt/other",
            "--allow-private-openai",
        ])
        .unwrap()
        .unwrap();
        assert!(req.lan && req.allow_private_openai == Some(true));
        let targets: Vec<_> = req
            .allowed_targets
            .iter()
            .map(|t| (t.command.as_str(), t.arguments.as_str()))
            .collect();
        assert_eq!(
            targets,
            [("my-agent", "acp --config 'a b'"), ("/opt/other", "")]
        );

        assert!(parsed(&["--help"]).unwrap().is_none());
        for bad in [
            &["--allow-arg", "acp"][..],
            &["--allow-target"],
            &["--port", "x"],
            &["--nope"],
        ] {
            assert!(parsed(bad).is_err(), "{bad:?}");
        }
    }
}
