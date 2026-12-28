use crate::error::{Error, Result};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio::sync::oneshot;

#[derive(Clone, Default)]
pub struct Queue(Arc<Mutex<State>>);
#[derive(Default)]
struct State {
    active: bool,
    closed: bool,
    next: u64,
    pending: VecDeque<Waiter>,
}
struct Waiter {
    id: u64,
    preview: bool,
    sender: oneshot::Sender<Permit>,
}
pub struct Permit(Option<Queue>);
struct Ticket {
    queue: Queue,
    id: u64,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        self.queue
            .0
            .lock()
            .unwrap()
            .pending
            .retain(|item| item.id != self.id);
    }
}
impl Queue {
    pub async fn acquire(&self, preview: bool) -> Result<Permit> {
        let started = Instant::now();
        let (ticket, receiver) = {
            let mut state = self.0.lock().unwrap();
            if state.closed {
                return Err(Error::stopping());
            }
            if !state.active {
                state.active = true;
                return Ok(Permit(Some(self.clone())));
            }
            if state.pending.len() >= 32 {
                return Err(Error::new(
                    503,
                    "pdf_busy",
                    "PDF service is busy; retry shortly.",
                ));
            }
            state.next += 1;
            let id = state.next;
            let (sender, receiver) = oneshot::channel();
            state.pending.push_back(Waiter {
                id,
                preview,
                sender,
            });
            (
                Ticket {
                    queue: self.clone(),
                    id,
                },
                receiver,
            )
        };
        let result = receiver.await.map_err(|_| Error::stopping());
        drop(ticket);
        eprintln!(
            "{}",
            serde_json::json!({"event":"pdf_queue_wait", "elapsed_ms": started.elapsed().as_secs_f64() * 1000.0, "priority": if preview { "preview" } else { "batch" }, "cancelled": result.is_err()})
        );
        result
    }
    pub fn close(&self) {
        // Dropping senders under the lock is safe: no Permit has been sent yet.
        let mut state = self.0.lock().unwrap();
        state.closed = true;
        state.pending.clear();
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        let Some(queue) = self.0.take() else {
            return;
        };
        let mut state = queue.0.lock().unwrap();
        while !state.closed && !state.pending.is_empty() {
            let index = state
                .pending
                .iter()
                .position(|item| item.preview)
                .unwrap_or(0);
            let item = state.pending.remove(index).unwrap();
            match item.sender.send(Permit(Some(queue.clone()))) {
                Ok(()) => return,
                // Do not recursively drop a Permit while holding the mutex.
                Err(mut permit) => {
                    permit.0.take();
                }
            }
        }
        state.active = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn previews_precede_batches_and_cancelled_waiters_leave() {
        let queue = Queue::default();
        let first = queue.acquire(false).await.unwrap();
        let q = queue.clone();
        let batch = tokio::spawn(async move { q.acquire(false).await.unwrap() });
        tokio::task::yield_now().await;
        let q = queue.clone();
        let preview = tokio::spawn(async move { q.acquire(true).await.unwrap() });
        tokio::task::yield_now().await;
        let q = queue.clone();
        let cancelled = tokio::spawn(async move { q.acquire(true).await });
        tokio::task::yield_now().await;
        cancelled.abort();
        let _ = cancelled.await;
        assert_eq!(queue.0.lock().unwrap().pending.len(), 2);
        drop(first);
        let preview = preview.await.unwrap();
        assert!(!batch.is_finished());
        drop(preview);
        drop(batch.await.unwrap());
        queue.close();
        assert_eq!(
            queue.acquire(false).await.err().unwrap().code,
            "service_stopping"
        );
    }
    #[tokio::test]
    async fn queue_limit_and_shutdown_release_every_waiter() {
        let queue = Queue::default();
        let active = queue.acquire(false).await.unwrap();
        let mut waiting = Vec::new();
        for _ in 0..32 {
            let q = queue.clone();
            waiting.push(tokio::spawn(async move { q.acquire(false).await }));
        }
        while queue.0.lock().unwrap().pending.len() < 32 {
            tokio::task::yield_now().await;
        }
        assert_eq!(queue.acquire(false).await.err().unwrap().code, "pdf_busy");
        queue.close();
        for waiter in waiting {
            assert_eq!(
                waiter.await.unwrap().err().unwrap().code,
                "service_stopping"
            );
        }
        drop(active);
        assert!(!queue.0.lock().unwrap().active);
    }
}
