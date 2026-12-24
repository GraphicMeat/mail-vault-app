//! Clicking a new-mail banner opens the message it announced.
//!
//! tauri-plugin-notification's desktop `show()` hands the banner to notify-rust
//! and drops the result, so a click on it reaches nobody. On macOS the banner is
//! posted through UNUserNotificationCenter instead, carrying where the message
//! lives in `userInfo`; the delegate queues that target and wakes the frontend.
//!
//! A queue, not an event payload, for the same reason as `mailto::PendingMailto`:
//! a banner still sitting in Notification Center after the app quit *launches*
//! the app when clicked, and that response lands before the webview exists.
//!
//! A banner that carries a one-time code (`NotificationTarget::code`) also has
//! two buttons on macOS: Copy & delete copies the code here, natively (the
//! webview may be in the background), and both queue the message for the
//! frontend to delete, the same queue-plus-wake-up shape as a click.
//!
//! Windows and Linux end in the same queue (`clicked`). There the target stays
//! in this process: on Windows in the toast's `Activated` handler
//! (`os_integration::windows_toast`), on Linux by the banner's id (`linux`). So
//! a click after the app quit has no target: Windows can only start the app,
//! and a Linux click then reaches nobody. Neither has the code banner's
//! buttons; the code is in the banner's text.

use std::sync::Mutex;

/// Where a notified message lives. No `uid` when the banner named no message
/// (previews off): the click opens the folder.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTarget {
    pub account_id: String,
    pub mailbox: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uid: Option<u64>,
    /// The saved view the banner was raised for, if any: the click prefers it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_id: Option<String>,
    /// The one-time code the banner shows, for its Copy & delete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

/// The titles of a code banner's buttons, in the app's language.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CodeActions {
    pub copy_delete: String,
    pub delete: String,
}

/// The last clicked banner the frontend has not taken yet. One slot: a second
/// click before the frontend drains means the user wants the second message.
#[derive(Default)]
pub struct PendingNotificationOpen(Mutex<Option<NotificationTarget>>);

impl PendingNotificationOpen {
    pub fn set(&self, target: NotificationTarget) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = Some(target);
        }
    }

    pub fn take(&self) -> Option<NotificationTarget> {
        self.0.lock().ok().and_then(|mut slot| slot.take())
    }
}

/// Messages a code banner's Delete or Copy & delete asked to delete, not yet
/// taken by the frontend. A queue, not a slot: every press must delete.
#[derive(Default)]
pub struct PendingNotificationDeletes(Mutex<Vec<NotificationTarget>>);

impl PendingNotificationDeletes {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn push(&self, target: NotificationTarget) {
        if let Ok(mut queue) = self.0.lock() {
            queue.push(target);
        }
    }

    pub fn take(&self) -> Vec<NotificationTarget> {
        self.0.lock().map(|mut queue| std::mem::take(&mut *queue)).unwrap_or_default()
    }
}

#[tauri::command]
pub fn take_notification_deletes(
    state: tauri::State<PendingNotificationDeletes>,
) -> Vec<NotificationTarget> {
    state.take()
}

#[tauri::command]
pub fn take_notification_open(
    state: tauri::State<PendingNotificationOpen>,
) -> Option<NotificationTarget> {
    state.take()
}

/// A banner was clicked, on any platform and from any thread: the window comes
/// forward and the frontend opens the target. A banner that named nothing
/// (focus-session summary, backup result) only brings the window forward.
pub fn clicked(app: &tauri::AppHandle, target: Option<NotificationTarget>) {
    use tauri::{Emitter, Manager};
    if let Some(window) = app.get_webview_window("main") {
        crate::show_main_window(&window);
    }
    if let Some(target) = target {
        app.state::<PendingNotificationOpen>().set(target);
        let _ = app.emit("notification-open", ());
    }
}

/// The desktop's notification service over D-Bus, spoken to directly: the
/// plugin drops the handle its click would come through. One connection and one
/// listening thread serve every banner, however many sit unanswered.
#[cfg(target_os = "linux")]
pub mod linux {
    use super::NotificationTarget;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tauri::Manager;
    use tracing::warn;
    use zbus::blocking::{connection, Connection, MessageIterator};
    use zbus::zvariant::Value;

    const SERVICE: &str = "org.freedesktop.Notifications";
    const PATH: &str = "/org/freedesktop/Notifications";

    /// Banners on screen or in the tray, by the id the service gave them.
    type Shown = Arc<Mutex<HashMap<u32, Option<NotificationTarget>>>>;

    struct Banners {
        connection: Connection,
        shown: Shown,
        /// The desktop renders the body as markup, links and images included.
        markup: bool,
    }

    /// Mail text for a body rendered as markup: it shows as written.
    fn escaped(text: &str) -> String {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&apos;")
    }

    /// The summary is plain text by the spec: one line, with no control characters.
    fn one_line(text: &str) -> String {
        text.split(char::is_control).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")
    }

    impl Banners {
        /// `on_click` gets the clicked banner's target and the token that lets
        /// this app take the focus, when the desktop sent one.
        fn listen(
            connection: Connection,
            on_click: impl Fn(Option<NotificationTarget>, Option<String>) + Send + 'static,
        ) -> zbus::Result<Self> {
            let shown = Shown::default();
            let rule = zbus::MatchRule::builder()
                .msg_type(zbus::message::Type::Signal)
                .interface(SERVICE)?
                .path(PATH)?
                .build();
            let signals = MessageIterator::for_match_rule(rule, &connection, Some(64))?;
            let mine = shown.clone();
            std::thread::Builder::new()
                .name("mv-banner-clicks".into())
                .spawn(move || {
                    // The token comes right before the click it belongs to.
                    let mut token: Option<(u32, String)> = None;
                    for signal in signals {
                        let Ok(signal) = signal else { break };
                        let header = signal.header();
                        let (member, body) = (header.member().map(|m| m.as_str()), signal.body());
                        match member {
                            Some("ActivationToken") => token = body.deserialize().ok(),
                            Some("ActionInvoked") => {
                                let Ok((id, _action)) = body.deserialize::<(u32, String)>() else { continue };
                                // Another app's banner is not in the map.
                                let target = mine.lock().ok().and_then(|mut shown| shown.remove(&id));
                                let token = token.take().filter(|(of, _)| *of == id).map(|(_, token)| token);
                                if let Some(target) = target {
                                    on_click(target, token);
                                }
                            }
                            // Expired, swiped away: not a click.
                            Some("NotificationClosed") => {
                                let Ok((id, _reason)) = body.deserialize::<(u32, u32)>() else { continue };
                                if let Ok(mut shown) = mine.lock() {
                                    shown.remove(&id);
                                }
                            }
                            _ => {}
                        }
                    }
                })
                .map_err(|e| zbus::Error::InputOutput(Arc::new(e)))?;
            // Asked once per connection. No answer: taken for a desktop with markup.
            let markup = connection
                .call_method(Some(SERVICE), PATH, Some(SERVICE), "GetCapabilities", &())
                .and_then(|reply| reply.body().deserialize::<Vec<String>>())
                .map_or(true, |known| known.iter().any(|c| c == "body-markup"));
            Ok(Self { connection, shown, markup })
        }

        fn show(&self, title: &str, body: &str, icon: &str, target: Option<NotificationTarget>) -> zbus::Result<()> {
            // Both carry what a sender wrote.
            let title = one_line(title);
            let body = if self.markup { escaped(body) } else { body.to_string() };
            // Held over the call: a click can come before its answer is read.
            let mut shown = self.shown.lock().unwrap_or_else(|e| e.into_inner());
            // The key "default" is the click on the banner itself. The spec lets
            // a desktop show its label, so it is the app's name.
            let id: u32 = self
                .connection
                .call_method(
                    Some(SERVICE),
                    PATH,
                    Some(SERVICE),
                    "Notify",
                    &("mailvault", 0u32, icon, title.as_str(), body.as_str(), ["default", "MailVault"].as_slice(), HashMap::<&str, Value>::new(), -1i32),
                )?
                .body()
                .deserialize()?;
            shown.insert(id, target);
            Ok(())
        }
    }

    /// Posts the banner off the calling thread: the desktop may take its time.
    pub fn show(app: tauri::AppHandle, title: String, body: String, icon: Option<String>, target: Option<NotificationTarget>) {
        static BANNERS: Mutex<Option<Banners>> = Mutex::new(None);
        std::thread::spawn(move || {
            let mut banners = BANNERS.lock().unwrap_or_else(|e| e.into_inner());
            let icon = icon.unwrap_or_else(|| "mailvault".into());
            let sent = (|| {
                if banners.is_none() {
                    let connection = connection::Builder::session()?.method_timeout(Duration::from_secs(10)).build()?;
                    *banners = Some(Banners::listen(connection, move |target, token| opened(&app, target, token))?);
                }
                banners.as_ref().expect("set above").show(&title, &body, &icon, target)
            })();
            if let Err(e) = sent {
                warn!("[notification] banner not shown: {e}");
                // The next banner connects again.
                *banners = None;
            }
        });
    }

    fn opened(app: &tauri::AppHandle, target: Option<NotificationTarget>, token: Option<String>) {
        super::clicked(app, target);
        // Wayland gives the focus only to the holder of the click's token. A
        // desktop that raised the app itself for a banner with no action (GNOME)
        // leaves it to the app now that there is one.
        let (Some(token), Some(window)) = (token, app.get_webview_window("main")) else { return };
        let _ = app.run_on_main_thread(move || {
            use gtk::prelude::*;
            let Ok(window) = window.gtk_window() else { return };
            window.show();
            if let Some(surface) = window.window() {
                surface.set_startup_id(&token);
            }
        });
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::mpsc;

        /// Summary, body, actions.
        type Notified = (String, String, Vec<String>);

        /// The desktop's side: numbers the banners and remembers what was asked.
        struct Desktop {
            asked: mpsc::Sender<Notified>,
            last: u32,
            /// None: the desktop refuses to say.
            capabilities: Option<&'static [&'static str]>,
            capability_calls: Arc<AtomicU32>,
        }

        #[zbus::interface(name = "org.freedesktop.Notifications")]
        impl Desktop {
            fn get_capabilities(&self) -> zbus::fdo::Result<Vec<String>> {
                self.capability_calls.fetch_add(1, Ordering::SeqCst);
                let known = self.capabilities.ok_or_else(|| zbus::fdo::Error::Failed("no".into()))?;
                Ok(known.iter().map(|c| c.to_string()).collect())
            }

            #[allow(clippy::too_many_arguments)]
            fn notify(&mut self, _app: String, _replaces: u32, _icon: String, summary: String, body: String,
                actions: Vec<String>, _hints: HashMap<String, zbus::zvariant::OwnedValue>, _timeout: i32) -> u32 {
                self.last += 1;
                let _ = self.asked.send((summary, body, actions));
                self.last
            }
        }

        type Click = (Option<NotificationTarget>, Option<String>);

        fn desktop() -> (Connection, Banners, mpsc::Receiver<Notified>, mpsc::Receiver<Click>) {
            let (desktop, banners, notified, clicks, _) = desktop_that(Some(&["actions", "body"]));
            (desktop, banners, notified, clicks)
        }

        #[allow(clippy::type_complexity)]
        fn desktop_that(
            capabilities: Option<&'static [&'static str]>,
        ) -> (Connection, Banners, mpsc::Receiver<Notified>, mpsc::Receiver<Click>, Arc<AtomicU32>) {
            let calls = Arc::new(AtomicU32::new(0));
            let capability_calls = calls.clone();
            // On tauri's runtime, whose threads drive the sockets.
            let (ours, theirs) = tauri::async_runtime::block_on(async { tokio::net::UnixStream::pair() }).unwrap();
            let (asked, notified) = mpsc::channel();
            let server = std::thread::spawn(move || {
                connection::Builder::unix_stream(theirs)
                    .server(zbus::Guid::generate()).unwrap()
                    .p2p()
                    .serve_at(PATH, Desktop { asked, last: 0, capabilities, capability_calls }).unwrap()
                    .build().unwrap()
            });
            let client = connection::Builder::unix_stream(ours).p2p().build().unwrap();
            let (click, clicks) = mpsc::channel();
            let banners = Banners::listen(client, move |target, token| { let _ = click.send((target, token)); }).unwrap();
            (server.join().unwrap(), banners, notified, clicks, calls)
        }

        fn emit<B: serde::Serialize + zbus::zvariant::DynamicType>(desktop: &Connection, signal: &str, body: &B) {
            desktop.emit_signal(None::<&str>, PATH, SERVICE, signal, body).unwrap();
        }

        fn mail(uid: u64) -> Option<NotificationTarget> {
            Some(NotificationTarget { account_id: "a".into(), mailbox: "INBOX".into(), uid: Some(uid), view_id: None, code: None })
        }

        const SOON: Duration = Duration::from_secs(5);

        #[test]
        fn a_click_names_its_own_banner_with_the_focus_token() {
            let (desktop, banners, notified, clicks) = desktop();
            banners.show("One", "", "mailvault", mail(1)).unwrap();
            banners.show("Two", "", "mailvault", mail(2)).unwrap();
            // Without a "default" action the desktop reports no click.
            assert_eq!(notified.recv_timeout(SOON).unwrap(), ("One".into(), String::new(), vec!["default".into(), "MailVault".into()]));
            emit(&desktop, "ActivationToken", &(2u32, "tok"));
            emit(&desktop, "ActionInvoked", &(2u32, "default"));
            assert_eq!(clicks.recv_timeout(SOON).unwrap(), (mail(2), Some("tok".into())));
            emit(&desktop, "ActionInvoked", &(1u32, "default"));
            assert_eq!(clicks.recv_timeout(SOON).unwrap(), (mail(1), None));
        }

        /// A subject and preview as a hostile sender writes them.
        const HOSTILE: &str = r#"<a href="http://x">Tom & 'Jo'</a><img src="http://x/p.png">"#;
        const ESCAPED: &str = "&lt;a href=&quot;http://x&quot;&gt;Tom &amp; &apos;Jo&apos;&lt;/a&gt;&lt;img src=&quot;http://x/p.png&quot;&gt;";

        fn body_shown(capabilities: Option<&'static [&'static str]>) -> String {
            let (_desktop, banners, notified, _clicks, _) = desktop_that(capabilities);
            banners.show("New mail", HOSTILE, "mailvault", mail(1)).unwrap();
            notified.recv_timeout(SOON).unwrap().1
        }

        #[test]
        fn a_mails_text_is_never_markup() {
            assert_eq!(body_shown(Some(&["actions", "body", "body-markup"])), ESCAPED);
        }

        #[test]
        fn a_mails_text_is_escaped_when_the_desktop_does_not_say() {
            assert_eq!(body_shown(None), ESCAPED);
        }

        #[test]
        fn a_desktop_without_markup_gets_the_text_as_it_is() {
            assert_eq!(body_shown(Some(&["actions", "body"])), HOSTILE);
        }

        #[test]
        fn the_desktop_is_asked_for_its_capabilities_once() {
            let (_desktop, banners, notified, _clicks, calls) = desktop_that(Some(&["body-markup"]));
            banners.show("One", "", "mailvault", None).unwrap();
            banners.show("Two", "", "mailvault", None).unwrap();
            notified.recv_timeout(SOON).unwrap();
            assert_eq!(calls.load(Ordering::SeqCst), 1);
        }

        /// The summary is plain text by the spec: one line, and not escaped.
        #[test]
        fn the_summary_is_one_plain_line() {
            let (_desktop, banners, notified, _clicks, _) = desktop_that(Some(&["body-markup"]));
            banners.show("Tom & <b>\r\nJo\u{1b}\u{7}", "", "mailvault", None).unwrap();
            assert_eq!(notified.recv_timeout(SOON).unwrap().0, "Tom & <b> Jo");
        }

        #[test]
        fn a_banner_that_expired_or_is_another_apps_is_no_click() {
            let (desktop, banners, _notified, clicks) = desktop();
            banners.show("Expires", "", "mailvault", mail(1)).unwrap();
            banners.show("Backup done", "", "mailvault", None).unwrap();
            emit(&desktop, "NotificationClosed", &(1u32, 1u32));
            emit(&desktop, "ActionInvoked", &(77u32, "default"));
            emit(&desktop, "ActionInvoked", &(2u32, "default"));
            // The first click reported is the last signal: the other two were none.
            assert_eq!(clicks.recv_timeout(SOON).unwrap(), (None, None));
            assert!(banners.shown.lock().unwrap().is_empty());
        }
    }
}

#[cfg(target_os = "macos")]
pub mod mac {
    use super::{clicked, CodeActions, NotificationTarget, PendingNotificationDeletes};
    use std::sync::OnceLock;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2::{define_class, msg_send, AllocAnyThread};
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::{
        NSArray, NSBundle, NSDictionary, NSError, NSObject, NSObjectProtocol, NSSet, NSString, NSURL,
    };
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationAction,
        UNNotificationActionOptions, UNNotificationAttachment, UNNotificationCategory,
        UNNotificationCategoryOptions, UNNotificationRequest,
        UNNotificationResponse, UNNotificationSound, UNUserNotificationCenter,
        UNUserNotificationCenterDelegate,
    };
    use tauri::{Emitter, Manager};
    use tracing::warn;

    const TARGET_KEY: &str = "mvTarget";
    const CODE_CATEGORY: &str = "mvCode";
    const COPY_DELETE: &str = "mvCopyDelete";
    const DELETE: &str = "mvDelete";

    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "MVNotificationDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion_handler: &block2::DynBlock<dyn Fn()>,
            ) {
                responded(response);
                completion_handler.call(());
            }
        }
    );

    /// UNUserNotificationCenter throws for a process that is not an `.app`
    /// bundle (`tauri dev` runs the bare binary), so those keep the plugin.
    pub fn available() -> bool {
        NSBundle::mainBundle().bundlePath().to_string().ends_with(".app")
    }

    /// Before the app finishes launching, or a click that launched it is lost.
    pub fn install(app: &tauri::AppHandle) {
        if !available() || APP.set(app.clone()).is_err() {
            return;
        }
        let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(), init] };
        UNUserNotificationCenter::currentNotificationCenter()
            .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The property is weak; the delegate must live as long as the process.
        std::mem::forget(delegate);
    }

    /// The code banner's two buttons, titled in the app's language. The set is
    /// replaced on every code banner, so a language switch reaches the next one.
    /// Neither brings the app forward: the delete runs in the background.
    fn register_code_actions(actions: &CodeActions) {
        let action = |id: &str, title: &str, options| {
            UNNotificationAction::actionWithIdentifier_title_options(
                &NSString::from_str(id),
                &NSString::from_str(title),
                options,
            )
        };
        let buttons = NSArray::from_retained_slice(&[
            action(COPY_DELETE, &actions.copy_delete, UNNotificationActionOptions::empty()),
            action(DELETE, &actions.delete, UNNotificationActionOptions::Destructive),
        ]);
        let category = UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
            &NSString::from_str(CODE_CATEGORY),
            &buttons,
            &NSArray::new(),
            UNNotificationCategoryOptions::empty(),
        );
        UNUserNotificationCenter::currentNotificationCenter()
            .setNotificationCategories(&NSSet::from_retained_slice(&[category]));
    }

    pub fn show(
        title: &str,
        body: &str,
        sound: Option<&str>,
        target: Option<&NotificationTarget>,
        actions: Option<&CodeActions>,
        thumbnail: Option<std::path::PathBuf>,
    ) -> Result<(), String> {
        let content = UNMutableNotificationContent::new();
        // Buttons only for a banner that names a message and its code.
        if let (Some(actions), Some(_)) = (actions, target.filter(|t| t.uid.is_some()).and_then(|t| t.code.as_ref())) {
            register_code_actions(actions);
            content.setCategoryIdentifier(&NSString::from_str(CODE_CATEGORY));
        }
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        if let Some(name) = sound {
            content.setSound(Some(&UNNotificationSound::soundNamed(&NSString::from_str(name))));
        }
        if let Some(target) = target {
            let json = serde_json::to_string(target).map_err(|e| e.to_string())?;
            let key = NSString::from_str(TARGET_KEY);
            let value = NSString::from_str(&json);
            let info = NSDictionary::<NSString, NSString>::from_slices(&[&*key], &[&*value]);
            // SAFETY: an NSDictionary of NSString is an NSDictionary of objects.
            let info: &NSDictionary = unsafe { &*(Retained::as_ptr(&info) as *const NSDictionary) };
            unsafe { content.setUserInfo(info) };
        }
        // The system moves the attached file into its own store once the banner
        // is added, so a banner that never gets there must delete it itself.
        let thumbnail = thumbnail.filter(|path| {
            let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
            let id = NSString::from_str("icon");
            match unsafe {
                UNNotificationAttachment::attachmentWithIdentifier_URL_options_error(&id, &url, None)
            } {
                Ok(attachment) => {
                    content.setAttachments(&NSArray::from_retained_slice(&[attachment]));
                    true
                }
                Err(e) => {
                    warn!("[notification] icon not attached: {e:?}");
                    let _ = std::fs::remove_file(path);
                    false
                }
            }
        });
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&uuid::Uuid::new_v4().to_string()),
            &content,
            None,
        );

        // Prompts only while the answer is undetermined; otherwise it replies at
        // once with the stored choice. A denied banner was never shown before
        // either, so it is logged, not failed.
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let deliver = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
            if granted.as_bool() {
                UNUserNotificationCenter::currentNotificationCenter()
                    .addNotificationRequest_withCompletionHandler(&request, None);
            } else {
                warn!("[notification] not authorized; banner dropped");
                if let Some(path) = &thumbnail {
                    let _ = std::fs::remove_file(path);
                }
            }
        });
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
            &deliver,
        );
        Ok(())
    }

    fn responded(response: &UNNotificationResponse) {
        let Some(app) = APP.get() else { return };
        let info = response.notification().request().content().userInfo();
        let key = NSString::from_str(TARGET_KEY);
        let target = info
            .objectForKey(AsRef::<AnyObject>::as_ref(&*key))
            .and_then(|value| value.downcast::<NSString>().ok())
            .and_then(|json| serde_json::from_str::<NotificationTarget>(&json.to_string()).ok());

        let action = response.actionIdentifier().to_string();
        if action == COPY_DELETE || action == DELETE {
            let Some(target) = target.filter(|t| t.uid.is_some()) else { return };
            if action == COPY_DELETE {
                let Some(code) = &target.code else { return };
                let board = NSPasteboard::generalPasteboard();
                board.clearContents();
                // A code that never reached the clipboard must not cost the message.
                if !board.setString_forType(&NSString::from_str(code), unsafe { NSPasteboardTypeString }) {
                    warn!("[notification] code not copied; message kept");
                    return;
                }
            }
            app.state::<PendingNotificationDeletes>().push(target);
            let _ = app.emit("notification-delete", ());
            return;
        }
        // No dismiss action is asked for, so anything else is a click.
        clicked(app, target);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_round_trips_the_camel_case_the_frontend_sends() {
        let t: NotificationTarget =
            serde_json::from_str(r#"{"accountId":"a1","mailbox":"INBOX","uid":42}"#).unwrap();
        assert_eq!(t.uid, Some(42));
        let folder_only: NotificationTarget =
            serde_json::from_str(r#"{"accountId":"a1","mailbox":"INBOX"}"#).unwrap();
        assert_eq!(folder_only.uid, None);
        assert_eq!(
            serde_json::to_string(&t).unwrap(),
            r#"{"accountId":"a1","mailbox":"INBOX","uid":42}"#
        );
    }

    #[test]
    fn a_code_banner_target_carries_its_code() {
        let t: NotificationTarget =
            serde_json::from_str(r#"{"accountId":"a1","mailbox":"INBOX","uid":7,"code":"26313"}"#).unwrap();
        assert_eq!(t.code.as_deref(), Some("26313"));
        assert_eq!(
            serde_json::to_string(&t).unwrap(),
            r#"{"accountId":"a1","mailbox":"INBOX","uid":7,"code":"26313"}"#
        );
    }

    /// The view the banner was raised for reaches the frontend with the click.
    #[test]
    fn a_target_keeps_its_view() {
        let json = r#"{"accountId":"a1","mailbox":"INBOX","uid":7,"viewId":"v2"}"#;
        let t: NotificationTarget = serde_json::from_str(json).unwrap();
        assert_eq!(serde_json::to_string(&t).unwrap(), json);
    }

    #[test]
    fn every_queued_delete_is_taken_once() {
        let q = PendingNotificationDeletes::default();
        let t = |uid| NotificationTarget { account_id: "a".into(), mailbox: "INBOX".into(), uid: Some(uid), view_id: None, code: None };
        q.push(t(1));
        q.push(t(2));
        assert_eq!(q.take(), vec![t(1), t(2)]);
        assert!(q.take().is_empty());
    }

    #[test]
    fn take_empties_the_slot_and_a_later_click_wins() {
        let q = PendingNotificationOpen::default();
        let t = |uid| NotificationTarget { account_id: "a".into(), mailbox: "INBOX".into(), uid: Some(uid), view_id: None, code: None };
        q.set(t(1));
        q.set(t(2));
        assert_eq!(q.take(), Some(t(2)));
        assert_eq!(q.take(), None);
    }
}
