mod agent;
pub mod config;
mod connection;
mod pool;

pub use agent::{canonical_sandbox, AcpAgent, AcpSession};
pub use pool::AcpPool;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use thiserror::Error;
pub use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Error)]
pub enum AcpError {
    #[error("无法启动 agent：{0}")]
    LaunchFailed(String),
    #[error("agent 意外退出：{0}")]
    AgentExited(String),
    #[error("agent 返回错误（{method}, {code}）：{message}")]
    Rpc {
        method: String,
        code: i64,
        message: String,
    },
    #[error("agent 需要登录")]
    AuthenticationRequired,
    #[error("agent 不支持图片输入")]
    ImageNotSupported,
    #[error("模型不可用：{0}")]
    UnknownOption(String),
    #[error("模型拒绝了请求")]
    Refused,
    #[error("模型没有返回文字")]
    EmptyReply,
    #[error("请求已取消")]
    Cancelled,
    #[error("无效的沙箱目录")]
    InvalidSandbox,
    #[error("找不到会话")]
    UnknownConversation,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PromptPart {
    Text {
        text: String,
    },
    Png {
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpConfigValue {
    pub value: String,
    pub name: String,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModelCatalog {
    pub models: Vec<AcpConfigValue>,
    pub default_model: String,
    pub thought_levels: BTreeMap<String, Vec<AcpConfigValue>>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPresetDto {
    pub id: String,
    pub name: String,
    pub command: String,
    pub arguments: String,
    pub available: bool,
    pub resolved_path: Option<String>,
    pub is_npx: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct AcpTargetRequest {
    pub command: String,
    pub arguments: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSendRequest {
    pub command: String,
    pub arguments: String,
    pub model: String,
    pub thought_level: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_dir: Option<String>,
    pub parts: Vec<PromptPart>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConversationOpenRequest {
    pub command: String,
    pub arguments: String,
    pub model: String,
    pub thought_level: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_dir: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConversationSendRequest {
    pub conversation_id: String,
    pub parts: Vec<PromptPart>,
}
