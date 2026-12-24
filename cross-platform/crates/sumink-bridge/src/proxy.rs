//! CORS-free forwarding of the two OpenAI-compatible calls Sumink makes, shared by the Bridge's
//! `/v1/openai/proxy` and the desktop `openai_http_request`.
//!
//! The caller names the server, so the proxy decides which hosts it may reach:
//! - never: unspecified, link-local, multicast and cloud-metadata addresses;
//! - only when private hosts are allowed: this machine and its local networks (Ollama, LM Studio).
//!
//! Literal addresses are checked in the URL. Host names are checked by [`GuardedResolver`] at the
//! moment the connection resolves them, so a name cannot pass a check and then point somewhere
//! else. Behind an HTTP proxy the target's name is resolved by that proxy, out of reach here.

use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    Client, Method, Url,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fmt,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiProxyRequest {
    pub base_url: String,
    pub path: String,
    pub method: String,
    #[serde(default)]
    pub api_key: Option<String>,
    pub body: Option<Value>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiProxyResponse {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProxyError {
    /// Not a request this proxy forwards.
    Invalid(String),
    /// A well-formed request to a host it must not reach.
    Blocked(BlockedHost),
    Upstream(String),
}
impl fmt::Display for ProxyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(message) | Self::Upstream(message) => f.write_str(message),
            Self::Blocked(host) => host.fmt(f),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BlockedHost {
    /// Unspecified, link-local, multicast or cloud metadata: refused everywhere.
    Unsafe,
    /// This machine or a local network, while private hosts are not allowed.
    Private,
}
impl fmt::Display for BlockedHost {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unsafe => "不允许访问未指定、链路本地或云元数据地址",
            Self::Private => "桥接服务未允许访问本机或内网的 OpenAI 服务",
        })
    }
}
impl std::error::Error for BlockedHost {}

// MARK: - Address rules

/// Metadata services outside the link-local range: Alibaba Cloud, Azure's wire server, AWS and
/// Google Cloud over IPv6.
const METADATA_V4: [Ipv4Addr; 2] = [
    Ipv4Addr::new(100, 100, 100, 200),
    Ipv4Addr::new(168, 63, 129, 16),
];
const METADATA_V6: [Ipv6Addr; 2] = [
    Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254),
    Ipv6Addr::new(0xfd20, 0xce, 0, 0, 0, 0, 0, 0x254),
];

/// The IPv4 address an IPv6 one stands for: `::ffff:a.b.c.d` and NAT64 `64:ff9b::a.b.c.d`.
fn embedded_v4(ip: Ipv6Addr) -> Option<Ipv4Addr> {
    if let [0x64, 0xff9b, 0, 0, 0, 0, high, low] = ip.segments() {
        return Some(Ipv4Addr::from((u32::from(high) << 16) | u32::from(low)));
    }
    ip.to_ipv4_mapped()
}

fn check_ip(ip: IpAddr, allow_private: bool) -> Result<(), BlockedHost> {
    let (unsafe_, private) = match ip {
        IpAddr::V6(v6) => {
            if let Some(v4) = embedded_v4(v6) {
                return check_ip(v4.into(), allow_private);
            }
            let first = v6.segments()[0];
            (
                v6.is_unspecified()
                    || v6.is_multicast()
                    || first & 0xffc0 == 0xfe80
                    || METADATA_V6.contains(&v6),
                // Unique local fc00::/7 and the retired site-local fec0::/10.
                v6.is_loopback() || first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfec0,
            )
        }
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            (
                a == 0
                    || v4.is_link_local()
                    || v4.is_multicast()
                    || v4.is_broadcast()
                    || METADATA_V4.contains(&v4),
                // 100.64.0.0/10 is carrier NAT, also used by Tailscale. 198.18.0.0/15 stays open:
                // proxy apps in fake-IP mode answer it for every public name.
                v4.is_loopback() || v4.is_private() || (a == 100 && b & 0xc0 == 64),
            )
        }
    };
    if unsafe_ {
        Err(BlockedHost::Unsafe)
    } else if private && !allow_private {
        Err(BlockedHost::Private)
    } else {
        Ok(())
    }
}

fn is_localhost(name: &str) -> bool {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    name == "localhost" || name.ends_with(".localhost")
}

/// `host` as `Url` spells it: IPv4 already normalized to dotted decimal, IPv6 in brackets.
fn check_host(host: &str, allow_private: bool) -> Result<(), BlockedHost> {
    match host.trim_matches(['[', ']']).parse() {
        Ok(ip) => check_ip(ip, allow_private),
        Err(_) if is_localhost(host) && !allow_private => Err(BlockedHost::Private),
        Err(_) => Ok(()),
    }
}

/// The addresses of one name that may be connected to; an error when none is left.
fn permitted(
    addrs: impl Iterator<Item = SocketAddr>,
    allow_private: bool,
) -> Result<Vec<SocketAddr>, BlockedHost> {
    let mut blocked = None;
    let allowed: Vec<_> = addrs
        .filter(|a| match check_ip(a.ip(), allow_private) {
            Ok(()) => true,
            Err(e) => {
                blocked = Some(e);
                false
            }
        })
        .collect();
    match blocked {
        Some(e) if allowed.is_empty() => Err(e),
        _ => Ok(allowed),
    }
}

struct GuardedResolver {
    allow_private: bool,
}
impl Resolve for GuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        // `check_host` already refused `localhost` as a target, so here it can only be the name of
        // a local HTTP proxy.
        let allow_private = self.allow_private || is_localhost(name.as_str());
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
            Ok(Box::new(permitted(found, allow_private)?.into_iter()) as Addrs)
        })
    }
}

/// The HTTP client every forwarded request must use: no redirects (they would skip the host
/// checks), bounded waiting, and names resolved through [`GuardedResolver`].
pub fn openai_client(allow_private: bool) -> Result<Client, reqwest::Error> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(30))
        // Same bound as the frontend: a whole-board answer can take minutes.
        .timeout(Duration::from_secs(600))
        .dns_resolver(Arc::new(GuardedResolver { allow_private }))
        .build()
}

// MARK: - Forwarding

fn destination(req: &OpenAiProxyRequest, allow_private: bool) -> Result<(Method, Url), ProxyError> {
    let invalid = |message: &str| ProxyError::Invalid(message.into());
    let method = match (req.method.as_str(), req.path.as_str()) {
        ("GET", "models") => Method::GET,
        ("POST", "chat/completions") => Method::POST,
        _ => return Err(invalid("不支持的 OpenAI 路径或方法")),
    };
    let mut url = Url::parse(&req.base_url).map_err(|_| invalid("Base URL 无效"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid("Base URL 必须是 HTTP(S) 服务地址"));
    }
    let host = url
        .host_str()
        .ok_or_else(|| invalid("Base URL 必须是 HTTP(S) 服务地址"))?;
    check_host(host, allow_private).map_err(ProxyError::Blocked)?;
    url.path_segments_mut()
        .map_err(|_| invalid("Base URL 无效"))?
        .pop_if_empty()
        .extend(req.path.split('/'));
    Ok((method, url))
}

/// A refusal of [`GuardedResolver`] arrives wrapped in a connection error.
fn upstream_error(context: &str, error: reqwest::Error) -> ProxyError {
    let mut source = std::error::Error::source(&error);
    while let Some(e) = source {
        if let Some(blocked) = e.downcast_ref::<BlockedHost>() {
            return ProxyError::Blocked(*blocked);
        }
        source = e.source();
    }
    if error.is_timeout() {
        return ProxyError::Upstream(format!("{context}：请求超时"));
    }
    ProxyError::Upstream(format!("{context}：{}", error.without_url()))
}

/// `client` must come from [`openai_client`] with the same `allow_private`.
pub(crate) async fn forward(
    client: &Client,
    req: OpenAiProxyRequest,
    allow_private: bool,
) -> Result<OpenAiProxyResponse, ProxyError> {
    let (method, url) = destination(&req, allow_private)?;
    let mut request = client.request(method, url);
    if let Some(key) = req.api_key.filter(|s| !s.is_empty()) {
        request = request.bearer_auth(key);
    }
    if let Some(body) = req.body {
        request = request.json(&body);
    }
    let response = request
        .send()
        .await
        .map_err(|e| upstream_error("上游请求失败", e))?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("application/octet-stream")
        .into();
    let body = response
        .text()
        .await
        .map_err(|e| upstream_error("读取上游响应失败", e))?;
    Ok(OpenAiProxyResponse {
        status,
        content_type,
        body,
    })
}

/// The desktop app's own request (`client` from [`openai_client`]`(true)`): local model servers
/// are fine, metadata and other unsafe addresses are not.
pub async fn forward_openai_request(
    client: &Client,
    req: OpenAiProxyRequest,
) -> Result<OpenAiProxyResponse, String> {
    forward(client, req, true).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(base_url: &str) -> OpenAiProxyRequest {
        OpenAiProxyRequest {
            base_url: base_url.into(),
            path: "models".into(),
            method: "GET".into(),
            api_key: None,
            body: None,
        }
    }
    fn verdict(base_url: &str, allow_private: bool) -> Option<BlockedHost> {
        match destination(&request(base_url), allow_private) {
            Ok(_) => None,
            Err(ProxyError::Blocked(b)) => Some(b),
            Err(e) => panic!("{base_url}: {e}"),
        }
    }

    #[test]
    fn metadata_and_unspecified_hosts_are_always_blocked() {
        for url in [
            "http://169.254.169.254/latest",
            "http://169.254.1.2/v1",
            // Other spellings of 169.254.169.254.
            "http://2852039166/v1",
            "http://0xa9.0xfe.0xa9.0xfe/v1",
            "http://[::ffff:169.254.169.254]/v1",
            "http://[64:ff9b::a9fe:a9fe]/v1",
            "http://0.0.0.0:11434/v1",
            "http://0/v1",
            "http://[::]:11434/v1",
            "http://[fe80::1]/v1",
            "http://[fd00:ec2::254]/v1",
            "http://100.100.100.200/v1",
            "http://168.63.129.16/v1",
            "http://224.0.0.1/v1",
            "http://255.255.255.255/v1",
        ] {
            assert_eq!(verdict(url, true), Some(BlockedHost::Unsafe), "{url}");
            assert_eq!(verdict(url, false), Some(BlockedHost::Unsafe), "{url}");
        }
    }

    #[test]
    fn local_hosts_need_permission() {
        for url in [
            "http://127.0.0.1:11434/v1",
            "http://127.1/v1",
            "http://localhost:11434/v1",
            "http://LOCALHOST./v1",
            "http://ollama.localhost/v1",
            "http://[::1]:1234/v1",
            "http://[::ffff:127.0.0.1]/v1",
            "http://10.0.0.5/v1",
            "http://172.16.0.1/v1",
            "http://192.168.1.10:8080/v1",
            "http://100.64.0.1/v1",
            "http://[fd12:3456::1]/v1",
        ] {
            assert_eq!(verdict(url, true), None, "{url}");
            assert_eq!(verdict(url, false), Some(BlockedHost::Private), "{url}");
        }
    }

    #[test]
    fn public_hosts_pass() {
        for url in [
            "https://api.openai.com/v1",
            "https://8.8.8.8/v1",
            "https://172.32.0.1/v1",
            "https://100.128.0.1/v1",
            "https://198.18.0.7/v1",
            "https://[2606:4700::1111]/v1",
            "https://[64:ff9b::808:808]/v1",
            "https://notlocalhost.example/v1",
        ] {
            assert_eq!(verdict(url, false), None, "{url}");
        }
    }

    #[test]
    fn resolved_addresses_are_filtered() {
        let addrs = |list: &[&str]| {
            list.iter()
                .map(|ip| SocketAddr::new(ip.parse().unwrap(), 0))
                .collect::<Vec<_>>()
        };
        let check = |list: &[&str], allow| permitted(addrs(list).into_iter(), allow);
        assert_eq!(check(&["10.0.0.1"], false), Err(BlockedHost::Private));
        assert_eq!(check(&["10.0.0.1"], true), Ok(addrs(&["10.0.0.1"])));
        assert_eq!(check(&["169.254.169.254"], true), Err(BlockedHost::Unsafe));
        // Only the public half of a mixed answer is ever connected to.
        assert_eq!(
            check(&["127.0.0.1", "8.8.8.8", "::1"], false),
            Ok(addrs(&["8.8.8.8"]))
        );
        assert_eq!(check(&[], false), Ok(vec![]));
    }

    #[tokio::test]
    async fn a_name_resolving_to_a_blocked_address_is_refused_as_such() {
        struct Rebound;
        impl Resolve for Rebound {
            fn resolve(&self, _: Name) -> Resolving {
                let answer = SocketAddr::new(Ipv4Addr::new(10, 0, 0, 1).into(), 0);
                Box::pin(async move {
                    Ok(Box::new(permitted([answer].into_iter(), false)?.into_iter()) as Addrs)
                })
            }
        }
        let client = Client::builder()
            .no_proxy()
            .dns_resolver(Arc::new(Rebound))
            .build()
            .unwrap();
        assert_eq!(
            forward(&client, request("http://looks-public.example/v1"), false)
                .await
                .unwrap_err(),
            ProxyError::Blocked(BlockedHost::Private)
        );
    }
}
