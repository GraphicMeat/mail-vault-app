//! The four ordinary user-bulk mail flows. Provider IO stays in daemon ports;
//! this coordinator keeps the original selection and bounded durable outcomes.
use crate::bulk::{Action, FrozenIntent, Group};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

pub use crate::imap::origin_hash;

pub use crate::bulk_types::{bytes_hash, Identity, StoredProof};

impl Identity {
    pub fn matches_transport(&self, config: &crate::imap::ImapConfig) -> bool {
        match config.transport() {
            crate::imap::Transport::Jmap => matches!(self, Self::Jmap { .. }),
            crate::imap::Transport::Graph => matches!(self, Self::Graph { .. }),
            crate::imap::Transport::Imap => matches!(self, Self::Imap { .. }),
        }
    }
    pub fn matches(&self, now: &Self, uids: &[u32]) -> bool {
        match (self, now) {
            (
                Self::Imap {
                    validity: a,
                    message_ids: old,
                },
                Self::Imap {
                    validity: b,
                    message_ids: new,
                },
            ) => {
                a == b
                    && uids
                        .iter()
                        .all(|u| old.get(u).is_none_or(|id| new.get(u) == Some(id)))
            }
            (
                Self::Jmap {
                    mailbox_id: a,
                    ids: old,
                },
                Self::Jmap {
                    mailbox_id: b,
                    ids: new,
                },
            ) => {
                a == b
                    && uids
                        .iter()
                        .all(|u| old.get(u).is_some_and(|id| new.get(u) == Some(id)))
            }
            (Self::Graph { ids: old }, Self::Graph { ids: new }) => uids
                .iter()
                .all(|u| old.get(u).is_some_and(|id| new.get(u) == Some(id))),
            _ => false,
        }
    }
}
#[derive(Debug, Clone, Default)]
pub struct ArchiveOutcome {
    pub stored: Vec<StoredProof>,
    pub errors: usize,
    pub last_error: Option<String>,
}
#[derive(Debug, Clone, Default)]
pub struct CopyProof {
    pub verified: Vec<u32>,
    pub missing: Vec<u32>,
    pub mismatched: Vec<u32>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultCounts {
    pub removed: usize,
    pub kept_not_archived: usize,
    pub kept_backup_unreachable: usize,
    pub kept_copy_mismatch: usize,
    pub kept_delete_failed: usize,
}
/// Original native-served row evidence captured at selection time. Current
/// cache/ledger observations can validate it but never supply missing proof.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selected {
    pub validity: Option<u32>,
    #[serde(default)]
    pub origin_hash: Option<String>,
    #[serde(default)]
    pub jmap_mailbox_id: Option<String>,
    pub cached_uids: Vec<u32>,
    pub message_ids: HashMap<u32, String>,
    pub jmap_ids: HashMap<u32, String>,
    #[serde(default)]
    pub graph_ids: HashMap<u32, String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupState {
    pub group: Group,
    #[serde(default)]
    pub selected: Option<Selected>,
    pub identity: Option<Identity>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub stored: Vec<StoredProof>,
    pub verified: Vec<u32>,
    pub eligible: Vec<u32>,
    /// Recorded BEFORE dispatch. An attempted target lacking a durable outcome
    /// is uncertain after a crash and never enters a later delete again.
    pub attempted: Vec<u32>,
    pub deleted: Vec<u32>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub groups: Vec<GroupState>,
    pub phase: String,
    pub status: String,
    pub result: ResultCounts,
    pub last_error: Option<String>,
    #[serde(default)]
    pub errors: usize,
    pub intent: FrozenIntent,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub purge_targets: Vec<PurgeTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purge_result: Option<PurgeCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purge_current: Option<usize>,
}

/// What `Ports::purge_prepare` answers for a message an earlier delete
/// everywhere already removed: not a refusal, the target is done.
pub const ALREADY_GONE: &str = "errors.bulkAlreadyGone";
/// What `Ports::purge_prepare` answers when the server no longer holds the
/// message in that folder under the original generation (Gmail's Trash
/// expiry, a delete or a label removed in another client) and nothing local
/// is left: the delete already happened there, so the target is done. A vault
/// copy left behind is answered as `Prepared::ServerGone` instead.
pub const SERVER_GONE: &str = "errors.bulkServerGone";
/// A target `Ports::purge_prepare` proved.
#[derive(Debug, Clone)]
pub enum Prepared {
    /// The server still holds the message: delete it there, then locally.
    Live(PurgeProof),
    /// The server no longer holds it (same generation, uid absent); the proof
    /// is of the local copy. No server delete is sent; the local one runs.
    ServerGone(PurgeProof),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PurgeCounts {
    pub deleted: usize,
    pub failed: usize,
    /// Gone from the server, local copy kept: its bytes could not be proved.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub kept_local: usize,
    /// Copies in other folders that stayed since nothing proved them to be a
    /// deleted message (`PurgeTarget::kept_twins`), each counted once.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub copies_kept: usize,
    pub queued_backup: usize,
    pub needs_resync: usize,
}
fn is_zero(n: &usize) -> bool { *n == 0 }
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PurgeEffect {
    #[default]
    Pending,
    Attempted,
    Complete,
    Failed,
    Conflict,
    Queued,
    Unconfigured,
    Unresolved,
}
#[derive(Debug,Clone)]
pub struct PurgeMirror {
    pub outcome:PurgeEffect,
    pub removed:usize,
    pub issue:Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum PurgeProof {
    Server { email: String, origin: String, identity: Identity, stored: Option<StoredProof> },
    Local { email: Option<String>, receipt: crate::app_db::compose_receipts::Receipt, stored: Option<StoredProof> },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PurgeTarget {
    pub account_id: String,
    pub mailbox: String,
    pub uid: u32,
    pub proof: Option<PurgeProof>,
    pub server: PurgeEffect,
    pub local: PurgeEffect,
    pub mirror: PurgeEffect,
    pub mirror_removed: usize,
    pub mirror_issue: Option<String>,
    pub refused: bool,
    pub skipped: bool,
    pub needs_resync: bool,
    pub last_error: Option<String>,
    /// The message was already deleted by an earlier delete everywhere (its server
    /// copy is gone, nothing local is left): this one has nothing to prove or
    /// remove, and counts as deleted. Never refused, never "needs resync".
    // Written only when set: a delete record an earlier build wrote has no such
    // key, and one that read back different from what is on disk is refused
    // (`bulk::Pending::parse`), which would refuse every bulk start after it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub already_gone: bool,
    /// Possible vault copies of the message in the account's other folders that
    /// the local step left, since nothing proved them. Written only when set,
    /// as `already_gone` is.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kept_twins: Vec<KeptTwin>,
}
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeptTwin {
    pub mailbox: String,
    pub uid: u32,
}
impl PurgeTarget {
    pub fn group(&self) -> Group {
        Group { account_id: self.account_id.clone(), mailbox: self.mailbox.clone(), uids: vec![self.uid] }
    }
    pub fn hint<'a>(&self, intent: &'a FrozenIntent) -> Option<&'a crate::bulk::TargetHint> {
        let mut hints = intent.target_hints().iter().filter(|h| h.account_id == self.account_id && h.mailbox == self.mailbox && h.uid == self.uid);
        let first = hints.next()?;
        hints.all(|hint| hint == first).then_some(first)
    }
    pub fn local_only(&self) -> bool { matches!(self.proof, Some(PurgeProof::Local { .. })) }
    fn approved(&self) -> bool {
        !self.refused && !self.skipped && self.proof.is_some() && (self.local_only() || self.server == PurgeEffect::Complete)
    }
    fn proof_matches_hint(&self,hint:&crate::bulk::TargetHint)->bool {
        if self.uid == 0 || (!hint.message_id_present && hint.message_id.is_some()) { return false; }
        let valid_stored = |stored: &Option<StoredProof>| stored.as_ref().is_none_or(|p| p.uid == self.uid && valid_artifact(p));
        match &self.proof {
            Some(PurgeProof::Server {origin,identity,stored,..}) => {
                // A row with no native identity (a vault search hit, a cache row
                // older than identity) is proved by its folder's identity: only an
                // IMAP proof whose Message-ID at the uid is the one the user saw.
                let Some(original) = &hint.native_identity else {
                    let mid = hint.message_id.as_deref().filter(|_| hint.message_id_present)
                        .map(crate::maildir::normalize_message_id).filter(|mid| !mid.is_empty());
                    return !origin.is_empty() && valid_stored(stored) && mid.is_some_and(|mid| matches!(identity,
                        Identity::Imap {validity,message_ids} if *validity > 0 && message_ids.get(&self.uid) == Some(&mid)));
                };
                if original.account_id != self.account_id || original.mailbox != self.mailbox || original.origin_hash.is_empty() || original.uid_validity==Some(0) || &original.origin_hash != origin || !valid_stored(stored) { return false; }
                match identity {
                    Identity::Imap {validity,message_ids} => original.uid_validity == Some(*validity) && *validity > 0
                        && hint.message_id.as_ref().is_none_or(|id| message_ids.get(&self.uid) == Some(&crate::maildir::normalize_message_id(id))),
                    Identity::Jmap {mailbox_id,ids} => original.jmap_mailbox_id.as_ref() == Some(mailbox_id) && !mailbox_id.is_empty() && hint.jmap_id.as_ref().is_some_and(|id| !id.is_empty() && ids.get(&self.uid) == Some(id)),
                    Identity::Graph {ids} => hint.graph_id.as_ref().is_some_and(|id| !id.is_empty() && ids.get(&self.uid) == Some(id)),
                }
            }
            Some(PurgeProof::Local {receipt,stored,..}) => {
                let s = &receipt.identity.scope;
                hint.native_identity.is_none() && receipt.is_valid() && s.account_id == self.account_id && s.mailbox == self.mailbox && s.uid == self.uid
                    && hint.message_id.as_deref().and_then(crate::compose::normalize_message_id).as_deref() == Some(s.message_id.as_str())
                    && valid_stored(stored) && stored.as_ref().is_none_or(|p| p.sha256 == receipt.identity.sha256)
                    && (receipt.state != crate::app_db::compose_receipts::State::Cleaned || stored.is_none())
            }
            None => false,
        }
    }
}
fn valid_artifact(p: &StoredProof) -> bool {
    p.sha256.len() == 64 && p.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && !p.name.is_empty() && !p.name.contains(['/', '\\', '\0'])
}
impl Workflow {
    pub fn new(intent: FrozenIntent) -> Self {
        let purge_targets = if intent.action() == Action::DeleteEverywhere {
            crate::bulk::group_targets(intent.scope()).groups.into_iter().flat_map(|g| {
                g.uids.into_iter().map(move |uid| PurgeTarget {account_id:g.account_id.clone(),mailbox:g.mailbox.clone(),uid,
                    proof:None,server:PurgeEffect::Pending,local:PurgeEffect::Pending,mirror:PurgeEffect::Pending,mirror_removed:0,mirror_issue:None,
                    refused:false,skipped:false,needs_resync:false,last_error:None,already_gone:false,kept_twins:vec![]})
            }).collect()
        } else { vec![] };
        Self {
            purge_targets,
            purge_result: (intent.action() == Action::DeleteEverywhere).then(PurgeCounts::default),
            purge_current:None,
            groups: intent
                .groups()
                .iter()
                .cloned()
                .map(|group| GroupState {
                    group,
                    selected: None,
                    identity: None,
                    origin: None,
                    stored: vec![],
                    verified: vec![],
                    eligible: vec![],
                    attempted: vec![],
                    deleted: vec![],
                })
                .collect(),
            phase: "identify".into(),
            status: "starting".into(),
            result: ResultCounts::default(),
            last_error: None,
            errors: 0,
            intent,
        }
    }
    pub fn valid_for(&self, intent: &FrozenIntent) -> bool {
        if intent.action() == Action::DeleteEverywhere { return self.valid_purge(intent); }
        self.intent == *intent
            && self.purge_targets.is_empty() && self.purge_result.is_none() && self.purge_current.is_none()
            && matches!(
                self.status.as_str(),
                "starting"
                    | "archiving"
                    | "verifying"
                    | "backingUp"
                    | "deleting"
                    | "complete"
                    | "cancelled"
                    | "error"
            )
            && matches!(
                self.phase.as_str(),
                "identify" | "archive" | "verify" | "copy" | "delete"
            )
            && self
                .groups
                .iter()
                .map(|g| &g.group)
                .eq(intent.groups().iter())
            && self.groups.iter().all(|group| {
                let requested: HashSet<_> = group.group.uids.iter().copied().collect();
                let attempted: HashSet<_> = group.attempted.iter().copied().collect();
                let proved: HashSet<_> = group.stored.iter().map(|proof| proof.uid).collect();
                if proved.len() != group.stored.len()
                    || !proved.is_subset(&requested)
                    || group.stored.iter().any(|proof| {
                        proof.sha256.len() != 64
                            || !proof.sha256.bytes().all(|b| b.is_ascii_hexdigit())
                            || proof.name.is_empty()
                            || proof.name.contains(['/', '\\', '\0'])
                    })
                {
                    return false;
                }
                if intent.action() != Action::Delete
                    && !group.verified.iter().all(|uid| proved.contains(uid))
                {
                    return false;
                }

                [
                    &group.verified,
                    &group.eligible,
                    &group.attempted,
                    &group.deleted,
                ]
                .iter()
                .all(|uids| {
                    let set: HashSet<_> = uids.iter().copied().collect();
                    set.len() == uids.len() && set.is_subset(&requested)
                }) && group.deleted.iter().all(|uid| attempted.contains(uid))
            })
    }
    /// How far the whole run is, in messages of `total`, for the progress chip.
    /// `completed_keys` counts what the server let go of, which says nothing
    /// about the steps before or after it.
    pub fn run_completed(&self, total: usize) -> usize {
        let action = self.intent.action();
        let done = if action == Action::DeleteEverywhere { self.purge_step_done() } else {
            self.groups.iter().map(|g| g.deleted.len() + match self.phase.as_str() {
                "archive" => g.stored.len(),
                "verify" => g.verified.len(),
                "copy" => g.eligible.len(),
                _ => 0,
            }).sum()
        };
        run_share(action, &self.phase, done, total)
    }
    fn purge_step_done(&self) -> usize {
        let settled=|effect:PurgeEffect|!matches!(effect,PurgeEffect::Pending|PurgeEffect::Attempted);
        // One that failed or was refused has no further step: it is not waited for.
        let over=|t:&&PurgeTarget|t.refused || t.skipped || t.already_gone;
        self.purge_targets.iter().filter(|t| over(t) || match self.phase.as_str() {
            "delete" => t.approved() || t.server==PurgeEffect::Failed,
            "vault" => !t.approved() || settled(t.local),
            "backup" => !t.approved() || matches!(t.local,PurgeEffect::Conflict|PurgeEffect::Pending|PurgeEffect::Attempted) || settled(t.mirror),
            _ => t.proof.is_some(),
        }).count()
    }
    pub fn completed_keys(&self) -> Vec<serde_json::Value> {
        if self.intent.action() == Action::DeleteEverywhere {
            let approved: HashSet<_> = self.purge_targets.iter().filter(|t| (t.approved() && !(t.local_only() && t.local==PurgeEffect::Conflict)) || t.already_gone)
                .map(|t| (t.account_id.as_str(),t.mailbox.as_str(),t.uid)).collect();
            return self.intent.scope().keys.iter().filter(|key| {
                crate::bulk::target(key,self.intent.scope()).is_some_and(|(a,m,u)| approved.contains(&(a.as_str(),m.as_str(),u)))
            }).cloned().collect();
        }
        self.groups
            .iter()
            .flat_map(|g| {
                let uids = if self.intent.action() == Action::Archive {
                    &g.verified
                } else {
                    &g.deleted
                };
                let done: HashSet<_> = uids.iter().copied().collect();
                g.group
                    .uids
                    .iter()
                    .filter(move |uid| done.contains(uid))
                    .map(|u| {
                        serde_json::json!(format!(
                            "{}:{}:{}",
                            g.group.account_id, g.group.mailbox, u
                        ))
                    })
            })
            .collect()
    }
    fn valid_purge(&self, intent: &FrozenIntent) -> bool {
        if self.intent != *intent || !self.groups.is_empty() || self.purge_result.is_none()
            || self.purge_current.is_some_and(|index|index>=self.purge_targets.len())
            || !matches!(self.phase.as_str(), "identify"|"delete"|"vault"|"backup")
            || !matches!(self.status.as_str(),"starting"|"deleting"|"complete"|"cancelled"|"error") { return false; }
        let expected = Workflow::new(intent.clone()).purge_targets;
        if expected.len() != self.purge_targets.len() { return false; }
        let Ok(hints)=intent.hint_map() else {return false;};
        self.purge_targets.iter().zip(expected).all(|(t,e)| {
            t.account_id == e.account_id && t.mailbox == e.mailbox && t.uid == e.uid
                && matches!(t.server,PurgeEffect::Pending|PurgeEffect::Attempted|PurgeEffect::Complete|PurgeEffect::Failed)
                && matches!(t.local,PurgeEffect::Pending|PurgeEffect::Attempted|PurgeEffect::Complete|PurgeEffect::Failed|PurgeEffect::Conflict)
                && matches!(t.mirror,PurgeEffect::Pending|PurgeEffect::Attempted|PurgeEffect::Complete|PurgeEffect::Queued|PurgeEffect::Unconfigured|PurgeEffect::Unresolved)
                && (t.proof.is_none() || hints.get(&(t.account_id.as_str(),t.mailbox.as_str(),t.uid)).is_some_and(|h|t.proof_matches_hint(h)))
                && (t.server == PurgeEffect::Pending || matches!(t.proof,Some(PurgeProof::Server{..})))
                && (t.local == PurgeEffect::Pending || t.approved())
                && (t.mirror == PurgeEffect::Pending || (t.approved() && t.local != PurgeEffect::Conflict))
                && (t.proof.is_some() || (t.server == PurgeEffect::Pending && t.local == PurgeEffect::Pending && t.mirror == PurgeEffect::Pending))
        })
    }
}
/// Narrow mail operations, deliberately specific to these four bulk modes.
#[allow(async_fn_in_trait)]
pub trait Ports {
    async fn checkpoint(&mut self, work: &Workflow) -> Result<(), String>;
    async fn identity(&mut self, group: &Group) -> Result<(Identity, String), String>;
    async fn archive(
        &mut self,
        group: &Group,
        cancel: Arc<AtomicBool>,
        identity: &Identity,
    ) -> Result<ArchiveOutcome, String>;
    async fn verify(
        &mut self,
        group: &Group,
        identity: &Identity,
        stored: &[StoredProof],
    ) -> Result<Vec<u32>, String>;
    async fn copy(
        &mut self,
        group: &Group,
        uids: &[u32],
        stored: &[StoredProof],
    ) -> Result<CopyProof, String>;
    async fn delete(
        &mut self,
        group: &Group,
        uids: &[u32],
        identity: &Identity,
        bin: bool,
        cancel: Arc<AtomicBool>,
        stored: &[StoredProof],
    ) -> Result<Vec<u32>, String>;
    async fn purge_begin(&mut self,_targets:&[PurgeTarget],_cancel:Arc<AtomicBool>)->Result<(),String> {Ok(())}
    async fn purge_prepare(&mut self, _target: &PurgeTarget, _hint: &crate::bulk::TargetHint) -> Result<Prepared,String> { Err("errors.bulkUnsupported".into()) }
    async fn purge_server(&mut self, _target: &PurgeTarget, _cancel: Arc<AtomicBool>) -> Result<(),String> { Err("errors.bulkUnsupported".into()) }
    /// The server half for several targets of one (account, mailbox), in one
    /// provider call where the port can. Answers for a prefix of `targets`, in
    /// order: a target past the answers was not sent at all (cancelled before
    /// it) and goes back to pending. The default sends each one alone.
    async fn purge_server_group(&mut self, targets: &[PurgeTarget], cancel: Arc<AtomicBool>) -> Vec<Result<(),String>> {
        let mut answers = Vec::with_capacity(targets.len());
        for t in targets {
            if cancel.load(Ordering::SeqCst) { break; }
            answers.push(self.purge_server(t, cancel.clone()).await);
        }
        answers
    }
    async fn purge_local(&mut self, _target: &PurgeTarget) -> Result<PurgeEffect,String> { Err("errors.bulkUnsupported".into()) }
    /// The possible copies the last `purge_local` left, handed over once.
    fn take_kept_twins(&mut self) -> Vec<KeptTwin> { vec![] }
    async fn purge_mirror(&mut self, _target: &PurgeTarget) -> Result<PurgeMirror,String> { Err("errors.bulkUnsupported".into()) }
}
fn exact(asked: &[u32], proof: &[u32]) -> Vec<u32> {
    let proved: HashSet<_> = proof.iter().copied().collect();
    asked
        .iter()
        .copied()
        .filter(|u| proved.contains(u))
        .collect()
}
fn purge_counts(w: &mut Workflow) {
    let mut result = PurgeCounts::default();
    let mut resync = HashSet::new();
    let mut kept = HashSet::new();
    // Sent and not answered yet: in progress while the server phase runs, and a
    // failure only once that phase is over and no answer ever came (a resume).
    let sending = w.phase == "delete";
    for t in &w.purge_targets {
        // Each target lands in one count: a server delete that left the local
        // copy is neither removed nor a server failure.
        if t.approved() && !t.local_only() && t.local == PurgeEffect::Conflict { result.kept_local += 1; }
        else if (t.approved() && t.local != PurgeEffect::Conflict) || t.already_gone { result.deleted += 1; }
        else if t.refused || t.server == PurgeEffect::Failed || (t.server == PurgeEffect::Attempted && !sending) || t.local == PurgeEffect::Conflict { result.failed += 1; }
        if t.mirror == PurgeEffect::Queued { result.queued_backup += 1; }
        if t.needs_resync { resync.insert((&t.account_id,&t.mailbox)); }
        kept.extend(t.kept_twins.iter().map(|twin|(&t.account_id,twin)));
    }
    result.copies_kept = kept.len();
    result.needs_resync = resync.len();
    w.errors = result.failed;
    w.purge_result = Some(result);
}
/// `done` messages of the step `phase`, as a share of the whole run: every step
/// is an equal part of one bar, so a new step goes on where the last one ended.
pub fn run_share(action: Action, phase: &str, done: usize, total: usize) -> usize {
    let steps: &[&str] = match action {
        Action::Delete => &["delete"],
        Action::Archive => &["archive", "verify"],
        Action::ArchiveAndDelete => &["archive", "verify", "delete"],
        Action::ArchiveBackupDelete => &["archive", "verify", "copy", "delete"],
        Action::DeleteEverywhere => &["identify", "delete", "vault", "backup"],
    };
    let step = steps.iter().position(|s| *s == phase).unwrap_or(0);
    (step * total + done.min(total)) / steps.len()
}
/// Most targets one `Ports::purge_server_group` call carries.
pub const PURGE_SERVER_UNIT: usize = 100;
async fn purge_checkpoint(p: &mut impl Ports, w: &mut Workflow) -> Result<(),String> {
    purge_counts(w);
    p.checkpoint(w).await
}
async fn run_purge(p: &mut impl Ports,w: &mut Workflow,cancel: Arc<AtomicBool>,resume: bool) -> Result<(),String> {
    if !w.valid_for(&w.intent) { return Err("errors.bulkPendingInvalid".into()); }
    w.status = "starting".into(); w.phase = "identify".into();
    w.purge_current=None;
    let original=w.intent.clone();
    let hints=original.hint_map()?;
    purge_checkpoint(p,w).await?;
    p.purge_begin(&w.purge_targets,cancel.clone()).await?;
    for i in 0..w.purge_targets.len() {
        if cancelled(p,w,&cancel).await? { return Ok(()); }
        if w.purge_targets[i].skipped || w.purge_targets[i].refused || w.purge_targets[i].proof.is_some() { continue; }
        w.purge_current=Some(i);
        // An explicit Resume never reconstructs missing native authority.
        let target=&w.purge_targets[i];
        let hint = hints.get(&(target.account_id.as_str(),target.mailbox.as_str(),target.uid)).copied();
        let proof = if resume { Err("errors.bulkIdentityUncertain".into()) }
            else if let Some(hint) = hint { p.purge_prepare(&w.purge_targets[i],hint).await }
            else { Err("errors.bulkIdentityUncertain".into()) };
        match proof {
            Ok(prepared) => {
                let (proof,server_gone) = match prepared { Prepared::Live(proof)=>(proof,false), Prepared::ServerGone(proof)=>(proof,true) };
                // A server delete that already happened is recorded as done before
                // any effect, so neither this run nor a resume ever sends one.
                let server_proof = matches!(proof,PurgeProof::Server{..});
                w.purge_targets[i].proof = Some(proof);
                if !hint.is_some_and(|hint|w.purge_targets[i].proof_matches_hint(hint)) || (server_gone && !server_proof) {
                    w.purge_targets[i].proof = None;
                    w.purge_targets[i].refused = true;
                    w.purge_targets[i].needs_resync = true;
                    w.purge_targets[i].last_error = Some("errors.bulkIdentityChanged".into());
                } else if server_gone {
                    w.purge_targets[i].server = PurgeEffect::Complete;
                }
            }
            // Gone from the server and nothing local left: the same as a message
            // an earlier delete everywhere removed.
            Err(error) if error == ALREADY_GONE || error == SERVER_GONE => {
                // Skipped like any target with nothing left to do, and counted as deleted.
                w.purge_targets[i].skipped = true;
                w.purge_targets[i].already_gone = true;
            }
            Err(error) => {
                // Refused before any server command: without this line the log
                // shows nothing for a purge the user saw fail.
                tracing::warn!("bulk purge: refused uid {} in {}: {error}",w.purge_targets[i].uid,w.purge_targets[i].mailbox);
                w.purge_targets[i].refused = true;
                w.purge_targets[i].needs_resync = error.contains("Identity") || error.contains("LocalFolders");
                w.purge_targets[i].last_error = Some(error);
            }
        }
        purge_checkpoint(p,w).await?;
    }
    // Finish all server work before reaching any local or mirror effect.
    w.phase = "delete".into(); w.status = "deleting".into();
    purge_checkpoint(p,w).await?;
    // One provider call per folder (in bounded units), not one per message:
    // every target of the unit is recorded attempted before it is sent.
    let mut units: Vec<((String,String),Vec<usize>)> = vec![];
    for (i,t) in w.purge_targets.iter().enumerate() {
        if t.refused || t.skipped || t.local_only() || t.server != PurgeEffect::Pending { continue; }
        let key = (t.account_id.clone(),t.mailbox.clone());
        match units.iter_mut().find(|(k,members)| *k == key && members.len() < PURGE_SERVER_UNIT) {
            Some((_,members)) => members.push(i),
            None => units.push((key,vec![i])),
        }
    }
    for (_,members) in units {
        if cancelled(p,w,&cancel).await? { return Ok(()); }
        w.purge_current=members.first().copied();
        for &i in &members { w.purge_targets[i].server = PurgeEffect::Attempted; }
        purge_checkpoint(p,w).await?;
        let targets: Vec<PurgeTarget> = members.iter().map(|&i| w.purge_targets[i].clone()).collect();
        let answers = p.purge_server_group(&targets,cancel.clone()).await;
        for (n,&i) in members.iter().enumerate() {
            match answers.get(n) {
                Some(Ok(())) => w.purge_targets[i].server = PurgeEffect::Complete,
                Some(Err(error)) => {
                    tracing::warn!("bulk purge: server delete failed for uid {} in {}: {error}",w.purge_targets[i].uid,w.purge_targets[i].mailbox);
                    w.purge_targets[i].server = PurgeEffect::Failed; w.purge_targets[i].needs_resync=error.contains("Identity");w.purge_targets[i].last_error = Some(error.clone());
                }
                // Never sent: the port stopped before it.
                None => w.purge_targets[i].server = PurgeEffect::Pending,
            }
        }
        // Cancellation cannot bypass recording a completed remote effect.
        purge_checkpoint(p,w).await?;
    }
    w.phase = "vault".into();
    purge_checkpoint(p,w).await?;
    for i in 0..w.purge_targets.len() {
        if cancelled(p,w,&cancel).await? { return Ok(()); }
        if !w.purge_targets[i].approved() || w.purge_targets[i].local != PurgeEffect::Pending { continue; }
        w.purge_current=Some(i);
        w.purge_targets[i].local = PurgeEffect::Attempted;
        purge_checkpoint(p,w).await?;
        match p.purge_local(&w.purge_targets[i]).await {
            Ok(PurgeEffect::Complete) => w.purge_targets[i].local = PurgeEffect::Complete,
            Ok(PurgeEffect::Conflict) => w.purge_targets[i].local = PurgeEffect::Conflict,
            Ok(_) | Err(_) => w.purge_targets[i].local = PurgeEffect::Failed,
        }
        w.purge_targets[i].kept_twins = p.take_kept_twins();
        purge_checkpoint(p,w).await?;
    }
    w.phase = "backup".into();
    purge_checkpoint(p,w).await?;
    for i in 0..w.purge_targets.len() {
        if cancelled(p,w,&cancel).await? { return Ok(()); }
        let t = &w.purge_targets[i];
        if !t.approved() || matches!(t.local,PurgeEffect::Conflict|PurgeEffect::Attempted|PurgeEffect::Pending) || t.mirror != PurgeEffect::Pending { continue; }
        w.purge_current=Some(i);
        w.purge_targets[i].mirror = PurgeEffect::Attempted;
        purge_checkpoint(p,w).await?;
        let result=match p.purge_mirror(&w.purge_targets[i]).await {
            Ok(result) if matches!(result.outcome,PurgeEffect::Complete|PurgeEffect::Queued|PurgeEffect::Unconfigured|PurgeEffect::Unresolved)=>result,
            _=>PurgeMirror{outcome:PurgeEffect::Unresolved,removed:0,issue:Some("Worker".into())},
        };
        w.purge_targets[i].mirror=result.outcome;
        w.purge_targets[i].mirror_removed=result.removed;
        w.purge_targets[i].mirror_issue=result.issue;
        purge_checkpoint(p,w).await?;
    }
    if !cancelled(p,w,&cancel).await? {
        w.status = "complete".into();
        purge_checkpoint(p,w).await?;
    }
    Ok(())
}
fn remaining(g: &GroupState, action: Action) -> Group {
    let mut done: HashSet<_> = g.attempted.iter().chain(&g.deleted).copied().collect();
    if action == Action::Archive {
        done.extend(g.verified.iter().copied());
    }
    Group {
        uids: g
            .group
            .uids
            .iter()
            .copied()
            .filter(|u| !done.contains(u))
            .collect(),
        ..g.group.clone()
    }
}
async fn phase(
    p: &mut impl Ports,
    w: &mut Workflow,
    phase: &str,
    status: &str,
) -> Result<(), String> {
    w.phase = phase.into();
    w.status = status.into();
    if phase == "copy" || phase == "delete" {
        w.errors = 0;
    }
    p.checkpoint(w).await
}
async fn cancelled(p: &mut impl Ports, w: &mut Workflow, c: &AtomicBool) -> Result<bool, String> {
    if !c.load(Ordering::SeqCst) {
        return Ok(false);
    }
    w.status = "cancelled".into();
    p.checkpoint(w).await?;
    Ok(true)
}
pub async fn run(
    p: &mut impl Ports,
    w: &mut Workflow,
    cancel: Arc<AtomicBool>,
    resume: bool,
) -> Result<(), String> {
    let action = w.intent.action();
    if action == Action::DeleteEverywhere {
        return run_purge(p,w,cancel,resume).await;
    }
    w.result = ResultCounts::default();
    w.last_error = None;
    w.errors = 0;
    for g in &w.groups {
        w.result.removed += g.deleted.len();
        let deleted: HashSet<_> = g.deleted.iter().copied().collect();
        w.result.kept_delete_failed += g.attempted.iter().filter(|u| !deleted.contains(u)).count();
    }
    for group in &mut w.groups {
        group.eligible.clear();
        if action != Action::Archive {
            group.verified.clear();
            group.stored.clear();
        } else {
            group
                .stored
                .retain(|proof| group.verified.contains(&proof.uid));
        }
    }
    phase(p, w, "identify", "starting").await?;
    for i in 0..w.groups.len() {
        if cancelled(p, w, &cancel).await? {
            return Ok(());
        }
        let g = remaining(&w.groups[i], action);
        if g.uids.is_empty() {
            continue;
        }
        if resume && (w.groups[i].identity.is_none() || w.groups[i].origin.is_none()) {
            return Err("errors.bulkIdentityUncertain".into());
        }
        let (identity, origin) = p.identity(&g).await?;
        if w.groups[i]
            .origin
            .as_ref()
            .is_some_and(|old| old != &origin)
        {
            return Err("errors.bulkIdentityChanged".into());
        }
        w.groups[i].origin = Some(origin);
        if w.groups[i]
            .identity
            .as_ref()
            .is_some_and(|old| !old.matches(&identity, &g.uids))
        {
            return Err("errors.bulkIdentityChanged".into());
        }
        // Keep original evidence on resume, including identities of completed
        // targets, rather than replacing it with a partial current listing.
        if w.groups[i].identity.is_none() {
            w.groups[i].identity = Some(identity)
        }
        if action != Action::Archive {
            w.groups[i].verified.clear();
        }
        w.groups[i].eligible.clear();
        p.checkpoint(w).await?;
    }
    if action != Action::Delete {
        phase(p, w, "archive", "archiving").await?;
        for i in 0..w.groups.len() {
            if cancelled(p, w, &cancel).await? {
                return Ok(());
            }
            let g = remaining(&w.groups[i], action);
            if g.uids.is_empty() {
                continue;
            }
            let outcome = p
                .archive(
                    &g,
                    cancel.clone(),
                    w.groups[i]
                        .identity
                        .as_ref()
                        .ok_or("errors.bulkIdentityUncertain")?,
                )
                .await?;
            let asked: HashSet<_> = g.uids.iter().copied().collect();
            let mut seen = HashSet::new();
            w.groups[i].stored.extend(
                outcome
                    .stored
                    .into_iter()
                    .filter(|proof| asked.contains(&proof.uid) && seen.insert(proof.uid)),
            );
            w.errors += outcome.errors;
            if outcome.last_error.is_some() {
                w.last_error = outcome.last_error;
            }

            p.checkpoint(w).await?;
        }
        if cancelled(p, w, &cancel).await? {
            return Ok(());
        }
        phase(p, w, "verify", "verifying").await?;
        for i in 0..w.groups.len() {
            let g = remaining(&w.groups[i], action);
            if g.uids.is_empty() {
                continue;
            }
            let stored = &w.groups[i].stored;
            let admitted: HashSet<_> = stored.iter().map(|proof| proof.uid).collect();
            let requested = g.uids.len();
            let mut g = g;
            g.uids.retain(|uid| admitted.contains(uid));
            w.result.kept_not_archived += requested - g.uids.len();
            let proved = if g.uids.is_empty() {
                vec![]
            } else {
                p.verify(
                    &g,
                    w.groups[i]
                        .identity
                        .as_ref()
                        .ok_or("errors.bulkIdentityUncertain")?,
                    stored,
                )
                .await?
            };
            let verified = exact(&g.uids, &proved);
            w.result.kept_not_archived += g.uids.len() - verified.len();
            if action == Action::Archive {
                w.groups[i].verified.extend(verified);
            } else {
                w.groups[i].verified = verified;
            }
            p.checkpoint(w).await?;
            if cancelled(p, w, &cancel).await? {
                return Ok(());
            }
        }
    }
    if action == Action::Archive {
        w.status = "complete".into();
        return p.checkpoint(w).await;
    }
    if action == Action::ArchiveBackupDelete {
        phase(p, w, "copy", "backingUp").await?;
        let mut drive_gone = false;
        for i in 0..w.groups.len() {
            let asked = w.groups[i].verified.clone();
            let proofs: HashMap<_, _> = w.groups[i]
                .stored
                .iter()
                .map(|proof| (proof.uid, proof.clone()))
                .collect();
            for batch in asked.chunks(100) {
                if cancelled(p, w, &cancel).await? {
                    return Ok(());
                }
                if drive_gone {
                    w.result.kept_backup_unreachable += batch.len();
                    p.checkpoint(w).await?;
                    continue;
                }
                // Persist the copy intent as a bounded unit before external IO.
                p.checkpoint(w).await?;
                let batch_proofs: Vec<_> = batch
                    .iter()
                    .filter_map(|uid| proofs.get(uid).cloned())
                    .collect();
                match p.copy(&w.groups[i].group, batch, &batch_proofs).await {
                    Err(_) => {
                        drive_gone = true;
                        w.result.kept_backup_unreachable += batch.len()
                    }
                    Ok(proof) => {
                        if cancelled(p, w, &cancel).await? {
                            return Ok(());
                        }
                        let proved = exact(batch, &proof.verified);
                        let set: HashSet<_> = proved.iter().copied().collect();
                        for uid in batch.iter().filter(|u| !set.contains(u)) {
                            if proof.mismatched.contains(uid) {
                                w.result.kept_copy_mismatch += 1
                            } else if proof.missing.contains(uid) {
                                w.result.kept_not_archived += 1
                            } else {
                                w.result.kept_backup_unreachable += 1
                            }
                        }
                        w.groups[i].eligible.extend(proved);
                    }
                }
                p.checkpoint(w).await?;
            }
        }
    } else {
        for g in &mut w.groups {
            g.eligible = if action == Action::Delete {
                remaining(g, action).uids
            } else {
                g.verified.clone()
            };
        }
    }
    if cancelled(p, w, &cancel).await? {
        return Ok(());
    }
    phase(p, w, "delete", "deleting").await?;
    for i in 0..w.groups.len() {
        let uids = w.groups[i].eligible.clone();
        let proofs: HashMap<_, _> = w.groups[i]
            .stored
            .iter()
            .map(|proof| (proof.uid, proof.clone()))
            .collect();
        for batch in uids.chunks(5) {
            if cancelled(p, w, &cancel).await? {
                return Ok(());
            }
            w.groups[i].attempted.extend_from_slice(batch);
            p.checkpoint(w).await?;
            let batch_proofs: Vec<_> = batch
                .iter()
                .filter_map(|uid| proofs.get(uid).cloned())
                .collect();
            let deleted = p
                .delete(
                    &w.groups[i].group,
                    batch,
                    w.groups[i]
                        .identity
                        .as_ref()
                        .ok_or("errors.bulkIdentityUncertain")?,
                    action == Action::Delete,
                    cancel.clone(),
                    &batch_proofs,
                )
                .await?;
            let exact = exact(batch, &deleted);
            w.result.removed += exact.len();
            w.result.kept_delete_failed += batch.len() - exact.len();
            w.errors += batch.len() - exact.len();
            w.groups[i].deleted.extend(exact);
            p.checkpoint(w).await?;
        }
    }
    if !cancelled(p, w, &cancel).await? {
        w.status = "complete".into();
        p.checkpoint(w).await?
    }
    Ok(())
}
