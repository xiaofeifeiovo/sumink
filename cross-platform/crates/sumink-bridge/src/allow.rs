use std::{collections::HashSet, path::PathBuf};
use sumink_acp::{
    config::{preset_targets, resolve_target, split_arguments},
    AcpPool, AcpTargetRequest,
};

/// The ACP command lines a Bridge client may run. A Bearer token lets a paired device use the
/// desktop's agents; it must not let it start any program it names.
pub(crate) struct AllowList {
    /// As configured, so an allowed agent that is not installed still reports exactly that.
    spelled: HashSet<(String, Vec<String>)>,
    /// What those command lines ran when the server started, however a client spells them.
    resolved: HashSet<(PathBuf, Vec<String>)>,
}

fn spelling(target: &AcpTargetRequest) -> (String, Vec<String>) {
    (
        target.command.trim().to_owned(),
        split_arguments(&target.arguments),
    )
}

impl AllowList {
    /// Every built-in preset plus the targets configured on the desktop (or the command line).
    pub fn new(pool: &AcpPool, configured: &[AcpTargetRequest]) -> Self {
        let presets = pool.presets().into_iter().map(|p| AcpTargetRequest {
            command: p.command,
            arguments: p.arguments,
        });
        let targets: Vec<_> = presets
            .chain(preset_targets())
            .chain(configured.iter().cloned())
            .filter(|t| !t.command.trim().is_empty())
            .collect();
        Self {
            spelled: targets.iter().map(spelling).collect(),
            resolved: targets
                .iter()
                .filter_map(|t| resolve_target(t).ok())
                .collect(),
        }
    }

    pub fn permits(&self, target: &AcpTargetRequest) -> bool {
        self.spelled.contains(&spelling(target))
            || resolve_target(target).is_ok_and(|t| self.resolved.contains(&t))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(command: &str, arguments: &str) -> AcpTargetRequest {
        AcpTargetRequest {
            command: command.into(),
            arguments: arguments.into(),
        }
    }

    #[test]
    fn presets_and_configured_targets_only() {
        let exe = std::env::current_exe().unwrap();
        let exe = exe.to_str().unwrap();
        let list = AllowList::new(
            &AcpPool::new(),
            &[target(&format!(" {exe} "), "--acp 'a b'"), target("  ", "")],
        );
        for (command, arguments) in [
            ("agy", "acp"),
            ("claude-agent-acp", ""),
            ("claude-code-acp", ""),
            ("codex-acp", ""),
            ("npx", "-y @agentclientprotocol/claude-agent-acp"),
            ("npx", " -y   @agentclientprotocol/codex-acp "),
            (exe, "--acp \"a b\""),
        ] {
            assert!(list.permits(&target(command, arguments)), "{command}");
        }
        for (command, arguments) in [
            // The same programs with other arguments.
            ("agy", "acp --yolo"),
            ("npx", "-y some-other-package"),
            (exe, ""),
            (exe, "--acp a b"),
            // Other programs.
            ("/bin/sh", "-c true"),
            ("sh", "-c true"),
            ("not-installed-anywhere", ""),
            ("", ""),
        ] {
            assert!(!list.permits(&target(command, arguments)), "{command}");
        }
    }
}
