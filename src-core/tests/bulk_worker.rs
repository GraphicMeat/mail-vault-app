use mailvault_core::bulk::{Action, FrozenIntent, Group, Scope};
use mailvault_core::bulk_worker::{
    self, ArchiveOutcome, CopyProof, Identity, Ports, StoredProof, Workflow,
    KeptTwin,PurgeTarget,PurgeProof,PurgeEffect,PurgeMirror,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
#[path="support/purge_oracle.rs"]
mod purge_oracle;

#[derive(Default)]
struct Fake {
    trace: Vec<Value>,
    checkpoints: Vec<Workflow>,
    copies: usize,
    missing: Option<u32>,
    drive_gone_at: Option<usize>,
    fail_checkpoint_at: Option<usize>,
    cancel_copy: Option<Arc<AtomicBool>>,
    stray: bool,
    fail_after_delete: bool,
    copy_partition: bool,
    fail_stage: Option<&'static str>,
    cancel_stage: Option<(&'static str, Arc<AtomicBool>)>,
    copy_mismatched: Vec<u32>,
    copy_missing: Vec<u32>,
    copy_failed: Vec<u32>,
    delete_failed: usize,
    archive_errors: usize,
    identity_override: Option<Identity>,
    origin_override: Option<String>,
    purge_local_conflict: bool,
    purge_prepare_error: Option<&'static str>,
    purge_server_gone: bool,
    kept_twins: Vec<KeptTwin>,
    prepared_override: Option<bulk_worker::Prepared>,
}
impl Ports for Fake {
    async fn checkpoint(&mut self, w: &Workflow) -> Result<(), String> {
        if self.fail_after_delete && self.trace.last().is_some_and(|e| e["effect"] == "delete" || e["effect"] == "server-delete") {
            return Err("disk full after remote reply".into());
        }
        if self.fail_checkpoint_at == Some(self.checkpoints.len() + 1) {
            return Err("disk full".into());
        }
        self.checkpoints.push(w.clone());
        Ok(())
    }
    async fn identity(&mut self, g: &Group) -> Result<(Identity, String), String> {
        if let Some(identity) = &self.identity_override {
            return Ok((identity.clone(), self.origin_override.clone().unwrap_or_else(|| "fake-origin".into())));
        }
        Ok((
            Identity::Imap {
                validity: 1,
                message_ids: g.uids.iter().map(|u| (*u, format!("<{u}@test>"))).collect(),
            },
            "fake-origin".into(),
        ))
    }
    async fn archive(
        &mut self,
        g: &Group,
        _cancel: Arc<AtomicBool>,
        _identity: &Identity,
    ) -> Result<ArchiveOutcome, String> {
        self.trace.push(json!({"effect":"archive","accountId":g.account_id,"mailbox":g.mailbox,"uids":g.uids,"background":true}));
        if let Some((phase, cancel)) = &self.cancel_stage {
            if *phase == "archive" {
                cancel.store(true, Ordering::SeqCst);
            }
        }
        if self.fail_stage == Some("archive") {
            return Err("archive failed".into());
        }
        Ok(ArchiveOutcome {
            stored: if self.archive_errors == 0 {
                g.uids
                    .iter()
                    .map(|uid| StoredProof {
                        uid: *uid,
                        name: format!("{uid}:2,A.eml"),
                        sha256: bulk_worker::bytes_hash(uid.to_string().as_bytes()),
                    })
                    .collect()
            } else {
                vec![]
            },
            errors: self.archive_errors,
            ..Default::default()
        })
    }
    async fn verify(
        &mut self,
        g: &Group,
        _identity: &Identity,
        _stored: &[StoredProof],
    ) -> Result<Vec<u32>, String> {
        self.trace.push(
            json!({"effect":"verify","accountId":g.account_id,"mailbox":g.mailbox,"uids":g.uids}),
        );
        if let Some((phase, cancel)) = &self.cancel_stage {
            if *phase == "verify" {
                cancel.store(true, Ordering::SeqCst);
            }
        }
        if self.fail_stage == Some("verify") {
            return Err("verify failed".into());
        }
        let mut v: Vec<_> = g
            .uids
            .iter()
            .copied()
            .filter(|u| Some(*u) != self.missing)
            .collect();
        if self.stray {
            v.extend([9999, 9999]);
        }
        Ok(v)
    }
    async fn copy(
        &mut self,
        g: &Group,
        uids: &[u32],
        _stored: &[StoredProof],
    ) -> Result<CopyProof, String> {
        self.trace.push(
            json!({"effect":"copy","accountId":g.account_id,"mailbox":g.mailbox,"uids":uids}),
        );
        self.copies += 1;
        if let Some((phase, cancel)) = &self.cancel_stage {
            if *phase == "copy" {
                cancel.store(true, Ordering::SeqCst);
            }
        }
        if let Some(c) = &self.cancel_copy {
            c.store(true, Ordering::SeqCst);
        }
        if self.drive_gone_at == Some(self.copies) {
            return Err("drive gone".into());
        }
        if self.copy_partition {
            return Ok(CopyProof {
                verified: vec![1, 1, 9999],
                mismatched: vec![2, 3],
                missing: vec![3, 4],
            });
        }
        Ok(CopyProof {
            verified: uids
                .iter()
                .copied()
                .filter(|u| {
                    !self.copy_mismatched.contains(u)
                        && !self.copy_missing.contains(u)
                        && !self.copy_failed.contains(u)
                })
                .chain([9999])
                .collect(),
            mismatched: self.copy_mismatched.clone(),
            missing: self.copy_missing.clone(),
        })
    }
    async fn delete(
        &mut self,
        g: &Group,
        uids: &[u32],
        _identity: &Identity,
        bin: bool,
        _cancel: Arc<AtomicBool>,
        _stored: &[StoredProof],
    ) -> Result<Vec<u32>, String> {
        self.trace.push(json!({"effect":"delete","accountId":g.account_id,"mailbox":g.mailbox,"uids":uids,"bin":bin}));
        if let Some((phase, cancel)) = &self.cancel_stage {
            if *phase == "delete" {
                cancel.store(true, Ordering::SeqCst);
            }
        }
        if self.fail_stage == Some("delete") {
            return Err("delete failed".into());
        }
        Ok(uids
            .iter()
            .copied()
            .take(uids.len().saturating_sub(self.delete_failed))
            .collect())
    }
    async fn purge_prepare(&mut self,t:&PurgeTarget,_:&mailvault_core::bulk::TargetHint)->Result<bulk_worker::Prepared,String> {
        if let Some(error)=self.purge_prepare_error {return Err(error.into());}
        if let Some(prepared)=&self.prepared_override {return Ok(prepared.clone());}
        let (mut identity,origin)=self.identity(&t.group()).await?;
        if let Identity::Imap{message_ids,..}=&mut identity {
            for id in message_ids.values_mut() {*id=mailvault_core::maildir::normalize_message_id(id);}
        }
        let proof=PurgeProof::Server{email:"me@mock.test".into(),origin,identity,stored:Some(StoredProof{uid:t.uid,name:format!("{}.eml",t.uid),sha256:bulk_worker::bytes_hash(t.uid.to_string().as_bytes())})};
        Ok(if self.purge_server_gone {bulk_worker::Prepared::ServerGone(proof)} else {bulk_worker::Prepared::Live(proof)})
    }
    async fn purge_server(&mut self,t:&PurgeTarget,_:Arc<AtomicBool>)->Result<(),String> {
        self.trace.push(json!({"effect":"server-delete","accountId":t.account_id,"uid":t.uid,"mailbox":t.mailbox,"permanent":true,"options":{"bin":false}}));
        if self.fail_stage==Some("delete") {Err("server refused".into())} else {Ok(())}
    }
    async fn purge_local(&mut self,t:&PurgeTarget)->Result<PurgeEffect,String> {
        if self.purge_local_conflict {return Ok(PurgeEffect::Conflict);}
        self.trace.push(json!({"effect":"vault-delete","accountId":t.account_id,"mailbox":t.mailbox,"uids":[t.uid]}));
        if self.fail_stage==Some("local") {Err("local IO".into())} else {Ok(PurgeEffect::Complete)}
    }
    fn take_kept_twins(&mut self)->Vec<KeptTwin> {self.kept_twins.clone()}
    async fn purge_mirror(&mut self,t:&PurgeTarget)->Result<PurgeMirror,String> {
        self.trace.push(json!({"effect":"mirror-purge","email":"me@mock.test","mailbox":t.mailbox,"uids":[t.uid]}));
        Ok(PurgeMirror{outcome:PurgeEffect::Complete,removed:1,issue:None})
    }
}
fn work(action: Action, keys: Vec<Value>) -> Workflow {
    Workflow::new(FrozenIntent::freeze(
        action,
        Scope {
            account_id: Some("acc1".into()),
            mailbox: Some("INBOX".into()),
            spans: false,
            keys,
            target_hints: Vec::new(),
        },
        &["acc1".into(), "acc2".into()],
        &[],
    ))
}
async fn run(w: &mut Workflow, f: &mut Fake) -> Result<(), String> {
    bulk_worker::run(f, w, Arc::new(AtomicBool::new(false)), false).await
}
#[tokio::test]
async fn purge_everywhere_matches_actual_js_imap_oracle() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/purge-everywhere-cases.json")).unwrap();
    let case = fixture["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "imap-equal")
        .unwrap();
    let mut scope = case["selected"]["scope"].clone();
    scope["keys"] = case["selected"]["keys"].clone();
    let account = scope["accountId"].clone();
    let mailbox = scope["mailbox"].clone();
    // Native prerequisites supplement the historical fixture; its effects
    // and result remain the actual JS answers.
    scope["targetHints"] = json!([{"accountId":account,"mailbox":mailbox,"uid":1,
        "messageIdPresent":true,"messageId":"m1@mock",
        "nativeIdentity":{"accountId":account,"mailbox":mailbox,"uidValidity":1,"originHash":"fake-origin"}}]);
    let scope: Scope = serde_json::from_value(scope).unwrap();
    let accounts = vec![scope.account_id.clone().unwrap()];
    let mut work = Workflow::new(FrozenIntent::freeze(
        Action::DeleteEverywhere,
        scope,
        &accounts,
        &[],
    ));
    let mut ports = Fake {
        identity_override: Some(Identity::Imap {validity:1,message_ids:HashMap::from([(1,"m1@mock".into())])}),
        ..Default::default()
    };

    run(&mut work, &mut ports)
        .await
        .expect("native purge must execute the actual JS imap-equal oracle");

    // Compare only native mail effects. Presentation, refreshes and legacy
    // provenance reads remain in the immutable JS corpus, outside this seam.
    let expected: Vec<_> = case["effects"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|effect| {
            matches!(
                effect["effect"].as_str(),
                Some("server-delete" | "vault-delete" | "mirror-purge")
            )
        })
        .map(|effect| {
            let mut effect = effect.clone();
            let object = effect.as_object_mut().unwrap();
            object.remove("order");
            object.remove("reply");
            effect
        })
        .collect();
    assert_eq!(ports.trace, expected);
    assert_eq!(serde_json::to_value(&work).unwrap()["purgeResult"], case["result"]);
    assert_eq!(work.status, "complete");
}
/// The chip's bar is one walk from 0 to the whole run. Each step used to count
/// from 0 again, so a delete everywhere filled the bar four times over.
#[tokio::test]
async fn the_bar_walks_once_through_the_whole_run() {
    let hint = |uid: u32| json!({"accountId":"acc1","mailbox":"INBOX","uid":uid,"messageIdPresent":true,"messageId":format!("{uid}@test"),
        "nativeIdentity":{"accountId":"acc1","mailbox":"INBOX","uidValidity":1,"originHash":"fake-origin"}});
    for action in [Action::DeleteEverywhere, Action::Archive, Action::Delete, Action::ArchiveAndDelete, Action::ArchiveBackupDelete] {
        let scope: Scope = serde_json::from_value(json!({"accountId":"acc1","mailbox":"INBOX","keys":(1..=8).collect::<Vec<u32>>(),
            "targetHints":(1..=8).map(hint).collect::<Vec<_>>()})).unwrap();
        let mut work = Workflow::new(FrozenIntent::freeze(action, scope, &["acc1".into()], &[]));
        let mut ports = Fake::default();
        run(&mut work, &mut ports).await.unwrap();
        let seen: Vec<(String, usize)> = ports.checkpoints.iter().map(|w| (w.phase.clone(), w.run_completed(8))).collect();
        assert!(seen.windows(2).all(|w| w[0].1 <= w[1].1), "{action:?} went back: {seen:?}");
        assert_eq!((seen[0].1, seen.last().unwrap().1), (0, 8), "{action:?}: {seen:?}");
        // Full only once the last step is through, so no step stands at 100%.
        let last = seen.last().unwrap().0.clone();
        assert!(seen.iter().all(|(phase, n)| *n < 8 || *phase == last), "{action:?}: {seen:?}");
        assert_eq!(work.completed_keys().len(), 8);
    }
}
#[tokio::test]
async fn purge_original_generation_and_origin_conflicts_have_no_effects() {
    for (validity, origin) in [(2,"fake-origin"),(1,"different-origin")] {
        let scope: Scope = serde_json::from_value(json!({"accountId":"acc1","mailbox":"INBOX","keys":[1],
            "targetHints":[{"accountId":"acc1","mailbox":"INBOX","uid":1,"messageIdPresent":true,"messageId":"1@test",
                "nativeIdentity":{"accountId":"acc1","mailbox":"INBOX","uidValidity":1,"originHash":"fake-origin"}}]})).unwrap();
        let mut work = Workflow::new(FrozenIntent::freeze(Action::DeleteEverywhere,scope,&["acc1".into()],&[]));
        let mut ports = Fake {identity_override:Some(Identity::Imap{validity,message_ids:HashMap::from([(1,"1@test".into())])}),origin_override:Some(origin.into()),..Default::default()};
        let outcome = run(&mut work,&mut ports).await;
        assert!(ports.trace.is_empty(), "conflicting original target performed mail effects");
        if outcome.is_ok() {
            assert_eq!(serde_json::to_value(&work).unwrap()["purgeResult"]["failed"],1);
        }
    }
}
fn purge_work() -> Workflow {
    let scope:Scope=serde_json::from_value(json!({"accountId":"acc1","mailbox":"INBOX","keys":[1],"targetHints":[{
        "accountId":"acc1","mailbox":"INBOX","uid":1,"messageIdPresent":true,"messageId":"1@test",
        "nativeIdentity":{"accountId":"acc1","mailbox":"INBOX","uidValidity":1,"originHash":"fake-origin"}}]})).unwrap();
    Workflow::new(FrozenIntent::freeze(Action::DeleteEverywhere,scope,&["acc1".into()],&[]))
}
#[tokio::test]
async fn purge_server_failure_and_local_conflict_never_reach_mirror() {
    for conflict in [false,true] {
        let mut w=purge_work();
        let mut f=Fake{fail_stage:(!conflict).then_some("delete"),purge_local_conflict:conflict,..Default::default()};
        run(&mut w,&mut f).await.unwrap();
        assert_eq!(f.trace.len(),1);
        assert_eq!(f.trace[0]["effect"],"server-delete");
        // One message lands in exactly one count: a server delete that went
        // through but left the local copy is neither removed nor a server failure.
        let counts=w.purge_result.as_ref().unwrap();
        assert_eq!((counts.deleted,counts.failed,counts.kept_local),(0,usize::from(!conflict),usize::from(conflict)),"conflict={conflict}");
    }
}
/// Every checkpoint is what the progress window shows. A delete that was sent
/// and not answered yet is in progress, not failed: the window said "4 email(s)
/// failed" in the middle of a run that removed all of them.
/// Two of the run's messages may each have found the same unproved copy: one copy stayed.
#[tokio::test]
async fn a_copy_two_messages_left_is_kept_once() {
    let hint=|uid:u32|json!({"accountId":"acc1","mailbox":"INBOX","uid":uid,"messageIdPresent":true,"messageId":format!("{uid}@test"),
        "nativeIdentity":{"accountId":"acc1","mailbox":"INBOX","uidValidity":1,"originHash":"fake-origin"}});
    let scope:Scope=serde_json::from_value(json!({"accountId":"acc1","mailbox":"INBOX","keys":[1,2],"targetHints":[hint(1),hint(2)]})).unwrap();
    let mut w=Workflow::new(FrozenIntent::freeze(Action::DeleteEverywhere,scope,&["acc1".into()],&[]));
    let twin=|uid|KeptTwin{mailbox:"[Gmail]/All Mail".into(),uid};
    let mut f=Fake{kept_twins:vec![twin(7),twin(8)],..Default::default()};
    run(&mut w,&mut f).await.unwrap();
    assert_eq!(w.purge_targets.iter().map(|t|t.kept_twins.len()).collect::<Vec<_>>(),[2,2]);
    assert_eq!(json!(w.purge_result)["copiesKept"],json!(2));
}

#[tokio::test]
async fn a_clean_purge_never_shows_a_failure_while_it_runs() {
    let mut w=purge_work();
    let mut f=Fake::default();
    run(&mut w,&mut f).await.unwrap();
    assert!(f.checkpoints.iter().any(|c|c.purge_targets[0].server==PurgeEffect::Attempted),"the run passed through an unanswered delete");
    let shown:Vec<_>=f.checkpoints.iter().map(|c|(c.phase.clone(),c.errors,c.purge_result.as_ref().unwrap().failed)).collect();
    assert!(shown.iter().all(|(_,errors,failed)|(*errors,*failed)==(0,0)),"{shown:?}");
}
/// The server no longer holds the message in that folder under the same
/// generation (Gmail's Trash expiry, a delete in another client) and nothing
/// local is left: done, counted deleted, never refused or "needs resync", and
/// nothing is sent to the server.
#[tokio::test]
async fn purge_of_a_message_the_server_no_longer_holds_is_deleted_without_effects() {
    let mut w=purge_work();
    let mut f=Fake{purge_prepare_error:Some("errors.bulkServerGone"),..Default::default()};
    run(&mut w,&mut f).await.unwrap();
    assert!(f.trace.is_empty(),"no server, vault or mirror effect: {:?}",f.trace);
    let t=&w.purge_targets[0];
    assert!(!t.refused && !t.needs_resync && t.already_gone && t.last_error.is_none(),"{t:?}");
    assert_eq!(json!(w.purge_result),json!({"deleted":1,"failed":0,"queuedBackup":0,"needsResync":0}));
    assert_eq!(w.completed_keys().len(),1);
}
/// The same, with a vault copy left: the server delete is recorded as done at
/// prepare (so a resume never sends one either) and the vault and backup
/// copies go as for any delete everywhere.
#[tokio::test]
async fn purge_of_a_message_the_server_no_longer_holds_still_removes_the_vault_copy() {
    let mut w=purge_work();
    let mut f=Fake{purge_server_gone:true,..Default::default()};
    run(&mut w,&mut f).await.unwrap();
    let effects:Vec<_>=f.trace.iter().map(|e|e["effect"].as_str().unwrap()).collect();
    assert_eq!(effects,["vault-delete","mirror-purge"],"no server delete: {:?}",f.trace);
    assert!(f.checkpoints.iter().all(|c|c.purge_targets[0].server!=PurgeEffect::Attempted),"the server step is never attempted");
    let t=&w.purge_targets[0];
    assert_eq!((t.server,t.local,t.refused,t.needs_resync),(PurgeEffect::Complete,PurgeEffect::Complete,false,false));
    assert_eq!(json!(w.purge_result),json!({"deleted":1,"failed":0,"queuedBackup":0,"needsResync":0}));
    // A resume from the checkpoint written right after prepare sends nothing to the server.
    let mut durable=f.checkpoints.iter().find(|c|c.purge_targets[0].proof.is_some()).unwrap().clone();
    let mut resumed=Fake::default();
    bulk_worker::run(&mut resumed,&mut durable,Arc::new(AtomicBool::new(false)),true).await.unwrap();
    assert!(resumed.trace.iter().all(|e|e["effect"]!="server-delete"),"{:?}",resumed.trace);
}
/// A server-gone answer whose proof does not match the original selection is
/// still refused as changed, with no effect.
#[tokio::test]
async fn purge_server_gone_with_a_mismatched_proof_stays_refused() {
    let mut w=purge_work();
    let mut f=Fake{purge_server_gone:true,identity_override:Some(Identity::Imap{validity:2,message_ids:HashMap::from([(1,"1@test".into())])}),..Default::default()};
    run(&mut w,&mut f).await.unwrap();
    assert!(f.trace.is_empty(),"{:?}",f.trace);
    let t=&w.purge_targets[0];
    assert!(t.refused && t.proof.is_none() && t.server==PurgeEffect::Pending,"{t:?}");
    assert_eq!(t.last_error.as_deref(),Some("errors.bulkIdentityChanged"));
}
/// "Server gone" only ever names a server proof. One carrying a local proof
/// (a valid compose receipt the original selection would accept) is refused,
/// with no effect, rather than skipping a server step it never had.
#[tokio::test]
async fn purge_server_gone_carrying_a_local_proof_is_refused() {
    let mut scope=purge_work().intent.scope().clone();scope.target_hints[0].native_identity=None;
    let mut w=Workflow::new(FrozenIntent::freeze(Action::DeleteEverywhere,scope,&[],&[]));
    let raw=b"Message-ID: <1@test>\r\n\r\noriginal local bytes";
    let receipt_scope=mailvault_core::app_db::compose_receipts::Scope::new("acc1","INBOX",1,"1@test").unwrap();
    let receipt=mailvault_core::app_db::compose_receipts::Receipt::present(mailvault_core::app_db::compose_receipts::Identity::from_bytes(receipt_scope,raw).unwrap());
    let local=PurgeProof::Local{email:Some("me@mock.test".into()),receipt,stored:Some(StoredProof{uid:1,name:"1.eml".into(),sha256:bulk_worker::bytes_hash(raw)})};
    // The control: the same proof answered as live is accepted and removed locally.
    let mut live=w.clone();
    let mut f=Fake{prepared_override:Some(bulk_worker::Prepared::Live(local.clone())),..Default::default()};
    run(&mut live,&mut f).await.unwrap();
    assert_eq!(live.purge_result.as_ref().unwrap().deleted,1,"control: {:?}",live.purge_targets[0]);
    let mut f=Fake{prepared_override:Some(bulk_worker::Prepared::ServerGone(local)),..Default::default()};
    run(&mut w,&mut f).await.unwrap();
    assert!(f.trace.is_empty(),"{:?}",f.trace);
    let t=&w.purge_targets[0];
    assert!(t.refused && t.proof.is_none() && t.server==PurgeEffect::Pending,"{t:?}");
    assert_eq!(t.last_error.as_deref(),Some("errors.bulkIdentityChanged"));
}
#[test]
fn purge_counts_kept_local_is_omitted_from_the_result_when_zero() {
    assert_eq!(json!(purge_work().purge_result),json!({"deleted":0,"failed":0,"queuedBackup":0,"needsResync":0}));
}
#[tokio::test]
async fn purge_post_server_checkpoint_failure_and_resume_preserve_uncertainty() {
    let mut w=purge_work();
    let mut f=Fake{fail_after_delete:true,..Default::default()};
    assert!(run(&mut w,&mut f).await.is_err());
    assert_eq!(f.trace.len(),1);
    let mut durable=f.checkpoints.last().unwrap().clone();
    assert_eq!(durable.purge_targets[0].server,PurgeEffect::Attempted);
    let mut resumed=Fake::default();
    bulk_worker::run(&mut resumed,&mut durable,Arc::new(AtomicBool::new(false)),true).await.unwrap();
    assert!(resumed.trace.is_empty());
    assert_eq!(durable.purge_targets[0].server,PurgeEffect::Attempted);
    assert_eq!(durable.purge_result.unwrap().failed,1);
}
#[tokio::test]
async fn purge_retained_local_conflict_is_refused_without_server_or_mirror_effects() {
    let mut scope=purge_work().intent.scope().clone();scope.target_hints[0].native_identity=None;
    let mut w=Workflow::new(FrozenIntent::freeze(Action::DeleteEverywhere,scope,&[],&[]));
    let raw=b"Message-ID: <1@test>\r\n\r\noriginal local bytes";
    let scope=mailvault_core::app_db::compose_receipts::Scope::new("acc1","INBOX",1,"1@test").unwrap();
    let receipt=mailvault_core::app_db::compose_receipts::Receipt::present(mailvault_core::app_db::compose_receipts::Identity::from_bytes(scope,raw).unwrap());
    w.purge_targets[0].proof=Some(PurgeProof::Local{email:Some("me@mock.test".into()),receipt,stored:Some(StoredProof{uid:1,name:"1.eml".into(),sha256:bulk_worker::bytes_hash(raw)})});
    let mut f=Fake{purge_local_conflict:true,..Default::default()};
    run(&mut w,&mut f).await.unwrap();
    assert!(f.trace.is_empty());assert!(w.completed_keys().is_empty());
    assert_eq!(json!(w.purge_result),json!({"deleted":0,"failed":1,"queuedBackup":0,"needsResync":0}));
}
#[test]
fn purge_supported_pending_keeps_unknown_nested_identity_as_unresolved_evidence() {
    let dir=tempfile::tempdir().unwrap();let mut w=purge_work();
    w.purge_targets[0].proof=Some(PurgeProof::Server{email:"me@mock.test".into(),origin:"fake-origin".into(),identity:Identity::Imap{validity:1,message_ids:HashMap::from([(1,"1@test".into())])},stored:None});
    let mut owner=mailvault_core::bulk::Coordinator::load(dir.path());owner.claim(dir.path(),"nested",w.intent.clone()).unwrap();owner.checkpoint(dir.path(),"nested",&w).unwrap();
    let mut raw=mailvault_core::op_journal::pending_operation_read(dir.path()).unwrap().unwrap();
    raw["worker"]["purgeTargets"][0]["proof"]["identity"]["futureConstraint"]=json!("retained unknown evidence");
    mailvault_core::op_journal::pending_operation_save(dir.path(),&raw).unwrap();
    let mut reopened=mailvault_core::bulk::Coordinator::load(dir.path());
    assert!(reopened.status(dir.path()).is_err());assert!(reopened.resume_worker(dir.path(),"nested").is_err());
    assert_eq!(mailvault_core::op_journal::pending_operation_read(dir.path()).unwrap(),Some(raw));
}
/// A finished delete everywhere stays on disk until the next bulk action claims
/// over it. The record an earlier build wrote has no `alreadyGone`; a build that
/// writes the key into every target makes that record read back different from
/// what is on disk, and a delete record that does is refused as invalid, which
/// refuses every later bulk start until it is cleared.
#[test]
fn purge_pending_written_before_already_gone_existed_still_loads() {
    let dir=tempfile::tempdir().unwrap();let w=purge_work();
    let mut owner=mailvault_core::bulk::Coordinator::load(dir.path());owner.claim(dir.path(),"old-build",w.intent.clone()).unwrap();owner.checkpoint(dir.path(),"old-build",&w).unwrap();
    let mut raw=mailvault_core::op_journal::pending_operation_read(dir.path()).unwrap().unwrap();
    for target in raw["worker"]["purgeTargets"].as_array_mut().unwrap() {target.as_object_mut().unwrap().remove("alreadyGone");}
    mailvault_core::op_journal::pending_operation_save(dir.path(),&raw).unwrap();
    let mut reopened=mailvault_core::bulk::Coordinator::load(dir.path());
    let status=reopened.status(dir.path());
    assert!(status.is_ok(),"a record an older build wrote reads as invalid: {status:?}");
    assert_eq!(mailvault_core::op_journal::pending_operation_read(dir.path()).unwrap(),Some(raw));
}
#[test]
fn purge_nonfile_uid_artifact_is_never_confirmed_absence() {
    let dir=tempfile::tempdir().unwrap();let mailbox=mailvault_core::message_store::mailbox_dir(dir.path(),"acc","INBOX");
    let candidate=mailbox.join("cur").join(mailvault_core::message_store::entry_name(7,&[]));
    std::fs::create_dir_all(&candidate).unwrap();
    assert_eq!(mailvault_core::message_store::read_uid_artifacts(dir.path(),"acc","INBOX",7).unwrap_err().kind(),std::io::ErrorKind::InvalidData);
    assert!(candidate.is_dir());
}
#[cfg(unix)]
#[test]
fn purge_directory_alias_cannot_supply_local_byte_authority() {
    let dir=tempfile::tempdir().unwrap();let outside=tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("7.eml"),b"outside bytes").unwrap();
    let mailbox=mailvault_core::message_store::mailbox_dir(dir.path(),"acc","INBOX");std::fs::create_dir_all(&mailbox).unwrap();
    std::os::unix::fs::symlink(outside.path(),mailbox.join("cur")).unwrap();
    assert_eq!(mailvault_core::message_store::read_uid_artifacts(dir.path(),"acc","INBOX",7).unwrap_err().kind(),std::io::ErrorKind::InvalidData);
    assert_eq!(std::fs::read(outside.path().join("7.eml")).unwrap(),b"outside bytes");
}
#[tokio::test]
async fn four_mode_effect_order_matches_actual_manager_fixture() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/bulk-operation-cases.json")).unwrap();
    for (name, action) in [
        ("archive", Action::Archive),
        ("delete", Action::Delete),
        ("archive_and_delete", Action::ArchiveAndDelete),
        ("archive_backup_delete", Action::ArchiveBackupDelete),
    ] {
        let c = fixture["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let mut w = work(action, c["keys"].as_array().unwrap().clone());
        let mut f = Fake::default();
        run(&mut w, &mut f).await.unwrap();
        let expected: Vec<_> = c["trace"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["effect"] != "clear")
            .cloned()
            .collect();
        let actual: Vec<_> = f
            .trace
            .into_iter()
            .filter(|e| action != Action::Archive || e["effect"] != "verify")
            .collect();
        assert_eq!(actual, expected, "{name}");
        assert_eq!(w.status, "complete");
    }
}
#[tokio::test]
async fn lost_drive_keeps_prior_proved_batches_only() {
    let mut w = work(
        Action::ArchiveBackupDelete,
        (1..=201).map(|u| json!(u)).collect(),
    );
    let mut f = Fake {
        drive_gone_at: Some(2),
        ..Default::default()
    };
    run(&mut w, &mut f).await.unwrap();
    assert_eq!(
        f.trace
            .iter()
            .filter(|e| e["effect"] == "copy")
            .map(|e| e["uids"].as_array().unwrap().len())
            .collect::<Vec<_>>(),
        vec![100, 100]
    );
    assert_eq!(w.result.removed, 100);
    assert_eq!(w.result.kept_backup_unreachable, 101);
    assert!(f
        .trace
        .iter()
        .filter(|e| e["effect"] == "delete")
        .flat_map(|e| e["uids"].as_array().unwrap())
        .all(|u| u.as_u64().unwrap() <= 100));
}
#[tokio::test]
async fn cancellation_drains_copy_before_no_more_effects() {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut w = work(Action::ArchiveBackupDelete, vec![json!(1)]);
    let mut f = Fake {
        cancel_copy: Some(cancel.clone()),
        ..Default::default()
    };
    bulk_worker::run(&mut f, &mut w, cancel, false)
        .await
        .unwrap();
    assert_eq!(w.status, "cancelled");
    assert!(!f.trace.iter().any(|e| e["effect"] == "delete"));
}
#[tokio::test]
async fn stray_duplicate_proofs_cannot_widen_frozen_selection() {
    let mut w = work(Action::ArchiveBackupDelete, vec![json!(1), json!(2)]);
    let mut f = Fake {
        stray: true,
        missing: Some(2),
        ..Default::default()
    };
    run(&mut w, &mut f).await.unwrap();
    assert_eq!(w.result.removed, 1);
    assert_eq!(w.result.kept_not_archived, 1);
    assert_eq!(w.groups[0].deleted, vec![1]);
}
#[tokio::test]
async fn checkpoint_failure_prevents_next_effect() {
    let mut w = work(Action::Delete, vec![json!(1)]);
    let mut f = Fake {
        fail_checkpoint_at: Some(1),
        ..Default::default()
    };
    assert!(run(&mut w, &mut f).await.is_err());
    assert!(f.trace.is_empty());
}
#[tokio::test]
async fn uncertain_delete_is_never_blindly_replayed_on_resume() {
    let mut w = work(Action::Delete, vec![json!(1), json!(2)]);
    w.groups[0].identity = Some(Identity::Imap {
        validity: 1,
        message_ids: HashMap::from([(1, "<1@test>".into()), (2, "<2@test>".into())]),
    });
    w.groups[0].origin = Some("fake-origin".into());
    w.groups[0].attempted = vec![1];
    let mut f = Fake::default();
    bulk_worker::run(&mut f, &mut w, Arc::new(AtomicBool::new(false)), true)
        .await
        .unwrap();
    assert_eq!(w.result.removed, 1);
    assert_eq!(w.result.kept_delete_failed, 1);
    assert_eq!(w.groups[0].deleted, vec![2]);
}
#[tokio::test]
async fn resumed_work_requires_original_identity_even_for_archive() {
    for action in [
        Action::Archive,
        Action::Delete,
        Action::ArchiveAndDelete,
        Action::ArchiveBackupDelete,
    ] {
        let mut w = work(action, vec![json!(1)]);
        let mut f = Fake::default();
        assert!(
            bulk_worker::run(&mut f, &mut w, Arc::new(AtomicBool::new(false)), true)
                .await
                .is_err()
        );
        assert!(f.trace.is_empty());
    }
}
#[tokio::test]
async fn copy_outcomes_partition_every_exact_target_once() {
    let mut w = work(
        Action::ArchiveBackupDelete,
        (1..=5).map(|u| json!(u)).collect(),
    );
    let mut f = Fake {
        copy_partition: true,
        ..Default::default()
    };
    run(&mut w, &mut f).await.unwrap();
    assert_eq!(w.result.removed, 1);
    assert_eq!(w.result.kept_copy_mismatch, 2);
    assert_eq!(w.result.kept_not_archived, 1);
    assert_eq!(w.result.kept_backup_unreachable, 1);
}
#[tokio::test]
async fn failure_after_remote_delete_stops_next_unit_and_retains_uncertainty() {
    let mut w = work(Action::Delete, (1..=11).map(|u| json!(u)).collect());
    let mut f = Fake {
        fail_after_delete: true,
        ..Default::default()
    };
    assert!(run(&mut w, &mut f).await.is_err());
    assert_eq!(
        f.trace.iter().filter(|e| e["effect"] == "delete").count(),
        1
    );
    let durable = f.checkpoints.last().unwrap();
    assert_eq!(durable.groups[0].attempted, vec![1, 2, 3, 4, 5]);
    assert!(durable.groups[0].deleted.is_empty());
}
#[tokio::test]
async fn thrown_phase_failures_stop_later_mail_effects() {
    for stage in ["archive", "verify", "delete"] {
        let mut w = work(
            Action::ArchiveAndDelete,
            vec![json!(1), json!("acc2:INBOX:1")],
        );
        let mut f = Fake {
            fail_stage: Some(stage),
            ..Default::default()
        };
        assert!(run(&mut w, &mut f).await.is_err(), "{stage}");
        let deletes = f.trace.iter().filter(|e| e["effect"] == "delete").count();
        assert_eq!(deletes, usize::from(stage == "delete"));
    }
}

#[test]
fn provider_origin_keeps_secret_refresh_but_rejects_retargeting() {
    let config:mailvault_core::imap::ImapConfig=serde_json::from_value(json!({"email":"me@example.test","imapHost":"mail.example.test","password":"old","oauth2AccessToken":"old-token"})).unwrap();
    let origin = bulk_worker::origin_hash(&config);
    let mut refreshed = config.clone();
    refreshed.password = Some("new".into());
    refreshed.access_token = Some("new-token".into());
    assert_eq!(bulk_worker::origin_hash(&refreshed), origin);
    refreshed.host = "other.example.test".into();
    assert_ne!(bulk_worker::origin_hash(&refreshed), origin);
    let mut changed = config;
    changed.email = "someone@example.test".into();
    assert_ne!(bulk_worker::origin_hash(&changed), origin);
    assert!(!origin.contains("example.test"));
    assert_eq!(origin.len(), 64);
}

#[tokio::test]
async fn archive_resume_preserves_exact_completed_folder_identities() {
    let mut w = work(
        Action::Archive,
        vec![json!("acc1:INBOX:1"), json!("acc2:Sent:1")],
    );
    w.groups[0].verified = vec![1];
    w.groups[0].stored = vec![StoredProof {
        uid: 1,
        name: "1:2,A.eml".into(),
        sha256: bulk_worker::bytes_hash(b"1"),
    }];
    for group in &mut w.groups {
        group.identity = Some(Identity::Imap {
            validity: 1,
            message_ids: HashMap::from([(1, "<1@test>".into())]),
        });
        group.origin = Some("fake-origin".into());
    }
    let mut f = Fake::default();
    bulk_worker::run(&mut f, &mut w, Arc::new(AtomicBool::new(false)), true)
        .await
        .unwrap();
    assert!(f.trace.iter().all(|e| e["accountId"] == "acc2"));
    assert_eq!(
        w.completed_keys(),
        vec![json!("acc1:INBOX:1"), json!("acc2:Sent:1")]
    );
}

#[tokio::test]
async fn fully_attempted_group_cannot_reenter_stale_copy_or_delete_lists() {
    for action in [Action::ArchiveAndDelete, Action::ArchiveBackupDelete] {
        let mut w = work(action, vec![json!(1)]);
        w.groups[0].attempted = vec![1];
        w.groups[0].verified = vec![1];
        w.groups[0].stored = vec![StoredProof {
            uid: 1,
            name: "1:2,A.eml".into(),
            sha256: bulk_worker::bytes_hash(b"1"),
        }];
        w.groups[0].eligible = vec![1];
        let mut f = Fake::default();
        bulk_worker::run(&mut f, &mut w, Arc::new(AtomicBool::new(false)), true)
            .await
            .unwrap();
        assert!(f.trace.is_empty());
        assert_eq!(w.result.kept_delete_failed, 1);
        assert_eq!(w.result.removed, 0);
    }
}
fn normalized_trace(trace: &[Value], action: Action) -> Vec<Value> {
    let mut normalized: Vec<Value> = vec![];
    for effect in trace.iter().filter(|effect| {
        effect["effect"] != "clear" && !(action == Action::Archive && effect["effect"] == "verify")
    }) {
        if effect["effect"] == "delete" {
            if let Some(previous) = normalized.last_mut().filter(|previous| {
                previous["effect"] == "delete"
                    && previous["accountId"] == effect["accountId"]
                    && previous["mailbox"] == effect["mailbox"]
                    && previous["bin"] == effect["bin"]
            }) {
                previous["uids"]
                    .as_array_mut()
                    .unwrap()
                    .extend(effect["uids"].as_array().unwrap().iter().cloned());
                continue;
            }
        }
        normalized.push(effect.clone());
    }
    normalized
}
#[tokio::test]
async fn captured_failure_copy_and_cancel_mail_decisions_match_real_js() {
    let corpus: Value =
        serde_json::from_str(include_str!("fixtures/bulk-operation-cases.json")).unwrap();
    for name in [
        "verify-subset",
        "copy-201",
        "copy-partition",
        "copy-drive-gone-later",
        "copy-drive-gone-first",
        "partial-delete",
        "cancel-archive",
        "cancel-verify",
        "cancel-copy",
        "cancel-delete",
        "archive-error",
        "verify-error",
        "delete-error",
    ] {
        let fixture = corpus["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["name"] == name)
            .unwrap();
        let action: Action = serde_json::from_value(fixture["type"].clone()).unwrap();
        let mut w = work(action, fixture["keys"].as_array().unwrap().clone());
        let cancel = Arc::new(AtomicBool::new(false));
        let mut f = Fake::default();
        match name {
            "verify-subset" => f.missing = Some(2),
            "copy-partition" => {
                f.missing = Some(1);
                f.copy_mismatched = vec![2];
                f.copy_missing = vec![3];
                f.copy_failed = vec![4];
            }
            "copy-drive-gone-later" => f.drive_gone_at = Some(2),
            "copy-drive-gone-first" => f.drive_gone_at = Some(1),
            "partial-delete" => f.delete_failed = 1,
            "cancel-archive" => f.cancel_stage = Some(("archive", cancel.clone())),
            "cancel-verify" => f.cancel_stage = Some(("verify", cancel.clone())),
            "cancel-copy" => f.cancel_stage = Some(("copy", cancel.clone())),
            "cancel-delete" => f.cancel_stage = Some(("delete", cancel.clone())),
            "archive-error" => f.fail_stage = Some("archive"),
            "verify-error" => f.fail_stage = Some("verify"),
            "delete-error" => f.fail_stage = Some("delete"),
            _ => {}
        }
        let result = bulk_worker::run(&mut f, &mut w, cancel, false).await;
        assert_eq!(
            normalized_trace(&f.trace, action),
            normalized_trace(fixture["trace"].as_array().unwrap(), action),
            "{name}"
        );
        let expected = fixture["snapshots"].as_array().unwrap().last().unwrap();
        if result.is_err() {
            assert_eq!(expected["status"], "error", "{name}");
        } else {
            assert_eq!(w.status, expected["status"].as_str().unwrap(), "{name}");
        }
        if name == "cancel-delete" {
            // JS emitted its cancel snapshot before its mocked delete reply.
            // The daemon publishes terminal only after the actual UID outcome.
            assert_eq!(expected["result"]["removed"], 0);
            assert_eq!(w.result.removed, 1);
        }
        if action == Action::ArchiveBackupDelete && expected["result"].is_object() {
            let mut expected_result = expected["result"].clone();
            if name == "cancel-delete" {
                expected_result["removed"] = json!(1);
            }
            assert_eq!(
                serde_json::to_value(&w.result).unwrap(),
                expected_result,
                "{name}"
            );
        }
    }
}

#[tokio::test]
async fn stricter_proof_intentionally_refuses_the_oracles_stray_verified_uid() {
    let corpus: Value =
        serde_json::from_str(include_str!("fixtures/bulk-operation-cases.json")).unwrap();
    let legacy = corpus["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "stray-verify")
        .unwrap();
    assert!(legacy["trace"]
        .as_array()
        .unwrap()
        .iter()
        .any(|effect| effect["effect"] == "copy"
            && effect["uids"].as_array().unwrap().contains(&json!(9999))));
    let mut w = work(
        Action::ArchiveBackupDelete,
        legacy["keys"].as_array().unwrap().clone(),
    );
    let mut f = Fake {
        stray: true,
        ..Default::default()
    };
    run(&mut w, &mut f).await.unwrap();
    assert!(f
        .trace
        .iter()
        .filter(|effect| effect["effect"] == "copy" || effect["effect"] == "delete")
        .all(|effect| effect["uids"] == json!([1])));
    assert_eq!(w.result.removed, 1);
    assert_eq!(w.result.kept_not_archived, 0);
}

#[test]
fn reviewed_provider_identity_survives_persisted_checkpoint_roundtrip() {
    let identity = Identity::Imap {
        validity: 1,
        message_ids: HashMap::from([(7, "selected@test".into())]),
    };
    let result = serde_json::from_value::<Identity>(serde_json::to_value(&identity).unwrap());
    assert!(result.is_ok(), "identity must roundtrip: {result:?}");
    assert_eq!(result.unwrap(), identity);
}
#[test]
fn reviewed_jmap_query_edit_changes_provider_origin() {
    let mut config:mailvault_core::imap::ImapConfig=serde_json::from_value(json!({"email":"me@example.test","imapHost":"host","jmapSessionUrl":"https://host/session?tenant=a","jmapAuth":"basic","password":"pw"})).unwrap();
    let origin = bulk_worker::origin_hash(&config);
    config.jmap_session_url = Some("https://host/session?tenant=b".into());
    assert_ne!(bulk_worker::origin_hash(&config), origin);
}
#[tokio::test]
async fn reviewed_failed_archive_cannot_turn_stale_uid_presence_into_delete_proof() {
    for action in [Action::ArchiveAndDelete, Action::ArchiveBackupDelete] {
        let mut w = work(action, vec![json!(7)]);
        let mut f = Fake {
            archive_errors: 1,
            ..Default::default()
        };
        run(&mut w, &mut f).await.unwrap();
        assert!(!f
            .trace
            .iter()
            .any(|effect| effect["effect"] == "delete" || effect["effect"] == "copy"));
        assert_eq!(w.result.removed, 0);
    }
}

#[test]
fn reviewed_uid_map_rejects_ambiguous_or_overflowing_wire_keys() {
    for key in ["07", "-1", "4294967296", "+7"] {
        let mut ids = serde_json::Map::new();
        ids.insert(key.to_owned(), json!("selected@test"));
        let value = json!({"transport":"imap","validity":1,"message_ids":ids});
        assert!(serde_json::from_value::<Identity>(value).is_err(), "{key}");
    }
}

#[test]
fn reviewed_mirror_proof_uses_raw_bytes_in_both_storage_formats() {
    use mailvault_core::{backup, maildir, message_store};
    for format in [message_store::Format::Maildir, message_store::Format::Jmap] {
        let vault = tempfile::tempdir().unwrap();
        let mirror = tempfile::tempdir().unwrap();
        message_store::set_vault_format(vault.path(), format).unwrap();
        message_store::create_messages_dir(vault.path(), "acc", "INBOX").unwrap();
        let raw = b"Message-ID: <same@test>\r\n\r\nselected B\r\n";
        let old = b"Message-ID: <same@test>\r\n\r\nselected A\r\n";
        let source = message_store::write_new(
            vault.path(),
            "acc",
            "INBOX",
            7,
            raw,
            &["archived".into()],
            true,
        )
        .unwrap();
        let sources = HashMap::from([(7, source)]);
        let expected = HashMap::from([(7, bulk_worker::bytes_hash(raw))]);
        let cur = maildir::mirror_cur(mirror.path(), "one@example.test", "INBOX").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        let existing = cur.join("7.eml");
        std::fs::write(&existing, old).unwrap();
        let result = backup::copy_uids_to_mirror_proved(
            vault.path(),
            mirror.path(),
            "acc",
            "one@example.test",
            "INBOX",
            &[7],
            &sources,
            &expected,
        )
        .unwrap();
        assert_eq!(result.mismatched, vec![7]);
        assert_eq!(std::fs::read(&existing).unwrap(), old);
        std::fs::remove_file(&existing).unwrap();
        let copied = backup::copy_uids_to_mirror_proved(
            vault.path(),
            mirror.path(),
            "acc",
            "one@example.test",
            "INBOX",
            &[7],
            &sources,
            &expected,
        )
        .unwrap();
        assert_eq!(copied.verified, vec![7]);
        assert_eq!(copied.copied, vec![7]);
        let saved = std::fs::read_dir(&cur)
            .unwrap()
            .flatten()
            .find(|entry| {
                entry
                    .path()
                    .extension()
                    .is_some_and(|extension| extension == "eml")
            })
            .unwrap();
        assert_eq!(std::fs::read(saved.path()).unwrap(), raw);
    }
}

#[test]
fn native_header_origin_covers_supported_endpoint_edits() {
    let base: mailvault_core::imap::ImapConfig = serde_json::from_value(json!({"email":"me@example.test", "imapHost":"host.example.test", "imapPort":993, "imapSecurity":"tls", "password":"first"})).unwrap();
    let original = bulk_worker::origin_hash(&base);
    let mut changed = base.clone();
    changed.port = Some(1993);
    assert_ne!(bulk_worker::origin_hash(&changed), original);
    changed = base.clone();
    changed.security = Some("starttls".into());
    assert_ne!(bulk_worker::origin_hash(&changed), original);
    changed = base.clone();
    changed.password = Some("refresh".into());
    changed.access_token = Some("refreshed-access".into());
    assert_eq!(bulk_worker::origin_hash(&changed), original);
    let mut jmap = base;
    jmap.jmap_session_url = Some("https://jmap.example.test/session".into());
    jmap.jmap_auth = Some("basic".into());
    jmap.jmap_username = Some("original-login".into());
    let original = bulk_worker::origin_hash(&jmap);
    jmap.jmap_username = Some("edited-login".into());
    assert_ne!(bulk_worker::origin_hash(&jmap), original);
}
