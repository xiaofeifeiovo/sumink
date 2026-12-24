//! Requests the frontend can still cancel. It names a request (`requestId`) when it starts it and
//! hands the same name to `openai_cancel` / `acp_cancel` to stop it.

use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};
use sumink_bridge::CancellationToken;

/// Commands run concurrently, so a cancel sent right after its request can get here first. It is
/// remembered this long for the request still on its way.
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(5);

#[derive(Default)]
struct Requests {
    serial: u64,
    running: HashMap<u64, (String, CancellationToken)>,
    early_cancels: Vec<(String, Instant)>,
}

#[derive(Default)]
pub struct InflightRequests(Mutex<Requests>);

/// One running request; dropping it (done, failed or abandoned) forgets it.
pub struct InflightGuard<'a> {
    requests: &'a InflightRequests,
    serial: Option<u64>,
    token: CancellationToken,
}

impl InflightGuard<'_> {
    pub fn token(&self) -> CancellationToken {
        self.token.clone()
    }
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        if let Some(serial) = self.serial {
            self.requests.lock().running.remove(&serial);
        }
    }
}

impl InflightRequests {
    fn lock(&self) -> MutexGuard<'_, Requests> {
        self.0.lock().unwrap()
    }

    /// Tracks a request until the guard is dropped. Without an id it just cannot be cancelled.
    pub fn register(&self, request_id: Option<String>) -> InflightGuard<'_> {
        let token = CancellationToken::new();
        let serial = request_id.filter(|id| !id.is_empty()).map(|id| {
            let mut requests = self.lock();
            requests
                .early_cancels
                .retain(|(_, at)| at.elapsed() < EARLY_CANCEL_TTL);
            if let Some(i) = requests.early_cancels.iter().position(|(c, _)| *c == id) {
                requests.early_cancels.swap_remove(i);
                token.cancel();
            }
            requests.serial += 1;
            let serial = requests.serial;
            requests.running.insert(serial, (id, token.clone()));
            serial
        });
        InflightGuard {
            requests: self,
            serial,
            token,
        }
    }

    /// Cancels the request called `request_id`; harmless when it already finished.
    pub fn cancel(&self, request_id: &str) {
        if request_id.is_empty() {
            return;
        }
        let mut requests = self.lock();
        let mut found = false;
        for (id, token) in requests.running.values() {
            if id == request_id {
                token.cancel();
                found = true;
            }
        }
        if !found {
            requests
                .early_cancels
                .retain(|(_, at)| at.elapsed() < EARLY_CANCEL_TTL);
            requests
                .early_cancels
                .push((request_id.to_owned(), Instant::now()));
        }
    }

    pub fn running(&self) -> usize {
        self.lock().running.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn register<'a>(requests: &'a InflightRequests, id: &str) -> InflightGuard<'a> {
        requests.register(Some(id.into()))
    }

    #[test]
    fn cancels_by_id_and_forgets_finished_requests() {
        let requests = InflightRequests::default();
        let (a, b) = (register(&requests, "a"), register(&requests, "b"));
        let unnamed = requests.register(None);
        assert_eq!(requests.running(), 2);
        requests.cancel("a");
        requests.cancel("");
        assert!(a.token().is_cancelled());
        assert!(!b.token().is_cancelled() && !unnamed.token().is_cancelled());
        drop((a, b, unnamed));
        assert_eq!(requests.running(), 0);
    }

    #[test]
    fn a_cancel_overtaking_its_request_still_counts_once() {
        let requests = InflightRequests::default();
        requests.cancel("early");
        assert!(!register(&requests, "other").token().is_cancelled());
        assert!(register(&requests, "early").token().is_cancelled());
        assert!(!register(&requests, "early").token().is_cancelled());
    }

    #[test]
    fn requests_sharing_an_id_are_cancelled_together() {
        let requests = InflightRequests::default();
        let first = register(&requests, "same");
        let second = register(&requests, "same");
        drop(first);
        // The first one finishing does not make the second one unreachable.
        requests.cancel("same");
        assert!(second.token().is_cancelled());
    }
}
